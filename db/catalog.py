"""Adaptador de persistencia para el catálogo de productos (Fase 14.2-A).

Proporciona una interfaz acotada y segura para la lectura del catálogo de productos
desde Turso / SQLite, compatible con las columnas, tipos e índices que requiere Genaro POS.
"""

from datetime import datetime, timezone
import os
from typing import Any, Dict, Iterator, List, Optional, Tuple

try:
  import pandas as pd
except ImportError:
  pd = None

# Columnas estándar del catálogo de productos esperadas por los consumidores de Genaro POS
COLUMNAS_CATALOGO_POS = [
    "ID_PRODUCTO",
    "NOMBRE",
    "CATEGORIA",
    "PROVEEDOR",
    "UNIDAD",
    "COSTO",
    "MARGEN_%",
    "PRECIO_DIA",
    "PRECIO_NOCHE",
    "FECHA_ACT",
]

# Variable de configuración que gobierna la fuente de datos del catálogo
ENV_CATALOGO_BACKEND = "CATALOGO_BACKEND"
BACKEND_SHEETS = "SHEETS"
BACKEND_TURSO = "TURSO"


class ErrorCatalogo(Exception):
  """Excepción base para operaciones sobre el catálogo de productos."""

  pass


class ErrorAccesoCatalogoTurso(ErrorCatalogo):
  """Error al conectar o consultar el catálogo de productos en Turso."""

  pass


class ErrorAdminCatalogo(ErrorCatalogo):
  """Excepción base para errores de administración del catálogo."""

  pass


class ProductoNoEncontrado(ErrorAdminCatalogo):
  """El producto solicitado no existe en la base de datos."""

  pass


class CatalogoFrameLiviano:
  """Representación tabular liviana compatible con columnas e iterrows para entornos sin pandas."""

  def __init__(
      self, filas: List[Dict[str, Any]], columnas: Optional[List[str]] = None
  ):
    self.columns = list(columnas or COLUMNAS_CATALOGO_POS)
    self._filas = list(filas)
    self.empty = len(self._filas) == 0

  def __len__(self) -> int:
    return len(self._filas)

  def __getitem__(self, col: str) -> List[Any]:
    return [f.get(col) for f in self._filas]

  def iterrows(self) -> Iterator[Tuple[int, Dict[str, Any]]]:
    for idx, fila in enumerate(self._filas):
      yield idx, fila

  def to_dict(self) -> List[Dict[str, Any]]:
    return [dict(f) for f in self._filas]


def obtener_backend_catalogo() -> str:
  """Retorna el backend configurado para el catálogo.

  Valor predeterminado seguro: 'SHEETS'.
  Para activar Turso en desarrollo: export CATALOGO_BACKEND=TURSO
  """
  backend = os.environ.get(ENV_CATALOGO_BACKEND, BACKEND_SHEETS).strip().upper()
  if backend in (BACKEND_SHEETS, BACKEND_TURSO):
    return backend
  return BACKEND_SHEETS


def _obtener_conexion_turso() -> Any:
  """Crea una conexión con Turso DEV validando la presencia de credenciales."""
  url = os.environ.get("TURSO_DEV_DATABASE_URL")
  token = os.environ.get("TURSO_DEV_AUTH_TOKEN")

  if not url:
    raise ErrorAccesoCatalogoTurso(
        "Variable de entorno 'TURSO_DEV_DATABASE_URL' no configurada."
    )
  if not token:
    raise ErrorAccesoCatalogoTurso(
        "Variable de entorno 'TURSO_DEV_AUTH_TOKEN' no configurada."
    )

  try:
    import turso_serverless

    conn = turso_serverless.connect(url, auth_token=token)
    try:
      conn.execute("PRAGMA foreign_keys = ON")
    except Exception:
      pass
    return conn
  except Exception as e:
    raise ErrorAccesoCatalogoTurso(
        f"Fallo al conectar con el servidor Turso: {e}"
    ) from e


def cargar_catalogo_turso_filas(
    conn: Optional[Any] = None,
) -> List[Dict[str, Any]]:
  """Consulta la tabla 'productos' en Turso y retorna las filas normalizadas como diccionarios.

  Reglas de negocio:
  - Solo incluye productos con activo == 1.
  - Orden ascendente por id.
  - No deduplica por nombre: cada producto conserva su id numérico único.
  """
  cerrar_al_terminar = False
  if conn is None:
    conn = _obtener_conexion_turso()
    cerrar_al_terminar = True

  try:
    cols_prod = set()
    try:
      cols_prod = {
          str(r[1]).lower()
          for r in conn.execute("PRAGMA table_info(productos);").fetchall()
      }
    except Exception:
      cols_prod = set()

    has_fecha_costo = "fecha_costo_actualizado" in cols_prod
    has_fecha_precio = "fecha_precio_actualizado" in cols_prod
    has_costo_normal = "costo_normal" in cols_prod
    has_costo_promo = "costo_promo" in cols_prod
    has_controla_stock = "controla_stock" in cols_prod
    has_stock_actual = "stock_actual" in cols_prod
    has_stock_minimo = "stock_minimo" in cols_prod
    has_fecha_stock = "fecha_stock_actualizado" in cols_prod

    col_fecha_costo = (
        "fecha_costo_actualizado" if has_fecha_costo else "NULL AS fecha_costo_actualizado"
    )
    col_fecha_precio = (
        "fecha_precio_actualizado" if has_fecha_precio else "NULL AS fecha_precio_actualizado"
    )
    col_costo_normal = (
        "COALESCE(costo_normal, costo) AS costo_normal" if has_costo_normal else "costo AS costo_normal"
    )
    col_costo_promo = (
        "costo_promo" if has_costo_promo else "NULL AS costo_promo"
    )
    col_controla_stock = (
        "COALESCE(controla_stock, 0) AS controla_stock" if has_controla_stock else "0 AS controla_stock"
    )
    col_stock_actual = (
        "COALESCE(stock_actual, 0) AS stock_actual" if has_stock_actual else "0 AS stock_actual"
    )
    col_stock_minimo = (
        "COALESCE(stock_minimo, 0) AS stock_minimo" if has_stock_minimo else "0 AS stock_minimo"
    )
    col_fecha_stock = (
        "fecha_stock_actualizado" if has_fecha_stock else "NULL AS fecha_stock_actualizado"
    )

    cursor = conn.execute(
        f"""
        SELECT 
            id,
            nombre,
            categoria,
            proveedor,
            unidad,
            costo,
            precio_dia,
            precio_noche,
            (CASE WHEN costo > 0 THEN ROUND((CAST(precio_dia AS REAL) - costo) / costo, 4) ELSE 0.0 END) AS margen_ratio,
            fecha_actualizacion,
            {col_fecha_costo},
            {col_fecha_precio},
            {col_costo_normal},
            {col_costo_promo},
            {col_controla_stock},
            {col_stock_actual},
            {col_stock_minimo},
            {col_fecha_stock}
        FROM productos
        WHERE activo = 1
        ORDER BY id ASC;
        """
    )
    filas = cursor.fetchall()

    proveedores_por_producto: Dict[int, List[Dict[str, Any]]] = {}
    try:
      tiene_pp = bool(
          conn.execute(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='producto_proveedores';"
          ).fetchone()
      )
      if tiene_pp:
        cols_pp = {
            str(r[1]).lower()
            for r in conn.execute("PRAGMA table_info(producto_proveedores);").fetchall()
        }
        col_ep = "es_principal" if "es_principal" in cols_pp else "0 AS es_principal"
        col_pp_cn = (
            "COALESCE(costo_normal, costo) AS costo_normal"
            if "costo_normal" in cols_pp
            else "costo AS costo_normal"
        )
        col_pp_cp = "costo_promo" if "costo_promo" in cols_pp else "NULL AS costo_promo"
        cur_pp = conn.execute(
            f"""
            SELECT id, producto_id, proveedor, costo, nota, fecha_actualizacion_costo, {col_ep}, {col_pp_cn}, {col_pp_cp}
            FROM producto_proveedores
            ORDER BY costo ASC,
                     CASE WHEN fecha_actualizacion_costo IS NOT NULL AND TRIM(fecha_actualizacion_costo) != '' THEN 0 ELSE 1 END ASC,
                     fecha_actualizacion_costo DESC,
                     id ASC;
            """
        )
        for row_pp in cur_pp.fetchall():
          pp_pid = int(row_pp[1])
          raw_c = float(row_pp[3]) if row_pp[3] is not None else 0.0
          costo_ef = int(raw_c) if raw_c.is_integer() else round(raw_c, 2)
          raw_cn = float(row_pp[7]) if len(row_pp) > 7 and row_pp[7] is not None else raw_c
          costo_cn = int(raw_cn) if raw_cn.is_integer() else round(raw_cn, 2)
          raw_cp = row_pp[8] if len(row_pp) > 8 else None
          if raw_cp is not None:
            cp_f = float(raw_cp)
            costo_cp = int(cp_f) if cp_f.is_integer() else round(cp_f, 2)
          else:
            costo_cp = None
          proveedores_por_producto.setdefault(pp_pid, []).append({
              "id": int(row_pp[0]),
              "proveedor": str(row_pp[2]).strip(),
              "costo": costo_ef,
              "costo_normal": costo_cn,
              "costo_promo": costo_cp,
              "nota": str(row_pp[4]) if row_pp[4] is not None else None,
              "fecha_actualizacion_costo": (
                  str(row_pp[5]) if row_pp[5] is not None and str(row_pp[5]).strip() else None
              ),
              "es_principal": bool(int(row_pp[6] or 0) == 1) if len(row_pp) > 6 else False,
          })
    except Exception:
      proveedores_por_producto = {}
  except Exception as e:
    raise ErrorAccesoCatalogoTurso(
        f"Error al consultar la tabla 'productos' en Turso: {e}"
    ) from e
  finally:
    if cerrar_al_terminar:
      try:
        conn.close()
      except Exception:
        pass

  datos: List[Dict[str, Any]] = []
  for fila in filas:
    p_id = int(fila[0])
    p_nom = str(fila[1]).strip()
    p_cat = str(fila[2]).strip() if fila[2] is not None else "Otro"
    p_prov = str(fila[3]).strip() if fila[3] is not None else "General"
    p_uni = str(fila[4]).strip() if fila[4] is not None else "Unidad"
    raw_costo = float(fila[5]) if fila[5] is not None else 0.0
    p_costo = int(raw_costo) if raw_costo.is_integer() else round(raw_costo, 2)
    raw_pd = round(float(fila[6]), 2) if fila[6] is not None else 0.0
    p_dia: Any = int(raw_pd) if raw_pd.is_integer() else raw_pd
    raw_pn = round(float(fila[7]), 2) if fila[7] is not None else 0.0
    p_noche: Any = int(raw_pn) if raw_pn.is_integer() else raw_pn

    if fila[8] is not None:
      p_margen = float(fila[8])
    else:
      p_margen = (
          round((p_dia - p_costo) / p_costo, 4) if p_costo > 0 else 0.0
      )

    p_fecha = str(fila[9]) if fila[9] is not None else ""
    p_fecha_costo = (
        str(fila[10]).strip()
        if len(fila) > 10 and fila[10] is not None and str(fila[10]).strip()
        else None
    )
    p_fecha_precio = (
        str(fila[11]).strip()
        if len(fila) > 11 and fila[11] is not None and str(fila[11]).strip()
        else None
    )
    raw_cn = float(fila[12]) if len(fila) > 12 and fila[12] is not None else raw_costo
    p_costo_normal = int(raw_cn) if raw_cn.is_integer() else round(raw_cn, 2)
    raw_cp = fila[13] if len(fila) > 13 else None
    if raw_cp is not None:
      cp_f = float(raw_cp)
      p_costo_promo = int(cp_f) if cp_f.is_integer() else round(cp_f, 2)
    else:
      p_costo_promo = None

    p_controla_stock = 1 if (len(fila) > 14 and int(fila[14] or 0) == 1) else 0
    p_stock_actual = round(float(fila[15] or 0.0), 3) if len(fila) > 15 and fila[15] is not None else 0.0
    p_stock_minimo = round(float(fila[16] or 0.0), 3) if len(fila) > 16 and fila[16] is not None else 0.0
    p_fecha_stock = (
        str(fila[17]).strip()
        if len(fila) > 17 and fila[17] is not None and str(fila[17]).strip()
        else None
    )

    datos.append({
        "ID_PRODUCTO": p_id,
        "NOMBRE": p_nom,
        "CATEGORIA": p_cat,
        "PROVEEDOR": p_prov,
        "UNIDAD": p_uni,
        "COSTO": p_costo,
        "costo_normal": p_costo_normal,
        "costo_promo": p_costo_promo,
        "MARGEN_%": p_margen,
        "PRECIO_DIA": p_dia,
        "PRECIO_NOCHE": p_noche,
        "FECHA_ACT": p_fecha,
        "fecha_costo_actualizado": p_fecha_costo,
        "fecha_precio_actualizado": p_fecha_precio,
        "controla_stock": p_controla_stock,
        "stock_actual": p_stock_actual,
        "stock_minimo": p_stock_minimo,
        "fecha_stock_actualizado": p_fecha_stock,
        "proveedores": proveedores_por_producto.get(p_id, []),
    })

  return datos


def cargar_catalogo_turso(conn: Optional[Any] = None) -> Any:
  """Obtiene el catálogo de productos activos desde Turso o conexión SQLite compatible.

  Args:
      conn: Conexión opcional. Si se omite, se conecta mediante credenciales
        TURSO_DEV_*.

  Returns:
      pandas.DataFrame (si pandas está disponible) o CatalogoFrameLiviano
      con las columnas estándar de Genaro POS.

  Raises:
      ErrorAccesoCatalogoTurso: Si ocurre un error de conexión, autenticación o
      SQL.
  """
  datos = cargar_catalogo_turso_filas(conn=conn)

  if pd is not None:
    if not datos:
      return pd.DataFrame(columns=COLUMNAS_CATALOGO_POS)
    df = pd.DataFrame(datos)[COLUMNAS_CATALOGO_POS].copy()
    df["ID_PRODUCTO"] = df["ID_PRODUCTO"].astype(int)
    df["COSTO"] = pd.to_numeric(df["COSTO"], errors="coerce").fillna(0)
    df["PRECIO_DIA"] = pd.to_numeric(
        df["PRECIO_DIA"], errors="coerce"
    ).fillna(0)
    df["PRECIO_NOCHE"] = pd.to_numeric(
        df["PRECIO_NOCHE"], errors="coerce"
    ).fillna(0)
    df["MARGEN_%"] = pd.to_numeric(
        df["MARGEN_%"], errors="coerce"
    ).fillna(0.0)
    return df

  return CatalogoFrameLiviano(datos, columnas=COLUMNAS_CATALOGO_POS)


def eliminar_producto_inteligente_turso(
    id_producto: int,
    conn: Optional[Any] = None,
    actor: str = "sistema",
) -> Dict[str, Any]:
  """Elimina un producto aplicando la lógica de Smart Delete.

  - Consulta si `id_producto` posee ventas registradas en `ticket_items`.
  - Si NO tiene ventas: ejecuta `DELETE FROM productos WHERE id = ?` (borrado físico limpio).
  - Si SÍ tiene ventas: ejecuta `UPDATE productos SET activo = 0 WHERE id = ?` (baja lógica).
  """
  cerrar_al_terminar = False
  if conn is None:
    conn = _obtener_conexion_turso()
    cerrar_al_terminar = True

  try:
    cur_prod = conn.execute(
        """
        SELECT id, nombre, categoria, proveedor, unidad, costo, precio_dia, activo, fecha_actualizacion
        FROM productos
        WHERE id = ?;
        """,
        (id_producto,),
    )
    fila = cur_prod.fetchone()
    if not fila:
      raise ProductoNoEncontrado(
          f"No existe ningún producto con ID {id_producto}."
      )

    nombre_prod = str(fila[1]).strip()
    fecha_act = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")

    # Consultar si existen ventas asociadas en ticket_items
    tiene_ventas = False
    cur_table = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ticket_items';"
    )
    if cur_table.fetchone():
      cols = {
          str(r[1]).lower()
          for r in conn.execute("PRAGMA table_info(ticket_items);").fetchall()
      }
      condiciones: List[str] = []
      params_ventas: List[Any] = []
      if "producto_id" in cols:
        condiciones.append("producto_id = ?")
        params_ventas.append(id_producto)
      if "id_producto" in cols:
        condiciones.append("id_producto = ?")
        params_ventas.append(id_producto)
      if "producto_nombre" in cols:
        if "producto_id" in cols:
          condiciones.append(
              "(producto_id IS NULL AND producto_nombre = ? COLLATE NOCASE)"
          )
          params_ventas.append(nombre_prod)
        elif not condiciones:
          condiciones.append("producto_nombre = ? COLLATE NOCASE")
          params_ventas.append(nombre_prod)

      if condiciones:
        sql_ventas = (
            f"SELECT 1 FROM ticket_items WHERE {' OR '.join(condiciones)} LIMIT 1;"
        )
        if conn.execute(sql_ventas, tuple(params_ventas)).fetchone():
          tiene_ventas = True

    tiene_auditoria = bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='productos_auditoria';"
        ).fetchone()
    )

    if tiene_ventas:
      conn.execute(
          """
          UPDATE productos
          SET activo = 0, fecha_actualizacion = ?
          WHERE id = ?;
          """,
          (fecha_act, id_producto),
      )
      if tiene_auditoria:
        import json

        snapshot_ant = {
            "id_producto": int(fila[0]),
            "nombre": nombre_prod,
            "categoria": str(fila[2] or "Otro"),
            "proveedor": str(fila[3] or "General"),
            "unidad": str(fila[4] or "Unidad"),
            "costo": int(fila[5] or 0),
            "precio_venta": int(fila[6] or 0),
            "activo": bool(fila[7]),
            "fecha_act": str(fila[8] or ""),
        }
        snapshot_nuevo = dict(snapshot_ant, activo=False, fecha_act=fecha_act)
        conn.execute(
            """
            INSERT INTO productos_auditoria (
                producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor
            )
            VALUES (?, 'DESACTIVAR', ?, ?, ?, ?);
            """,
            (
                id_producto,
                json.dumps(snapshot_ant, ensure_ascii=False),
                json.dumps(snapshot_nuevo, ensure_ascii=False),
                fecha_act,
                actor,
            ),
        )
      try:
        conn.commit()
      except Exception:
        pass

      return {
          "id_producto": id_producto,
          "nombre": nombre_prod,
          "status": "desactivado",
          "accion": "baja_logica",
          "eliminado_fisico": False,
          "activo": False,
          "tiene_ventas": True,
          "mensaje": (
              f"El producto '{nombre_prod}' posee ventas registradas y fue "
              "desactivado lógicamente."
          ),
      }
    else:
      tiene_prod_proveedores = bool(
          conn.execute(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='producto_proveedores';"
          ).fetchone()
      )
      if tiene_prod_proveedores:
        conn.execute(
            "DELETE FROM producto_proveedores WHERE producto_id = ?;",
            (id_producto,),
        )
      tiene_ppc = bool(
          conn.execute(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='producto_proveedor_codigos';"
          ).fetchone()
      )
      if tiene_ppc:
        conn.execute(
            "DELETE FROM producto_proveedor_codigos WHERE producto_id = ?;",
            (id_producto,),
        )
      tiene_rec_items = bool(
          conn.execute(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='compras_recepciones_items';"
          ).fetchone()
      )
      if tiene_rec_items:
        conn.execute(
            "UPDATE compras_recepciones_items SET producto_id = NULL WHERE producto_id = ?;",
            (id_producto,),
        )
      tiene_stock_mov = bool(
          conn.execute(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_movimientos';"
          ).fetchone()
      )
      if tiene_stock_mov:
        conn.execute(
            "DELETE FROM stock_movimientos WHERE producto_id = ?;",
            (id_producto,),
        )
      if tiene_auditoria:
        conn.execute(
            "DELETE FROM productos_auditoria WHERE producto_id = ?;",
            (id_producto,),
        )
      conn.execute("DELETE FROM productos WHERE id = ?;", (id_producto,))
      try:
        conn.commit()
      except Exception:
        pass

      return {
          "id_producto": id_producto,
          "nombre": nombre_prod,
          "status": "eliminado",
          "accion": "borrado_fisico",
          "eliminado_fisico": True,
          "activo": False,
          "tiene_ventas": False,
          "mensaje": (
              f"Producto '{nombre_prod}' eliminado físicamente del catálogo."
          ),
      }
  except ProductoNoEncontrado:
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
        f"Error al eliminar el producto ID {id_producto}: {e}"
    ) from e
  finally:
    if cerrar_al_terminar:
      try:
        conn.close()
      except Exception:
        pass

