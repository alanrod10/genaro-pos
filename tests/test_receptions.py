"""Suite integral del módulo Recepción de Mercadería (Migración 018) en FastAPI + SQLite.

Cubre sin llamadas reales a red externa (Gemini API mockeada):
1. Migración 018, idempotencia y verificación de los 9 proveedor_aliases precargados.
2. Prorrateo exacto con casos reales:
   - Factura A con IVA al pie: 2 G SRL / Arcor ($3.721,15 -> $4.502,59).
   - Factura B con Percepción DGR + línea informativa $0 (PEDIDO AC DIGITAL):
     Salta Refrescos / Coca Cola ($48.918,07 -> $49.465,51).
3. Desglose de combo (Norte 004999 PROMO ULEV -> 12x Cerveza Norte 1L) y persistencia/recuperación
   automática desde producto_proveedor_codigos (tanto 1 producto como combo multi-producto).
4. Carga manual sin boleta (Vendedor Ambulante).
5. Sincronización de catálogo (Mig 016/017): activar=True por defecto, Normal limpia costo_promo,
   Promo conserva costo_normal y valida costo_promo < costo_normal con rollback atómico,
   creación inline de producto nuevo, detección de duplicado por (preventista, numero_comprobante),
   RBAC (403 cajero), 503 sin GEMINI_API_KEY, listado, detalle y borrado en cascada seguro.
"""

import base64
from pathlib import Path
import sqlite3
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from api.dependencies import AuthenticatedUser, get_current_user, get_db_connection
from api.main import app
from db.migrations_runner import ejecutar_migraciones
from db.readiness import comprobar_preparacion_esquema
from db.receptions import (
    ErrorExtraccionGemini,
    GEMINI_FLASH_MODELS,
    GEMINI_RETRYABLE_STATUS_CODES,
    calcular_prorrateo_items,
    llamar_gemini_extraccion,
)

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS_DIR = ROOT / "db/migrations"
SAMPLE_B64 = base64.b64encode(b"fake-invoice-image-bytes").decode("ascii")


def _crear_db_migrada() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute(
        """
        CREATE TABLE productos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            nombre TEXT NOT NULL COLLATE NOCASE,
            categoria TEXT NOT NULL DEFAULT 'Otro',
            proveedor TEXT NOT NULL DEFAULT 'General',
            unidad TEXT NOT NULL DEFAULT 'Unidad',
            costo REAL NOT NULL DEFAULT 0 CHECK (costo >= 0),
            precio_dia INTEGER NOT NULL CHECK (precio_dia >= 0),
            precio_noche INTEGER NOT NULL DEFAULT 0,
            activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
            fecha_actualizacion TEXT NOT NULL DEFAULT (datetime('now'))
        );
        """
    )
    ejecutar_migraciones(conn, directorio=MIGRATIONS_DIR)
    return conn


@pytest.fixture
def db_y_cliente():
    conn = _crear_db_migrada()
    app.dependency_overrides[get_db_connection] = lambda: conn
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
        username="alan", display_name="Alan", role="administrador"
    )
    with TestClient(app) as client:
        yield conn, client
    app.dependency_overrides.clear()
    conn.close()


def test_1_migracion_018_y_9_aliases_idempotente():
    """Verifica creación de las 4 tablas, readiness PREPARADO en v18 y los 9 aliases exactos."""
    conn = _crear_db_migrada()

    diag = comprobar_preparacion_esquema(conn)
    assert diag["status"] == "PREPARADO"
    assert diag["listo"] is True
    assert 18 in diag["versiones_aplicadas"]
    assert max(diag["versiones_aplicadas"]) >= 18

    aliases = conn.execute(
        "SELECT preventista_real, cuit, razon_social_patron, palabras_clave FROM proveedor_aliases ORDER BY id ASC;"
    ).fetchall()
    assert len(aliases) == 9
    esperados = {
        "Coca Cola",
        "Lays",
        "Vinería San Juan",
        "Arcor",
        "Manaos",
        "Norte",
        "7 Colores",
        "Talca",
        "Vinería Tonel",
    }
    assert {r[0] for r in aliases} == esperados

    # Re-ejecutar el SQL de migración 018 manualmente no debe duplicar ni Talca ni Vinería Tonel (cuit NULL)
    sql_018 = (MIGRATIONS_DIR / "018_recepcion_mercaderia.sql").read_text(encoding="utf-8")
    conn.executescript(sql_018)
    count_post = conn.execute("SELECT COUNT(*) FROM proveedor_aliases;").fetchone()[0]
    assert count_post == 9
    conn.close()


def test_2_prorrateo_factura_a_arcor_y_factura_b_salta_refrescos(db_y_cliente, monkeypatch):
    """Valida prorrateo exacto al centavo en los 2 casos reales: 2 G SRL (Factura A) y Salta Refrescos (Factura B + línea $0)."""
    conn, client = db_y_cliente
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key-only")

    # Caso 1: Factura A con IVA al pie — 2 G SRL / Arcor ($3.721,15 -> $4.502,59)
    mock_factura_a = {
        "emisor_razon_social": "2 G SRL DISTRIBUIDORA",
        "emisor_cuit": "30-71616531-7",
        "tipo_comprobante": "FACTURA A",
        "numero_comprobante": "0003-00012345",
        "condicion_pago": "CONTADO",
        "subtotal_items": 3721.15,
        "impuestos_percepciones": 781.44,
        "total_final": 4502.59,
        "observaciones_extraccion": "IVA 21% discriminado al pie",
        "items": [
            {
                "codigo_proveedor": "101",
                "descripcion": "TOKIN CHOCOLATE X 24",
                "cantidad": 1,
                "importe_linea": 2210.50,
                "es_informativo_cero": False,
            },
            {
                "codigo_proveedor": "102",
                "descripcion": "MISKY CARAMELOS BOLSA",
                "cantidad": 1,
                "importe_linea": 1510.65,
                "es_informativo_cero": False,
            },
        ],
    }

    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_factura_a):
        resp_a = client.post(
            "/api/receptions/extract/",
            json={"files": [{"mime_type": "image/jpeg", "data_base64": SAMPLE_B64}]},
        )

    assert resp_a.status_code == 200
    data_a = resp_a.json()
    assert data_a["preventista_sugerido"] == "Arcor"
    assert data_a["alias_criterio"] == "cuit"
    assert data_a["emisor_cuit"] == "30716165317"
    assert data_a["subtotal_items"] == 3721.15
    assert data_a["total_final"] == 4502.59
    assert data_a["diferencia_prorrateo"] == 781.44
    assert data_a["diferencia_matematica"] == 0.0
    suma_prorr_a = round(sum(i["importe_prorrateado"] for i in data_a["items"]), 2)
    assert suma_prorr_a == 4502.59

    # Caso 2: Factura B con Percepción DGR + línea informativa $0 — Salta Refrescos / Coca Cola ($48.918,07 -> $49.465,51)
    mock_factura_b = {
        "emisor_razon_social": "SALTA REFRESCOS S.A.",
        "emisor_cuit": "30-51840868-9",
        "tipo_comprobante": "FACTURA B",
        "numero_comprobante": "0015-00088991",
        "condicion_pago": "CONTADO",
        "subtotal_items": 48918.07,
        "impuestos_percepciones": 547.44,
        "total_final": 49465.51,
        "observaciones_extraccion": "Incluye percepción DGR Jujuy",
        "items": [
            {
                "codigo_proveedor": "9999",
                "descripcion": "PEDIDO AC DIGITAL",
                "cantidad": 1,
                "importe_linea": 0.0,
                "es_informativo_cero": True,
            },
            {
                "codigo_proveedor": "501",
                "descripcion": "COCA COLA 2.25L PACK X6",
                "cantidad": 2,
                "importe_linea": 25410.07,
                "es_informativo_cero": False,
            },
            {
                "codigo_proveedor": "502",
                "descripcion": "SPRITE 2.25L PACK X6",
                "cantidad": 1,
                "importe_linea": 12508.00,
                "es_informativo_cero": False,
            },
            {
                "codigo_proveedor": "503",
                "descripcion": "FANTA 1.5L PACK X6",
                "cantidad": 1,
                "importe_linea": 11000.00,
                "es_informativo_cero": False,
            },
        ],
    }

    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_factura_b):
        resp_b = client.post(
            "/api/receptions/extract",
            json={
                "files": [
                    {"mime_type": "image/jpeg", "data_base64": SAMPLE_B64, "filename": "hoja1.jpg"},
                    {"mime_type": "image/jpeg", "data_base64": SAMPLE_B64, "filename": "hoja2.jpg"},
                ]
            },
        )

    assert resp_b.status_code == 200
    data_b = resp_b.json()
    assert data_b["preventista_sugerido"] == "Coca Cola"
    assert data_b["subtotal_items"] == 48918.07
    assert data_b["total_final"] == 49465.51
    assert data_b["diferencia_prorrateo"] == 547.44

    # Línea informativa $0 llega destildada y con importe prorrateado 0
    info_line = data_b["items"][0]
    assert info_line["descripcion"] == "PEDIDO AC DIGITAL"
    assert info_line["es_informativo_cero"] is True
    assert info_line["incluido"] is False
    assert info_line["importe_prorrateado"] == 0.0
    assert info_line["costo_unitario_final"] == 0.0

    # Suma exacta al centavo de los 3 ítems activos == 49465.51
    activos_b = [i for i in data_b["items"] if i["incluido"]]
    assert len(activos_b) == 3
    assert round(sum(i["importe_prorrateado"] for i in activos_b), 2) == 49465.51

    # Verificar unidad pura de prorrateo con centavo difícil (3 tercios exactos -> $100.00)
    prorr_tercios = calcular_prorrateo_items(
        [
            {"descripcion": "A", "cantidad": 1, "unidades_por_bulto": 1, "importe_linea_raw": 10.0},
            {"descripcion": "B", "cantidad": 1, "unidades_por_bulto": 1, "importe_linea_raw": 20.0},
            {"descripcion": "C", "cantidad": 1, "unidades_por_bulto": 1, "importe_linea_raw": 10.0},
        ],
        total_final=100.0,
    )
    assert round(sum(i["importe_prorrateado"] for i in prorr_tercios["items"]), 2) == 100.0


def test_3_desglose_combo_promo_ulev_y_memoria_preventista(db_y_cliente, monkeypatch):
    """Desglosa PROMO ULEV (Norte 004999) en 12x Cerveza Norte 1L y verifica auto-vinculación en escaneo posterior."""
    conn, client = db_y_cliente
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key-only")

    # Crear producto real en catálogo
    res_p = client.post(
        "/api/catalog",
        json={
            "nombre": "Cerveza Norte 1L",
            "categoria": "Bebidas con Alcohol",
            "proveedor": "Vinería Tonel",
            "unidad": "Unidad",
            "costo_normal": 1400,
            "precio_venta": 2200,
        },
    )
    assert res_p.status_code == 201
    cerveza_id = res_p.json()["id_producto"]

    # Guardar recepción con desglose de PROMO ULEV (1 cajón x 12 unidades = $18.600 -> $1.550/u)
    res_save = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-03",
            "preventista": "Norte",
            "es_sin_boleta": False,
            "emisor_razon_social": "ZACARIAS PEJINAKIS S.A.",
            "emisor_cuit": "30652910234",
            "tipo_comprobante": "FACTURA B",
            "numero_comprobante": "0001-00055511",
            "total_final": 18600.0,
            "items": [
                {
                    "incluido": True,
                    "codigo_proveedor": "004999",
                    "descripcion_comprobante": "PROMO ULEV",
                    "producto_id": cerveza_id,
                    "es_desglose": True,
                    "grupo_desglose": "grp-ulev-1",
                    "cantidad_linea_original": 1,
                    "cantidad": 1,
                    "unidades_por_bulto": 12,
                    "importe_linea_raw": 18600.0,
                    "importe_prorrateado": 18600.0,
                    "tipo_costo": "normal",
                    "actualizar_catalogo": True,
                    "activar_como_actual": True,
                }
            ],
        },
    )
    assert res_save.status_code == 201
    saved = res_save.json()
    assert saved["costos_actualizados"] == 1
    assert saved["recepcion"]["items"][0]["costo_unitario_final"] == 1550
    assert saved["recepcion"]["items"][0]["es_desglose"] is True

    # Verificar que el producto ahora tiene a Norte como activo con costo $1550
    prod_post = client.get(f"/api/catalog/{cerveza_id}").json()
    assert prod_post["proveedor"] == "Norte"
    assert prod_post["costo"] == 1550

    # Verificar memoria guardada en producto_proveedor_codigos
    mem_row = conn.execute(
        "SELECT preventista, codigo_proveedor, producto_id, unidades_por_bulto, desglose_json FROM producto_proveedor_codigos WHERE preventista = 'Norte';"
    ).fetchone()
    assert mem_row is not None
    assert mem_row[1] == "004999"
    assert mem_row[2] == cerveza_id
    assert mem_row[3] == 12.0
    assert mem_row[4] is not None

    # Segundo escaneo del mismo comprobante/código: debe auto-vincular y advertir posible_duplicado
    mock_norte_2 = {
        "emisor_razon_social": "ZACARIAS PEJINAKIS S.A.",
        "emisor_cuit": "30652910234",
        "tipo_comprobante": "FACTURA B",
        "numero_comprobante": "0001-00055511",
        "subtotal_items": 19200.0,
        "impuestos_percepciones": 0.0,
        "total_final": 19200.0,
        "items": [
            {
                "codigo_proveedor": "004999",
                "descripcion": "PROMO ULEV",
                "cantidad": 1,
                "importe_linea": 19200.0,
                "es_informativo_cero": False,
            }
        ],
    }
    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_norte_2):
        res_ext2 = client.post(
            "/api/receptions/extract",
            json={"files": [{"mime_type": "image/jpeg", "data_base64": SAMPLE_B64}]},
        )
    assert res_ext2.status_code == 200
    ext2 = res_ext2.json()
    assert ext2["preventista_sugerido"] == "Norte"
    assert ext2["posible_duplicado"] is True
    assert ext2["recepcion_duplicada_id"] == saved["recepcion"]["id"]
    item0 = ext2["items"][0]
    assert item0["vinculo_memorizado"] is True
    assert item0["producto_id"] == cerveza_id
    assert item0["unidades_por_bulto"] == 12.0
    assert item0["costo_unitario_final"] == 1600  # 19200 / 12


def test_4_carga_manual_sin_boleta_preventista_elegible(db_y_cliente):
    """Carga manual sin boleta respeta cualquier preventista elegido (ej. Panadería), actualiza catálogo/stock sin guardar alias/códigos y rechaza preventista vacío."""
    conn, client = db_y_cliente

    # Rechaza preventista vacío o solo espacios con HTTP 400
    res_empty = client.post(
        "/api/receptions/",
        json={
            "fecha_recepcion": "2026-12-03",
            "preventista": "   ",
            "es_sin_boleta": True,
            "total_final": 12000,
            "items": [
                {
                    "incluido": True,
                    "descripcion_comprobante": "Pan francés kg",
                    "cantidad": 4,
                    "unidades_por_bulto": 1,
                    "importe_linea_raw": 12000,
                    "tipo_costo": "normal",
                    "actualizar_catalogo": False,
                }
            ],
        },
    )
    assert res_empty.status_code == 400

    # Crear producto controlado de stock para verificar sincronización con preventista "Panadería"
    p_pan = client.post(
        "/api/catalog",
        json={
            "nombre": "Tortilla Jujeña Unidad",
            "categoria": "Panadería",
            "proveedor": "General",
            "unidad": "Unidad",
            "costo_normal": 180,
            "precio_venta": 300,
        },
    ).json()
    pan_id = p_pan["id_producto"]
    client.post(
        "/api/stock/config/bulk",
        json=[{"producto_id": pan_id, "controla_stock": 1, "stock_inicial": 5, "stock_minimo": 10}],
    )

    # Guardar recepción manual con preventista = "Panadería" (NO debe sobrescribirse por "Vendedor Ambulante")
    res = client.post(
        "/api/receptions/",
        json={
            "fecha_recepcion": "2026-12-03",
            "preventista": "Panadería",
            "es_sin_boleta": True,
            "condicion_pago": "Efectivo",
            "total_final": 12000,
            "observaciones": "Entrega diaria mañana",
            "items": [
                {
                    "incluido": True,
                    "codigo_proveedor": "PAN-01",
                    "descripcion_comprobante": "Tortilla x docena",
                    "producto_id": pan_id,
                    "cantidad": 5,
                    "unidades_por_bulto": 12,
                    "importe_linea_raw": 12000,
                    "tipo_costo": "normal",
                    "precio_venta": 350,
                    "actualizar_catalogo": True,
                    "activar_como_actual": True,
                    "sumar_stock": True,
                }
            ],
        },
    )
    assert res.status_code == 201
    data = res.json()
    assert data["recepcion"]["preventista"] == "Panadería"
    assert data["recepcion"]["es_sin_boleta"] is True
    assert data["recepcion"]["observaciones"] == "Entrega diaria mañana"
    assert data["recepcion"]["items"][0]["costo_unitario_final"] == 200
    assert data["recepcion"]["items"][0]["actualizo_catalogo"] is True

    # Verifica actualización de proveedor activo, costo, PVP y stock, pero 0 memoria de códigos de boleta
    pan_after = client.get(f"/api/catalog/{pan_id}").json()
    assert pan_after["proveedor"] == "Panadería"
    assert pan_after["costo"] == 200
    assert pan_after["precio_venta"] == 350
    mem_cnt = conn.execute(
        "SELECT COUNT(*) FROM producto_proveedor_codigos WHERE LOWER(preventista) = 'panadería';"
    ).fetchone()[0]
    assert mem_cnt == 0


def test_5_sincronizacion_catalogo_normal_promo_inline_y_rollback(db_y_cliente):
    """Verifica activar=True por defecto, Normal limpia promo, Promo valida < normal con rollback, y alta inline."""
    conn, client = db_y_cliente

    # Producto con promo previa activa ($1500 normal, $1100 promo)
    p1 = client.post(
        "/api/catalog",
        json={
            "nombre": "Coca Cola 1.5L",
            "categoria": "Bebidas e Infusiones",
            "proveedor": "Yaguar",
            "unidad": "Unidad",
            "costo_normal": 1500,
            "costo_promo": 1100,
            "precio_venta": 2200,
        },
    ).json()
    pid1 = p1["id_producto"]

    # Producto 2 sin promo ($1000 normal)
    p2 = client.post(
        "/api/catalog",
        json={
            "nombre": "Papas Lays 85g",
            "categoria": "Snacks y Salados",
            "proveedor": "Lays",
            "unidad": "Unidad",
            "costo_normal": 1000,
            "precio_venta": 1600,
        },
    ).json()
    pid2 = p2["id_producto"]

    # 1. Validación Promo inválida (costo_promo 1200 >= costo_normal 1000) -> 400 y ROLLBACK total
    res_bad = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-03",
            "preventista": "Lays",
            "total_final": 12000,
            "items": [
                {
                    "descripcion_comprobante": "LAYS 85G PROMO ERRONEA",
                    "producto_id": pid2,
                    "cantidad": 10,
                    "unidades_por_bulto": 1,
                    "importe_linea_raw": 12000,
                    "tipo_costo": "promo",
                    "actualizar_catalogo": True,
                }
            ],
        },
    )
    assert res_bad.status_code == 400
    assert conn.execute("SELECT COUNT(*) FROM compras_recepciones;").fetchone()[0] == 0

    # 2. Recepción válida:
    # - Ítem 1 (Normal): sobre pid1 desde Coca Cola -> activa Coca Cola (default activar=True) y LIMPIA costo_promo = None
    # - Ítem 2 (Promo): sobre pid2 a $850 (< $1000 normal existente) -> conserva costo_normal = 1000 y guarda costo_promo = 850
    # - Ítem 3 (Crear nuevo inline): "Agua Bonaqua 500ml" a $420 normal, PVP $900
    res_ok = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-03",
            "preventista": "Coca Cola",
            "numero_comprobante": "0001-00099901",
            "total_final": 27400,
            "items": [
                {
                    "descripcion_comprobante": "COCA 1.5L PACK X6",
                    "producto_id": pid1,
                    "cantidad": 2,
                    "unidades_por_bulto": 6,
                    "importe_linea_raw": 16800,  # 16800 / 12 = 1400 normal
                    "importe_prorrateado": 16800,
                    "tipo_costo": "normal",
                    "actualizar_catalogo": True,
                    # activar_como_actual omitido -> default True
                },
                {
                    "descripcion_comprobante": "LAYS PROMO",
                    "producto_id": pid2,
                    "cantidad": 10,
                    "unidades_por_bulto": 1,
                    "importe_linea_raw": 8500,  # 850 promo < 1000 normal
                    "importe_prorrateado": 8500,
                    "tipo_costo": "promo",
                    "actualizar_catalogo": True,
                },
                {
                    "descripcion_comprobante": "BONAQUA 500ML X5",
                    "crear_producto_nuevo": {
                        "nombre": "Agua Bonaqua 500ml",
                        "categoria": "Bebidas e Infusiones",
                        "unidad": "Unidad",
                        "precio_venta": 900,
                    },
                    "cantidad": 1,
                    "unidades_por_bulto": 5,
                    "importe_linea_raw": 2100,  # 2100 / 5 = 420
                    "importe_prorrateado": 2100,
                    "tipo_costo": "normal",
                },
            ],
        },
    )
    assert res_ok.status_code == 201
    out = res_ok.json()
    assert out["costos_actualizados"] == 2
    assert out["productos_creados"] == 1

    # Verificar pid1: proveedor activo cambió a Coca Cola, costo_normal=1400, costo_promo=None (limpia promo vieja)
    p1_after = client.get(f"/api/catalog/{pid1}").json()
    assert p1_after["proveedor"] == "Coca Cola"
    assert p1_after["costo"] == 1400
    assert p1_after["costo_normal"] == 1400
    assert p1_after["costo_promo"] is None

    # Verificar pid2: costo_normal conservado en 1000, costo_promo = 850, costo efectivo = 850
    p2_after = client.get(f"/api/catalog/{pid2}").json()
    assert p2_after["costo_normal"] == 1000
    assert p2_after["costo_promo"] == 850
    assert p2_after["costo"] == 850

    # Verificar producto nuevo creado
    cat_all = client.get("/api/catalog?include_inactive=true").json()["productos"]
    bonaqua = next((p for p in cat_all if p["nombre"] == "Agua Bonaqua 500ml"), None)
    assert bonaqua is not None
    assert bonaqua["costo"] == 420
    assert bonaqua["precio_venta"] == 900
    assert bonaqua["proveedor"] == "Coca Cola"

    # GET list, GET detail y DELETE en cascada sin tocar productos
    rec_id = out["recepcion"]["id"]
    list_res = client.get("/api/receptions?preventista=Coca+Cola")
    assert list_res.status_code == 200
    assert list_res.json()["total"] == 1

    det_res = client.get(f"/api/receptions/{rec_id}")
    assert det_res.status_code == 200
    assert len(det_res.json()["items"]) == 3

    del_res = client.delete(f"/api/receptions/{rec_id}/")
    assert del_res.status_code == 200
    assert client.get(f"/api/receptions/{rec_id}").status_code == 404
    assert conn.execute("SELECT COUNT(*) FROM compras_recepciones_items;").fetchone()[0] == 0
    # Los productos siguen intactos
    assert client.get(f"/api/catalog/{pid1}").status_code == 200


def test_6_rbac_cajero_403_y_sin_gemini_key_503(db_y_cliente, monkeypatch):
    """Verifica 503 si falta GEMINI_API_KEY y 403 si el usuario tiene rol cajero."""
    conn, client = db_y_cliente
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    # Sin GEMINI_API_KEY -> 503 con mensaje claro
    res_503 = client.post(
        "/api/receptions/extract",
        json={"files": [{"mime_type": "image/jpeg", "data_base64": SAMPLE_B64}]},
    )
    assert res_503.status_code == 503
    assert "GEMINI_API_KEY" in res_503.json()["detail"]

    # Más de 6 archivos -> 400
    res_400 = client.post(
        "/api/receptions/extract",
        json={"files": [{"mime_type": "image/jpeg", "data_base64": SAMPLE_B64}] * 7},
    )
    assert res_400.status_code == 400

    # Rol cajero -> 403 en todos los endpoints de recepciones
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
        username="cajero1", display_name="Cajero", role="cajero"
    )
    assert client.get("/api/receptions").status_code == 403
    assert (
        client.post(
            "/api/receptions/extract",
            json={"files": [{"mime_type": "image/jpeg", "data_base64": SAMPLE_B64}]},
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/receptions",
            json={"es_sin_boleta": True, "total_final": 100, "items": []},
        ).status_code
        == 403
    )


def test_7_gemini_fallback_404_y_error_message_sanitizado():
    """Verifica orden limpio de modelos, thinkingBudget=0, salto directo ante HTTP 404 y sanitización de API key."""
    assert GEMINI_FLASH_MODELS == (
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.6-flash",
    )

    class FakeResp:
        def __init__(self, status_code: int, payload: dict):
            self.status_code = status_code
            self._payload = payload
            self.text = str(payload)

        def json(self):
            return self._payload

    urls_llamadas = []
    bodies_enviados = []

    def fake_post_fallback(url, headers=None, json=None, timeout=None):
        urls_llamadas.append(url)
        bodies_enviados.append(json)
        assert timeout == 30.0
        if len(urls_llamadas) == 1:
            return FakeResp(
                404,
                {"error": {"code": 404, "message": "models/gemini-3.5-flash-lite is not found"}},
            )
        return FakeResp(
            200,
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"thought": True, "text": "Razonamiento interno"},
                                {
                                    "text": '{"subtotal_items": 1000, "impuestos_percepciones": 0, "total_final": 1000, "items": []}'
                                },
                            ]
                        }
                    }
                ]
            },
        )

    with patch("db.receptions.httpx.post", side_effect=fake_post_fallback):
        res = llamar_gemini_extraccion(
            [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}],
            api_key="AIzaSySuperSecretKey1234567890",
            retry_backoff_seconds=0.0,
        )

    # Ante 404 salta directo al segundo modelo sin reintentar el primero; nunca envía thinkingConfig ni temperature
    assert len(urls_llamadas) == 2
    assert "gemini-3.5-flash-lite:generateContent" in urls_llamadas[0]
    assert "gemini-3.8-flash:generateContent" in urls_llamadas[1]
    assert "temperature" not in bodies_enviados[0]["generationConfig"]
    assert "thinkingConfig" not in bodies_enviados[0]["generationConfig"]
    assert "responseSchema" in bodies_enviados[0]["generationConfig"]
    assert res["total_final"] == 1000

    # Ante HTTP 400 genérico (no API key), reintenta una vez el mismo modelo sin responseSchema
    urls_400_ns = []
    bodies_400_ns = []

    def fake_post_400_generic(url, headers=None, json=None, timeout=None):
        urls_400_ns.append(url)
        bodies_400_ns.append(json)
        if len(urls_400_ns) == 1:
            return FakeResp(
                400,
                {"error": {"code": 400, "message": "Request contains an invalid argument."}},
            )
        return FakeResp(
            200,
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": '{"subtotal_items": 2000, "impuestos_percepciones": 0, "total_final": 2000, "items": []}'
                                }
                            ]
                        }
                    }
                ]
            },
        )

    with patch("db.receptions.httpx.post", side_effect=fake_post_400_generic):
        res_ns = llamar_gemini_extraccion(
            [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}],
            api_key="AIzaSySuperSecretKey1234567890",
            retry_backoff_seconds=0.0,
        )
    assert len(urls_400_ns) == 2
    assert urls_400_ns[0] == urls_400_ns[1]
    assert "responseSchema" in bodies_400_ns[0]["generationConfig"]
    assert "responseSchema" not in bodies_400_ns[1]["generationConfig"]
    assert bodies_400_ns[1]["generationConfig"]["responseMimeType"] == "application/json"
    assert "thinkingConfig" not in bodies_400_ns[1]["generationConfig"]
    assert res_ns["total_final"] == 2000

    # Error HTTP 400 de API key inválida sale de inmediato (1 llamada), incluye error.details y redacta la clave
    secret_key = "AIzaSySecretKeyNeverLeak999999"
    urls_400_key = []

    def fake_post_400(url, headers=None, json=None, timeout=None):
        urls_400_key.append(url)
        return FakeResp(
            400,
            {
                "error": {
                    "code": 400,
                    "message": f"API key not valid ({secret_key}). Please pass a valid API key.",
                    "details": [{"reason": "API_KEY_INVALID"}],
                }
            },
        )

    with patch("db.receptions.httpx.post", side_effect=fake_post_400):
        with pytest.raises(ErrorExtraccionGemini) as exc_info:
            llamar_gemini_extraccion(
                [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}],
                api_key=secret_key,
                retry_backoff_seconds=0.0,
            )

    assert len(urls_400_key) == 1
    msg_err = str(exc_info.value)
    assert "HTTP 400" in msg_err
    assert "API key not valid" in msg_err
    assert "API_KEY_INVALID" in msg_err
    assert secret_key not in msg_err
    assert "[REDACTED]" in msg_err


def test_8_gemini_retry_corto_503_mismo_modelo_y_fallback_al_siguiente():
    """Verifica hasta 2 intentos por modelo ante 503 (backoff 1.5s) y salto al siguiente modelo si persiste."""
    assert GEMINI_RETRYABLE_STATUS_CODES == {404, 429, 500, 502, 503, 504}

    class FakeResp:
        def __init__(self, status_code: int, payload: dict):
            self.status_code = status_code
            self._payload = payload
            self.text = str(payload)

        def json(self):
            return self._payload

    # Caso A: 503 transitorio en intento 1 de gemini-3.5-flash-lite -> recupera en intento 2 tras sleep(1.5)
    urls_retry_ok = []
    sleeps = []

    def fake_post_503_once(url, headers=None, json=None, timeout=None):
        urls_retry_ok.append(url)
        if len(urls_retry_ok) == 1:
            return FakeResp(
                503,
                {"error": {"code": 503, "message": "This model is currently experiencing high demand."}},
            )
        return FakeResp(
            200,
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": '{"subtotal_items": 3100, "impuestos_percepciones": 0, "total_final": 3100, "items": []}'
                                }
                            ]
                        }
                    }
                ]
            },
        )

    with (
        patch("db.receptions.httpx.post", side_effect=fake_post_503_once),
        patch("db.receptions.time.sleep", side_effect=lambda s: sleeps.append(s)),
    ):
        res_a = llamar_gemini_extraccion(
            [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}],
            api_key="AIzaSyTestKey503Once123456",
        )

    assert len(urls_retry_ok) == 2
    assert "gemini-3.5-flash-lite:generateContent" in urls_retry_ok[0]
    assert "gemini-3.5-flash-lite:generateContent" in urls_retry_ok[1]
    assert sleeps == [1.5]
    assert res_a["total_final"] == 3100

    # Caso B: 503 en ambos intentos de gemini-3.5-flash-lite -> salta a gemini-3.8-flash y completa
    urls_503 = []

    def fake_post_503_twice_then_200(url, headers=None, json=None, timeout=None):
        urls_503.append(url)
        if len(urls_503) <= 2:
            return FakeResp(
                503,
                {
                    "error": {
                        "code": 503,
                        "message": "This model is currently experiencing high demand. Please try again later.",
                    }
                },
            )
        return FakeResp(
            200,
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": '{"subtotal_items": 4500, "impuestos_percepciones": 0, "total_final": 4500, "items": [{"descripcion": "SECCO POMELO 3L", "cantidad": 1, "importe_linea": 4500, "es_informativo_cero": false}]}'
                                }
                            ]
                        }
                    }
                ]
            },
        )

    with patch("db.receptions.httpx.post", side_effect=fake_post_503_twice_then_200):
        res = llamar_gemini_extraccion(
            [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}],
            api_key="AIzaSyTestKey503Fallback12345",
            retry_backoff_seconds=0.0,
        )

    assert len(urls_503) == 3
    assert "gemini-3.5-flash-lite:generateContent" in urls_503[0]
    assert "gemini-3.5-flash-lite:generateContent" in urls_503[1]
    assert "gemini-3.8-flash:generateContent" in urls_503[2]
    assert res["total_final"] == 4500
    assert res["items"][0]["descripcion"] == "SECCO POMELO 3L"

    # Error de autenticación (401/403) NO hace fallback: corta en la primera llamada
    urls_401 = []

    def fake_post_401(url, headers=None, json=None, timeout=None):
        urls_401.append(url)
        return FakeResp(401, {"error": {"code": 401, "message": "Unauthenticated"}})

    with patch("db.receptions.httpx.post", side_effect=fake_post_401):
        with pytest.raises(ErrorExtraccionGemini) as exc_401:
            llamar_gemini_extraccion(
                [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}],
                api_key="AIzaSyInvalidKey401000000000",
                retry_backoff_seconds=0.0,
            )
    assert len(urls_401) == 1
    assert "HTTP 401" in str(exc_401.value)


def test_9_alias_preventista_post_aliases_upsert_y_reextraccion(db_y_cliente, monkeypatch):
    """Verifica GET/POST /api/receptions/aliases, upsert de corrección en POST /api/receptions y alias_encontrado."""
    conn, client = db_y_cliente
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key-only")

    # 1. GET /api/receptions/aliases lista los 9 precargados
    res_list = client.get("/api/receptions/aliases/")
    assert res_list.status_code == 200
    assert len(res_list.json()["aliases"]) == 9

    # 2. Primera extracción de DISTRIBUIDORA DON PEDRO S.R.L. -> alias_encontrado = False
    mock_don_pedro = {
        "emisor_razon_social": "DISTRIBUIDORA DON PEDRO S.R.L.",
        "emisor_cuit": "30-70965418-3",
        "tipo_comprobante": "FACTURA B",
        "numero_comprobante": "0002-00019999",
        "condicion_pago": "CONTADO",
        "subtotal_items": 30000.0,
        "impuestos_percepciones": 0.0,
        "total_final": 30000.0,
        "items": [
            {
                "codigo_proveedor": "200090",
                "descripcion": "SECCO POMELO 1500X6",
                "cantidad": 4,
                "importe_linea": 30000.0,
                "es_informativo_cero": False,
            }
        ],
    }

    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_don_pedro):
        ext1 = client.post(
            "/api/receptions/extract",
            json={"files": [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}]},
        ).json()

    assert ext1["alias_encontrado"] is False
    assert ext1["preventista_sugerido"] == "DISTRIBUIDORA DON PEDRO S.R.L."
    assert ext1["emisor_cuit"] == "30709654183"

    # 3. Guardar recepción inicial con nombre crudo (simula alias viejo) y luego corregirlo a "Secco"
    res_save_old = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-03",
            "preventista": "DISTRIBUIDORA DON PEDRO S.R.L.",
            "emisor_razon_social": "DISTRIBUIDORA DON PEDRO S.R.L.",
            "emisor_cuit": "30-70965418-3",
            "total_final": 30000.0,
            "recordar_alias": True,
            "items": [
                {
                    "descripcion_comprobante": "SECCO POMELO 1500X6",
                    "cantidad": 4,
                    "unidades_por_bulto": 6,
                    "importe_linea_raw": 30000.0,
                    "actualizar_catalogo": False,
                }
            ],
        },
    )
    assert res_save_old.status_code == 201

    # 4. POST /api/receptions/aliases actualiza limpiamente el mismo CUIT a "Secco" sin duplicar filas
    res_alias = client.post(
        "/api/receptions/aliases",
        json={
            "preventista_real": "Secco",
            "cuit": "30-70965418-3",
            "razon_social_patron": "DISTRIBUIDORA DON PEDRO S.R.L.",
        },
    )
    assert res_alias.status_code == 200
    assert res_alias.json()["alias"]["preventista_real"] == "Secco"
    assert res_alias.json()["alias"]["cuit"] == "30709654183"

    cnt_cuit = conn.execute(
        "SELECT COUNT(*) FROM proveedor_aliases WHERE cuit = '30709654183';"
    ).fetchone()[0]
    assert cnt_cuit == 1

    # 5. Segunda extracción reconoce automáticamente "Secco" con alias_encontrado = True
    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_don_pedro):
        ext2 = client.post(
            "/api/receptions/extract",
            json={"files": [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}]},
        ).json()

    assert ext2["alias_encontrado"] is True
    assert ext2["alias_criterio"] == "cuit"
    assert ext2["preventista_sugerido"] == "Secco"


def test_10_pvp_manual_fechas_presentaciones_bonafide_memoria_y_validaciones(db_y_cliente, monkeypatch):
    """Verifica PVP manual + regla fecha_precio_actualizado, caso real Bonafide (#121 y #122),
    SUM(importe_prorrateado) sin duplicación, memoria presentaciones_sugeridas resiliente a borrados
    y validación atómica previa ante duplicados o PVP <= 0.
    """
    conn, client = db_y_cliente
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key-only")

    fecha_previa_122 = "2026-10-01T12:00:00Z"
    conn.execute(
        """
        INSERT INTO productos (
            id, nombre, categoria, proveedor, unidad,
            costo, costo_normal, costo_promo, precio_dia, precio_noche,
            activo, fecha_costo_actualizado, fecha_precio_actualizado
        )
        VALUES
            (121, 'Caja X 18 Saquitos Bonafide Sensaciones', 'Bebidas e Infusiones', 'General', 'Unidad',
             3500, 3500, NULL, 5000, 5000, 1, '2026-09-15T10:00:00Z', NULL),
            (122, 'Saquito Café Bonafide Unidad', 'Bebidas e Infusiones', 'General', 'Unidad',
             200, 200, NULL, 300, 300, 1, '2026-09-15T10:00:00Z', ?);
        """,
        (fecha_previa_122,),
    )
    conn.commit()

    # 1. Guardar recepción Condar Café Bonafide ($3.900, Cant=1):
    #    - Principal #121: ÷1 -> $3.900, PVP $5.000 -> $5.200 (cambia -> actualiza fecha_precio_actualizado)
    #    - Presentación #122: ÷18 -> $216,67, PVP $300 -> $300 (sin cambio -> NO toca fecha_precio_actualizado)
    res_save = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-06",
            "preventista": "Condar",
            "emisor_razon_social": "CONDAR DISTRIBUCIONES S.A.",
            "emisor_cuit": "30-71122334-5",
            "tipo_comprobante": "FACTURA B",
            "numero_comprobante": "0003-00088100",
            "condicion_pago": "Efectivo",
            "total_final": 3900.0,
            "recordar_alias": True,
            "items": [
                {
                    "incluido": True,
                    "codigo_proveedor": "4001",
                    "descripcion_comprobante": "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
                    "producto_id": 121,
                    "cantidad": 1,
                    "unidades_por_bulto": 1,
                    "importe_linea_raw": 3900.0,
                    "tipo_costo": "normal",
                    "precio_venta": 5200.0,
                    "actualizar_catalogo": True,
                    "activar_preventista": True,
                    "presentaciones": [
                        {
                            "producto_id": 122,
                            "unidades_por_bulto": 18,
                            "costo_unitario_final": 216.67,
                            "tipo_costo": "normal",
                            "precio_venta": 300.0,
                            "actualizar_catalogo": True,
                            "activar_preventista": True,
                        }
                    ],
                }
            ],
        },
    )
    assert res_save.status_code == 201, res_save.text
    body_save = res_save.json()
    assert body_save["productos_actualizados"] == 2
    assert body_save["costos_actualizados"] == 2
    assert body_save["precios_venta_actualizados"] == 1
    assert body_save["items_guardados"] == 2

    rec_id = body_save["recepcion"]["id"]
    assert body_save["recepcion"]["total_final"] == 3900.0

    # Verificar integridad contable en compras_recepciones y compras_recepciones_items
    row_rec = conn.execute(
        "SELECT total_final FROM compras_recepciones WHERE id = ?;", (rec_id,)
    ).fetchone()
    assert float(row_rec[0]) == 3900.0

    sum_prorr = conn.execute(
        "SELECT ROUND(SUM(importe_prorrateado), 2), ROUND(SUM(importe_linea_raw), 2) "
        "FROM compras_recepciones_items WHERE recepcion_id = ?;",
        (rec_id,),
    ).fetchone()
    assert float(sum_prorr[0]) == 3900.0
    assert float(sum_prorr[1]) == 3900.0

    items_out = body_save["recepcion"]["items"]
    assert len(items_out) == 2
    assert items_out[0]["producto_id"] == 121
    assert items_out[0]["es_desglose"] is False
    assert items_out[0]["importe_prorrateado"] == 3900.0
    assert items_out[0]["costo_unitario_final"] == 3900.0

    assert items_out[1]["producto_id"] == 122
    assert items_out[1]["es_desglose"] == 2
    assert items_out[1]["importe_linea_raw"] == 0.0
    assert items_out[1]["importe_prorrateado"] == 0.0
    assert items_out[1]["unidades_por_bulto"] == 18.0
    assert items_out[1]["costo_unitario_final"] == 216.67

    # Verificar costos, PVPs y regla estricta de fecha_precio_actualizado en productos y producto_proveedores
    p121 = conn.execute(
        "SELECT costo, precio_dia, proveedor, fecha_precio_actualizado FROM productos WHERE id = 121;"
    ).fetchone()
    assert float(p121[0]) == 3900.0
    assert float(p121[1]) == 5200.0
    assert p121[2] == "Condar"
    assert p121[3] is not None  # PVP cambió (5000 -> 5200): actualizó fecha_precio_actualizado

    p122 = conn.execute(
        "SELECT costo, precio_dia, proveedor, fecha_precio_actualizado FROM productos WHERE id = 122;"
    ).fetchone()
    assert float(p122[0]) == 216.67
    assert float(p122[1]) == 300.0
    assert p122[2] == "Condar"
    assert p122[3] == fecha_previa_122  # PVP NO cambió (300 -> 300): fecha_precio_actualizado intacta

    pp122 = conn.execute(
        "SELECT costo, costo_normal FROM producto_proveedores WHERE producto_id = 122 AND proveedor = 'Condar';"
    ).fetchone()
    assert pp122 is not None
    assert float(pp122[0]) == 216.67
    assert float(pp122[1]) == 216.67

    # 2. Segunda extracción del código 4001 devuelve #121 + presentaciones_sugeridas con #122 (÷18)
    mock_condar = {
        "emisor_razon_social": "CONDAR DISTRIBUCIONES S.A.",
        "emisor_cuit": "30-71122334-5",
        "tipo_comprobante": "FACTURA B",
        "numero_comprobante": "0003-00088101",
        "condicion_pago": "CONTADO",
        "subtotal_items": 3900.0,
        "impuestos_percepciones": 0.0,
        "total_final": 3900.0,
        "items": [
            {
                "codigo_proveedor": "4001",
                "descripcion": "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
                "cantidad": 1,
                "importe_linea": 3900.0,
                "es_informativo_cero": False,
            }
        ],
    }

    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_condar):
        ext_bonafide = client.post(
            "/api/receptions/extract",
            json={"files": [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}]},
        )
    assert ext_bonafide.status_code == 200
    it_ext = ext_bonafide.json()["items"][0]
    assert it_ext["producto_id"] == 121
    assert it_ext["unidades_por_bulto"] == 1.0
    assert it_ext["vinculo_memorizado"] is True
    assert len(it_ext["presentaciones_sugeridas"]) == 1
    ps0 = it_ext["presentaciones_sugeridas"][0]
    assert ps0["producto_id"] == 122
    assert ps0["unidades_por_bulto"] == 18.0
    assert ps0["costo_unitario_final"] == 216.67
    assert ps0["precio_venta_actual"] == 300.0

    # Si además hubiera un ID eliminado en desglose_json (o se elimina #122), extract NO rompe
    conn.execute(
        """
        UPDATE producto_proveedor_codigos
        SET desglose_json = '{"tipo":"presentaciones","items":[{"producto_id":999999,"unidades_por_bulto":6,"tipo_costo":"normal"},{"producto_id":122,"unidades_por_bulto":18,"tipo_costo":"normal"}]}'
        WHERE codigo_proveedor = '4001';
        """
    )
    conn.commit()

    with patch("db.receptions.llamar_gemini_extraccion", return_value=mock_condar):
        ext_resiliente = client.post(
            "/api/receptions/extract",
            json={"files": [{"mime_type": "application/pdf", "data_base64": SAMPLE_B64}]},
        )
    assert ext_resiliente.status_code == 200
    pres_resilientes = ext_resiliente.json()["items"][0]["presentaciones_sugeridas"]
    assert len(pres_resilientes) == 1
    assert pres_resilientes[0]["producto_id"] == 122

    # 3. Validaciones atómicas: duplicado de producto_id en misma tarjeta y PVP <= 0 no dejan escrituras a medias
    count_recs_antes = conn.execute("SELECT COUNT(*) FROM compras_recepciones;").fetchone()[0]

    res_dup = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-06",
            "preventista": "Condar",
            "total_final": 4200.0,
            "items": [
                {
                    "descripcion_comprobante": "CAFE BONAFIDE",
                    "producto_id": 121,
                    "cantidad": 1,
                    "unidades_por_bulto": 1,
                    "importe_linea_raw": 4200.0,
                    "precio_venta": 5500.0,
                    "actualizar_catalogo": True,
                    "presentaciones": [
                        {
                            "producto_id": 121,
                            "unidades_por_bulto": 18,
                            "precio_venta": 350.0,
                            "actualizar_catalogo": True,
                        }
                    ],
                }
            ],
        },
    )
    assert res_dup.status_code == 400
    assert "duplicado" in res_dup.json()["detail"].lower()

    res_pvp_cero = client.post(
        "/api/receptions",
        json={
            "fecha_recepcion": "2026-12-06",
            "preventista": "Condar",
            "total_final": 4200.0,
            "items": [
                {
                    "descripcion_comprobante": "CAFE BONAFIDE",
                    "producto_id": 121,
                    "cantidad": 1,
                    "unidades_por_bulto": 1,
                    "importe_linea_raw": 4200.0,
                    "precio_venta": 5500.0,
                    "actualizar_catalogo": True,
                    "presentaciones": [
                        {
                            "producto_id": 122,
                            "unidades_por_bulto": 18,
                            "precio_venta": 0,
                            "actualizar_catalogo": True,
                        }
                    ],
                }
            ],
        },
    )
    assert res_pvp_cero.status_code == 400
    assert "precio de venta" in res_pvp_cero.json()["detail"].lower()

    # Verificar que ni compras_recepciones ni el producto #121 sufrieron cambios parciales
    count_recs_despues = conn.execute("SELECT COUNT(*) FROM compras_recepciones;").fetchone()[0]
    assert count_recs_despues == count_recs_antes
    p121_intacto = conn.execute("SELECT costo, precio_dia FROM productos WHERE id = 121;").fetchone()
    assert float(p121_intacto[0]) == 3900.0
    assert float(p121_intacto[1]) == 5200.0


def test_11_resumen_gastos_por_medio_pago_en_listado_recepciones(db_y_cliente):
    """Verifica resumen agregado en GET /api/receptions sobre universo filtrado sin LIMIT (Efectivo, Contado, Transferencia, Mixto con desglose y Otros)."""
    conn, client = db_y_cliente

    muestras = [
        # Fuera de rango de fechas (no debe entrar al filtrar desde 2026-12-10)
        ("2026-12-01", "Coca Cola", "Efectivo", 99999.0, "Fuera de rango"),
        # Dentro del rango 2026-12-10 .. 2026-12-20
        ("2026-12-10", "Panadería", "Efectivo", 50000.0, "Pan mañana"),
        ("2026-12-11", "Coca Cola", "CONTADO", 30000.0, "Bebidas contado"),
        ("2026-12-12", "Arcor", "Transferencia", 63494.85, "Golosinas MP"),
        ("2026-12-13", "Lays", "Transf. Bancaria", 40000.0, "Snacks banco"),
        (
            "2026-12-14",
            "Secco",
            "Mixto (Efectivo $20.000 + Transf. $10.000)",
            30000.0,
            "Gaseosas pago mixto",
        ),
        ("2026-12-15", "Norte", "Cuenta Corriente", 25000.0, "Cervezas cta cte"),
    ]

    for fecha, prev, cond, total, obs in muestras:
        r = client.post(
            "/api/receptions",
            json={
                "fecha_recepcion": fecha,
                "preventista": prev,
                "es_sin_boleta": prev == "Panadería",
                "condicion_pago": cond,
                "total_final": total,
                "observaciones": obs,
                "items": [
                    {
                        "descripcion_comprobante": f"Item {prev}",
                        "cantidad": 1,
                        "unidades_por_bulto": 1,
                        "importe_linea_raw": total,
                        "actualizar_catalogo": False,
                    }
                ],
            },
        )
        assert r.status_code == 201, r.text

    # Consultar con rango de fechas y LIMIT=2: recepciones devuelve 2 filas pero resumen cubre las 6 del rango
    resp = client.get("/api/receptions?desde=2026-12-10&hasta=2026-12-20&limit=2")
    assert resp.status_code == 200
    body = resp.json()
    assert body["total"] == 6
    assert len(body["recepciones"]) == 2
    assert all("condicion_pago" in row and row["condicion_pago"] for row in body["recepciones"])

    resumen = body["resumen"]
    assert resumen == {
        "cantidad_total": 6,
        "total_general": 238494.85,
        "efectivo_total": 80000,
        "efectivo_cantidad": 2,
        "transferencia_total": 103494.85,
        "transferencia_cantidad": 2,
        "mixto_total": 30000,
        "mixto_cantidad": 1,
        "mixto_efectivo": 20000,
        "mixto_transferencia": 10000,
        "otros_total": 25000,
        "otros_cantidad": 1,
    }

    # Filtrar por preventista específico y alias de query params (fecha_desde / fecha_hasta / q)
    resp_secco = client.get(
        "/api/receptions?fecha_desde=2026-12-10&fecha_hasta=2026-12-20&preventista=Secco&q=mixto"
    )
    assert resp_secco.status_code == 200
    res_secco = resp_secco.json()["resumen"]
    assert res_secco["cantidad_total"] == 1
    assert res_secco["total_general"] == 30000
    assert res_secco["mixto_total"] == 30000
    assert res_secco["mixto_efectivo"] == 20000
    assert res_secco["mixto_transferencia"] == 10000
    assert res_secco["efectivo_total"] == 0
    assert res_secco["otros_total"] == 0




