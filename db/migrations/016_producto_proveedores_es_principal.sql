-- Migración aditiva 016: Selección manual de preventista activo (es_principal)
-- y fallback determinístico al más recientemente actualizado.

BEGIN;

-- 1. Columna es_principal e índice compuesto por producto
ALTER TABLE producto_proveedores ADD COLUMN es_principal INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_producto_proveedores_principal
    ON producto_proveedores(producto_id, es_principal);

-- 2. Backfill paso A: preservar exactamente el proveedor vigente actual de productos
UPDATE producto_proveedores
SET es_principal = 1
WHERE id IN (
    SELECT MIN(pp.id)
    FROM producto_proveedores pp
    JOIN productos p ON p.id = pp.producto_id
    WHERE NOT EXISTS (
        SELECT 1 FROM producto_proveedores pp2
        WHERE pp2.producto_id = pp.producto_id AND pp2.es_principal = 1
    )
      AND LOWER(TRIM(pp.proveedor)) = LOWER(TRIM(COALESCE(p.proveedor, '')))
    GROUP BY pp.producto_id
);

-- 3. Backfill paso B: fallback al más reciente (luego menor costo > 0, costo ASC, id ASC) si no hubo match por texto
UPDATE producto_proveedores
SET es_principal = 1
WHERE id IN (
    SELECT (
        SELECT ppw.id
        FROM producto_proveedores ppw
        WHERE ppw.producto_id = p_pend.producto_id
        ORDER BY
            REPLACE(RTRIM(COALESCE(TRIM(ppw.fecha_actualizacion_costo), ''), 'Zz'), 'T', ' ') DESC,
            CASE WHEN ppw.costo > 0 THEN 0 ELSE 1 END ASC,
            ppw.costo ASC,
            ppw.id ASC
        LIMIT 1
    )
    FROM (
        SELECT DISTINCT producto_id
        FROM producto_proveedores pp0
        WHERE NOT EXISTS (
            SELECT 1 FROM producto_proveedores pp1
            WHERE pp1.producto_id = pp0.producto_id AND pp1.es_principal = 1
        )
    ) p_pend
);

-- 4. Garantía de unicidad: máximo un es_principal = 1 por producto_id
UPDATE producto_proveedores
SET es_principal = 0
WHERE es_principal = 1
  AND id NOT IN (
      SELECT (
          SELECT ppk.id
          FROM producto_proveedores ppk
          WHERE ppk.producto_id = grp.producto_id AND ppk.es_principal = 1
          ORDER BY
              REPLACE(RTRIM(COALESCE(TRIM(ppk.fecha_actualizacion_costo), ''), 'Zz'), 'T', ' ') DESC,
              CASE WHEN ppk.costo > 0 THEN 0 ELSE 1 END ASC,
              ppk.costo ASC,
              ppk.id ASC
          LIMIT 1
      )
      FROM (
          SELECT producto_id
          FROM producto_proveedores
          WHERE es_principal = 1
          GROUP BY producto_id
      ) grp
  );

-- 5. Registro en _schema_migrations
INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en)
VALUES (16, '016_producto_proveedores_es_principal', datetime('now'));

COMMIT;
