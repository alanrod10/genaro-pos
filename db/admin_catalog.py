"""Adaptador de persistencia para administración y edición de catálogo (Fase 14.3).

Permite altas, modificaciones puntuales por ID y cambios de estado (activo/inactivo),
garantizando transacciones atómicas, validaciones de esquema, auditoría de cambios
y compatibilidad histórica con la base de datos (SQLite / Turso).
"""

from datetime import datetime, timezone
from functools import cmp_to_key
import json
import logging
import os
from typing import Any, Dict, List, Optional, Set, Union
from db.catalog import (
    ErrorAdminCatalogo,
    ProductoNoEncontrado,
    _obtener_conexion_turso,
    eliminar_producto_inteligente_turso,
)
from db.readiness import ErrorEsquemaNoPreparado

logger = logging.getLogger(__name__)


class ErrorValidacionProducto(ErrorAdminCatalogo):
    """Los datos del producto violan las restricciones de negocio."""
    pass


class ErrorDuplicadoProducto(ErrorAdminCatalogo):
    """Ya existe un producto con el mismo nombre en la base de datos."""
    pass


class ProveedorProductoNoEncontrado(ErrorAdminCatalogo):
    """La cotización de preventista solicitada no existe para el producto."""
    pass


def _fecha_actual_utc() -> str:
    """Retorna la fecha y hora UTC en formato ISO 8601."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _normalizar_monto(valor: Any) -> Union[int, float]:
    """Normaliza un monto numérico a int si es entero exacto, o float redondeado a 2 decimales."""
    if valor is None:
        return 0
    num = round(float(valor), 2)
    if num.is_integer():
        return int(num)
    return num


def _normalizar_monto_opcional(valor: Any) -> Optional[Union[int, float]]:
    """Normaliza un monto opcional (None o string vacío -> None; número -> int o float 2 dec)."""
    if valor is None:
        return None
    if isinstance(valor, str) and not valor.strip():
        return None
    return _normalizar_monto(valor)


def _hubo_cambio_costos(
    cn_ant: Any,
    cp_ant: Any,
    c_ant: Any,
    cn_nuev: Any,
    cp_nuev: Any,
    c_nuev: Any,
) -> bool:
    """Retorna True si cambió numéricamente costo_normal, costo_promo o costo efectivo."""
    if abs(float(cn_ant or 0) - float(cn_nuev or 0)) > 1e-6:
        return True
    if abs(float(c_ant or 0) - float(c_nuev or 0)) > 1e-6:
        return True
    if (cp_ant is None) != (cp_nuev is None):
        return True
    if cp_ant is not None and cp_nuev is not None:
        if abs(float(cp_ant) - float(cp_nuev)) > 1e-6:
            return True
    return False


def _validar_par_costos(
    costo_normal: Union[int, float],
    costo_promo: Optional[Union[int, float]],
) -> tuple:
    """Valida reglas de negocio cerradas para costo_normal y costo_promo y retorna (cn, cp, costo_efectivo)."""
    try:
        cn_f = round(float(costo_normal), 2)
    except (ValueError, TypeError):
        raise ErrorValidacionProducto("El costo normal debe ser un número mayor o igual a cero.")
    if cn_f < 0:
        raise ErrorValidacionProducto("El costo normal no puede ser negativo.")
    cn = int(cn_f) if cn_f.is_integer() else cn_f

    cp: Optional[Union[int, float]] = None
    if costo_promo is not None and not (isinstance(costo_promo, str) and not costo_promo.strip()):
        try:
            cp_f = round(float(costo_promo), 2)
        except (ValueError, TypeError):
            raise ErrorValidacionProducto("El costo con descuento (promo) debe ser un número válido.")
        if cn_f <= 0:
            raise ErrorValidacionProducto(
                "Para cargar un costo con descuento (promo), el costo normal debe ser mayor a cero."
            )
        if cp_f <= 0:
            raise ErrorValidacionProducto(
                "El costo con descuento (promo) debe ser mayor a cero."
            )
        if cp_f >= cn_f:
            raise ErrorValidacionProducto(
                "El costo con descuento (promo) debe ser estrictamente menor al costo normal."
            )
        cp = int(cp_f) if cp_f.is_integer() else cp_f

    costo_ef = cp if cp is not None else cn
    return cn, cp, costo_ef


def _normalizar_ts_orden(ts: Optional[str]) -> str:
    """Normaliza un timestamp ISO/SQLite para comparación lexicográfica UTC uniforme."""
    if not ts:
        return ""
    return str(ts).strip().replace("T", " ").rstrip("Z")


def _columnas_productos(conn: Any) -> Set[str]:
    """Inspecciona en solo lectura las columnas disponibles en la tabla productos."""
    try:
        return {str(r[1]).lower() for r in conn.execute("PRAGMA table_info(productos);").fetchall()}
    except Exception:
        return set()


def _columnas_producto_proveedores(conn: Any) -> Set[str]:
    """Inspecciona en solo lectura las columnas disponibles en la tabla producto_proveedores."""
    if not _tiene_tabla_producto_proveedores(conn):
        return set()
    try:
        return {
            str(r[1]).lower()
            for r in conn.execute("PRAGMA table_info(producto_proveedores);").fetchall()
        }
    except Exception:
        return set()


def _tiene_tabla_producto_proveedores(conn: Any) -> bool:
    """Verifica en solo lectura si existe la tabla producto_proveedores."""
    try:
        cur = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='producto_proveedores';"
        )
        return bool(cur.fetchone())
    except Exception:
        return False


def _tiene_columna_es_principal(conn: Any) -> bool:
    """Verifica en solo lectura si producto_proveedores incluye la columna es_principal (migración 016)."""
    if not _tiene_tabla_producto_proveedores(conn):
        return False
    try:
        cols = {
            str(r[1]).lower()
            for r in conn.execute("PRAGMA table_info(producto_proveedores);").fetchall()
        }
        return "es_principal" in cols
    except Exception:
        return False


def _verificar_tabla_proveedores(conn: Any) -> None:
    """Verifica que exista producto_proveedores sin ejecutar DDL."""
    if not _tiene_tabla_producto_proveedores(conn):
        raise ErrorEsquemaNoPreparado(
            "La tabla 'producto_proveedores' no existe. Se requiere aplicar la migración 015 antes de operar."
        )


def _verificar_tabla_auditoria(conn: Any) -> None:
    """Verifica que la tabla de auditoría exista en la base de datos sin ejecutar DDL."""
    cur = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='productos_auditoria';"
    )
    if not cur.fetchone():
        raise ErrorEsquemaNoPreparado(
            "La tabla 'productos_auditoria' no existe. Se requiere aplicar la migración 004 antes de operar."
        )


def _asegurar_tabla_auditoria(conn: Any) -> None:
    """Función de compatibilidad: verifica la existencia de auditoría sin ejecutar DDL."""
    _verificar_tabla_auditoria(conn)


def _tiene_columna_margen_ratio(conn: Any) -> bool:
    """Verifica si la tabla productos incluye una columna física escribible margen_ratio (hidden == 0)."""
    try:
        cur = conn.execute("PRAGMA table_xinfo(productos);")
        filas = cur.fetchall()
        if filas:
            return any(
                str(r[1]) == "margen_ratio" and (len(r) <= 6 or int(r[6] or 0) == 0)
                for r in filas
            )
    except Exception:
        pass
    try:
        cur = conn.execute("PRAGMA table_info(productos);")
        return any(str(r[1]) == "margen_ratio" for r in cur.fetchall())
    except Exception:
        return False


def _comparar_cotizaciones(a: Dict[str, Any], b: Dict[str, Any]) -> int:
    """Ordena cotizaciones por costo ASC, fecha_actualizacion_costo DESC (NULLS LAST), id ASC."""
    ca = float(a.get("costo") or 0.0)
    cb = float(b.get("costo") or 0.0)
    if abs(ca - cb) > 1e-6:
        return -1 if ca < cb else 1

    ta = _normalizar_ts_orden(a.get("fecha_actualizacion_costo"))
    tb = _normalizar_ts_orden(b.get("fecha_actualizacion_costo"))
    if bool(ta) != bool(tb):
        return -1 if ta else 1
    if ta != tb:
        return -1 if ta > tb else 1

    ia = int(a.get("id") or 0)
    ib = int(b.get("id") or 0)
    return -1 if ia < ib else (1 if ia > ib else 0)


def _ordenar_cotizaciones(cotizaciones: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Retorna las cotizaciones ordenadas de menor a mayor costo con desempate canónico."""
    return sorted(cotizaciones, key=cmp_to_key(_comparar_cotizaciones))


def _comparar_fallback_reciente(a: Dict[str, Any], b: Dict[str, Any]) -> int:
    """Orden de fallback automático al más recientemente actualizado:
    1. COALESCE(fecha_actualizacion_costo, '') DESC (normalizado UTC)
    2. CASE WHEN costo > 0 THEN 0 ELSE 1 END ASC
    3. costo ASC
    4. id ASC
    """
    ta = _normalizar_ts_orden(a.get("fecha_actualizacion_costo"))
    tb = _normalizar_ts_orden(b.get("fecha_actualizacion_costo"))
    if ta != tb:
        return -1 if ta > tb else 1

    ca = float(a.get("costo") or 0.0)
    cb = float(b.get("costo") or 0.0)
    pa = 0 if ca > 0 else 1
    pb = 0 if cb > 0 else 1
    if pa != pb:
        return -1 if pa < pb else 1
    if abs(ca - cb) > 1e-6:
        return -1 if ca < cb else 1

    ia = int(a.get("id") or 0)
    ib = int(b.get("id") or 0)
    return -1 if ia < ib else (1 if ia > ib else 0)


def _seleccionar_fallback_mas_reciente(
    cotizaciones: List[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """Elige el preventista ganador por fallback cuando ninguno tiene es_principal = 1."""
    if not cotizaciones:
        return None
    return sorted(cotizaciones, key=cmp_to_key(_comparar_fallback_reciente))[0]


def _seleccionar_ganador_cotizaciones(cotizaciones: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Conservado por compatibilidad interna: selecciona el más reciente si no hay principal explícito."""
    if not cotizaciones:
        return None
    principales = [c for c in cotizaciones if c.get("es_principal")]
    if principales:
        return sorted(principales, key=cmp_to_key(_comparar_fallback_reciente))[0]
    return _seleccionar_fallback_mas_reciente(cotizaciones)


def _cargar_proveedores_mapa(
    conn: Any, id_producto: Optional[int] = None
) -> Dict[int, List[Dict[str, Any]]]:
    """Carga cotizaciones de producto_proveedores en un único query agrupado por producto_id."""
    if not _tiene_tabla_producto_proveedores(conn):
        return {}

    cols_pp = _columnas_producto_proveedores(conn)
    col_ep = "es_principal" if "es_principal" in cols_pp else "0 AS es_principal"
    col_cn = "COALESCE(costo_normal, costo) AS costo_normal" if "costo_normal" in cols_pp else "costo AS costo_normal"
    col_cp = "costo_promo" if "costo_promo" in cols_pp else "NULL AS costo_promo"

    if id_producto is not None:
        cur = conn.execute(
            f"""
            SELECT id, producto_id, proveedor, costo, nota, fecha_actualizacion_costo, {col_ep}, {col_cn}, {col_cp}
            FROM producto_proveedores
            WHERE producto_id = ?;
            """,
            (id_producto,),
        )
    else:
        cur = conn.execute(
            f"""
            SELECT id, producto_id, proveedor, costo, nota, fecha_actualizacion_costo, {col_ep}, {col_cn}, {col_cp}
            FROM producto_proveedores;
            """
        )

    mapa: Dict[int, List[Dict[str, Any]]] = {}
    for row in cur.fetchall():
        pid = int(row[1])
        c_ef = _normalizar_monto(row[3])
        c_norm = _normalizar_monto(row[7]) if len(row) > 7 and row[7] is not None else c_ef
        c_promo = _normalizar_monto_opcional(row[8]) if len(row) > 8 else None
        mapa.setdefault(pid, []).append(
            {
                "id": int(row[0]),
                "proveedor": str(row[2]).strip(),
                "costo": c_ef,
                "costo_normal": c_norm,
                "costo_promo": c_promo,
                "nota": str(row[4]) if row[4] is not None and str(row[4]).strip() != "" else None,
                "fecha_actualizacion_costo": (
                    str(row[5]).strip()
                    if row[5] is not None and str(row[5]).strip() != ""
                    else None
                ),
                "es_principal": bool(int(row[6] or 0) == 1) if len(row) > 6 else False,
            }
        )

    for pid in mapa:
        mapa[pid] = _ordenar_cotizaciones(mapa[pid])

    return mapa


def _upsert_cotizacion_interna(
    conn: Any,
    id_producto: int,
    proveedor: str,
    costo: float,
    fecha_act: str,
    nota: Any = None,
    actualizar_nota: bool = False,
    activar: bool = False,
    costo_normal: Optional[float] = None,
    costo_promo: Optional[float] = None,
) -> Dict[str, Any]:
    """Inserta o actualiza (case-insensitive) una cotización en producto_proveedores.

    Si activar=True, desmarca el resto y establece es_principal=1 en esta cotización.
    Si activar=False y la cotización ya existía, conserva su estado es_principal intacto.
    """
    prov_limpio = str(proveedor or "").strip()
    if not prov_limpio:
        raise ErrorValidacionProducto("El nombre del preventista/proveedor es obligatorio.")

    cn_in = costo_normal if costo_normal is not None else costo
    cn_val, cp_val, costo_ef = _validar_par_costos(cn_in, costo_promo)

    nota_limpia: Optional[str] = None
    if nota is not None:
        s_nota = str(nota).strip()
        nota_limpia = s_nota if s_nota else None

    cols_pp = _columnas_producto_proveedores(conn)
    tiene_ep = "es_principal" in cols_pp
    tiene_cn = "costo_normal" in cols_pp
    tiene_cp = "costo_promo" in cols_pp
    col_ep = "es_principal" if tiene_ep else "0 AS es_principal"
    col_cn = "COALESCE(costo_normal, costo) AS costo_normal" if tiene_cn else "costo AS costo_normal"
    col_cp = "costo_promo" if tiene_cp else "NULL AS costo_promo"

    cur = conn.execute(
        f"""
        SELECT id, proveedor, costo, nota, fecha_actualizacion_costo, {col_ep}, {col_cn}, {col_cp}
        FROM producto_proveedores
        WHERE producto_id = ? AND proveedor = ? COLLATE NOCASE;
        """,
        (id_producto, prov_limpio),
    )
    existente = cur.fetchone()

    if existente is None:
        if activar and tiene_ep:
            conn.execute(
                "UPDATE producto_proveedores SET es_principal = 0 WHERE producto_id = ?;",
                (id_producto,),
            )
        ins_cols = ["producto_id", "proveedor", "costo", "nota", "fecha_actualizacion_costo"]
        ins_vals: List[Any] = [id_producto, prov_limpio, float(costo_ef), nota_limpia, fecha_act]
        if tiene_ep:
            ins_cols.append("es_principal")
            ins_vals.append(1 if activar else 0)
        if tiene_cn:
            ins_cols.append("costo_normal")
            ins_vals.append(float(cn_val))
        if tiene_cp:
            ins_cols.append("costo_promo")
            ins_vals.append(float(cp_val) if cp_val is not None else None)
        ph = ", ".join(["?"] * len(ins_cols))
        cur_ins = conn.execute(
            f"INSERT INTO producto_proveedores ({', '.join(ins_cols)}) VALUES ({ph});",
            tuple(ins_vals),
        )
        return {
            "id": int(cur_ins.lastrowid),
            "proveedor": prov_limpio,
            "costo": costo_ef,
            "costo_normal": cn_val,
            "costo_promo": cp_val,
            "nota": nota_limpia,
            "fecha_actualizacion_costo": fecha_act,
            "es_principal": bool(activar),
        }

    sup_id = int(existente[0])
    costo_ant = float(existente[2]) if existente[2] is not None else 0.0
    nota_ant = existente[3]
    fecha_ant = existente[4]
    ep_ant = bool(int(existente[5] or 0) == 1) if len(existente) > 5 else False
    cn_ant = float(existente[6]) if len(existente) > 6 and existente[6] is not None else costo_ant
    cp_ant = _normalizar_monto_opcional(existente[7]) if len(existente) > 7 else None

    cambio_costo = _hubo_cambio_costos(cn_ant, cp_ant, costo_ant, cn_val, cp_val, costo_ef)
    nueva_fecha = fecha_act if cambio_costo else fecha_ant
    nueva_nota = nota_limpia if actualizar_nota else nota_ant

    upd_sets = ["proveedor = ?", "costo = ?", "nota = ?", "fecha_actualizacion_costo = ?"]
    upd_vals: List[Any] = [prov_limpio, float(costo_ef), nueva_nota, nueva_fecha]
    if tiene_cn:
        upd_sets.append("costo_normal = ?")
        upd_vals.append(float(cn_val))
    if tiene_cp:
        upd_sets.append("costo_promo = ?")
        upd_vals.append(float(cp_val) if cp_val is not None else None)
    upd_vals.append(sup_id)

    conn.execute(
        f"UPDATE producto_proveedores SET {', '.join(upd_sets)} WHERE id = ?;",
        tuple(upd_vals),
    )
    ep_final = ep_ant
    if activar and tiene_ep:
        conn.execute(
            """
            UPDATE producto_proveedores
            SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
            WHERE producto_id = ?;
            """,
            (sup_id, id_producto),
        )
        ep_final = True

    return {
        "id": sup_id,
        "proveedor": prov_limpio,
        "costo": costo_ef,
        "costo_normal": cn_val,
        "costo_promo": cp_val,
        "nota": str(nueva_nota) if nueva_nota is not None and str(nueva_nota).strip() else None,
        "fecha_actualizacion_costo": (
            str(nueva_fecha).strip() if nueva_fecha is not None and str(nueva_fecha).strip() else None
        ),
        "es_principal": ep_final,
    }


def sincronizar_proveedor_activo(
    conn: Any,
    id_producto: int,
    fecha_act: str,
    costo_anterior_override: Optional[float] = None,
    costo_normal_anterior_override: Optional[float] = None,
    costo_promo_anterior_override: Any = ...,
) -> Optional[Dict[str, Any]]:
    """Sincroniza productos.proveedor, costo, costo_normal y costo_promo con el proveedor activo (es_principal = 1).

    - Si existe un único es_principal = 1, lo respeta sin pisarlo por otro más barato.
    - Si no existe ninguno (o hubiera más de uno por inconsistencia previa), aplica fallback
      al más recientemente actualizado (fecha DESC -> costo > 0 -> costo ASC -> id ASC)
      y persiste exactamente un es_principal = 1.
    - Actualiza productos.fecha_costo_actualizado si cambió numéricamente costo_normal, costo_promo o costo efectivo.
    - Si no quedan cotizaciones en producto_proveedores, conserva el producto intacto.
    """
    if not _tiene_tabla_producto_proveedores(conn):
        return None

    cotizaciones = _cargar_proveedores_mapa(conn, id_producto=id_producto).get(id_producto, [])
    if not cotizaciones:
        return None

    tiene_ep = _tiene_columna_es_principal(conn)
    if tiene_ep:
        principales = [c for c in cotizaciones if c.get("es_principal")]
        if len(principales) == 1:
            ganador = principales[0]
        elif len(principales) > 1:
            ganador = sorted(principales, key=cmp_to_key(_comparar_fallback_reciente))[0]
            conn.execute(
                """
                UPDATE producto_proveedores
                SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
                WHERE producto_id = ?;
                """,
                (ganador["id"], id_producto),
            )
            ganador["es_principal"] = True
        else:
            ganador = _seleccionar_fallback_mas_reciente(cotizaciones)
            if not ganador:
                return None
            conn.execute(
                """
                UPDATE producto_proveedores
                SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
                WHERE producto_id = ?;
                """,
                (ganador["id"], id_producto),
            )
            ganador["es_principal"] = True
    else:
        ganador = _seleccionar_fallback_mas_reciente(cotizaciones)
        if not ganador:
            return None

    cols_prod = _columnas_productos(conn)
    col_cn = "COALESCE(costo_normal, costo) AS costo_normal" if "costo_normal" in cols_prod else "costo AS costo_normal"
    col_cp = "costo_promo" if "costo_promo" in cols_prod else "NULL AS costo_promo"

    cur_p = conn.execute(
        f"SELECT costo, precio_dia, proveedor, {col_cn}, {col_cp} FROM productos WHERE id = ?;",
        (id_producto,),
    )
    fila_p = cur_p.fetchone()
    if not fila_p:
        return None

    costo_actual_db = float(fila_p[0]) if fila_p[0] is not None else 0.0
    precio_actual_db = float(fila_p[1]) if fila_p[1] is not None else 0.0
    prov_actual_db = str(fila_p[2]).strip() if fila_p[2] is not None else ""
    cn_actual_db = float(fila_p[3]) if len(fila_p) > 3 and fila_p[3] is not None else costo_actual_db
    cp_actual_db = _normalizar_monto_opcional(fila_p[4]) if len(fila_p) > 4 else None

    costo_ref = costo_anterior_override if costo_anterior_override is not None else costo_actual_db
    cn_ref = costo_normal_anterior_override if costo_normal_anterior_override is not None else cn_actual_db
    cp_ref = cp_actual_db if costo_promo_anterior_override is ... else _normalizar_monto_opcional(costo_promo_anterior_override)

    costo_ganador = _normalizar_monto(ganador["costo"])
    cn_ganador = _normalizar_monto(ganador.get("costo_normal", costo_ganador))
    cp_ganador = _normalizar_monto_opcional(ganador.get("costo_promo"))
    prov_ganador = str(ganador["proveedor"]).strip()

    cambio_costo_real = _hubo_cambio_costos(cn_ref, cp_ref, costo_ref, cn_ganador, cp_ganador, costo_ganador)
    cambio_db_costo = _hubo_cambio_costos(cn_actual_db, cp_actual_db, costo_actual_db, cn_ganador, cp_ganador, costo_ganador)
    cambio_prov_real = prov_ganador != prov_actual_db

    if not cambio_costo_real and not cambio_db_costo and not cambio_prov_real:
        return ganador

    sets = ["proveedor = ?", "costo = ?", "fecha_actualizacion = ?"]
    params: List[Any] = [prov_ganador, costo_ganador, fecha_act]

    if "costo_normal" in cols_prod:
        sets.append("costo_normal = ?")
        params.append(cn_ganador)
    if "costo_promo" in cols_prod:
        sets.append("costo_promo = ?")
        params.append(cp_ganador)

    if _tiene_columna_margen_ratio(conn):
        nuevo_margen = (
            round((precio_actual_db - float(costo_ganador)) / float(costo_ganador), 4)
            if float(costo_ganador) > 0
            else 0.0
        )
        sets.append("margen_ratio = ?")
        params.append(nuevo_margen)

    if cambio_costo_real and "fecha_costo_actualizado" in cols_prod:
        sets.append("fecha_costo_actualizado = ?")
        params.append(fecha_act)

    params.append(id_producto)
    conn.execute(f"UPDATE productos SET {', '.join(sets)} WHERE id = ?;", tuple(params))
    return ganador


_recalcular_ganador_producto = sincronizar_proveedor_activo


def _mapear_fila_producto(
    fila: Any,
    proveedores: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Mapea una fila SQL de productos al formato canónico unificado de la aplicación."""
    p_id = int(fila[0])
    p_nom = str(fila[1]).strip()
    p_cat = str(fila[2]).strip() if fila[2] is not None else "Otro"
    p_prov = str(fila[3]).strip() if fila[3] is not None else "General"
    p_uni = str(fila[4]).strip() if fila[4] is not None else "Unidad"
    p_costo = _normalizar_monto(fila[5])
    p_dia = _normalizar_monto(fila[6]) if fila[6] is not None else 0
    p_activo = bool(fila[7]) if fila[7] is not None else True
    p_fecha = str(fila[8]) if fila[8] is not None else ""
    p_fecha_costo = (
        str(fila[9]).strip()
        if len(fila) > 9 and fila[9] is not None and str(fila[9]).strip()
        else None
    )
    p_fecha_precio = (
        str(fila[10]).strip()
        if len(fila) > 10 and fila[10] is not None and str(fila[10]).strip()
        else None
    )
    p_costo_normal = (
        _normalizar_monto(fila[11])
        if len(fila) > 11 and fila[11] is not None
        else p_costo
    )
    p_costo_promo = (
        _normalizar_monto_opcional(fila[12])
        if len(fila) > 12
        else None
    )
    p_controla_stock = 1 if (len(fila) > 13 and int(fila[13] or 0) == 1) else 0
    p_stock_actual = (
        round(float(fila[14] or 0.0), 3)
        if len(fila) > 14 and fila[14] is not None
        else 0.0
    )
    p_stock_minimo = (
        round(float(fila[15] or 0.0), 3)
        if len(fila) > 15 and fila[15] is not None
        else 0.0
    )
    p_fecha_stock = (
        str(fila[16]).strip()
        if len(fila) > 16 and fila[16] is not None and str(fila[16]).strip()
        else None
    )

    p_margen = (
        round((p_dia - float(p_costo)) / float(p_costo), 4) if float(p_costo) > 0 else 0.0
    )

    return {
        "ID_PRODUCTO": p_id,
        "id_producto": p_id,
        "NOMBRE": p_nom,
        "nombre": p_nom,
        "CATEGORIA": p_cat,
        "categoria": p_cat,
        "PROVEEDOR": p_prov,
        "proveedor": p_prov,
        "UNIDAD": p_uni,
        "unidad": p_uni,
        "COSTO": p_costo,
        "costo": p_costo,
        "costo_normal": p_costo_normal,
        "costo_promo": p_costo_promo,
        "PRECIO_DIA": p_dia,
        "PRECIO_NOCHE": p_dia,
        "precio_venta": p_dia,
        "precio_dia": p_dia,
        "precio_noche": p_dia,
        "MARGEN_%": p_margen,
        "margen_porcentaje": p_margen,
        "ACTIVO": p_activo,
        "activo": p_activo,
        "FECHA_ACT": p_fecha,
        "fecha_act": p_fecha,
        "fecha_costo_actualizado": p_fecha_costo,
        "fecha_precio_actualizado": p_fecha_precio,
        "controla_stock": p_controla_stock,
        "stock_actual": p_stock_actual,
        "stock_minimo": p_stock_minimo,
        "fecha_stock_actualizado": p_fecha_stock,
        "proveedores": list(proveedores) if proveedores is not None else [],
    }


def _select_columnas_productos_sql(conn: Any) -> str:
    """Construye la cláusula SELECT de productos compatible con esquemas migrados y legados."""
    cols = _columnas_productos(conn)
    col_fc = "fecha_costo_actualizado" if "fecha_costo_actualizado" in cols else "NULL AS fecha_costo_actualizado"
    col_fp = "fecha_precio_actualizado" if "fecha_precio_actualizado" in cols else "NULL AS fecha_precio_actualizado"
    col_cn = "COALESCE(costo_normal, costo) AS costo_normal" if "costo_normal" in cols else "costo AS costo_normal"
    col_cp = "costo_promo" if "costo_promo" in cols else "NULL AS costo_promo"
    col_cs = "COALESCE(controla_stock, 0) AS controla_stock" if "controla_stock" in cols else "0 AS controla_stock"
    col_sa = "COALESCE(stock_actual, 0) AS stock_actual" if "stock_actual" in cols else "0 AS stock_actual"
    col_sm = "COALESCE(stock_minimo, 0) AS stock_minimo" if "stock_minimo" in cols else "0 AS stock_minimo"
    col_fs = "fecha_stock_actualizado" if "fecha_stock_actualizado" in cols else "NULL AS fecha_stock_actualizado"
    return (
        f"id, nombre, categoria, proveedor, unidad, costo, precio_dia, activo, "
        f"fecha_actualizacion, {col_fc}, {col_fp}, {col_cn}, {col_cp}, "
        f"{col_cs}, {col_sa}, {col_sm}, {col_fs}"
    )


def obtener_producto_por_id_turso(
    id_producto: int, conn: Optional[Any] = None
) -> Optional[Dict[str, Any]]:
    """Consulta un producto específico por su ID incluyendo fechas y lista de proveedores."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        cols_sql = _select_columnas_productos_sql(conn)
        cur = conn.execute(
            f"""
            SELECT {cols_sql}
            FROM productos
            WHERE id = ?;
            """,
            (id_producto,),
        )
        fila = cur.fetchone()
        if not fila:
            return None
        prov_map = _cargar_proveedores_mapa(conn, id_producto=id_producto)
        return _mapear_fila_producto(fila, proveedores=prov_map.get(id_producto, []))
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def listar_productos_admin_turso(
    conn: Optional[Any] = None,
    solo_activos: Optional[bool] = None,
    buscar: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Lista productos para administración con soporte para filtros de búsqueda y estado."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        cols_sql = _select_columnas_productos_sql(conn)
        tiene_pp = _tiene_tabla_producto_proveedores(conn)
        query = f"""
            SELECT {cols_sql}
            FROM productos
            WHERE 1=1
        """
        params: List[Any] = []

        if solo_activos is not None:
            query += " AND activo = ?"
            params.append(1 if solo_activos else 0)

        if buscar and buscar.strip():
            patron = f"%{buscar.strip()}%"
            if tiene_pp:
                query += (
                    " AND (nombre LIKE ? OR proveedor LIKE ? OR categoria LIKE ? "
                    "OR EXISTS (SELECT 1 FROM producto_proveedores pp "
                    "WHERE pp.producto_id = productos.id AND pp.proveedor LIKE ?))"
                )
                params.extend([patron, patron, patron, patron])
            else:
                query += " AND (nombre LIKE ? OR proveedor LIKE ? OR categoria LIKE ?)"
                params.extend([patron, patron, patron])

        query += " ORDER BY id ASC;"

        cur = conn.execute(query, tuple(params))
        filas = cur.fetchall()
        prov_map = _cargar_proveedores_mapa(conn) if tiene_pp else {}
        return [_mapear_fila_producto(f, proveedores=prov_map.get(int(f[0]), [])) for f in filas]
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def crear_producto_turso(
    datos: Dict[str, Any],
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Crea un nuevo producto en la base de datos de forma transaccional y audita la acción.

    El precio único de venta se persiste en `precio_dia` y se replica en `precio_noche`
    para satisfacer restricciones de esquema legado.
    """
    nombre = str(datos.get("nombre") or datos.get("NOMBRE") or "").strip()
    if not nombre:
        raise ErrorValidacionProducto("El nombre del producto es obligatorio.")

    categoria = str(datos.get("categoria") or datos.get("CATEGORIA") or "Otro").strip()
    proveedor = str(datos.get("proveedor") or datos.get("PROVEEDOR") or "General").strip()
    unidad = str(datos.get("unidad") or datos.get("UNIDAD") or "Unidad").strip()

    raw_cn = datos.get("costo_normal")
    raw_c = datos.get("costo") if datos.get("costo") is not None else datos.get("COSTO")
    raw_cp = datos.get("costo_promo")

    if raw_cn is not None and not (isinstance(raw_cn, str) and not raw_cn.strip()):
        cn_input = raw_cn
    elif raw_c is not None and not (isinstance(raw_c, str) and not raw_c.strip()):
        cn_input = raw_c
    else:
        cn_input = 0

    costo_normal, costo_promo, costo = _validar_par_costos(cn_input, raw_cp)

    raw_precio = datos.get("precio_venta")
    if raw_precio is None:
        raw_precio = datos.get("PRECIO_DIA", datos.get("precio_dia"))

    try:
        precio_venta = int(raw_precio)
        if precio_venta <= 0:
            raise ValueError
    except (ValueError, TypeError):
        raise ErrorValidacionProducto("El precio de venta debe ser un número entero mayor a cero.")

    activo_int = 1 if bool(datos.get("activo", True)) else 0
    fecha_act = _fecha_actual_utc()

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _asegurar_tabla_auditoria(conn)

        # Verificar unicidad de nombre (COLLATE NOCASE)
        cur_check = conn.execute(
            "SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE;", (nombre,)
        )
        if cur_check.fetchone():
            raise ErrorDuplicadoProducto(f"Ya existe un producto con el nombre '{nombre}'.")

        # Inserción parametrizada incluyendo margen_ratio, costo_normal, costo_promo y fechas independientes
        margen_ratio = round((precio_venta - float(costo)) / float(costo), 4) if float(costo) > 0 else 0.0
        cols_prod = _columnas_productos(conn)
        has_fc = "fecha_costo_actualizado" in cols_prod
        has_fp = "fecha_precio_actualizado" in cols_prod
        has_cn = "costo_normal" in cols_prod
        has_cp = "costo_promo" in cols_prod

        insert_cols = [
            "nombre",
            "categoria",
            "proveedor",
            "unidad",
            "costo",
            "precio_dia",
            "precio_noche",
        ]
        insert_vals: List[Any] = [
            nombre,
            categoria,
            proveedor,
            unidad,
            costo,
            precio_venta,
            precio_venta,  # precio_noche alineado
        ]
        if has_cn:
            insert_cols.append("costo_normal")
            insert_vals.append(costo_normal)
        if has_cp:
            insert_cols.append("costo_promo")
            insert_vals.append(costo_promo)
        if _tiene_columna_margen_ratio(conn):
            insert_cols.append("margen_ratio")
            insert_vals.append(margen_ratio)
        insert_cols.extend(["activo", "fecha_actualizacion"])
        insert_vals.extend([activo_int, fecha_act])
        if has_fc:
            insert_cols.append("fecha_costo_actualizado")
            insert_vals.append(fecha_act)
        if has_fp:
            insert_cols.append("fecha_precio_actualizado")
            insert_vals.append(fecha_act)

        placeholders = ", ".join(["?"] * len(insert_cols))
        cur = conn.execute(
            f"INSERT INTO productos ({', '.join(insert_cols)}) VALUES ({placeholders});",
            tuple(insert_vals),
        )
        nuevo_id = cur.lastrowid

        # Crear cotización inicial en producto_proveedores marcada como principal (es_principal = 1)
        if _tiene_tabla_producto_proveedores(conn) and proveedor.strip():
            cols_pp = _columnas_producto_proveedores(conn)
            pp_cols = ["producto_id", "proveedor", "costo", "nota", "fecha_actualizacion_costo"]
            pp_vals: List[Any] = [nuevo_id, proveedor.strip(), float(costo), None, fecha_act]
            if "es_principal" in cols_pp:
                pp_cols.append("es_principal")
                pp_vals.append(1)
            if "costo_normal" in cols_pp:
                pp_cols.append("costo_normal")
                pp_vals.append(float(costo_normal))
            if "costo_promo" in cols_pp:
                pp_cols.append("costo_promo")
                pp_vals.append(float(costo_promo) if costo_promo is not None else None)
            pp_ph = ", ".join(["?"] * len(pp_cols))
            conn.execute(
                f"INSERT OR IGNORE INTO producto_proveedores ({', '.join(pp_cols)}) VALUES ({pp_ph});",
                tuple(pp_vals),
            )

        producto_creado = obtener_producto_por_id_turso(nuevo_id, conn=conn)
        if not producto_creado:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto recién creado.")

        # Registro de auditoría
        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'CREAR', NULL, ?, ?, ?);
            """,
            (
                nuevo_id,
                json.dumps(producto_creado, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        # Commit si no estamos en autocommit
        try:
            conn.commit()
        except Exception:
            pass

        return producto_creado

    except (ErrorValidacionProducto, ErrorDuplicadoProducto, ErrorEsquemaNoPreparado):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(f"Error al insertar el producto en la base de datos: {e}") from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def editar_producto_turso(
    id_producto: int,
    cambios: Dict[str, Any],
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Modifica campos específicos de un producto existente por su ID.

    Nunca sobrescribe la tabla completa; aplica actualizaciones granulares
    y registra un evento de auditoría con el snapshot anterior y el posterior.
    """
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _asegurar_tabla_auditoria(conn)

        anterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        cols_prod = _columnas_productos(conn)
        tiene_pp = _tiene_tabla_producto_proveedores(conn)
        fecha_act = _fecha_actual_utc()
        sets: List[str] = []
        params: List[Any] = []

        # 1. Nombre
        if "nombre" in cambios or "NOMBRE" in cambios:
            nuevo_nom = str(cambios.get("nombre") or cambios.get("NOMBRE") or "").strip()
            if not nuevo_nom:
                raise ErrorValidacionProducto("El nombre del producto no puede estar vacío.")
            # Comprobar colisión con otro producto distinto
            cur_check = conn.execute(
                "SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE AND id != ?;",
                (nuevo_nom, id_producto),
            )
            if cur_check.fetchone():
                raise ErrorDuplicadoProducto(
                    f"Ya existe otro producto con el nombre '{nuevo_nom}'."
                )
            sets.append("nombre = ?")
            params.append(nuevo_nom)

        # 2. Categoría
        if "categoria" in cambios or "CATEGORIA" in cambios:
            nueva_cat = str(cambios.get("categoria") or cambios.get("CATEGORIA") or "Otro").strip()
            sets.append("categoria = ?")
            params.append(nueva_cat)

        # 3. Proveedor
        prov_anterior = str(anterior.get("proveedor") or "General").strip()
        prov_efectivo = prov_anterior
        cambio_prov_real = False
        if "proveedor" in cambios or "PROVEEDOR" in cambios:
            nuevo_prov = str(cambios.get("proveedor") or cambios.get("PROVEEDOR") or "General").strip()
            prov_efectivo = nuevo_prov
            cambio_prov_real = nuevo_prov.lower() != prov_anterior.lower()
            if not tiene_pp or not nuevo_prov:
                sets.append("proveedor = ?")
                params.append(nuevo_prov)

        # 4. Unidad
        if "unidad" in cambios or "UNIDAD" in cambios:
            nueva_uni = str(cambios.get("unidad") or cambios.get("UNIDAD") or "Unidad").strip()
            sets.append("unidad = ?")
            params.append(nueva_uni)

        # 5. Costo (costo_normal + costo_promo opcional + retrocompatibilidad con costo legacy)
        costo_anterior = _normalizar_monto(anterior.get("costo", 0))
        cn_anterior = _normalizar_monto(anterior.get("costo_normal", costo_anterior))
        cp_anterior = _normalizar_monto_opcional(anterior.get("costo_promo"))

        costo_efectivo = costo_anterior
        cn_efectivo = cn_anterior
        cp_efectivo = cp_anterior
        cambio_costo_real = False
        actualizo_costo_o_precio = False

        has_cn_key = "costo_normal" in cambios and cambios["costo_normal"] is not None
        has_cp_key = "costo_promo" in cambios
        has_c_key = (
            ("costo" in cambios and cambios["costo"] is not None)
            or ("COSTO" in cambios and cambios["COSTO"] is not None)
        )

        if has_cn_key or has_cp_key or has_c_key:
            if has_cn_key:
                cn_in = cambios["costo_normal"]
                cp_in = cambios["costo_promo"] if has_cp_key else cp_anterior
            elif has_c_key:
                # Retrocompatibilidad legacy: solo { costo } -> costo_normal = costo, costo_promo = None salvo explícito
                cn_in = cambios.get("costo") if cambios.get("costo") is not None else cambios.get("COSTO")
                cp_in = cambios["costo_promo"] if has_cp_key else None
            else:
                # Solo se informó costo_promo (activar, modificar o quitar promo con None/"")
                cn_in = cn_anterior
                cp_in = cambios["costo_promo"]

            cn_efectivo, cp_efectivo, costo_efectivo = _validar_par_costos(cn_in, cp_in)
            cambio_costo_real = _hubo_cambio_costos(
                cn_anterior, cp_anterior, costo_anterior,
                cn_efectivo, cp_efectivo, costo_efectivo,
            )
            if not tiene_pp or not prov_efectivo:
                sets.append("costo = ?")
                params.append(costo_efectivo)
                if "costo_normal" in cols_prod:
                    sets.append("costo_normal = ?")
                    params.append(cn_efectivo)
                if "costo_promo" in cols_prod:
                    sets.append("costo_promo = ?")
                    params.append(cp_efectivo)
                if cambio_costo_real and "fecha_costo_actualizado" in cols_prod:
                    sets.append("fecha_costo_actualizado = ?")
                    params.append(fecha_act)
                actualizo_costo_o_precio = True

        # 6. Precio de venta
        precio_anterior = int(anterior.get("precio_venta", anterior.get("precio_dia", 0)))
        precio_efectivo = precio_anterior
        cambio_precio_real = False
        raw_p = cambios.get("precio_venta")
        if raw_p is None:
            raw_p = cambios.get("PRECIO_DIA", cambios.get("precio_dia"))

        if raw_p is not None:
            try:
                nuevo_precio = int(raw_p)
                if nuevo_precio <= 0:
                    raise ValueError
                sets.append("precio_dia = ?")
                params.append(nuevo_precio)
                sets.append("precio_noche = ?")
                params.append(nuevo_precio)
                precio_efectivo = nuevo_precio
                cambio_precio_real = abs(float(nuevo_precio) - float(precio_anterior)) > 1e-6
                actualizo_costo_o_precio = True
            except (ValueError, TypeError):
                raise ErrorValidacionProducto("El precio de venta debe ser un entero positivo.")

        # 7. Estado activo (opcional en PATCH)
        if "activo" in cambios or "ACTIVO" in cambios:
            raw_act = cambios.get("activo") if "activo" in cambios else cambios.get("ACTIVO")
            if raw_act is not None:
                sets.append("activo = ?")
                params.append(1 if bool(raw_act) else 0)

        if cambio_precio_real and "fecha_precio_actualizado" in cols_prod:
            sets.append("fecha_precio_actualizado = ?")
            params.append(fecha_act)

        if actualizo_costo_o_precio and _tiene_columna_margen_ratio(conn):
            nuevo_margen_ratio = (
                round((precio_efectivo - float(costo_efectivo)) / float(costo_efectivo), 4)
                if float(costo_efectivo) > 0
                else 0.0
            )
            sets.append("margen_ratio = ?")
            params.append(nuevo_margen_ratio)

        sincronizar_proveedores = tiene_pp and bool(prov_efectivo) and (cambio_costo_real or cambio_prov_real)

        if not sets and not sincronizar_proveedores:
            # Sin cambios solicitados
            return anterior

        if sets:
            sets.append("fecha_actualizacion = ?")
            params.append(fecha_act)
            params.append(id_producto)
            sql = f"UPDATE productos SET {', '.join(sets)} WHERE id = ?;"
            conn.execute(sql, tuple(params))

        if sincronizar_proveedores:
            _upsert_cotizacion_interna(
                conn,
                id_producto=id_producto,
                proveedor=prov_efectivo,
                costo=float(costo_efectivo),
                fecha_act=fecha_act,
                actualizar_nota=False,
                activar=True,
                costo_normal=float(cn_efectivo),
                costo_promo=float(cp_efectivo) if cp_efectivo is not None else None,
            )
            sincronizar_proveedor_activo(
                conn,
                id_producto=id_producto,
                fecha_act=fecha_act,
                costo_anterior_override=float(costo_anterior),
                costo_normal_anterior_override=float(cn_anterior),
                costo_promo_anterior_override=cp_anterior,
            )

        posterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not posterior:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto actualizado.")

        # Auditoría
        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'EDITAR', ?, ?, ?, ?);
            """,
            (
                id_producto,
                json.dumps(anterior, ensure_ascii=False),
                json.dumps(posterior, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        try:
            conn.commit()
        except Exception:
            pass

        return posterior

    except (ProductoNoEncontrado, ErrorValidacionProducto, ErrorDuplicadoProducto, ErrorEsquemaNoPreparado):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(f"Error al editar el producto ID {id_producto}: {e}") from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def cambiar_estado_producto_turso(
    id_producto: int,
    activo: bool,
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Activa o desactiva lógicamente un producto sin eliminarlo físicamente."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _asegurar_tabla_auditoria(conn)

        anterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        activo_int = 1 if activo else 0
        fecha_act = _fecha_actual_utc()
        accion = "ACTIVAR" if activo else "DESACTIVAR"

        conn.execute(
            """
            UPDATE productos
            SET activo = ?, fecha_actualizacion = ?
            WHERE id = ?;
            """,
            (activo_int, fecha_act, id_producto),
        )

        posterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not posterior:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto tras el cambio de estado.")

        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, ?, ?, ?, ?, ?);
            """,
            (
                id_producto,
                accion,
                json.dumps(anterior, ensure_ascii=False),
                json.dumps(posterior, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        try:
            conn.commit()
        except Exception:
            pass

        return posterior

    except (ProductoNoEncontrado, ErrorEsquemaNoPreparado):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(
            f"Error al cambiar estado del producto ID {id_producto}: {e}"
        ) from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def obtener_historial_auditoria_turso(
    id_producto: Optional[int] = None,
    conn: Optional[Any] = None,
) -> List[Dict[str, Any]]:
    """Recupera los eventos de auditoría para trazabilidad de catálogo."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        check = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='productos_auditoria';"
        ).fetchone()
        if not check:
            return []

        query = """
            SELECT id, producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            FROM productos_auditoria
        """
        params = []
        if id_producto is not None:
            query += " WHERE producto_id = ?"
            params.append(id_producto)
        query += " ORDER BY id DESC;"

        cur = conn.execute(query, tuple(params))
        filas = cur.fetchall()

        resultado = []
        for f in filas:
            resultado.append({
                "id": int(f[0]),
                "producto_id": int(f[1]),
                "accion": str(f[2]),
                "valores_anteriores": json.loads(f[3]) if f[3] else None,
                "valores_nuevos": json.loads(f[4]) if f[4] else {},
                "fecha_utc": str(f[5]),
                "actor": str(f[6]),
            })
        return resultado
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


# ==============================================================================
# GESTIÓN MULTI-PREVENTISTA POR PRODUCTO (producto_proveedores)
# ==============================================================================


def listar_proveedores_producto_turso(
    id_producto: int, conn: Optional[Any] = None
) -> List[Dict[str, Any]]:
    """Lista las cotizaciones de preventistas de un producto ordenadas por costo ASC."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tabla_proveedores(conn)
        existe = conn.execute(
            "SELECT 1 FROM productos WHERE id = ?;", (id_producto,)
        ).fetchone()
        if not existe:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        mapa = _cargar_proveedores_mapa(conn, id_producto=id_producto)
        return mapa.get(id_producto, [])
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def upsert_proveedor_producto_turso(
    id_producto: int,
    datos: Dict[str, Any],
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Hace upsert case-insensitive en producto_proveedores, sincroniza el activo y retorna el producto."""
    proveedor = str(datos.get("proveedor") or "").strip()
    if not proveedor:
        raise ErrorValidacionProducto("El nombre del preventista/proveedor es obligatorio.")

    raw_cn = datos.get("costo_normal")
    raw_c = datos.get("costo")
    raw_cp = datos.get("costo_promo")

    if raw_cn is not None and not (isinstance(raw_cn, str) and not raw_cn.strip()):
        cn_in = raw_cn
    elif raw_c is not None and not (isinstance(raw_c, str) and not raw_c.strip()):
        cn_in = raw_c
    else:
        raise ErrorValidacionProducto("Debe informar el costo normal (o costo) del preventista.")

    costo_normal, costo_promo, costo_ef = _validar_par_costos(cn_in, raw_cp)

    actualizar_nota = "nota" in datos
    nota = datos.get("nota") if actualizar_nota else None
    activar = bool(datos.get("activar", False))

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tabla_proveedores(conn)
        _asegurar_tabla_auditoria(conn)

        anterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        fecha_act = _fecha_actual_utc()
        _upsert_cotizacion_interna(
            conn,
            id_producto=id_producto,
            proveedor=proveedor,
            costo=float(costo_ef),
            fecha_act=fecha_act,
            nota=nota,
            actualizar_nota=actualizar_nota,
            activar=activar,
            costo_normal=float(costo_normal),
            costo_promo=float(costo_promo) if costo_promo is not None else None,
        )
        sincronizar_proveedor_activo(
            conn,
            id_producto=id_producto,
            fecha_act=fecha_act,
            costo_anterior_override=float(anterior.get("costo", 0)),
            costo_normal_anterior_override=float(anterior.get("costo_normal", anterior.get("costo", 0))),
            costo_promo_anterior_override=anterior.get("costo_promo"),
        )

        posterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not posterior:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto actualizado.")

        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'EDITAR', ?, ?, ?, ?);
            """,
            (
                id_producto,
                json.dumps(anterior, ensure_ascii=False),
                json.dumps(posterior, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        try:
            conn.commit()
        except Exception:
            pass

        return posterior
    except (
        ProductoNoEncontrado,
        ErrorValidacionProducto,
        ErrorDuplicadoProducto,
        ErrorEsquemaNoPreparado,
    ):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(
            f"Error al registrar preventista para producto ID {id_producto}: {e}"
        ) from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def actualizar_proveedor_producto_turso(
    id_producto: int,
    supplier_id: int,
    cambios: Dict[str, Any],
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Actualiza una cotización específica de producto_proveedores y recalcula el más barato."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tabla_proveedores(conn)
        _asegurar_tabla_auditoria(conn)

        anterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        cols_pp = _columnas_producto_proveedores(conn)
        tiene_cn = "costo_normal" in cols_pp
        tiene_cp = "costo_promo" in cols_pp
        col_cn = "COALESCE(costo_normal, costo) AS costo_normal" if tiene_cn else "costo AS costo_normal"
        col_cp = "costo_promo" if tiene_cp else "NULL AS costo_promo"

        cur_sup = conn.execute(
            f"""
            SELECT id, proveedor, costo, nota, fecha_actualizacion_costo, {col_cn}, {col_cp}
            FROM producto_proveedores
            WHERE id = ? AND producto_id = ?;
            """,
            (supplier_id, id_producto),
        )
        sup_row = cur_sup.fetchone()
        if not sup_row:
            raise ProveedorProductoNoEncontrado(
                f"No existe la cotización ID {supplier_id} para el producto ID {id_producto}."
            )

        prov_actual = str(sup_row[1]).strip()
        costo_actual = _normalizar_monto(sup_row[2])
        nota_actual = sup_row[3]
        fecha_costo_actual = sup_row[4]
        cn_actual = _normalizar_monto(sup_row[5]) if len(sup_row) > 5 and sup_row[5] is not None else costo_actual
        cp_actual = _normalizar_monto_opcional(sup_row[6]) if len(sup_row) > 6 else None

        nuevo_prov = prov_actual
        if "proveedor" in cambios and cambios["proveedor"] is not None:
            nuevo_prov = str(cambios["proveedor"]).strip()
            if not nuevo_prov:
                raise ErrorValidacionProducto("El nombre del preventista no puede estar vacío.")
            dup = conn.execute(
                """
                SELECT id FROM producto_proveedores
                WHERE producto_id = ? AND proveedor = ? COLLATE NOCASE AND id != ?;
                """,
                (id_producto, nuevo_prov, supplier_id),
            ).fetchone()
            if dup:
                raise ErrorDuplicadoProducto(
                    f"El producto ya posee una cotización registrada para '{nuevo_prov}'."
                )

        nuevo_cn = cn_actual
        nuevo_cp = cp_actual
        nuevo_costo = costo_actual
        cambio_costo = False

        has_cn_key = "costo_normal" in cambios and cambios["costo_normal"] is not None
        has_cp_key = "costo_promo" in cambios
        has_c_key = "costo" in cambios and cambios["costo"] is not None

        if has_cn_key or has_cp_key or has_c_key:
            if has_cn_key:
                cn_in = cambios["costo_normal"]
                cp_in = cambios["costo_promo"] if has_cp_key else cp_actual
            elif has_c_key:
                cn_in = cambios["costo"]
                cp_in = cambios["costo_promo"] if has_cp_key else None
            else:
                cn_in = cn_actual
                cp_in = cambios["costo_promo"]

            nuevo_cn, nuevo_cp, nuevo_costo = _validar_par_costos(cn_in, cp_in)
            cambio_costo = _hubo_cambio_costos(
                cn_actual, cp_actual, costo_actual,
                nuevo_cn, nuevo_cp, nuevo_costo,
            )

        nueva_nota = nota_actual
        if "nota" in cambios:
            raw_nota = cambios["nota"]
            if raw_nota is None:
                nueva_nota = None
            else:
                s_nota = str(raw_nota).strip()
                nueva_nota = s_nota if s_nota else None

        fecha_act = _fecha_actual_utc()
        nueva_fecha_costo = fecha_act if cambio_costo else fecha_costo_actual
        activar = bool(cambios.get("activar", False))

        upd_sets = ["proveedor = ?", "costo = ?", "nota = ?", "fecha_actualizacion_costo = ?"]
        upd_vals: List[Any] = [nuevo_prov, float(nuevo_costo), nueva_nota, nueva_fecha_costo]
        if tiene_cn:
            upd_sets.append("costo_normal = ?")
            upd_vals.append(float(nuevo_cn))
        if tiene_cp:
            upd_sets.append("costo_promo = ?")
            upd_vals.append(float(nuevo_cp) if nuevo_cp is not None else None)
        upd_vals.extend([supplier_id, id_producto])

        conn.execute(
            f"UPDATE producto_proveedores SET {', '.join(upd_sets)} WHERE id = ? AND producto_id = ?;",
            tuple(upd_vals),
        )

        if activar and _tiene_columna_es_principal(conn):
            conn.execute(
                """
                UPDATE producto_proveedores
                SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
                WHERE producto_id = ?;
                """,
                (supplier_id, id_producto),
            )

        sincronizar_proveedor_activo(
            conn,
            id_producto=id_producto,
            fecha_act=fecha_act,
            costo_anterior_override=float(anterior.get("costo", 0)),
            costo_normal_anterior_override=float(anterior.get("costo_normal", anterior.get("costo", 0))),
            costo_promo_anterior_override=anterior.get("costo_promo"),
        )

        posterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not posterior:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto actualizado.")

        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'EDITAR', ?, ?, ?, ?);
            """,
            (
                id_producto,
                json.dumps(anterior, ensure_ascii=False),
                json.dumps(posterior, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        try:
            conn.commit()
        except Exception:
            pass

        return posterior
    except (
        ProductoNoEncontrado,
        ProveedorProductoNoEncontrado,
        ErrorValidacionProducto,
        ErrorDuplicadoProducto,
        ErrorEsquemaNoPreparado,
    ):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(
            f"Error al actualizar cotización ID {supplier_id} del producto ID {id_producto}: {e}"
        ) from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def activar_proveedor_producto_turso(
    id_producto: int,
    supplier_id: int,
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Marca una cotización específica como única activa (es_principal = 1) y sincroniza productos."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tabla_proveedores(conn)
        _asegurar_tabla_auditoria(conn)

        anterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        cur_sup = conn.execute(
            "SELECT id FROM producto_proveedores WHERE id = ? AND producto_id = ?;",
            (supplier_id, id_producto),
        )
        if not cur_sup.fetchone():
            raise ProveedorProductoNoEncontrado(
                f"No existe la cotización ID {supplier_id} para el producto ID {id_producto}."
            )

        if not _tiene_columna_es_principal(conn):
            raise ErrorEsquemaNoPreparado(
                "La columna 'es_principal' no existe en 'producto_proveedores'. Se requiere aplicar la migración 016."
            )

        fecha_act = _fecha_actual_utc()
        conn.execute(
            """
            UPDATE producto_proveedores
            SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
            WHERE producto_id = ?;
            """,
            (supplier_id, id_producto),
        )

        sincronizar_proveedor_activo(
            conn,
            id_producto=id_producto,
            fecha_act=fecha_act,
            costo_anterior_override=float(anterior.get("costo", 0)),
            costo_normal_anterior_override=float(anterior.get("costo_normal", anterior.get("costo", 0))),
            costo_promo_anterior_override=anterior.get("costo_promo"),
        )

        posterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not posterior:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto actualizado.")

        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'EDITAR', ?, ?, ?, ?);
            """,
            (
                id_producto,
                json.dumps(anterior, ensure_ascii=False),
                json.dumps(posterior, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        try:
            conn.commit()
        except Exception:
            pass

        return posterior
    except (
        ProductoNoEncontrado,
        ProveedorProductoNoEncontrado,
        ErrorEsquemaNoPreparado,
    ):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(
            f"Error al activar cotización ID {supplier_id} del producto ID {id_producto}: {e}"
        ) from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def eliminar_proveedor_producto_turso(
    id_producto: int,
    supplier_id: int,
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
    """Elimina una cotización de producto_proveedores y sincroniza el activo (con fallback al más reciente)."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_tabla_proveedores(conn)
        _asegurar_tabla_auditoria(conn)

        anterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not anterior:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {id_producto}.")

        cur_sup = conn.execute(
            "SELECT id FROM producto_proveedores WHERE id = ? AND producto_id = ?;",
            (supplier_id, id_producto),
        )
        if not cur_sup.fetchone():
            raise ProveedorProductoNoEncontrado(
                f"No existe la cotización ID {supplier_id} para el producto ID {id_producto}."
            )

        fecha_act = _fecha_actual_utc()
        conn.execute(
            "DELETE FROM producto_proveedores WHERE id = ? AND producto_id = ?;",
            (supplier_id, id_producto),
        )

        # Sincroniza el activo (si se eliminó el activo, promueve automáticamente al más reciente)
        sincronizar_proveedor_activo(
            conn,
            id_producto=id_producto,
            fecha_act=fecha_act,
            costo_anterior_override=float(anterior.get("costo", 0)),
            costo_normal_anterior_override=float(anterior.get("costo_normal", anterior.get("costo", 0))),
            costo_promo_anterior_override=anterior.get("costo_promo"),
        )

        posterior = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not posterior:
            raise ErrorAdminCatalogo("Fallo al recuperar el producto actualizado.")

        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'EDITAR', ?, ?, ?, ?);
            """,
            (
                id_producto,
                json.dumps(anterior, ensure_ascii=False),
                json.dumps(posterior, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )

        try:
            conn.commit()
        except Exception:
            pass

        return posterior
    except (
        ProductoNoEncontrado,
        ProveedorProductoNoEncontrado,
        ErrorEsquemaNoPreparado,
    ):
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        raise ErrorAdminCatalogo(
            f"Error al eliminar cotización ID {supplier_id} del producto ID {id_producto}: {e}"
        ) from e
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass
