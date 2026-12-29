-- Migración aditiva 020: Cierre Diario 100% Drugstore (Caja Diaria, Caja General, Transferencias e Historial).
-- Agrega de forma aditiva las columnas de trazabilidad del cierre diario v2 en cierres_diarios
-- sin alterar ni perder registros legacy existentes (es_cierre_v2 = 0).

BEGIN;

ALTER TABLE cierres_diarios ADD COLUMN cambio_inicial REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN ventas_efectivo_drugstore REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN ventas_transferencia_drugstore REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN gastos_caja_diaria REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN gastos_caja_general REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN gastos_transferencia REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN compras_efectivo REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN compras_transferencia REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN efectivo_esperado_cajon REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN efectivo_contado_cajon REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN diferencia_cajon REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN cambio_dejado_cajon REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN pase_caja_general REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN caja_general_anterior REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN caja_general_esperada REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN caja_general_real REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN diferencia_caja_general REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN transferencias_reales REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN diferencia_transferencias REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN neto_digital_dia REAL NOT NULL DEFAULT 0;
ALTER TABLE cierres_diarios ADD COLUMN es_cierre_v2 INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_cierres_v2_fecha
    ON cierres_diarios(es_cierre_v2, fecha DESC);

INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en)
VALUES (20, '020_cierre_diario_drugstore', datetime('now'));

COMMIT;
