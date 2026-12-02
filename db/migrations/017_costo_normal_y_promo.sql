-- Migración aditiva 017: Soporte manual de Costo Normal (sin descuento) y Costo con Descuento (promo)
-- en productos y producto_proveedores.

BEGIN;

-- 1. Agregar columnas costo_normal y costo_promo en productos
ALTER TABLE productos ADD COLUMN costo_normal REAL;
ALTER TABLE productos ADD COLUMN costo_promo REAL;

-- 2. Agregar columnas costo_normal y costo_promo en producto_proveedores
ALTER TABLE producto_proveedores ADD COLUMN costo_normal REAL;
ALTER TABLE producto_proveedores ADD COLUMN costo_promo REAL;

-- 3. Backfill seguro e idempotente (costo_promo queda NULL en todos los históricos)
UPDATE productos
SET costo_normal = costo
WHERE costo_normal IS NULL;

UPDATE producto_proveedores
SET costo_normal = costo
WHERE costo_normal IS NULL;

-- 4. Registro en _schema_migrations
INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en)
VALUES (17, '017_costo_normal_y_promo', datetime('now'));

COMMIT;
