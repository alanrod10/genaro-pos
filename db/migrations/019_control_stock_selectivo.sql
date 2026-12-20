-- Migración aditiva 019: Control de Stock Selectivo (opt-in por producto) y kardex de movimientos.
-- Todos los productos existentes arrancan con controla_stock = 0.
-- Sin impacto destructivo en tablas ni migraciones previas (001–018).

BEGIN;

-- 1. Columnas de stock en productos (opt-in por defecto en 0)
ALTER TABLE productos ADD COLUMN controla_stock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE productos ADD COLUMN stock_actual REAL NOT NULL DEFAULT 0;
ALTER TABLE productos ADD COLUMN stock_minimo REAL NOT NULL DEFAULT 0;
ALTER TABLE productos ADD COLUMN fecha_stock_actualizado TEXT;

-- 2. Tabla de auditoría / kardex de movimientos de stock
CREATE TABLE IF NOT EXISTS stock_movimientos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producto_id INTEGER NOT NULL REFERENCES productos(id),
    fecha_hora_utc TEXT NOT NULL,
    tipo TEXT NOT NULL, -- 'stock_inicial' | 'venta' | 'anulacion_venta' | 'recepcion' | 'eliminacion_recepcion' | 'conteo_fisico' | 'ajuste_manual' | 'merma'
    cantidad_delta REAL NOT NULL,
    stock_anterior REAL NOT NULL,
    stock_nuevo REAL NOT NULL,
    referencia_tipo TEXT, -- 'ticket' | 'recepcion' | 'manual'
    referencia_id TEXT,
    motivo TEXT,
    usuario TEXT
);

-- 3. Índices de rendimiento para consultas de kardex, reversiones y listado controlado
CREATE INDEX IF NOT EXISTS idx_stock_mov_prod_fecha
    ON stock_movimientos(producto_id, fecha_hora_utc DESC);
CREATE INDEX IF NOT EXISTS idx_stock_mov_ref
    ON stock_movimientos(referencia_tipo, referencia_id);
CREATE INDEX IF NOT EXISTS idx_productos_controla_stock
    ON productos(controla_stock);

-- 4. Registro de versión en _schema_migrations
INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en)
VALUES (19, '019_control_stock_selectivo', datetime('now'));

COMMIT;
