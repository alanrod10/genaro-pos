-- Migración aditiva 018: Recepción de Mercadería con lectura multimodal Gemini,
-- prorrateo exacto, desglose de combos y memoria por preventista.
-- Idempotente y sin impacto en tablas existentes (001–017).

BEGIN;

-- 1. Alias de preventistas para resolución automática por CUIT, razón social o palabras clave
CREATE TABLE IF NOT EXISTS proveedor_aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    preventista_real TEXT NOT NULL,
    cuit TEXT,
    razon_social_patron TEXT,
    palabras_clave TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(preventista_real, cuit, razon_social_patron)
);

-- 2. Memoria de vínculos producto-preventista, divisores por bulto y desgloses de combos
CREATE TABLE IF NOT EXISTS producto_proveedor_codigos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    preventista TEXT NOT NULL,
    codigo_proveedor TEXT,
    descripcion_normalizada TEXT NOT NULL,
    producto_id INTEGER REFERENCES productos(id) ON DELETE CASCADE,
    unidades_por_bulto REAL NOT NULL DEFAULT 1,
    desglose_json TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ppc_lookup
    ON producto_proveedor_codigos(preventista, codigo_proveedor);

-- 3. Cabecera de recepciones de mercadería (cero almacenamiento de archivos)
CREATE TABLE IF NOT EXISTS compras_recepciones (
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
);

CREATE INDEX IF NOT EXISTS idx_recepciones_fecha
    ON compras_recepciones(fecha_recepcion DESC);

CREATE INDEX IF NOT EXISTS idx_recepciones_dedup
    ON compras_recepciones(preventista, numero_comprobante);

-- 4. Detalle de ítems recibidos (incluyendo sub-ítems de combos desglosados)
CREATE TABLE IF NOT EXISTS compras_recepciones_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recepcion_id INTEGER NOT NULL REFERENCES compras_recepciones(id) ON DELETE CASCADE,
    codigo_proveedor TEXT,
    descripcion_comprobante TEXT NOT NULL,
    producto_id INTEGER REFERENCES productos(id) ON DELETE SET NULL,
    producto_nombre TEXT,
    es_desglose INTEGER NOT NULL DEFAULT 0,
    cantidad REAL NOT NULL DEFAULT 1,
    unidades_por_bulto REAL NOT NULL DEFAULT 1,
    importe_linea_raw REAL NOT NULL DEFAULT 0,
    importe_prorrateado REAL NOT NULL DEFAULT 0,
    costo_unitario_final REAL NOT NULL DEFAULT 0,
    tipo_costo TEXT NOT NULL DEFAULT 'normal' CHECK(tipo_costo IN ('normal', 'promo')),
    actualizo_catalogo INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_recepciones_items_rec
    ON compras_recepciones_items(recepcion_id);

-- 5. Seed idempotente de los 9 preventistas reales (compatible con NULL en UNIQUE de SQLite)
INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Coca Cola', '30518408689', 'SALTA REFRESCOS', 'ARCACONTINENTAL,COCA-COLA'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Coca Cola'
      AND COALESCE(cuit, '') = '30518408689'
      AND COALESCE(razon_social_patron, '') = 'SALTA REFRESCOS'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Lays', '33715465499', 'DTS CABRERA', 'CABRERA SRL,CHEETOS,DORITOS,LAYS'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Lays'
      AND COALESCE(cuit, '') = '33715465499'
      AND COALESCE(razon_social_patron, '') = 'DTS CABRERA'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Vinería San Juan', '33712310729', 'SAN JUAN SRL', 'AV. ALTE. BROWN 894'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Vinería San Juan'
      AND COALESCE(cuit, '') = '33712310729'
      AND COALESCE(razon_social_patron, '') = 'SAN JUAN SRL'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Arcor', '30716165317', '2 G SRL', 'DOS G DISTRIBUIDOR,TOKIN,MISKY'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Arcor'
      AND COALESCE(cuit, '') = '30716165317'
      AND COALESCE(razon_social_patron, '') = '2 G SRL'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Manaos', '30717126064', 'JR DISTRIBUIDORA', 'MANAOS,PLACER'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Manaos'
      AND COALESCE(cuit, '') = '30717126064'
      AND COALESCE(razon_social_patron, '') = 'JR DISTRIBUIDORA'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Norte', '30652910234', 'ZACARIAS PEJINAKIS', 'PEJINAKIS,PROMO ULEV'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Norte'
      AND COALESCE(cuit, '') = '30652910234'
      AND COALESCE(razon_social_patron, '') = 'ZACARIAS PEJINAKIS'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT '7 Colores', '33718110349', 'RAMAR', 'PRITTY,361,ASILO.RECESO'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = '7 Colores'
      AND COALESCE(cuit, '') = '33718110349'
      AND COALESCE(razon_social_patron, '') = 'RAMAR'
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Talca', NULL, NULL, 'SODA TALCA,SIFON SODA TALCA'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Talca'
      AND COALESCE(cuit, '') = ''
      AND COALESCE(razon_social_patron, '') = ''
);

INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
SELECT 'Vinería Tonel', NULL, 'VINERIA', 'TONEL,VENTA DE BEBIDAS EN GRAL'
WHERE NOT EXISTS (
    SELECT 1 FROM proveedor_aliases
    WHERE preventista_real = 'Vinería Tonel'
      AND COALESCE(cuit, '') = ''
      AND COALESCE(razon_social_patron, '') = 'VINERIA'
);

-- 6. Registro en _schema_migrations
INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en)
VALUES (18, '018_recepcion_mercaderia', datetime('now'));

COMMIT;
