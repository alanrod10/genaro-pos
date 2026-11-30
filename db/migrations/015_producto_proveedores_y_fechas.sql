-- Migración aditiva 015: Soporte multi-preventista (producto_proveedores)
-- y trazabilidad independiente de fechas de actualización de costo y precio de venta.
-- Segura, idempotente y sin fechas inventadas para registros históricos.

BEGIN;

-- 1. Columnas independientes de última actualización en productos
ALTER TABLE productos ADD COLUMN fecha_costo_actualizado TEXT;
ALTER TABLE productos ADD COLUMN fecha_precio_actualizado TEXT;

-- 2. Recuperación histórica real desde productos_auditoria (sin inventar fechas).
--    Si no existe evidencia histórica de cambio real, permanece NULL ("Sin registro").
UPDATE productos
SET fecha_costo_actualizado = (
    SELECT pa.fecha_utc
    FROM productos_auditoria pa
    WHERE pa.producto_id = productos.id
      AND pa.valores_nuevos IS NOT NULL
      AND json_valid(pa.valores_nuevos) = 1
      AND COALESCE(
            json_extract(pa.valores_nuevos, '$.costo'),
            json_extract(pa.valores_nuevos, '$.COSTO'),
            json_extract(pa.valores_nuevos, '$.costo_unitario')
          ) IS NOT NULL
      AND (
            pa.accion = 'CREAR'
            OR (
                pa.accion = 'EDITAR'
                AND pa.valores_anteriores IS NOT NULL
                AND json_valid(pa.valores_anteriores) = 1
                AND COALESCE(
                      json_extract(pa.valores_anteriores, '$.costo'),
                      json_extract(pa.valores_anteriores, '$.COSTO'),
                      json_extract(pa.valores_anteriores, '$.costo_unitario')
                    ) IS NOT NULL
                AND ABS(
                      CAST(COALESCE(
                        json_extract(pa.valores_nuevos, '$.costo'),
                        json_extract(pa.valores_nuevos, '$.COSTO'),
                        json_extract(pa.valores_nuevos, '$.costo_unitario')
                      ) AS REAL)
                      - CAST(COALESCE(
                        json_extract(pa.valores_anteriores, '$.costo'),
                        json_extract(pa.valores_anteriores, '$.COSTO'),
                        json_extract(pa.valores_anteriores, '$.costo_unitario')
                      ) AS REAL)
                    ) > 0.0001
            )
            OR (
                pa.accion = 'EDITAR'
                AND pa.valores_anteriores IS NULL
                AND (
                    json_extract(pa.valores_nuevos, '$.nombre') IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM productos_auditoria prev
                        WHERE prev.id = (
                            SELECT MAX(p2.id)
                            FROM productos_auditoria p2
                            WHERE p2.producto_id = pa.producto_id
                              AND p2.accion IN ('CREAR', 'EDITAR')
                              AND p2.id < pa.id
                        )
                          AND prev.valores_nuevos IS NOT NULL
                          AND json_valid(prev.valores_nuevos) = 1
                          AND COALESCE(
                                json_extract(prev.valores_nuevos, '$.costo'),
                                json_extract(prev.valores_nuevos, '$.COSTO'),
                                json_extract(prev.valores_nuevos, '$.costo_unitario')
                              ) IS NOT NULL
                          AND ABS(
                                CAST(COALESCE(
                                  json_extract(pa.valores_nuevos, '$.costo'),
                                  json_extract(pa.valores_nuevos, '$.COSTO'),
                                  json_extract(pa.valores_nuevos, '$.costo_unitario')
                                ) AS REAL)
                                - CAST(COALESCE(
                                  json_extract(prev.valores_nuevos, '$.costo'),
                                  json_extract(prev.valores_nuevos, '$.COSTO'),
                                  json_extract(prev.valores_nuevos, '$.costo_unitario')
                                ) AS REAL)
                              ) > 0.0001
                    )
                )
            )
      )
    ORDER BY pa.id DESC
    LIMIT 1
);

UPDATE productos
SET fecha_precio_actualizado = (
    SELECT pa.fecha_utc
    FROM productos_auditoria pa
    WHERE pa.producto_id = productos.id
      AND pa.valores_nuevos IS NOT NULL
      AND json_valid(pa.valores_nuevos) = 1
      AND COALESCE(
            json_extract(pa.valores_nuevos, '$.precio_venta'),
            json_extract(pa.valores_nuevos, '$.precio_dia'),
            json_extract(pa.valores_nuevos, '$.PRECIO_DIA'),
            json_extract(pa.valores_nuevos, '$.precio')
          ) IS NOT NULL
      AND (
            pa.accion = 'CREAR'
            OR (
                pa.accion = 'EDITAR'
                AND pa.valores_anteriores IS NOT NULL
                AND json_valid(pa.valores_anteriores) = 1
                AND COALESCE(
                      json_extract(pa.valores_anteriores, '$.precio_venta'),
                      json_extract(pa.valores_anteriores, '$.precio_dia'),
                      json_extract(pa.valores_anteriores, '$.PRECIO_DIA'),
                      json_extract(pa.valores_anteriores, '$.precio')
                    ) IS NOT NULL
                AND ABS(
                      CAST(COALESCE(
                        json_extract(pa.valores_nuevos, '$.precio_venta'),
                        json_extract(pa.valores_nuevos, '$.precio_dia'),
                        json_extract(pa.valores_nuevos, '$.PRECIO_DIA'),
                        json_extract(pa.valores_nuevos, '$.precio')
                      ) AS REAL)
                      - CAST(COALESCE(
                        json_extract(pa.valores_anteriores, '$.precio_venta'),
                        json_extract(pa.valores_anteriores, '$.precio_dia'),
                        json_extract(pa.valores_anteriores, '$.PRECIO_DIA'),
                        json_extract(pa.valores_anteriores, '$.precio')
                      ) AS REAL)
                    ) > 0.0001
            )
            OR (
                pa.accion = 'EDITAR'
                AND pa.valores_anteriores IS NULL
                AND (
                    json_extract(pa.valores_nuevos, '$.nombre') IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM productos_auditoria prev
                        WHERE prev.id = (
                            SELECT MAX(p2.id)
                            FROM productos_auditoria p2
                            WHERE p2.producto_id = pa.producto_id
                              AND p2.accion IN ('CREAR', 'EDITAR')
                              AND p2.id < pa.id
                        )
                          AND prev.valores_nuevos IS NOT NULL
                          AND json_valid(prev.valores_nuevos) = 1
                          AND COALESCE(
                                json_extract(prev.valores_nuevos, '$.precio_venta'),
                                json_extract(prev.valores_nuevos, '$.precio_dia'),
                                json_extract(prev.valores_nuevos, '$.PRECIO_DIA'),
                                json_extract(prev.valores_nuevos, '$.precio')
                              ) IS NOT NULL
                          AND ABS(
                                CAST(COALESCE(
                                  json_extract(pa.valores_nuevos, '$.precio_venta'),
                                  json_extract(pa.valores_nuevos, '$.precio_dia'),
                                  json_extract(pa.valores_nuevos, '$.PRECIO_DIA'),
                                  json_extract(pa.valores_nuevos, '$.precio')
                                ) AS REAL)
                                - CAST(COALESCE(
                                  json_extract(prev.valores_nuevos, '$.precio_venta'),
                                  json_extract(prev.valores_nuevos, '$.precio_dia'),
                                  json_extract(prev.valores_nuevos, '$.PRECIO_DIA'),
                                  json_extract(prev.valores_nuevos, '$.precio')
                                ) AS REAL)
                              ) > 0.0001
                    )
                )
            )
      )
    ORDER BY pa.id DESC
    LIMIT 1
);

-- 3. Tabla de cotizaciones por preventista (1 producto -> N preventistas)
CREATE TABLE IF NOT EXISTS producto_proveedores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producto_id INTEGER NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
    proveedor TEXT NOT NULL,
    costo REAL NOT NULL CHECK(costo >= 0),
    nota TEXT,
    fecha_actualizacion_costo TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(producto_id, proveedor COLLATE NOCASE)
);

CREATE INDEX IF NOT EXISTS idx_producto_proveedores_producto
    ON producto_proveedores(producto_id);

-- 4. Backfill seguro e idempotente sin inventar fecha actual
INSERT OR IGNORE INTO producto_proveedores (
    producto_id,
    proveedor,
    costo,
    nota,
    fecha_actualizacion_costo
)
SELECT
    id,
    TRIM(proveedor),
    costo,
    NULL,
    fecha_costo_actualizado
FROM productos
WHERE TRIM(COALESCE(proveedor, '')) != '';

-- 5. Registro en control de versiones de esquema
INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en)
VALUES (15, '015_producto_proveedores_y_fechas', datetime('now'));

COMMIT;
