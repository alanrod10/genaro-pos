/**
 * Módulo de Control de Stock Selectivo (opt-in, Migración 019) para Cloudflare Worker.
 * Paridad 100% con db/stock.py (FastAPI) manteniendo consumo O(1) de subrequests hacia Turso.
 */

export function round3(valor) {
  const num = Number(valor);
  if (!Number.isFinite(num)) {
    throw new Error(`INVALID_INPUT: Valor numérico de stock inválido: ${valor}`);
  }
  const res = Math.round(num * 1000) / 1000;
  return Object.is(res, -0) ? 0 : res;
}

export function round2(valor) {
  const num = Number(valor ?? 0);
  if (!Number.isFinite(num)) return 0;
  const res = Math.round(num * 100) / 100;
  return Object.is(res, -0) ? 0 : res;
}

export function formatearFechaJujuyWorker(utcStr) {
  if (!utcStr) return "";
  const raw = String(utcStr).trim();
  if (!raw) return "";
  try {
    let iso = raw;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(iso) && !iso.includes("T")) {
      iso = iso.replace(" ", "T") + "Z";
    }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return raw;
    // America/Argentina/Jujuy = UTC-3 fijo (sin horario de verano)
    const jujuy = new Date(d.getTime() - 3 * 60 * 60 * 1000);
    const dd = String(jujuy.getUTCDate()).padStart(2, "0");
    const mm = String(jujuy.getUTCMonth() + 1).padStart(2, "0");
    const yyyy = jujuy.getUTCFullYear();
    const hh = String(jujuy.getUTCHours()).padStart(2, "0");
    const mi = String(jujuy.getUTCMinutes()).padStart(2, "0");
    const ss = String(jujuy.getUTCSeconds()).padStart(2, "0");
    return `${dd}/${mm}/${yyyy} ${hh}:${mi}:${ss}`;
  } catch {
    return raw;
  }
}

export function calcularEstadoStockWorker(stockActual, stockMinimo) {
  if (stockActual <= 0) return "sin_stock";
  if (stockMinimo > 0 && stockActual <= stockMinimo) return "bajo";
  return "ok";
}

function mapearItemStockWorker(r) {
  const id = Number(r.id);
  const costoVigente = round2(r.costo ?? 0);
  const precioVenta = round2(r.precio_dia ?? r.precio_venta ?? 0);
  const controlaStock = Number(r.controla_stock ?? 0) === 1 ? 1 : 0;
  const stockActual = round3(r.stock_actual ?? 0);
  const stockMinimo = round3(r.stock_minimo ?? 0);
  const fechaRaw = r.fecha_stock_actualizado;
  const fechaAct =
    fechaRaw !== null && fechaRaw !== undefined && String(fechaRaw).trim()
      ? String(fechaRaw).trim()
      : null;

  const estado = calcularEstadoStockWorker(stockActual, stockMinimo);
  const valorizado = round2(Math.max(stockActual, 0) * costoVigente);

  return {
    id,
    id_producto: id,
    nombre: String(r.nombre || "").trim(),
    categoria: String(r.categoria || "Otro").trim(),
    proveedor: String(r.proveedor || "General").trim(),
    unidad: String(r.unidad || "Unidad").trim(),
    costo_vigente: costoVigente,
    precio_venta: precioVenta,
    controla_stock: controlaStock,
    stock_actual: stockActual,
    stock_minimo: stockMinimo,
    fecha_stock_actualizado: fechaAct,
    fecha_stock_actualizado_jujuy: fechaAct ? formatearFechaJujuyWorker(fechaAct) : null,
    estado_stock: estado,
    valorizado,
  };
}

function esErrorEsquemaStockFaltante(err) {
  const msg = String(err?.message || "").toLowerCase();
  return (
    msg.includes("no such table: stock_movimientos") ||
    msg.includes("no such column: controla_stock") ||
    msg.includes("no such column: stock_actual") ||
    msg.includes("no such column: stock_minimo") ||
    msg.includes("no such column: fecha_stock_actualizado")
  );
}

export async function listarStockWorker(
  client,
  { q = null, categoria = null, proveedor = null, solo_alertas = false } = {}
) {
  let sql = `
    SELECT
      id, nombre,
      COALESCE(categoria, 'Otro') as categoria,
      COALESCE(proveedor, 'General') as proveedor,
      COALESCE(unidad, 'Unidad') as unidad,
      COALESCE(costo, 0) as costo,
      COALESCE(precio_dia, 0) as precio_dia,
      COALESCE(controla_stock, 0) as controla_stock,
      COALESCE(stock_actual, 0) as stock_actual,
      COALESCE(stock_minimo, 0) as stock_minimo,
      fecha_stock_actualizado
    FROM productos
    WHERE activo = 1 AND COALESCE(controla_stock, 0) = 1
  `;
  const args = [];
  if (q && String(q).trim()) {
    sql += " AND LOWER(nombre) LIKE ?";
    args.push(`%${String(q).trim().toLowerCase()}%`);
  }
  if (categoria && String(categoria).trim()) {
    sql += " AND LOWER(categoria) = ?";
    args.push(String(categoria).trim().toLowerCase());
  }
  if (proveedor && String(proveedor).trim()) {
    sql += " AND LOWER(proveedor) = ?";
    args.push(String(proveedor).trim().toLowerCase());
  }
  sql += " ORDER BY LOWER(nombre) ASC, id ASC;";

  let rs;
  try {
    rs = await client.execute({ sql, args });
  } catch (err) {
    if (esErrorEsquemaStockFaltante(err)) {
      throw new Error(
        "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
      );
    }
    throw err;
  }

  const todos = rs.rows.map(mapearItemStockWorker);
  let sinStockONeg = 0;
  let bajoMinimo = 0;
  let okCount = 0;
  let valorizadoTotal = 0;
  for (const it of todos) {
    if (it.estado_stock === "sin_stock") sinStockONeg++;
    else if (it.estado_stock === "bajo") bajoMinimo++;
    else okCount++;
    valorizadoTotal += it.valorizado;
  }
  valorizadoTotal = round2(valorizadoTotal);

  const items = solo_alertas
    ? todos.filter((it) => it.estado_stock === "sin_stock" || it.estado_stock === "bajo")
    : todos;

  return {
    items,
    resumen: {
      total_controlados: todos.length,
      sin_stock_o_negativo: sinStockONeg,
      bajo_minimo: bajoMinimo,
      ok: okCount,
      valorizado_total: valorizadoTotal,
    },
  };
}

/**
 * Configura stock en lote (1..N productos) en exactamente 2 subrequests (1 batch read + 1 batch write).
 */
export async function configurarStockMasivoWorker(client, body, usuario = "sistema") {
  const rawItems = body?.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("INVALID_INPUT: Debe enviar al menos un producto para configurar.");
  }

  const normalizados = rawItems.map((raw, idx) => {
    const pos = idx + 1;
    const pid = Number(raw?.producto_id);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error(`INVALID_INPUT: Elemento #${pos}: producto_id inválido.`);
    }
    const rawCtrl = raw?.controla_stock;
    let ctrl;
    if (typeof rawCtrl === "boolean") {
      ctrl = rawCtrl ? 1 : 0;
    } else if (rawCtrl === 0 || rawCtrl === 1 || rawCtrl === "0" || rawCtrl === "1") {
      ctrl = Number(rawCtrl) === 1 ? 1 : 0;
    } else {
      throw new Error(`INVALID_INPUT: Elemento #${pos}: controla_stock debe ser 0/1 o booleano.`);
    }

    let stockInicial = null;
    if (
      raw?.stock_inicial !== undefined &&
      raw?.stock_inicial !== null &&
      !(typeof raw.stock_inicial === "string" && raw.stock_inicial.trim() === "")
    ) {
      stockInicial = round3(raw.stock_inicial);
    }

    let stockMinimo = null;
    if (
      raw?.stock_minimo !== undefined &&
      raw?.stock_minimo !== null &&
      !(typeof raw.stock_minimo === "string" && raw.stock_minimo.trim() === "")
    ) {
      stockMinimo = round3(raw.stock_minimo);
      if (stockMinimo < 0) {
        throw new Error(`INVALID_INPUT: Elemento #${pos}: stock_minimo no puede ser negativo.`);
      }
    }

    return {
      producto_id: pid,
      controla_stock: ctrl,
      stock_inicial: stockInicial,
      stock_minimo: stockMinimo,
    };
  });

  const uniquePids = [...new Set(normalizados.map((i) => i.producto_id))];
  const placeholders = uniquePids.map(() => "?").join(", ");

  // Subrequest 1: Lectura en 1 solo batch
  let readRes;
  try {
    readRes = await client.batch(
      [
        {
          sql: `SELECT
                  id, nombre,
                  COALESCE(categoria, 'Otro') as categoria,
                  COALESCE(proveedor, 'General') as proveedor,
                  COALESCE(unidad, 'Unidad') as unidad,
                  COALESCE(costo, 0) as costo,
                  COALESCE(precio_dia, 0) as precio_dia,
                  COALESCE(controla_stock, 0) as controla_stock,
                  COALESCE(stock_actual, 0) as stock_actual,
                  COALESCE(stock_minimo, 0) as stock_minimo,
                  fecha_stock_actualizado
                FROM productos
                WHERE id IN (${placeholders});`,
          args: uniquePids,
        },
      ],
      "read"
    );
  } catch (err) {
    if (esErrorEsquemaStockFaltante(err)) {
      throw new Error(
        "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
      );
    }
    throw err;
  }

  const prodMap = new Map();
  for (const row of readRes[0].rows) {
    prodMap.set(Number(row.id), {
      id: Number(row.id),
      nombre: row.nombre,
      categoria: row.categoria,
      proveedor: row.proveedor,
      unidad: row.unidad,
      costo: Number(row.costo ?? 0),
      precio_dia: Number(row.precio_dia ?? 0),
      controla_stock: Number(row.controla_stock ?? 0) === 1 ? 1 : 0,
      stock_actual: round3(row.stock_actual ?? 0),
      stock_minimo: round3(row.stock_minimo ?? 0),
      fecha_stock_actualizado: row.fecha_stock_actualizado ? String(row.fecha_stock_actualizado) : null,
    });
  }

  const faltantes = uniquePids.filter((pid) => !prodMap.has(pid));
  if (faltantes.length > 0) {
    throw new Error(`NOT_FOUND: No se encontraron los productos con ID: ${faltantes.join(", ")}.`);
  }

  const nowIso = new Date().toISOString();
  const writeStmts = [];
  let movimientosCreados = 0;
  const actualizadosOrder = [];

  for (const item of normalizados) {
    const pid = item.producto_id;
    const st = prodMap.get(pid);

    if (item.controla_stock === 1) {
      const nuevoMin = item.stock_minimo !== null ? item.stock_minimo : st.stock_minimo;
      const stockAnt = st.stock_actual;
      if (item.stock_inicial !== null) {
        const nuevoStock = item.stock_inicial;
        writeStmts.push({
          sql: `UPDATE productos
                SET controla_stock = 1,
                    stock_actual = ?,
                    stock_minimo = ?,
                    fecha_stock_actualizado = ?
                WHERE id = ?;`,
          args: [nuevoStock, nuevoMin, nowIso, pid],
        });
        if (Math.abs(nuevoStock - stockAnt) > 1e-9) {
          const delta = round3(nuevoStock - stockAnt);
          writeStmts.push({
            sql: `INSERT INTO stock_movimientos (
                    producto_id, fecha_hora_utc, tipo, cantidad_delta,
                    stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                    motivo, usuario
                  )
                  VALUES (?, ?, 'stock_inicial', ?, ?, ?, 'manual', NULL, ?, ?);`,
            args: [pid, nowIso, delta, stockAnt, nuevoStock, "Stock inicial", usuario || "sistema"],
          });
          movimientosCreados++;
        }
        st.stock_actual = nuevoStock;
        st.fecha_stock_actualizado = nowIso;
      } else {
        const fechaFinal = st.fecha_stock_actualizado || nowIso;
        writeStmts.push({
          sql: `UPDATE productos
                SET controla_stock = 1,
                    stock_minimo = ?,
                    fecha_stock_actualizado = ?
                WHERE id = ?;`,
          args: [nuevoMin, fechaFinal, pid],
        });
        st.fecha_stock_actualizado = fechaFinal;
      }
      st.controla_stock = 1;
      st.stock_minimo = nuevoMin;
    } else {
      // Apagar control preservando kardex histórico
      writeStmts.push({
        sql: "UPDATE productos SET controla_stock = 0 WHERE id = ?;",
        args: [pid],
      });
      st.controla_stock = 0;
    }

    if (!actualizadosOrder.includes(pid)) {
      actualizadosOrder.push(pid);
    }
  }

  // Subrequest 2: Escritura atómica en 1 solo batch
  if (writeStmts.length > 0) {
    try {
      await client.batch(writeStmts, "write");
    } catch (err) {
      if (esErrorEsquemaStockFaltante(err)) {
        throw new Error(
          "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
        );
      }
      throw err;
    }
  }

  const resItems = actualizadosOrder.map((pid) => mapearItemStockWorker(prodMap.get(pid)));

  return {
    actualizados: actualizadosOrder.length,
    movimientos_creados: movimientosCreados,
    items: resItems,
    mensaje: `Configuración de stock actualizada para ${actualizadosOrder.length} producto(s).`,
  };
}

export async function actualizarStockMinimoWorker(client, productoId, body, usuario = "sistema") {
  const pid = Number(productoId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }
  const valMin = round3(body?.stock_minimo);
  if (valMin < 0) {
    throw new Error("INVALID_INPUT: El stock mínimo no puede ser negativo.");
  }

  let rs;
  try {
    rs = await client.execute({
      sql: `SELECT
              id, nombre,
              COALESCE(categoria, 'Otro') as categoria,
              COALESCE(proveedor, 'General') as proveedor,
              COALESCE(unidad, 'Unidad') as unidad,
              COALESCE(costo, 0) as costo,
              COALESCE(precio_dia, 0) as precio_dia,
              COALESCE(controla_stock, 0) as controla_stock,
              COALESCE(stock_actual, 0) as stock_actual,
              COALESCE(stock_minimo, 0) as stock_minimo,
              fecha_stock_actualizado
            FROM productos
            WHERE id = ?;`,
      args: [pid],
    });
  } catch (err) {
    if (esErrorEsquemaStockFaltante(err)) {
      throw new Error(
        "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
      );
    }
    throw err;
  }

  if (rs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }

  await client.execute({
    sql: "UPDATE productos SET stock_minimo = ? WHERE id = ?;",
    args: [valMin, pid],
  });

  const row = { ...rs.rows[0], stock_minimo: valMin };
  return mapearItemStockWorker(row);
}

export async function registrarConteoFisicoWorker(client, productoId, body, usuario = "sistema") {
  const pid = Number(productoId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }
  const nuevoStock = round3(body?.stock_fisico);
  const motivoFinal =
    body?.motivo !== undefined && body?.motivo !== null && String(body.motivo).trim()
      ? String(body.motivo).trim()
      : "Conteo físico";

  let rs;
  try {
    rs = await client.execute({
      sql: `SELECT
              id, nombre,
              COALESCE(categoria, 'Otro') as categoria,
              COALESCE(proveedor, 'General') as proveedor,
              COALESCE(unidad, 'Unidad') as unidad,
              COALESCE(costo, 0) as costo,
              COALESCE(precio_dia, 0) as precio_dia,
              COALESCE(controla_stock, 0) as controla_stock,
              COALESCE(stock_actual, 0) as stock_actual,
              COALESCE(stock_minimo, 0) as stock_minimo,
              fecha_stock_actualizado
            FROM productos
            WHERE id = ?;`,
      args: [pid],
    });
  } catch (err) {
    if (esErrorEsquemaStockFaltante(err)) {
      throw new Error(
        "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
      );
    }
    throw err;
  }

  if (rs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }
  const prod = rs.rows[0];
  if (Number(prod.controla_stock ?? 0) !== 1) {
    throw new Error("INVALID_INPUT: El producto no tiene el control de stock activado.");
  }

  const stockAnterior = round3(prod.stock_actual ?? 0);
  const delta = round3(nuevoStock - stockAnterior);
  const nowIso = new Date().toISOString();

  const batchRes = await client.batch(
    [
      {
        sql: "UPDATE productos SET stock_actual = ?, fecha_stock_actualizado = ? WHERE id = ?;",
        args: [nuevoStock, nowIso, pid],
      },
      {
        sql: `INSERT INTO stock_movimientos (
                producto_id, fecha_hora_utc, tipo, cantidad_delta,
                stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                motivo, usuario
              )
              VALUES (?, ?, 'conteo_fisico', ?, ?, ?, 'manual', NULL, ?, ?)
              RETURNING id;`,
        args: [pid, nowIso, delta, stockAnterior, nuevoStock, motivoFinal, usuario || "sistema"],
      },
    ],
    "write"
  );

  const movId = Number(batchRes[1]?.rows?.[0]?.id ?? batchRes[1]?.lastInsertRowid ?? 0);
  const itemOut = mapearItemStockWorker({
    ...prod,
    stock_actual: nuevoStock,
    fecha_stock_actualizado: nowIso,
  });

  return {
    item: itemOut,
    movimiento: {
      id: movId,
      producto_id: pid,
      fecha_hora_utc: nowIso,
      fecha_hora_jujuy: formatearFechaJujuyWorker(nowIso),
      tipo: "conteo_fisico",
      cantidad_delta: delta,
      stock_anterior: stockAnterior,
      stock_nuevo: nuevoStock,
      referencia_tipo: "manual",
      referencia_id: null,
      motivo: motivoFinal,
      usuario: usuario || "sistema",
    },
    mensaje: `Conteo físico registrado para '${itemOut.nombre}'.`,
  };
}

export async function registrarAjusteStockWorker(client, productoId, body, usuario = "sistema") {
  const pid = Number(productoId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }

  const tipoNorm = String(body?.tipo || "").trim().toLowerCase();
  if (tipoNorm !== "ajuste_manual" && tipoNorm !== "merma") {
    throw new Error("INVALID_INPUT: El tipo de ajuste debe ser 'ajuste_manual' o 'merma'.");
  }
  const rawDelta = round3(body?.cantidad_delta);
  if (Math.abs(rawDelta) <= 1e-9) {
    throw new Error("INVALID_INPUT: La cantidad de ajuste no puede ser cero.");
  }
  const motivoClean = String(body?.motivo || "").trim();
  if (!motivoClean) {
    throw new Error("INVALID_INPUT: El motivo del ajuste es obligatorio.");
  }

  const delta = tipoNorm === "merma" ? round3(-Math.abs(rawDelta)) : rawDelta;

  let rs;
  try {
    rs = await client.execute({
      sql: `SELECT
              id, nombre,
              COALESCE(categoria, 'Otro') as categoria,
              COALESCE(proveedor, 'General') as proveedor,
              COALESCE(unidad, 'Unidad') as unidad,
              COALESCE(costo, 0) as costo,
              COALESCE(precio_dia, 0) as precio_dia,
              COALESCE(controla_stock, 0) as controla_stock,
              COALESCE(stock_actual, 0) as stock_actual,
              COALESCE(stock_minimo, 0) as stock_minimo,
              fecha_stock_actualizado
            FROM productos
            WHERE id = ?;`,
      args: [pid],
    });
  } catch (err) {
    if (esErrorEsquemaStockFaltante(err)) {
      throw new Error(
        "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
      );
    }
    throw err;
  }

  if (rs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }
  const prod = rs.rows[0];
  if (Number(prod.controla_stock ?? 0) !== 1) {
    throw new Error("INVALID_INPUT: El producto no tiene el control de stock activado.");
  }

  const stockAnterior = round3(prod.stock_actual ?? 0);
  const stockNuevo = round3(stockAnterior + delta);
  const nowIso = new Date().toISOString();

  const batchRes = await client.batch(
    [
      {
        sql: "UPDATE productos SET stock_actual = ?, fecha_stock_actualizado = ? WHERE id = ?;",
        args: [stockNuevo, nowIso, pid],
      },
      {
        sql: `INSERT INTO stock_movimientos (
                producto_id, fecha_hora_utc, tipo, cantidad_delta,
                stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                motivo, usuario
              )
              VALUES (?, ?, ?, ?, ?, ?, 'manual', NULL, ?, ?)
              RETURNING id;`,
        args: [pid, nowIso, tipoNorm, delta, stockAnterior, stockNuevo, motivoClean, usuario || "sistema"],
      },
    ],
    "write"
  );

  const movId = Number(batchRes[1]?.rows?.[0]?.id ?? batchRes[1]?.lastInsertRowid ?? 0);
  const itemOut = mapearItemStockWorker({
    ...prod,
    stock_actual: stockNuevo,
    fecha_stock_actualizado: nowIso,
  });

  return {
    item: itemOut,
    movimiento: {
      id: movId,
      producto_id: pid,
      fecha_hora_utc: nowIso,
      fecha_hora_jujuy: formatearFechaJujuyWorker(nowIso),
      tipo: tipoNorm,
      cantidad_delta: delta,
      stock_anterior: stockAnterior,
      stock_nuevo: stockNuevo,
      referencia_tipo: "manual",
      referencia_id: null,
      motivo: motivoClean,
      usuario: usuario || "sistema",
    },
    mensaje: `Ajuste de stock registrado para '${itemOut.nombre}'.`,
  };
}

export async function listarMovimientosStockWorker(client, productoId, { limit = 50, offset = 0 } = {}) {
  const pid = Number(productoId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }
  const lim = Math.max(1, Math.min(Number(limit || 50), 200));
  const off = Math.max(0, Number(offset || 0));

  let readRes;
  try {
    readRes = await client.batch(
      [
        {
          sql: `SELECT id, nombre,
                       COALESCE(controla_stock, 0) as controla_stock,
                       COALESCE(stock_actual, 0) as stock_actual,
                       COALESCE(stock_minimo, 0) as stock_minimo
                FROM productos
                WHERE id = ?;`,
          args: [pid],
        },
        {
          sql: "SELECT COUNT(*) as total FROM stock_movimientos WHERE producto_id = ?;",
          args: [pid],
        },
        {
          sql: `SELECT id, producto_id, fecha_hora_utc, tipo, cantidad_delta,
                       stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                       motivo, usuario
                FROM stock_movimientos
                WHERE producto_id = ?
                ORDER BY fecha_hora_utc DESC, id DESC
                LIMIT ? OFFSET ?;`,
          args: [pid, lim, off],
        },
      ],
      "read"
    );
  } catch (err) {
    if (esErrorEsquemaStockFaltante(err)) {
      throw new Error(
        "SCHEMA_NOT_READY: El esquema de control de stock no está preparado (requiere migración 019)."
      );
    }
    throw err;
  }

  if (readRes[0].rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${productoId}.`);
  }
  const prod = readRes[0].rows[0];
  const total = Number(readRes[1].rows[0]?.total || 0);
  const movimientos = readRes[2].rows.map((r) => {
    const tsUtc = String(r.fecha_hora_utc || "");
    return {
      id: Number(r.id),
      producto_id: Number(r.producto_id),
      fecha_hora_utc: tsUtc,
      fecha_hora_jujuy: formatearFechaJujuyWorker(tsUtc),
      tipo: String(r.tipo || ""),
      cantidad_delta: round3(r.cantidad_delta ?? 0),
      stock_anterior: round3(r.stock_anterior ?? 0),
      stock_nuevo: round3(r.stock_nuevo ?? 0),
      referencia_tipo: r.referencia_tipo !== null && r.referencia_tipo !== undefined ? String(r.referencia_tipo) : null,
      referencia_id: r.referencia_id !== null && r.referencia_id !== undefined ? String(r.referencia_id) : null,
      motivo: r.motivo !== null && r.motivo !== undefined ? String(r.motivo) : null,
      usuario: r.usuario !== null && r.usuario !== undefined ? String(r.usuario) : null,
    };
  });

  return {
    producto_id: pid,
    producto_nombre: String(prod.nombre || "").trim(),
    controla_stock: Number(prod.controla_stock ?? 0) === 1 ? 1 : 0,
    stock_actual: round3(prod.stock_actual ?? 0),
    stock_minimo: round3(prod.stock_minimo ?? 0),
    total,
    limit: lim,
    offset: off,
    movimientos,
  };
}
