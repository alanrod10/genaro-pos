"""Pruebas unitarias y de integración para la API de Gastos, Arqueo y Cierre Diario."""
import sqlite3
import pytest
from fastapi.testclient import TestClient

from api.dependencies import AuthenticatedUser, get_current_user, get_db_connection
from api.main import app


@pytest.fixture
def sqlite_expenses_conn():
    """Base SQLite en memoria con esquema de gastos_retiros, cierres_diarios, cargas y tickets."""
    conexion = sqlite3.connect(":memory:", check_same_thread=False)
    conexion.execute(
        """
        CREATE TABLE gastos_retiros (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            legacy_row_id TEXT,
            fecha_hora_utc TEXT NOT NULL,
            tipo TEXT NOT NULL DEFAULT 'General',
            detalle TEXT NOT NULL,
            monto_salida INTEGER NOT NULL CHECK (monto_salida > 0),
            origen_fondos TEXT DEFAULT 'Caja diaria',
            metodo_pago TEXT NOT NULL CHECK (metodo_pago IN ('EFECTIVO', 'TRANSFERENCIA')),
            anulado INTEGER NOT NULL DEFAULT 0 CHECK (anulado IN (0, 1)),
            idempotency_key TEXT DEFAULT NULL
        )
        """
    )
    conexion.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_gastos_idempotency_key
        ON gastos_retiros(idempotency_key)
        WHERE idempotency_key IS NOT NULL
        """
    )
    conexion.execute(
        """
        CREATE TABLE cierres_diarios (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha TEXT NOT NULL UNIQUE,
            efectivo_esperado INTEGER NOT NULL,
            efectivo_contado INTEGER NOT NULL,
            diferencia INTEGER NOT NULL,
            total_ventas_efvo INTEGER NOT NULL DEFAULT 0,
            total_ventas_transf INTEGER NOT NULL DEFAULT 0,
            total_servicios_efvo INTEGER NOT NULL DEFAULT 0,
            total_servicios_transf INTEGER NOT NULL DEFAULT 0,
            total_gastos_efvo INTEGER NOT NULL DEFAULT 0,
            total_gastos_transf INTEGER NOT NULL DEFAULT 0,
            total_banco INTEGER NOT NULL DEFAULT 0,
            observaciones TEXT,
            cerrado_por TEXT NOT NULL DEFAULT 'sistema',
            cerrado_en_utc TEXT NOT NULL DEFAULT (datetime('now')),
            actualizado_en_utc TEXT,
            cambio_inicial REAL NOT NULL DEFAULT 0,
            ventas_efectivo_drugstore REAL NOT NULL DEFAULT 0,
            ventas_transferencia_drugstore REAL NOT NULL DEFAULT 0,
            gastos_caja_diaria REAL NOT NULL DEFAULT 0,
            gastos_caja_general REAL NOT NULL DEFAULT 0,
            gastos_transferencia REAL NOT NULL DEFAULT 0,
            compras_efectivo REAL NOT NULL DEFAULT 0,
            compras_transferencia REAL NOT NULL DEFAULT 0,
            efectivo_esperado_cajon REAL NOT NULL DEFAULT 0,
            efectivo_contado_cajon REAL NOT NULL DEFAULT 0,
            diferencia_cajon REAL NOT NULL DEFAULT 0,
            cambio_dejado_cajon REAL NOT NULL DEFAULT 0,
            pase_caja_general REAL NOT NULL DEFAULT 0,
            caja_general_anterior REAL NOT NULL DEFAULT 0,
            caja_general_esperada REAL NOT NULL DEFAULT 0,
            caja_general_real REAL NOT NULL DEFAULT 0,
            diferencia_caja_general REAL NOT NULL DEFAULT 0,
            transferencias_reales REAL NOT NULL DEFAULT 0,
            diferencia_transferencias REAL NOT NULL DEFAULT 0,
            neto_digital_dia REAL NOT NULL DEFAULT 0,
            es_cierre_v2 INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    conexion.execute(
        """
        CREATE TABLE compras_recepciones (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha_recepcion TEXT NOT NULL,
            preventista TEXT NOT NULL,
            es_sin_boleta INTEGER NOT NULL DEFAULT 0,
            emisor_razon_social TEXT,
            emisor_cuit TEXT,
            tipo_comprobante TEXT,
            numero_comprobante TEXT,
            condicion_pago TEXT,
            subtotal_raw REAL NOT NULL DEFAULT 0,
            impuestos_percepciones REAL NOT NULL DEFAULT 0,
            total_final REAL NOT NULL DEFAULT 0,
            observaciones TEXT,
            usuario TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    conexion.execute(
        """
        CREATE TABLE cargas_servicios (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            legacy_row_id TEXT,
            fecha_hora_utc TEXT NOT NULL,
            servicio TEXT NOT NULL COLLATE NOCASE,
            monto_carga INTEGER NOT NULL CHECK (monto_carga > 0),
            monto_adicional INTEGER NOT NULL DEFAULT 0 CHECK (monto_adicional >= 0),
            total_cobrado INTEGER NOT NULL CHECK (total_cobrado >= 0),
            pago_efectivo INTEGER NOT NULL DEFAULT 0 CHECK (pago_efectivo >= 0),
            pago_transferencia INTEGER NOT NULL DEFAULT 0 CHECK (pago_transferencia >= 0),
            anulado INTEGER NOT NULL DEFAULT 0 CHECK (anulado IN (0, 1)),
            CHECK (total_cobrado = monto_carga + monto_adicional),
            CHECK (total_cobrado = pago_efectivo + pago_transferencia)
        )
        """
    )
    conexion.execute(
        """
        CREATE TABLE tickets (
            id TEXT PRIMARY KEY,
            fecha_hora_utc TEXT NOT NULL,
            total_venta INTEGER NOT NULL,
            monto_efectivo INTEGER NOT NULL,
            monto_transferencia INTEGER NOT NULL,
            metodo_pago TEXT NOT NULL,
            anulado INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    conexion.execute(
        """
        CREATE TABLE IF NOT EXISTS gastos_auditoria (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            gasto_id INTEGER NOT NULL,
            accion TEXT NOT NULL CHECK (accion IN ('CREAR', 'EDITAR', 'ANULAR')),
            valores_anteriores TEXT,
            valores_nuevos TEXT NOT NULL,
            fecha_utc TEXT NOT NULL DEFAULT (datetime('now')),
            actor TEXT NOT NULL DEFAULT 'sistema',
            FOREIGN KEY (gasto_id) REFERENCES gastos_retiros (id) ON DELETE CASCADE
        )
        """
    )
    conexion.commit()
    yield conexion
    conexion.close()


@pytest.fixture
def client(sqlite_expenses_conn):
    app.dependency_overrides[get_db_connection] = lambda: sqlite_expenses_conn
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(username="alan", display_name="Alan")
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def test_registrar_gasto_valido(client):
    """Registra un gasto válido y comprueba respuesta 201."""
    payload = {
        "detalle": "Compra de bolsas y cinta",
        "monto_salida": 1500,
        "tipo": "Limpieza",
        "origen_fondos": "Caja diaria",
        "metodo_pago": "EFECTIVO",
        "fecha": "24/10/2026 15:30:00",
    }
    res = client.post("/api/expenses", json=payload)
    assert res.status_code == 201
    data = res.json()
    assert data["id"] > 0
    assert data["detalle"] == "Compra de bolsas y cinta"
    assert data["monto_salida"] == 1500
    assert data["metodo_pago"] == "EFECTIVO"
    assert data["anulado"] is False


def test_rechaza_gasto_invalido(client):
    """Rechaza gastos con detalle vacío, monto negativo o método desconocido."""
    # Detalle vacío
    res1 = client.post("/api/expenses", json={"detalle": "   ", "monto_salida": 1000})
    assert res1.status_code in (400, 422)

    # Monto cero o negativo
    res2 = client.post("/api/expenses", json={"detalle": "Pan", "monto_salida": 0})
    assert res2.status_code in (400, 422)

    # Método inválido
    res3 = client.post(
        "/api/expenses",
        json={"detalle": "Pan", "monto_salida": 500, "metodo_pago": "CHEQUE"},
    )
    assert res3.status_code in (400, 422)


def test_listar_y_filtrar_gastos(client):
    """Crea gastos y comprueba filtrado por fecha y categoría."""
    client.post(
        "/api/expenses",
        json={
            "detalle": "Factura de Luz",
            "monto_salida": 12000,
            "tipo": "Servicios del local",
            "metodo_pago": "TRANSFERENCIA",
            "fecha": "23/10/2026 10:00:00",
        },
    )
    client.post(
        "/api/expenses",
        json={
            "detalle": "Panadería medialunas",
            "monto_salida": 2000,
            "tipo": "Comida",
            "metodo_pago": "EFECTIVO",
            "fecha": "24/10/2026 11:00:00",
        },
    )

    # Listar todos
    res = client.get("/api/expenses")
    assert res.status_code == 200
    assert res.json()["total"] == 2

    # Filtrar por fecha 24/10/2026
    res_fecha = client.get("/api/expenses?fecha=24/10/2026")
    assert res_fecha.status_code == 200
    assert res_fecha.json()["total"] == 1
    assert res_fecha.json()["gastos"][0]["detalle"] == "Panadería medialunas"


def test_resumen_gastos_efectivo_y_transferencia(client):
    """Comprueba la suma separada de egresos en efectivo y transferencias."""
    client.post(
        "/api/expenses",
        json={
            "detalle": "Pago a Repartidor",
            "monto_salida": 3000,
            "metodo_pago": "EFECTIVO",
            "fecha": "24/10/2026 12:00:00",
        },
    )
    client.post(
        "/api/expenses",
        json={
            "detalle": "Distribuidora Mayorista",
            "monto_salida": 15000,
            "metodo_pago": "TRANSFERENCIA",
            "fecha": "24/10/2026 13:00:00",
        },
    )

    res = client.get("/api/expenses/summary?fecha=24/10/2026")
    assert res.status_code == 200
    summary = res.json()
    assert summary["total_operaciones"] == 2
    assert summary["gastos_efvo"] == 3000
    assert summary["gastos_transf"] == 15000
    assert summary["gastos_total"] == 18000
    assert summary["operaciones_anuladas"] == 0


def test_edicion_puntual_de_gasto(client):
    """Edita un gasto específico sin alterar otros."""
    res_create = client.post(
        "/api/expenses",
        json={
            "detalle": "Artículos de librería",
            "monto_salida": 800,
            "metodo_pago": "EFECTIVO",
            "fecha": "24/10/2026 14:00:00",
        },
    )
    gasto_id = res_create.json()["id"]

    res_edit = client.patch(
        f"/api/expenses/{gasto_id}",
        json={"monto_salida": 950, "detalle": "Librería y resma A4"},
    )
    assert res_edit.status_code == 200
    editado = res_edit.json()
    assert editado["monto_salida"] == 950
    assert editado["detalle"] == "Librería y resma A4"


def test_anulacion_logica_de_gasto(client):
    """Anula lógicamente un gasto y verifica exclusión del resumen activo."""
    res_create = client.post(
        "/api/expenses",
        json={
            "detalle": "Gasto erróneo",
            "monto_salida": 5000,
            "metodo_pago": "EFECTIVO",
            "fecha": "24/10/2026 15:00:00",
        },
    )
    gasto_id = res_create.json()["id"]

    res_cancel = client.post(f"/api/expenses/{gasto_id}/cancel")
    assert res_cancel.status_code == 200
    assert res_cancel.json()["status"] == "anulado"

    # En resumen activo debe ser 0
    res_sum = client.get("/api/expenses/summary?fecha=24/10/2026")
    assert res_sum.json()["gastos_total"] == 0
    assert res_sum.json()["operaciones_anuladas"] == 1


def test_arqueo_diario_integrado(client, sqlite_expenses_conn):
    """Verifica que el arqueo sea 100% Drugstore: ignora recargas/comisiones y descuenta gastos de Caja diaria."""
    # 1. Ventas tickets (esquema real 003: id, monto_transferencia)
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-001', '2026-10-24 10:00:00', 10000, 8000, 2000, 'MIXTO', 0)
        """
    )
    # 2. Servicios (Claro) -> DEBEN SER IGNORADOS en el arqueo 100% Drugstore
    sqlite_expenses_conn.execute(
        """
        INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado)
        VALUES ('2026-10-24 11:00:00', 'Claro', 3000, 200, 3200, 3200, 0, 0)
        """
    )
    # 3. Gasto en efectivo desde Caja diaria
    sqlite_expenses_conn.execute(
        """
        INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado)
        VALUES ('2026-10-24 12:00:00', 'General', 'Limpieza', 1000, 'Caja diaria', 'EFECTIVO', 0)
        """
    )
    sqlite_expenses_conn.commit()

    res = client.get("/api/expenses/arqueo?fecha=2026-10-24")
    assert res.status_code == 200
    data = res.json()
    assert data["ventas_efectivo_drugstore"] == 8000
    assert data["ventas_transferencia_drugstore"] == 2000
    assert data["total_ventas_drugstore"] == 10000
    assert data["gastos_caja_diaria"] == 1000
    assert data["gastos_caja_general"] == 0
    # Efectivo esperado en cajón = 0 (cambio inicial) + 8000 (ventas efvo) - 1000 (gastos caja diaria) = 7000
    # (NO suma los $3.200 de Claro)
    assert data["efectivo_esperado_cajon"] == 7000
    assert data["efectivo_esperado"] == 7000
    assert data["neto_digital_dia"] == 2000
    assert data["total_banco"] == 2000


def test_registro_y_consulta_de_cierre_diario(client):
    """Registra un cierre formal, calcula la diferencia y permite consultarlo."""
    cierre_payload = {
        "fecha": "2026-10-24",
        "efectivo_esperado": 10200,
        "efectivo_contado": 10000,  # Faltante de $200
        "total_ventas_efvo": 8000,
        "total_ventas_transf": 2000,
        "total_servicios_efvo": 3200,
        "total_servicios_transf": 0,
        "total_gastos_efvo": 1000,
        "total_gastos_transf": 0,
        "total_banco": 2000,
        "observaciones": "Faltante de $200 por redondeo",
        "cerrado_por": "Alan",
    }
    res_crear = client.post("/api/expenses/cierres", json=cierre_payload)
    assert res_crear.status_code == 201
    cierre = res_crear.json()
    assert cierre["id"] > 0
    assert cierre["diferencia"] == -200
    assert cierre["cerrado_por"] == "alan"

    # Consultar por fecha
    res_get = client.get("/api/expenses/cierres/2026-10-24")
    assert res_get.status_code == 200
    assert res_get.json()["diferencia"] == -200


def test_regresion_arqueo_valores_dev_turso_y_segregacion(client, sqlite_expenses_conn):
    """Regresión 100% Drugstore:
    - Ventas efvo: $1.000, transf: $2.000.
    - Servicios (Prepay/Claro/Recargos) presentes en BD -> IGNORADOS en el Arqueo Drugstore.
    - Gasto en efectivo desde Caja diaria disminuye efectivo_esperado_cajon sin alterar neto_digital_dia.
    - Gasto por transferencia disminuye neto_digital_dia sin alterar efectivo_esperado_cajon.
    """
    fecha = "2026-10-28"
    dt = f"{fecha} 14:00:00"

    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-EXP-DEV', ?, 3000, 1000, 2000, 'MIXTO', 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.execute(
        """
        INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado)
        VALUES (?, 'PREPAY', 116100, 0, 116100, 116100, 0, 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.execute(
        """
        INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado)
        VALUES (?, 'PREPAY', 10000, 500, 10500, 0, 10500, 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.execute(
        """
        INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado)
        VALUES (?, 'CLARO', 1000, 0, 1000, 1000, 0, 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.commit()

    res = client.get(f"/api/expenses/arqueo?fecha={fecha}")
    assert res.status_code == 200
    data = res.json()

    assert data["ventas_efectivo_drugstore"] == 1000
    assert data["ventas_transferencia_drugstore"] == 2000
    assert data["total_ventas_drugstore"] == 3000
    assert data["efectivo_disponible_drugstore"] == 1000
    assert data["efectivo_esperado_cajon"] == 1000  # Ignora Prepay y Claro
    assert data["neto_digital_dia"] == 2000  # Ignora d_recargas

    # Agregar gasto en efectivo $4.600 desde Caja diaria
    sqlite_expenses_conn.execute(
        """
        INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado)
        VALUES (?, 'Limpieza', 'Artículos de limpieza', 4600, 'Caja diaria', 'EFECTIVO', 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.commit()

    res_post_efvo = client.get(f"/api/expenses/arqueo?fecha={fecha}")
    d_post_efvo = res_post_efvo.json()
    assert d_post_efvo["gastos_caja_diaria"] == 4600
    assert d_post_efvo["gastos_transf"] == 0
    assert d_post_efvo["ventas_efvo"] == 1000
    assert d_post_efvo["efectivo_esperado_cajon"] == -3600  # 1000 - 4600 sin max(0, ...)
    assert d_post_efvo["neto_digital_dia"] == 2000

    # Agregar gasto por transferencia $2.500
    sqlite_expenses_conn.execute(
        """
        INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado)
        VALUES (?, 'Servicios', 'Internet MP', 2500, 'Banco / Transferencia', 'TRANSFERENCIA', 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.commit()

    res_post_transf = client.get(f"/api/expenses/arqueo?fecha={fecha}")
    d_post_transf = res_post_transf.json()
    assert d_post_transf["gastos_transferencia"] == 2500
    assert d_post_transf["neto_digital_dia"] == -500  # 2000 - 2500
    assert d_post_transf["efectivo_esperado_cajon"] == -3600


def test_arqueo_refleja_faltante_real_sin_limite_artificial(client, sqlite_expenses_conn):
    """Verifica que si los gastos en efectivo superan el efectivo ingresado,
    la fórmula no oculte el saldo negativo mediante límites artificiales como max(0, ...)."""
    fecha_negativa = "2026-10-29"
    dt = f"{fecha_negativa} 10:00:00"

    # Venta de $1.000 en efectivo
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-NEG', ?, 1000, 1000, 0, 'EFECTIVO', 0)
        """,
        (dt,),
    )
    # Gasto de $3.000 en efectivo
    sqlite_expenses_conn.execute(
        """
        INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, metodo_pago, anulado)
        VALUES (?, 'Retiro', 'Retiro de caja', 3000, 'EFECTIVO', 0)
        """,
        (dt,),
    )
    sqlite_expenses_conn.commit()

    res = client.get(f"/api/expenses/arqueo?fecha={fecha_negativa}")
    assert res.status_code == 200
    data = res.json()
    assert data["ventas_efvo"] == 1000
    assert data["gastos_efvo"] == 3000
    # Efectivo esperado debe reflejar el déficit real (-2000), sin max(0, ...)
    assert data["efectivo_esperado"] == -2000


def test_arqueo_excluye_ventas_anuladas_y_respeta_zona_horaria_argentina(client, sqlite_expenses_conn):
    """P0-01: Verifica sobre esquema real (id, monto_transferencia) que:
    1. Las ventas anuladas (anulado = 1) quedan excluidas del arqueo.
    2. Una venta a las 22:30 hora argentina del 2026-10-25 (01:30 UTC del 2026-10-26)
       se computa en el arqueo del 2026-10-25 y NO en el del 2026-10-26.
    3. Una venta exactamente a las 00:00:00 AR del 2026-10-25 (03:00:00 UTC) entra en 2026-10-25
       y no se duplica en 2026-10-24.
    """
    # Venta activa a las 00:00:00 AR del 2026-10-25 -> 2026-10-25 03:00:00 UTC
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-AR-00', '2026-10-25 03:00:00', 4000, 4000, 0, 'EFECTIVO', 0)
        """
    )
    # Venta activa nocturna a las 22:30:00 AR del 2026-10-25 -> 2026-10-26 01:30:00 UTC
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-AR-2230', '2026-10-26 01:30:00', 6000, 2500, 3500, 'MIXTO', 0)
        """
    )
    # Venta ANULADA en el mismo día -> no debe sumarse
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-AR-ANULADA', '2026-10-25 15:00:00', 50000, 30000, 20000, 'MIXTO', 1)
        """
    )
    sqlite_expenses_conn.commit()

    # Arqueo del 2026-10-24: no debe incluir la venta de las 00:00:00 AR del 25
    res_24 = client.get("/api/expenses/arqueo?fecha=2026-10-24")
    assert res_24.status_code == 200
    assert res_24.json()["total_ventas"] == 0

    # Arqueo del 2026-10-25: debe incluir T-AR-00 ($4.000) + T-AR-2230 ($6.000) y excluir T-AR-ANULADA
    res_25 = client.get("/api/expenses/arqueo?fecha=2026-10-25")
    assert res_25.status_code == 200
    d25 = res_25.json()
    assert d25["ventas_efvo"] == 6500
    assert d25["ventas_transf"] == 3500
    assert d25["total_ventas"] == 10000
    assert d25["efectivo_esperado"] == 6500
    assert d25["total_banco"] == 3500

    # Arqueo del 2026-10-26: no debe incluir T-AR-2230 del 25 a la noche
    res_26 = client.get("/api/expenses/arqueo?fecha=2026-10-26")
    assert res_26.status_code == 200
    assert res_26.json()["total_ventas"] == 0


def test_arqueo_no_oculta_error_de_columna_inexistente():
    """P0-01: Verifica que si la tabla tickets existe pero tiene un esquema corrupto
    (sin columna monto_transferencia), calcular_arqueo_diario_turso propague OperationalError
    en lugar de silenciarlo y devolver $0."""
    from db.expenses import calcular_arqueo_diario_turso

    conn_rota = sqlite3.connect(":memory:")
    conn_rota.execute(
        "CREATE TABLE gastos_retiros (id INTEGER PRIMARY KEY, fecha_hora_utc TEXT, tipo TEXT, detalle TEXT, monto_salida INTEGER, origen_fondos TEXT, metodo_pago TEXT, anulado INTEGER DEFAULT 0)"
    )
    conn_rota.execute(
        "CREATE TABLE cargas_servicios (id INTEGER PRIMARY KEY, fecha_hora_utc TEXT, servicio TEXT, monto_carga INTEGER, monto_adicional INTEGER, total_cobrado INTEGER, pago_efectivo INTEGER, pago_transferencia INTEGER, anulado INTEGER DEFAULT 0)"
    )
    conn_rota.execute(
        "CREATE TABLE tickets (id TEXT PRIMARY KEY, fecha_hora_utc TEXT, total_venta INTEGER, monto_efectivo INTEGER, anulado INTEGER DEFAULT 0)"
    )
    with pytest.raises(sqlite3.OperationalError):
        calcular_arqueo_diario_turso("2026-10-25", conn=conn_rota)
    conn_rota.close()


def test_resumen_gastos_sin_tabla_retorna_schema_valido():
    """P2-01: Verifica que GET /api/expenses/summary sin tabla gastos_retiros retorne GastosSummaryOut válido."""
    conn_vacia = sqlite3.connect(":memory:", check_same_thread=False)
    app.dependency_overrides[get_db_connection] = lambda: conn_vacia
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(username="alan", display_name="Alan")
    try:
        with TestClient(app) as c:
            res = c.get("/api/expenses/summary?fecha=2026-10-25")
            assert res.status_code == 200
            body = res.json()
            assert body == {
                "total_operaciones": 0,
                "gastos_efvo": 0,
                "gastos_transf": 0,
                "gastos_total": 0,
                "operaciones_anuladas": 0,
            }
    finally:
        app.dependency_overrides.clear()
        conn_vacia.close()


def test_migracion_020_idempotente():
    """Verifica que la Migración 020 sea 100% idempotente vía ejecutar_migraciones y aplicar_migracion_020_idempotente."""
    from db.migrations_runner import aplicar_migracion_020_idempotente, ejecutar_migraciones
    from db.readiness import comprobar_preparacion_esquema

    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute(
        """
        CREATE TABLE productos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            nombre TEXT NOT NULL COLLATE NOCASE,
            categoria TEXT NOT NULL DEFAULT 'Otro',
            proveedor TEXT NOT NULL DEFAULT 'General',
            unidad TEXT NOT NULL DEFAULT 'Unidad',
            costo INTEGER NOT NULL DEFAULT 0 CHECK (costo >= 0),
            precio_dia INTEGER NOT NULL CHECK (precio_dia >= 0),
            precio_noche INTEGER NOT NULL DEFAULT 0,
            activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
            fecha_actualizacion TEXT NOT NULL DEFAULT (datetime('now'))
        );
        """
    )
    aplicadas_1 = ejecutar_migraciones(conn)
    assert 20 in aplicadas_1

    # Re-ejecutar es 100% idempotente
    aplicadas_2 = ejecutar_migraciones(conn)
    assert aplicadas_2 == []

    res_idemp = aplicar_migracion_020_idempotente(conn)
    assert res_idemp["version"] == 20
    assert res_idemp["ya_estaba_completa"] is True

    diag = comprobar_preparacion_esquema(conn)
    assert diag["status"] == "PREPARADO"
    assert diag["listo"] is True
    assert 20 in diag["versiones_aplicadas"]
    conn.close()


def test_gastos_origen_fondos_caja_general_vs_caja_diaria_y_transferencia(client):
    """Verifica default 'Caja general' en EFECTIVO, opción 'Caja diaria' y fijo 'Banco / Transferencia'."""
    r1 = client.post(
        "/api/expenses",
        json={
            "detalle": "Uber retiro mercadería",
            "monto_salida": 3200,
            "metodo_pago": "EFECTIVO",
            "fecha": "20/12/2026 11:00:00",
        },
    )
    assert r1.status_code == 201
    assert r1.json()["origen_fondos"] == "Caja general"

    r2 = client.post(
        "/api/expenses",
        json={
            "detalle": "Bolsas mostrador",
            "monto_salida": 900,
            "metodo_pago": "EFECTIVO",
            "origen_fondos": "Caja diaria",
            "fecha": "20/12/2026 12:00:00",
        },
    )
    assert r2.status_code == 201
    assert r2.json()["origen_fondos"] == "Caja diaria"

    r3 = client.post(
        "/api/expenses",
        json={
            "detalle": "Servicio Internet",
            "monto_salida": 4500,
            "metodo_pago": "TRANSFERENCIA",
            "origen_fondos": "Caja general",
            "fecha": "20/12/2026 13:00:00",
        },
    )
    assert r3.status_code == 201
    assert r3.json()["origen_fondos"] == "Banco / Transferencia"


def test_arqueo_100_drugstore_recepciones_y_arrastre_entre_dias(client, sqlite_expenses_conn):
    """Verifica el flujo completo 100% Drugstore:
    - Ignora recargas Prepay/Claro/comisiones.
    - Resta recepciones Efectivo/Transferencia/Mixto (excluye Cuenta Corriente).
    - Guarda cierre Día 1 (POST /api/expenses/cierre) y arrastra cambio_dejado_cajon + caja_general_real al Día 2.
    - Lista historial ordenado fecha DESC, id DESC con limit/offset (GET /api/expenses/cierres).
    """
    # --- DÍA 1: 2026-12-20 ---
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES
            ('T-D1-1', '2026-12-20 15:00:00', 60000, 60000, 0, 'EFECTIVO', 0),
            ('T-D1-2', '2026-12-20 18:00:00', 40000, 0, 40000, 'TRANSFERENCIA', 0)
        """
    )
    # Recarga Claro + Prepay -> deben ser IGNORADAS
    sqlite_expenses_conn.execute(
        """
        INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado)
        VALUES ('2026-12-20 16:00:00', 'PREPAY', 20000, 1000, 21000, 21000, 0, 0)
        """
    )
    # Gastos Día 1
    sqlite_expenses_conn.execute(
        """
        INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado)
        VALUES
            ('2026-12-20 17:00:00', 'Limpieza', 'Trapo mostrador', 2000, 'Caja diaria', 'EFECTIVO', 0),
            ('2026-12-20 17:30:00', 'General', 'Uber', 5000, 'Caja general', 'EFECTIVO', 0),
            ('2026-12-20 19:00:00', 'Servicios', 'Luz', 3000, 'Banco / Transferencia', 'TRANSFERENCIA', 0)
        """
    )
    # Recepciones Día 1: Efectivo $15.000, Transferencia $10.000, Mixto ($6.000 efvo + $4.500,50 transf), Cuenta Corriente $50.000
    sqlite_expenses_conn.execute(
        """
        INSERT INTO compras_recepciones (fecha_recepcion, preventista, condicion_pago, total_final)
        VALUES
            ('2026-12-20', 'Salta Refrescos', 'Efectivo', 15000),
            ('2026-12-20', 'Arcor', 'Transferencia', 10000),
            ('2026-12-20', '2 G SRL', 'Mixto (Efectivo $6.000 + Transf. $4.500,50)', 10500.5),
            ('2026-12-20', 'Cigarrillos', 'Cuenta Corriente', 50000)
        """
    )
    sqlite_expenses_conn.commit()

    r_arq1 = client.get("/api/expenses/arqueo?fecha=2026-12-20")
    assert r_arq1.status_code == 200
    a1 = r_arq1.json()
    assert a1["cant_tickets"] == 2
    assert a1["ventas_efectivo_drugstore"] == 60000
    assert a1["ventas_transferencia_drugstore"] == 40000
    assert a1["gastos_caja_diaria"] == 2000
    assert a1["gastos_caja_general"] == 5000
    assert a1["gastos_transferencia"] == 3000
    assert a1["compras_efectivo"] == 21000  # 15000 + 6000
    assert a1["compras_transferencia"] == 14500.5  # 10000 + 4500.50
    assert a1["tiene_cierre_anterior"] is False
    assert a1["efectivo_esperado_cajon"] == 58000  # 0 + 60000 - 2000
    assert a1["neto_digital_dia"] == 22499.5  # 40000 - 14500.5 - 3000

    # Guardar Cierre Día 1 con saldos manuales iniciales
    # cambio_inicial=10000 -> esperado_cajon = 68000 | pase=53000 + cambio_dejado=15000 => contado = 68000 (dif 0)
    # caja_general_anterior=80000 -> caja_general_esperada = 80000 + 53000 - 21000 - 5000 = 107000 | real = 106800 (dif -200)
    # saldo_digital_anterior_manual=17500.5 -> saldo_digital_esperado = 17500.5 + 22499.5 = 40000 | transferencias_reales=40000 -> dif_transf = 0
    r_c1 = client.post(
        "/api/expenses/cierre",
        json={
            "fecha": "2026-12-20",
            "cambio_inicial_manual": 10000,
            "caja_general_anterior_manual": 80000,
            "saldo_digital_anterior_manual": 17500.5,
            "efectivo_contado_cajon": 68000,
            "cambio_dejado_cajon": 15000,
            "caja_general_real": 106800,
            "transferencias_reales": 40000,
            "responsable": "Alan",
            "observaciones": "Cierre Día 1",
        },
    )
    assert r_c1.status_code == 201
    c1 = r_c1.json()
    assert c1["es_cierre_v2"] == 1
    assert c1["efectivo_esperado_cajon"] == 68000
    assert c1["diferencia_cajon"] == 0
    assert c1["pase_caja_general"] == 53000
    assert c1["caja_general_esperada"] == 107000
    assert c1["caja_general_real"] == 106800
    assert c1["diferencia_caja_general"] == -200
    assert c1["saldo_digital_anterior"] == 17500.5
    assert c1["saldo_digital_esperado"] == 40000
    assert c1["diferencia_transferencias"] == 0
    assert c1["diferencia_total"] == -200
    assert c1["responsable"] == "Alan"

    # --- DÍA 2: 2026-12-21 ---
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-D2-1', '2026-12-21 15:00:00', 25000, 25000, 0, 'EFECTIVO', 0)
        """
    )
    sqlite_expenses_conn.commit()

    r_arq2 = client.get("/api/expenses/arqueo?fecha=2026-12-21")
    assert r_arq2.status_code == 200
    a2 = r_arq2.json()
    assert a2["tiene_cierre_anterior"] is True
    assert a2["cambio_inicial"] == 15000  # cambio_dejado_cajon Día 1
    assert a2["caja_general_anterior"] == 106800  # caja_general_real Día 1
    assert a2["saldo_digital_anterior"] == 40000  # transferencias_reales Día 1
    assert a2["saldo_digital_esperado"] == 40000  # 40000 + 0 neto digital Día 2
    assert a2["efectivo_esperado_cajon"] == 40000  # 15000 + 25000

    r_c2 = client.post(
        "/api/expenses/cierre",
        json={
            "fecha": "2026-12-21",
            "efectivo_contado_cajon": 40000,
            "cambio_dejado_cajon": 12000,
            "caja_general_real": 134800,  # 106800 + 28000 pase
            "transferencias_reales": 40000,  # saldo en cuenta se mantiene en 40000
            "responsable": "Yilda",
            "observaciones": "Cierre Día 2 cuadrado",
        },
    )
    assert r_c2.status_code == 201
    assert r_c2.json()["diferencia_total"] == 0

    # Historial ordenado fecha DESC, id DESC con limit y offset
    r_hist = client.get("/api/expenses/cierres?limit=1&offset=0")
    assert r_hist.status_code == 200
    hist = r_hist.json()
    assert len(hist) == 1
    assert hist[0]["fecha"] == "2026-12-21"
    assert hist[0]["responsable"] == "Yilda"
    assert hist[0]["saldo_digital_anterior"] == 40000
    assert hist[0]["saldo_digital_esperado"] == 40000

    r_hist_p2 = client.get("/api/expenses/cierres?limit=1&offset=1")
    assert r_hist_p2.status_code == 200
    assert r_hist_p2.json()[0]["fecha"] == "2026-12-20"
    assert r_hist_p2.json()[0]["responsable"] == "Alan"
    assert r_hist_p2.json()[0]["saldo_digital_anterior"] == 17500.5
    assert r_hist_p2.json()[0]["saldo_digital_esperado"] == 40000


def test_arrastre_saldo_digital_61607_y_carga_directa_billetes_grandes_mas_cambio(
    client, sqlite_expenses_conn
):
    """Verifica:
    1. Arrastre de saldo_digital_anterior desde transferencias_reales del cierre v2 anterior ($61.607 del 29/12 -> 30/12).
    2. Cálculo de saldo_digital_esperado = 61607 + ventas_transf - compras_transf - gastos_transf
       y diferencia_transferencias = transferencias_reales - saldo_digital_esperado.
    3. Envío de pase_caja_general (billetes grandes) + cambio_dejado_cajon calculando
       efectivo_contado_cajon = pase + cambio y diferencia_cajon.
    4. Recuperación derivada exacta de saldo_digital_anterior y saldo_digital_esperado en GET /api/expenses/cierres
       sin columnas SQL adicionales (esquema v20 intacto).
    """
    # --- 29/12/2026: Cierre previo con saldo real en cuenta (Banco/MP) = $61.607 ---
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-2912-1', '2026-12-29 14:00:00', 50000, 30000, 20000, 'MIXTO', 0)
        """
    )
    sqlite_expenses_conn.commit()

    res_c29 = client.post(
        "/api/expenses/cierre",
        json={
            "fecha": "2026-12-29",
            "cambio_inicial_manual": 8000,
            "caja_general_anterior_manual": 50000,
            "saldo_digital_anterior_manual": 41607,
            "pase_caja_general": 29000,
            "cambio_dejado_cajon": 9000,
            "caja_general_real": 79000,
            "transferencias_reales": 61607,
            "responsable": "Alan",
            "observaciones": "Cierre 29/12 con saldo digital real $61.607",
        },
    )
    assert res_c29.status_code == 201
    c29 = res_c29.json()
    assert c29["pase_caja_general"] == 29000
    assert c29["cambio_dejado_cajon"] == 9000
    assert c29["efectivo_contado_cajon"] == 38000  # 29000 + 9000
    assert c29["efectivo_esperado_cajon"] == 38000  # 8000 + 30000
    assert c29["diferencia_cajon"] == 0
    assert c29["saldo_digital_anterior"] == 41607
    assert c29["neto_digital_dia"] == 20000
    assert c29["saldo_digital_esperado"] == 61607
    assert c29["diferencia_transferencias"] == 0

    # --- 30/12/2026: Operaciones del día siguiente ---
    # Ventas: Efvo $45.000, Transf $32.500
    # Compras Transf: $12.000, Compras Efvo: $10.000
    # Gastos Transf: $4.100, Gastos Caja Diaria: $1.500
    sqlite_expenses_conn.execute(
        """
        INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado)
        VALUES ('T-3012-1', '2026-12-30 15:00:00', 77500, 45000, 32500, 'MIXTO', 0)
        """
    )
    sqlite_expenses_conn.execute(
        """
        INSERT INTO compras_recepciones (fecha_recepcion, preventista, condicion_pago, total_final)
        VALUES
            ('2026-12-30', 'Preventista Efvo', 'Efectivo', 10000),
            ('2026-12-30', 'Preventista Transf', 'Transferencia', 12000)
        """
    )
    sqlite_expenses_conn.execute(
        """
        INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado)
        VALUES
            ('2026-12-30 16:00:00', 'Limpieza', 'Rollo cocina', 1500, 'Caja diaria', 'EFECTIVO', 0),
            ('2026-12-30 17:00:00', 'Servicios', 'Comisión/Pago MP', 4100, 'Banco / Transferencia', 'TRANSFERENCIA', 0)
        """
    )
    sqlite_expenses_conn.commit()

    # Consultar GET /api/expenses/arqueo?fecha=2026-12-30
    res_arq30 = client.get("/api/expenses/arqueo?fecha=2026-12-30")
    assert res_arq30.status_code == 200
    arq30 = res_arq30.json()
    assert arq30["tiene_cierre_anterior"] is True
    assert arq30["fecha_cierre_anterior"] == "2026-12-29"
    assert arq30["cambio_inicial"] == 9000
    assert arq30["caja_general_anterior"] == 79000
    assert arq30["saldo_digital_anterior"] == 61607
    # neto_digital_dia = 32500 - 12000 - 4100 = 16400
    assert arq30["neto_digital_dia"] == 16400
    # saldo_digital_esperado = 61607 + 16400 = 78007
    assert arq30["saldo_digital_esperado"] == 78007
    # efectivo_esperado_cajon = 9000 + 45000 - 1500 = 52500
    assert arq30["efectivo_esperado_cajon"] == 52500

    # Guardar cierre del 30/12 enviando pase_caja_general (billetes grandes = $44.000) + cambio_dejado_cajon ($8.300)
    # -> efectivo_contado_cajon = 52300 -> diferencia_cajon = 52300 - 52500 = -200
    # -> caja_general_esperada = 79000 + 44000 - 10000 - 0 = 113000 -> real = 113000 (dif 0)
    # -> transferencias_reales = 78107 -> diferencia_transferencias = 78107 - 78007 = +100
    res_c30 = client.post(
        "/api/expenses/cierre",
        json={
            "fecha": "2026-12-30",
            "pase_caja_general": 44000,
            "cambio_dejado_cajon": 8300,
            "caja_general_real": 113000,
            "transferencias_reales": 78107,
            "responsable": "Alan",
            "observaciones": "Cierre 30/12 con billetes grandes + cambio chico",
        },
    )
    assert res_c30.status_code == 201
    c30 = res_c30.json()
    assert c30["pase_caja_general"] == 44000
    assert c30["cambio_dejado_cajon"] == 8300
    assert c30["efectivo_contado_cajon"] == 52300
    assert c30["diferencia_cajon"] == -200
    assert c30["caja_general_esperada"] == 113000
    assert c30["diferencia_caja_general"] == 0
    assert c30["saldo_digital_anterior"] == 61607
    assert c30["neto_digital_dia"] == 16400
    assert c30["saldo_digital_esperado"] == 78007
    assert c30["transferencias_reales"] == 78107
    assert c30["diferencia_transferencias"] == 100
    assert c30["diferencia_total"] == -100  # -200 + 0 + 100

    # Verificar recuperación exacta en GET /api/expenses/cierres
    res_list = client.get("/api/expenses/cierres?limit=10&offset=0")
    assert res_list.status_code == 200
    cierres = res_list.json()
    assert len(cierres) == 2

    fila_30 = cierres[0]
    assert fila_30["fecha"] == "2026-12-30"
    assert fila_30["saldo_digital_esperado"] == 78007
    assert fila_30["saldo_digital_anterior"] == 61607
    assert fila_30["efectivo_contado_cajon"] == 52300
    assert fila_30["pase_caja_general"] == 44000

    fila_29 = cierres[1]
    assert fila_29["fecha"] == "2026-12-29"
    assert fila_29["saldo_digital_esperado"] == 61607
    assert fila_29["saldo_digital_anterior"] == 41607
