"""Módulo de persistencia para Control de Stock Selectivo (opt-in, Migración 019).

Proporciona operaciones transaccionales y kardex auditable con paridad 100%
frente al Worker de Cloudflare:
- Opt-in por producto (controla_stock = 0 por defecto).
- Cero bloqueos de venta (stock_actual puede quedar en negativo).
- Redondeo uniforme: round3 para cantidades, round2 para importes.
- Timestamps UTC ISO-8601 con milisegundos + formateo en hora Jujuy (UTC-3).
"""

from datetime import datetime, timedelta, timezone
import math
from typing import Any, Dict, List, Optional, Tuple
from db.catalog import (
    ErrorAdminCatalogo,
    ProductoNoEncontrado,
    _obtener_conexion_turso,
)
from db.readiness import ErrorEsquemaNoPreparado

JUJUY_TZ = timezone(timedelta(hours=-3))

TIPOS_MOVIMIENTO_VALIDOS = {
    "stock_inicial",
    "venta",
    "anulacion_venta",
    "recepcion",
    "eliminacion_recepcion",
    "conteo_fisico",
    "ajuste_manual",
    "merma",
}


class ErrorStock(ErrorAdminCatalogo):
    """Error base del módulo de control de stock."""


class ErrorValidacionStock(ErrorStock):
    """Datos de entrada inválidos para una operación de stock."""


def round3(valor: Any) -> float:
    """Redondea cantidades de stock a 3 decimales evitando -0.0."""
    try:
        num = float(valor)
    except (TypeError, ValueError) as exc:
        raise ErrorValidacionStock(f"Valor numérico de stock inválido: {valor!r}") from exc
    if not math.isfinite(num):
        raise ErrorValidacionStock("El valor numérico de stock debe ser finito.")
    res = round(num, 3)
    return 0.0 if res == 0 else res


def round2(valor: Any) -> float:
    """Redondea montos monetarios a 2 decimales evitando -0.0."""
    try:
        num = float(valor or 0.0)
    except (TypeError, ValueError):
        num = 0.0
    if not math.isfinite(num):
        return 0.0
    res = round(num, 2)
    return 0.0 if res == 0 else res


def now_utc_iso() -> str:
    """Retorna timestamp UTC ISO-8601 con milisegundos (compatible con JS Date.toISOString())."""
    dt = datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def formatear_fecha_jujuy(utc_str: Optional[str]) -> str:
    """Convierte un timestamp UTC ISO/SQLite a hora local Jujuy (DD/MM/YYYY HH:MM:SS)."""
    if not utc_str:
        return ""
    s = str(utc_str).strip()
    if not s:
        return ""
    try:
        normalizado = s
        if normalizado.endswith("Z"):
            normalizado = normalizado[:-1] + "+00:00"
        elif " " in normalizado and "T" not in normalizado:
            normalizado = normalizado.replace(" ", "T", 1) + "+00:00"
        dt = datetime.fromisoformat(normalizado)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        dt_jujuy = dt.astimezone(JUJUY_TZ)
        return dt_jujuy.strftime("%d/%m/%Y %H:%M:%S")
    except Exception:
        return s


def tiene_esquema_stock(conn: Any) -> bool:
    """Inspecciona en solo lectura si las estructuras de la Migración 019 existen."""
    try:
        from db.commercial_outbox_emitter import _obtener_conexion_base
        base_conn = _obtener_conexion_base(conn)
        tbl = base_conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_movimientos';"
        ).fetchone()
        if not tbl:
            return False
        cols = {
            str(r[1]).lower()
            for r in base_conn.execute("PRAGMA table_info(productos);").fetchall()
        }
        return {
            "controla_stock",
            "stock_actual",
            "stock_minimo",
            "fecha_stock_actualizado",
        }.issubset(cols)
    except Exception:
        return False


def _verificar_esquema_stock(conn: Any) -> None:
    """Exige que la Migración 019 esté aplicada sin ejecutar DDL."""
    if not tiene_esquema_stock(conn):
        raise ErrorEsquemaNoPreparado(
            "El esquema de control de stock no está preparado. "
            "Se requiere aplicar la migración 019 antes de operar."
        )


def calcular_estado_stock(stock_actual: float, stock_minimo: float) -> str:
    """Clasifica el estado operativo de un producto controlado."""
    if stock_actual <= 0:
        return "sin_stock"
    if stock_minimo > 0 and stock_actual <= stock_minimo:
        return "bajo"
    return "ok"


def _mapear_item_stock(row: Any) -> Dict[str, Any]:
    """Mapea una fila SQL de productos al formato de respuesta de /api/stock."""
    p_id = int(row[0])
    nombre = str(row[1] or "").strip()
    categoria = str(row[2] or "Otro").strip()
    proveedor = str(row[3] or "General").strip()
    unidad = str(row[4] or "Unidad").strip()
    costo_vigente = round2(row[5])
    precio_venta = round2(row[6])
    controla_stock = 1 if int(row[7] or 0) == 1 else 0
    stock_actual = round3(row[8] if row[8] is not None else 0.0)
    stock_minimo = round3(row[9] if row[9] is not None else 0.0)
    fecha_raw = row[10]
    fecha_act = str(fecha_raw).strip() if fecha_raw is not None and str(fecha_raw).strip() else None

    estado = calcular_estado_stock(stock_actual, stock_minimo)
    valorizado = round2(max(stock_actual, 0.0) * costo_vigente)

    return {
        "id": p_id,
        "id_producto": p_id,
        "nombre": nombre,
        "categoria": categoria,
        "proveedor": proveedor,
        "unidad": unidad,
        "costo_vigente": costo_vigente,
        "precio_venta": precio_venta,
        "controla_stock": controla_stock,
        "stock_actual": stock_actual,
        "stock_minimo": stock_minimo,
        "fecha_stock_actualizado": fecha_act,
        "fecha_stock_actualizado_jujuy": formatear_fecha_jujuy(fecha_act) if fecha_act else None,
        "estado_stock": estado,
        "valorizado": valorizado,
    }


def _obtener_item_stock_row(conn: Any, producto_id: int) -> Optional[Tuple[Any, ...]]:
    return conn.execute(
        """
        SELECT
            id, nombre, categoria, proveedor, unidad, costo, precio_dia,
            COALESCE(controla_stock, 0),
            COALESCE(stock_actual, 0),
            COALESCE(stock_minimo, 0),
            fecha_stock_actualizado
        FROM productos
        WHERE id = ?;
        """,
        (int(producto_id),),
    ).fetchone()


def listar_stock_turso(
    conn: Optional[Any] = None,
    q: Optional[str] = None,
    categoria: Optional[str] = None,
    proveedor: Optional[str] = None,
    solo_alertas: bool = False,
) -> Dict[str, Any]:
    """Lista los productos con controla_stock = 1 junto a KPIs de resumen valorizado."""
    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_esquema_stock(conn)

        query = """
            SELECT
                id, nombre, categoria, proveedor, unidad, costo, precio_dia,
                COALESCE(controla_stock, 0),
                COALESCE(stock_actual, 0),
                COALESCE(stock_minimo, 0),
                fecha_stock_actualizado
            FROM productos
            WHERE activo = 1 AND COALESCE(controla_stock, 0) = 1
        """
        params: List[Any] = []

        if q and q.strip():
            query += " AND LOWER(nombre) LIKE ?"
            params.append(f"%{q.strip().lower()}%")
        if categoria and categoria.strip():
            query += " AND LOWER(categoria) = ?"
            params.append(categoria.strip().lower())
        if proveedor and proveedor.strip():
            query += " AND LOWER(proveedor) = ?"
            params.append(proveedor.strip().lower())

        query += " ORDER BY LOWER(nombre) ASC, id ASC;"

        rows = conn.execute(query, tuple(params)).fetchall()
        todos_items = [_mapear_item_stock(r) for r in rows]

        sin_stock_o_neg = sum(1 for it in todos_items if it["estado_stock"] == "sin_stock")
        bajo_minimo = sum(1 for it in todos_items if it["estado_stock"] == "bajo")
        ok_count = sum(1 for it in todos_items if it["estado_stock"] == "ok")
        valorizado_total = round2(sum(it["valorizado"] for it in todos_items))

        if solo_alertas:
            items_filtrados = [
                it for it in todos_items if it["estado_stock"] in ("sin_stock", "bajo")
            ]
        else:
            items_filtrados = todos_items

        return {
            "items": items_filtrados,
            "resumen": {
                "total_controlados": len(todos_items),
                "sin_stock_o_negativo": sin_stock_o_neg,
                "bajo_minimo": bajo_minimo,
                "ok": ok_count,
                "valorizado_total": valorizado_total,
            },
        }
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def configurar_stock_masivo_turso(
    items: List[Dict[str, Any]],
    actor: str = "sistema",
    conn: Optional[Any] = None,
) -> Dict[str, Any]:
    """Activa, configura stock inicial/mínimo o desactiva múltiples productos en un solo batch."""
    if not items or not isinstance(items, list):
        raise ErrorValidacionStock("Debe enviar al menos un producto para configurar.")

    normalizados: List[Dict[str, Any]] = []
    for idx, raw in enumerate(items, start=1):
        if not isinstance(raw, dict):
            raise ErrorValidacionStock(f"Elemento #{idx}: formato inválido.")
        pid_raw = raw.get("producto_id")
        try:
            pid = int(pid_raw)
        except (TypeError, ValueError) as exc:
            raise ErrorValidacionStock(f"Elemento #{idx}: producto_id inválido.") from exc
        if pid <= 0:
            raise ErrorValidacionStock(f"Elemento #{idx}: producto_id debe ser positivo.")

        raw_ctrl = raw.get("controla_stock")
        if isinstance(raw_ctrl, bool):
            ctrl = 1 if raw_ctrl else 0
        elif raw_ctrl in (0, 1, "0", "1"):
            ctrl = 1 if int(raw_ctrl) == 1 else 0
        else:
            raise ErrorValidacionStock(f"Elemento #{idx}: controla_stock debe ser 0/1 o booleano.")

        stock_ini = raw.get("stock_inicial")
        stock_ini_val: Optional[float] = None
        if stock_ini is not None and not (isinstance(stock_ini, str) and not stock_ini.strip()):
            stock_ini_val = round3(stock_ini)

        stock_min = raw.get("stock_minimo")
        stock_min_val: Optional[float] = None
        if stock_min is not None and not (isinstance(stock_min, str) and not stock_min.strip()):
            stock_min_val = round3(stock_min)
            if stock_min_val < 0:
                raise ErrorValidacionStock(
                    f"Elemento #{idx}: stock_minimo no puede ser negativo."
                )

        normalizados.append({
            "producto_id": pid,
            "controla_stock": ctrl,
            "stock_inicial": stock_ini_val,
            "stock_minimo": stock_min_val,
        })

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_esquema_stock(conn)

        pids = sorted({it["producto_id"] for it in normalizados})
        placeholders = ", ".join("?" for _ in pids)
        rows = conn.execute(
            f"""
            SELECT id, COALESCE(controla_stock, 0), COALESCE(stock_actual, 0),
                   COALESCE(stock_minimo, 0), fecha_stock_actualizado
            FROM productos
            WHERE id IN ({placeholders});
            """,
            tuple(pids),
        ).fetchall()
        estado_por_id: Dict[int, Dict[str, Any]] = {
            int(r[0]): {
                "controla_stock": int(r[1] or 0),
                "stock_actual": round3(r[2] if r[2] is not None else 0.0),
                "stock_minimo": round3(r[3] if r[3] is not None else 0.0),
                "fecha_stock_actualizado": r[4],
            }
            for r in rows
        }

        faltantes = [pid for pid in pids if pid not in estado_por_id]
        if faltantes:
            raise ProductoNoEncontrado(
                f"No se encontraron los productos con ID: {', '.join(str(x) for x in faltantes)}."
            )

        now_iso = now_utc_iso()
        movimientos_creados = 0
        actualizados_ids: List[int] = []

        for item in normalizados:
            pid = item["producto_id"]
            st = estado_por_id[pid]
            ctrl = item["controla_stock"]

            if ctrl == 1:
                nuevo_min = (
                    item["stock_minimo"]
                    if item["stock_minimo"] is not None
                    else st["stock_minimo"]
                )
                stock_ant = st["stock_actual"]
                if item["stock_inicial"] is not None:
                    nuevo_stock = item["stock_inicial"]
                    conn.execute(
                        """
                        UPDATE productos
                        SET controla_stock = 1,
                            stock_actual = ?,
                            stock_minimo = ?,
                            fecha_stock_actualizado = ?
                        WHERE id = ?;
                        """,
                        (nuevo_stock, nuevo_min, now_iso, pid),
                    )
                    if abs(nuevo_stock - stock_ant) > 1e-9:
                        delta = round3(nuevo_stock - stock_ant)
                        conn.execute(
                            """
                            INSERT INTO stock_movimientos (
                                producto_id, fecha_hora_utc, tipo, cantidad_delta,
                                stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                                motivo, usuario
                            )
                            VALUES (?, ?, 'stock_inicial', ?, ?, ?, 'manual', NULL, ?, ?);
                            """,
                            (
                                pid,
                                now_iso,
                                delta,
                                stock_ant,
                                nuevo_stock,
                                "Stock inicial",
                                actor or "sistema",
                            ),
                        )
                        movimientos_creados += 1
                    st["stock_actual"] = nuevo_stock
                    st["fecha_stock_actualizado"] = now_iso
                else:
                    fecha_final = st["fecha_stock_actualizado"] or now_iso
                    conn.execute(
                        """
                        UPDATE productos
                        SET controla_stock = 1,
                            stock_minimo = ?,
                            fecha_stock_actualizado = ?
                        WHERE id = ?;
                        """,
                        (nuevo_min, fecha_final, pid),
                    )
                    st["fecha_stock_actualizado"] = fecha_final
                st["controla_stock"] = 1
                st["stock_minimo"] = nuevo_min
            else:
                # Desactivar control sin borrar stock_movimientos históricos
                conn.execute(
                    "UPDATE productos SET controla_stock = 0 WHERE id = ?;",
                    (pid,),
                )
                st["controla_stock"] = 0

            if pid not in actualizados_ids:
                actualizados_ids.append(pid)

        try:
            conn.commit()
        except Exception:
            pass

        res_items: List[Dict[str, Any]] = []
        for pid in actualizados_ids:
            row = _obtener_item_stock_row(conn, pid)
            if row:
                res_items.append(_mapear_item_stock(row))

        return {
            "actualizados": len(actualizados_ids),
            "movimientos_creados": movimientos_creados,
            "items": res_items,
            "mensaje": f"Configuración de stock actualizada para {len(actualizados_ids)} producto(s).",
        }
    except (ErrorValidacionStock, ProductoNoEncontrado, ErrorEsquemaNoPreparado):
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
        raise ErrorStock(f"Error al configurar stock masivo: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def actualizar_stock_minimo_turso(
    producto_id: int,
    stock_minimo: float,
    actor: str = "sistema",
    conn: Optional[Any] = None,
) -> Dict[str, Any]:
    """Actualiza el umbral de stock mínimo (>= 0) de un producto."""
    val_min = round3(stock_minimo)
    if val_min < 0:
        raise ErrorValidacionStock("El stock mínimo no puede ser negativo.")

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_esquema_stock(conn)
        row = _obtener_item_stock_row(conn, producto_id)
        if not row:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {producto_id}.")

        conn.execute(
            "UPDATE productos SET stock_minimo = ? WHERE id = ?;",
            (val_min, int(producto_id)),
        )
        try:
            conn.commit()
        except Exception:
            pass

        row_post = _obtener_item_stock_row(conn, producto_id)
        return _mapear_item_stock(row_post)
    except (ErrorValidacionStock, ProductoNoEncontrado, ErrorEsquemaNoPreparado):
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
        raise ErrorStock(f"Error al actualizar stock mínimo: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def registrar_conteo_fisico_turso(
    producto_id: int,
    stock_fisico: float,
    motivo: Optional[str] = None,
    actor: str = "sistema",
    conn: Optional[Any] = None,
) -> Dict[str, Any]:
    """Registra un conteo físico estableciendo stock_actual y dejando registro en kardex."""
    nuevo_stock = round3(stock_fisico)
    motivo_final = (str(motivo).strip() if motivo is not None else "") or "Conteo físico"

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_esquema_stock(conn)
        row = _obtener_item_stock_row(conn, producto_id)
        if not row:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {producto_id}.")
        if int(row[7] or 0) != 1:
            raise ErrorValidacionStock(
                "El producto no tiene el control de stock activado."
            )

        stock_anterior = round3(row[8] if row[8] is not None else 0.0)
        delta = round3(nuevo_stock - stock_anterior)
        now_iso = now_utc_iso()

        conn.execute(
            """
            UPDATE productos
            SET stock_actual = ?, fecha_stock_actualizado = ?
            WHERE id = ?;
            """,
            (nuevo_stock, now_iso, int(producto_id)),
        )
        cur_mov = conn.execute(
            """
            INSERT INTO stock_movimientos (
                producto_id, fecha_hora_utc, tipo, cantidad_delta,
                stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                motivo, usuario
            )
            VALUES (?, ?, 'conteo_fisico', ?, ?, ?, 'manual', NULL, ?, ?);
            """,
            (
                int(producto_id),
                now_iso,
                delta,
                stock_anterior,
                nuevo_stock,
                motivo_final,
                actor or "sistema",
            ),
        )
        mov_id = int(cur_mov.lastrowid or 0)

        try:
            conn.commit()
        except Exception:
            pass

        row_post = _obtener_item_stock_row(conn, producto_id)
        item_out = _mapear_item_stock(row_post)
        return {
            "item": item_out,
            "movimiento": {
                "id": mov_id,
                "producto_id": int(producto_id),
                "fecha_hora_utc": now_iso,
                "fecha_hora_jujuy": formatear_fecha_jujuy(now_iso),
                "tipo": "conteo_fisico",
                "cantidad_delta": delta,
                "stock_anterior": stock_anterior,
                "stock_nuevo": nuevo_stock,
                "referencia_tipo": "manual",
                "referencia_id": None,
                "motivo": motivo_final,
                "usuario": actor or "sistema",
            },
            "mensaje": f"Conteo físico registrado para '{item_out['nombre']}'.",
        }
    except (ErrorValidacionStock, ProductoNoEncontrado, ErrorEsquemaNoPreparado):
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
        raise ErrorStock(f"Error al registrar conteo físico: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def registrar_ajuste_stock_turso(
    producto_id: int,
    cantidad_delta: float,
    tipo: str,
    motivo: str,
    actor: str = "sistema",
    conn: Optional[Any] = None,
) -> Dict[str, Any]:
    """Registra un ajuste manual (+/-) o merma (siempre negativa) en el stock controlado."""
    tipo_norm = str(tipo or "").strip().lower()
    if tipo_norm not in ("ajuste_manual", "merma"):
        raise ErrorValidacionStock("El tipo de ajuste debe ser 'ajuste_manual' o 'merma'.")

    raw_delta = round3(cantidad_delta)
    if abs(raw_delta) <= 1e-9:
        raise ErrorValidacionStock("La cantidad de ajuste no puede ser cero.")

    motivo_clean = str(motivo or "").strip()
    if not motivo_clean:
        raise ErrorValidacionStock("El motivo del ajuste es obligatorio.")

    delta = round3(-abs(raw_delta)) if tipo_norm == "merma" else raw_delta

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_esquema_stock(conn)
        row = _obtener_item_stock_row(conn, producto_id)
        if not row:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {producto_id}.")
        if int(row[7] or 0) != 1:
            raise ErrorValidacionStock(
                "El producto no tiene el control de stock activado."
            )

        stock_anterior = round3(row[8] if row[8] is not None else 0.0)
        stock_nuevo = round3(stock_anterior + delta)
        now_iso = now_utc_iso()

        conn.execute(
            """
            UPDATE productos
            SET stock_actual = ?, fecha_stock_actualizado = ?
            WHERE id = ?;
            """,
            (stock_nuevo, now_iso, int(producto_id)),
        )
        cur_mov = conn.execute(
            """
            INSERT INTO stock_movimientos (
                producto_id, fecha_hora_utc, tipo, cantidad_delta,
                stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                motivo, usuario
            )
            VALUES (?, ?, ?, ?, ?, ?, 'manual', NULL, ?, ?);
            """,
            (
                int(producto_id),
                now_iso,
                tipo_norm,
                delta,
                stock_anterior,
                stock_nuevo,
                motivo_clean,
                actor or "sistema",
            ),
        )
        mov_id = int(cur_mov.lastrowid or 0)

        try:
            conn.commit()
        except Exception:
            pass

        row_post = _obtener_item_stock_row(conn, producto_id)
        item_out = _mapear_item_stock(row_post)
        return {
            "item": item_out,
            "movimiento": {
                "id": mov_id,
                "producto_id": int(producto_id),
                "fecha_hora_utc": now_iso,
                "fecha_hora_jujuy": formatear_fecha_jujuy(now_iso),
                "tipo": tipo_norm,
                "cantidad_delta": delta,
                "stock_anterior": stock_anterior,
                "stock_nuevo": stock_nuevo,
                "referencia_tipo": "manual",
                "referencia_id": None,
                "motivo": motivo_clean,
                "usuario": actor or "sistema",
            },
            "mensaje": f"Ajuste de stock registrado para '{item_out['nombre']}'.",
        }
    except (ErrorValidacionStock, ProductoNoEncontrado, ErrorEsquemaNoPreparado):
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
        raise ErrorStock(f"Error al registrar ajuste de stock: {exc}") from exc
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass


def listar_movimientos_stock_turso(
    producto_id: int,
    limit: int = 50,
    offset: int = 0,
    conn: Optional[Any] = None,
) -> Dict[str, Any]:
    """Consulta el kardex paginado de movimientos de un producto en hora Jujuy."""
    lim = max(1, min(int(limit or 50), 200))
    off = max(0, int(offset or 0))

    cerrar = False
    if conn is None:
        conn = _obtener_conexion_turso()
        cerrar = True

    try:
        _verificar_esquema_stock(conn)
        row_prod = _obtener_item_stock_row(conn, producto_id)
        if not row_prod:
            raise ProductoNoEncontrado(f"No existe ningún producto con ID {producto_id}.")

        total = int(
            conn.execute(
                "SELECT COUNT(*) FROM stock_movimientos WHERE producto_id = ?;",
                (int(producto_id),),
            ).fetchone()[0]
            or 0
        )

        rows = conn.execute(
            """
            SELECT
                id, producto_id, fecha_hora_utc, tipo, cantidad_delta,
                stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                motivo, usuario
            FROM stock_movimientos
            WHERE producto_id = ?
            ORDER BY fecha_hora_utc DESC, id DESC
            LIMIT ? OFFSET ?;
            """,
            (int(producto_id), lim, off),
        ).fetchall()

        movimientos = []
        for r in rows:
            ts_utc = str(r[2] or "")
            movimientos.append({
                "id": int(r[0]),
                "producto_id": int(r[1]),
                "fecha_hora_utc": ts_utc,
                "fecha_hora_jujuy": formatear_fecha_jujuy(ts_utc),
                "tipo": str(r[3] or ""),
                "cantidad_delta": round3(r[4] or 0.0),
                "stock_anterior": round3(r[5] or 0.0),
                "stock_nuevo": round3(r[6] or 0.0),
                "referencia_tipo": str(r[7]) if r[7] is not None else None,
                "referencia_id": str(r[8]) if r[8] is not None else None,
                "motivo": str(r[9]) if r[9] is not None else None,
                "usuario": str(r[10]) if r[10] is not None else None,
            })

        return {
            "producto_id": int(producto_id),
            "producto_nombre": str(row_prod[1] or "").strip(),
            "controla_stock": 1 if int(row_prod[7] or 0) == 1 else 0,
            "stock_actual": round3(row_prod[8] if row_prod[8] is not None else 0.0),
            "stock_minimo": round3(row_prod[9] if row_prod[9] is not None else 0.0),
            "total": total,
            "limit": lim,
            "offset": off,
            "movimientos": movimientos,
        }
    finally:
        if cerrar:
            try:
                conn.close()
            except Exception:
                pass
