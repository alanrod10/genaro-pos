"""Suite integral de pruebas para el Sistema de Stock Selectivo (Migración 019)."""

import sqlite3
from pathlib import Path
import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.dependencies import AuthenticatedUser, get_current_user, get_db_connection
from db.migrations_runner import ejecutar_migraciones
from db.readiness import comprobar_preparacion_esquema

MIGRATIONS_DIR = Path(__file__).resolve().parents[1] / "db" / "migrations"


def _crear_db_migrada() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute(
        """
        CREATE TABLE productos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            nombre TEXT NOT NULL UNIQUE,
            categoria TEXT NOT NULL DEFAULT 'Otro',
            proveedor TEXT NOT NULL DEFAULT 'General',
            unidad TEXT NOT NULL DEFAULT 'Unidad',
            costo REAL NOT NULL DEFAULT 0,
            precio_dia INTEGER NOT NULL DEFAULT 0,
            precio_noche INTEGER NOT NULL DEFAULT 0,
            activo INTEGER NOT NULL DEFAULT 1,
            fecha_actualizacion TEXT NOT NULL DEFAULT (datetime('now'))
        );
        """
    )
    ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    return conn


@pytest.fixture
def env_stock():
    conn = _crear_db_migrada()
    conn.execute(
        """
        INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, costo_normal, precio_dia, precio_noche, activo)
        VALUES
            (1, 'Marlboro Box 20', 'Cigarrillos y Tabaquería', 'Massalin', 'Unidad', 3000, 3000, 4200, 4200, 1),
            (2, 'Coca Cola 500ml', 'Bebidas e Infusiones', 'Coca Cola', 'Unidad', 900, 900, 1500, 1500, 1),
            (3, 'Caramelo Suelto', 'Golosinas y Chocolates', 'Arcor', 'Unidad', 50, 50, 100, 100, 1);
        """
    )
    conn.commit()

    user_holder = {
        "user": AuthenticatedUser(username="alan", display_name="Alan", role="administrador")
    }
    app.dependency_overrides[get_db_connection] = lambda: conn
    app.dependency_overrides[get_current_user] = lambda: user_holder["user"]

    with TestClient(app) as client:
        yield conn, client, user_holder

    app.dependency_overrides.clear()
    conn.close()


def test_1_migracion_019_idempotente_y_opt_in_default():
    """Verifica migración 019 idempotente, readiness PREPARADO y controla_stock = 0 por defecto."""
    conn = _crear_db_migrada()
    conn.execute(
        """
        INSERT INTO productos (nombre, categoria, proveedor, unidad, costo, costo_normal, precio_dia, precio_noche, activo)
        VALUES ('Producto Existente', 'Otros', 'General', 'Unidad', 100, 100, 200, 200, 1);
        """
    )
    conn.commit()

    # Re-ejecución idempotente del runner
    assert ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR) == []

    diag = comprobar_preparacion_esquema(conn)
    assert diag["status"] == "PREPARADO"
    assert diag["listo"] is True
    assert 19 in diag["versiones_aplicadas"]

    row = conn.execute(
        "SELECT controla_stock, stock_actual, stock_minimo, fecha_stock_actualizado FROM productos WHERE nombre = 'Producto Existente';"
    ).fetchone()
    assert row == (0, 0.0, 0.0, None)
    conn.close()


def test_2_bulk_config_activacion_desactivacion_conservando_kardex_y_rbac(env_stock):
    """Activa en lote, valida stock inicial, RBAC y desactivación conservando historial."""
    conn, client, user_holder = env_stock

    # Catálogo inicial arranca opt-in en 0
    cat_res = client.get("/api/catalog")
    assert cat_res.status_code == 200
    for p in cat_res.json()["productos"]:
        assert p["controla_stock"] == 0
        assert p["stock_actual"] == 0.0

    # Activación masiva de 2 productos
    bulk_res = client.post(
        "/api/stock/config/bulk",
        json={
            "items": [
                {"producto_id": 1, "controla_stock": 1, "stock_inicial": 10, "stock_minimo": 3},
                {"producto_id": 2, "controla_stock": 1, "stock_inicial": 2, "stock_minimo": 5},
            ]
        },
    )
    assert bulk_res.status_code == 200
    body = bulk_res.json()
    assert body["actualizados"] == 2
    assert body["movimientos_creados"] == 2

    # Listado GET /api/stock y resumen valorizado
    list_res = client.get("/api/stock")
    assert list_res.status_code == 200
    data = list_res.json()
    assert len(data["items"]) == 2
    assert data["resumen"]["total_controlados"] == 2
    assert data["resumen"]["ok"] == 1
    assert data["resumen"]["bajo_minimo"] == 1
    assert data["resumen"]["sin_stock_o_negativo"] == 0
    # Valorizado: 10 * 3000 + 2 * 900 = 31800
    assert data["resumen"]["valorizado_total"] == 31800.0

    # Filtro solo_alertas devuelve solo Coca Cola (stock 2 <= min 5)
    alert_res = client.get("/api/stock?solo_alertas=true")
    assert alert_res.status_code == 200
    assert len(alert_res.json()["items"]) == 1
    assert alert_res.json()["items"][0]["id"] == 2

    # Actualizar stock mínimo rápido
    min_res = client.patch("/api/stock/1/minimo", json={"stock_minimo": 12})
    assert min_res.status_code == 200
    assert min_res.json()["stock_minimo"] == 12.0
    assert min_res.json()["estado_stock"] == "bajo"

    # RBAC: cajero puede leer catálogo POS, pero NO administrar /api/stock
    user_holder["user"] = AuthenticatedUser(username="cajero1", display_name="Cajero", role="cajero")
    assert client.get("/api/catalog").status_code == 200
    assert client.get("/api/stock").status_code == 403
    assert client.post("/api/stock/config/bulk", json={"items": [{"producto_id": 1, "controla_stock": 0}]}).status_code == 403

    # Volver a admin y desactivar producto 1 -> conserva kardex histórico
    user_holder["user"] = AuthenticatedUser(username="alan", display_name="Alan", role="administrador")
    deact_res = client.post(
        "/api/stock/config/bulk",
        json={"items": [{"producto_id": 1, "controla_stock": 0}]},
    )
    assert deact_res.status_code == 200
    assert len(client.get("/api/stock").json()["items"]) == 1

    # Kardex histórico sigue intacto
    movs_res = client.get("/api/stock/1/movimientos")
    assert movs_res.status_code == 200
    assert movs_res.json()["total"] == 1
    assert movs_res.json()["movimientos"][0]["tipo"] == "stock_inicial"


def test_3_ventas_descuentan_sin_bloquear_negativos_y_anulacion_sin_fantasma(env_stock):
    """Venta descuenta stock controlado (agrupado), permite negativos, ignora no controlados y anulación reintegra limpio."""
    conn, client, _ = env_stock

    # Venta ANTES de activar control de stock en producto 3 (no debe crear stock fantasma al anular)
    pre_sale = client.post(
        "/api/sales",
        json={
            "ticket": {
                "ticket_id": "T-PRE-STOCK",
                "fecha": "20/12/2026 10:00:00",
                "total_venta": 200,
                "monto_efectivo": 200,
                "monto_transf": 0,
                "metodo_pago": "EFECTIVO",
            },
            "items": [
                {
                    "producto_id": 3,
                    "producto": "Caramelo Suelto",
                    "cantidad": 2,
                    "unidad": "Unidad",
                    "precio_unit": 100,
                    "subtotal": 200,
                }
            ],
        },
    )
    assert pre_sale.status_code == 201

    # Activar control en producto 1 (stock 2) y producto 3 (stock 5); dejar producto 2 sin control
    assert (
        client.post(
            "/api/stock/config/bulk",
            json={
                "items": [
                    {"producto_id": 1, "controla_stock": 1, "stock_inicial": 2, "stock_minimo": 1},
                    {"producto_id": 3, "controla_stock": 1, "stock_inicial": 5, "stock_minimo": 0},
                ]
            },
        ).status_code
        == 200
    )

    # Anular T-PRE-STOCK: NO debe sumar +2 al producto 3 porque la venta original no descontó stock
    void_pre = client.post("/api/sales/T-PRE-STOCK/anular", json={"motivo": "Error cajero"})
    assert void_pre.status_code == 200
    p3_stock = conn.execute("SELECT stock_actual FROM productos WHERE id = 3;").fetchone()[0]
    assert p3_stock == 5.0

    # Vender producto 1 repetido (2 + 3 = 5 unidades, teniendo solo 2 -> queda en -3 SIN BLOQUEAR)
    # y producto 2 (no controlado -> no genera movimientos)
    sale_res = client.post(
        "/api/sales",
        json={
            "ticket": {
                "ticket_id": "T-NEG-001",
                "fecha": "20/12/2026 11:00:00",
                "total_venta": 24000,
                "monto_efectivo": 24000,
                "monto_transf": 0,
                "metodo_pago": "EFECTIVO",
            },
            "items": [
                {
                    "producto_id": 1,
                    "producto": "Marlboro Box 20",
                    "cantidad": 2,
                    "unidad": "Unidad",
                    "precio_unit": 4200,
                    "subtotal": 8400,
                },
                {
                    "producto_id": 1,
                    "producto": "Marlboro Box 20",
                    "cantidad": 3,
                    "unidad": "Unidad",
                    "precio_unit": 4200,
                    "subtotal": 12600,
                },
                {
                    "producto_id": 2,
                    "producto": "Coca Cola 500ml",
                    "cantidad": 2,
                    "unidad": "Unidad",
                    "precio_unit": 1500,
                    "subtotal": 3000,
                },
            ],
        },
    )
    assert sale_res.status_code == 201

    p1_stock = conn.execute("SELECT stock_actual FROM productos WHERE id = 1;").fetchone()[0]
    p2_stock = conn.execute("SELECT stock_actual FROM productos WHERE id = 2;").fetchone()[0]
    assert p1_stock == -3.0
    assert p2_stock == 0.0

    # Verificar que valorizado usa MAX(stock_actual, 0) -> producto 1 (-3) no resta capital
    st_list = client.get("/api/stock").json()
    p1_item = next(i for i in st_list["items"] if i["id"] == 1)
    assert p1_item["estado_stock"] == "sin_stock"
    assert p1_item["valorizado"] == 0.0
    # Solo producto 3 (5 * 50 = 250) aporta al capital valorizado
    assert st_list["resumen"]["valorizado_total"] == 250.0
    assert st_list["resumen"]["sin_stock_o_negativo"] == 1

    # Anular T-NEG-001 reintegra exactamente +5 -> vuelve a stock 2.0
    void_res = client.post("/api/sales/T-NEG-001/anular", json={"motivo": "Devolución cliente"})
    assert void_res.status_code == 200
    assert conn.execute("SELECT stock_actual FROM productos WHERE id = 1;").fetchone()[0] == 2.0

    # Segunda anulación idempotente no vuelve a sumar
    void_res2 = client.post("/api/sales/T-NEG-001/anular", json={"motivo": "Reintento"})
    assert void_res2.status_code == 200
    assert conn.execute("SELECT stock_actual FROM productos WHERE id = 1;").fetchone()[0] == 2.0


def test_4_recepcion_suma_stock_y_eliminacion_revierte(env_stock):
    """Recepción suma cantidad * unidades_por_bulto cuando sumar_stock=True, omite con False y delete revierte."""
    conn, client, _ = env_stock

    client.post(
        "/api/stock/config/bulk",
        json={
            "items": [
                {"producto_id": 1, "controla_stock": 1, "stock_inicial": 4, "stock_minimo": 2},
                {"producto_id": 2, "controla_stock": 1, "stock_inicial": 10, "stock_minimo": 5},
            ]
        },
    )

    rec_res = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-20",
            "preventista": "Coca Cola",
            "numero_comprobante": "FC-0001-9999",
            "total_final": 40000,
            "items": [
                {
                    "incluido": True,
                    "descripcion_comprobante": "Carton Marlboro x10",
                    "producto_id": 1,
                    "cantidad": 2,
                    "unidades_por_bulto": 10,
                    "importe_linea_raw": 30000,
                    "tipo_costo": "normal",
                    "actualizar_catalogo": False,
                    "sumar_stock": True,
                },
                {
                    "incluido": True,
                    "descripcion_comprobante": "Pack Coca x6",
                    "producto_id": 2,
                    "cantidad": 3,
                    "unidades_por_bulto": 6,
                    "importe_linea_raw": 10000,
                    "tipo_costo": "normal",
                    "actualizar_catalogo": False,
                    "sumar_stock": False,
                },
            ],
        },
    )
    assert rec_res.status_code == 201
    rec_body = rec_res.json()
    assert rec_body["productos_stock_actualizados"] == 1
    rec_id = rec_body["recepcion"]["id"]

    # Producto 1 sumó 2 * 10 = +20 (4 -> 24); producto 2 se omitió por sumar_stock=False (sigue 10)
    assert conn.execute("SELECT stock_actual FROM productos WHERE id = 1;").fetchone()[0] == 24.0
    assert conn.execute("SELECT stock_actual FROM productos WHERE id = 2;").fetchone()[0] == 10.0

    # Eliminar recepción revierte -20 en producto 1 (24 -> 4) y no toca producto 2
    del_res = client.delete(f"/api/receptions/{rec_id}")
    assert del_res.status_code == 200
    assert conn.execute("SELECT stock_actual FROM productos WHERE id = 1;").fetchone()[0] == 4.0
    assert conn.execute("SELECT stock_actual FROM productos WHERE id = 2;").fetchone()[0] == 10.0

    movs = client.get("/api/stock/1/movimientos").json()["movimientos"]
    tipos = [m["tipo"] for m in movs]
    assert "eliminacion_recepcion" in tipos
    assert "recepcion" in tipos


def test_5_conteo_fisico_ajuste_merma_y_kardex_jujuy(env_stock):
    """Prueba conteo físico, ajuste positivo/negativo, merma forzada negativa y kardex en hora Jujuy."""
    _, client, _ = env_stock

    client.post(
        "/api/stock/config/bulk",
        json={"items": [{"producto_id": 1, "controla_stock": 1, "stock_inicial": 10, "stock_minimo": 3}]},
    )

    # Conteo físico: 10 -> 14 (delta +4)
    c_res = client.post("/api/stock/1/conteo", json={"stock_fisico": 14, "motivo": "Conteo apertura"})
    assert c_res.status_code == 200
    assert c_res.json()["item"]["stock_actual"] == 14.0
    assert c_res.json()["movimiento"]["cantidad_delta"] == 4.0
    assert c_res.json()["movimiento"]["tipo"] == "conteo_fisico"

    # Ajuste manual positivo: 14 -> 17
    a_res = client.post(
        "/api/stock/1/ajuste",
        json={"cantidad_delta": 3, "tipo": "ajuste_manual", "motivo": "Hallazgo en depósito"},
    )
    assert a_res.status_code == 200
    assert a_res.json()["item"]["stock_actual"] == 17.0

    # Merma con número positivo enviado (5) DEBE forzar -5 -> 17 -> 12
    m_res = client.post(
        "/api/stock/1/ajuste",
        json={"cantidad_delta": 5, "tipo": "merma", "motivo": "Paquetes dañados"},
    )
    assert m_res.status_code == 200
    assert m_res.json()["item"]["stock_actual"] == 12.0
    assert m_res.json()["movimiento"]["cantidad_delta"] == -5.0
    assert m_res.json()["movimiento"]["tipo"] == "merma"

    # Kardex ordenado descendente con formato DD/MM/YYYY HH:MM:SS (hora Jujuy)
    k_res = client.get("/api/stock/1/movimientos?limit=50&offset=0")
    assert k_res.status_code == 200
    k_data = k_res.json()
    assert k_data["total"] == 4
    assert [m["tipo"] for m in k_data["movimientos"]] == [
        "merma",
        "ajuste_manual",
        "conteo_fisico",
        "stock_inicial",
    ]
    assert "/" in k_data["movimientos"][0]["fecha_hora_jujuy"]
    assert ":" in k_data["movimientos"][0]["fecha_hora_jujuy"]
