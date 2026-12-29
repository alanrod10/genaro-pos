"""Pruebas exhaustivas de comparador multi-preventista (Opción A: selección manual + fallback más reciente),
trazabilidad independiente de fechas de costo/precio y migraciones 015 y 016.
"""

import json
import sqlite3
from pathlib import Path
import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.dependencies import AuthenticatedUser, get_current_user, get_db_connection
from db.migrations_runner import ejecutar_migraciones, obtener_versiones_aplicadas
from db.readiness import comprobar_preparacion_esquema

MIGRATIONS_DIR = Path(__file__).resolve().parents[1] / "db/migrations"


@pytest.fixture
def migrated_conn():
    """Crea una base SQLite aislada en memoria con todas las migraciones 001..016 aplicadas."""
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.execute("PRAGMA foreign_keys = ON;")
    ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    yield conn
    conn.close()


@pytest.fixture
def admin_client(migrated_conn):
    """TestClient FastAPI autenticado como administrador sobre base migrada 001..016."""
    app.dependency_overrides[get_db_connection] = lambda: migrated_conn
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
        username="alan", display_name="Alan", role="socio"
    )
    with TestClient(app) as client:
        yield client
    app.dependency_overrides.clear()


def test_migracion_015_backfill_sin_fechas_inventadas_y_recuperacion_auditoria():
    """Verifica que la migración 015:
    - Deje NULL en fecha_costo_actualizado y fecha_precio_actualizado cuando no existe historial.
    - Recupere fechas reales desde productos_auditoria cuando existen cambios reales (tanto FastAPI como Worker).
    - Pueble producto_proveedores sin inventar fecha actual.
    """
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON;")
    ejecutar_migraciones(conn, hasta_version=14, directorio=MIGRATIONS_DIR)

    # Producto 1: importado sin auditoría -> fechas deben quedar NULL
    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, precio_dia, precio_noche, activo, fecha_actualizacion)
        VALUES (1, 'Speed 473cc', 'Bebidas e Infusiones', 'Vinería Tonel', 'Unidad', 1200, 1800, 1800, 1, '2026-11-10 02:44:11');
        """
    )
    # Producto 2: creado y luego editado solo precio (formato FastAPI con valores_anteriores)
    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, precio_dia, precio_noche, activo, fecha_actualizacion)
        VALUES (2, 'Coca Cola 500ml', 'Bebidas e Infusiones', 'Coca-Cola', 'Unidad', 900, 1600, 1600, 1, '2026-11-25 10:00:00');
        """
    )
    conn.execute(
        """
        INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
        VALUES (2, 'CREAR', NULL, ?, '2026-10-01 09:00:00', 'alan');
        """,
        (json.dumps({"costo": 900, "precio_venta": 1400}),),
    )
    conn.execute(
        """
        INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
        VALUES (2, 'EDITAR', ?, ?, '2026-11-20 15:30:00', 'alan');
        """,
        (
            json.dumps({"costo": 900, "precio_venta": 1400}),
            json.dumps({"costo": 900, "precio_venta": 1600}),
        ),
    )

    # Producto 3: dos ediciones en formato Worker (valores_anteriores = NULL) donde solo cambió costo en la 2da
    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, precio_dia, precio_noche, activo, fecha_actualizacion)
        VALUES (3, 'Yogurt 120g', 'Almacén y Lácteos', 'Lario', 'Unidad', 587, 1000, 1000, 1, '2026-11-29 20:14:59');
        """
    )
    conn.execute(
        """
        INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
        VALUES (3, 'EDITAR', NULL, ?, '2026-11-28T16:17:55.512Z', 'alan');
        """,
        (json.dumps({"nombre": "Yogurt 120g", "costo": 555, "precio_venta": 1000}),),
    )
    conn.execute(
        """
        INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
        VALUES (3, 'EDITAR', NULL, ?, '2026-11-29T20:14:59.936Z', 'alan');
        """,
        (json.dumps({"nombre": "Yogurt 120g", "costo": 587, "precio_venta": 1000}),),
    )
    conn.commit()

    nuevas = ejecutar_migraciones(conn, hasta_version=15, directorio=MIGRATIONS_DIR)
    assert nuevas == [15]
    assert 15 in obtener_versiones_aplicadas(conn)

    # Verificar fechas recuperadas y NULL sin inventar
    p1 = conn.execute(
        "SELECT fecha_costo_actualizado, fecha_precio_actualizado FROM productos WHERE id = 1;"
    ).fetchone()
    assert p1 == (None, None)

    p2 = conn.execute(
        "SELECT fecha_costo_actualizado, fecha_precio_actualizado FROM productos WHERE id = 2;"
    ).fetchone()
    assert p2 == ("2026-10-01 09:00:00", "2026-11-20 15:30:00")

    p3 = conn.execute(
        "SELECT fecha_costo_actualizado, fecha_precio_actualizado FROM productos WHERE id = 3;"
    ).fetchone()
    assert p3 == ("2026-11-29T20:14:59.936Z", None)

    # Verificar backfill en producto_proveedores sin inventar fecha actual
    pp_rows = conn.execute(
        "SELECT producto_id, proveedor, costo, nota, fecha_actualizacion_costo FROM producto_proveedores ORDER BY producto_id;"
    ).fetchall()
    assert len(pp_rows) == 3
    assert pp_rows[0] == (1, "Vinería Tonel", 1200.0, None, None)
    assert pp_rows[1] == (2, "Coca-Cola", 900.0, None, "2026-10-01 09:00:00")
    assert pp_rows[2] == (3, "Lario", 587.0, None, "2026-11-29T20:14:59.936Z")

    conn.close()


def test_migracion_016_backfill_es_principal_y_unicidad():
    """Verifica que la migración 016:
    - Agregue es_principal e índice idx_producto_proveedores_principal.
    - Marque es_principal = 1 preservando el proveedor vigente en productos.proveedor.
    - Aplique fallback al más reciente cuando no exista match exacto por texto.
    - Garantice 0 productos con más de un es_principal = 1.
    """
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON;")
    ejecutar_migraciones(conn, hasta_version=15, directorio=MIGRATIONS_DIR)

    # Producto 1: tiene 2 cotizaciones; productos.proveedor = 'Vinería Tonel' aunque Yaguar sea más barato
    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, precio_dia, precio_noche, activo)
        VALUES (1, 'Speed 473cc', 'Bebidas', 'Vinería Tonel', 'Unidad', 1200, 1800, 1800, 1);
        """
    )
    conn.execute(
        """
        INSERT INTO producto_proveedores (producto_id, proveedor, costo, fecha_actualizacion_costo)
        VALUES (1, 'Yaguar', 1000, '2026-11-29 10:00:00'),
               (1, 'Vinería Tonel', 1200, '2026-11-01 10:00:00');
        """
    )

    # Producto 2: productos.proveedor no coincide con ninguna cotización -> fallback al más reciente
    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, precio_dia, precio_noche, activo)
        VALUES (2, 'Agua 500ml', 'Bebidas', 'Proveedor Viejo', 'Unidad', 500, 900, 900, 1);
        """
    )
    conn.execute(
        """
        INSERT INTO producto_proveedores (producto_id, proveedor, costo, fecha_actualizacion_costo)
        VALUES (2, 'Mas Barato Viejo', 400, '2026-09-01 08:00:00'),
               (2, 'Mas Reciente Caro', 550, '2026-11-28 18:00:00');
        """
    )
    conn.commit()

    nuevas = ejecutar_migraciones(conn, hasta_version=16, directorio=MIGRATIONS_DIR)
    assert nuevas == [16]

    # Luego aplicar 017, 018, 019 y 020 y validar readiness completo
    nuevas_17 = ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    assert nuevas_17 == [17, 18, 19, 20]

    readiness = comprobar_preparacion_esquema(conn)
    assert readiness["status"] == "PREPARADO"
    assert readiness["listo"] is True
    assert 16 in readiness["versiones_aplicadas"]
    assert 17 in readiness["versiones_aplicadas"]

    # Producto 1: preservó 'Vinería Tonel' como es_principal = 1
    p1_princ = conn.execute(
        "SELECT proveedor FROM producto_proveedores WHERE producto_id = 1 AND es_principal = 1;"
    ).fetchall()
    assert p1_princ == [("Vinería Tonel",)]

    # Producto 2: fallback eligió 'Mas Reciente Caro' (más reciente) como es_principal = 1
    p2_princ = conn.execute(
        "SELECT proveedor FROM producto_proveedores WHERE producto_id = 2 AND es_principal = 1;"
    ).fetchall()
    assert p2_princ == [("Mas Reciente Caro",)]

    # Garantía de unicidad: 0 productos con >1 es_principal = 1
    dups = conn.execute(
        "SELECT producto_id FROM producto_proveedores WHERE es_principal = 1 GROUP BY producto_id HAVING COUNT(*) > 1;"
    ).fetchall()
    assert dups == []

    conn.close()


def test_opcion_a_manual_por_defecto_activacion_1_clic_y_fallback_mas_reciente(
    admin_client, migrated_conn
):
    """Verifica todas las reglas de negocio de Opción A:
    1. Agregar un preventista más barato con activar=False (default) NO pisa proveedor ni costo activo.
    2. Editar el costo del proveedor ya activo (es_principal=1) SÍ sincroniza productos y fecha_costo_actualizado.
    3. Agregar/editar con activar=True cambia el proveedor activo y actualiza fecha_costo_actualizado.
    4. POST /suppliers/{id}/activate cambia el activo en 1 clic.
    5. Eliminar el proveedor activo hace fallback automático al más recientemente actualizado (aunque no sea el más barato).
    """
    # 1. Crear producto -> crea cotización inicial con es_principal = True
    res_create = admin_client.post(
        "/api/catalog",
        json={
            "nombre": "Speed 473cc",
            "categoria": "Bebidas e Infusiones",
            "proveedor": "Vinería Tonel",
            "unidad": "Unidad",
            "costo": 1200,
            "precio_venta": 1800,
        },
    )
    assert res_create.status_code == 201
    prod = res_create.json()
    pid = prod["id_producto"]
    assert prod["proveedor"] == "Vinería Tonel"
    assert prod["costo"] == 1200
    assert len(prod["proveedores"]) == 1
    assert prod["proveedores"][0]["es_principal"] is True

    # Fijar fecha base conocida en productos para validar que agregar sin activar NO la altera
    fecha_base_costo = "2026-08-10 08:00:00"
    migrated_conn.execute(
        "UPDATE productos SET fecha_costo_actualizado = ? WHERE id = ?;",
        (fecha_base_costo, pid),
    )
    migrated_conn.execute(
        "UPDATE producto_proveedores SET fecha_actualizacion_costo = ? WHERE producto_id = ?;",
        ("2026-08-10 08:00:00", pid),
    )
    migrated_conn.commit()

    # 2. Agregar preventista MÁS BARATO (Yaguar $1050) SIN activar (default activar=False) -> NO pisa a Vinería Tonel
    res_add = admin_client.post(
        f"/api/catalog/{pid}/suppliers/",
        json={"proveedor": "Yaguar", "costo": 1050, "nota": "Pack x6"},
    )
    assert res_add.status_code == 200
    p_after_add = res_add.json()
    assert p_after_add["proveedor"] == "Vinería Tonel"
    assert p_after_add["costo"] == 1200
    assert p_after_add["fecha_costo_actualizado"] == fecha_base_costo
    # La lista sigue ordenada por costo ASC ($1050 Yaguar, $1200 Tonel), pero es_principal sigue en Tonel
    assert [s["proveedor"] for s in p_after_add["proveedores"]] == ["Yaguar", "Vinería Tonel"]
    assert [s["es_principal"] for s in p_after_add["proveedores"]] == [False, True]

    yaguar_id = next(s["id"] for s in p_after_add["proveedores"] if s["proveedor"] == "Yaguar")
    tonel_id = next(s["id"] for s in p_after_add["proveedores"] if s["proveedor"] == "Vinería Tonel")

    # 3. Editar cotización NO activa (Yaguar a $990, activar=False) -> NO pisa a Tonel ni cambia fecha_costo_actualizado
    res_edit_non_active = admin_client.patch(
        f"/api/catalog/{pid}/suppliers/{yaguar_id}/",
        json={"costo": 990, "nota": "Solo efectivo"},
    )
    assert res_edit_non_active.status_code == 200
    p_na = res_edit_non_active.json()
    assert p_na["proveedor"] == "Vinería Tonel"
    assert p_na["costo"] == 1200
    assert p_na["fecha_costo_actualizado"] == fecha_base_costo

    # 4. Excepción lógica: editar el costo del proveedor YA ACTIVO (Tonel $1200 -> $1250) con activar=False SÍ sincroniza
    res_edit_active = admin_client.patch(
        f"/api/catalog/{pid}/suppliers/{tonel_id}",
        json={"costo": 1250},
    )
    assert res_edit_active.status_code == 200
    p_act = res_edit_active.json()
    assert p_act["proveedor"] == "Vinería Tonel"
    assert p_act["costo"] == 1250
    assert p_act["fecha_costo_actualizado"] != fecha_base_costo
    fecha_tras_tonel = p_act["fecha_costo_actualizado"]

    # 5. Activar en 1 clic mediante POST /api/catalog/{id}/suppliers/{supplier_id}/activate
    migrated_conn.execute(
        "UPDATE productos SET fecha_costo_actualizado = '2026-08-12 08:00:00' WHERE id = ?;",
        (pid,),
    )
    migrated_conn.commit()

    res_activate = admin_client.post(f"/api/catalog/{pid}/suppliers/{yaguar_id}/activate/")
    assert res_activate.status_code == 200
    p_yag_act = res_activate.json()
    assert p_yag_act["proveedor"] == "Yaguar"
    assert p_yag_act["costo"] == 990
    assert p_yag_act["fecha_costo_actualizado"] != "2026-08-12 08:00:00"
    assert next(s for s in p_yag_act["proveedores"] if s["id"] == yaguar_id)["es_principal"] is True
    assert next(s for s in p_yag_act["proveedores"] if s["id"] == tonel_id)["es_principal"] is False

    # 6. Agregar nuevo preventista más caro (Mayorista Norte $1400) CON activar=True -> pasa a ser el activo
    res_add_activate = admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={"proveedor": "Mayorista Norte", "costo": 1400, "nota": "Entrega hoy", "activar": True},
    )
    assert res_add_activate.status_code == 200
    p_norte = res_add_activate.json()
    assert p_norte["proveedor"] == "Mayorista Norte"
    assert p_norte["costo"] == 1400
    norte_id = next(s["id"] for s in p_norte["proveedores"] if s["proveedor"] == "Mayorista Norte")
    assert sum(1 for s in p_norte["proveedores"] if s["es_principal"]) == 1
    assert next(s for s in p_norte["proveedores"] if s["id"] == norte_id)["es_principal"] is True

    # 7. Editar cotización NO activa con activar=True -> pasa a ser la activa
    res_patch_activate = admin_client.patch(
        f"/api/catalog/{pid}/suppliers/{tonel_id}",
        json={"nota": "Confirmado", "activar": True},
    )
    assert res_patch_activate.status_code == 200
    p_tonel_back = res_patch_activate.json()
    assert p_tonel_back["proveedor"] == "Vinería Tonel"
    assert p_tonel_back["costo"] == 1250
    assert next(s for s in p_tonel_back["proveedores"] if s["id"] == tonel_id)["es_principal"] is True

    # 8. Fallback al más reciente al eliminar el proveedor activo:
    #    Yaguar ($990, MÁS BARATO) tiene fecha VIEJA ('2026-09-01 10:00:00')
    #    Mayorista Norte ($1400, MÁS CARO) tiene fecha RECIENTE ('2026-11-29 22:00:00')
    #    Al eliminar a Vinería Tonel (activo), el fallback DEBE promover a Mayorista Norte (el más reciente)!
    migrated_conn.execute(
        "UPDATE producto_proveedores SET fecha_actualizacion_costo = '2026-09-01 10:00:00' WHERE id = ?;",
        (yaguar_id,),
    )
    migrated_conn.execute(
        "UPDATE producto_proveedores SET fecha_actualizacion_costo = '2026-11-29 22:00:00' WHERE id = ?;",
        (norte_id,),
    )
    migrated_conn.commit()

    res_del_active = admin_client.delete(f"/api/catalog/{pid}/suppliers/{tonel_id}/")
    assert res_del_active.status_code == 200
    p_fallback = res_del_active.json()
    assert p_fallback["proveedor"] == "Mayorista Norte"
    assert p_fallback["costo"] == 1400
    assert next(s for s in p_fallback["proveedores"] if s["id"] == norte_id)["es_principal"] is True
    assert next(s for s in p_fallback["proveedores"] if s["id"] == yaguar_id)["es_principal"] is False

    # 9. Eliminar todas las cotizaciones restantes -> conserva el producto intacto
    for sup in p_fallback["proveedores"]:
        res_del = admin_client.delete(f"/api/catalog/{pid}/suppliers/{sup['id']}")
        assert res_del.status_code == 200

    res_final = admin_client.get(f"/api/catalog/{pid}")
    assert res_final.status_code == 200
    assert res_final.json()["proveedores"] == []
    assert res_final.json()["nombre"] == "Speed 473cc"
    assert fecha_tras_tonel is not None


def test_fechas_independientes_selectivas_edicion_directa_y_rbac_suppliers(
    admin_client, migrated_conn
):
    """Verifica actualización selectiva de fecha_costo_actualizado vs fecha_precio_actualizado,
    que PATCH /api/catalog/{id} marcando proveedor/costo directo lo activa como es_principal=1,
    y protección RBAC (403 para operador) incluyendo /activate.
    """
    res_create = admin_client.post(
        "/api/catalog",
        json={
            "nombre": "Fernet Branca 750ml",
            "categoria": "Bebidas con Alcohol",
            "proveedor": "Tonel",
            "unidad": "Unidad",
            "costo": 9000,
            "precio_venta": 13000,
        },
    )
    assert res_create.status_code == 201
    pid = res_create.json()["id_producto"]

    # Agregar alternativo más barato sin activar
    res_alt = admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={"proveedor": "Yaguar", "costo": 8200},
    )
    assert res_alt.status_code == 200
    yaguar_id = next(s["id"] for s in res_alt.json()["proveedores"] if s["proveedor"] == "Yaguar")

    # Fijar fechas antiguas conocidas en BD para detectar cambios reales con precisión
    fecha_base_costo = "2026-08-10 08:00:00"
    fecha_base_precio = "2026-08-15 09:00:00"
    migrated_conn.execute(
        """
        UPDATE productos
        SET fecha_costo_actualizado = ?, fecha_precio_actualizado = ?
        WHERE id = ?;
        """,
        (fecha_base_costo, fecha_base_precio, pid),
    )
    migrated_conn.commit()

    # 1. Editar solo nombre y categoría (enviando mismo costo y precio como hace el modal) -> NO cambia ninguna fecha
    res_meta = admin_client.patch(
        f"/api/catalog/{pid}",
        json={
            "nombre": "Fernet Branca Clásico 750ml",
            "categoria": "Bebidas con Alcohol",
            "proveedor": "Tonel",
            "costo": 9000,
            "precio_venta": 13000,
        },
    )
    assert res_meta.status_code == 200
    assert res_meta.json()["fecha_costo_actualizado"] == fecha_base_costo
    assert res_meta.json()["fecha_precio_actualizado"] == fecha_base_precio

    # 2. Cambiar estado activo/inactivo -> NO cambia ninguna fecha
    res_stat = admin_client.patch(f"/api/catalog/{pid}/status", json={"activo": False})
    assert res_stat.status_code == 200
    assert res_stat.json()["fecha_costo_actualizado"] == fecha_base_costo
    assert res_stat.json()["fecha_precio_actualizado"] == fecha_base_precio

    # 3. Editar solo precio_venta -> actualiza SOLO fecha_precio_actualizado
    res_precio = admin_client.patch(f"/api/catalog/{pid}", json={"precio_venta": 14500})
    assert res_precio.status_code == 200
    assert res_precio.json()["fecha_costo_actualizado"] == fecha_base_costo
    assert res_precio.json()["fecha_precio_actualizado"] != fecha_base_precio
    fecha_precio_nueva = res_precio.json()["fecha_precio_actualizado"]

    # 4. Edición directa de proveedor/costo en PATCH /api/catalog/{id} -> marca ese proveedor como es_principal=1
    res_costo = admin_client.patch(
        f"/api/catalog/{pid}",
        json={"proveedor": "Distribuidora Directa", "costo": 9500},
    )
    assert res_costo.status_code == 200
    p_dir = res_costo.json()
    assert p_dir["proveedor"] == "Distribuidora Directa"
    assert p_dir["costo"] == 9500
    assert p_dir["fecha_costo_actualizado"] != fecha_base_costo
    assert p_dir["fecha_precio_actualizado"] == fecha_precio_nueva
    dir_sup = next(s for s in p_dir["proveedores"] if s["proveedor"] == "Distribuidora Directa")
    assert dir_sup["es_principal"] is True
    assert sum(1 for s in p_dir["proveedores"] if s["es_principal"]) == 1

    # 5. RBAC: usuario con rol 'operador' recibe 403 en /suppliers y /suppliers/{id}/activate
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
        username="cajero", display_name="Cajero", role="operador"
    )
    assert admin_client.get(f"/api/catalog/{pid}/suppliers").status_code == 403
    assert (
        admin_client.post(
            f"/api/catalog/{pid}/suppliers",
            json={"proveedor": "Otro", "costo": 8000},
        ).status_code
        == 403
    )
    assert (
        admin_client.post(f"/api/catalog/{pid}/suppliers/{yaguar_id}/activate").status_code
        == 403
    )


def test_smart_delete_fisico_limpia_producto_proveedores(admin_client, migrated_conn):
    """Verifica que DELETE /api/catalog/{id} físico elimine explícitamente producto_proveedores."""
    res_create = admin_client.post(
        "/api/catalog",
        json={
            "nombre": "Producto Efímero Multi",
            "categoria": "Otros",
            "proveedor": "Prov A",
            "unidad": "Unidad",
            "costo": 500,
            "precio_venta": 900,
        },
    )
    pid = res_create.json()["id_producto"]
    admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={"proveedor": "Prov B", "costo": 450, "nota": "Promo"},
    )

    cnt_antes = migrated_conn.execute(
        "SELECT COUNT(*) FROM producto_proveedores WHERE producto_id = ?;", (pid,)
    ).fetchone()[0]
    assert cnt_antes == 2

    res_del = admin_client.delete(f"/api/catalog/{pid}")
    assert res_del.status_code == 200
    assert res_del.json()["eliminado_fisico"] is True

    cnt_despues = migrated_conn.execute(
        "SELECT COUNT(*) FROM producto_proveedores WHERE producto_id = ?;", (pid,)
    ).fetchone()[0]
    assert cnt_despues == 0


def test_migracion_017_backfill_costo_normal_y_promo_null():
    """Verifica que la migración 017:
    - Agrega costo_normal y costo_promo en productos y producto_proveedores.
    - Backfill idempotente deja costo_normal = costo y costo_promo = NULL en todos los históricos.
    - Readiness reporta PREPARADO con versión 17.
    """
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON;")
    ejecutar_migraciones(conn, hasta_version=16, directorio=MIGRATIONS_DIR)

    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, precio_dia, precio_noche, activo)
        VALUES (10, 'Gaseosa 2.25L', 'Bebidas e Infusiones', 'Coca-Cola', 'Unidad', 1471.28, 2200, 2200, 1);
        """
    )
    conn.execute(
        """
        INSERT INTO producto_proveedores (producto_id, proveedor, costo, es_principal)
        VALUES (10, 'Coca-Cola', 1471.28, 1);
        """
    )
    conn.commit()

    nuevas = ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    assert nuevas == [17, 18, 19, 20]
    # Reejecución idempotente
    assert ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR) == []

    p_nulls = conn.execute("SELECT COUNT(*) FROM productos WHERE costo_normal IS NULL;").fetchone()[0]
    pp_nulls = conn.execute("SELECT COUNT(*) FROM producto_proveedores WHERE costo_normal IS NULL;").fetchone()[0]
    assert p_nulls == 0
    assert pp_nulls == 0

    row_p = conn.execute("SELECT costo, costo_normal, costo_promo FROM productos WHERE id = 10;").fetchone()
    assert row_p == (1471.28, 1471.28, None)

    row_pp = conn.execute("SELECT costo, costo_normal, costo_promo FROM producto_proveedores WHERE producto_id = 10;").fetchone()
    assert row_pp == (1471.28, 1471.28, None)

    readiness = comprobar_preparacion_esquema(conn)
    assert readiness["status"] == "PREPARADO"
    assert readiness["listo"] is True
    conn.close()


def test_costo_normal_vs_promo_validaciones_legacy_y_congelamiento_ticket_items(
    admin_client, migrated_conn
):
    """Verifica el flujo completo de Costo Normal vs Costo Promo:
    1. Alta con costo_normal + costo_promo (con 2 decimales): productos.costo = costo_promo, costo_normal intacto.
    2. Validaciones estrictas: rechaza costo_promo >= costo_normal y costo_promo <= 0 (producto y preventista).
    3. Venta registrada con promo activa congela costo_promo en ticket_items.
    4. Quitar promo (costo_promo = null): productos.costo vuelve a costo_normal y actualiza fecha_costo_actualizado.
    5. Venta posterior congela costo_normal sin alterar el ticket vendido anteriormente.
    6. Retrocompatibilidad con payloads legacy que envían solo { costo }.
    7. Sincronización desde Comparador de Preventistas (POST/PATCH/activate) propagando los 3 campos.
    """
    # 1. Alta con decimales y promo activa
    res_create = admin_client.post(
        "/api/catalog",
        json={
            "nombre": "Coca Cola 1.5L Promo",
            "categoria": "Bebidas e Infusiones",
            "proveedor": "Coca-Cola",
            "unidad": "Unidad",
            "costo_normal": 1471.28,
            "costo_promo": 1103.46,
            "precio_venta": 2000,
        },
    )
    assert res_create.status_code == 201
    prod = res_create.json()
    pid = prod["id_producto"]
    assert prod["costo_normal"] == 1471.28
    assert prod["costo_promo"] == 1103.46
    assert prod["costo"] == 1103.46
    assert len(prod["proveedores"]) == 1
    assert prod["proveedores"][0]["costo_normal"] == 1471.28
    assert prod["proveedores"][0]["costo_promo"] == 1103.46
    assert prod["proveedores"][0]["costo"] == 1103.46

    # 2. Validaciones estrictas (rechazar >= normal o <= 0)
    res_inv_eq = admin_client.post(
        "/api/catalog",
        json={
            "nombre": "Producto Invalido Igual",
            "categoria": "Otros",
            "proveedor": "General",
            "unidad": "Unidad",
            "costo_normal": 1000,
            "costo_promo": 1000,
            "precio_venta": 1500,
        },
    )
    assert res_inv_eq.status_code == 400

    res_inv_gt = admin_client.patch(
        f"/api/catalog/{pid}",
        json={"costo_normal": 1000, "costo_promo": 1200},
    )
    assert res_inv_gt.status_code == 400

    res_inv_zero = admin_client.patch(
        f"/api/catalog/{pid}",
        json={"costo_normal": 1000, "costo_promo": 0},
    )
    assert res_inv_zero.status_code == 400

    res_inv_sup = admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={"proveedor": "Yaguar", "costo_normal": 1400, "costo_promo": 1500},
    )
    assert res_inv_sup.status_code == 400

    # 3. Registrar venta #1 mientras hay promo activa -> congela costo_promo (1103.46) en ticket_items
    res_v1 = admin_client.post(
        "/api/sales",
        json={
            "ticket": {
                "ticket_id": "T-PROMO-001",
                "fecha": "2026-12-01 12:00:00",
                "total_venta": 2000,
                "monto_efectivo": 2000,
                "monto_transf": 0,
                "metodo_pago": "EFECTIVO",
            },
            "items": [
                {
                    "producto": "Coca Cola 1.5L Promo",
                    "cantidad": 1,
                    "unidad": "Unidad",
                    "precio_unit": 2000,
                    "subtotal": 2000,
                }
            ],
        },
    )
    assert res_v1.status_code == 201
    c_item_1 = migrated_conn.execute(
        "SELECT costo_unitario FROM ticket_items WHERE ticket_id = 'T-PROMO-001';"
    ).fetchone()[0]
    assert pytest.approx(float(c_item_1), abs=1e-4) == 1103.46

    # 4. Quitar promo (costo_promo = null) -> productos.costo vuelve a costo_normal y actualiza fecha_costo_actualizado
    fecha_base = "2026-08-01 10:00:00"
    migrated_conn.execute(
        "UPDATE productos SET fecha_costo_actualizado = ? WHERE id = ?;",
        (fecha_base, pid),
    )
    migrated_conn.execute(
        "UPDATE producto_proveedores SET fecha_actualizacion_costo = ? WHERE producto_id = ?;",
        (fecha_base, pid),
    )
    migrated_conn.commit()

    res_clear = admin_client.patch(
        f"/api/catalog/{pid}",
        json={"costo_normal": 1471.28, "costo_promo": None},
    )
    assert res_clear.status_code == 200
    p_cleared = res_clear.json()
    assert p_cleared["costo_normal"] == 1471.28
    assert p_cleared["costo_promo"] is None
    assert p_cleared["costo"] == 1471.28
    assert p_cleared["fecha_costo_actualizado"] != fecha_base
    assert p_cleared["proveedores"][0]["costo_promo"] is None
    assert p_cleared["proveedores"][0]["costo"] == 1471.28
    assert p_cleared["proveedores"][0]["fecha_actualizacion_costo"] != fecha_base

    # 5. Registrar venta #2 tras quitar la promo -> congela costo_normal (1471.28), sin alterar T-PROMO-001
    res_v2 = admin_client.post(
        "/api/sales",
        json={
            "ticket": {
                "ticket_id": "T-NORMAL-002",
                "fecha": "2026-12-02 12:00:00",
                "total_venta": 2000,
                "monto_efectivo": 2000,
                "monto_transf": 0,
                "metodo_pago": "EFECTIVO",
            },
            "items": [
                {
                    "producto": "Coca Cola 1.5L Promo",
                    "cantidad": 1,
                    "unidad": "Unidad",
                    "precio_unit": 2000,
                    "subtotal": 2000,
                }
            ],
        },
    )
    assert res_v2.status_code == 201
    c_item_2 = migrated_conn.execute(
        "SELECT costo_unitario FROM ticket_items WHERE ticket_id = 'T-NORMAL-002';"
    ).fetchone()[0]
    c_item_1_after = migrated_conn.execute(
        "SELECT costo_unitario FROM ticket_items WHERE ticket_id = 'T-PROMO-001';"
    ).fetchone()[0]
    assert pytest.approx(float(c_item_2), abs=1e-4) == 1471.28
    assert pytest.approx(float(c_item_1_after), abs=1e-4) == 1103.46

    # 6. Retrocompatibilidad con payloads legacy que envían solo { costo }
    res_legacy_create = admin_client.post(
        "/api/catalog",
        json={
            "nombre": "Alfajor Legacy",
            "categoria": "Galletitas y Alfajores",
            "proveedor": "Distribuidora",
            "unidad": "Unidad",
            "costo": 850,
            "precio_venta": 1300,
        },
    )
    assert res_legacy_create.status_code == 201
    p_leg = res_legacy_create.json()
    assert p_leg["costo"] == 850
    assert p_leg["costo_normal"] == 850
    assert p_leg["costo_promo"] is None

    # 7. Comparador de preventistas: agregar con promo y activar propaga los 3 campos
    res_sup_promo = admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={
            "proveedor": "Yaguar",
            "costo_normal": 1450,
            "costo_promo": 1150.5,
            "nota": "Promo mes",
            "activar": False,
        },
    )
    assert res_sup_promo.status_code == 200
    # Como activar=False, productos sigue con Coca-Cola (1471.28, sin promo)
    assert res_sup_promo.json()["proveedor"] == "Coca-Cola"
    assert res_sup_promo.json()["costo"] == 1471.28
    yaguar_sup = next(s for s in res_sup_promo.json()["proveedores"] if s["proveedor"] == "Yaguar")
    assert yaguar_sup["costo_normal"] == 1450
    assert yaguar_sup["costo_promo"] == 1150.5
    assert yaguar_sup["costo"] == 1150.5

    res_act_yag = admin_client.post(f"/api/catalog/{pid}/suppliers/{yaguar_sup['id']}/activate")
    assert res_act_yag.status_code == 200
    p_yag = res_act_yag.json()
    assert p_yag["proveedor"] == "Yaguar"
    assert p_yag["costo_normal"] == 1450
    assert p_yag["costo_promo"] == 1150.5
    assert p_yag["costo"] == 1150.5

