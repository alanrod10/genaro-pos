"""Pruebas exhaustivas de comparador multi-preventista (auto-más barato),
trazabilidad independiente de fechas de costo/precio y migración 015.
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
    """Crea una base SQLite aislada en memoria con todas las migraciones 001..015 aplicadas."""
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.execute("PRAGMA foreign_keys = ON;")
    ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    yield conn
    conn.close()


@pytest.fixture
def admin_client(migrated_conn):
    """TestClient FastAPI autenticado como administrador sobre base migrada 001..015."""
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

    nuevas = ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    assert nuevas == [15]
    assert 15 in obtener_versiones_aplicadas(conn)

    readiness = comprobar_preparacion_esquema(conn)
    assert readiness["status"] == "PREPARADO"
    assert readiness["listo"] is True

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


def test_multi_preventista_auto_mas_barato_proteccion_cero_y_desempate(admin_client, migrated_conn):
    """Verifica creación, upsert case-insensitive, edición inline, eliminación,
    protección contra costo $0 y desempate (fecha_actualizacion_costo DESC, id ASC).
    """
    # 1. Crear producto -> crea automáticamente cotización inicial y fechas en now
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
    assert prod["fecha_costo_actualizado"] is not None
    assert prod["fecha_precio_actualizado"] is not None
    assert len(prod["proveedores"]) == 1
    assert prod["proveedores"][0]["proveedor"] == "Vinería Tonel"

    # 2. Agregar segundo preventista más barato (Yaguar $1050) -> debe ganar automáticamente
    res_add = admin_client.post(
        f"/api/catalog/{pid}/suppliers/",
        json={"proveedor": "Yaguar", "costo": 1050, "nota": "Pack x6"},
    )
    assert res_add.status_code == 200
    p_after_add = res_add.json()
    assert p_after_add["proveedor"] == "Yaguar"
    assert p_after_add["costo"] == 1050
    assert [s["proveedor"] for s in p_after_add["proveedores"]] == ["Yaguar", "Vinería Tonel"]
    assert p_after_add["proveedores"][0]["nota"] == "Pack x6"

    # 3. Protección contra $0: agregar preventista con costo 0 NO debe reemplazar al ganador $1050
    res_zero = admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={"proveedor": "Mayorista Sin Precio", "costo": 0, "nota": "Consultar"},
    )
    assert res_zero.status_code == 200
    p_zero = res_zero.json()
    assert p_zero["proveedor"] == "Yaguar"
    assert p_zero["costo"] == 1050
    # Orden del array proveedores: costo ASC ($0, $1050, $1200)
    assert [s["costo"] for s in p_zero["proveedores"]] == [0, 1050, 1200]

    # 4. Upsert case-insensitive sobre "yaguar" subiéndole el costo a $1300 -> Vinería Tonel ($1200) debe tomar el liderazgo
    res_upsert = admin_client.post(
        f"/api/catalog/{pid}/suppliers",
        json={"proveedor": "yaguar", "costo": 1300},
    )
    assert res_upsert.status_code == 200
    p_upsert = res_upsert.json()
    assert len(p_upsert["proveedores"]) == 3  # Sin duplicar Yaguar
    assert p_upsert["proveedor"] == "Vinería Tonel"
    assert p_upsert["costo"] == 1200

    # 5. GET /api/catalog/{id}/suppliers (y con trailing slash)
    res_list = admin_client.get(f"/api/catalog/{pid}/suppliers/")
    assert res_list.status_code == 200
    sup_list = res_list.json()
    assert len(sup_list) == 3

    # 6. PATCH solo nota en un preventista NO cambia su fecha_actualizacion_costo
    tonel = next(s for s in sup_list if s["proveedor"] == "Vinería Tonel")
    migrated_conn.execute(
        "UPDATE producto_proveedores SET fecha_actualizacion_costo = '2026-08-01 10:00:00' WHERE id = ?;",
        (tonel["id"],),
    )
    migrated_conn.commit()

    res_patch_nota = admin_client.patch(
        f"/api/catalog/{pid}/suppliers/{tonel['id']}/",
        json={"nota": "Solo efectivo"},
    )
    assert res_patch_nota.status_code == 200
    tonel_post = next(
        s for s in res_patch_nota.json()["proveedores"] if s["id"] == tonel["id"]
    )
    assert tonel_post["nota"] == "Solo efectivo"
    assert tonel_post["fecha_actualizacion_costo"] == "2026-08-01 10:00:00"

    # 7. Desempate: igualar costo de Yaguar a $1200 con fecha más reciente -> Yaguar debe ganar por fecha DESC
    yaguar = next(s for s in res_patch_nota.json()["proveedores"] if s["proveedor"].lower() == "yaguar")
    res_tie = admin_client.patch(
        f"/api/catalog/{pid}/suppliers/{yaguar['id']}",
        json={"costo": 1200},
    )
    assert res_tie.status_code == 200
    p_tie = res_tie.json()
    assert p_tie["proveedor"].lower() == "yaguar"
    assert p_tie["costo"] == 1200

    # 8. Eliminar cotizaciones una por una; al eliminar la última, conserva el producto intacto
    for sup in p_tie["proveedores"]:
        res_del = admin_client.delete(f"/api/catalog/{pid}/suppliers/{sup['id']}/")
        assert res_del.status_code == 200

    res_final = admin_client.get(f"/api/catalog/{pid}")
    assert res_final.status_code == 200
    p_final = res_final.json()
    assert p_final["proveedores"] == []
    assert p_final["nombre"] == "Speed 473cc"
    assert p_final["costo"] >= 0


def test_fechas_independientes_selectivas_y_rbac_suppliers(admin_client, migrated_conn):
    """Verifica actualización selectiva de fecha_costo_actualizado vs fecha_precio_actualizado
    y protección RBAC (403 para operador) en endpoints /suppliers.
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

    # 4. Editar solo costo -> actualiza SOLO fecha_costo_actualizado y sincroniza producto_proveedores
    res_costo = admin_client.patch(f"/api/catalog/{pid}", json={"costo": 9500})
    assert res_costo.status_code == 200
    assert res_costo.json()["fecha_costo_actualizado"] != fecha_base_costo
    assert res_costo.json()["fecha_precio_actualizado"] == fecha_precio_nueva
    assert res_costo.json()["proveedores"][0]["costo"] == 9500

    # 5. RBAC: usuario con rol 'operador' recibe 403 en /suppliers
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
