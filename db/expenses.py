"""Acceso y lógica contable para gastos, retiros y arqueo diario de caja.

Mantiene compatibilidad exacta con las fórmulas del sistema anterior (mostrar_visor)
y provee trazabilidad y anulación lógica de operaciones.
"""
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import json
import os
import sqlite3
from typing import Any, Dict, List, Optional, Set, Tuple, Union
from urllib.parse import urlparse
from zoneinfo import ZoneInfo
import pandas as pd

from db.readiness import ErrorEsquemaNoPreparado
from db.commercial_outbox_emitter import (
    enqueue_commercial_event,
    to_amount_cents,
    registrar_arqueo_adicionales_turno_db,
)

BACKEND_SHEETS = "SHEETS"
BACKEND_TURSO = "TURSO"

_HOST_DEV_AUTORIZADO = "genaro-pos-dev-alanrod10.aws-sa-east-1.turso.io"
_ENTORNO_DEV_AUTORIZADO = "genaro-pos-dev"
_ZONA_AR = ZoneInfo("America/Argentina/Jujuy")

COLUMNAS_GASTOS_POS = (
    "FECHA",
    "TIPO",
    "DETALLE",
    "MONTO_SALIDA",
    "ORIGEN_FONDOS",
    "METODO_PAGO",
)
COLUMNA_ID_INTERNO = "_TURSO_ID"


class ErrorGastosTurso(ValueError):
    """Error de formato, validación o consistencia de un gasto o arqueo."""


class ErrorConflictoIdempotencia(ErrorGastosTurso):
    """Lanzada cuando se reutiliza una clave de idempotencia con datos discordantes."""


def _abrir_conexion_dev():
    url = os.getenv("TURSO_DEV_DATABASE_URL", "").strip()
    token = os.getenv("TURSO_DEV_AUTH_TOKEN", "").strip()
    entorno = os.getenv("ENV_NAME", "").strip()

    parsed = urlparse(url)
    if (
        entorno != _ENTORNO_DEV_AUTORIZADO
        or parsed.scheme != "turso"
        or parsed.hostname != _HOST_DEV_AUTORIZADO
        or not token
    ):
        raise ErrorGastosTurso(
            "Conexión bloqueada: falta configurar el entorno autorizado "
            "genaro-pos-dev y su endpoint/token de desarrollo."
        )

    import turso_serverless

    conn = turso_serverless.connect(url, auth_token=token)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
    except Exception:
        pass
    return conn


@contextmanager
def _conexion(conn=None):
    propia = conn is None
    actual = _abrir_conexion_dev() if propia else conn
    try:
        yield actual
    finally:
        if propia:
            actual.close()


def _normalizar_monto_cierre(valor: Any) -> Union[int, float]:
    """Redondea a 2 decimales devolviendo int si es entero exacto."""
    if valor is None:
        return 0
    num = round(float(valor), 2)
    if abs(num) < 1e-9:
        return 0
    return int(num) if num.is_integer() else num


def _normalizar_fecha_iso(fecha_objetivo: str) -> str:
    """Convierte YYYY-MM-DD o DD/MM/YYYY (con o sin hora) a YYYY-MM-DD."""
    texto = str(fecha_objetivo or "").strip()
    if not texto:
        raise ErrorGastosTurso("La fecha objetivo es obligatoria.")
    parte_fecha = texto.split(" ")[0].split("T")[0]
    try:
        if "/" in parte_fecha:
            d, m, y = [int(p) for p in parte_fecha.split("/")[:3]]
        else:
            y, m, d = [int(p) for p in parte_fecha[:10].split("-")[:3]]
        return date(y, m, d).strftime("%Y-%m-%d")
    except Exception as exc:
        raise ErrorGastosTurso(f"Fecha inválida: {fecha_objetivo!r}.") from exc


def _normalizar_origen_fondos(origen_raw: Any, metodo: str) -> str:
    """Normaliza origen_fondos según el método de pago manteniendo retrocompatibilidad."""
    if metodo == "TRANSFERENCIA":
        return "Banco / Transferencia"
    raw = str(origen_raw or "").strip()
    if not raw:
        return "Caja general"
    low = raw.lower()
    if low == "caja general":
        return "Caja general"
    if low == "caja diaria":
        return "Caja diaria"
    return raw


def _rango_utc_dia_local(fecha_objetivo: str) -> Tuple[str, str]:
    """Calcula el intervalo UTC semiabierto [inicio_utc, fin_utc) para una fecha local en Argentina."""
    fecha_iso = _normalizar_fecha_iso(fecha_objetivo)
    y, m, d = [int(p) for p in fecha_iso.split("-")]

    inicio_local = datetime(y, m, d, 0, 0, 0, tzinfo=_ZONA_AR)
    fin_local = inicio_local + timedelta(days=1)
    inicio_utc = inicio_local.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    fin_utc = fin_local.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    return inicio_utc, fin_utc


def _fecha_utc(fecha):
    if fecha is None or pd.isna(fecha):
        raise ErrorGastosTurso("La fecha es obligatoria.")

    if isinstance(fecha, pd.Timestamp):
        fecha = fecha.to_pydatetime()

    if isinstance(fecha, datetime):
        dt = fecha
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_ZONA_AR)
        else:
            dt = dt.astimezone(_ZONA_AR)
    elif isinstance(fecha, date):
        dt = datetime.combine(fecha, datetime.min.time()).replace(
            tzinfo=_ZONA_AR
        )
    else:
        texto = str(fecha).strip()
        if not texto:
            raise ErrorGastosTurso("La fecha es obligatoria.")

        dt = None
        formatos = (
            "%d/%m/%Y %H:%M:%S",
            "%d/%m/%Y %H:%M",
            "%d/%m/%Y",
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d %H:%M",
            "%Y-%m-%d",
        )
        for formato in formatos:
            try:
                dt = datetime.strptime(texto, formato)
                dt = dt.replace(tzinfo=_ZONA_AR)
                break
            except ValueError:
                continue

        if dt is None:
            try:
                dt = datetime.fromisoformat(texto.replace("Z", "+00:00"))
            except ValueError as exc:
                raise ErrorGastosTurso(
                    f"Formato de fecha no reconocido: {texto!r}."
                ) from exc

            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=_ZONA_AR)
            else:
                dt = dt.astimezone(_ZONA_AR)

    return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _fecha_local(fecha_utc):
    try:
        dt = datetime.fromisoformat(str(fecha_utc).replace("Z", "+00:00"))
    except ValueError as exc:
        raise ErrorGastosTurso(
            f"Fecha UTC inválida en la base: {fecha_utc!r}."
        ) from exc

    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(_ZONA_AR).strftime("%d/%m/%Y %H:%M:%S")


def _entero_importe(valor, campo):
    if valor is None or pd.isna(valor):
        raise ErrorGastosTurso(f"{campo} es obligatorio.")

    try:
        numero = Decimal(str(valor).strip())
    except (InvalidOperation, ValueError, AttributeError) as exc:
        raise ErrorGastosTurso(f"{campo} no es un importe válido.") from exc

    if not numero.is_finite() or numero != numero.to_integral_value():
        raise ErrorGastosTurso(f"{campo} debe ser un importe entero en pesos.")

    return int(numero)


def _normalizar_registro_gasto(registro):
    if not hasattr(registro, "get"):
        raise ErrorGastosTurso("El gasto debe ser un registro tipo diccionario.")

    fecha = _fecha_utc(registro.get("FECHA") or registro.get("fecha"))
    tipo = str(registro.get("TIPO") or registro.get("tipo") or "General").strip() or "General"
    detalle = str(registro.get("DETALLE") or registro.get("detalle") or "").strip()
    if not detalle:
        raise ErrorGastosTurso("El detalle o concepto del gasto es obligatorio.")

    monto = _entero_importe(
        registro.get("MONTO_SALIDA") or registro.get("monto_salida"),
        "MONTO_SALIDA",
    )
    if monto <= 0:
        raise ErrorGastosTurso("El importe del gasto debe ser mayor que cero.")

    metodo = str(
        registro.get("METODO_PAGO") or registro.get("metodo_pago") or "EFECTIVO"
    ).strip().upper()
    if metodo not in ("EFECTIVO", "TRANSFERENCIA"):
        raise ErrorGastosTurso("El método de pago debe ser EFECTIVO o TRANSFERENCIA.")

    origen_raw = registro.get("ORIGEN_FONDOS")
    if origen_raw is None:
        origen_raw = registro.get("origen_fondos")
    origen = _normalizar_origen_fondos(origen_raw, metodo)

    idempotency_key = registro.get("idempotency_key") or registro.get("IDEMPOTENCY_KEY")
    if idempotency_key is not None:
        idempotency_key = str(idempotency_key).strip()
        if not idempotency_key:
            idempotency_key = None

    return {
        "fecha_hora_utc": fecha,
        "tipo": tipo,
        "detalle": detalle,
        "monto_salida": monto,
        "origen_fondos": origen,
        "metodo_pago": metodo,
        "idempotency_key": idempotency_key,
    }


def _consultar_gasto_por_idempotency_key(conn, idempotency_key: str) -> Optional[dict]:
    """Busca un gasto existente por su clave de idempotencia."""
    try:
        fila = conn.execute(
            """
            SELECT id, fecha_hora_utc, tipo, detalle, monto_salida,
                   origen_fondos, metodo_pago, anulado, idempotency_key
            FROM gastos_retiros
            WHERE idempotency_key = ?
            """,
            (idempotency_key,),
        ).fetchone()
    except sqlite3.OperationalError:
        return None

    if not fila:
        return None

    return {
        "id": int(fila[0]),
        "fecha_hora_utc": fila[1],
        "tipo": fila[2],
        "detalle": fila[3],
        "monto_salida": int(fila[4]),
        "origen_fondos": fila[5],
        "metodo_pago": fila[6],
        "anulado": int(fila[7]),
        "idempotency_key": fila[8],
    }


def _verificar_identidad_gasto(existente: dict, norm: dict) -> None:
    """Verifica si los datos del gasto coinciden exactamente con la operación previa."""
    if existente.get("anulado", 0) == 1:
        raise ErrorConflictoIdempotencia(
            f"Conflicto de idempotencia: la operación con clave '{norm['idempotency_key']}' "
            "fue anulada previamente y no puede reintentarse."
        )

    tipo_existente = str(existente.get("tipo", "")).strip().lower()
    tipo_nuevo = str(norm.get("tipo", "")).strip().lower()
    origen_existente = str(existente.get("origen_fondos", "")).strip().lower()
    origen_nuevo = str(norm.get("origen_fondos", "")).strip().lower()

    if (
        existente.get("detalle", "").strip() != norm.get("detalle", "").strip()
        or existente.get("monto_salida") != norm.get("monto_salida")
        or tipo_existente != tipo_nuevo
        or origen_existente != origen_nuevo
        or str(existente.get("metodo_pago", "")).strip().upper() != str(norm.get("metodo_pago", "")).strip().upper()
    ):
        raise ErrorConflictoIdempotencia(
            f"Conflicto de idempotencia: la clave '{norm['idempotency_key']}' ya fue utilizada "
            "con datos comerciales diferentes."
        )


def _insertar_gasto(conn, norm: dict) -> int:
    idempotency_key = norm.get("idempotency_key")
    try:
        cursor = conn.execute(
            """
            INSERT INTO gastos_retiros (
                legacy_row_id, fecha_hora_utc, tipo, detalle,
                monto_salida, origen_fondos, metodo_pago, anulado, idempotency_key
            )
            VALUES (NULL, ?, ?, ?, ?, ?, ?, 0, ?)
            """,
            (
                norm["fecha_hora_utc"],
                norm["tipo"],
                norm["detalle"],
                norm["monto_salida"],
                norm["origen_fondos"],
                norm["metodo_pago"],
                idempotency_key,
            ),
        )
    except sqlite3.OperationalError as e:
        msg = str(e).lower()
        if "no column named idempotency_key" in msg or "no such column: idempotency_key" in msg:
            if idempotency_key:
                raise ErrorEsquemaNoPreparado(
                    "La tabla gastos_retiros no contiene la columna 'idempotency_key'. "
                    "Requiere aplicar la migración 010."
                ) from e
            cursor = conn.execute(
                """
                INSERT INTO gastos_retiros (
                    legacy_row_id, fecha_hora_utc, tipo, detalle,
                    monto_salida, origen_fondos, metodo_pago, anulado
                )
                VALUES (NULL, ?, ?, ?, ?, ?, ?, 0)
                """,
                (
                    norm["fecha_hora_utc"],
                    norm["tipo"],
                    norm["detalle"],
                    norm["monto_salida"],
                    norm["origen_fondos"],
                    norm["metodo_pago"],
                ),
            )
        else:
            raise

    rowid = getattr(cursor, "lastrowid", None)
    if rowid is None:
        fila = conn.execute("SELECT last_insert_rowid()").fetchone()
        rowid = fila[0]
    return int(rowid)


def registrar_gasto_idempotente_turso(
    registro: dict,
    idempotency_key: Optional[str] = None,
    actor: str = "sistema",
    conn=None,
) -> Tuple[int, bool]:
    """Inserta un gasto o retiro de forma idempotente con auditoría atómica.

    Retorna una tupla (id_gasto, es_reintento).
    Si idempotency_key ya fue confirmada con datos idénticos, retorna el ID existente
    y es_reintento=True sin duplicar egresos ni auditoría.
    Si difiere en sus datos, lanza ErrorConflictoIdempotencia.
    """
    norm = _normalizar_registro_gasto(registro)
    if idempotency_key:
        norm["idempotency_key"] = str(idempotency_key).strip()

    key = norm.get("idempotency_key")

    with _conexion(conn) as conexion:
        try:
            conexion.execute("BEGIN IMMEDIATE")
            if key:
                existente = _consultar_gasto_por_idempotency_key(conexion, key)
                if existente:
                    _verificar_identidad_gasto(existente, norm)
                    conexion.commit()
                    return existente["id"], True

            nuevo_id = _insertar_gasto(conexion, norm)

            # Auditoría atómica de creación de gasto (migración 006)
            try:
                conexion.execute(
                    """
                    INSERT INTO gastos_auditoria (gasto_id, accion, valores_anteriores, valores_nuevos, actor)
                    VALUES (?, 'CREAR', NULL, ?, ?)
                    """,
                    (nuevo_id, json.dumps(norm, ensure_ascii=False), actor),
                )
            except Exception as e:
                if "no such table" in str(e).lower() or "gastos_auditoria" in str(e).lower():
                    raise ErrorEsquemaNoPreparado(
                        f"Error al registrar auditoría de gasto: {str(e)}. Se requiere la tabla 'gastos_auditoria' (migración 006)."
                    ) from e
                raise

            # Emisión de evento outbox en la misma transacción atómica
            enqueue_commercial_event(
                conn=conexion,
                event_type="EXPENSE_CONFIRMED",
                entity_type="GASTO",
                entity_id=nuevo_id,
                action_type="CONFIRM",
                idempotency_key=f"COMM_EXPENSE_{nuevo_id}_CONFIRM",
                payload={
                    "gasto_id": nuevo_id,
                    "tipo": norm.get("tipo", "GASTO"),
                    "detalle": norm.get("detalle", ""),
                    "monto_salida_cents": to_amount_cents(norm.get("monto_salida")),
                    "origen_fondos": norm.get("origen_fondos", "CAJA_DIARIA"),
                    "metodo_pago": norm.get("metodo_pago", "EFECTIVO"),
                    "fecha_hora_utc": norm.get("fecha_hora_utc"),
                    "actor": actor,
                    "commercial_idempotency_key": key,
                },
                created_at=norm.get("fecha_hora_utc"),
            )

            conexion.commit()
            return nuevo_id, False
        except sqlite3.IntegrityError:
            conexion.rollback()
            if key:
                existente = _consultar_gasto_por_idempotency_key(conexion, key)
                if existente:
                    _verificar_identidad_gasto(existente, norm)
                    return existente["id"], True
            raise
        except Exception:
            conexion.rollback()
            raise


def registrar_gasto_turso(registro: dict, actor: str = "sistema", conn=None) -> int:
    """Inserta un gasto o retiro validado y retorna su ID."""
    nuevo_id, _ = registrar_gasto_idempotente_turso(registro, actor=actor, conn=conn)
    return nuevo_id


def obtener_gasto_por_id_turso(id_gasto: int, conn=None) -> Optional[dict]:
    """Obtiene un gasto puntual por ID."""
    with _conexion(conn) as conexion:
        try:
            fila = conexion.execute(
                """
                SELECT id, fecha_hora_utc, tipo, detalle, monto_salida,
                       origen_fondos, metodo_pago, anulado, idempotency_key
                FROM gastos_retiros
                WHERE id = ?
                """,
                (id_gasto,),
            ).fetchone()
            tiene_key = True
        except sqlite3.OperationalError:
            fila = conexion.execute(
                """
                SELECT id, fecha_hora_utc, tipo, detalle, monto_salida,
                       origen_fondos, metodo_pago, anulado
                FROM gastos_retiros
                WHERE id = ?
                """,
                (id_gasto,),
            ).fetchone()
            tiene_key = False

        if not fila:
            return None
        return {
            COLUMNA_ID_INTERNO: int(fila[0]),
            "FECHA": _fecha_local(fila[1]),
            "FECHA_HORA_UTC": fila[1],
            "TIPO": fila[2],
            "DETALLE": fila[3],
            "MONTO_SALIDA": int(fila[4]),
            "ORIGEN_FONDOS": fila[5],
            "METODO_PAGO": fila[6],
            "ANULADO": int(fila[7]),
            "IDEMPOTENCY_KEY": fila[8] if tiene_key and len(fila) > 8 else None,
        }


def cargar_gastos_turso(
    conn=None,
    fecha_filtro: Optional[str] = None,
    incluir_anulados: bool = False,
) -> pd.DataFrame:
    """Devuelve los gastos registrados como DataFrame."""
    condicion = "" if incluir_anulados else "WHERE anulado = 0"
    query = f"""
        SELECT id, fecha_hora_utc, tipo, detalle, monto_salida,
               origen_fondos, metodo_pago, anulado
        FROM gastos_retiros
        {condicion}
        ORDER BY replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') DESC, id DESC
    """
    with _conexion(conn) as conexion:
        filas = conexion.execute(query).fetchall()

    registros = []
    columnas = [COLUMNA_ID_INTERNO, *COLUMNAS_GASTOS_POS]
    if incluir_anulados:
        columnas.append("ANULADO")

    for fila in filas:
        f_local = _fecha_local(fila[1])
        item = {
            COLUMNA_ID_INTERNO: int(fila[0]),
            "FECHA": f_local,
            "TIPO": fila[2],
            "DETALLE": fila[3],
            "MONTO_SALIDA": int(fila[4]),
            "ORIGEN_FONDOS": fila[5],
            "METODO_PAGO": fila[6],
        }
        if incluir_anulados:
            item["ANULADO"] = int(fila[7])
        registros.append(item)

    df = pd.DataFrame(registros, columns=columnas)
    if df.empty or not fecha_filtro:
        return df

    # Filtrar por fecha
    ff = str(fecha_filtro).strip()
    try:
        if "/" in ff:
            d, m, y = [int(p) for p in ff.split("/")[:3]]
            target = f"{y:04d}-{m:02d}-{d:02d}"
        else:
            target = ff[:10]
    except Exception:
        target = ff

    def _coincide(f_str):
        try:
            d, m, y = [int(p) for p in f_str.split(" ")[0].split("/")[:3]]
            return f"{y:04d}-{m:02d}-{d:02d}" == target
        except Exception:
            return False

    return df[df["FECHA"].apply(_coincide)]


def editar_gasto_turso(id_gasto: int, registro_editado: dict, actor: str = "sistema", conn=None) -> dict:
    """Actualiza un gasto específico sin alterar otros garantizando auditoría."""
    norm = _normalizar_registro_gasto(registro_editado)

    with _conexion(conn) as conexion:
        try:
            conexion.execute("BEGIN IMMEDIATE")
            actual_row = conexion.execute(
                "SELECT id, fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado FROM gastos_retiros WHERE id = ?",
                (id_gasto,),
            ).fetchone()
            if not actual_row:
                raise ErrorGastosTurso(f"Gasto #{id_gasto} no encontrado.")
            if actual_row[7] == 1:
                raise ErrorGastosTurso(f"El gasto #{id_gasto} está anulado y no puede editarse.")

            prev_dict = {
                "id": actual_row[0], "fecha_hora_utc": actual_row[1], "tipo": actual_row[2],
                "detalle": actual_row[3], "monto_salida": actual_row[4], "origen_fondos": actual_row[5],
                "metodo_pago": actual_row[6], "anulado": actual_row[7]
            }

            conexion.execute(
                """
                UPDATE gastos_retiros
                SET fecha_hora_utc = ?, tipo = ?, detalle = ?,
                    monto_salida = ?, origen_fondos = ?, metodo_pago = ?
                WHERE id = ? AND anulado = 0
                """,
                (
                    norm["fecha_hora_utc"],
                    norm["tipo"],
                    norm["detalle"],
                    norm["monto_salida"],
                    norm["origen_fondos"],
                    norm["metodo_pago"],
                    id_gasto,
                ),
            )

            try:
                conexion.execute(
                    """
                    INSERT INTO gastos_auditoria (gasto_id, accion, valores_anteriores, valores_nuevos, actor)
                    VALUES (?, 'EDITAR', ?, ?, ?)
                    """,
                    (id_gasto, json.dumps(prev_dict, ensure_ascii=False), json.dumps(norm, ensure_ascii=False), actor),
                )
            except Exception as e:
                if "no such table" in str(e).lower() or "gastos_auditoria" in str(e).lower():
                    raise ErrorEsquemaNoPreparado(
                        f"Error al registrar auditoría de gasto: {str(e)}. Se requiere la tabla 'gastos_auditoria' (migración 006)."
                    ) from e
                raise

            # Emisión de evento outbox de edición / ajuste
            enqueue_commercial_event(
                conn=conexion,
                event_type="EXPENSE_ADJUSTED",
                entity_type="GASTO",
                entity_id=id_gasto,
                action_type="ADJUST",
                idempotency_key=f"COMM_EXPENSE_{id_gasto}_ADJUST_{norm['fecha_hora_utc']}",
                payload={
                    "gasto_id": id_gasto,
                    "tipo": norm.get("tipo", "GASTO"),
                    "detalle": norm.get("detalle", ""),
                    "monto_salida_cents": to_amount_cents(norm.get("monto_salida")),
                    "origen_fondos": norm.get("origen_fondos", "CAJA_DIARIA"),
                    "metodo_pago": norm.get("metodo_pago", "EFECTIVO"),
                    "fecha_hora_utc": norm.get("fecha_hora_utc"),
                    "actor": actor,
                    "reference_action": "CONFIRM",
                    "reference_idempotency_key": f"COMM_EXPENSE_{id_gasto}_CONFIRM",
                },
                created_at=norm.get("fecha_hora_utc"),
            )

            conexion.commit()
            return obtener_gasto_por_id_turso(id_gasto, conn=conexion)
        except Exception:
            conexion.rollback()
            raise


def anular_gasto_turso(id_gasto: int, motivo: Optional[str] = None, actor: str = "sistema", conn=None) -> dict:
    """Anula lógicamente un gasto garantizando auditoría."""
    with _conexion(conn) as conexion:
        try:
            conexion.execute("BEGIN IMMEDIATE")
            actual = conexion.execute(
                "SELECT id, fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado FROM gastos_retiros WHERE id = ?",
                (id_gasto,),
            ).fetchone()
            if not actual:
                raise ErrorGastosTurso(f"Gasto #{id_gasto} no encontrado.")
            if actual[7] == 1:
                return obtener_gasto_por_id_turso(id_gasto, conn=conexion)

            prev_dict = {
                "id": actual[0], "fecha_hora_utc": actual[1], "tipo": actual[2],
                "detalle": actual[3], "monto_salida": actual[4], "origen_fondos": actual[5],
                "metodo_pago": actual[6], "anulado": actual[7]
            }

            conexion.execute(
                "UPDATE gastos_retiros SET anulado = 1 WHERE id = ?",
                (id_gasto,),
            )

            try:
                conexion.execute(
                    """
                    INSERT INTO gastos_auditoria (gasto_id, accion, valores_anteriores, valores_nuevos, actor)
                    VALUES (?, 'ANULAR', ?, ?, ?)
                    """,
                    (
                        id_gasto,
                        json.dumps({**prev_dict, "motivo": motivo or "Anulación de usuario"}, ensure_ascii=False),
                        json.dumps({"anulado": 1}, ensure_ascii=False),
                        actor,
                    ),
                )
            except Exception as e:
                if "no such table" in str(e).lower() or "gastos_auditoria" in str(e).lower():
                    raise ErrorEsquemaNoPreparado(
                        f"Error al registrar auditoría de gasto: {str(e)}. Se requiere la tabla 'gastos_auditoria' (migración 006)."
                    ) from e
                raise

            # Emisión de evento outbox de anulación en la misma transacción atómica
            enqueue_commercial_event(
                conn=conexion,
                event_type="EXPENSE_VOIDED",
                entity_type="GASTO",
                entity_id=id_gasto,
                action_type="VOID",
                idempotency_key=f"COMM_EXPENSE_{id_gasto}_VOID",
                payload={
                    "gasto_id": id_gasto,
                    "tipo": actual[2],
                    "detalle": actual[3],
                    "monto_salida_cents": to_amount_cents(actual[4]),
                    "origen_fondos": actual[5],
                    "metodo_pago": actual[6],
                    "motivo": motivo or "Anulación de usuario",
                    "actor": actor,
                    "reference_action": "CONFIRM",
                    "reference_idempotency_key": f"COMM_EXPENSE_{id_gasto}_CONFIRM",
                },
            )

            conexion.commit()
            return obtener_gasto_por_id_turso(id_gasto, conn=conexion)
        except Exception:
            conexion.rollback()
            raise


def calcular_resumen_gastos_turso(fecha_filtro: Optional[str] = None, conn=None) -> dict:
    """Calcula totales de gastos del período separando efectivo y transferencias."""
    df = cargar_gastos_turso(conn=conn, fecha_filtro=fecha_filtro, incluir_anulados=True)
    if df.empty:
        return {
            "total_operaciones": 0,
            "gastos_efvo": 0,
            "gastos_transf": 0,
            "gastos_total": 0,
            "operaciones_anuladas": 0,
        }

    activas = df[df["ANULADO"] == 0] if "ANULADO" in df.columns else df
    anuladas = df[df["ANULADO"] == 1] if "ANULADO" in df.columns else pd.DataFrame()

    gastos_efvo = int(activas.loc[activas["METODO_PAGO"] == "EFECTIVO", "MONTO_SALIDA"].sum())
    gastos_transf = int(activas.loc[activas["METODO_PAGO"] == "TRANSFERENCIA", "MONTO_SALIDA"].sum())

    return {
        "total_operaciones": len(activas),
        "gastos_efvo": gastos_efvo,
        "gastos_transf": gastos_transf,
        "gastos_total": gastos_efvo + gastos_transf,
        "operaciones_anuladas": len(anuladas),
    }


def _columnas_cierres_diarios(conn) -> Set[str]:
    """Obtiene el conjunto de columnas existentes en cierres_diarios (o vacío si no existe)."""
    try:
        rows = conn.execute("PRAGMA table_info(cierres_diarios)").fetchall()
        return {str(r[1]) for r in rows}
    except Exception:
        return set()


def _mapear_fila_cierre(row_dict: Dict[str, Any]) -> Dict[str, Any]:
    """Mapea una fila de cierres_diarios a la estructura unificada v2 + compatibilidad legacy."""
    es_v2 = int(row_dict.get("es_cierre_v2") or 0)

    efvo_esp_legacy = _normalizar_monto_cierre(row_dict.get("efectivo_esperado", 0))
    efvo_cont_legacy = _normalizar_monto_cierre(row_dict.get("efectivo_contado", 0))
    dif_legacy = _normalizar_monto_cierre(row_dict.get("diferencia", 0))
    v_efvo_legacy = _normalizar_monto_cierre(row_dict.get("total_ventas_efvo", 0))
    v_transf_legacy = _normalizar_monto_cierre(row_dict.get("total_ventas_transf", 0))
    g_efvo_legacy = _normalizar_monto_cierre(row_dict.get("total_gastos_efvo", 0))
    g_transf_legacy = _normalizar_monto_cierre(row_dict.get("total_gastos_transf", 0))
    banco_legacy = _normalizar_monto_cierre(row_dict.get("total_banco", 0))

    if es_v2 == 1:
        cambio_inicial = _normalizar_monto_cierre(row_dict.get("cambio_inicial", 0))
        ventas_efvo_dr = _normalizar_monto_cierre(row_dict.get("ventas_efectivo_drugstore", 0))
        ventas_transf_dr = _normalizar_monto_cierre(row_dict.get("ventas_transferencia_drugstore", 0))
        gastos_cd = _normalizar_monto_cierre(row_dict.get("gastos_caja_diaria", 0))
        gastos_cg = _normalizar_monto_cierre(row_dict.get("gastos_caja_general", 0))
        gastos_tr = _normalizar_monto_cierre(row_dict.get("gastos_transferencia", 0))
        compras_ef = _normalizar_monto_cierre(row_dict.get("compras_efectivo", 0))
        compras_tr = _normalizar_monto_cierre(row_dict.get("compras_transferencia", 0))
        efvo_esp_cajon = _normalizar_monto_cierre(row_dict.get("efectivo_esperado_cajon", efvo_esp_legacy))
        efvo_cont_cajon = _normalizar_monto_cierre(row_dict.get("efectivo_contado_cajon", efvo_cont_legacy))
        dif_cajon = _normalizar_monto_cierre(row_dict.get("diferencia_cajon", dif_legacy))
        cambio_dejado = _normalizar_monto_cierre(row_dict.get("cambio_dejado_cajon", 0))
        pase_cg = _normalizar_monto_cierre(row_dict.get("pase_caja_general", 0))
        cg_ant = _normalizar_monto_cierre(row_dict.get("caja_general_anterior", 0))
        cg_esp = _normalizar_monto_cierre(row_dict.get("caja_general_esperada", 0))
        cg_real = _normalizar_monto_cierre(row_dict.get("caja_general_real", 0))
        dif_cg = _normalizar_monto_cierre(row_dict.get("diferencia_caja_general", 0))
        transf_reales = _normalizar_monto_cierre(row_dict.get("transferencias_reales", 0))
        dif_transf = _normalizar_monto_cierre(row_dict.get("diferencia_transferencias", 0))
        neto_digital = _normalizar_monto_cierre(row_dict.get("neto_digital_dia", banco_legacy))
        saldo_digital_esp = _normalizar_monto_cierre(transf_reales - dif_transf)
        saldo_digital_ant = _normalizar_monto_cierre(saldo_digital_esp - neto_digital)
        dif_total = _normalizar_monto_cierre(dif_cajon + dif_cg + dif_transf)
    else:
        cambio_inicial = 0
        ventas_efvo_dr = v_efvo_legacy
        ventas_transf_dr = v_transf_legacy
        gastos_cd = g_efvo_legacy
        gastos_cg = 0
        gastos_tr = g_transf_legacy
        compras_ef = 0
        compras_tr = 0
        efvo_esp_cajon = efvo_esp_legacy
        efvo_cont_cajon = efvo_cont_legacy
        dif_cajon = dif_legacy
        cambio_dejado = 0
        pase_cg = 0
        cg_ant = 0
        cg_esp = 0
        cg_real = 0
        dif_cg = 0
        transf_reales = 0
        dif_transf = 0
        neto_digital = banco_legacy
        saldo_digital_ant = 0
        saldo_digital_esp = banco_legacy
        dif_total = dif_legacy

    total_ventas_dr = _normalizar_monto_cierre(ventas_efvo_dr + ventas_transf_dr)
    actor = str(row_dict.get("cerrado_por") or "sistema")

    return {
        "id": int(row_dict["id"]),
        "fecha": str(row_dict["fecha"]),
        # Campos v2 100% Drugstore
        "cambio_inicial": cambio_inicial,
        "ventas_efectivo_drugstore": ventas_efvo_dr,
        "ventas_transferencia_drugstore": ventas_transf_dr,
        "total_ventas_drugstore": total_ventas_dr,
        "gastos_caja_diaria": gastos_cd,
        "gastos_caja_general": gastos_cg,
        "gastos_transferencia": gastos_tr,
        "compras_efectivo": compras_ef,
        "compras_transferencia": compras_tr,
        "efectivo_esperado_cajon": efvo_esp_cajon,
        "efectivo_contado_cajon": efvo_cont_cajon,
        "diferencia_cajon": dif_cajon,
        "cambio_dejado_cajon": cambio_dejado,
        "pase_caja_general": pase_cg,
        "caja_general_anterior": cg_ant,
        "caja_general_esperada": cg_esp,
        "caja_general_real": cg_real,
        "diferencia_caja_general": dif_cg,
        "transferencias_reales": transf_reales,
        "diferencia_transferencias": dif_transf,
        "neto_digital_dia": neto_digital,
        "saldo_digital_anterior": saldo_digital_ant,
        "saldo_digital_esperado": saldo_digital_esp,
        "diferencia_total": dif_total,
        "es_cierre_v2": es_v2,
        "responsable": actor,
        # Campos de compatibilidad legacy
        "efectivo_esperado": int(round(efvo_esp_legacy)),
        "efectivo_contado": int(round(efvo_cont_legacy)),
        "diferencia": int(round(dif_legacy)),
        "total_ventas_efvo": int(round(v_efvo_legacy)),
        "total_ventas_transf": int(round(v_transf_legacy)),
        "total_servicios_efvo": int(round(float(row_dict.get("total_servicios_efvo") or 0))),
        "total_servicios_transf": int(round(float(row_dict.get("total_servicios_transf") or 0))),
        "total_gastos_efvo": int(round(g_efvo_legacy)),
        "total_gastos_transf": int(round(g_transf_legacy)),
        "total_banco": int(round(banco_legacy)),
        "observaciones": str(row_dict.get("observaciones") or ""),
        "cerrado_por": actor,
        "cerrado_en_utc": row_dict.get("cerrado_en_utc") or "",
        "actualizado_en_utc": row_dict.get("actualizado_en_utc"),
    }


def calcular_arqueo_diario_turso(fecha_objetivo: str, conn=None) -> dict:
    """Calcula el arqueo diario 100% exclusivo del Drugstore (Caja Diaria, Caja General y Transferencias).

    Reglas:
    - NO mezcla Prepay, Claro ni Adicionales/Comisiones (ni ganancia estimada 10%).
    - Usa ventana horaria exacta de Jujuy (America/Argentina/Jujuy) con normalización UTC 'T' / ' '.
    - Resta automáticamente recepciones pagadas de esa fecha_recepcion (Efectivo/Contado,
      Transferencia y desglose de Mixto; excluye Cuenta Corriente / Microcrédito).
    - Separa gastos en efectivo por origen: 'Caja general' vs 'Caja diaria' (legacy -> Caja diaria).
    - Arrastra cambio_inicial (cambio_dejado_cajon) y caja_general_anterior (caja_general_real)
      del último cierre v2 anterior.
    """
    from db.receptions import clasificar_condicion_pago_resumen

    fecha_iso = _normalizar_fecha_iso(fecha_objetivo)
    inicio_utc, fin_utc = _rango_utc_dia_local(fecha_iso)

    ventas_efvo = 0
    ventas_transf = 0
    total_ventas = 0
    cant_tickets = 0

    gastos_caja_diaria = 0
    gastos_caja_general = 0
    gastos_transf = 0

    compras_efvo_cents = 0
    compras_transf_cents = 0

    tiene_cierre_anterior = False
    fecha_cierre_anterior: Optional[str] = None
    cambio_inicial: Union[int, float] = 0
    caja_general_anterior: Union[int, float] = 0
    saldo_digital_anterior: Union[int, float] = 0
    cierre_existente: Optional[dict] = None

    with _conexion(conn) as conexion:
        # 1. Ventas Drugstore (tickets activos del día local Jujuy)
        try:
            row_v = conexion.execute(
                """
                SELECT
                    COALESCE(COUNT(*), 0),
                    COALESCE(SUM(monto_efectivo), 0),
                    COALESCE(SUM(monto_transferencia), 0),
                    COALESCE(SUM(total_venta), 0)
                FROM tickets
                WHERE anulado = 0
                  AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') >= ?
                  AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') < ?
                """,
                (inicio_utc, fin_utc),
            ).fetchone()
            if row_v:
                cant_tickets = int(row_v[0] or 0)
                ventas_efvo = int(row_v[1] or 0)
                ventas_transf = int(row_v[2] or 0)
                total_ventas = int(row_v[3] or 0)
                if total_ventas == 0 and (ventas_efvo + ventas_transf) > 0:
                    total_ventas = ventas_efvo + ventas_transf
        except sqlite3.OperationalError as exc:
            msg = str(exc).lower()
            if "no such table" in msg and "tickets" in msg:
                pass
            else:
                raise

        # 2. Gastos y Retiros activos del día local Jujuy (separados por Caja diaria vs Caja general vs Transf)
        try:
            row_g = conexion.execute(
                """
                SELECT
                    COALESCE(SUM(CASE WHEN metodo_pago = 'EFECTIVO' AND LOWER(TRIM(COALESCE(origen_fondos, ''))) != 'caja general' THEN monto_salida ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN metodo_pago = 'EFECTIVO' AND LOWER(TRIM(COALESCE(origen_fondos, ''))) = 'caja general' THEN monto_salida ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN metodo_pago = 'TRANSFERENCIA' THEN monto_salida ELSE 0 END), 0)
                FROM gastos_retiros
                WHERE anulado = 0
                  AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') >= ?
                  AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') < ?
                """,
                (inicio_utc, fin_utc),
            ).fetchone()
            if row_g:
                gastos_caja_diaria = int(row_g[0] or 0)
                gastos_caja_general = int(row_g[1] or 0)
                gastos_transf = int(row_g[2] or 0)
        except sqlite3.OperationalError as exc:
            msg = str(exc).lower()
            if "no such table" in msg and "gastos_retiros" in msg:
                pass
            else:
                raise

        # 3. Compras a Preventistas (compras_recepciones de fecha_recepcion)
        try:
            filas_rec = conexion.execute(
                """
                SELECT condicion_pago, total_final
                FROM compras_recepciones
                WHERE fecha_recepcion = ?
                """,
                (fecha_iso,),
            ).fetchall()
            for cond_raw, total_final in filas_rec:
                cat, ef_unit, tr_unit = clasificar_condicion_pago_resumen(cond_raw)
                total_cents = int(round(float(total_final or 0) * 100))
                if cat == "efectivo":
                    compras_efvo_cents += total_cents
                elif cat == "transferencia":
                    compras_transf_cents += total_cents
                elif cat == "mixto":
                    if ef_unit > 0:
                        compras_efvo_cents += int(round(ef_unit * 100))
                    if tr_unit > 0:
                        compras_transf_cents += int(round(tr_unit * 100))
        except sqlite3.OperationalError as exc:
            msg = str(exc).lower()
            if "no such table" in msg and "compras_recepciones" in msg:
                pass
            else:
                raise

        # 4. Último cierre v2 previo y cierre existente de la fecha consultada
        cols_cierres = _columnas_cierres_diarios(conexion)
        if cols_cierres:
            if "es_cierre_v2" in cols_cierres:
                col_transf_prev = (
                    "transferencias_reales" if "transferencias_reales" in cols_cierres else "0"
                )
                prev_row = conexion.execute(
                    f"""
                    SELECT fecha, cambio_dejado_cajon, caja_general_real, {col_transf_prev}
                    FROM cierres_diarios
                    WHERE fecha < ? AND es_cierre_v2 = 1
                    ORDER BY fecha DESC, id DESC
                    LIMIT 1
                    """,
                    (fecha_iso,),
                ).fetchone()
                if prev_row:
                    tiene_cierre_anterior = True
                    fecha_cierre_anterior = str(prev_row[0])
                    cambio_inicial = _normalizar_monto_cierre(prev_row[1])
                    caja_general_anterior = _normalizar_monto_cierre(prev_row[2])
                    saldo_digital_anterior = _normalizar_monto_cierre(prev_row[3])

            cierre_existente = obtener_cierre_diario_turso(fecha_iso, conn=conexion)

    if not tiene_cierre_anterior and cierre_existente and cierre_existente.get("es_cierre_v2") == 1:
        cambio_inicial = _normalizar_monto_cierre(cierre_existente.get("cambio_inicial", 0))
        caja_general_anterior = _normalizar_monto_cierre(cierre_existente.get("caja_general_anterior", 0))
        saldo_digital_anterior = _normalizar_monto_cierre(cierre_existente.get("saldo_digital_anterior", 0))

    compras_efectivo = _normalizar_monto_cierre(compras_efvo_cents / 100.0)
    compras_transferencia = _normalizar_monto_cierre(compras_transf_cents / 100.0)
    gastos_efvo_total = _normalizar_monto_cierre(gastos_caja_diaria + gastos_caja_general)
    gastos_total = _normalizar_monto_cierre(gastos_efvo_total + gastos_transf)

    efectivo_esperado_cajon = _normalizar_monto_cierre(
        cambio_inicial + ventas_efvo - gastos_caja_diaria
    )
    pase_ref = (
        cierre_existente["pase_caja_general"]
        if (cierre_existente and cierre_existente.get("es_cierre_v2") == 1)
        else 0
    )
    caja_general_esperada = _normalizar_monto_cierre(
        caja_general_anterior + pase_ref - compras_efectivo - gastos_caja_general
    )
    neto_digital_dia = _normalizar_monto_cierre(
        ventas_transf - compras_transferencia - gastos_transf
    )
    saldo_digital_esperado = _normalizar_monto_cierre(
        saldo_digital_anterior + neto_digital_dia
    )

    return {
        "fecha": fecha_iso,
        # Ventas 100% Drugstore
        "cant_tickets": cant_tickets,
        "ventas_efectivo_drugstore": ventas_efvo,
        "ventas_transferencia_drugstore": ventas_transf,
        "total_ventas_drugstore": total_ventas,
        # Gastos y Retiros separados por origen
        "gastos_caja_diaria": gastos_caja_diaria,
        "gastos_caja_general": gastos_caja_general,
        "gastos_transferencia": gastos_transf,
        # Compras a Preventistas (Recepciones pagadas del día)
        "compras_efectivo": compras_efectivo,
        "compras_transferencia": compras_transferencia,
        # Arrastre entre días
        "cambio_inicial": cambio_inicial,
        "caja_general_anterior": caja_general_anterior,
        "saldo_digital_anterior": saldo_digital_anterior,
        "tiene_cierre_anterior": tiene_cierre_anterior,
        "fecha_cierre_anterior": fecha_cierre_anterior,
        # Totales base calculados
        "efectivo_esperado_cajon": efectivo_esperado_cajon,
        "caja_general_esperada": caja_general_esperada,
        "neto_digital_dia": neto_digital_dia,
        "saldo_digital_esperado": saldo_digital_esperado,
        "cierre_existente": cierre_existente,
        # Aliases de compatibilidad
        "ventas_efvo": ventas_efvo,
        "ventas_efectivo": ventas_efvo,
        "ventas_transf": ventas_transf,
        "total_ventas": total_ventas,
        "gastos_efvo": gastos_efvo_total,
        "gastos_efectivo": gastos_efvo_total,
        "gastos_transf": gastos_transf,
        "gastos_total": gastos_total,
        "efectivo_disponible_drugstore": ventas_efvo,
        "efectivo_esperado": efectivo_esperado_cajon,
        "total_banco": neto_digital_dia,
    }


def _parse_monto_finito(valor: Any, campo: str) -> Union[int, float]:
    if valor is None:
        raise ErrorGastosTurso(f"{campo} es obligatorio.")
    try:
        num = float(valor)
    except (TypeError, ValueError) as exc:
        raise ErrorGastosTurso(f"{campo} debe ser un número válido.") from exc
    if num != num or num in (float("inf"), float("-inf")):
        raise ErrorGastosTurso(f"{campo} debe ser un número finito.")
    return _normalizar_monto_cierre(num)


def _parse_monto_no_negativo(valor: Any, campo: str) -> Union[int, float]:
    num = _parse_monto_finito(valor, campo)
    if num < 0:
        raise ErrorGastosTurso(f"{campo} no puede ser negativo.")
    return num


def registrar_cierre_diario_turso(cierre: dict, cerrado_por: str = "sistema", conn=None) -> dict:
    """Registra o actualiza el cierre formal 100% Drugstore recalculando métricas del lado del servidor."""
    fecha_raw = str(cierre.get("fecha", "")).strip()
    if not fecha_raw:
        raise ErrorGastosTurso("La fecha del cierre es obligatoria.")
    fecha_iso = _normalizar_fecha_iso(fecha_raw)

    cambio_dejado_raw = cierre.get("cambio_dejado_cajon")
    cambio_dejado_cajon = (
        _parse_monto_no_negativo(cambio_dejado_raw, "cambio_dejado_cajon")
        if cambio_dejado_raw is not None
        else 0
    )

    pase_raw = cierre.get("pase_caja_general")
    if pase_raw is not None:
        pase_caja_general = _parse_monto_no_negativo(pase_raw, "pase_caja_general")
        efectivo_contado_cajon = _normalizar_monto_cierre(
            pase_caja_general + cambio_dejado_cajon
        )
    else:
        contado_raw = cierre.get("efectivo_contado_cajon")
        if contado_raw is None:
            contado_raw = cierre.get("efectivo_contado")
        if contado_raw is None:
            contado_raw = cierre.get("efectivo_real")
        if contado_raw is None:
            raise ErrorGastosTurso("efectivo_contado_cajon o pase_caja_general es obligatorio.")
        efectivo_contado_cajon = _parse_monto_no_negativo(contado_raw, "efectivo_contado_cajon")
        pase_caja_general = _normalizar_monto_cierre(
            efectivo_contado_cajon - cambio_dejado_cajon
        )

    responsable_raw = cierre.get("responsable")
    if responsable_raw is not None and str(responsable_raw).strip():
        actor_cierre = str(responsable_raw).strip()
    elif cerrado_por and cerrado_por != "sistema":
        actor_cierre = str(cerrado_por).strip()
    else:
        actor_cierre = str(cierre.get("cerrado_por") or "sistema").strip() or "sistema"

    observaciones = str(cierre.get("observaciones") or "").strip()

    with _conexion(conn) as conexion:
        try:
            conexion.execute("BEGIN IMMEDIATE")

            arqueo = calcular_arqueo_diario_turso(fecha_iso, conn=conexion)
            tiene_cierre_anterior = bool(arqueo["tiene_cierre_anterior"])

            if tiene_cierre_anterior:
                cambio_inicial = _normalizar_monto_cierre(arqueo["cambio_inicial"])
                caja_general_anterior = _normalizar_monto_cierre(arqueo["caja_general_anterior"])
                saldo_digital_anterior = _normalizar_monto_cierre(arqueo["saldo_digital_anterior"])
            else:
                ci_manual = cierre.get("cambio_inicial_manual")
                cg_manual = cierre.get("caja_general_anterior_manual")
                sd_manual = cierre.get("saldo_digital_anterior_manual")
                cambio_inicial = (
                    _parse_monto_no_negativo(ci_manual, "cambio_inicial_manual")
                    if ci_manual is not None
                    else _normalizar_monto_cierre(arqueo["cambio_inicial"])
                )
                caja_general_anterior = (
                    _parse_monto_no_negativo(cg_manual, "caja_general_anterior_manual")
                    if cg_manual is not None
                    else _normalizar_monto_cierre(arqueo["caja_general_anterior"])
                )
                saldo_digital_anterior = (
                    _parse_monto_finito(sd_manual, "saldo_digital_anterior_manual")
                    if sd_manual is not None
                    else _normalizar_monto_cierre(arqueo["saldo_digital_anterior"])
                )

            ventas_efvo = _normalizar_monto_cierre(arqueo["ventas_efectivo_drugstore"])
            ventas_transf = _normalizar_monto_cierre(arqueo["ventas_transferencia_drugstore"])
            gastos_cd = _normalizar_monto_cierre(arqueo["gastos_caja_diaria"])
            gastos_cg = _normalizar_monto_cierre(arqueo["gastos_caja_general"])
            gastos_tr = _normalizar_monto_cierre(arqueo["gastos_transferencia"])
            compras_ef = _normalizar_monto_cierre(arqueo["compras_efectivo"])
            compras_tr = _normalizar_monto_cierre(arqueo["compras_transferencia"])

            efectivo_esperado_cajon = _normalizar_monto_cierre(
                cambio_inicial + ventas_efvo - gastos_cd
            )
            # Retrocompatibilidad: si es una llamada legacy que pasó efectivo_esperado explícito sin v2 y no hay datos en tickets
            es_llamada_v2 = (
                cierre.get("pase_caja_general") is not None
                or cierre.get("efectivo_contado_cajon") is not None
                or cierre.get("cambio_dejado_cajon") is not None
                or cierre.get("caja_general_real") is not None
                or cierre.get("transferencias_reales") is not None
                or cierre.get("cambio_inicial_manual") is not None
                or cierre.get("caja_general_anterior_manual") is not None
                or cierre.get("saldo_digital_anterior_manual") is not None
            )
            if (
                not es_llamada_v2
                and cierre.get("efectivo_esperado") is not None
                and ventas_efvo == 0
                and gastos_cd == 0
                and cambio_inicial == 0
            ):
                efectivo_esperado_cajon = _normalizar_monto_cierre(cierre.get("efectivo_esperado"))

            diferencia_cajon = _normalizar_monto_cierre(
                efectivo_contado_cajon - efectivo_esperado_cajon
            )
            caja_general_esperada = _normalizar_monto_cierre(
                caja_general_anterior + pase_caja_general - compras_ef - gastos_cg
            )

            cg_real_raw = cierre.get("caja_general_real")
            caja_general_real = (
                _parse_monto_no_negativo(cg_real_raw, "caja_general_real")
                if cg_real_raw is not None
                else caja_general_esperada
            )
            diferencia_caja_general = _normalizar_monto_cierre(
                caja_general_real - caja_general_esperada
            )

            neto_digital_dia = _normalizar_monto_cierre(
                ventas_transf - compras_tr - gastos_tr
            )
            saldo_digital_esperado = _normalizar_monto_cierre(
                saldo_digital_anterior + neto_digital_dia
            )
            tr_real_raw = cierre.get("transferencias_reales")
            transferencias_reales = (
                _parse_monto_no_negativo(tr_real_raw, "transferencias_reales")
                if tr_real_raw is not None
                else max(0, saldo_digital_esperado)
            )
            diferencia_transferencias = _normalizar_monto_cierre(
                transferencias_reales - saldo_digital_esperado
            )

            gastos_efvo_total = _normalizar_monto_cierre(gastos_cd + gastos_cg)
            cols_cierres = _columnas_cierres_diarios(conexion)
            tiene_v2_cols = "es_cierre_v2" in cols_cierres

            existente = conexion.execute(
                "SELECT id FROM cierres_diarios WHERE fecha = ?",
                (fecha_iso,),
            ).fetchone()

            if existente:
                cierre_id = int(existente[0])
                if tiene_v2_cols:
                    conexion.execute(
                        """
                        UPDATE cierres_diarios
                        SET efectivo_esperado = ?, efectivo_contado = ?, diferencia = ?,
                            total_ventas_efvo = ?, total_ventas_transf = ?,
                            total_servicios_efvo = 0, total_servicios_transf = 0,
                            total_gastos_efvo = ?, total_gastos_transf = ?,
                            total_banco = ?, observaciones = ?, cerrado_por = ?,
                            actualizado_en_utc = datetime('now'),
                            cambio_inicial = ?, ventas_efectivo_drugstore = ?,
                            ventas_transferencia_drugstore = ?, gastos_caja_diaria = ?,
                            gastos_caja_general = ?, gastos_transferencia = ?,
                            compras_efectivo = ?, compras_transferencia = ?,
                            efectivo_esperado_cajon = ?, efectivo_contado_cajon = ?,
                            diferencia_cajon = ?, cambio_dejado_cajon = ?,
                            pase_caja_general = ?, caja_general_anterior = ?,
                            caja_general_esperada = ?, caja_general_real = ?,
                            diferencia_caja_general = ?, transferencias_reales = ?,
                            diferencia_transferencias = ?, neto_digital_dia = ?,
                            es_cierre_v2 = 1
                        WHERE id = ?
                        """,
                        (
                            int(round(efectivo_esperado_cajon)),
                            int(round(efectivo_contado_cajon)),
                            int(round(diferencia_cajon)),
                            int(round(ventas_efvo)),
                            int(round(ventas_transf)),
                            int(round(gastos_efvo_total)),
                            int(round(gastos_tr)),
                            int(round(neto_digital_dia)),
                            observaciones,
                            actor_cierre,
                            float(cambio_inicial),
                            float(ventas_efvo),
                            float(ventas_transf),
                            float(gastos_cd),
                            float(gastos_cg),
                            float(gastos_tr),
                            float(compras_ef),
                            float(compras_tr),
                            float(efectivo_esperado_cajon),
                            float(efectivo_contado_cajon),
                            float(diferencia_cajon),
                            float(cambio_dejado_cajon),
                            float(pase_caja_general),
                            float(caja_general_anterior),
                            float(caja_general_esperada),
                            float(caja_general_real),
                            float(diferencia_caja_general),
                            float(transferencias_reales),
                            float(diferencia_transferencias),
                            float(neto_digital_dia),
                            cierre_id,
                        ),
                    )
                else:
                    conexion.execute(
                        """
                        UPDATE cierres_diarios
                        SET efectivo_esperado = ?, efectivo_contado = ?, diferencia = ?,
                            total_ventas_efvo = ?, total_ventas_transf = ?,
                            total_servicios_efvo = 0, total_servicios_transf = 0,
                            total_gastos_efvo = ?, total_gastos_transf = ?,
                            total_banco = ?, observaciones = ?, cerrado_por = ?,
                            actualizado_en_utc = datetime('now')
                        WHERE id = ?
                        """,
                        (
                            int(round(efectivo_esperado_cajon)),
                            int(round(efectivo_contado_cajon)),
                            int(round(diferencia_cajon)),
                            int(round(ventas_efvo)),
                            int(round(ventas_transf)),
                            int(round(gastos_efvo_total)),
                            int(round(gastos_tr)),
                            int(round(neto_digital_dia)),
                            observaciones,
                            actor_cierre,
                            cierre_id,
                        ),
                    )
            else:
                if tiene_v2_cols:
                    cursor = conexion.execute(
                        """
                        INSERT INTO cierres_diarios (
                            fecha, efectivo_esperado, efectivo_contado, diferencia,
                            total_ventas_efvo, total_ventas_transf,
                            total_servicios_efvo, total_servicios_transf,
                            total_gastos_efvo, total_gastos_transf,
                            total_banco, observaciones, cerrado_por, cerrado_en_utc,
                            cambio_inicial, ventas_efectivo_drugstore,
                            ventas_transferencia_drugstore, gastos_caja_diaria,
                            gastos_caja_general, gastos_transferencia,
                            compras_efectivo, compras_transferencia,
                            efectivo_esperado_cajon, efectivo_contado_cajon,
                            diferencia_cajon, cambio_dejado_cajon,
                            pase_caja_general, caja_general_anterior,
                            caja_general_esperada, caja_general_real,
                            diferencia_caja_general, transferencias_reales,
                            diferencia_transferencias, neto_digital_dia,
                            es_cierre_v2
                        )
                        VALUES (
                            ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, datetime('now'),
                            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
                        )
                        """,
                        (
                            fecha_iso,
                            int(round(efectivo_esperado_cajon)),
                            int(round(efectivo_contado_cajon)),
                            int(round(diferencia_cajon)),
                            int(round(ventas_efvo)),
                            int(round(ventas_transf)),
                            int(round(gastos_efvo_total)),
                            int(round(gastos_tr)),
                            int(round(neto_digital_dia)),
                            observaciones,
                            actor_cierre,
                            float(cambio_inicial),
                            float(ventas_efvo),
                            float(ventas_transf),
                            float(gastos_cd),
                            float(gastos_cg),
                            float(gastos_tr),
                            float(compras_ef),
                            float(compras_tr),
                            float(efectivo_esperado_cajon),
                            float(efectivo_contado_cajon),
                            float(diferencia_cajon),
                            float(cambio_dejado_cajon),
                            float(pase_caja_general),
                            float(caja_general_anterior),
                            float(caja_general_esperada),
                            float(caja_general_real),
                            float(diferencia_caja_general),
                            float(transferencias_reales),
                            float(diferencia_transferencias),
                            float(neto_digital_dia),
                        ),
                    )
                else:
                    cursor = conexion.execute(
                        """
                        INSERT INTO cierres_diarios (
                            fecha, efectivo_esperado, efectivo_contado, diferencia,
                            total_ventas_efvo, total_ventas_transf,
                            total_servicios_efvo, total_servicios_transf,
                            total_gastos_efvo, total_gastos_transf,
                            total_banco, observaciones, cerrado_por, cerrado_en_utc
                        )
                        VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, datetime('now'))
                        """,
                        (
                            fecha_iso,
                            int(round(efectivo_esperado_cajon)),
                            int(round(efectivo_contado_cajon)),
                            int(round(diferencia_cajon)),
                            int(round(ventas_efvo)),
                            int(round(ventas_transf)),
                            int(round(gastos_efvo_total)),
                            int(round(gastos_tr)),
                            int(round(neto_digital_dia)),
                            observaciones,
                            actor_cierre,
                        ),
                    )
                rowid = getattr(cursor, "lastrowid", None)
                if rowid is None:
                    rowid = conexion.execute("SELECT last_insert_rowid()").fetchone()[0]
                cierre_id = int(rowid)

            # Registro informativo de adicionales por turno (solo si existe la tabla de lab/etapa 3)
            try:
                has_adic_tbl = conexion.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='commercial_adicionales_arqueo_turno';"
                ).fetchone()
                if has_adic_tbl is not None:
                    try:
                        calc_row = conexion.execute(
                            """
                            SELECT COALESCE(SUM(monto_adicional), 0)
                            FROM cargas_servicios
                            WHERE anulado = 0 AND pago_efectivo > 0;
                            """
                        ).fetchone()
                        total_adic_calc_pesos = calc_row[0] if calc_row else 0
                    except Exception:
                        total_adic_calc_pesos = 0

                    declarado_pesos = cierre.get("adicionales_efectivo_declarado")
                    total_adic_decl_cents = to_amount_cents(declarado_pesos) if declarado_pesos is not None else None
                    total_adic_calc_cents = to_amount_cents(total_adic_calc_pesos)
                    dif_cents = (total_adic_decl_cents - total_adic_calc_cents) if total_adic_decl_cents is not None else None

                    registrar_arqueo_adicionales_turno_db(
                        conn=conexion,
                        cierre_turno_id=str(cierre_id),
                        fecha_operativa=fecha_iso,
                        turno=str(cierre.get("turno", "DIARIO")),
                        responsable_caja=actor_cierre,
                        total_adicionales_efectivo_calculado_cents=total_adic_calc_cents,
                        total_adicionales_efectivo_declarado_cents=total_adic_decl_cents,
                        diferencia_cents=dif_cents,
                        observaciones=cierre.get("observaciones_adicionales", "Arqueo informativo de adicionales registrado al cierre de turno"),
                    )
            except Exception:
                pass

            conexion.commit()
            return obtener_cierre_diario_turso(fecha_iso, conn=conexion)
        except Exception:
            conexion.rollback()
            raise


def obtener_cierre_diario_turso(fecha: str, conn=None) -> Optional[dict]:
    """Obtiene un cierre registrado por fecha (incluyendo columnas v2 si existen)."""
    fecha_iso = _normalizar_fecha_iso(fecha)
    with _conexion(conn) as conexion:
        cursor = conexion.execute(
            "SELECT * FROM cierres_diarios WHERE fecha = ? LIMIT 1",
            (fecha_iso,),
        )
        fila = cursor.fetchone()
        if not fila:
            return None
        col_names = [desc[0] for desc in cursor.description]
        row_dict = dict(zip(col_names, fila))
        return _mapear_fila_cierre(row_dict)


def listar_cierres_turso(conn=None, limit: int = 30, offset: int = 0) -> List[dict]:
    """Lista los cierres diarios registrados en orden fecha DESC, id DESC con paginación."""
    lim = max(1, min(int(limit or 30), 500))
    off = max(0, int(offset or 0))
    with _conexion(conn) as conexion:
        cursor = conexion.execute(
            """
            SELECT *
            FROM cierres_diarios
            ORDER BY fecha DESC, id DESC
            LIMIT ? OFFSET ?
            """,
            (lim, off),
        )
        filas = cursor.fetchall()
        if not filas:
            return []
        col_names = [desc[0] for desc in cursor.description]
        return [_mapear_fila_cierre(dict(zip(col_names, f))) for f in filas]
