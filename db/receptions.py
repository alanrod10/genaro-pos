"""Módulo de dominio y persistencia para Recepción de Mercadería (Migración 018).

Implementa:
1. Lectura multimodal multiparte en memoria vía Gemini 2.5 Flash REST API con Structured Outputs.
2. Resolución automática de preventista usando `proveedor_aliases` (CUIT -> razón social -> palabras clave).
3. Memoria por preventista de vínculos producto/bulto y desgloses de combos (`producto_proveedor_codigos`).
4. Prorrateo exacto al centavo de impuestos y percepciones excluyendo líneas informativas en $0.
5. Guardado transaccional atómico con sincronización de catálogo (Mig 015/016/017) y carga manual
   sin boleta con preventista elegible.
"""

from datetime import datetime, timedelta, timezone
import base64
import json
import logging
import os
import re
import time
import unicodedata
from typing import Any, Dict, List, Optional, Tuple, Union

import httpx

from db.admin_catalog import (
    ErrorAdminCatalogo,
    ErrorDuplicadoProducto,
    ErrorValidacionProducto,
    ProductoNoEncontrado,
    _asegurar_tabla_auditoria,
    _columnas_producto_proveedores,
    _columnas_productos,
    _fecha_actual_utc,
    _normalizar_monto,
    _normalizar_monto_opcional,
    _tiene_columna_margen_ratio,
    _tiene_tabla_producto_proveedores,
    _upsert_cotizacion_interna,
    _validar_par_costos,
    obtener_producto_por_id_turso,
    sincronizar_proveedor_activo,
)
from db.catalog import _obtener_conexion_turso
from db.readiness import ErrorEsquemaNoPreparado

logger = logging.getLogger(__name__)

PROVEEDOR_SIN_BOLETA = "Vendedor Ambulante"
MAX_FILES_PER_EXTRACT = 6
MAX_FILE_SIZE_BYTES = 12 * 1024 * 1024  # 12 MB por archivo en memoria
ALLOWED_MIME_TYPES = {
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
    "application/pdf",
}

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_FLASH_MODELS: Tuple[str, ...] = (
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
)
GEMINI_RETRYABLE_STATUS_CODES = {404, 429, 500, 502, 503, 504}
GEMINI_SAME_MODEL_RETRY_STATUS_CODES = {429, 503}
GEMINI_ATTEMPT_TIMEOUT_SECONDS = 30.0
GEMINI_RETRY_BACKOFF_SECONDS = 1.5
GEMINI_API_URL = f"{GEMINI_API_BASE}/{GEMINI_MODEL}:generateContent"

GEMINI_RESPONSE_SCHEMA: Dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "emisor_razon_social": {"type": "STRING", "nullable": True},
        "emisor_cuit": {"type": "STRING", "nullable": True},
        "tipo_comprobante": {"type": "STRING", "nullable": True},
        "numero_comprobante": {"type": "STRING", "nullable": True},
        "condicion_pago": {"type": "STRING", "nullable": True},
        "subtotal_items": {"type": "NUMBER"},
        "impuestos_percepciones": {"type": "NUMBER"},
        "total_final": {"type": "NUMBER"},
        "observaciones_extraccion": {"type": "STRING", "nullable": True},
        "items": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "codigo_proveedor": {"type": "STRING", "nullable": True},
                    "descripcion": {"type": "STRING"},
                    "cantidad": {"type": "NUMBER"},
                    "importe_linea": {"type": "NUMBER"},
                    "es_informativo_cero": {"type": "BOOLEAN"},
                },
                "required": ["descripcion", "cantidad", "importe_linea", "es_informativo_cero"],
            },
        },
    },
    "required": [
        "subtotal_items",
        "impuestos_percepciones",
        "total_final",
        "items",
    ],
}

GEMINI_EXTRACTION_PROMPT = """Sos un experto en lectura contable de facturas, remitos y presupuestos mayoristas de Argentina (kiosco/drugstore).
Analizá todas las hojas/imágenes adjuntas en orden: pertenecen a UN MISMO comprobante de compra multiparte.

REGLAS ESTRICTAS:
1. Unificación multiparte: combiná cabecera, renglones de todas las hojas y pie con el total final. Si dos fotos se solapan parcialmente en el medio, NO dupliques renglones repetidos por solapamiento.
2. Emisor: extraé `emisor_razon_social` y `emisor_cuit` del PROVEEDOR/EMISOR (arriba), NUNCA del comprador/cliente. `emisor_cuit` debe contener solo dígitos (11 dígitos sin guiones).
3. Formatos numéricos mixtos de Argentina: distinguí cuidadosamente separadores de miles vs decimales (ej. `3,916.990` = 3916.99; `4.502,59` = 4502.59; `48.918,07` = 48918.07). Devolvé siempre números JSON estándar con punto decimal.
4. Factura A (ej. 2 G SRL): los renglones muestran importes netos sin IVA (`importe_linea`) y el IVA figura al pie dentro de `impuestos_percepciones`, sumando a `total_final`.
5. Factura B / Remitos con percepciones (ej. Salta Refrescos S.A.): los renglones traen su subtotal (`importe_linea`) y las percepciones DGR/IIBB figuran al pie en `impuestos_percepciones`, sumando a `total_final`.
6. Líneas informativas en $0 (ej. `PEDIDO AC DIGITAL`, mensajes o bonificaciones informativas con importe 0): incluilas con `importe_linea: 0` y `es_informativo_cero: true`. Para ítems reales con importe > 0, `es_informativo_cero: false`.
7. `cantidad`: cantidad facturada del renglón (bultos, packs o unidades según figure en la boleta; default 1 si no está clara).
8. `total_final`: el importe TOTAL FINAL REAL a pagar del pie del comprobante.
Devolvé exclusivamente el JSON conforme al esquema."""


class ErrorRecepcion(Exception):
    """Excepción base del módulo de Recepción de Mercadería."""


class ErrorValidacionRecepcion(ErrorRecepcion):
    """Error de validación de entrada o reglas de negocio (HTTP 400)."""


class ErrorGeminiNoConfigurado(ErrorRecepcion):
    """Falta GEMINI_API_KEY en el entorno del servidor (HTTP 503)."""


class ErrorExtraccionGemini(ErrorRecepcion):
    """Fallo al invocar o interpretar la respuesta de Gemini API (HTTP 502)."""


class RecepcionNoEncontrada(ErrorRecepcion):
    """La recepción solicitada no existe (HTTP 404)."""


def fecha_hoy_argentina() -> str:
    """Retorna la fecha local actual en Argentina (UTC-3) en formato YYYY-MM-DD."""
    ar_now = datetime.now(timezone.utc) - timedelta(hours=3)
    return ar_now.strftime("%Y-%m-%d")


def normalizar_fecha_recepcion(valor: Optional[str]) -> str:
    """Normaliza fecha_recepcion a YYYY-MM-DD (default hoy Argentina)."""
    if valor is None or not str(valor).strip():
        return fecha_hoy_argentina()
    s = str(valor).strip().split(" ")[0]
    if re.match(r"^\d{4}-\d{2}-\d{2}$", s):
        try:
            datetime.strptime(s, "%Y-%m-%d")
            return s
        except ValueError as exc:
            raise ErrorValidacionRecepcion(f"Fecha de recepción inválida: '{valor}'.") from exc
    m_ar = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if m_ar:
        d, m, y = int(m_ar.group(1)), int(m_ar.group(2)), int(m_ar.group(3))
        try:
            dt = datetime(y, m, d)
            return dt.strftime("%Y-%m-%d")
        except ValueError as exc:
            raise ErrorValidacionRecepcion(f"Fecha de recepción inválida: '{valor}'.") from exc
    raise ErrorValidacionRecepcion(
        f"Formato de fecha_recepcion inválido: '{valor}'. Use YYYY-MM-DD."
    )


def normalizar_cuit(cuit: Optional[str]) -> Optional[str]:
    """Extrae únicamente dígitos de un CUIT."""
    if not cuit:
        return None
    digits = re.sub(r"\D", "", str(cuit))
    return digits if digits else None


def normalizar_descripcion(descripcion: Optional[str]) -> str:
    """Normaliza la descripción de un renglón para lookup en producto_proveedor_codigos."""
    return re.sub(r"\s+", " ", str(descripcion or "").strip().upper())


def _sin_acentos_upper(texto: Optional[str]) -> str:
    if not texto:
        return ""
    nfkd = unicodedata.normalize("NFKD", str(texto))
    sin_diac = "".join(ch for ch in nfkd if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", sin_diac).strip().upper()


def _sin_acentos_lower(texto: Optional[str]) -> str:
    return _sin_acentos_upper(texto).lower()


def _parsear_monto_argentino(raw_num: Optional[str]) -> float:
    """Parsea montos en formato argentino ('20.000', '20.000,50') o estándar ('20000.50')."""
    if not raw_num:
        return 0.0
    s = re.sub(r"[^0-9.,]", "", str(raw_num).strip())
    if not s:
        return 0.0
    if "." in s and "," in s:
        if s.rfind(",") > s.rfind("."):
            s = s.replace(".", "").replace(",", ".")
        else:
            s = s.replace(",", "")
    elif "," in s:
        if re.match(r"^\d{1,3}(,\d{3})+$", s):
            s = s.replace(",", "")
        else:
            s = s.replace(",", ".")
    elif "." in s:
        if re.match(r"^\d{1,3}(\.\d{3})+$", s):
            s = s.replace(".", "")
    try:
        val = float(s)
        return round(val, 2) if val > 0 else 0.0
    except ValueError:
        return 0.0


def clasificar_condicion_pago_resumen(
    condicion_pago: Optional[str],
) -> Tuple[str, float, float]:
    """Clasifica condicion_pago en ('efectivo'|'transferencia'|'mixto'|'otros', mixto_ef, mixto_tr)."""
    norm = _sin_acentos_lower(condicion_pago)
    if not norm:
        return ("otros", 0.0, 0.0)
    if norm.startswith("efectivo") or norm.startswith("contado"):
        return ("efectivo", 0.0, 0.0)
    if norm.startswith("transferencia") or norm.startswith("transf"):
        return ("transferencia", 0.0, 0.0)
    if norm.startswith("mixto"):
        m_ef = re.search(r"(?:efectivo|efvo\.?)\s*\$?\s*([0-9]+(?:[.,][0-9]+)*)", norm)
        m_tr = re.search(r"(?:transferencia|transf\.?)\s*\$?\s*([0-9]+(?:[.,][0-9]+)*)", norm)
        ef_val = _parsear_monto_argentino(m_ef.group(1)) if m_ef else 0.0
        tr_val = _parsear_monto_argentino(m_tr.group(1)) if m_tr else 0.0
        return ("mixto", ef_val, tr_val)
    return ("otros", 0.0, 0.0)


def _crear_resumen_recepciones_vacio() -> Dict[str, Any]:
    return {
        "cantidad_total": 0,
        "total_general": 0,
        "efectivo_total": 0,
        "efectivo_cantidad": 0,
        "transferencia_total": 0,
        "transferencia_cantidad": 0,
        "mixto_total": 0,
        "mixto_cantidad": 0,
        "mixto_efectivo": 0,
        "mixto_transferencia": 0,
        "otros_total": 0,
        "otros_cantidad": 0,
    }


def _calcular_resumen_desde_grupos(grupos: List[Any]) -> Dict[str, Any]:
    cantidad_total = 0
    total_general_cents = 0
    efectivo_cents = 0
    efectivo_cantidad = 0
    transferencia_cents = 0
    transferencia_cantidad = 0
    mixto_cents = 0
    mixto_cantidad = 0
    mixto_ef_cents = 0
    mixto_tr_cents = 0
    otros_cents = 0
    otros_cantidad = 0

    for row in grupos:
        cond_raw = row[0]
        cant = int(row[1] or 0)
        cents = int(round(float(row[2] or 0)))
        if cant <= 0:
            continue
        cantidad_total += cant
        total_general_cents += cents

        cat, ef_unit, tr_unit = clasificar_condicion_pago_resumen(cond_raw)
        if cat == "efectivo":
            efectivo_cantidad += cant
            efectivo_cents += cents
        elif cat == "transferencia":
            transferencia_cantidad += cant
            transferencia_cents += cents
        elif cat == "mixto":
            mixto_cantidad += cant
            mixto_cents += cents
            if ef_unit > 0:
                mixto_ef_cents += int(round(ef_unit * 100)) * cant
            if tr_unit > 0:
                mixto_tr_cents += int(round(tr_unit * 100)) * cant
        else:
            otros_cantidad += cant
            otros_cents += cents

    return {
        "cantidad_total": cantidad_total,
        "total_general": _normalizar_monto(total_general_cents / 100.0),
        "efectivo_total": _normalizar_monto(efectivo_cents / 100.0),
        "efectivo_cantidad": efectivo_cantidad,
        "transferencia_total": _normalizar_monto(transferencia_cents / 100.0),
        "transferencia_cantidad": transferencia_cantidad,
        "mixto_total": _normalizar_monto(mixto_cents / 100.0),
        "mixto_cantidad": mixto_cantidad,
        "mixto_efectivo": _normalizar_monto(mixto_ef_cents / 100.0),
        "mixto_transferencia": _normalizar_monto(mixto_tr_cents / 100.0),
        "otros_total": _normalizar_monto(otros_cents / 100.0),
        "otros_cantidad": otros_cantidad,
    }


def _limpiar_codigo_proveedor(codigo: Optional[str]) -> Optional[str]:
    if codigo is None:
        return None
    s = str(codigo).strip()
    return s if s else None


def _verificar_tablas_recepcion(conn: Any) -> None:
    """Verifica que existan las 4 tablas de la migración 018 sin ejecutar DDL."""
    requeridas = (
        "proveedor_aliases",
        "producto_proveedor_codigos",
        "compras_recepciones",
        "compras_recepciones_items",
    )
    cur = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN (?, ?, ?, ?);",
        requeridas,
    )
    existentes = {str(r[0]) for r in cur.fetchall()}
    faltantes = [t for t in requeridas if t not in existentes]
    if faltantes:
        raise ErrorEsquemaNoPreparado(
            f"Faltan tablas de Recepción de Mercadería ({', '.join(faltantes)}). "
            "Se requiere aplicar la migración 018 antes de operar."
        )


def calcular_prorrateo_items(
    items: List[Dict[str, Any]],
    total_final: Optional[float] = None,
) -> Dict[str, Any]:
    """Calcula prorrateo exacto al centavo de impuestos/percepciones sobre ítems activos.

    Reglas:
    - Excluye del prorrateo líneas con `es_informativo_cero = True`, `incluido = False` o `importe_linea_raw <= 0`.
    - Distribuye `total_final` proporcionalmente según `importe_linea_raw` usando enteros en centavos,
      ajustando cualquier diferencia de redondeo en el ítem activo de mayor importe para que la suma
      de `importe_prorrateado` cuadre EXACTAMENTE con `total_final`.
    - Calcula `costo_unitario_final = round(importe_prorrateado / (cantidad * unidades_por_bulto), 2)`.
    """
    preparados: List[Dict[str, Any]] = []
    activos_indices: List[int] = []

    for idx, raw_item in enumerate(items):
        it = dict(raw_item)
        raw_imp = it.get("importe_linea_raw")
        if raw_imp is None:
            raw_imp = it.get("importe_linea", 0)
        imp_val = round(float(raw_imp or 0), 2)
        if imp_val < 0:
            imp_val = 0.0

        es_info_cero = bool(it.get("es_informativo_cero", False)) or imp_val <= 0
        if "incluido" in it and it["incluido"] is not None:
            incluido = bool(it["incluido"])
        else:
            incluido = not es_info_cero

        cant = float(it.get("cantidad") or 1)
        if cant <= 0:
            cant = 1.0
        bulto = float(it.get("unidades_por_bulto") or 1)
        if bulto <= 0:
            bulto = 1.0

        it["importe_linea_raw"] = imp_val
        it["es_informativo_cero"] = bool(it.get("es_informativo_cero", False))
        it["incluido"] = incluido
        it["cantidad"] = cant
        it["unidades_por_bulto"] = bulto
        it["importe_prorrateado"] = 0.0
        it["costo_unitario_final"] = 0.0

        preparados.append(it)
        if incluido and imp_val > 0:
            activos_indices.append(idx)

    raw_cents_map = {idx: int(round(preparados[idx]["importe_linea_raw"] * 100)) for idx in activos_indices}
    sum_raw_cents = sum(raw_cents_map.values())
    suma_subtotales_activos = round(sum_raw_cents / 100.0, 2)

    if total_final is not None and float(total_final) > 0:
        total_final_efectivo = round(float(total_final), 2)
    else:
        total_final_efectivo = suma_subtotales_activos

    total_cents = int(round(total_final_efectivo * 100))

    if activos_indices and sum_raw_cents > 0 and total_cents > 0:
        pro_cents_map: Dict[int, int] = {}
        for idx in activos_indices:
            pro_cents_map[idx] = int(round((total_cents * raw_cents_map[idx]) / sum_raw_cents))

        diff_cents = total_cents - sum(pro_cents_map.values())
        if diff_cents != 0:
            # Ajustar el centavo residual en el ítem activo de mayor importe (empate: primer índice)
            max_idx = max(activos_indices, key=lambda i: (raw_cents_map[i], -i))
            pro_cents_map[max_idx] += diff_cents

        for idx in activos_indices:
            imp_prorr = round(pro_cents_map[idx] / 100.0, 2)
            divisor = preparados[idx]["cantidad"] * preparados[idx]["unidades_por_bulto"]
            costo_unit = round(imp_prorr / divisor, 2) if divisor > 0 else 0.0
            preparados[idx]["importe_prorrateado"] = imp_prorr
            preparados[idx]["costo_unitario_final"] = _normalizar_monto(costo_unit)

        factor = round(total_final_efectivo / suma_subtotales_activos, 6)
        diferencia_prorrateo = round(total_final_efectivo - suma_subtotales_activos, 2)
        porcentaje_prorrateo = round((diferencia_prorrateo / suma_subtotales_activos) * 100.0, 2)
    else:
        factor = 1.0
        diferencia_prorrateo = 0.0
        porcentaje_prorrateo = 0.0

    return {
        "items": preparados,
        "suma_subtotales_activos": suma_subtotales_activos,
        "total_final_efectivo": total_final_efectivo,
        "factor_prorrateo": factor,
        "diferencia_prorrateo": diferencia_prorrateo,
        "porcentaje_prorrateo": porcentaje_prorrateo,
    }


def _resolver_preventista_alias(
    conn: Any,
    emisor_cuit: Optional[str],
    emisor_razon_social: Optional[str],
    observaciones_extraccion: Optional[str],
    items: List[Dict[str, Any]],
) -> Tuple[str, Optional[str]]:
    """Resuelve el preventista real consultando proveedor_aliases.

    Prioridad:
    1. CUIT exacto (solo dígitos).
    2. Patrón de razón social en emisor_razon_social.
    3. Palabras clave en cabecera o ítems.
    4. Fallback a emisor_razon_social limpio.
    """
    cuit_limpio = normalizar_cuit(emisor_cuit)
    rs_norm = _sin_acentos_upper(emisor_razon_social)

    cur = conn.execute(
        "SELECT preventista_real, cuit, razon_social_patron, palabras_clave FROM proveedor_aliases ORDER BY id ASC;"
    )
    aliases = cur.fetchall()

    # 1. CUIT exacto
    if cuit_limpio:
        for row in aliases:
            alias_cuit = normalizar_cuit(row[1])
            if alias_cuit and alias_cuit == cuit_limpio:
                return str(row[0]).strip(), "cuit"

    # 2. Razón social patrón
    if rs_norm:
        for row in aliases:
            patron = _sin_acentos_upper(row[2])
            if patron and patron in rs_norm:
                return str(row[0]).strip(), "razon_social"

    # 3. Palabras clave en cabecera + ítems
    partes_texto = [rs_norm, _sin_acentos_upper(observaciones_extraccion)]
    for it in items:
        partes_texto.append(_sin_acentos_upper(it.get("codigo_proveedor")))
        partes_texto.append(_sin_acentos_upper(it.get("descripcion")))
    texto_completo = " ".join(p for p in partes_texto if p)

    if texto_completo:
        for row in aliases:
            raw_kw = str(row[3] or "").strip()
            if not raw_kw:
                continue
            for kw in raw_kw.split(","):
                kw_norm = _sin_acentos_upper(kw)
                if kw_norm and kw_norm in texto_completo:
                    return str(row[0]).strip(), "palabras_clave"

    return (str(emisor_razon_social or "").strip(), None)


def _cargar_memoria_codigos_preventista(
    conn: Any,
    preventista: str,
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]]]:
    """Carga memoria de producto_proveedor_codigos para un preventista indexada por código y descripción."""
    if not preventista or not preventista.strip():
        return {}, {}, {}

    cur = conn.execute(
        """
        SELECT id, codigo_proveedor, descripcion_normalizada, producto_id, unidades_por_bulto, desglose_json
        FROM producto_proveedor_codigos
        WHERE LOWER(TRIM(preventista)) = LOWER(TRIM(?))
        ORDER BY updated_at DESC, id DESC;
        """,
        (preventista.strip(),),
    )
    por_codigo: Dict[str, Dict[str, Any]] = {}
    por_codigo_sin_ceros: Dict[str, Dict[str, Any]] = {}
    por_desc: Dict[str, Dict[str, Any]] = {}

    for row in cur.fetchall():
        entry = {
            "id": int(row[0]),
            "codigo_proveedor": _limpiar_codigo_proveedor(row[1]),
            "descripcion_normalizada": normalizar_descripcion(row[2]),
            "producto_id": int(row[3]) if row[3] is not None else None,
            "unidades_por_bulto": float(row[4] or 1),
            "desglose_json": str(row[5]) if row[5] is not None and str(row[5]).strip() else None,
        }
        if entry["codigo_proveedor"]:
            c_low = entry["codigo_proveedor"].lower()
            por_codigo.setdefault(c_low, entry)
            c_no_zeros = c_low.lstrip("0")
            if c_no_zeros:
                por_codigo_sin_ceros.setdefault(c_no_zeros, entry)
        if entry["descripcion_normalizada"]:
            por_desc.setdefault(entry["descripcion_normalizada"], entry)

    return por_codigo, por_codigo_sin_ceros, por_desc


def _obtener_snapshot_producto(conn: Any, producto_id: Optional[int]) -> Optional[Dict[str, Any]]:
    if producto_id is None:
        return None
    prod = obtener_producto_por_id_turso(int(producto_id), conn=conn)
    if not prod:
        return None
    return {
        "producto_id": int(prod["id_producto"]),
        "producto_nombre": prod["nombre"],
        "costo_actual": prod["costo"],
        "costo_normal_actual": prod.get("costo_normal", prod["costo"]),
        "costo_promo_actual": prod.get("costo_promo"),
        "precio_venta_actual": prod["precio_venta"],
    }


def _verificar_duplicado(
    conn: Any,
    preventista: Optional[str],
    numero_comprobante: Optional[str],
) -> Tuple[bool, Optional[int]]:
    prev = str(preventista or "").strip()
    num = str(numero_comprobante or "").strip()
    if not prev or not num:
        return False, None
    row = conn.execute(
        """
        SELECT id
        FROM compras_recepciones
        WHERE LOWER(TRIM(preventista)) = LOWER(TRIM(?))
          AND LOWER(TRIM(COALESCE(numero_comprobante, ''))) = LOWER(TRIM(?))
        ORDER BY id DESC
        LIMIT 1;
        """,
        (prev, num),
    ).fetchone()
    if row:
        return True, int(row[0])
    return False, None


def _validar_archivos_extraccion(files: List[Dict[str, Any]]) -> List[Dict[str, str]]:
    """Valida archivos multiparte estrictamente en memoria (sin escribir nada a disco)."""
    if not isinstance(files, list) or len(files) == 0:
        raise ErrorValidacionRecepcion("Debe adjuntar al menos 1 archivo (imagen o PDF) para analizar.")
    if len(files) > MAX_FILES_PER_EXTRACT:
        raise ErrorValidacionRecepcion(
            f"Se permiten como máximo {MAX_FILES_PER_EXTRACT} páginas/archivos por extracción."
        )

    limpios: List[Dict[str, str]] = []
    for idx, f in enumerate(files, start=1):
        mime = str(f.get("mime_type") or "").strip().lower()
        data_b64 = str(f.get("data_base64") or "").strip()

        # Soportar data URLs (data:image/jpeg;base64,...)
        if data_b64.startswith("data:") and "," in data_b64:
            header, payload = data_b64.split(",", 1)
            if not mime:
                m_mime = re.match(r"^data:([^;]+);base64$", header, flags=re.IGNORECASE)
                if m_mime:
                    mime = m_mime.group(1).strip().lower()
            data_b64 = payload.strip()

        if mime == "image/jpg":
            mime = "image/jpeg"
        if mime not in ALLOWED_MIME_TYPES:
            raise ErrorValidacionRecepcion(
                f"Archivo #{idx}: tipo MIME no soportado ('{mime}'). Use JPG, PNG, WEBP o PDF."
            )
        if not data_b64:
            raise ErrorValidacionRecepcion(f"Archivo #{idx}: contenido base64 vacío.")

        # Validar base64 y tamaño en memoria
        try:
            decoded = base64.b64decode(data_b64, validate=True)
        except Exception as exc:
            raise ErrorValidacionRecepcion(f"Archivo #{idx}: contenido base64 inválido.") from exc

        if len(decoded) == 0:
            raise ErrorValidacionRecepcion(f"Archivo #{idx}: archivo vacío.")
        if len(decoded) > MAX_FILE_SIZE_BYTES:
            raise ErrorValidacionRecepcion(
                f"Archivo #{idx}: supera el límite máximo permitido de 12 MB."
            )

        limpios.append({"mime_type": mime, "data_base64": data_b64})

    return limpios


def _sanitizar_mensaje_gemini(texto: Optional[str], api_key: Optional[str] = None) -> str:
    """Limpia un mensaje de error de Gemini asegurando que jamás se filtre una API key."""
    if not texto:
        return ""
    limpio = str(texto)
    if api_key and api_key.strip():
        limpio = limpio.replace(api_key.strip(), "[REDACTED]")
    limpio = re.sub(r"AIza[0-9A-Za-z_\-]{10,}", "[REDACTED]", limpio)
    limpio = re.sub(r"\s+", " ", limpio).strip()
    return limpio[:600]


def _es_error_api_key_google(detalle: str) -> bool:
    return bool(
        re.search(
            r"API_KEY_INVALID|API key not valid|API key invalid",
            detalle or "",
            flags=re.IGNORECASE,
        )
    )


def _formatear_error_google_dict(err_obj: Dict[str, Any]) -> str:
    msg = str(err_obj.get("message") or err_obj.get("status") or "").strip()
    details = err_obj.get("details")
    if details:
        try:
            det_str = json.dumps(details, ensure_ascii=False, separators=(",", ":"))
        except Exception:
            det_str = str(details)
        if det_str:
            msg = f"{msg} | details={det_str}" if msg else f"details={det_str}"
    return msg


def _extraer_mensaje_error_google(resp: Any, api_key: Optional[str] = None) -> str:
    """Extrae `error.message` y `error.details` devueltos por Google Gemini API sin exponer secretos."""
    msg = ""
    try:
        payload = resp.json()
        if isinstance(payload, dict):
            err_obj = payload.get("error")
            if isinstance(err_obj, dict):
                msg = _formatear_error_google_dict(err_obj)
            elif isinstance(err_obj, str):
                msg = err_obj
        elif isinstance(payload, list) and payload and isinstance(payload[0], dict):
            err_obj = payload[0].get("error")
            if isinstance(err_obj, dict):
                msg = _formatear_error_google_dict(err_obj)
    except Exception:
        raw = getattr(resp, "text", "") or ""
        if raw and not raw.lstrip().startswith("<"):
            msg = raw[:300]
    return _sanitizar_mensaje_gemini(msg, api_key)


def _construir_cadena_modelos_gemini(modelo_preferido: Optional[str] = None) -> List[str]:
    """Construye la cadena ordenada de modelos Flash activos sin duplicados."""
    candidatos: List[str] = []
    pref = str(modelo_preferido if modelo_preferido is not None else os.getenv("GEMINI_MODEL", "")).strip()
    if pref.startswith("models/"):
        pref = pref[len("models/") :].strip()
    if pref:
        candidatos.append(pref)
    for m in GEMINI_FLASH_MODELS:
        if m not in candidatos:
            candidatos.append(m)
    return candidatos


def llamar_gemini_extraccion(
    files: List[Dict[str, str]],
    api_key: str,
    modelo_preferido: Optional[str] = None,
    retry_backoff_seconds: float = GEMINI_RETRY_BACKOFF_SECONDS,
) -> Dict[str, Any]:
    """Invoca la API REST de Gemini con thinking desactivado, reintento corto 503/429 y fallback en memoria."""
    parts: List[Dict[str, Any]] = []
    for f in files:
        parts.append(
            {
                "inlineData": {
                    "mimeType": f["mime_type"],
                    "data": f["data_base64"],
                }
            }
        )
    parts.append({"text": GEMINI_EXTRACTION_PROMPT})

    modelos = _construir_cadena_modelos_gemini(modelo_preferido)
    intentos_fallidos: List[str] = []
    ultimo_detalle_transitorio = ""
    resp: Any = None

    for modelo in modelos:
        url = f"{GEMINI_API_BASE}/{modelo}:generateContent"
        usar_schema = True
        intentos_503_429 = 0
        exito_modelo = False

        while True:
            gen_config: Dict[str, Any] = {
                "responseMimeType": "application/json",
            }
            if usar_schema:
                gen_config["responseSchema"] = GEMINI_RESPONSE_SCHEMA

            body = {
                "contents": [{"role": "user", "parts": parts}],
                "generationConfig": gen_config,
            }

            try:
                resp = httpx.post(
                    url,
                    headers={
                        "x-goog-api-key": api_key,
                        "Content-Type": "application/json",
                    },
                    json=body,
                    timeout=GEMINI_ATTEMPT_TIMEOUT_SECONDS,
                )
            except httpx.TimeoutException:
                logger.warning(
                    "Modelo Gemini '%s' agotó timeout de %.0fs; saltando al siguiente modelo...",
                    modelo,
                    GEMINI_ATTEMPT_TIMEOUT_SECONDS,
                )
                intentos_fallidos.append(f"{modelo} (timeout)")
                ultimo_detalle_transitorio = "Tiempo de espera agotado al conectar con Gemini API"
                break
            except Exception as exc:
                err_red = _sanitizar_mensaje_gemini(str(exc), api_key)
                raise ErrorExtraccionGemini(f"Error de red al invocar Gemini API: {err_red}") from exc

            if resp.status_code == 400:
                detalle_400 = _extraer_mensaje_error_google(resp, api_key)
                if usar_schema and not _es_error_api_key_google(detalle_400):
                    logger.warning(
                        "Modelo Gemini '%s' respondió HTTP 400 con responseSchema (%s); reintentando una vez sin responseSchema...",
                        modelo,
                        detalle_400 or "sin detalle",
                    )
                    usar_schema = False
                    continue
                logger.error(
                    "Gemini API (%s) respondió HTTP 400: %s",
                    modelo,
                    detalle_400 or "sin detalle",
                )
                sufijo_400 = f": {detalle_400}" if detalle_400 else "."
                raise ErrorExtraccionGemini(
                    f"Gemini API ({modelo}) devolvió error HTTP 400{sufijo_400}"
                )

            if resp.status_code in GEMINI_SAME_MODEL_RETRY_STATUS_CODES:
                detalle_sat = _extraer_mensaje_error_google(resp, api_key)
                if detalle_sat:
                    ultimo_detalle_transitorio = detalle_sat
                intentos_503_429 += 1
                if intentos_503_429 < 2:
                    logger.warning(
                        "Modelo Gemini '%s' respondió HTTP %d (intento 1/2: %s); reintentando en %.1fs...",
                        modelo,
                        resp.status_code,
                        detalle_sat or "sin detalle",
                        retry_backoff_seconds,
                    )
                    if retry_backoff_seconds > 0:
                        time.sleep(retry_backoff_seconds)
                    continue
                logger.warning(
                    "Modelo Gemini '%s' respondió HTTP %d en 2 intentos (%s); saltando al siguiente modelo...",
                    modelo,
                    resp.status_code,
                    detalle_sat or "sin detalle",
                )
                intentos_fallidos.append(f"{modelo} [HTTP {resp.status_code} x2]")
                break

            if resp.status_code in GEMINI_RETRYABLE_STATUS_CODES:
                detalle_retry = _extraer_mensaje_error_google(resp, api_key)
                logger.warning(
                    "Modelo Gemini '%s' respondió HTTP %d (%s); saltando directo al siguiente modelo...",
                    modelo,
                    resp.status_code,
                    detalle_retry or "sin detalle",
                )
                intentos_fallidos.append(f"{modelo} [HTTP {resp.status_code}]")
                if detalle_retry:
                    ultimo_detalle_transitorio = detalle_retry
                break

            if resp.status_code >= 400:
                detalle_err = _extraer_mensaje_error_google(resp, api_key)
                logger.error(
                    "Gemini API (%s) respondió HTTP %d: %s",
                    modelo,
                    resp.status_code,
                    detalle_err or "sin detalle",
                )
                sufijo = f": {detalle_err}" if detalle_err else "."
                raise ErrorExtraccionGemini(
                    f"Gemini API ({modelo}) devolvió error HTTP {resp.status_code}{sufijo}"
                )

            # HTTP 200 OK
            exito_modelo = True
            break

        if exito_modelo:
            break
    else:
        sufijo_transitorio = f": {ultimo_detalle_transitorio}" if ultimo_detalle_transitorio else "."
        raise ErrorExtraccionGemini(
            f"Gemini API no disponible tras probar modelos de respaldo ({', '.join(intentos_fallidos)}){sufijo_transitorio}"
        )

    try:
        data = resp.json()
        parts_out = ((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
        non_thought_texts = [
            str(p.get("text"))
            for p in parts_out
            if isinstance(p, dict) and p.get("text") and not p.get("thought")
        ]
        raw_text = (
            non_thought_texts[-1]
            if non_thought_texts
            else (parts_out[0].get("text") if parts_out and isinstance(parts_out[0], dict) else None)
        )
        if not raw_text:
            raise ValueError("Sin texto en candidates")
    except Exception as exc:
        raise ErrorExtraccionGemini("Respuesta inesperada de Gemini API sin contenido estructurado.") from exc

    cleaned_text = str(raw_text or "").strip()
    if cleaned_text.startswith("```"):
        cleaned_text = re.sub(r"^```(?:json)?\s*", "", cleaned_text)
        cleaned_text = re.sub(r"\s*```$", "", cleaned_text)

    try:
        parsed = json.loads(cleaned_text)
    except Exception as exc:
        raise ErrorExtraccionGemini("Gemini devolvió un JSON inválido.") from exc

    if not isinstance(parsed, dict):
        raise ErrorExtraccionGemini("El resultado estructurado de Gemini debe ser un objeto JSON.")
    return parsed


def extraer_comprobante_recepcion(
    files: List[Dict[str, Any]],
    conn: Optional[Any] = None,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """Orquesta extracción multiparte con Gemini + resolución de alias + memoria + prorrateo inicial."""
    archivos_limpios = _validar_archivos_extraccion(files)

    key = str(api_key if api_key is not None else os.getenv("GEMINI_API_KEY", "")).strip()
    if not key:
        raise ErrorGeminiNoConfigurado(
            "GEMINI_API_KEY no configurada en el servidor. Configurala para usar lectura automática "
            "con Gemini, o utilizá Carga Manual (Sin boleta)."
        )

    extraido = llamar_gemini_extraccion(archivos_limpios, key)

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tablas_recepcion(conn)

        emisor_rs = (
            str(extraido.get("emisor_razon_social")).strip()
            if extraido.get("emisor_razon_social")
            else None
        )
        emisor_cuit = normalizar_cuit(extraido.get("emisor_cuit"))
        tipo_comp = (
            str(extraido.get("tipo_comprobante")).strip()
            if extraido.get("tipo_comprobante")
            else None
        )
        num_comp = (
            str(extraido.get("numero_comprobante")).strip()
            if extraido.get("numero_comprobante")
            else None
        )
        cond_pago = (
            str(extraido.get("condicion_pago")).strip()
            if extraido.get("condicion_pago")
            else None
        )
        obs_ext = (
            str(extraido.get("observaciones_extraccion")).strip()
            if extraido.get("observaciones_extraccion")
            else None
        )
        raw_items = extraido.get("items") if isinstance(extraido.get("items"), list) else []

        preventista_sugerido, criterio_alias = _resolver_preventista_alias(
            conn, emisor_cuit, emisor_rs, obs_ext, raw_items
        )
        posible_duplicado, dup_id = _verificar_duplicado(conn, preventista_sugerido, num_comp)

        por_cod, por_cod_sc, por_desc = _cargar_memoria_codigos_preventista(
            conn, preventista_sugerido
        )
        cache_prods: Dict[int, Optional[Dict[str, Any]]] = {}

        def _get_prod(pid: Optional[int]) -> Optional[Dict[str, Any]]:
            if pid is None:
                return None
            if pid not in cache_prods:
                cache_prods[pid] = _obtener_snapshot_producto(conn, pid)
            return cache_prods[pid]

        items_enriquecidos: List[Dict[str, Any]] = []
        for raw_it in raw_items:
            cod = _limpiar_codigo_proveedor(raw_it.get("codigo_proveedor"))
            desc = str(raw_it.get("descripcion") or "").strip() or "Ítem sin descripción"
            desc_norm = normalizar_descripcion(desc)
            cant = float(raw_it.get("cantidad") or 1)
            if cant <= 0:
                cant = 1.0
            imp_linea = round(float(raw_it.get("importe_linea") or 0), 2)
            es_cero = bool(raw_it.get("es_informativo_cero", False)) or imp_linea <= 0

            mem = None
            if cod:
                c_low = cod.lower()
                mem = por_cod.get(c_low) or por_cod_sc.get(c_low.lstrip("0"))
            if mem is None and desc_norm:
                mem = por_desc.get(desc_norm)

            producto_id = None
            producto_nombre = None
            unidades_por_bulto = 1.0
            vinculo_memorizado = False
            es_desglose = False
            desglose_sugerido: Optional[List[Dict[str, Any]]] = None
            presentaciones_sugeridas: List[Dict[str, Any]] = []
            costo_actual = None
            costo_normal_actual = None
            costo_promo_actual = None
            precio_venta_actual = None

            if mem:
                es_modo_presentaciones = False
                raw_pres_mem: List[Dict[str, Any]] = []
                if mem.get("desglose_json"):
                    try:
                        parsed_desg = json.loads(mem["desglose_json"])
                        if isinstance(parsed_desg, list) and len(parsed_desg) > 0:
                            hidratado = []
                            for sub in parsed_desg:
                                sub_pid = sub.get("producto_id")
                                snap = _get_prod(int(sub_pid)) if sub_pid is not None else None
                                hidratado.append(
                                    {
                                        "producto_id": snap["producto_id"] if snap else None,
                                        "producto_nombre": (
                                            snap["producto_nombre"]
                                            if snap
                                            else str(sub.get("producto_nombre") or "")
                                        ),
                                        "multiplicador_cantidad": float(
                                            sub.get("multiplicador_cantidad") or 1
                                        ),
                                        "unidades_por_bulto": float(
                                            sub.get("unidades_por_bulto") or 1
                                        ),
                                        "porcentaje_importe": float(
                                            sub.get("porcentaje_importe") or (100.0 / len(parsed_desg))
                                        ),
                                        "costo_actual": snap["costo_actual"] if snap else None,
                                        "costo_normal_actual": snap["costo_normal_actual"] if snap else None,
                                        "costo_promo_actual": snap["costo_promo_actual"] if snap else None,
                                        "precio_venta_actual": snap["precio_venta_actual"] if snap else None,
                                    }
                                )
                            desglose_sugerido = hidratado
                            es_desglose = True
                            vinculo_memorizado = True
                            if len(hidratado) == 1 and hidratado[0]["producto_id"] is not None:
                                producto_id = hidratado[0]["producto_id"]
                                producto_nombre = hidratado[0]["producto_nombre"]
                                unidades_por_bulto = hidratado[0]["unidades_por_bulto"]
                                costo_actual = hidratado[0]["costo_actual"]
                                costo_normal_actual = hidratado[0]["costo_normal_actual"]
                                costo_promo_actual = hidratado[0]["costo_promo_actual"]
                                precio_venta_actual = hidratado[0]["precio_venta_actual"]
                        elif isinstance(parsed_desg, dict) and parsed_desg.get("tipo") == "presentaciones":
                            es_modo_presentaciones = True
                            raw_items_p = parsed_desg.get("items")
                            if isinstance(raw_items_p, list):
                                raw_pres_mem = [x for x in raw_items_p if isinstance(x, dict)]
                    except Exception:
                        desglose_sugerido = None

                if not vinculo_memorizado and mem.get("producto_id") is not None:
                    snap = _get_prod(mem["producto_id"])
                    if snap:
                        producto_id = snap["producto_id"]
                        producto_nombre = snap["producto_nombre"]
                        unidades_por_bulto = float(mem.get("unidades_por_bulto") or 1)
                        costo_actual = snap["costo_actual"]
                        costo_normal_actual = snap["costo_normal_actual"]
                        costo_promo_actual = snap["costo_promo_actual"]
                        precio_venta_actual = snap["precio_venta_actual"]
                        vinculo_memorizado = True

                if es_modo_presentaciones and raw_pres_mem:
                    vistos_pres: set = {producto_id} if producto_id is not None else set()
                    for p_mem in raw_pres_mem:
                        p_pid_raw = p_mem.get("producto_id")
                        if p_pid_raw is None:
                            continue
                        try:
                            p_pid = int(p_pid_raw)
                        except (ValueError, TypeError):
                            continue
                        if p_pid in vistos_pres:
                            continue
                        snap_pres = _get_prod(p_pid)
                        if not snap_pres:
                            # Ignorar silenciosamente productos eliminados o inexistentes
                            continue
                        vistos_pres.add(p_pid)
                        bulto_pres = float(p_mem.get("unidades_por_bulto") or 1)
                        if bulto_pres <= 0:
                            bulto_pres = 1.0
                        tc_pres = str(p_mem.get("tipo_costo") or "normal").strip().lower()
                        if tc_pres not in ("normal", "promo"):
                            tc_pres = "normal"
                        presentaciones_sugeridas.append(
                            {
                                "producto_id": snap_pres["producto_id"],
                                "producto_nombre": snap_pres["producto_nombre"],
                                "unidades_por_bulto": bulto_pres,
                                "tipo_costo": tc_pres,
                                "costo_unitario_final": 0.0,
                                "costo_actual": snap_pres["costo_actual"],
                                "costo_normal_actual": snap_pres["costo_normal_actual"],
                                "costo_promo_actual": snap_pres["costo_promo_actual"],
                                "precio_venta_actual": snap_pres["precio_venta_actual"],
                            }
                        )
                    if presentaciones_sugeridas:
                        vinculo_memorizado = True

            items_enriquecidos.append(
                {
                    "incluido": not es_cero,
                    "codigo_proveedor": cod,
                    "descripcion": desc,
                    "cantidad": cant,
                    "unidades_por_bulto": unidades_por_bulto,
                    "importe_linea_raw": imp_linea,
                    "es_informativo_cero": es_cero,
                    "producto_id": producto_id,
                    "producto_nombre": producto_nombre,
                    "vinculo_memorizado": vinculo_memorizado,
                    "es_desglose": es_desglose,
                    "desglose_sugerido": desglose_sugerido,
                    "presentaciones_sugeridas": presentaciones_sugeridas,
                    "costo_actual": costo_actual,
                    "costo_normal_actual": costo_normal_actual,
                    "costo_promo_actual": costo_promo_actual,
                    "precio_venta_actual": precio_venta_actual,
                }
            )

        impuestos_percep = round(float(extraido.get("impuestos_percepciones") or 0), 2)
        total_final_raw = round(float(extraido.get("total_final") or 0), 2)

        prorr = calcular_prorrateo_items(items_enriquecidos, total_final=total_final_raw)
        for it_out in prorr["items"]:
            imp_p = float(it_out.get("importe_prorrateado") or 0)
            cant_p = float(it_out.get("cantidad") or 1)
            for ps in it_out.get("presentaciones_sugeridas") or []:
                div_ps = cant_p * float(ps.get("unidades_por_bulto") or 1)
                ps["costo_unitario_final"] = (
                    _normalizar_monto(round(imp_p / div_ps, 2))
                    if imp_p > 0 and div_ps > 0
                    else 0.0
                )
        suma_activos = prorr["suma_subtotales_activos"]
        total_efectivo = prorr["total_final_efectivo"]
        dif_matematica = round(total_efectivo - round(suma_activos + impuestos_percep, 2), 2)

        return {
            "fecha_recepcion": fecha_hoy_argentina(),
            "preventista_sugerido": preventista_sugerido,
            "alias_criterio": criterio_alias,
            "alias_encontrado": criterio_alias is not None,
            "emisor_razon_social": emisor_rs,
            "emisor_cuit": emisor_cuit,
            "tipo_comprobante": tipo_comp,
            "numero_comprobante": num_comp,
            "condicion_pago": cond_pago,
            "subtotal_items": suma_activos,
            "impuestos_percepciones": impuestos_percep,
            "total_final": total_efectivo,
            "factor_prorrateo": prorr["factor_prorrateo"],
            "diferencia_prorrateo": prorr["diferencia_prorrateo"],
            "porcentaje_prorrateo": prorr["porcentaje_prorrateo"],
            "diferencia_matematica": dif_matematica,
            "posible_duplicado": posible_duplicado,
            "recepcion_duplicada_id": dup_id,
            "observaciones_extraccion": obs_ext,
            "items": prorr["items"],
        }
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def _crear_producto_en_tx(
    conn: Any,
    nombre: str,
    categoria: str,
    proveedor: str,
    unidad: str,
    costo_normal: Union[int, float],
    costo_promo: Optional[Union[int, float]],
    precio_venta: Union[int, float],
    fecha_act: str,
    actor: str,
) -> Dict[str, Any]:
    """Crea un producto dentro de una transacción abierta SIN ejecutar conn.commit()."""
    cn, cp, costo = _validar_par_costos(costo_normal, costo_promo)
    pv_norm = _normalizar_monto(precio_venta)
    margen_ratio = round((float(pv_norm) - float(costo)) / float(costo), 4) if float(costo) > 0 else 0.0
    cols_prod = _columnas_productos(conn)

    insert_cols = ["nombre", "categoria", "proveedor", "unidad", "costo", "precio_dia", "precio_noche"]
    insert_vals: List[Any] = [nombre, categoria, proveedor, unidad, costo, pv_norm, pv_norm]
    if "costo_normal" in cols_prod:
        insert_cols.append("costo_normal")
        insert_vals.append(cn)
    if "costo_promo" in cols_prod:
        insert_cols.append("costo_promo")
        insert_vals.append(cp)
    if _tiene_columna_margen_ratio(conn):
        insert_cols.append("margen_ratio")
        insert_vals.append(margen_ratio)
    insert_cols.extend(["activo", "fecha_actualizacion"])
    insert_vals.extend([1, fecha_act])
    if "fecha_costo_actualizado" in cols_prod:
        insert_cols.append("fecha_costo_actualizado")
        insert_vals.append(fecha_act)
    if "fecha_precio_actualizado" in cols_prod:
        insert_cols.append("fecha_precio_actualizado")
        insert_vals.append(fecha_act)

    ph = ", ".join(["?"] * len(insert_cols))
    cur = conn.execute(
        f"INSERT INTO productos ({', '.join(insert_cols)}) VALUES ({ph});",
        tuple(insert_vals),
    )
    nuevo_id = int(cur.lastrowid)

    if _tiene_tabla_producto_proveedores(conn) and proveedor.strip():
        cols_pp = _columnas_producto_proveedores(conn)
        pp_cols = ["producto_id", "proveedor", "costo", "nota", "fecha_actualizacion_costo"]
        pp_vals: List[Any] = [nuevo_id, proveedor.strip(), float(costo), None, fecha_act]
        if "es_principal" in cols_pp:
            pp_cols.append("es_principal")
            pp_vals.append(1)
        if "costo_normal" in cols_pp:
            pp_cols.append("costo_normal")
            pp_vals.append(float(cn))
        if "costo_promo" in cols_pp:
            pp_cols.append("costo_promo")
            pp_vals.append(float(cp) if cp is not None else None)
        conn.execute(
            f"INSERT OR IGNORE INTO producto_proveedores ({', '.join(pp_cols)}) VALUES ({', '.join(['?'] * len(pp_cols))});",
            tuple(pp_vals),
        )

    producto_creado = obtener_producto_por_id_turso(nuevo_id, conn=conn)
    if not producto_creado:
        raise ErrorAdminCatalogo("Fallo al recuperar el producto recién creado durante la recepción.")

    conn.execute(
        """
        INSERT INTO productos_auditoria (
            producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
        )
        VALUES (?, 'CREAR', NULL, ?, ?, ?);
        """,
        (nuevo_id, json.dumps(producto_creado, ensure_ascii=False), fecha_act, actor),
    )
    return producto_creado


def _upsert_memoria_codigo_en_tx(
    conn: Any,
    preventista: str,
    codigo_proveedor: Optional[str],
    descripcion_comprobante: str,
    producto_id: Optional[int],
    unidades_por_bulto: float,
    desglose_json: Optional[str],
    fecha_act: str,
) -> None:
    """Guarda o actualiza la memoria en producto_proveedor_codigos dentro de la transacción."""
    desc_norm = normalizar_descripcion(descripcion_comprobante)
    if not desc_norm:
        return
    cod = _limpiar_codigo_proveedor(codigo_proveedor)
    if cod:
        existente = conn.execute(
            """
            SELECT id FROM producto_proveedor_codigos
            WHERE LOWER(TRIM(preventista)) = LOWER(TRIM(?))
              AND LOWER(TRIM(COALESCE(codigo_proveedor, ''))) = LOWER(TRIM(?))
            LIMIT 1;
            """,
            (preventista, cod),
        ).fetchone()
    else:
        existente = conn.execute(
            """
            SELECT id FROM producto_proveedor_codigos
            WHERE LOWER(TRIM(preventista)) = LOWER(TRIM(?))
              AND codigo_proveedor IS NULL
              AND descripcion_normalizada = ?
            LIMIT 1;
            """,
            (preventista, desc_norm),
        ).fetchone()

    if existente:
        conn.execute(
            """
            UPDATE producto_proveedor_codigos
            SET descripcion_normalizada = ?,
                producto_id = ?,
                unidades_por_bulto = ?,
                desglose_json = ?,
                updated_at = ?
            WHERE id = ?;
            """,
            (desc_norm, producto_id, float(unidades_por_bulto), desglose_json, fecha_act, int(existente[0])),
        )
    else:
        conn.execute(
            """
            INSERT INTO producto_proveedor_codigos (
                preventista, codigo_proveedor, descripcion_normalizada,
                producto_id, unidades_por_bulto, desglose_json, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?);
            """,
            (preventista, cod, desc_norm, producto_id, float(unidades_por_bulto), desglose_json, fecha_act),
        )


def _upsert_alias_preventista_en_tx(
    conn: Any,
    preventista: str,
    emisor_cuit: Optional[str],
    emisor_razon_social: Optional[str],
    palabras_clave: Optional[str] = None,
    forzar_patron: bool = False,
) -> Optional[Dict[str, Any]]:
    """Inserta o actualiza de forma idempotente un alias emisor -> preventista en proveedor_aliases."""
    prev = str(preventista or "").strip()
    cuit = normalizar_cuit(emisor_cuit)
    rs = re.sub(r"\s+", " ", str(emisor_razon_social or "").strip().upper()) or None
    kw = re.sub(r"\s+", " ", str(palabras_clave or "").strip()) or None

    if not prev or prev.lower() == PROVEEDOR_SIN_BOLETA.lower() or (not cuit and not rs and not kw):
        return None

    target_id: Optional[int] = None

    if cuit:
        row_cuit = conn.execute(
            """
            SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave
            FROM proveedor_aliases
            WHERE REPLACE(REPLACE(COALESCE(cuit, ''), '-', ''), ' ', '') = ?
            ORDER BY id ASC
            LIMIT 1;
            """,
            (cuit,),
        ).fetchone()
        if row_cuit:
            eid = int(row_cuit[0])
            old_prev = str(row_cuit[1] or "").strip()
            old_rs = str(row_cuit[3]).strip() if row_cuit[3] is not None and str(row_cuit[3]).strip() else None
            old_kw = str(row_cuit[4]).strip() if row_cuit[4] is not None and str(row_cuit[4]).strip() else None
            if forzar_patron and rs:
                new_rs = rs
            elif old_prev.lower() == prev.lower() and old_rs:
                new_rs = old_rs
            else:
                new_rs = rs or old_rs
            new_kw = kw if kw is not None else old_kw
            conn.execute(
                """
                DELETE FROM proveedor_aliases
                WHERE id != ?
                  AND preventista_real = ?
                  AND COALESCE(cuit, '') = COALESCE(?, '')
                  AND COALESCE(razon_social_patron, '') = COALESCE(?, '');
                """,
                (eid, prev, cuit, new_rs),
            )
            conn.execute(
                """
                UPDATE proveedor_aliases
                SET preventista_real = ?, cuit = ?, razon_social_patron = ?, palabras_clave = ?
                WHERE id = ?;
                """,
                (prev, cuit, new_rs, new_kw, eid),
            )
            target_id = eid

    if target_id is None and not cuit and rs:
        row_rs = conn.execute(
            """
            SELECT id, cuit, palabras_clave
            FROM proveedor_aliases
            WHERE LOWER(TRIM(COALESCE(razon_social_patron, ''))) = LOWER(TRIM(?))
            ORDER BY id ASC
            LIMIT 1;
            """,
            (rs,),
        ).fetchone()
        if row_rs:
            eid = int(row_rs[0])
            old_cuit = normalizar_cuit(row_rs[1])
            old_kw = str(row_rs[2]).strip() if row_rs[2] is not None and str(row_rs[2]).strip() else None
            new_kw = kw if kw is not None else old_kw
            conn.execute(
                """
                DELETE FROM proveedor_aliases
                WHERE id != ?
                  AND preventista_real = ?
                  AND COALESCE(cuit, '') = COALESCE(?, '')
                  AND COALESCE(razon_social_patron, '') = COALESCE(?, '');
                """,
                (eid, prev, old_cuit, rs),
            )
            conn.execute(
                """
                UPDATE proveedor_aliases
                SET preventista_real = ?, razon_social_patron = ?, palabras_clave = ?
                WHERE id = ?;
                """,
                (prev, rs, new_kw, eid),
            )
            target_id = eid

    if target_id is None:
        row_ex = conn.execute(
            """
            SELECT id, palabras_clave
            FROM proveedor_aliases
            WHERE LOWER(TRIM(preventista_real)) = LOWER(TRIM(?))
              AND COALESCE(cuit, '') = COALESCE(?, '')
              AND LOWER(TRIM(COALESCE(razon_social_patron, ''))) = LOWER(TRIM(COALESCE(?, '')))
            LIMIT 1;
            """,
            (prev, cuit, rs),
        ).fetchone()
        if row_ex:
            eid = int(row_ex[0])
            old_kw = str(row_ex[1]).strip() if row_ex[1] is not None and str(row_ex[1]).strip() else None
            new_kw = kw if kw is not None else old_kw
            conn.execute(
                "UPDATE proveedor_aliases SET preventista_real = ?, palabras_clave = ? WHERE id = ?;",
                (prev, new_kw, eid),
            )
            target_id = eid
        else:
            cur_ins = conn.execute(
                """
                INSERT INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
                VALUES (?, ?, ?, ?);
                """,
                (prev, cuit, rs, kw),
            )
            target_id = int(cur_ins.lastrowid)

    saved_row = conn.execute(
        "SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave, created_at FROM proveedor_aliases WHERE id = ?;",
        (target_id,),
    ).fetchone()
    if not saved_row:
        return None
    return {
        "id": int(saved_row[0]),
        "preventista_real": str(saved_row[1]),
        "cuit": str(saved_row[2]) if saved_row[2] is not None else None,
        "razon_social_patron": str(saved_row[3]) if saved_row[3] is not None else None,
        "palabras_clave": str(saved_row[4]) if saved_row[4] is not None else None,
        "created_at": str(saved_row[5]) if saved_row[5] is not None else None,
    }


def listar_aliases_preventistas_turso(conn: Optional[Any] = None) -> List[Dict[str, Any]]:
    """Lista todos los aliases de preventistas registrados en proveedor_aliases."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True
    try:
        _verificar_tablas_recepcion(conn)
        rows = conn.execute(
            """
            SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave, created_at
            FROM proveedor_aliases
            ORDER BY preventista_real COLLATE NOCASE ASC, id ASC;
            """
        ).fetchall()
        return [
            {
                "id": int(r[0]),
                "preventista_real": str(r[1]),
                "cuit": str(r[2]) if r[2] is not None else None,
                "razon_social_patron": str(r[3]) if r[3] is not None else None,
                "palabras_clave": str(r[4]) if r[4] is not None else None,
                "created_at": str(r[5]) if r[5] is not None else None,
            }
            for r in rows
        ]
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def guardar_alias_preventista_turso(
    payload: Dict[str, Any],
    conn: Optional[Any] = None,
) -> Dict[str, Any]:
    """Crea o actualiza inmediatamente un alias de preventista en proveedor_aliases."""
    prev = str(payload.get("preventista_real") or "").strip()
    if not prev:
        raise ErrorValidacionRecepcion("El campo 'preventista_real' es obligatorio.")
    if prev.lower() == PROVEEDOR_SIN_BOLETA.lower():
        raise ErrorValidacionRecepcion(f"No se puede registrar un alias hacia '{PROVEEDOR_SIN_BOLETA}'.")

    cuit = normalizar_cuit(payload.get("cuit"))
    rs = re.sub(r"\s+", " ", str(payload.get("razon_social_patron") or "").strip().upper()) or None
    kw = re.sub(r"\s+", " ", str(payload.get("palabras_clave") or "").strip()) or None
    if not cuit and not rs and not kw:
        raise ErrorValidacionRecepcion(
            "Debe indicar al menos CUIT, razón social o palabras clave para asociar el alias."
        )

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True
    try:
        _verificar_tablas_recepcion(conn)
        alias_out = _upsert_alias_preventista_en_tx(
            conn,
            preventista=prev,
            emisor_cuit=cuit,
            emisor_razon_social=rs,
            palabras_clave=kw,
            forzar_patron=True,
        )
        try:
            conn.commit()
        except Exception:
            pass
        if not alias_out:
            raise ErrorValidacionRecepcion("No se pudo guardar el alias de preventista.")
        return {
            "alias": alias_out,
            "mensaje": f"Alias asociado correctamente a '{prev}'.",
        }
    except (ErrorValidacionRecepcion, ErrorEsquemaNoPreparado):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as exc:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorRecepcion(f"Error al guardar alias de preventista: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def _resolver_precio_venta_input(entry: Dict[str, Any]) -> Any:
    """Obtiene el PVP manual solicitado en un ítem o presentación (soporta precio_venta y precio_venta_nuevo)."""
    if "precio_venta" in entry and entry["precio_venta"] is not None:
        return entry["precio_venta"]
    if "precio_venta_nuevo" in entry and entry["precio_venta_nuevo"] is not None:
        return entry["precio_venta_nuevo"]
    return None


def _resolver_activar_preventista(entry: Dict[str, Any]) -> bool:
    """Resuelve el flag de activación de preventista soportando activar_preventista y activar_como_actual."""
    if entry.get("activar_preventista") is not None:
        return bool(entry["activar_preventista"])
    if entry.get("activar_como_actual") is not None:
        return bool(entry["activar_como_actual"])
    return True


def _validar_precio_venta_positivo(pv_raw: Any, etiqueta: str) -> Union[int, float]:
    """Valida que un precio de venta sea numérico finito y estrictamente > 0."""
    try:
        if isinstance(pv_raw, bool) or pv_raw is None:
            raise ValueError
        if isinstance(pv_raw, str) and not pv_raw.strip():
            raise ValueError
        pv_f = round(float(pv_raw), 2)
        if pv_f <= 0:
            raise ValueError
    except (ValueError, TypeError) as exc:
        raise ErrorValidacionRecepcion(
            f"{etiqueta}: el precio de venta debe ser un número mayor a cero."
        ) from exc
    return _normalizar_monto(pv_f)


def _prevalidar_entrada_catalogo_en_tx(
    conn: Any,
    entry: Dict[str, Any],
    costo_u: float,
    preventista: str,
    etiqueta: str,
    nombres_nuevos_vistos: set,
    pids_en_tarjeta: set,
    exigir_vinculo: bool = False,
) -> None:
    """Prevalida atómicamente reglas de catálogo, costos Mig 017, PVP manual y duplicados antes de escribir."""
    tipo_costo = str(entry.get("tipo_costo") or "normal").strip().lower()
    if tipo_costo not in ("normal", "promo"):
        raise ErrorValidacionRecepcion(f"{etiqueta}: tipo_costo debe ser 'normal' o 'promo'.")
    entry["tipo_costo"] = tipo_costo

    nuevo_prod = entry.get("crear_producto_nuevo")
    if nuevo_prod is not None:
        nom_nuevo = str(nuevo_prod.get("nombre") or "").strip()
        if not nom_nuevo:
            raise ErrorValidacionRecepcion(f"{etiqueta}: el nombre del nuevo producto es obligatorio.")
        if nom_nuevo.lower() in nombres_nuevos_vistos:
            raise ErrorDuplicadoProducto(
                f"El producto nuevo '{nom_nuevo}' aparece duplicado en la misma recepción."
            )
        nombres_nuevos_vistos.add(nom_nuevo.lower())

        dup_db = conn.execute(
            "SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE;",
            (nom_nuevo,),
        ).fetchone()
        if dup_db:
            raise ErrorDuplicadoProducto(
                f"Ya existe un producto en el catálogo con el nombre '{nom_nuevo}'."
            )

        pv_nuevo_raw = nuevo_prod.get("precio_venta")
        if pv_nuevo_raw is None:
            pv_nuevo_raw = _resolver_precio_venta_input(entry)
        _validar_precio_venta_positivo(pv_nuevo_raw, etiqueta)

        if tipo_costo == "promo":
            cn_raw = nuevo_prod.get("costo_normal_opcional")
            if cn_raw is None:
                cn_raw = entry.get("costo_normal_override")
            if cn_raw is None:
                raise ErrorValidacionRecepcion(
                    f"{etiqueta}: al crear un producto en Promo debe indicar el Costo Normal (sin desc.)."
                )
            _validar_par_costos(cn_raw, costo_u)
        else:
            _validar_par_costos(costo_u, None)
    elif entry.get("producto_id") is not None:
        pid = int(entry["producto_id"])
        if pid in pids_en_tarjeta:
            raise ErrorValidacionRecepcion(
                f"{etiqueta}: el producto #{pid} está duplicado dentro del mismo renglón y sus presentaciones."
            )
        pids_en_tarjeta.add(pid)

        prod_ex = obtener_producto_por_id_turso(pid, conn=conn)
        if not prod_ex:
            raise ProductoNoEncontrado(f"{etiqueta}: no existe ningún producto con ID {pid}.")

        if bool(entry.get("actualizar_catalogo", True)):
            if tipo_costo == "promo":
                cn_override = entry.get("costo_normal_override")
                if cn_override is not None:
                    cn_check = cn_override
                else:
                    sup_match = next(
                        (
                            s
                            for s in (prod_ex.get("proveedores") or [])
                            if s["proveedor"].strip().lower() == preventista.lower()
                        ),
                        None,
                    )
                    cn_check = (
                        sup_match.get("costo_normal", sup_match["costo"])
                        if sup_match
                        else prod_ex.get("costo_normal", prod_ex["costo"])
                    )
                _validar_par_costos(cn_check, costo_u)
            else:
                _validar_par_costos(costo_u, None)

            pv_in = _resolver_precio_venta_input(entry)
            if pv_in is not None:
                _validar_precio_venta_positivo(pv_in, etiqueta)
    elif exigir_vinculo:
        raise ErrorValidacionRecepcion(
            f"{etiqueta}: debe vincular un producto del catálogo o crear uno nuevo."
        )


def _sincronizar_catalogo_y_pvp_en_tx(
    conn: Any,
    entry: Dict[str, Any],
    costo_u: Union[int, float],
    preventista: str,
    fecha_act: str,
    actor: str,
) -> Dict[str, Any]:
    """Helper único reutilizable para sincronizar catálogo + PVP manual en ítems principales y presentaciones."""
    tipo_costo = entry["tipo_costo"]
    activar = _resolver_activar_preventista(entry)
    actualizar_catalogo = bool(entry.get("actualizar_catalogo", True))
    nuevo_prod = entry.get("crear_producto_nuevo")
    producto_id = int(entry["producto_id"]) if entry.get("producto_id") is not None else None
    producto_nombre = str(entry.get("producto_nombre") or "").strip() or None

    if nuevo_prod is not None:
        nom_nuevo = str(nuevo_prod["nombre"]).strip()
        cat_nueva = str(nuevo_prod.get("categoria") or "Otros").strip() or "Otros"
        uni_nueva = str(nuevo_prod.get("unidad") or "Unidad").strip() or "Unidad"
        pv_raw = nuevo_prod.get("precio_venta")
        if pv_raw is None:
            pv_raw = _resolver_precio_venta_input(entry)
        pv_nuevo = _validar_precio_venta_positivo(pv_raw, nom_nuevo)
        if tipo_costo == "promo":
            cn_val = nuevo_prod.get("costo_normal_opcional")
            if cn_val is None:
                cn_val = entry.get("costo_normal_override")
            cp_val: Optional[Union[int, float]] = costo_u
        else:
            cn_val = costo_u
            cp_val = None

        creado = _crear_producto_en_tx(
            conn,
            nombre=nom_nuevo,
            categoria=cat_nueva,
            proveedor=preventista,
            unidad=uni_nueva,
            costo_normal=cn_val,
            costo_promo=cp_val,
            precio_venta=pv_nuevo,
            fecha_act=fecha_act,
            actor=actor,
        )
        return {
            "producto_id": int(creado["id_producto"]),
            "producto_nombre": creado["nombre"],
            "actualizo_flag": 1,
            "creado": True,
            "actualizado": False,
            "pv_actualizado": False,
        }

    if producto_id is not None:
        anterior = obtener_producto_por_id_turso(producto_id, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {producto_id}.")
        producto_nombre = anterior["nombre"]

        if actualizar_catalogo:
            if tipo_costo == "promo":
                cn_override = entry.get("costo_normal_override")
                if cn_override is not None:
                    cn_usar = float(cn_override)
                else:
                    sup_match = next(
                        (
                            s
                            for s in (anterior.get("proveedores") or [])
                            if s["proveedor"].strip().lower() == preventista.lower()
                        ),
                        None,
                    )
                    cn_usar = float(
                        sup_match.get("costo_normal", sup_match["costo"])
                        if sup_match
                        else anterior.get("costo_normal", anterior["costo"])
                    )
                cn_val, cp_val, costo_ef = _validar_par_costos(cn_usar, costo_u)
            else:
                cn_val, cp_val, costo_ef = _validar_par_costos(costo_u, None)

            _upsert_cotizacion_interna(
                conn,
                id_producto=producto_id,
                proveedor=preventista,
                costo=float(costo_ef),
                fecha_act=fecha_act,
                actualizar_nota=False,
                activar=activar,
                costo_normal=float(cn_val),
                costo_promo=float(cp_val) if cp_val is not None else None,
            )
            sincronizar_proveedor_activo(
                conn,
                id_producto=producto_id,
                fecha_act=fecha_act,
                costo_anterior_override=float(anterior.get("costo", 0)),
                costo_normal_anterior_override=float(
                    anterior.get("costo_normal", anterior.get("costo", 0))
                ),
                costo_promo_anterior_override=anterior.get("costo_promo"),
            )

            pv_actualizado = False
            pv_in = _resolver_precio_venta_input(entry)
            if pv_in is not None:
                nuevo_pv = _validar_precio_venta_positivo(pv_in, producto_nombre)
                pv_ant_db = float(anterior.get("precio_venta", anterior.get("precio_dia", 0)) or 0)
                if float(nuevo_pv) > 0 and abs(float(nuevo_pv) - pv_ant_db) > 0.005:
                    cols_p = _columnas_productos(conn)
                    sets_pv = ["precio_dia = ?", "precio_noche = ?", "fecha_actualizacion = ?"]
                    args_pv: List[Any] = [nuevo_pv, nuevo_pv, fecha_act]
                    if "fecha_precio_actualizado" in cols_p:
                        sets_pv.append("fecha_precio_actualizado = ?")
                        args_pv.append(fecha_act)
                    if _tiene_columna_margen_ratio(conn):
                        row_c = conn.execute(
                            "SELECT costo FROM productos WHERE id = ?;", (producto_id,)
                        ).fetchone()
                        c_act = float(row_c[0] or 0) if row_c else 0.0
                        nuevo_m = (
                            round((float(nuevo_pv) - c_act) / c_act, 4) if c_act > 0 else 0.0
                        )
                        sets_pv.append("margen_ratio = ?")
                        args_pv.append(nuevo_m)
                    args_pv.append(producto_id)
                    conn.execute(
                        f"UPDATE productos SET {', '.join(sets_pv)} WHERE id = ?;",
                        tuple(args_pv),
                    )
                    pv_actualizado = True

            posterior = obtener_producto_por_id_turso(producto_id, conn=conn)
            conn.execute(
                """
                INSERT INTO productos_auditoria (
                    producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
                )
                VALUES (?, 'EDITAR', ?, ?, ?, ?);
                """,
                (
                    producto_id,
                    json.dumps(anterior, ensure_ascii=False),
                    json.dumps(posterior, ensure_ascii=False),
                    fecha_act,
                    actor,
                ),
            )
            return {
                "producto_id": producto_id,
                "producto_nombre": producto_nombre,
                "actualizo_flag": 1,
                "creado": False,
                "actualizado": True,
                "pv_actualizado": pv_actualizado,
            }

        return {
            "producto_id": producto_id,
            "producto_nombre": producto_nombre,
            "actualizo_flag": 0,
            "creado": False,
            "actualizado": False,
            "pv_actualizado": False,
        }

    return {
        "producto_id": None,
        "producto_nombre": producto_nombre,
        "actualizo_flag": 0,
        "creado": False,
        "actualizado": False,
        "pv_actualizado": False,
    }


def guardar_recepcion_turso(
    payload: Dict[str, Any],
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Persiste una recepción de mercadería y sincroniza catálogo + memoria en una única transacción."""
    es_sin_boleta = bool(payload.get("es_sin_boleta", False))
    preventista = str(payload.get("preventista") or "").strip()
    if not preventista:
        raise ErrorValidacionRecepcion("El campo 'preventista' es obligatorio.")

    fecha_recepcion = normalizar_fecha_recepcion(payload.get("fecha_recepcion"))
    emisor_rs = (
        str(payload.get("emisor_razon_social")).strip()
        if payload.get("emisor_razon_social")
        else None
    )
    emisor_cuit = normalizar_cuit(payload.get("emisor_cuit"))
    tipo_comp = (
        str(payload.get("tipo_comprobante")).strip()
        if payload.get("tipo_comprobante")
        else ("SIN BOLETA" if es_sin_boleta else None)
    )
    num_comp = (
        str(payload.get("numero_comprobante")).strip()
        if payload.get("numero_comprobante")
        else None
    )
    cond_pago = (
        str(payload.get("condicion_pago")).strip()
        if payload.get("condicion_pago")
        else None
    )
    observaciones = (
        str(payload.get("observaciones")).strip()
        if payload.get("observaciones")
        else None
    )

    raw_items = payload.get("items") or []
    items_activos_raw = [it for it in raw_items if it.get("incluido", True) is not False]
    if not items_activos_raw:
        raise ErrorValidacionRecepcion("La recepción debe incluir al menos un ítem activo.")

    # Validar y resolver importes prorrateados + costo unitario final (presentaciones NO suman al total)
    total_final_in = payload.get("total_final")
    total_final_num = round(float(total_final_in), 2) if total_final_in is not None else 0.0
    if total_final_num < 0:
        raise ErrorValidacionRecepcion("El total final no puede ser negativo.")

    for idx_chk, it_chk in enumerate(items_activos_raw, start=1):
        cant_chk = float(it_chk.get("cantidad") or 0)
        bulto_chk = float(it_chk.get("unidades_por_bulto") or 0) if "unidades_por_bulto" in it_chk and it_chk["unidades_por_bulto"] is not None else 1.0
        if cant_chk <= 0 or bulto_chk <= 0:
            raise ErrorValidacionRecepcion(
                f"Ítem #{idx_chk}: cantidad y unidades por bulto deben ser mayores a cero."
            )
        if float(it_chk.get("importe_linea_raw") or 0) < 0:
            raise ErrorValidacionRecepcion(
                f"Ítem #{idx_chk}: el importe del renglón no puede ser negativo."
            )

    todos_tienen_prorr = all(
        it.get("importe_prorrateado") is not None and float(it.get("importe_prorrateado") or 0) >= 0
        for it in items_activos_raw
    )
    suma_prorr_in = (
        round(sum(float(it.get("importe_prorrateado") or 0) for it in items_activos_raw), 2)
        if todos_tienen_prorr
        else 0.0
    )

    if todos_tienen_prorr and total_final_num > 0 and abs(suma_prorr_in - total_final_num) <= 0.02:
        items_calc: List[Dict[str, Any]] = []
        for it in items_activos_raw:
            copia = dict(it)
            cant = float(copia.get("cantidad") or 0)
            bulto = float(copia.get("unidades_por_bulto") or 1)
            imp_raw = round(float(copia.get("importe_linea_raw") or copia.get("importe_prorrateado") or 0), 2)
            imp_prorr = round(float(copia["importe_prorrateado"]), 2)
            copia["cantidad"] = cant
            copia["unidades_por_bulto"] = bulto
            copia["importe_linea_raw"] = imp_raw
            copia["importe_prorrateado"] = imp_prorr
            items_calc.append(copia)

        diff_c = int(round(total_final_num * 100)) - sum(int(round(i["importe_prorrateado"] * 100)) for i in items_calc)
        if diff_c != 0 and items_calc:
            idx_max = max(range(len(items_calc)), key=lambda i: (items_calc[i]["importe_prorrateado"], -i))
            items_calc[idx_max]["importe_prorrateado"] = round(
                items_calc[idx_max]["importe_prorrateado"] + diff_c / 100.0, 2
            )
        for it in items_calc:
            divisor = it["cantidad"] * it["unidades_por_bulto"]
            it["costo_unitario_final"] = _normalizar_monto(round(it["importe_prorrateado"] / divisor, 2))
        subtotal_raw_final = round(sum(i["importe_linea_raw"] for i in items_calc), 2)
        total_final_efectivo = total_final_num
    else:
        prorr = calcular_prorrateo_items(items_activos_raw, total_final=total_final_num if total_final_num > 0 else None)
        items_calc = prorr["items"]
        subtotal_raw_final = prorr["suma_subtotales_activos"]
        total_final_efectivo = prorr["total_final_efectivo"]

    impuestos_percep_in = payload.get("impuestos_percepciones")
    if impuestos_percep_in is not None:
        impuestos_percep = round(float(impuestos_percep_in), 2)
    else:
        impuestos_percep = round(total_final_efectivo - subtotal_raw_final, 2)

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tablas_recepcion(conn)
        _asegurar_tabla_auditoria(conn)

        posible_duplicado, _ = _verificar_duplicado(conn, preventista, num_comp)

        # PRE-VALIDACIÓN ATÓMICA COMPLETA (ÍTEMS PRINCIPALES + PRESENTACIONES) ANTES DE ESCRIBIR
        nombres_nuevos_vistos: set = set()
        for idx, it in enumerate(items_calc, start=1):
            desc = str(it.get("descripcion_comprobante") or it.get("descripcion") or "").strip()
            if not desc:
                raise ErrorValidacionRecepcion(f"Ítem #{idx}: la descripción del comprobante es obligatoria.")
            it["descripcion_comprobante"] = desc

            raw_pres_list = it.get("presentaciones") or []
            if not isinstance(raw_pres_list, list):
                raise ErrorValidacionRecepcion(f"Ítem #{idx}: 'presentaciones' debe ser una lista.")
            if bool(it.get("es_desglose", False)) and len(raw_pres_list) > 0:
                raise ErrorValidacionRecepcion(
                    f"Ítem #{idx}: no se puede combinar desglose de combo y presentaciones adicionales en el mismo renglón."
                )

            pids_en_tarjeta: set = set()
            _prevalidar_entrada_catalogo_en_tx(
                conn=conn,
                entry=it,
                costo_u=float(it["costo_unitario_final"]),
                preventista=preventista,
                etiqueta=f"Ítem #{idx}",
                nombres_nuevos_vistos=nombres_nuevos_vistos,
                pids_en_tarjeta=pids_en_tarjeta,
                exigir_vinculo=False,
            )

            pres_preparadas: List[Dict[str, Any]] = []
            cant_padre = float(it["cantidad"])
            imp_prorr_padre = float(it["importe_prorrateado"])
            for p_idx, raw_pres in enumerate(raw_pres_list, start=1):
                pres = dict(raw_pres) if isinstance(raw_pres, dict) else {}
                bulto_pres = float(pres.get("unidades_por_bulto") or 0)
                if cant_padre <= 0 or bulto_pres <= 0:
                    raise ErrorValidacionRecepcion(
                        f"Ítem #{idx} · Presentación #{p_idx}: unidades por bulto debe ser mayor a cero."
                    )
                costo_pres = _normalizar_monto(round(imp_prorr_padre / (cant_padre * bulto_pres), 2))
                pres["unidades_por_bulto"] = bulto_pres
                pres["costo_unitario_final"] = costo_pres
                _prevalidar_entrada_catalogo_en_tx(
                    conn=conn,
                    entry=pres,
                    costo_u=float(costo_pres),
                    preventista=preventista,
                    etiqueta=f"Ítem #{idx} · Presentación #{p_idx}",
                    nombres_nuevos_vistos=nombres_nuevos_vistos,
                    pids_en_tarjeta=pids_en_tarjeta,
                    exigir_vinculo=True,
                )
                pres_preparadas.append(pres)
            it["_presentaciones_calc"] = pres_preparadas

        # EJECUCIÓN TRANSACCIONAL ATÓMICA (UN SOLO COMMIT AL FINAL)
        fecha_act = _fecha_actual_utc()

        cur_rec = conn.execute(
            """
            INSERT INTO compras_recepciones (
                fecha_recepcion, preventista, es_sin_boleta, emisor_razon_social,
                emisor_cuit, tipo_comprobante, numero_comprobante, condicion_pago,
                subtotal_raw, impuestos_percepciones, total_final, observaciones, usuario
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                fecha_recepcion,
                preventista,
                1 if es_sin_boleta else 0,
                emisor_rs,
                emisor_cuit,
                tipo_comp,
                num_comp,
                cond_pago,
                subtotal_raw_final,
                impuestos_percep,
                total_final_efectivo,
                observaciones,
                actor,
            ),
        )
        recepcion_id = int(cur_rec.lastrowid)

        productos_creados = 0
        costos_actualizados = 0
        precios_venta_actualizados = 0
        items_guardados = 0
        stock_actualizados_ids: set = set()
        desglose_grupos: Dict[str, List[Dict[str, Any]]] = {}

        from db.stock import now_utc_iso, round3, tiene_esquema_stock
        esquema_stock_ok = tiene_esquema_stock(conn)
        motivo_stock_rec = f"Recepción {preventista}" + (f" #{num_comp}" if num_comp else "")

        def _sumar_stock_recepcion_si_corresponde(
            pid_rec: Optional[int],
            cant_rec: float,
            bulto_rec: float,
            sumar_flag: Any,
        ) -> None:
            if not esquema_stock_ok or pid_rec is None or sumar_flag is False:
                return
            delta = round3(float(cant_rec) * float(bulto_rec))
            if delta <= 0:
                return
            row_st = conn.execute(
                "SELECT COALESCE(controla_stock, 0), COALESCE(stock_actual, 0) FROM productos WHERE id = ?;",
                (int(pid_rec),),
            ).fetchone()
            if not row_st or int(row_st[0] or 0) != 1:
                return
            stock_ant = round3(row_st[1] if row_st[1] is not None else 0.0)
            stock_nuevo = round3(stock_ant + delta)
            ts_now = now_utc_iso()
            conn.execute(
                """
                UPDATE productos
                SET stock_actual = ?, fecha_stock_actualizado = ?
                WHERE id = ?;
                """,
                (stock_nuevo, ts_now, int(pid_rec)),
            )
            conn.execute(
                """
                INSERT INTO stock_movimientos (
                    producto_id, fecha_hora_utc, tipo, cantidad_delta,
                    stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                    motivo, usuario
                )
                VALUES (?, ?, 'recepcion', ?, ?, ?, 'recepcion', ?, ?, ?);
                """,
                (
                    int(pid_rec),
                    ts_now,
                    delta,
                    stock_ant,
                    stock_nuevo,
                    str(recepcion_id),
                    motivo_stock_rec,
                    actor or "sistema",
                ),
            )
            stock_actualizados_ids.add(int(pid_rec))

        for it in items_calc:
            costo_u = _normalizar_monto(it["costo_unitario_final"])
            tipo_costo = it["tipo_costo"]
            es_desg_flag = 1 if bool(it.get("es_desglose", False)) else 0
            cod_prov = _limpiar_codigo_proveedor(it.get("codigo_proveedor"))

            sync_main = _sincronizar_catalogo_y_pvp_en_tx(
                conn=conn,
                entry=it,
                costo_u=costo_u,
                preventista=preventista,
                fecha_act=fecha_act,
                actor=actor,
            )
            producto_id = sync_main["producto_id"]
            producto_nombre = sync_main["producto_nombre"]
            if sync_main["creado"]:
                productos_creados += 1
            if sync_main["actualizado"]:
                costos_actualizados += 1
            if sync_main["pv_actualizado"]:
                precios_venta_actualizados += 1

            conn.execute(
                """
                INSERT INTO compras_recepciones_items (
                    recepcion_id, codigo_proveedor, descripcion_comprobante, producto_id,
                    producto_nombre, es_desglose, cantidad, unidades_por_bulto,
                    importe_linea_raw, importe_prorrateado, costo_unitario_final,
                    tipo_costo, actualizo_catalogo
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    recepcion_id,
                    cod_prov,
                    it["descripcion_comprobante"],
                    producto_id,
                    producto_nombre,
                    es_desg_flag,
                    float(it["cantidad"]),
                    float(it["unidades_por_bulto"]),
                    float(it["importe_linea_raw"]),
                    float(it["importe_prorrateado"]),
                    float(costo_u),
                    tipo_costo,
                    sync_main["actualizo_flag"],
                ),
            )
            items_guardados += 1

            _sumar_stock_recepcion_si_corresponde(
                producto_id,
                float(it["cantidad"]),
                float(it["unidades_por_bulto"]),
                it.get("sumar_stock", True),
            )

            # Procesar presentaciones adicionales del renglón (es_desglose = 2, importe = 0)
            pres_mem_items: List[Dict[str, Any]] = []
            for pres in it.get("_presentaciones_calc") or []:
                costo_pres = _normalizar_monto(pres["costo_unitario_final"])
                sync_pres = _sincronizar_catalogo_y_pvp_en_tx(
                    conn=conn,
                    entry=pres,
                    costo_u=costo_pres,
                    preventista=preventista,
                    fecha_act=fecha_act,
                    actor=actor,
                )
                if sync_pres["creado"]:
                    productos_creados += 1
                if sync_pres["actualizado"]:
                    costos_actualizados += 1
                if sync_pres["pv_actualizado"]:
                    precios_venta_actualizados += 1

                conn.execute(
                    """
                    INSERT INTO compras_recepciones_items (
                        recepcion_id, codigo_proveedor, descripcion_comprobante, producto_id,
                        producto_nombre, es_desglose, cantidad, unidades_por_bulto,
                        importe_linea_raw, importe_prorrateado, costo_unitario_final,
                        tipo_costo, actualizo_catalogo
                    )
                    VALUES (?, ?, ?, ?, ?, 2, ?, ?, 0, 0, ?, ?, ?);
                    """,
                    (
                        recepcion_id,
                        cod_prov,
                        it["descripcion_comprobante"],
                        sync_pres["producto_id"],
                        sync_pres["producto_nombre"],
                        float(it["cantidad"]),
                        float(pres["unidades_por_bulto"]),
                        float(costo_pres),
                        pres["tipo_costo"],
                        sync_pres["actualizo_flag"],
                    ),
                )
                items_guardados += 1

                _sumar_stock_recepcion_si_corresponde(
                    sync_pres["producto_id"],
                    float(it["cantidad"]),
                    float(pres["unidades_por_bulto"]),
                    pres.get("sumar_stock", True),
                )

                if sync_pres["producto_id"] is not None:
                    pres_mem_items.append(
                        {
                            "producto_id": int(sync_pres["producto_id"]),
                            "unidades_por_bulto": float(pres["unidades_por_bulto"]),
                            "tipo_costo": pres["tipo_costo"],
                        }
                    )

            # Acumular memoria de códigos / presentaciones / desgloses si no es sin boleta
            if not es_sin_boleta and (producto_id is not None or pres_mem_items):
                if es_desg_flag == 1 and producto_id is not None:
                    gkey = str(
                        it.get("grupo_desglose")
                        or f"{cod_prov or ''}|{normalizar_descripcion(it['descripcion_comprobante'])}"
                    )
                    desglose_grupos.setdefault(gkey, []).append(
                        {
                            "codigo_proveedor": cod_prov,
                            "descripcion_comprobante": it["descripcion_comprobante"],
                            "producto_id": producto_id,
                            "producto_nombre": producto_nombre,
                            "cantidad": float(it["cantidad"]),
                            "cantidad_linea_original": float(
                                it.get("cantidad_linea_original") or it["cantidad"] or 1
                            ),
                            "unidades_por_bulto": float(it["unidades_por_bulto"]),
                            "importe_prorrateado": float(it["importe_prorrateado"]),
                        }
                    )
                else:
                    desg_mem_json = (
                        json.dumps(
                            {"tipo": "presentaciones", "items": pres_mem_items},
                            ensure_ascii=False,
                        )
                        if pres_mem_items
                        else None
                    )
                    _upsert_memoria_codigo_en_tx(
                        conn,
                        preventista=preventista,
                        codigo_proveedor=cod_prov,
                        descripcion_comprobante=it["descripcion_comprobante"],
                        producto_id=producto_id,
                        unidades_por_bulto=float(it["unidades_por_bulto"]),
                        desglose_json=desg_mem_json,
                        fecha_act=fecha_act,
                    )

        # Persistir memoria de combos desglosados en producto_proveedor_codigos
        if not es_sin_boleta:
            for subs in desglose_grupos.values():
                total_grupo_imp = sum(s["importe_prorrateado"] for s in subs)
                cant_orig = subs[0]["cantidad_linea_original"] or 1.0
                plantilla = []
                for s in subs:
                    pct = (
                        round((s["importe_prorrateado"] / total_grupo_imp) * 100.0, 4)
                        if total_grupo_imp > 0
                        else round(100.0 / len(subs), 4)
                    )
                    plantilla.append(
                        {
                            "producto_id": s["producto_id"],
                            "producto_nombre": s["producto_nombre"],
                            "multiplicador_cantidad": round(s["cantidad"] / cant_orig, 4),
                            "unidades_por_bulto": s["unidades_por_bulto"],
                            "porcentaje_importe": pct,
                        }
                    )
                prim_pid = subs[0]["producto_id"] if len(subs) == 1 else None
                prim_bulto = subs[0]["unidades_por_bulto"] if len(subs) == 1 else 1.0
                _upsert_memoria_codigo_en_tx(
                    conn,
                    preventista=preventista,
                    codigo_proveedor=subs[0]["codigo_proveedor"],
                    descripcion_comprobante=subs[0]["descripcion_comprobante"],
                    producto_id=prim_pid,
                    unidades_por_bulto=prim_bulto,
                    desglose_json=json.dumps(plantilla, ensure_ascii=False),
                    fecha_act=fecha_act,
                )

            if payload.get("recordar_alias", True) is not False:
                _upsert_alias_preventista_en_tx(conn, preventista, emisor_cuit, emisor_rs)

        try:
            conn.commit()
        except Exception:
            pass

        detalle = obtener_recepcion_por_id_turso(recepcion_id, conn=conn)
        productos_stock_actualizados = len(stock_actualizados_ids)
        partes_msg = [
            f"Recepción #{recepcion_id} guardada",
            f"{costos_actualizados} costo(s) actualizado(s)",
        ]
        if precios_venta_actualizados > 0:
            partes_msg.append(f"{precios_venta_actualizados} precio(s) de venta actualizado(s)")
        if productos_stock_actualizados > 0:
            partes_msg.append(f"{productos_stock_actualizados} stock(s) sumado(s)")
        partes_msg.append(f"{productos_creados} producto(s) creado(s).")
        return {
            "recepcion": detalle,
            "productos_creados": productos_creados,
            "productos_actualizados": costos_actualizados,
            "costos_actualizados": costos_actualizados,
            "precios_venta_actualizados": precios_venta_actualizados,
            "productos_stock_actualizados": productos_stock_actualizados,
            "items_guardados": items_guardados,
            "posible_duplicado": posible_duplicado,
            "mensaje": " · ".join(partes_msg),
        }

    except (
        ErrorValidacionRecepcion,
        ErrorValidacionProducto,
        ErrorDuplicadoProducto,
        ProductoNoEncontrado,
        ErrorEsquemaNoPreparado,
    ):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as exc:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorRecepcion(f"Error al guardar recepción de mercadería: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def _mapear_fila_recepcion(row: Any, cantidad_items: int = 0) -> Dict[str, Any]:
    return {
        "id": int(row[0]),
        "fecha_recepcion": str(row[1]),
        "preventista": str(row[2]),
        "es_sin_boleta": bool(int(row[3] or 0) == 1),
        "emisor_razon_social": str(row[4]) if row[4] is not None else None,
        "emisor_cuit": str(row[5]) if row[5] is not None else None,
        "tipo_comprobante": str(row[6]) if row[6] is not None else None,
        "numero_comprobante": str(row[7]) if row[7] is not None else None,
        "condicion_pago": str(row[8]) if row[8] is not None else None,
        "subtotal_raw": round(float(row[9] or 0), 2),
        "impuestos_percepciones": round(float(row[10] or 0), 2),
        "total_final": round(float(row[11] or 0), 2),
        "observaciones": str(row[12]) if row[12] is not None else None,
        "usuario": str(row[13]) if row[13] is not None else None,
        "created_at": str(row[14]) if row[14] is not None else None,
        "cantidad_items": int(cantidad_items),
    }


def _mapear_fila_item(row: Any) -> Dict[str, Any]:
    raw_desg = int(row[6] or 0)
    es_desglose_out: Union[bool, int] = 2 if raw_desg == 2 else bool(raw_desg == 1)
    return {
        "id": int(row[0]),
        "recepcion_id": int(row[1]),
        "codigo_proveedor": str(row[2]) if row[2] is not None else None,
        "descripcion_comprobante": str(row[3]),
        "producto_id": int(row[4]) if row[4] is not None else None,
        "producto_nombre": str(row[5]) if row[5] is not None else None,
        "es_desglose": es_desglose_out,
        "cantidad": float(row[7] or 1),
        "unidades_por_bulto": float(row[8] or 1),
        "importe_linea_raw": round(float(row[9] or 0), 2),
        "importe_prorrateado": round(float(row[10] or 0), 2),
        "costo_unitario_final": _normalizar_monto(row[11] or 0),
        "tipo_costo": str(row[12] or "normal"),
        "actualizo_catalogo": bool(int(row[13] or 0) == 1),
    }


def listar_recepciones_turso(
    conn: Optional[Any] = None,
    preventista: Optional[str] = None,
    busqueda: Optional[str] = None,
    desde: Optional[str] = None,
    hasta: Optional[str] = None,
    limit: int = 50,
    offset: int = 0,
) -> Dict[str, Any]:
    """Lista recepciones de mercadería con filtros opcionales y conteo de ítems."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        existe = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='compras_recepciones';"
        ).fetchone()
        if not existe:
            return {
                "total": 0,
                "recepciones": [],
                "resumen": _crear_resumen_recepciones_vacio(),
            }

        condiciones = ["1=1"]
        params: List[Any] = []

        if preventista and preventista.strip() and preventista.strip().upper() != "TODOS":
            condiciones.append("LOWER(TRIM(r.preventista)) = LOWER(TRIM(?))")
            params.append(preventista.strip())

        if desde and desde.strip():
            condiciones.append("r.fecha_recepcion >= ?")
            params.append(normalizar_fecha_recepcion(desde))

        if hasta and hasta.strip():
            condiciones.append("r.fecha_recepcion <= ?")
            params.append(normalizar_fecha_recepcion(hasta))

        if busqueda and busqueda.strip():
            patron = f"%{busqueda.strip()}%"
            condiciones.append(
                "(r.preventista LIKE ? OR COALESCE(r.numero_comprobante, '') LIKE ? "
                "OR COALESCE(r.emisor_razon_social, '') LIKE ? "
                "OR COALESCE(r.observaciones, '') LIKE ? "
                "OR EXISTS (SELECT 1 FROM compras_recepciones_items ri "
                "WHERE ri.recepcion_id = r.id AND (ri.descripcion_comprobante LIKE ? OR COALESCE(ri.producto_nombre, '') LIKE ?)))"
            )
            params.extend([patron, patron, patron, patron, patron, patron])

        where_sql = " AND ".join(condiciones)

        grupos_resumen = conn.execute(
            f"""
            SELECT
                COALESCE(r.condicion_pago, '') AS condicion_pago,
                COUNT(*) AS cantidad,
                COALESCE(SUM(ROUND(COALESCE(r.total_final, 0) * 100)), 0) AS total_cents
            FROM compras_recepciones r
            WHERE {where_sql}
            GROUP BY COALESCE(r.condicion_pago, '');
            """,
            tuple(params),
        ).fetchall()
        resumen = _calcular_resumen_desde_grupos(grupos_resumen)
        total = int(resumen["cantidad_total"])

        lim = max(1, min(int(limit or 50), 200))
        off = max(0, int(offset or 0))

        rows = conn.execute(
            f"""
            SELECT
                r.id, r.fecha_recepcion, r.preventista, r.es_sin_boleta,
                r.emisor_razon_social, r.emisor_cuit, r.tipo_comprobante,
                r.numero_comprobante, r.condicion_pago, r.subtotal_raw,
                r.impuestos_percepciones, r.total_final, r.observaciones,
                r.usuario, r.created_at,
                (SELECT COUNT(*) FROM compras_recepciones_items ri WHERE ri.recepcion_id = r.id) AS cantidad_items
            FROM compras_recepciones r
            WHERE {where_sql}
            ORDER BY r.fecha_recepcion DESC, r.id DESC
            LIMIT ? OFFSET ?;
            """,
            tuple(params + [lim, off]),
        ).fetchall()

        recepciones = [_mapear_fila_recepcion(r, cantidad_items=int(r[15] or 0)) for r in rows]
        return {"total": total, "recepciones": recepciones, "resumen": resumen}
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def obtener_recepcion_por_id_turso(
    recepcion_id: int,
    conn: Optional[Any] = None,
) -> Optional[Dict[str, Any]]:
    """Obtiene una recepción completa por ID incluyendo sus ítems."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        existe = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='compras_recepciones';"
        ).fetchone()
        if not existe:
            return None

        row = conn.execute(
            """
            SELECT
                id, fecha_recepcion, preventista, es_sin_boleta,
                emisor_razon_social, emisor_cuit, tipo_comprobante,
                numero_comprobante, condicion_pago, subtotal_raw,
                impuestos_percepciones, total_final, observaciones,
                usuario, created_at
            FROM compras_recepciones
            WHERE id = ?;
            """,
            (int(recepcion_id),),
        ).fetchone()
        if not row:
            return None

        item_rows = conn.execute(
            """
            SELECT
                id, recepcion_id, codigo_proveedor, descripcion_comprobante,
                producto_id, producto_nombre, es_desglose, cantidad,
                unidades_por_bulto, importe_linea_raw, importe_prorrateado,
                costo_unitario_final, tipo_costo, actualizo_catalogo
            FROM compras_recepciones_items
            WHERE recepcion_id = ?
            ORDER BY id ASC;
            """,
            (int(recepcion_id),),
        ).fetchall()

        items = [_mapear_fila_item(ir) for ir in item_rows]
        cabecera = _mapear_fila_recepcion(row, cantidad_items=len(items))
        cabecera["items"] = items
        return cabecera
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def eliminar_recepcion_turso(
    recepcion_id: int,
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Elimina una recepción y sus ítems en cascada, revirtiendo el stock sumado si aplica."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tablas_recepcion(conn)
        row = conn.execute(
            "SELECT id, preventista, numero_comprobante FROM compras_recepciones WHERE id = ?;",
            (int(recepcion_id),),
        ).fetchone()
        if not row:
            raise RecepcionNoEncontrada(f"No existe ninguna recepción con ID {recepcion_id}.")

        # Revertir stock sumado por esta recepción (solo si el producto sigue controlado y no fue ya revertido)
        from db.stock import now_utc_iso, round3, tiene_esquema_stock
        if tiene_esquema_stock(conn):
            ref_id = str(int(recepcion_id))
            ya_rev = conn.execute(
                """
                SELECT 1 FROM stock_movimientos
                WHERE referencia_tipo = 'recepcion' AND referencia_id = ? AND tipo = 'eliminacion_recepcion'
                LIMIT 1;
                """,
                (ref_id,),
            ).fetchone()
            if not ya_rev:
                movs_rec = conn.execute(
                    """
                    SELECT producto_id, SUM(cantidad_delta)
                    FROM stock_movimientos
                    WHERE referencia_tipo = 'recepcion' AND referencia_id = ? AND tipo = 'recepcion'
                    GROUP BY producto_id;
                    """,
                    (ref_id,),
                ).fetchall()
                ts_now = now_utc_iso()
                prev_label = str(row[1] or "").strip()
                comp_label = str(row[2] or "").strip()
                motivo_rev = f"Eliminación recepción #{recepcion_id}" + (
                    f" ({prev_label}" + (f" #{comp_label}" if comp_label else "") + ")"
                    if prev_label
                    else ""
                )
                for m_row in movs_rec:
                    pid = m_row[0]
                    sum_delta = round3(m_row[1] or 0.0)
                    if pid is None or sum_delta <= 0:
                        continue
                    p_st = conn.execute(
                        "SELECT COALESCE(controla_stock, 0), COALESCE(stock_actual, 0) FROM productos WHERE id = ?;",
                        (int(pid),),
                    ).fetchone()
                    if not p_st or int(p_st[0] or 0) != 1:
                        continue
                    stock_ant = round3(p_st[1] if p_st[1] is not None else 0.0)
                    delta_rev = round3(-sum_delta)
                    stock_nuevo = round3(stock_ant + delta_rev)
                    conn.execute(
                        """
                        UPDATE productos
                        SET stock_actual = ?, fecha_stock_actualizado = ?
                        WHERE id = ?;
                        """,
                        (stock_nuevo, ts_now, int(pid)),
                    )
                    conn.execute(
                        """
                        INSERT INTO stock_movimientos (
                            producto_id, fecha_hora_utc, tipo, cantidad_delta,
                            stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                            motivo, usuario
                        )
                        VALUES (?, ?, 'eliminacion_recepcion', ?, ?, ?, 'recepcion', ?, ?, ?);
                        """,
                        (
                            int(pid),
                            ts_now,
                            delta_rev,
                            stock_ant,
                            stock_nuevo,
                            ref_id,
                            motivo_rev,
                            actor or "sistema",
                        ),
                    )

        conn.execute(
            "DELETE FROM compras_recepciones_items WHERE recepcion_id = ?;",
            (int(recepcion_id),),
        )
        conn.execute(
            "DELETE FROM compras_recepciones WHERE id = ?;",
            (int(recepcion_id),),
        )
        try:
            conn.commit()
        except Exception:
            pass

        return {
            "status": "eliminada",
            "id": int(recepcion_id),
            "mensaje": f"Recepción #{recepcion_id} eliminada correctamente.",
        }
    except (RecepcionNoEncontrada, ErrorEsquemaNoPreparado):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as exc:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorRecepcion(f"Error al eliminar recepción #{recepcion_id}: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass
