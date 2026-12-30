/**
 * Adaptador completo de Base de Datos para GenaroPOS (libSQL / Turso).
 * Implementa el 100% de los esquemas canónicos, transacciones y consultas requeridas
 * por la API de GenaroPOS en Staging y producción.
 */

import { clasificarServicio } from "../finance/financial_engine.js";
import { clasificarCondicionPagoResumenWorker } from "./receptions.js";
import {
  tesoreriaEstaActivaWorker,
  solicitarPreReservaPrepayWorker,
  confirmarPreReservaComercialWorker,
  cancelarPreReservaPrepayWorker,
  aplicarLiquidacionPrepayOutboxWorker,
  ejecutarCircuitoServicioTesoreriaWorker,
} from "./tesoreria_worker.js";

export function normalizarFechaIsoJujuy(fechaStr = null) {
  if (fechaStr && typeof fechaStr === "string") {
    const clean = fechaStr.trim().split(" ")[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      return clean;
    }
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(clean)) {
      const [d, m, y] = clean.split("/").map(Number);
      const pad = (n) => String(n).padStart(2, "0");
      return `${y}-${pad(m)}-${pad(d)}`;
    }
  }
  const now = new Date();
  const jujuyOffsetMs = -3 * 60 * 60 * 1000;
  const jujuyNow = new Date(now.getTime() + jujuyOffsetMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${jujuyNow.getUTCFullYear()}-${pad(jujuyNow.getUTCMonth() + 1)}-${pad(jujuyNow.getUTCDate())}`;
}

export function normalizarFechaHoraUtc(valor = null) {
  if (!valor || typeof valor !== "string" || !valor.trim()) {
    return new Date().toISOString();
  }
  const s = valor.trim();
  // Formato argentino DD/MM/YYYY HH:MM:SS o DD/MM/YYYY HH:MM o DD/MM/YYYY
  const mAr = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (mAr) {
    const [, d, m, y, hh = "00", mm = "00", ss = "00"] = mAr;
    const utcMs = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh) + 3, Number(mm), Number(ss));
    return new Date(utcMs).toISOString();
  }
  const parsed = new Date(s.includes("T") ? s : s.replace(" ", "T") + (s.endsWith("Z") ? "" : "Z"));
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return new Date().toISOString();
}

export function formatearFechaLocalAr(utcStr) {
  if (!utcStr) return "";
  const parsed = new Date(String(utcStr).includes("T") ? utcStr : String(utcStr).replace(" ", "T") + "Z");
  if (Number.isNaN(parsed.getTime())) return String(utcStr);
  const jujuyMs = parsed.getTime() - 3 * 60 * 60 * 1000;
  const dt = new Date(jujuyMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(dt.getUTCDate())}/${pad(dt.getUTCMonth() + 1)}/${dt.getUTCFullYear()} ${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`;
}

export function obtenerRangoUtcDiaJujuy(fechaStr = null) {
  const iso = normalizarFechaIsoJujuy(fechaStr);
  const [y, m, d] = iso.split("-").map(Number);

  const pad = (n) => String(n).padStart(2, "0");
  const desdeUtc = `${y}-${pad(m)}-${pad(d)}T03:00:00.000Z`;

  const nextDay = new Date(Date.UTC(y, m - 1, d + 1));
  const ny = nextDay.getUTCFullYear();
  const nm = nextDay.getUTCMonth() + 1;
  const nd = nextDay.getUTCDate();
  const hastaUtc = `${ny}-${pad(nm)}-${pad(nd)}T02:59:59.999Z`;

  return { desdeUtc, hastaUtc, fechaJujuy: `${y}-${pad(m)}-${pad(d)}` };
}

export function obtenerVentanaUtc19DiaJujuy(fechaStr = null) {
  const iso = normalizarFechaIsoJujuy(fechaStr);
  const [y, m, d] = iso.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  const inicioUtc19 = `${y}-${pad(m)}-${pad(d)} 03:00:00`;
  const nextDay = new Date(Date.UTC(y, m - 1, d + 1));
  const finUtc19 = `${nextDay.getUTCFullYear()}-${pad(nextDay.getUTCMonth() + 1)}-${pad(nextDay.getUTCDate())} 03:00:00`;
  return { inicioUtc19, finUtc19, fechaJujuy: iso };
}

export function enqueueOutboxStatement({ eventType, entityType, entityId, actionType, idempotencyKey, payload, createdAt = null }) {
  const eventId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `evt_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const now = createdAt || new Date().toISOString();
  return {
    sql: `INSERT OR IGNORE INTO commercial_events_outbox (
      event_id, event_type, entity_type, entity_id, action_type,
      idempotency_key, payload_canonical_hash, payload, status,
      retry_count, max_retries, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'cf_hash', ?, 'PENDING', 0, 5, ?, ?);`,
    args: [
      eventId,
      eventType,
      entityType,
      String(entityId),
      actionType,
      idempotencyKey,
      JSON.stringify(payload),
      now,
      now,
    ],
  };
}

// --- Módulo Catálogo ---
function normalizarMontoWorker(valor) {
  if (valor === null || valor === undefined) return 0;
  const num = Number(valor);
  if (!Number.isFinite(num)) return 0;
  const rounded = Number(num.toFixed(2));
  return Number.isInteger(rounded) ? rounded : rounded;
}

function normalizarMontoOpcionalWorker(valor) {
  if (valor === null || valor === undefined) return null;
  if (typeof valor === "string" && !valor.trim()) return null;
  const num = Number(valor);
  if (!Number.isFinite(num)) return null;
  return Number(num.toFixed(2));
}

function huboCambioCostosWorker(cnAnt, cpAnt, cAnt, cnNuev, cpNuev, cNuev) {
  if (Math.abs(Number(cnAnt || 0) - Number(cnNuev || 0)) > 1e-6) return true;
  if (Math.abs(Number(cAnt || 0) - Number(cNuev || 0)) > 1e-6) return true;
  const antNull = cpAnt === null || cpAnt === undefined;
  const nuevNull = cpNuev === null || cpNuev === undefined;
  if (antNull !== nuevNull) return true;
  if (!antNull && !nuevNull && Math.abs(Number(cpAnt) - Number(cpNuev)) > 1e-6) return true;
  return false;
}

function validarParCostosWorker(costoNormalRaw, costoPromoRaw) {
  const cnNum = Number(costoNormalRaw);
  if (
    costoNormalRaw === null ||
    costoNormalRaw === undefined ||
    (typeof costoNormalRaw === "string" && !costoNormalRaw.trim()) ||
    !Number.isFinite(cnNum) ||
    cnNum < 0
  ) {
    throw new Error("INVALID_INPUT: El costo normal debe ser un número mayor o igual a cero.");
  }
  const costoNormal = Number(cnNum.toFixed(2));

  let costoPromo = null;
  const promoPresent =
    costoPromoRaw !== null &&
    costoPromoRaw !== undefined &&
    !(typeof costoPromoRaw === "string" && !costoPromoRaw.trim());

  if (promoPresent) {
    const cpNum = Number(costoPromoRaw);
    if (!Number.isFinite(cpNum)) {
      throw new Error("INVALID_INPUT: El costo con descuento (promo) debe ser un número válido.");
    }
    const cpRounded = Number(cpNum.toFixed(2));
    if (costoNormal <= 0) {
      throw new Error("INVALID_INPUT: Para cargar un costo con descuento (promo), el costo normal debe ser mayor a cero.");
    }
    if (cpRounded <= 0) {
      throw new Error("INVALID_INPUT: El costo con descuento (promo) debe ser mayor a cero.");
    }
    if (cpRounded >= costoNormal) {
      throw new Error("INVALID_INPUT: El costo con descuento (promo) debe ser estrictamente menor al costo normal.");
    }
    costoPromo = cpRounded;
  }

  const costo = costoPromo !== null ? costoPromo : costoNormal;
  return { costoNormal, costoPromo, costo };
}

function normalizarTsOrdenWorker(ts) {
  if (!ts) return "";
  return String(ts).trim().replace("T", " ").replace(/Z$/i, "");
}

function compararCotizacionesWorker(a, b) {
  const ca = Number(a.costo || 0);
  const cb = Number(b.costo || 0);
  if (Math.abs(ca - cb) > 1e-6) {
    return ca < cb ? -1 : 1;
  }
  const ta = normalizarTsOrdenWorker(a.fecha_actualizacion_costo);
  const tb = normalizarTsOrdenWorker(b.fecha_actualizacion_costo);
  if (Boolean(ta) !== Boolean(tb)) {
    return ta ? -1 : 1;
  }
  if (ta !== tb) {
    return ta > tb ? -1 : 1;
  }
  return Number(a.id || 0) - Number(b.id || 0);
}

function ordenarCotizacionesWorker(lista) {
  return [...lista].sort(compararCotizacionesWorker);
}

function compararFallbackRecienteWorker(a, b) {
  const ta = normalizarTsOrdenWorker(a.fecha_actualizacion_costo);
  const tb = normalizarTsOrdenWorker(b.fecha_actualizacion_costo);
  if (ta !== tb) {
    return ta > tb ? -1 : 1;
  }
  const ca = Number(a.costo || 0);
  const cb = Number(b.costo || 0);
  const pa = ca > 0 ? 0 : 1;
  const pb = cb > 0 ? 0 : 1;
  if (pa !== pb) {
    return pa < pb ? -1 : 1;
  }
  if (Math.abs(ca - cb) > 1e-6) {
    return ca < cb ? -1 : 1;
  }
  return Number(a.id || 0) - Number(b.id || 0);
}

function seleccionarFallbackMasRecienteWorker(cotizaciones) {
  if (!Array.isArray(cotizaciones) || cotizaciones.length === 0) return null;
  return [...cotizaciones].sort(compararFallbackRecienteWorker)[0];
}

async function columnasProductosWorker(client) {
  try {
    const rs = await client.execute("PRAGMA table_info('productos');");
    return new Set(rs.rows.map((r) => String(r.name).toLowerCase()));
  } catch {
    return new Set();
  }
}

async function tieneTablaProductoProveedoresWorker(client) {
  try {
    const rs = await client.execute(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='producto_proveedores';"
    );
    return rs.rows.length > 0;
  } catch {
    return false;
  }
}

async function columnasProductoProveedoresWorker(client) {
  const tieneTabla = await tieneTablaProductoProveedoresWorker(client);
  if (!tieneTabla) return new Set();
  try {
    const rs = await client.execute("PRAGMA table_info('producto_proveedores');");
    return new Set(rs.rows.map((r) => String(r.name).toLowerCase()));
  } catch {
    return new Set();
  }
}

async function tieneColumnaEsPrincipalWorker(client) {
  const cols = await columnasProductoProveedoresWorker(client);
  return cols.has("es_principal");
}

async function cargarProveedoresMapaWorker(client, prodId = null) {
  const tieneTabla = await tieneTablaProductoProveedoresWorker(client);
  if (!tieneTabla) return new Map();

  const colsPp = await columnasProductoProveedoresWorker(client);
  const colEp = colsPp.has("es_principal") ? "es_principal" : "0 as es_principal";
  const colCn = colsPp.has("costo_normal")
    ? "COALESCE(costo_normal, costo) as costo_normal"
    : "costo as costo_normal";
  const colCp = colsPp.has("costo_promo") ? "costo_promo" : "NULL as costo_promo";

  let rs;
  if (prodId !== null && prodId !== undefined) {
    rs = await client.execute({
      sql: `SELECT id, producto_id, proveedor, costo, nota, fecha_actualizacion_costo, ${colEp}, ${colCn}, ${colCp}
            FROM producto_proveedores
            WHERE producto_id = ?;`,
      args: [Number(prodId)],
    });
  } else {
    rs = await client.execute(
      `SELECT id, producto_id, proveedor, costo, nota, fecha_actualizacion_costo, ${colEp}, ${colCn}, ${colCp}
       FROM producto_proveedores;`
    );
  }

  const mapa = new Map();
  for (const row of rs.rows) {
    const pid = Number(row.producto_id);
    if (!mapa.has(pid)) mapa.set(pid, []);
    const notaStr = row.nota !== null && row.nota !== undefined ? String(row.nota).trim() : "";
    const fechaStr =
      row.fecha_actualizacion_costo !== null && row.fecha_actualizacion_costo !== undefined
        ? String(row.fecha_actualizacion_costo).trim()
        : "";
    const costoEf = normalizarMontoWorker(row.costo);
    const costoNormal =
      row.costo_normal !== null && row.costo_normal !== undefined
        ? normalizarMontoWorker(row.costo_normal)
        : costoEf;
    const costoPromo = normalizarMontoOpcionalWorker(row.costo_promo);
    mapa.get(pid).push({
      id: Number(row.id),
      proveedor: String(row.proveedor || "").trim(),
      costo: costoEf,
      costo_normal: costoNormal,
      costo_promo: costoPromo,
      nota: notaStr ? notaStr : null,
      fecha_actualizacion_costo: fechaStr ? fechaStr : null,
      es_principal: Number(row.es_principal || 0) === 1,
    });
  }

  for (const [pid, lista] of mapa.entries()) {
    mapa.set(pid, ordenarCotizacionesWorker(lista));
  }
  return mapa;
}

function mapearProductoWorker(p, proveedores = []) {
  const idNum = Number(p.id ?? p.id_producto);
  const costoVal = normalizarMontoWorker(p.costo ?? p.costo_unitario ?? 0);
  const costoNormalVal =
    p.costo_normal !== undefined && p.costo_normal !== null
      ? normalizarMontoWorker(p.costo_normal)
      : costoVal;
  const costoPromoVal =
    p.costo_promo !== undefined ? normalizarMontoOpcionalWorker(p.costo_promo) : null;
  const precioVal = Number(p.precio_dia ?? p.precio_venta ?? p.precio ?? 0);
  const margenRatio = costoVal > 0 ? Number(((precioVal - costoVal) / costoVal).toFixed(4)) : 0;
  const margenPct = costoVal > 0 ? Number((((precioVal - costoVal) / costoVal) * 100).toFixed(2)) : 0;
  const fcRaw = p.fecha_costo_actualizado !== undefined && p.fecha_costo_actualizado !== null
    ? String(p.fecha_costo_actualizado).trim()
    : "";
  const fpRaw = p.fecha_precio_actualizado !== undefined && p.fecha_precio_actualizado !== null
    ? String(p.fecha_precio_actualizado).trim()
    : "";
  const fechaAct = String(p.fecha_actualizacion ?? p.fecha_act ?? "");
  const fsRaw =
    p.fecha_stock_actualizado !== undefined && p.fecha_stock_actualizado !== null
      ? String(p.fecha_stock_actualizado).trim()
      : "";
  const controlaStockInt = Number(p.controla_stock ?? 0) === 1 || p.controla_stock === true ? 1 : 0;
  const stockActualVal = Math.round(Number(p.stock_actual ?? 0) * 1000) / 1000;
  const stockMinimoVal = Math.round(Number(p.stock_minimo ?? 0) * 1000) / 1000;

  return {
    ...p,
    id: idNum,
    id_producto: idNum,
    nombre: String(p.nombre || "").trim(),
    categoria: String(p.categoria || "Otro").trim(),
    categoria_nombre: String(p.categoria || "Otro").trim(),
    proveedor: String(p.proveedor || "General").trim(),
    unidad: String(p.unidad || "Unidad").trim(),
    costo: costoVal,
    costo_unitario: costoVal,
    costo_normal: costoNormalVal,
    costo_promo: costoPromoVal,
    precio: precioVal,
    precio_dia: precioVal,
    precio_noche: precioVal,
    precio_venta: precioVal,
    margen_pct: margenPct,
    margen_porcentaje: margenRatio,
    activo: Number(p.activo ?? 1),
    fecha_actualizacion: fechaAct,
    fecha_act: fechaAct,
    fecha_costo_actualizado: fcRaw || null,
    fecha_precio_actualizado: fpRaw || null,
    controla_stock: controlaStockInt,
    stock_actual: Object.is(stockActualVal, -0) ? 0 : stockActualVal,
    stock_minimo: Object.is(stockMinimoVal, -0) ? 0 : stockMinimoVal,
    fecha_stock_actualizado: fsRaw || null,
    proveedores: Array.isArray(proveedores) ? proveedores : [],
  };
}

async function upsertCotizacionInternaWorker(
  client,
  prodId,
  proveedor,
  costo,
  nowUtc,
  { nota = undefined, actualizarNota = false, activar = false, costoNormal = undefined, costoPromo = null } = {}
) {
  const provLimpio = String(proveedor || "").trim();
  if (!provLimpio) {
    throw new Error("INVALID_INPUT: El nombre del preventista/proveedor es obligatorio.");
  }

  const cnIn = costoNormal !== undefined && costoNormal !== null ? costoNormal : costo;
  const { costoNormal: cnVal, costoPromo: cpVal, costo: costoEf } = validarParCostosWorker(cnIn, costoPromo);

  let notaLimpia = null;
  if (nota !== undefined && nota !== null) {
    const s = String(nota).trim();
    notaLimpia = s ? s : null;
  }

  const colsPp = await columnasProductoProveedoresWorker(client);
  const tieneEp = colsPp.has("es_principal");
  const tieneCn = colsPp.has("costo_normal");
  const tieneCp = colsPp.has("costo_promo");
  const colEp = tieneEp ? "es_principal" : "0 as es_principal";
  const colCn = tieneCn ? "COALESCE(costo_normal, costo) as costo_normal" : "costo as costo_normal";
  const colCp = tieneCp ? "costo_promo" : "NULL as costo_promo";

  const existingRs = await client.execute({
    sql: `SELECT id, proveedor, costo, nota, fecha_actualizacion_costo, ${colEp}, ${colCn}, ${colCp}
          FROM producto_proveedores
          WHERE producto_id = ? AND proveedor = ? COLLATE NOCASE;`,
    args: [Number(prodId), provLimpio],
  });

  if (existingRs.rows.length === 0) {
    if (activar && tieneEp) {
      await client.execute({
        sql: "UPDATE producto_proveedores SET es_principal = 0 WHERE producto_id = ?;",
        args: [Number(prodId)],
      });
    }
    const insCols = ["producto_id", "proveedor", "costo", "nota", "fecha_actualizacion_costo"];
    const insArgs = [Number(prodId), provLimpio, costoEf, notaLimpia, nowUtc];
    if (tieneEp) {
      insCols.push("es_principal");
      insArgs.push(activar ? 1 : 0);
    }
    if (tieneCn) {
      insCols.push("costo_normal");
      insArgs.push(cnVal);
    }
    if (tieneCp) {
      insCols.push("costo_promo");
      insArgs.push(cpVal);
    }
    await client.execute({
      sql: `INSERT INTO producto_proveedores (${insCols.join(", ")}) VALUES (${insCols.map(() => "?").join(", ")});`,
      args: insArgs,
    });
    return;
  }

  const row = existingRs.rows[0];
  const supId = Number(row.id);
  const costoAnt = Number(row.costo || 0);
  const cnAnt = row.costo_normal !== undefined && row.costo_normal !== null ? Number(row.costo_normal) : costoAnt;
  const cpAnt = normalizarMontoOpcionalWorker(row.costo_promo);
  const cambioCosto = huboCambioCostosWorker(cnAnt, cpAnt, costoAnt, cnVal, cpVal, costoEf);
  const nuevaFecha = cambioCosto ? nowUtc : (row.fecha_actualizacion_costo ?? null);
  const nuevaNota = actualizarNota ? notaLimpia : (row.nota ?? null);

  const updSets = ["proveedor = ?", "costo = ?", "nota = ?", "fecha_actualizacion_costo = ?"];
  const updArgs = [provLimpio, costoEf, nuevaNota, nuevaFecha];
  if (tieneCn) {
    updSets.push("costo_normal = ?");
    updArgs.push(cnVal);
  }
  if (tieneCp) {
    updSets.push("costo_promo = ?");
    updArgs.push(cpVal);
  }
  updArgs.push(supId);

  await client.execute({
    sql: `UPDATE producto_proveedores SET ${updSets.join(", ")} WHERE id = ?;`,
    args: updArgs,
  });

  if (activar && tieneEp) {
    await client.execute({
      sql: `UPDATE producto_proveedores
            SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
            WHERE producto_id = ?;`,
      args: [supId, Number(prodId)],
    });
  }
}

export async function sincronizarProveedorActivoWorker(
  client,
  prodId,
  nowUtc,
  costoAnteriorOverride = null,
  { costoNormalAnterior = undefined, costoPromoAnterior = undefined } = {}
) {
  const tieneTabla = await tieneTablaProductoProveedoresWorker(client);
  if (!tieneTabla) return null;

  const provMap = await cargarProveedoresMapaWorker(client, prodId);
  const cotizaciones = provMap.get(Number(prodId)) || [];
  if (cotizaciones.length === 0) {
    return null;
  }

  const tieneEp = await tieneColumnaEsPrincipalWorker(client);
  let ganador = null;
  if (tieneEp) {
    const principales = cotizaciones.filter((c) => c.es_principal === true);
    if (principales.length === 1) {
      ganador = principales[0];
    } else if (principales.length > 1) {
      ganador = [...principales].sort(compararFallbackRecienteWorker)[0];
      await client.execute({
        sql: `UPDATE producto_proveedores
              SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
              WHERE producto_id = ?;`,
        args: [Number(ganador.id), Number(prodId)],
      });
      ganador.es_principal = true;
    } else {
      ganador = seleccionarFallbackMasRecienteWorker(cotizaciones);
      if (!ganador) return null;
      await client.execute({
        sql: `UPDATE producto_proveedores
              SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
              WHERE producto_id = ?;`,
        args: [Number(ganador.id), Number(prodId)],
      });
      ganador.es_principal = true;
    }
  } else {
    ganador = seleccionarFallbackMasRecienteWorker(cotizaciones);
  }
  if (!ganador) return null;

  const cols = await columnasProductosWorker(client);
  const cnCol = cols.has("costo_normal") ? "COALESCE(costo_normal, costo) as costo_normal" : "costo as costo_normal";
  const cpCol = cols.has("costo_promo") ? "costo_promo" : "NULL as costo_promo";

  const pRs = await client.execute({
    sql: `SELECT costo, precio_dia, proveedor, ${cnCol}, ${cpCol} FROM productos WHERE id = ?;`,
    args: [Number(prodId)],
  });
  if (pRs.rows.length === 0) return null;

  const costoActualDb = Number(pRs.rows[0].costo || 0);
  const provActualDb = String(pRs.rows[0].proveedor || "").trim();
  const cnActualDb = pRs.rows[0].costo_normal !== null && pRs.rows[0].costo_normal !== undefined
    ? Number(pRs.rows[0].costo_normal)
    : costoActualDb;
  const cpActualDb = normalizarMontoOpcionalWorker(pRs.rows[0].costo_promo);

  const costoRef = costoAnteriorOverride !== null && costoAnteriorOverride !== undefined
    ? Number(costoAnteriorOverride)
    : costoActualDb;
  const cnRef = costoNormalAnterior !== undefined && costoNormalAnterior !== null
    ? Number(costoNormalAnterior)
    : cnActualDb;
  const cpRef = costoPromoAnterior !== undefined
    ? normalizarMontoOpcionalWorker(costoPromoAnterior)
    : cpActualDb;

  const ganadorCosto = normalizarMontoWorker(ganador.costo);
  const ganadorCn = normalizarMontoWorker(ganador.costo_normal ?? ganadorCosto);
  const ganadorCp = normalizarMontoOpcionalWorker(ganador.costo_promo);
  const ganadorProv = String(ganador.proveedor || "").trim();

  const cambioCostoReal = huboCambioCostosWorker(cnRef, cpRef, costoRef, ganadorCn, ganadorCp, ganadorCosto);
  const cambioDbCosto = huboCambioCostosWorker(cnActualDb, cpActualDb, costoActualDb, ganadorCn, ganadorCp, ganadorCosto);
  const cambioProvReal = ganadorProv !== provActualDb;

  if (!cambioCostoReal && !cambioDbCosto && !cambioProvReal) {
    return ganador;
  }

  const updates = ["proveedor = ?", "costo = ?", "fecha_actualizacion = ?"];
  const args = [ganadorProv, ganadorCosto, nowUtc];

  if (cols.has("costo_normal")) {
    updates.push("costo_normal = ?");
    args.push(ganadorCn);
  }
  if (cols.has("costo_promo")) {
    updates.push("costo_promo = ?");
    args.push(ganadorCp);
  }
  if (cambioCostoReal && cols.has("fecha_costo_actualizado")) {
    updates.push("fecha_costo_actualizado = ?");
    args.push(nowUtc);
  }
  args.push(Number(prodId));

  await client.execute({
    sql: `UPDATE productos SET ${updates.join(", ")} WHERE id = ?;`,
    args,
  });

  return ganador;
}

export async function obtenerProductoDetalle(client, id) {
  const cols = await columnasProductosWorker(client);
  const fcCol = cols.has("fecha_costo_actualizado")
    ? "fecha_costo_actualizado"
    : "NULL as fecha_costo_actualizado";
  const fpCol = cols.has("fecha_precio_actualizado")
    ? "fecha_precio_actualizado"
    : "NULL as fecha_precio_actualizado";
  const cnCol = cols.has("costo_normal")
    ? "COALESCE(costo_normal, costo) as costo_normal"
    : "costo as costo_normal";
  const cpCol = cols.has("costo_promo")
    ? "costo_promo"
    : "NULL as costo_promo";
  const csCol = cols.has("controla_stock")
    ? "COALESCE(controla_stock, 0) as controla_stock"
    : "0 as controla_stock";
  const saCol = cols.has("stock_actual")
    ? "COALESCE(stock_actual, 0) as stock_actual"
    : "0 as stock_actual";
  const smCol = cols.has("stock_minimo")
    ? "COALESCE(stock_minimo, 0) as stock_minimo"
    : "0 as stock_minimo";
  const fsCol = cols.has("fecha_stock_actualizado")
    ? "fecha_stock_actualizado"
    : "NULL as fecha_stock_actualizado";

  const prodIdNum = Number(id);
  const isNumeric = /^\d+$/.test(String(id));
  const rs = await client.execute({
    sql: `SELECT id, nombre, COALESCE(categoria, 'Otro') as categoria,
                 COALESCE(proveedor, 'General') as proveedor,
                 COALESCE(unidad, 'Unidad') as unidad,
                 COALESCE(costo, 0) as costo,
                 COALESCE(precio_dia, 0) as precio_dia,
                 activo,
                 COALESCE(fecha_actualizacion, '') as fecha_actualizacion,
                 ${fcCol},
                 ${fpCol},
                 ${cnCol},
                 ${cpCol},
                 ${csCol},
                 ${saCol},
                 ${smCol},
                 ${fsCol}
          FROM productos
          WHERE ${isNumeric ? "id = ?" : "id = ? OR nombre = ?"};`,
    args: isNumeric ? [prodIdNum] : [id, String(id)],
  });
  if (rs.rows.length === 0) return null;
  const p = rs.rows[0];
  const realId = Number(p.id);
  const provMap = await cargarProveedoresMapaWorker(client, realId);
  return mapearProductoWorker(p, provMap.get(realId) || []);
}

export async function listarProductos(client, { includeInactive = false, search = null, category = null } = {}) {
  const cols = await columnasProductosWorker(client);
  const tienePP = await tieneTablaProductoProveedoresWorker(client);
  const fcCol = cols.has("fecha_costo_actualizado")
    ? "fecha_costo_actualizado"
    : "NULL as fecha_costo_actualizado";
  const fpCol = cols.has("fecha_precio_actualizado")
    ? "fecha_precio_actualizado"
    : "NULL as fecha_precio_actualizado";
  const cnCol = cols.has("costo_normal")
    ? "COALESCE(costo_normal, costo) as costo_normal"
    : "costo as costo_normal";
  const cpCol = cols.has("costo_promo")
    ? "costo_promo"
    : "NULL as costo_promo";
  const csCol = cols.has("controla_stock")
    ? "COALESCE(controla_stock, 0) as controla_stock"
    : "0 as controla_stock";
  const saCol = cols.has("stock_actual")
    ? "COALESCE(stock_actual, 0) as stock_actual"
    : "0 as stock_actual";
  const smCol = cols.has("stock_minimo")
    ? "COALESCE(stock_minimo, 0) as stock_minimo"
    : "0 as stock_minimo";
  const fsCol = cols.has("fecha_stock_actualizado")
    ? "fecha_stock_actualizado"
    : "NULL as fecha_stock_actualizado";

  let sql = `
    SELECT id,
           nombre,
           COALESCE(categoria, 'Otro') as categoria,
           COALESCE(proveedor, 'General') as proveedor,
           COALESCE(unidad, 'Unidad') as unidad,
           COALESCE(costo, 0) as costo,
           COALESCE(precio_dia, 0) as precio_dia,
           activo,
           COALESCE(fecha_actualizacion, '') as fecha_actualizacion,
           ${fcCol},
           ${fpCol},
           ${cnCol},
           ${cpCol},
           ${csCol},
           ${saCol},
           ${smCol},
           ${fsCol}
    FROM productos
    WHERE 1=1
  `;
  const args = [];
  if (!includeInactive) {
    sql += " AND activo = 1";
  }
  if (category) {
    sql += " AND categoria = ?";
    args.push(category);
  }
  if (search) {
    if (tienePP) {
      sql +=
        " AND (nombre LIKE ? OR categoria LIKE ? OR proveedor LIKE ? OR EXISTS (SELECT 1 FROM producto_proveedores pp WHERE pp.producto_id = productos.id AND pp.proveedor LIKE ?))";
      args.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    } else {
      sql += " AND (nombre LIKE ? OR categoria LIKE ? OR proveedor LIKE ?)";
      args.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
  }
  sql += " ORDER BY id ASC;";

  const rs = await client.execute({ sql, args });
  const provMap = tienePP ? await cargarProveedoresMapaWorker(client) : new Map();
  return rs.rows.map((row) => mapearProductoWorker(row, provMap.get(Number(row.id)) || []));
}

export async function crearProducto(
  client,
  {
    id,
    codigo_barras,
    nombre,
    categoria,
    categoria_id,
    proveedor,
    unidad,
    precio,
    precio_dia,
    precio_venta,
    costo,
    costo_unitario,
    costo_normal,
    costo_promo,
    activo,
    usuario,
  }
) {
  const cat = categoria || categoria_id || "Otro";
  const prov = String(proveedor || "General").trim() || "General";
  const uni = unidad || "Unidad";

  const cnIn =
    costo_normal !== undefined && costo_normal !== null && !(typeof costo_normal === "string" && !costo_normal.trim())
      ? costo_normal
      : (costo !== undefined && costo !== null ? costo : (costo_unitario ?? 0));
  const { costoNormal: cnVal, costoPromo: cpVal, costo: cost } = validarParCostosWorker(cnIn, costo_promo);

  const pr = Number(
    precio_venta !== undefined ? precio_venta : (precio !== undefined ? precio : (precio_dia || 0))
  );
  const actVal = activo === false || activo === 0 ? 0 : 1;
  const nowUtc = new Date().toISOString();

  const cols = await columnasProductosWorker(client);
  const hasFc = cols.has("fecha_costo_actualizado");
  const hasFp = cols.has("fecha_precio_actualizado");
  const hasCn = cols.has("costo_normal");
  const hasCp = cols.has("costo_promo");

  const isNumericId = id !== undefined && id !== null && /^\d+$/.test(String(id));
  const insertCols = [];
  const insertArgs = [];
  if (isNumericId) {
    insertCols.push("id");
    insertArgs.push(Number(id));
  }
  insertCols.push("nombre", "categoria", "proveedor", "unidad", "costo", "precio_dia", "activo", "fecha_actualizacion");
  insertArgs.push(nombre, cat, prov, uni, cost, pr, actVal, nowUtc);
  if (hasCn) {
    insertCols.push("costo_normal");
    insertArgs.push(cnVal);
  }
  if (hasCp) {
    insertCols.push("costo_promo");
    insertArgs.push(cpVal);
  }
  if (hasFc) {
    insertCols.push("fecha_costo_actualizado");
    insertArgs.push(nowUtc);
  }
  if (hasFp) {
    insertCols.push("fecha_precio_actualizado");
    insertArgs.push(nowUtc);
  }

  const placeholders = insertCols.map(() => "?").join(", ");
  const res = await client.execute({
    sql: `INSERT INTO productos (${insertCols.join(", ")}) VALUES (${placeholders});`,
    args: insertArgs,
  });
  const prodId = isNumericId ? Number(id) : Number(res.lastInsertRowid);

  const tienePP = await tieneTablaProductoProveedoresWorker(client);
  if (tienePP && prov.trim()) {
    const colsPp = await columnasProductoProveedoresWorker(client);
    const ppCols = ["producto_id", "proveedor", "costo", "nota", "fecha_actualizacion_costo"];
    const ppArgs = [prodId, prov.trim(), cost, null, nowUtc];
    if (colsPp.has("es_principal")) {
      ppCols.push("es_principal");
      ppArgs.push(1);
    }
    if (colsPp.has("costo_normal")) {
      ppCols.push("costo_normal");
      ppArgs.push(cnVal);
    }
    if (colsPp.has("costo_promo")) {
      ppCols.push("costo_promo");
      ppArgs.push(cpVal);
    }
    await client.execute({
      sql: `INSERT OR IGNORE INTO producto_proveedores (${ppCols.join(", ")}) VALUES (${ppCols.map(() => "?").join(", ")});`,
      args: ppArgs,
    });
  }

  const productoCreado = await obtenerProductoDetalle(client, prodId);

  await client.execute({
    sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'CREAR', NULL, ?, ?, ?);`,
    args: [prodId, JSON.stringify(productoCreado || { nombre, categoria: cat, proveedor: prov, unidad: uni, costo: cost, costo_normal: cnVal, costo_promo: cpVal, precio_dia: pr, activo: actVal }), nowUtc, usuario || "sistema"],
  }).catch(() => {});

  return productoCreado || {
    id: prodId,
    id_producto: prodId,
    nombre,
    categoria: cat,
    proveedor: prov,
    unidad: uni,
    costo: cost,
    costo_unitario: cost,
    costo_normal: cnVal,
    costo_promo: cpVal,
    precio: pr,
    precio_dia: pr,
    precio_venta: pr,
    activo: actVal,
    fecha_costo_actualizado: nowUtc,
    fecha_precio_actualizado: nowUtc,
    proveedores: [],
  };
}

export async function actualizarProducto(client, id, datos, usuario) {
  const anterior = await obtenerProductoDetalle(client, id);
  if (!anterior) return null;

  const realId = Number(anterior.id);
  const nowUtc = new Date().toISOString();
  const cols = await columnasProductosWorker(client);
  const tienePP = await tieneTablaProductoProveedoresWorker(client);

  const updates = [];
  const args = [];

  if (datos.nombre !== undefined) {
    updates.push("nombre = ?");
    args.push(String(datos.nombre).trim());
  }
  if (datos.categoria !== undefined) {
    updates.push("categoria = ?");
    args.push(String(datos.categoria).trim());
  }
  if (datos.unidad !== undefined) {
    updates.push("unidad = ?");
    args.push(String(datos.unidad).trim());
  }

  const provAnterior = String(anterior.proveedor || "General").trim();
  let provEfectivo = provAnterior;
  let cambioProvReal = false;
  if (datos.proveedor !== undefined) {
    const nuevoProv = String(datos.proveedor || "General").trim();
    provEfectivo = nuevoProv;
    cambioProvReal = nuevoProv.toLowerCase() !== provAnterior.toLowerCase();
    if (!tienePP || !nuevoProv) {
      updates.push("proveedor = ?");
      args.push(nuevoProv);
    }
  }

  const costoAnterior = normalizarMontoWorker(anterior.costo || 0);
  const cnAnterior = normalizarMontoWorker(anterior.costo_normal ?? costoAnterior);
  const cpAnterior = normalizarMontoOpcionalWorker(anterior.costo_promo);

  let costoEfectivo = costoAnterior;
  let cnEfectivo = cnAnterior;
  let cpEfectivo = cpAnterior;
  let cambioCostoReal = false;

  const hasCnKey = datos.costo_normal !== undefined && datos.costo_normal !== null;
  const hasCpKey = Object.prototype.hasOwnProperty.call(datos || {}, "costo_promo");
  const hasCKey =
    (datos.costo !== undefined && datos.costo !== null) ||
    (datos.costo_unitario !== undefined && datos.costo_unitario !== null);

  if (hasCnKey || hasCpKey || hasCKey) {
    let cnIn;
    let cpIn;
    if (hasCnKey) {
      cnIn = datos.costo_normal;
      cpIn = hasCpKey ? datos.costo_promo : cpAnterior;
    } else if (hasCKey) {
      cnIn = datos.costo !== undefined && datos.costo !== null ? datos.costo : datos.costo_unitario;
      cpIn = hasCpKey ? datos.costo_promo : null;
    } else {
      cnIn = cnAnterior;
      cpIn = datos.costo_promo;
    }

    const resCostos = validarParCostosWorker(cnIn, cpIn);
    cnEfectivo = resCostos.costoNormal;
    cpEfectivo = resCostos.costoPromo;
    costoEfectivo = resCostos.costo;
    cambioCostoReal = huboCambioCostosWorker(
      cnAnterior,
      cpAnterior,
      costoAnterior,
      cnEfectivo,
      cpEfectivo,
      costoEfectivo
    );

    if (!tienePP || !provEfectivo) {
      updates.push("costo = ?");
      args.push(costoEfectivo);
      if (cols.has("costo_normal")) {
        updates.push("costo_normal = ?");
        args.push(cnEfectivo);
      }
      if (cols.has("costo_promo")) {
        updates.push("costo_promo = ?");
        args.push(cpEfectivo);
      }
      if (cambioCostoReal && cols.has("fecha_costo_actualizado")) {
        updates.push("fecha_costo_actualizado = ?");
        args.push(nowUtc);
      }
    }
  }

  const precioAnterior = Number(anterior.precio_dia || 0);
  let cambioPrecioReal = false;
  if (datos.precio_venta !== undefined || datos.precio !== undefined || datos.precio_dia !== undefined) {
    const rawPrecio =
      datos.precio_venta !== undefined
        ? datos.precio_venta
        : (datos.precio !== undefined ? datos.precio : datos.precio_dia);
    const nuevoPrecio = Number(rawPrecio);
    if (!Number.isFinite(nuevoPrecio) || nuevoPrecio <= 0) {
      throw new Error("INVALID_INPUT: El precio de venta debe ser mayor a cero.");
    }
    updates.push("precio_dia = ?");
    args.push(nuevoPrecio);
    cambioPrecioReal = Math.abs(nuevoPrecio - precioAnterior) > 1e-6;
    if (cambioPrecioReal && cols.has("fecha_precio_actualizado")) {
      updates.push("fecha_precio_actualizado = ?");
      args.push(nowUtc);
    }
  }

  if (datos.activo !== undefined) {
    updates.push("activo = ?");
    args.push(datos.activo ? 1 : 0);
  }

  const sincronizarProveedores = tienePP && Boolean(provEfectivo) && (cambioCostoReal || cambioProvReal);

  if (updates.length > 0) {
    updates.push("fecha_actualizacion = ?");
    args.push(nowUtc);
    args.push(realId);
    await client.execute({
      sql: `UPDATE productos SET ${updates.join(", ")} WHERE id = ?;`,
      args,
    });
  }

  if (sincronizarProveedores) {
    await upsertCotizacionInternaWorker(client, realId, provEfectivo, costoEfectivo, nowUtc, {
      actualizarNota: false,
      activar: true,
      costoNormal: cnEfectivo,
      costoPromo: cpEfectivo,
    });
    await sincronizarProveedorActivoWorker(client, realId, nowUtc, costoAnterior, {
      costoNormalAnterior: cnAnterior,
      costoPromoAnterior: cpAnterior,
    });
  }

  const posterior = await obtenerProductoDetalle(client, realId);
  if (updates.length > 0 || sincronizarProveedores) {
    await client.execute({
      sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
            VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
      args: [realId, JSON.stringify(anterior), JSON.stringify(posterior || datos), nowUtc, usuario || "sistema"],
    }).catch(() => {});
  }

  return posterior;
}

export async function listarProveedoresProducto(client, id) {
  const prod = await obtenerProductoDetalle(client, id);
  if (!prod) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${id}.`);
  }
  return prod.proveedores || [];
}

export async function upsertProveedorProducto(client, id, body, usuario) {
  const anterior = await obtenerProductoDetalle(client, id);
  if (!anterior) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${id}.`);
  }
  const realId = Number(anterior.id);
  const nowUtc = new Date().toISOString();

  const proveedor = String(body?.proveedor || "").trim();
  if (!proveedor) {
    throw new Error("INVALID_INPUT: El nombre del preventista/proveedor es obligatorio.");
  }

  const hasCn = body?.costo_normal !== undefined && body?.costo_normal !== null && !(typeof body.costo_normal === "string" && !body.costo_normal.trim());
  const hasC = body?.costo !== undefined && body?.costo !== null && !(typeof body.costo === "string" && !body.costo.trim());
  if (!hasCn && !hasC) {
    throw new Error("INVALID_INPUT: Debe informar el costo normal (o costo) del preventista.");
  }
  const cnIn = hasCn ? body.costo_normal : body.costo;
  const { costoNormal, costoPromo, costo } = validarParCostosWorker(cnIn, body?.costo_promo);

  const actualizarNota = Object.prototype.hasOwnProperty.call(body || {}, "nota");
  const nota = actualizarNota ? body.nota : undefined;
  const activar = Boolean(body?.activar);

  await upsertCotizacionInternaWorker(client, realId, proveedor, costo, nowUtc, {
    nota,
    actualizarNota,
    activar,
    costoNormal,
    costoPromo,
  });
  await sincronizarProveedorActivoWorker(client, realId, nowUtc, anterior.costo, {
    costoNormalAnterior: anterior.costo_normal,
    costoPromoAnterior: anterior.costo_promo,
  });

  const posterior = await obtenerProductoDetalle(client, realId);
  await client.execute({
    sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
    args: [realId, JSON.stringify(anterior), JSON.stringify(posterior), nowUtc, usuario || "sistema"],
  }).catch(() => {});

  return posterior;
}

export async function actualizarProveedorProductoWorker(client, id, supplierId, body, usuario) {
  const anterior = await obtenerProductoDetalle(client, id);
  if (!anterior) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${id}.`);
  }
  const realId = Number(anterior.id);
  const supId = Number(supplierId);
  if (!Number.isInteger(supId) || supId <= 0) {
    throw new Error(`NOT_FOUND: Cotización ID ${supplierId} inválida.`);
  }

  const colsPp = await columnasProductoProveedoresWorker(client);
  const tieneCn = colsPp.has("costo_normal");
  const tieneCp = colsPp.has("costo_promo");
  const colCn = tieneCn ? "COALESCE(costo_normal, costo) as costo_normal" : "costo as costo_normal";
  const colCp = tieneCp ? "costo_promo" : "NULL as costo_promo";

  const supRs = await client.execute({
    sql: `SELECT id, proveedor, costo, nota, fecha_actualizacion_costo, ${colCn}, ${colCp}
          FROM producto_proveedores
          WHERE id = ? AND producto_id = ?;`,
    args: [supId, realId],
  });
  if (supRs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe la cotización ID ${supplierId} para el producto ID ${id}.`);
  }

  const sup = supRs.rows[0];
  const nowUtc = new Date().toISOString();

  let nuevoProv = String(sup.proveedor || "").trim();
  if (body && body.proveedor !== undefined && body.proveedor !== null) {
    nuevoProv = String(body.proveedor).trim();
    if (!nuevoProv) {
      throw new Error("INVALID_INPUT: El nombre del preventista no puede estar vacío.");
    }
    const dupRs = await client.execute({
      sql: `SELECT id FROM producto_proveedores
            WHERE producto_id = ? AND proveedor = ? COLLATE NOCASE AND id != ?;`,
      args: [realId, nuevoProv, supId],
    });
    if (dupRs.rows.length > 0) {
      throw new Error(`CONFLICT: El producto ya posee una cotización registrada para '${nuevoProv}'.`);
    }
  }

  const costoActual = normalizarMontoWorker(sup.costo || 0);
  const cnActual = sup.costo_normal !== undefined && sup.costo_normal !== null ? normalizarMontoWorker(sup.costo_normal) : costoActual;
  const cpActual = normalizarMontoOpcionalWorker(sup.costo_promo);

  let nuevoCn = cnActual;
  let nuevoCp = cpActual;
  let nuevoCosto = costoActual;
  let cambioCosto = false;

  const hasCnKey = body && body.costo_normal !== undefined && body.costo_normal !== null;
  const hasCpKey = Boolean(body && Object.prototype.hasOwnProperty.call(body, "costo_promo"));
  const hasCKey = body && body.costo !== undefined && body.costo !== null;

  if (hasCnKey || hasCpKey || hasCKey) {
    let cnIn;
    let cpIn;
    if (hasCnKey) {
      cnIn = body.costo_normal;
      cpIn = hasCpKey ? body.costo_promo : cpActual;
    } else if (hasCKey) {
      cnIn = body.costo;
      cpIn = hasCpKey ? body.costo_promo : null;
    } else {
      cnIn = cnActual;
      cpIn = body.costo_promo;
    }

    const resCostos = validarParCostosWorker(cnIn, cpIn);
    nuevoCn = resCostos.costoNormal;
    nuevoCp = resCostos.costoPromo;
    nuevoCosto = resCostos.costo;
    cambioCosto = huboCambioCostosWorker(cnActual, cpActual, costoActual, nuevoCn, nuevoCp, nuevoCosto);
  }

  let nuevaNota = sup.nota ?? null;
  if (body && Object.prototype.hasOwnProperty.call(body, "nota")) {
    if (body.nota === null || body.nota === undefined) {
      nuevaNota = null;
    } else {
      const s = String(body.nota).trim();
      nuevaNota = s ? s : null;
    }
  }

  const nuevaFechaCosto = cambioCosto ? nowUtc : (sup.fecha_actualizacion_costo ?? null);
  const activar = Boolean(body?.activar);

  const updSets = ["proveedor = ?", "costo = ?", "nota = ?", "fecha_actualizacion_costo = ?"];
  const updArgs = [nuevoProv, nuevoCosto, nuevaNota, nuevaFechaCosto];
  if (tieneCn) {
    updSets.push("costo_normal = ?");
    updArgs.push(nuevoCn);
  }
  if (tieneCp) {
    updSets.push("costo_promo = ?");
    updArgs.push(nuevoCp);
  }
  updArgs.push(supId, realId);

  await client.execute({
    sql: `UPDATE producto_proveedores
          SET ${updSets.join(", ")}
          WHERE id = ? AND producto_id = ?;`,
    args: updArgs,
  });

  if (activar && (await tieneColumnaEsPrincipalWorker(client))) {
    await client.execute({
      sql: `UPDATE producto_proveedores
            SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
            WHERE producto_id = ?;`,
      args: [supId, realId],
    });
  }

  await sincronizarProveedorActivoWorker(client, realId, nowUtc, anterior.costo, {
    costoNormalAnterior: anterior.costo_normal,
    costoPromoAnterior: anterior.costo_promo,
  });

  const posterior = await obtenerProductoDetalle(client, realId);
  await client.execute({
    sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
    args: [realId, JSON.stringify(anterior), JSON.stringify(posterior), nowUtc, usuario || "sistema"],
  }).catch(() => {});

  return posterior;
}

export async function activarProveedorProductoWorker(client, id, supplierId, usuario) {
  const anterior = await obtenerProductoDetalle(client, id);
  if (!anterior) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${id}.`);
  }
  const realId = Number(anterior.id);
  const supId = Number(supplierId);
  if (!Number.isInteger(supId) || supId <= 0) {
    throw new Error(`NOT_FOUND: Cotización ID ${supplierId} inválida.`);
  }

  const supRs = await client.execute({
    sql: "SELECT id FROM producto_proveedores WHERE id = ? AND producto_id = ?;",
    args: [supId, realId],
  });
  if (supRs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe la cotización ID ${supplierId} para el producto ID ${id}.`);
  }

  const tieneEp = await tieneColumnaEsPrincipalWorker(client);
  if (!tieneEp) {
    throw new Error("SCHEMA_NOT_READY: La columna 'es_principal' no existe en 'producto_proveedores'.");
  }

  const nowUtc = new Date().toISOString();
  await client.execute({
    sql: `UPDATE producto_proveedores
          SET es_principal = CASE WHEN id = ? THEN 1 ELSE 0 END
          WHERE producto_id = ?;`,
    args: [supId, realId],
  });

  await sincronizarProveedorActivoWorker(client, realId, nowUtc, anterior.costo, {
    costoNormalAnterior: anterior.costo_normal,
    costoPromoAnterior: anterior.costo_promo,
  });

  const posterior = await obtenerProductoDetalle(client, realId);
  await client.execute({
    sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
    args: [realId, JSON.stringify(anterior), JSON.stringify(posterior), nowUtc, usuario || "sistema"],
  }).catch(() => {});

  return posterior;
}

export async function eliminarProveedorProductoWorker(client, id, supplierId, usuario) {
  const anterior = await obtenerProductoDetalle(client, id);
  if (!anterior) {
    throw new Error(`NOT_FOUND: No existe ningún producto con ID ${id}.`);
  }
  const realId = Number(anterior.id);
  const supId = Number(supplierId);
  if (!Number.isInteger(supId) || supId <= 0) {
    throw new Error(`NOT_FOUND: Cotización ID ${supplierId} inválida.`);
  }

  const supRs = await client.execute({
    sql: "SELECT id FROM producto_proveedores WHERE id = ? AND producto_id = ?;",
    args: [supId, realId],
  });
  if (supRs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe la cotización ID ${supplierId} para el producto ID ${id}.`);
  }

  const nowUtc = new Date().toISOString();
  await client.execute({
    sql: "DELETE FROM producto_proveedores WHERE id = ? AND producto_id = ?;",
    args: [supId, realId],
  });

  await sincronizarProveedorActivoWorker(client, realId, nowUtc, anterior.costo, {
    costoNormalAnterior: anterior.costo_normal,
    costoPromoAnterior: anterior.costo_promo,
  });

  const posterior = await obtenerProductoDetalle(client, realId);
  await client.execute({
    sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
    args: [realId, JSON.stringify(anterior), JSON.stringify(posterior), nowUtc, usuario || "sistema"],
  }).catch(() => {});

  return posterior;
}

export async function cambiarEstadoProducto(client, id, activo, usuario) {
  const nowUtc = new Date().toISOString();
  await client.batch([
    {
      sql: "UPDATE productos SET activo = ? WHERE id = ? OR nombre = ?;",
      args: [activo ? 1 : 0, id, id],
    },
    {
      sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_nuevos, fecha_utc, actor)
            VALUES (?, ?, ?, ?, ?);`,
      args: [id, activo ? 'ACTIVAR' : 'DESACTIVAR', JSON.stringify({ activo: activo ? 1 : 0 }), nowUtc, usuario || "sistema"],
    }
  ], "write");
  return { id, activo: activo ? 1 : 0 };
}

export async function eliminarProductoInteligente(client, id, usuario) {
  const nowUtc = new Date().toISOString();
  const prodId = Number(id);

  // 1. Obtener producto existente
  const rs = await client.execute({
    sql: "SELECT id, nombre, categoria, proveedor, unidad, costo, precio_dia, activo, fecha_actualizacion FROM productos WHERE id = ? OR nombre = ?;",
    args: [isNaN(prodId) ? id : prodId, String(id)],
  });

  if (rs.rows.length === 0) {
    throw new Error(`No existe ningún producto con ID ${id}.`);
  }

  const p = rs.rows[0];
  const realId = Number(p.id);
  const nombreProd = String(p.nombre).trim();

  // 2. Verificar si posee ventas en ticket_items
  let tieneVentas = false;
  try {
    const rsVentas = await client.execute({
      sql: `SELECT 1 FROM ticket_items 
            WHERE producto_id = ? OR (producto_id IS NULL AND LOWER(producto_nombre) = LOWER(?)) 
            LIMIT 1;`,
      args: [realId, nombreProd],
    });
    if (rsVentas.rows.length > 0) {
      tieneVentas = true;
    }
  } catch (err) {
    tieneVentas = false;
  }

  // 3. Smart Delete: Baja lógica si tiene ventas, borrado físico si no tiene
  if (tieneVentas) {
    const snapshotAnt = {
      id_producto: realId,
      nombre: nombreProd,
      categoria: p.categoria || "Otro",
      proveedor: p.proveedor || "General",
      unidad: p.unidad || "Unidad",
      costo: Number(p.costo || 0),
      precio_venta: Number(p.precio_dia || 0),
      activo: Boolean(p.activo),
      fecha_act: String(p.fecha_actualizacion || ""),
    };
    const snapshotNuevo = { ...snapshotAnt, activo: false, fecha_act: nowUtc };

    await client.batch([
      {
        sql: "UPDATE productos SET activo = 0, fecha_actualizacion = ? WHERE id = ?;",
        args: [nowUtc, realId],
      },
      {
        sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
              VALUES (?, 'DESACTIVAR', ?, ?, ?, ?);`,
        args: [
          realId,
          JSON.stringify(snapshotAnt),
          JSON.stringify(snapshotNuevo),
          nowUtc,
          usuario || "sistema",
        ],
      },
    ], "write");

    return {
      id_producto: realId,
      nombre: nombreProd,
      status: "desactivado",
      accion: "baja_logica",
      eliminado_fisico: false,
      activo: false,
      tiene_ventas: true,
      mensaje: `El producto '${nombreProd}' posee ventas registradas y fue desactivado lógicamente.`,
    };
  } else {
    // Borrado físico limpio de cotizaciones de preventistas, auditoría y producto
    const tienePP = await tieneTablaProductoProveedoresWorker(client);
    const deleteBatch = [];
    if (tienePP) {
      deleteBatch.push({
        sql: "DELETE FROM producto_proveedores WHERE producto_id = ?;",
        args: [realId],
      });
    }
    try {
      const hasPpc = await client.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='producto_proveedor_codigos';"
      );
      if (hasPpc.rows.length > 0) {
        deleteBatch.push({
          sql: "DELETE FROM producto_proveedor_codigos WHERE producto_id = ?;",
          args: [realId],
        });
      }
      const hasRecItems = await client.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='compras_recepciones_items';"
      );
      if (hasRecItems.rows.length > 0) {
        deleteBatch.push({
          sql: "UPDATE compras_recepciones_items SET producto_id = NULL WHERE producto_id = ?;",
          args: [realId],
        });
      }
      const hasStockMov = await client.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_movimientos';"
      );
      if (hasStockMov.rows.length > 0) {
        deleteBatch.push({
          sql: "DELETE FROM stock_movimientos WHERE producto_id = ?;",
          args: [realId],
        });
      }
    } catch {}
    deleteBatch.push(
      {
        sql: "DELETE FROM productos_auditoria WHERE producto_id = ?;",
        args: [realId],
      },
      {
        sql: "DELETE FROM productos WHERE id = ?;",
        args: [realId],
      }
    );
    await client.batch(deleteBatch, "write");

    return {
      id_producto: realId,
      nombre: nombreProd,
      status: "eliminado",
      accion: "borrado_fisico",
      eliminado_fisico: true,
      activo: false,
      tiene_ventas: false,
      mensaje: `Producto '${nombreProd}' eliminado físicamente del catálogo.`,
    };
  }
}

// --- Módulo Ventas POS ---
export function normalizarPayloadVenta(ticket, items) {
  if (!ticket || typeof ticket !== "object") {
    throw new Error("INVALID_INPUT: El objeto ticket es obligatorio.");
  }
  const ticketId = String(ticket.ticket_id ?? ticket.id ?? "").trim();
  if (!ticketId) {
    throw new Error("INVALID_INPUT: ticket_id es obligatorio.");
  }

  const metodoPago = String(ticket.metodo_pago ?? "").trim().toUpperCase();
  if (!["EFECTIVO", "TRANSFERENCIA", "MIXTO"].includes(metodoPago)) {
    throw new Error("INVALID_INPUT: Método de pago no permitido.");
  }

  const totalVenta = Number(ticket.total_venta);
  const montoEfectivo = Number(ticket.monto_efectivo);
  const montoTransferencia = Number(
    ticket.monto_transferencia !== undefined ? ticket.monto_transferencia : (ticket.monto_transf ?? 0)
  );

  if (
    !Number.isFinite(totalVenta) ||
    !Number.isFinite(montoEfectivo) ||
    !Number.isFinite(montoTransferencia) ||
    totalVenta < 0 ||
    montoEfectivo < 0 ||
    montoTransferencia < 0
  ) {
    throw new Error("INVALID_INPUT: Los importes del ticket deben ser números no negativos válidos.");
  }

  if (Math.abs((montoEfectivo + montoTransferencia) - totalVenta) > 0.01) {
    throw new Error("INVALID_INPUT: El monto en efectivo más transferencia debe ser exactamente igual al total.");
  }
  if (metodoPago === "EFECTIVO" && (Math.abs(montoEfectivo - totalVenta) > 0.01 || montoTransferencia !== 0)) {
    throw new Error("INVALID_INPUT: El pago en efectivo no coincide con el método de pago.");
  }
  if (metodoPago === "TRANSFERENCIA" && (Math.abs(montoTransferencia - totalVenta) > 0.01 || montoEfectivo !== 0)) {
    throw new Error("INVALID_INPUT: El pago por transferencia no coincide con el método de pago.");
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("INVALID_INPUT: La venta debe tener al menos un artículo.");
  }

  const fechaHoraUtc = normalizarFechaHoraUtc(ticket.fecha_hora_utc || ticket.fecha);
  const esNocturno = ticket.es_nocturno ? 1 : 0;

  let sumaSubtotales = 0;
  const itemsNormalizados = items.map((it) => {
    const productoNombre = String(it?.producto ?? it?.producto_nombre ?? "").trim();
    if (!productoNombre) {
      throw new Error("INVALID_INPUT: Cada ítem requiere nombre de producto.");
    }
    const cantidad = Number(it?.cantidad);
    if (!Number.isFinite(cantidad) || cantidad <= 0) {
      throw new Error("INVALID_INPUT: La cantidad de cada ítem debe ser mayor a cero.");
    }
    const precioUnitario = Number(
      it?.precio_unit !== undefined ? it.precio_unit : it?.precio_unitario
    );
    if (!Number.isFinite(precioUnitario) || precioUnitario < 0) {
      throw new Error("INVALID_INPUT: Precio unitario inválido.");
    }
    const subtotalCalc = Math.round(cantidad * precioUnitario);
    if (it?.subtotal !== undefined && Math.abs(Number(it.subtotal) - subtotalCalc) > 0.01) {
      throw new Error("INVALID_INPUT: El subtotal del ítem no coincide con cantidad * precio_unitario.");
    }
    sumaSubtotales += subtotalCalc;

    let costoSnapshot = null;
    if (it?.costo_unitario !== undefined && it?.costo_unitario !== null) {
      const cVal = Number(it.costo_unitario);
      if (!Number.isFinite(cVal) || cVal < 0) {
        throw new Error("INVALID_INPUT: costo_unitario inválido.");
      }
      costoSnapshot = Math.round(cVal);
    }

    const rawPid = it?.producto_id ?? it?.id_producto ?? null;
    let productoIdIn = null;
    if (rawPid !== null && rawPid !== undefined && String(rawPid).trim() !== "") {
      const parsedPid = Number(rawPid);
      if (Number.isInteger(parsedPid) && parsedPid > 0) {
        productoIdIn = parsedPid;
      }
    }

    return {
      producto_id: productoIdIn,
      producto_nombre: productoNombre,
      cantidad,
      unidad: String(it?.unidad || "Unidad").trim(),
      precio_unitario: Math.round(precioUnitario),
      subtotal: subtotalCalc,
      metodo_pago: metodoPago,
      costo_snapshot: costoSnapshot,
    };
  });

  return {
    cabecera: {
      id: ticketId,
      fecha_hora_utc: fechaHoraUtc,
      total_venta: Math.round(totalVenta),
      monto_efectivo: Math.round(montoEfectivo),
      monto_transferencia: Math.round(montoTransferencia),
      metodo_pago: metodoPago,
      es_nocturno: esNocturno,
    },
    items: itemsNormalizados,
    sumaSubtotales,
  };
}

export async function registrarVentaIdempotente(client, { ticket, items, usuario, idempotencyKey = null }) {
  const { cabecera, items: detalle, sumaSubtotales } = normalizarPayloadVenta(ticket, items);
  const ticketId = cabecera.id;

  const round3Stock = (v) => {
    const res = Math.round(Number(v) * 1000) / 1000;
    return Object.is(res, -0) ? 0 : res;
  };

  // SUBREQUEST 1: Batch de lectura único (idempotencia + catálogo + estado de stock) -> O(1) subrequests
  const explicitPids = [...new Set(detalle.map((i) => i.producto_id).filter((id) => id !== null && id !== undefined))];
  const nombresUnicos = [...new Set(detalle.map((i) => i.producto_nombre.toLowerCase()))];

  const readStmts = [
    {
      sql: "SELECT id, total_venta, monto_efectivo, monto_transferencia, metodo_pago, fecha_hora_utc, anulado FROM tickets WHERE id = ?;",
      args: [ticketId],
    },
    {
      sql: "SELECT producto_nombre, cantidad, precio_unitario, subtotal FROM ticket_items WHERE ticket_id = ? ORDER BY id ASC;",
      args: [ticketId],
    },
  ];

  let explicitPidsIdx = -1;
  if (explicitPids.length > 0) {
    explicitPidsIdx = readStmts.length;
    const pidPh = explicitPids.map(() => "?").join(",");
    readStmts.push({
      sql: `SELECT id, costo as costo_unitario,
                   COALESCE(controla_stock, 0) as controla_stock,
                   COALESCE(stock_actual, 0) as stock_actual
            FROM productos
            WHERE id IN (${pidPh});`,
      args: explicitPids,
    });
  }

  let namesIdx = -1;
  if (nombresUnicos.length > 0) {
    namesIdx = readStmts.length;
    const namePh = nombresUnicos.map(() => "?").join(",");
    readStmts.push({
      sql: `SELECT LOWER(nombre) as nombre_lower, COUNT(*) as cnt,
                   MIN(id) as id,
                   MIN(costo) as costo_unitario,
                   MIN(COALESCE(controla_stock, 0)) as controla_stock,
                   MIN(COALESCE(stock_actual, 0)) as stock_actual
            FROM productos
            WHERE activo = 1 AND LOWER(nombre) IN (${namePh})
            GROUP BY LOWER(nombre);`,
      args: nombresUnicos,
    });
  }

  const readRes = await client.batch(readStmts, "read");
  const prev = readRes[0];
  const prevItemsRs = readRes[1];

  if (prev.rows.length > 0) {
    const row = prev.rows[0];
    const sameHeader =
      Number(row.anulado) === 0 &&
      Math.abs(Number(row.total_venta) - cabecera.total_venta) <= 0.01 &&
      Math.abs(Number(row.monto_efectivo) - cabecera.monto_efectivo) <= 0.01 &&
      Math.abs(Number(row.monto_transferencia) - cabecera.monto_transferencia) <= 0.01 &&
      String(row.metodo_pago) === cabecera.metodo_pago &&
      prevItemsRs.rows.length === detalle.length;

    let sameItems = sameHeader;
    if (sameHeader) {
      const sortKey = (x) =>
        `${String(x.producto_nombre).toLowerCase()}|${Number(x.cantidad).toFixed(4)}|${Number(x.precio_unitario)}|${Number(x.subtotal)}`;
      const a = prevItemsRs.rows.map(sortKey).sort();
      const b = detalle.map(sortKey).sort();
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
          sameItems = false;
          break;
        }
      }
    }

    if (!sameItems) {
      throw new Error(`CONFLICT: El ticket '${ticketId}' ya existe pero con contenido discordante.`);
    }

    return {
      ticket_id: row.id,
      status: "existente",
      mensaje: "Venta previamente registrada (operación idempotente).",
      total_venta: Number(row.total_venta),
      monto_efectivo: Number(row.monto_efectivo),
      monto_transferencia: Number(row.monto_transferencia),
      monto_transf: Number(row.monto_transferencia),
      metodo_pago: row.metodo_pago,
      fecha_hora_utc: row.fecha_hora_utc,
    };
  }

  if (Math.abs(sumaSubtotales - cabecera.total_venta) > 0.01) {
    throw new Error(
      `INVALID_INPUT: Los subtotales (${sumaSubtotales}) no coinciden con el total del ticket (${cabecera.total_venta}).`
    );
  }

  const prodsByIdMap = new Map();
  if (explicitPidsIdx >= 0) {
    for (const r of readRes[explicitPidsIdx].rows) {
      prodsByIdMap.set(Number(r.id), {
        id: Number(r.id),
        costo_unitario: r.costo_unitario !== null && r.costo_unitario !== undefined ? Number(r.costo_unitario) : null,
        controla_stock: Number(r.controla_stock ?? 0) === 1 ? 1 : 0,
        stock_actual: round3Stock(r.stock_actual ?? 0),
      });
    }
  }

  const prodsByNameMap = new Map();
  if (namesIdx >= 0) {
    for (const r of readRes[namesIdx].rows) {
      if (Number(r.cnt) === 1) {
        prodsByNameMap.set(r.nombre_lower, {
          id: Number(r.id),
          costo_unitario: r.costo_unitario !== null && r.costo_unitario !== undefined ? Number(r.costo_unitario) : null,
          controla_stock: Number(r.controla_stock ?? 0) === 1 ? 1 : 0,
          stock_actual: round3Stock(r.stock_actual ?? 0),
        });
      }
    }
  }

  const statements = [
    {
      sql: `INSERT INTO tickets (id, fecha_hora_utc, total_venta, monto_efectivo, monto_transferencia, metodo_pago, es_nocturno)
            VALUES (?, ?, ?, ?, ?, ?, ?);`,
      args: [
        cabecera.id,
        cabecera.fecha_hora_utc,
        cabecera.total_venta,
        cabecera.monto_efectivo,
        cabecera.monto_transferencia,
        cabecera.metodo_pago,
        cabecera.es_nocturno,
      ],
    },
  ];

  // Agrupar cantidades por producto_id para productos controlados (sin bloquear jamás)
  const stockDeductionsMap = new Map();

  for (const it of detalle) {
    const prod =
      it.producto_id !== null && prodsByIdMap.has(it.producto_id)
        ? prodsByIdMap.get(it.producto_id)
        : prodsByNameMap.get(it.producto_nombre.toLowerCase());
    const prodId = prod ? prod.id : null;
    const costoUnit =
      it.costo_snapshot !== null && it.costo_snapshot !== undefined
        ? it.costo_snapshot
        : (prod ? prod.costo_unitario : null);

    statements.push({
      sql: `INSERT INTO ticket_items (ticket_id, producto_id, producto_nombre, cantidad, unidad, precio_unitario, subtotal, metodo_pago, costo_unitario)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      args: [
        cabecera.id,
        prodId,
        it.producto_nombre,
        it.cantidad,
        it.unidad,
        it.precio_unitario,
        it.subtotal,
        it.metodo_pago,
        costoUnit,
      ],
    });

    if (prod && prod.controla_stock === 1) {
      const prevAcc = stockDeductionsMap.get(prod.id);
      if (prevAcc) {
        prevAcc.qty = round3Stock(prevAcc.qty + it.cantidad);
      } else {
        stockDeductionsMap.set(prod.id, {
          stockAnterior: prod.stock_actual,
          qty: round3Stock(it.cantidad),
        });
      }
    }
  }

  const nowStockIso = new Date().toISOString();
  for (const [pid, info] of stockDeductionsMap.entries()) {
    if (info.qty <= 0) continue;
    const stockNuevo = round3Stock(info.stockAnterior - info.qty);
    const delta = round3Stock(-info.qty);
    statements.push({
      sql: "UPDATE productos SET stock_actual = ?, fecha_stock_actualizado = ? WHERE id = ?;",
      args: [stockNuevo, nowStockIso, pid],
    });
    statements.push({
      sql: `INSERT INTO stock_movimientos (
              producto_id, fecha_hora_utc, tipo, cantidad_delta,
              stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
              motivo, usuario
            )
            VALUES (?, ?, 'venta', ?, ?, ?, 'ticket', ?, ?, ?);`,
      args: [
        pid,
        nowStockIso,
        delta,
        info.stockAnterior,
        stockNuevo,
        String(cabecera.id),
        `Venta ticket ${cabecera.id}`,
        usuario || "sistema",
      ],
    });
  }

  statements.push({
    sql: `INSERT INTO ventas_auditoria (ticket_id, item_id, accion, motivo, usuario, datos_nuevos_json, creado_en_utc)
          VALUES (?, NULL, 'CREACION', 'Alta inicial de venta', ?, ?, ?);`,
    args: [
      cabecera.id,
      usuario || "sistema",
      JSON.stringify({ cabecera, items: detalle, idempotency_key: idempotencyKey }),
      cabecera.fecha_hora_utc,
    ],
  });

  statements.push(
    enqueueOutboxStatement({
      eventType: "SALE_CONFIRMED",
      entityType: "TICKET",
      entityId: cabecera.id,
      actionType: "CONFIRM",
      idempotencyKey: `COMM_SALE_${cabecera.id}_CONFIRM`,
      payload: {
        ticket_id: cabecera.id,
        fecha_hora_utc: cabecera.fecha_hora_utc,
        total_venta_cents: Math.round(cabecera.total_venta * 100),
        monto_efectivo_cents: Math.round(cabecera.monto_efectivo * 100),
        monto_transferencia_cents: Math.round(cabecera.monto_transferencia * 100),
        metodo_pago: cabecera.metodo_pago,
        usuario: usuario || "sistema",
        items_count: detalle.length,
      },
      createdAt: cabecera.fecha_hora_utc,
    })
  );

  // SUBREQUEST 2: Batch de escritura único (ticket + items + stock + kardex + auditoría + outbox)
  await client.batch(statements, "write");

  return {
    ticket_id: cabecera.id,
    status: "registrado",
    mensaje: "Venta registrada exitosamente.",
    total_venta: cabecera.total_venta,
    monto_efectivo: cabecera.monto_efectivo,
    monto_transferencia: cabecera.monto_transferencia,
    monto_transf: cabecera.monto_transferencia,
    items_count: detalle.length,
    metodo_pago: cabecera.metodo_pago,
    fecha_hora_utc: cabecera.fecha_hora_utc,
  };
}

export async function listarVentas(
  client,
  {
    fecha = null,
    ticket_id = null,
    metodo_pago = null,
    busqueda = null,
    incluir_anuladas = true,
    limit = null,
    offset = 0,
  } = {}
) {
  let baseWhere = "WHERE 1=1";
  const baseArgs = [];
  if (ticket_id) {
    baseWhere += " AND t.id = ?";
    baseArgs.push(ticket_id);
  }
  if (metodo_pago && metodo_pago !== "TODOS") {
    baseWhere += " AND t.metodo_pago = ?";
    baseArgs.push(metodo_pago.toUpperCase());
  }
  if (fecha) {
    const { desdeUtc, hastaUtc } = obtenerRangoUtcDiaJujuy(fecha);
    baseWhere += " AND t.fecha_hora_utc >= ? AND t.fecha_hora_utc <= ?";
    baseArgs.push(desdeUtc, hastaUtc);
  }
  if (busqueda && String(busqueda).trim()) {
    const q = `%${String(busqueda).trim()}%`;
    baseWhere +=
      " AND (t.id LIKE ? OR EXISTS (SELECT 1 FROM ticket_items ti2 WHERE ti2.ticket_id = t.id AND ti2.producto_nombre LIKE ?))";
    baseArgs.push(q, q);
  }

  const defaultLimit = fecha ? 500 : 100;
  const parsedLimit = limit !== null && limit !== undefined ? Number(limit) : NaN;
  const effectiveLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.trunc(parsedLimit) : defaultLimit;
  const parsedOffset = Number(offset);
  const effectiveOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.trunc(parsedOffset) : 0;

  const rowsWhere = incluir_anuladas ? baseWhere : `${baseWhere} AND t.anulado = 0`;
  const sqlRows = `
    SELECT t.id, t.fecha_hora_utc, t.total_venta, t.monto_efectivo, t.monto_transferencia, t.metodo_pago, t.anulado, t.motivo_anulacion,
           COUNT(ti.id) as cantidad_items,
           GROUP_CONCAT(ti.producto_nombre || ' x' || CAST(ti.cantidad AS TEXT), ', ') as resumen_items
    FROM tickets t
    LEFT JOIN ticket_items ti ON ti.ticket_id = t.id
    ${rowsWhere}
    GROUP BY t.id
    ORDER BY t.fecha_hora_utc DESC, t.id DESC
    LIMIT ? OFFSET ?;
  `;
  const rowsArgs = [...baseArgs, effectiveLimit, effectiveOffset];

  const sqlResumen = `
    SELECT
      COALESCE(SUM(CASE WHEN t.anulado = 0 THEN 1 ELSE 0 END), 0) as cant_activas,
      COALESCE(SUM(CASE WHEN t.anulado != 0 THEN 1 ELSE 0 END), 0) as cant_anuladas,
      COALESCE(SUM(CASE WHEN t.anulado = 0 THEN t.total_venta ELSE 0 END), 0) as total_facturado,
      COALESCE(SUM(CASE WHEN t.anulado = 0 THEN t.monto_efectivo ELSE 0 END), 0) as total_efectivo,
      COALESCE(SUM(CASE WHEN t.anulado = 0 THEN t.monto_transferencia ELSE 0 END), 0) as total_transferencia
    FROM tickets t
    ${baseWhere};
  `;

  const [rs, rsResumen] = await client.batch(
    [
      { sql: sqlRows, args: rowsArgs },
      { sql: sqlResumen, args: baseArgs },
    ],
    "read"
  );

  const ventas = rs.rows.map((r) => ({
    ...r,
    id: r.id,
    ticket_id: r.id,
    fecha: formatearFechaLocalAr(r.fecha_hora_utc),
    fecha_hora_utc: r.fecha_hora_utc,
    total_venta: Number(r.total_venta),
    monto_efectivo: Number(r.monto_efectivo),
    monto_transferencia: Number(r.monto_transferencia),
    monto_transf: Number(r.monto_transferencia),
    metodo_pago: r.metodo_pago,
    cantidad_items: Number(r.cantidad_items || 0),
    anulado: Boolean(r.anulado),
    motivo_anulacion: r.motivo_anulacion || undefined,
    resumen_items: r.resumen_items || "",
  }));

  const agg = rsResumen.rows[0] || {};
  const cantActivas = Number(agg.cant_activas) || 0;
  const cantAnuladas = Number(agg.cant_anuladas) || 0;
  const totalRegistros = incluir_anuladas ? cantActivas + cantAnuladas : cantActivas;
  const resumen = {
    total_registros: totalRegistros,
    cant_activas: cantActivas,
    cant_anuladas: cantAnuladas,
    total_facturado: Number(agg.total_facturado) || 0,
    total_efectivo: Number(agg.total_efectivo) || 0,
    total_transferencia: Number(agg.total_transferencia) || 0,
  };

  return {
    total: totalRegistros,
    ventas,
    resumen,
  };
}

export async function obtenerDetalleVenta(client, ticketId) {
  const tRs = await client.execute({ sql: "SELECT * FROM tickets WHERE id = ?;", args: [ticketId] });
  if (tRs.rows.length === 0) return null;

  const t = tRs.rows[0];
  const iRs = await client.execute({
    sql: "SELECT * FROM ticket_items WHERE ticket_id = ? ORDER BY id ASC;",
    args: [ticketId],
  });
  const aRs = await client
    .execute({ sql: "SELECT * FROM ventas_auditoria WHERE ticket_id = ? ORDER BY id ASC;", args: [ticketId] })
    .catch(() => ({ rows: [] }));

  const items = iRs.rows.map((it) => ({
    ...it,
    id: Number(it.id),
    ticket_id: it.ticket_id,
    producto_id: it.producto_id !== null && it.producto_id !== undefined ? Number(it.producto_id) : undefined,
    producto: it.producto_nombre,
    producto_nombre: it.producto_nombre,
    cantidad: Number(it.cantidad),
    unidad: it.unidad || "Unidad",
    precio_unit: Number(it.precio_unitario),
    precio_unitario: Number(it.precio_unitario),
    subtotal: Number(it.subtotal),
    metodo_pago: it.metodo_pago,
    costo_unitario: it.costo_unitario !== null && it.costo_unitario !== undefined ? Number(it.costo_unitario) : null,
  }));

  const ticketObj = {
    ...t,
    id: t.id,
    ticket_id: t.id,
    fecha: formatearFechaLocalAr(t.fecha_hora_utc),
    fecha_hora_utc: t.fecha_hora_utc,
    total_venta: Number(t.total_venta),
    monto_efectivo: Number(t.monto_efectivo),
    monto_transferencia: Number(t.monto_transferencia),
    monto_transf: Number(t.monto_transferencia),
    metodo_pago: t.metodo_pago,
    es_nocturno: Boolean(t.es_nocturno),
    anulado: Boolean(t.anulado),
    motivo_anulacion: t.motivo_anulacion || undefined,
  };

  return {
    ...ticketObj,
    ticket: ticketObj,
    items,
    auditoria: aRs.rows,
  };
}

export async function anularVenta(client, ticketId, usuario, motivo) {
  const existing = await obtenerDetalleVenta(client, ticketId);
  if (!existing) {
    throw new Error(`NOT_FOUND: El ticket '${ticketId}' no existe.`);
  }
  if (Number(existing.ticket?.anulado || 0) === 1) {
    return {
      ...existing,
      anulado: true,
      motivo: existing.ticket?.motivo_anulacion || motivo,
    };
  }

  const nowUtc = new Date().toISOString();
  const round3Stock = (v) => {
    const res = Math.round(Number(v) * 1000) / 1000;
    return Object.is(res, -0) ? 0 : res;
  };

  // Consultar movimientos previos de stock en 1 solo batch read para reintegrar sin doble reintegro
  const stockWriteStmts = [];
  try {
    const stockReadRes = await client.batch(
      [
        {
          sql: `SELECT 1 as existe FROM stock_movimientos
                WHERE referencia_tipo = 'ticket' AND referencia_id = ? AND tipo = 'anulacion_venta'
                LIMIT 1;`,
          args: [String(ticketId)],
        },
        {
          sql: `SELECT sm.producto_id,
                       SUM(ABS(sm.cantidad_delta)) as qty,
                       COALESCE(p.controla_stock, 0) as controla_stock,
                       COALESCE(p.stock_actual, 0) as stock_actual
                FROM stock_movimientos sm
                JOIN productos p ON p.id = sm.producto_id
                WHERE sm.referencia_tipo = 'ticket' AND sm.referencia_id = ? AND sm.tipo = 'venta'
                GROUP BY sm.producto_id;`,
          args: [String(ticketId)],
        },
      ],
      "read"
    );

    const yaRevertido = stockReadRes[0].rows.length > 0;
    if (!yaRevertido) {
      const motivoTxt = String(motivo || "").trim() || `Anulación ticket ${ticketId}`;
      for (const r of stockReadRes[1].rows) {
        if (Number(r.controla_stock ?? 0) !== 1) continue;
        const qty = round3Stock(r.qty ?? 0);
        if (qty <= 0) continue;
        const pid = Number(r.producto_id);
        const stockAnt = round3Stock(r.stock_actual ?? 0);
        const stockNuevo = round3Stock(stockAnt + qty);
        stockWriteStmts.push({
          sql: "UPDATE productos SET stock_actual = ?, fecha_stock_actualizado = ? WHERE id = ?;",
          args: [stockNuevo, nowUtc, pid],
        });
        stockWriteStmts.push({
          sql: `INSERT INTO stock_movimientos (
                  producto_id, fecha_hora_utc, tipo, cantidad_delta,
                  stock_anterior, stock_nuevo, referencia_tipo, referencia_id,
                  motivo, usuario
                )
                VALUES (?, ?, 'anulacion_venta', ?, ?, ?, 'ticket', ?, ?, ?);`,
          args: [pid, nowUtc, qty, stockAnt, stockNuevo, String(ticketId), motivoTxt, usuario || "sistema"],
        });
      }
    }
  } catch {
    // Fallback seguro si el entorno aún no tiene tabla stock_movimientos
  }

  const outboxStmt = enqueueOutboxStatement({
    eventType: "SALE_VOIDED",
    entityType: "TICKET",
    entityId: ticketId,
    actionType: "VOID",
    idempotencyKey: `COMM_SALE_${ticketId}_VOID`,
    payload: {
      ticket_id: ticketId,
      motivo,
      usuario: usuario || "sistema",
      total_venta_cents: Math.round(Number(existing.ticket?.total_venta || 0) * 100),
      monto_efectivo_cents: Math.round(Number(existing.ticket?.monto_efectivo || 0) * 100),
      monto_transferencia_cents: Math.round(Number(existing.ticket?.monto_transferencia || 0) * 100),
      metodo_pago: existing.ticket?.metodo_pago,
      reference_action: "CONFIRM",
      reference_idempotency_key: `COMM_SALE_${ticketId}_CONFIRM`,
    },
    createdAt: nowUtc,
  });
  await client.batch([
    {
      sql: "UPDATE tickets SET anulado = 1, motivo_anulacion = ? WHERE id = ?;",
      args: [motivo, ticketId],
    },
    ...stockWriteStmts,
    {
      sql: `INSERT INTO ventas_auditoria (ticket_id, item_id, accion, motivo, usuario, creado_en_utc)
            VALUES (?, NULL, 'ANULACION', ?, ?, ?);`,
      args: [ticketId, motivo, usuario, nowUtc],
    },
    outboxStmt,
  ], "write");
  const updated = await obtenerDetalleVenta(client, ticketId);
  return {
    ...updated,
    anulado: true,
    motivo,
  };
}

export async function editarItemVenta(
  client,
  ticketId,
  itemId,
  { cantidad, nueva_cantidad, nuevo_subtotal, precio_unitario, monto_efectivo, monto_transf, monto_transferencia },
  usuario
) {
  const tRs = await client.execute({
    sql: "SELECT id, total_venta, monto_efectivo, monto_transferencia, metodo_pago, anulado FROM tickets WHERE id = ?;",
    args: [ticketId],
  });
  if (tRs.rows.length === 0) {
    throw new Error(`NOT_FOUND: El ticket '${ticketId}' no existe.`);
  }
  const tRow = tRs.rows[0];
  if (Number(tRow.anulado) === 1) {
    throw new Error(`INVALID_INPUT: No se pueden editar ítems de un ticket anulado ('${ticketId}').`);
  }

  const iRs = await client.execute({
    sql: "SELECT id, cantidad, precio_unitario, subtotal, costo_unitario FROM ticket_items WHERE id = ? AND ticket_id = ?;",
    args: [itemId, ticketId],
  });
  if (iRs.rows.length === 0) {
    throw new Error(`NOT_FOUND: El ítem #${itemId} no pertenece al ticket '${ticketId}'.`);
  }
  const iRow = iRs.rows[0];

  const cantRaw = nueva_cantidad !== undefined && nueva_cantidad !== null ? nueva_cantidad : cantidad;
  const cantFinal = cantRaw !== undefined && cantRaw !== null ? Number(cantRaw) : Number(iRow.cantidad);
  if (!Number.isFinite(cantFinal) || cantFinal <= 0) {
    throw new Error("INVALID_INPUT: La cantidad del ítem debe ser mayor a 0.");
  }

  const precioUnitFinal =
    precio_unitario !== undefined && precio_unitario !== null && Number(precio_unitario) > 0
      ? Math.round(Number(precio_unitario))
      : Number(iRow.precio_unitario);

  const subtotalFinal =
    nuevo_subtotal !== undefined && nuevo_subtotal !== null
      ? Math.round(Number(nuevo_subtotal))
      : Math.round(cantFinal * precioUnitFinal);

  if (!Number.isFinite(subtotalFinal) || subtotalFinal < 0) {
    throw new Error("INVALID_INPUT: El subtotal del ítem no puede ser negativo.");
  }

  // Calcular el nuevo total de todos los ítems del ticket
  const allItemsRs = await client.execute({
    sql: "SELECT id, subtotal FROM ticket_items WHERE ticket_id = ?;",
    args: [ticketId],
  });
  let newTotal = 0;
  for (const row of allItemsRs.rows) {
    if (String(row.id) === String(itemId)) {
      newTotal += subtotalFinal;
    } else {
      newTotal += Number(row.subtotal);
    }
  }

  const oldTotal = Number(tRow.total_venta);
  const efvo = Number(tRow.monto_efectivo);
  const transf = Number(tRow.monto_transferencia);
  const diff = oldTotal - newTotal;

  let newEfvo = efvo;
  let newTransf = transf;
  let newMetodo = String(tRow.metodo_pago);

  const tieneDesgloseExplicito =
    monto_efectivo !== undefined || monto_transf !== undefined || monto_transferencia !== undefined;

  if (newTotal <= 0) {
    newTotal = 0;
    newEfvo = 0;
    newTransf = 0;
  } else if (tieneDesgloseExplicito) {
    newEfvo = Number(monto_efectivo !== undefined ? monto_efectivo : efvo);
    newTransf = Number(
      monto_transferencia !== undefined
        ? monto_transferencia
        : (monto_transf !== undefined ? monto_transf : transf)
    );
    if (
      !Number.isFinite(newEfvo) ||
      !Number.isFinite(newTransf) ||
      newEfvo < 0 ||
      newTransf < 0 ||
      Math.round(newEfvo + newTransf) !== newTotal
    ) {
      throw new Error(
        "INVALID_INPUT: Para editar el total de un ticket con pago MIXTO o desglose explícito, monto_efectivo + monto_transf debe igualar al nuevo total."
      );
    }
    newEfvo = Math.round(newEfvo);
    newTransf = Math.round(newTransf);
    if (newEfvo > 0 && newTransf > 0) {
      newMetodo = "MIXTO";
    } else if (newEfvo > 0) {
      newMetodo = "EFECTIVO";
    } else {
      newMetodo = "TRANSFERENCIA";
    }
  } else {
    if (diff > 0) {
      if (efvo >= diff) {
        newEfvo = efvo - diff;
        newTransf = transf;
      } else {
        newEfvo = 0;
        newTransf = Math.max(0, transf - (diff - efvo));
      }
    } else if (diff < 0) {
      if (transf > 0 && efvo === 0) {
        newTransf = transf - diff;
        newEfvo = efvo;
      } else {
        newEfvo = efvo - diff;
        newTransf = transf;
      }
    }

    if (newEfvo + newTransf !== newTotal) {
      newEfvo = Math.max(0, newTotal - newTransf);
    }

    if (newEfvo > 0 && newTransf > 0) {
      newMetodo = "MIXTO";
    } else if (newEfvo > 0) {
      newMetodo = "EFECTIVO";
    } else {
      newMetodo = "TRANSFERENCIA";
    }
  }

  const nowUtc = new Date().toISOString();
  const itemPrev = {
    item_id: Number(itemId),
    cantidad: Number(iRow.cantidad),
    subtotal: Number(iRow.subtotal),
    costo_unitario: iRow.costo_unitario !== null ? Number(iRow.costo_unitario) : null,
  };
  const itemNuevo = {
    item_id: Number(itemId),
    cantidad: cantFinal,
    subtotal: subtotalFinal,
    costo_unitario: iRow.costo_unitario !== null ? Number(iRow.costo_unitario) : null,
  };

  const isMixedReduction = Boolean(diff > 0 && efvo > 0 && transf > 0);
  const outboxStmt = enqueueOutboxStatement({
    eventType: "SALE_ADJUSTED",
    entityType: "TICKET",
    entityId: ticketId,
    actionType: "ADJUST",
    idempotencyKey: `COMM_SALE_${ticketId}_ADJUST_${itemId}_${Date.now()}`,
    payload: {
      ticket_id: ticketId,
      item_id: itemId,
      usuario: usuario || "sistema",
      old_total_venta_cents: Math.round(oldTotal * 100),
      new_total_venta_cents: Math.round(newTotal * 100),
      old_monto_efectivo_cents: Math.round(efvo * 100),
      old_monto_transferencia_cents: Math.round(transf * 100),
      monto_efectivo_cents: Math.round(newEfvo * 100),
      monto_transferencia_cents: Math.round(newTransf * 100),
      metodo_pago: newMetodo,
      diff_cents: Math.round(diff * 100),
      is_mixed_reduction: isMixedReduction,
      reference_action: "CONFIRM",
      reference_idempotency_key: `COMM_SALE_${ticketId}_CONFIRM`,
    },
    createdAt: nowUtc,
  });

  await client.batch([
    {
      sql: "UPDATE ticket_items SET cantidad = ?, precio_unitario = ?, subtotal = ? WHERE id = ? AND ticket_id = ?;",
      args: [cantFinal, precioUnitFinal, subtotalFinal, itemId, ticketId],
    },
    {
      sql: "UPDATE tickets SET total_venta = ?, monto_efectivo = ?, monto_transferencia = ?, metodo_pago = ? WHERE id = ?;",
      args: [newTotal, newEfvo, newTransf, newMetodo, ticketId],
    },
    {
      sql: `INSERT INTO ventas_auditoria (ticket_id, item_id, accion, motivo, usuario, datos_previos_json, datos_nuevos_json, creado_en_utc)
            VALUES (?, ?, 'EDICION_ITEM', 'Corrección de ítem en historial', ?, ?, ?, ?);`,
      args: [
        ticketId,
        itemId,
        usuario || "sistema",
        JSON.stringify(itemPrev),
        JSON.stringify(itemNuevo),
        nowUtc,
      ],
    },
    outboxStmt,
  ], "write");

  return obtenerDetalleVenta(client, ticketId);
}

// --- Módulo Cargas / Servicios ---
function mapearFilaServicio(c, status = undefined) {
  const out = {
    ...c,
    id: Number(c.id),
    fecha: formatearFechaLocalAr(c.fecha_hora_utc),
    fecha_hora_utc: c.fecha_hora_utc,
    servicio: c.servicio,
    tipo_servicio: c.servicio,
    monto_carga: Number(c.monto_carga),
    monto_capital: Number(c.monto_carga),
    monto_adicional: Number(c.monto_adicional),
    cargo_comision: Number(c.monto_adicional),
    total_cobrado: Number(c.total_cobrado),
    monto_total: Number(c.total_cobrado),
    pago_efvo: Number(c.pago_efectivo),
    pago_efectivo: Number(c.pago_efectivo),
    pago_transf: Number(c.pago_transferencia),
    pago_transferencia: Number(c.pago_transferencia),
    anulado: Boolean(c.anulado),
    idempotency_key: c.idempotency_key || undefined,
    plataforma_origen: c.plataforma_origen || null,
    servicio_destino: c.servicio_destino || null,
  };
  if (status) out.status = status;
  return out;
}

export async function registrarCargaIdempotente(client, { servicio, usuario, idempotencyKey = null }) {
  if (!servicio || typeof servicio !== "object") {
    throw new Error("INVALID_INPUT: Datos de carga inválidos.");
  }
  const key = idempotencyKey || servicio.idempotency_key || null;
  const nowUtc = normalizarFechaHoraUtc(servicio.fecha_hora_utc || servicio.fecha);
  const montoCarga = Number(servicio.monto_carga !== undefined ? servicio.monto_carga : servicio.monto_capital);
  const montoAdicional = Number(
    servicio.monto_adicional !== undefined ? servicio.monto_adicional : (servicio.cargo_comision ?? 0)
  );
  if (!Number.isFinite(montoCarga) || montoCarga <= 0 || !Number.isFinite(montoAdicional) || montoAdicional < 0) {
    throw new Error("INVALID_INPUT: Monto de carga o adicional inválido.");
  }
  const totalCobrado = Number(
    servicio.total_cobrado !== undefined
      ? servicio.total_cobrado
      : (servicio.monto_total !== undefined ? servicio.monto_total : montoCarga + montoAdicional)
  );

  let pagoEfvo;
  let pagoTransf;
  if (
    servicio.pago_efvo !== undefined ||
    servicio.pago_efectivo !== undefined ||
    servicio.pago_transf !== undefined ||
    servicio.pago_transferencia !== undefined
  ) {
    pagoEfvo = Number(servicio.pago_efvo !== undefined ? servicio.pago_efvo : (servicio.pago_efectivo ?? 0));
    pagoTransf = Number(
      servicio.pago_transf !== undefined ? servicio.pago_transf : (servicio.pago_transferencia ?? 0)
    );
  } else {
    pagoEfvo = servicio.metodo_pago === "TRANSFERENCIA" ? 0 : totalCobrado;
    pagoTransf = servicio.metodo_pago === "TRANSFERENCIA" ? totalCobrado : 0;
  }

  if (Math.abs((pagoEfvo + pagoTransf) - totalCobrado) > 0.01) {
    throw new Error("INVALID_INPUT: La suma de pago en efectivo y transferencia debe igualar el total cobrado.");
  }

  const tipoRaw = String(servicio.servicio || servicio.tipo_servicio || servicio.servicio_destino || "").trim();
  if (!tipoRaw) {
    throw new Error("INVALID_INPUT: El nombre del servicio es obligatorio.");
  }

  const MAPA_SERVICIOS_VALIDOS = {
    "PREPAY": ["SUBE", "Personal", "Movistar", "Claro"],
    "CLARO COMERCIOS": ["Claro"],
    "MERCADO PAGO": ["PREPAY", "SUBE", "Personal", "Movistar", "Claro"],
  };
  const SERVICIOS_PROHIBIDOS = new Set(["DIRECTV", "TUENTI", "OTRO", "RECARGA VIRTUAL"]);

  if (SERVICIOS_PROHIBIDOS.has(tipoRaw.toUpperCase())) {
    throw new Error(`UNPROCESSABLE: El servicio '${tipoRaw}' no se encuentra habilitado en la matriz oficial.`);
  }

  let plataformaOrigen = servicio.plataforma_origen !== undefined && servicio.plataforma_origen !== null && String(servicio.plataforma_origen).trim() !== ""
    ? String(servicio.plataforma_origen).trim().toUpperCase()
    : null;
  let servicioDestino = servicio.servicio_destino !== undefined && servicio.servicio_destino !== null && String(servicio.servicio_destino).trim() !== ""
    ? String(servicio.servicio_destino).trim()
    : null;
  let tipo = tipoRaw;

  if (plataformaOrigen !== null || servicioDestino !== null) {
    if (!plataformaOrigen || !servicioDestino) {
      throw new Error("UNPROCESSABLE: Debe especificar tanto plataforma_origen como servicio_destino.");
    }
    if (!MAPA_SERVICIOS_VALIDOS[plataformaOrigen]) {
      throw new Error(`UNPROCESSABLE: Plataforma de origen '${plataformaOrigen}' inválida. Opciones válidas: PREPAY, CLARO COMERCIOS, MERCADO PAGO.`);
    }
    const permitidos = MAPA_SERVICIOS_VALIDOS[plataformaOrigen];
    const matchDest = permitidos.find(d => d.toUpperCase() === servicioDestino.toUpperCase());
    if (!matchDest) {
      throw new Error(`UNPROCESSABLE: Combinación inválida: el servicio '${servicioDestino}' no está habilitado para la plataforma '${plataformaOrigen}'.`);
    }
    servicioDestino = matchDest;
    tipo = matchDest;
  }

  if (key) {
    const prev = await client.execute({
      sql: "SELECT * FROM cargas_servicios WHERE idempotency_key = ?;",
      args: [key],
    });
    if (prev.rows.length > 0) {
      const row = prev.rows[0];
      if (
        Math.abs(Number(row.total_cobrado) - totalCobrado) > 0.01 ||
        Math.abs(Number(row.monto_carga) - montoCarga) > 0.01 ||
        String(row.servicio).toLowerCase() !== tipo.toLowerCase()
      ) {
        throw new Error("CONFLICT: Mismo idempotency_key con payload discordante");
      }
      return mapearFilaServicio(row, "existente");
    }
  }

  const fechaOpJujuy = normalizarFechaIsoJujuy(servicio.fecha_hora_utc || nowUtc);
  const tesoreriaActiva = await tesoreriaEstaActivaWorker(client, servicio);
  const coordKey = key || `SRV_${crypto.randomUUID()}`;

  if (tesoreriaActiva && plataformaOrigen === "PREPAY") {
    await solicitarPreReservaPrepayWorker(client, {
      servicioDestino: servicioDestino || tipo,
      montoCarga,
      montoAdicional,
      pagoEfvo,
      pagoTransf,
      fechaOp: fechaOpJujuy,
      idempotencyKey: coordKey,
      usuario: usuario || "sistema",
    });
  }

  let cargaId;
  let tesoreriaMovementId = null;

  try {
    if (servicio._simulate_interrupt_after_reservation) {
      throw new Error("INTERRUPTED_AFTER_RESERVATION: Fallo simulado antes de confirmar carga comercial.");
    }

    if (tesoreriaActiva && plataformaOrigen === "PREPAY") {
      // PREPAY: lote atómico de commit comercial + auditoría
      const batchStmts = [
        {
          sql: `INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado, idempotency_key, plataforma_origen, servicio_destino)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?);`,
          args: [nowUtc, tipo, montoCarga, montoAdicional, totalCobrado, pagoEfvo, pagoTransf, coordKey, plataformaOrigen, servicioDestino],
        },
        {
          sql: `INSERT INTO cargas_servicios_auditoria (carga_id, accion, valores_nuevos, fecha_utc, actor)
                VALUES ((SELECT id FROM cargas_servicios WHERE idempotency_key = ?), 'CREAR', ?, ?, ?);`,
          args: [coordKey, JSON.stringify(servicio), nowUtc, usuario || "sistema"],
        },
      ];
      await client.batch(batchStmts, "write");

      const rs = await client.execute({
        sql: "SELECT id FROM cargas_servicios WHERE idempotency_key = ?;",
        args: [coordKey],
      });
      cargaId = Number(rs.rows[0]?.id) || 1;

      await confirmarPreReservaComercialWorker(client, {
        idempotencyKey: coordKey,
        cargaId,
        servicio: tipo,
        plataformaOrigen,
        servicioDestino: servicioDestino || tipo,
        montoCarga,
        montoAdicional,
        totalCobrado,
        pagoEfvo,
        pagoTransf,
        fechaOp: fechaOpJujuy,
        usuario: usuario || "sistema",
      });

      if (!servicio._simulate_interrupt_after_commercial_commit) {
        const applied = await aplicarLiquidacionPrepayOutboxWorker(client, {
          idempotencyKey: coordKey,
          usuario: usuario || "sistema",
          simulateOutboxError: Boolean(servicio._simulate_outbox_error),
        });
        tesoreriaMovementId = applied?.primary_movement_id || null;
      }
    } else {
      // Flujo comercial base / No-PREPAY: lote atómico de inserción de carga, auditoría y outbox
      const outboxEventId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `evt_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const batchStmts = [
        {
          sql: `INSERT INTO cargas_servicios (fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado, idempotency_key, plataforma_origen, servicio_destino)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?);`,
          args: [nowUtc, tipo, montoCarga, montoAdicional, totalCobrado, pagoEfvo, pagoTransf, coordKey, plataformaOrigen, servicioDestino],
        },
        {
          sql: `INSERT INTO cargas_servicios_auditoria (carga_id, accion, valores_nuevos, fecha_utc, actor)
                VALUES ((SELECT id FROM cargas_servicios WHERE idempotency_key = ?), 'CREAR', ?, ?, ?);`,
          args: [coordKey, JSON.stringify(servicio), nowUtc, usuario || "sistema"],
        },
        {
          sql: `INSERT OR IGNORE INTO commercial_events_outbox (
                  event_id, event_type, entity_type, entity_id, action_type,
                  idempotency_key, payload_canonical_hash, payload, status,
                  tesoreria_movement_id, created_at, updated_at, published_at
                ) VALUES (
                  ?, 'SERVICE_CREATED', 'SERVICE_LOAD',
                  (SELECT CAST(id AS TEXT) FROM cargas_servicios WHERE idempotency_key = ?),
                  'CREATE',
                  ?,
                  ?,
                  json_set(?, '$.id', (SELECT id FROM cargas_servicios WHERE idempotency_key = ?)),
                  'PUBLISHED',
                  NULL,
                  ?,
                  ?,
                  ?
                );`,
          args: [
            outboxEventId,
            coordKey,
            coordKey,
            `HASH_SRV_${coordKey}`,
            JSON.stringify({
              servicio: tipo,
              plataforma_origen: plataformaOrigen,
              servicio_destino: servicioDestino,
              monto_carga: montoCarga,
              monto_adicional: montoAdicional,
              total_cobrado: totalCobrado,
            }),
            coordKey,
            nowUtc,
            nowUtc,
            nowUtc,
          ],
        },
      ];

      await client.batch(batchStmts, "write");

      const rs = await client.execute({
        sql: "SELECT id FROM cargas_servicios WHERE idempotency_key = ?;",
        args: [coordKey],
      });
      cargaId = Number(rs.rows[0]?.id) || 1;

      if (tesoreriaActiva && plataformaOrigen) {
        tesoreriaMovementId = await ejecutarCircuitoServicioTesoreriaWorker(
          client,
          {
            cargaId,
            plataformaOrigen,
            servicioDestino: servicioDestino || tipo,
            montoCarga,
            montoAdicional,
            pagoEfvo,
            pagoTransf,
            fechaOp: fechaOpJujuy,
          },
          usuario || "sistema",
          coordKey
        );
        if (tesoreriaMovementId) {
          await client.execute({
            sql: "UPDATE commercial_events_outbox SET tesoreria_movement_id = ? WHERE idempotency_key = ?;",
            args: [tesoreriaMovementId, coordKey],
          });
        }
      }
    }
  } catch (err) {
    if (tesoreriaActiva && plataformaOrigen === "PREPAY" && !servicio._keep_orphan_reservation) {
      await cancelarPreReservaPrepayWorker(client, {
        idempotencyKey: coordKey,
        motivo: `Fallo en commit comercial: ${err.message}`,
        usuario: usuario || "sistema",
      }).catch(() => {});
    }
    throw err;
  }

  return mapearFilaServicio(
    {
      id: cargaId,
      fecha_hora_utc: nowUtc,
      servicio: tipo,
      monto_carga: montoCarga,
      monto_adicional: montoAdicional,
      total_cobrado: totalCobrado,
      pago_efectivo: pagoEfvo,
      pago_transferencia: pagoTransf,
      anulado: 0,
      idempotency_key: key,
      plataforma_origen: plataformaOrigen,
      servicio_destino: servicioDestino,
    },
    "registrado"
  );
}

export async function listarServicios(client, { fecha = null, tipo = null, incluir_anuladas = false, plataforma_origen = null, servicio_destino = null } = {}) {
  let sql = `
    SELECT id, fecha_hora_utc, servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado, idempotency_key, plataforma_origen, servicio_destino
    FROM cargas_servicios
    WHERE 1=1
  `;
  const args = [];
  if (!incluir_anuladas) {
    sql += " AND anulado = 0";
  }
  if (tipo) {
    sql += " AND servicio = ?";
    args.push(tipo);
  }
  if (plataforma_origen) {
    sql += " AND plataforma_origen = ?";
    args.push(plataforma_origen);
  }
  if (servicio_destino) {
    sql += " AND servicio_destino = ?";
    args.push(servicio_destino);
  }
  if (fecha) {
    const { desdeUtc, hastaUtc } = obtenerRangoUtcDiaJujuy(fecha);
    sql += " AND fecha_hora_utc >= ? AND fecha_hora_utc <= ?";
    args.push(desdeUtc, hastaUtc);
  }
  sql += " ORDER BY fecha_hora_utc DESC;";

  const rs = await client.execute({ sql, args });
  return rs.rows.map((r) => mapearFilaServicio(r));
}

export async function obtenerResumenServicios(client, { fecha = null } = {}) {
  const { desdeUtc, hastaUtc } = obtenerRangoUtcDiaJujuy(fecha);
  const rs = await client.execute({
    sql: `
      SELECT servicio, monto_carga, monto_adicional, total_cobrado, pago_efectivo, pago_transferencia, anulado, plataforma_origen, servicio_destino
      FROM cargas_servicios
      WHERE fecha_hora_utc >= ? AND fecha_hora_utc <= ?;
    `,
    args: [desdeUtc, hastaUtc],
  });

  let totalOperaciones = 0;
  let totalCobrado = 0;
  let totalCapital = 0;
  let totalAdicional = 0;
  let totalEfectivo = 0;
  let totalTransferencia = 0;
  let capitalPrepay = 0;
  let capitalClaro = 0;
  let capitalSubeMp = 0;
  let operacionesAnuladas = 0;

  for (const r of rs.rows) {
    if (Number(r.anulado) === 1) {
      operacionesAnuladas += 1;
      continue;
    }
    totalOperaciones += 1;
    const cap = Number(r.monto_carga) || 0;
    const adic = Number(r.monto_adicional) || 0;
    const cob = Number(r.total_cobrado) || 0;
    const efv = Number(r.pago_efectivo) || 0;
    const trf = Number(r.pago_transferencia) || 0;

    totalCapital += cap;
    totalAdicional += adic;
    totalCobrado += cob;
    totalEfectivo += efv;
    totalTransferencia += trf;

    const { categoria } = clasificarServicio(r.servicio, r.plataforma_origen);
    if (categoria === "CLARO") {
      capitalClaro += cap;
    } else if (categoria === "SUBE_MP") {
      capitalSubeMp += cap;
    } else {
      capitalPrepay += cap;
    }
  }

  return {
    total_operaciones: totalOperaciones,
    total_cobrado: totalCobrado,
    total_capital: totalCapital,
    total_adicional: totalAdicional,
    total_comision: totalAdicional,
    total_efectivo: totalEfectivo,
    total_transferencia: totalTransferencia,
    capital_prepay: capitalPrepay,
    capital_claro: capitalClaro,
    capital_sube_mp: capitalSubeMp,
    operaciones_anuladas: operacionesAnuladas,
  };
}

export async function obtenerCargaPorId(client, cargaId) {
  const rs = await client.execute({ sql: "SELECT * FROM cargas_servicios WHERE id = ?;", args: [cargaId] });
  if (rs.rows.length === 0) return null;
  return mapearFilaServicio(rs.rows[0]);
}

export async function editarCargaServicio(client, cargaId, datos, usuario) {
  const actual = await obtenerCargaPorId(client, cargaId);
  if (!actual) {
    throw new Error(`NOT_FOUND: Carga ${cargaId} no encontrada.`);
  }
  if (actual.anulado) {
    throw new Error("CONFLICT: No se puede editar una carga anulada.");
  }

  const nowUtc = new Date().toISOString();
  const nuevoServicio = String(
    datos.servicio !== undefined
      ? datos.servicio
      : (datos.tipo_servicio !== undefined ? datos.tipo_servicio : actual.servicio)
  ).trim();
  const nuevoMontoCarga = Number(
    datos.monto_carga !== undefined
      ? datos.monto_carga
      : (datos.monto_capital !== undefined ? datos.monto_capital : actual.monto_carga)
  );
  const nuevoAdicional = Number(
    datos.monto_adicional !== undefined
      ? datos.monto_adicional
      : (datos.cargo_comision !== undefined ? datos.cargo_comision : actual.monto_adicional)
  );
  const nuevoTotal = datos.total_cobrado !== undefined || datos.monto_total !== undefined
    ? Number(datos.total_cobrado !== undefined ? datos.total_cobrado : datos.monto_total)
    : nuevoMontoCarga + nuevoAdicional;

  let nuevoEfvo = datos.pago_efvo !== undefined || datos.pago_efectivo !== undefined
    ? Number(datos.pago_efvo !== undefined ? datos.pago_efvo : datos.pago_efectivo)
    : actual.pago_efvo;
  let nuevoTransf = datos.pago_transf !== undefined || datos.pago_transferencia !== undefined
    ? Number(datos.pago_transf !== undefined ? datos.pago_transf : datos.pago_transferencia)
    : actual.pago_transf;

  // Si se modificó el total sin especificar desglose de pago y era pago simple, ajustar proporcionalmente
  if (
    datos.pago_efvo === undefined &&
    datos.pago_efectivo === undefined &&
    datos.pago_transf === undefined &&
    datos.pago_transferencia === undefined &&
    nuevoEfvo + nuevoTransf !== nuevoTotal
  ) {
    if (actual.pago_transf === 0) {
      nuevoEfvo = nuevoTotal;
      nuevoTransf = 0;
    } else if (actual.pago_efvo === 0) {
      nuevoEfvo = 0;
      nuevoTransf = nuevoTotal;
    }
  }

  if (!Number.isInteger(nuevoMontoCarga) || nuevoMontoCarga <= 0) {
    throw new Error("INVALID_INPUT: monto_carga debe ser entero > 0.");
  }
  if (!Number.isInteger(nuevoAdicional) || nuevoAdicional < 0) {
    throw new Error("INVALID_INPUT: monto_adicional debe ser entero >= 0.");
  }
  if (nuevoTotal !== nuevoMontoCarga + nuevoAdicional) {
    throw new Error("INVALID_INPUT: total_cobrado debe ser igual a monto_carga + monto_adicional.");
  }
  if (nuevoEfvo + nuevoTransf !== nuevoTotal) {
    throw new Error("INVALID_INPUT: pago_efvo + pago_transf debe igualar total_cobrado.");
  }

  const MAPA_SERVICIOS_VALIDOS = {
    "PREPAY": ["SUBE", "Personal", "Movistar", "Claro"],
    "CLARO COMERCIOS": ["Claro"],
    "MERCADO PAGO": ["PREPAY", "SUBE", "Personal", "Movistar", "Claro"],
  };
  const SERVICIOS_PROHIBIDOS = new Set(["DIRECTV", "TUENTI", "OTRO", "RECARGA VIRTUAL"]);

  if (datos.servicio !== undefined && SERVICIOS_PROHIBIDOS.has(nuevoServicio.toUpperCase())) {
    throw new Error(`INVALID_INPUT: El servicio '${nuevoServicio}' no se encuentra habilitado en la matriz oficial.`);
  }

  let nuevaPlat = datos.plataforma_origen !== undefined
    ? (datos.plataforma_origen ? String(datos.plataforma_origen).trim().toUpperCase() : null)
    : (actual.plataforma_origen || null);
  let nuevoDest = datos.servicio_destino !== undefined
    ? (datos.servicio_destino ? String(datos.servicio_destino).trim() : null)
    : (actual.servicio_destino || null);
  let servicioFinal = nuevoServicio;

  if (nuevaPlat !== null || nuevoDest !== null) {
    if (!nuevaPlat || !nuevoDest) {
      throw new Error("INVALID_INPUT: Combinación incompleta: debe especificar tanto la plataforma de origen como el servicio de destino.");
    }
    if (!MAPA_SERVICIOS_VALIDOS[nuevaPlat]) {
      throw new Error(`INVALID_INPUT: Plataforma de origen '${nuevaPlat}' inválida.`);
    }
    const permitidos = MAPA_SERVICIOS_VALIDOS[nuevaPlat];
    const matchDest = permitidos.find(d => d.toUpperCase() === nuevoDest.toUpperCase());
    if (!matchDest) {
      throw new Error(`INVALID_INPUT: Combinación inválida: el servicio '${nuevoDest}' no está disponible para la plataforma '${nuevaPlat}'.`);
    }
    nuevoDest = matchDest;
    servicioFinal = matchDest;
  }

  const outboxStmt = enqueueOutboxStatement({
    eventType: "SERVICE_ADJUSTED",
    entityType: "SERVICIO",
    entityId: cargaId,
    actionType: "ADJUST",
    idempotencyKey: `COMM_SERVICE_${cargaId}_ADJUST_${Date.now()}`,
    payload: {
      servicio_id: cargaId,
      servicio: servicioFinal,
      old_monto_carga_cents: Math.round(Number(actual.monto_carga || 0) * 100),
      old_monto_adicional_cents: Math.round(Number(actual.monto_adicional || 0) * 100),
      old_total_cobrado_cents: Math.round(Number(actual.total_cobrado || 0) * 100),
      old_pago_efectivo_cents: Math.round(Number(actual.pago_efvo || 0) * 100),
      old_pago_transferencia_cents: Math.round(Number(actual.pago_transf || 0) * 100),
      monto_carga_cents: Math.round(nuevoMontoCarga * 100),
      monto_adicional_cents: Math.round(nuevoAdicional * 100),
      total_cobrado_cents: Math.round(nuevoTotal * 100),
      pago_efectivo_cents: Math.round(nuevoEfvo * 100),
      pago_transferencia_cents: Math.round(nuevoTransf * 100),
      plataforma_origen: nuevaPlat,
      servicio_destino: nuevoDest,
      actor: usuario || "sistema",
      reference_action: "CONFIRM",
      reference_idempotency_key: `COMM_SERVICE_${cargaId}_CONFIRM`,
    },
    createdAt: nowUtc,
  });

  await client.batch([
    {
      sql: `UPDATE cargas_servicios
            SET servicio = ?, monto_carga = ?, monto_adicional = ?, total_cobrado = ?, pago_efectivo = ?, pago_transferencia = ?, plataforma_origen = ?, servicio_destino = ?
            WHERE id = ?;`,
      args: [servicioFinal, nuevoMontoCarga, nuevoAdicional, nuevoTotal, nuevoEfvo, nuevoTransf, nuevaPlat, nuevoDest, cargaId],
    },
    {
      sql: `INSERT INTO cargas_servicios_auditoria (carga_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
            VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
      args: [cargaId, JSON.stringify(actual), JSON.stringify(datos), nowUtc, usuario || "sistema"],
    },
    outboxStmt,
  ], "write");

  return obtenerCargaPorId(client, cargaId);
}

export async function anularCargaServicio(client, cargaId, usuario, motivo) {
  const nowUtc = new Date().toISOString();
  const outboxStmt = enqueueOutboxStatement({
    eventType: "SERVICE_VOIDED",
    entityType: "SERVICIO",
    entityId: cargaId,
    actionType: "VOID",
    idempotencyKey: `COMM_SERVICE_${cargaId}_VOID`,
    payload: {
      servicio_id: cargaId,
      motivo,
      actor: usuario || "sistema",
      reference_action: "CONFIRM",
      reference_idempotency_key: `COMM_SERVICE_${cargaId}_CONFIRM`,
    },
    createdAt: nowUtc,
  });

  await client.batch([
    {
      sql: "UPDATE cargas_servicios SET anulado = 1 WHERE id = ?;",
      args: [cargaId],
    },
    {
      sql: `INSERT INTO cargas_servicios_auditoria (carga_id, accion, valores_nuevos, fecha_utc, actor)
            VALUES (?, 'ANULAR', ?, ?, ?);`,
      args: [cargaId, JSON.stringify({ motivo }), nowUtc, usuario || "sistema"],
    },
    outboxStmt,
  ], "write");
  return { id: cargaId, anulado: true, motivo };
}

// --- Módulo Gastos y Cierres ---
function mapearFilaGasto(row) {
  if (!row) return null;
  const montoSalida = Number(row.monto_salida) || 0;
  return {
    id: Number(row.id),
    legacy_row_id: row.legacy_row_id || null,
    fecha: formatearFechaLocalAr(row.fecha_hora_utc),
    fecha_hora_utc: row.fecha_hora_utc,
    tipo: row.tipo,
    categoria: row.tipo,
    detalle: row.detalle,
    concepto: row.detalle,
    monto_salida: montoSalida,
    monto: montoSalida,
    origen_fondos: row.origen_fondos || "Caja diaria",
    metodo_pago: row.metodo_pago,
    anulado: Boolean(row.anulado),
    idempotency_key: row.idempotency_key || null,
  };
}

function normalizarOrigenFondosWorker(origenRaw, metodo) {
  if (metodo === "TRANSFERENCIA") {
    return "Banco / Transferencia";
  }
  const raw = String(origenRaw || "").trim();
  if (!raw) {
    return "Caja general";
  }
  const low = raw.toLowerCase();
  if (low === "caja general") return "Caja general";
  if (low === "caja diaria") return "Caja diaria";
  return raw;
}

function normalizarMontoCierreWorker(valor) {
  if (valor === null || valor === undefined) return 0;
  const num = Number(valor);
  if (!Number.isFinite(num)) return 0;
  const rounded = Number(num.toFixed(2));
  if (Math.abs(rounded) < 1e-9) return 0;
  return Number.isInteger(rounded) ? rounded : rounded;
}

function parseMontoFinitoWorker(valor, campo) {
  if (valor === null || valor === undefined || valor === "") {
    throw new Error(`INVALID_INPUT: ${campo} es obligatorio.`);
  }
  const num = Number(valor);
  if (!Number.isFinite(num)) {
    throw new Error(`INVALID_INPUT: ${campo} debe ser un número válido.`);
  }
  return normalizarMontoCierreWorker(num);
}

function parseMontoNoNegativoWorker(valor, campo) {
  const num = parseMontoFinitoWorker(valor, campo);
  if (num < 0) {
    throw new Error(`INVALID_INPUT: ${campo} debe ser un número >= 0.`);
  }
  return num;
}

export async function registrarGastoIdempotente(client, { gasto, usuario, idempotencyKey = null }) {
  const key = (idempotencyKey || gasto.idempotency_key || "").trim() || null;
  const nowUtc = normalizarFechaHoraUtc(gasto.fecha_hora_utc || gasto.fecha);
  const montoRaw = gasto.monto_salida !== undefined ? gasto.monto_salida : gasto.monto;
  const monto = Number(montoRaw);
  const concepto = String(gasto.detalle !== undefined ? gasto.detalle : (gasto.concepto || "")).trim();
  const cat = String(gasto.tipo !== undefined ? gasto.tipo : (gasto.categoria || "General")).trim() || "General";
  const metodo = String(gasto.metodo_pago || "EFECTIVO").trim().toUpperCase();
  const origenFondos = normalizarOrigenFondosWorker(gasto.origen_fondos, metodo);

  if (!concepto) {
    throw new Error("INVALID_INPUT: El detalle del gasto no puede estar vacío.");
  }
  if (!Number.isFinite(monto) || !Number.isInteger(monto) || monto <= 0) {
    throw new Error("INVALID_INPUT: monto_salida debe ser un entero > 0.");
  }
  if (!["EFECTIVO", "TRANSFERENCIA"].includes(metodo)) {
    throw new Error("INVALID_INPUT: metodo_pago debe ser EFECTIVO o TRANSFERENCIA.");
  }

  if (key) {
    const prev = await client.execute({
      sql: "SELECT * FROM gastos_retiros WHERE idempotency_key = ?;",
      args: [key],
    });
    if (prev.rows.length > 0) {
      const row = prev.rows[0];
      if (
        Math.abs(Number(row.monto_salida) - monto) > 0.01 ||
        String(row.tipo) !== cat ||
        String(row.detalle) !== concepto ||
        String(row.metodo_pago) !== metodo
      ) {
        throw new Error("CONFLICT: Mismo idempotency_key con payload discordante");
      }
      return {
        ...mapearFilaGasto(row),
        status: "existente",
      };
    }
  }

  const effectiveKey = key || `EXP_${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `g_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`}`;
  const eventId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `evt_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

  const batchStatements = [
    {
      sql: `INSERT INTO gastos_retiros (fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado, idempotency_key)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?);`,
      args: [nowUtc, cat, concepto, monto, origenFondos, metodo, effectiveKey],
    },
    {
      sql: `INSERT INTO gastos_auditoria (gasto_id, accion, valores_nuevos, fecha_utc, actor)
            VALUES ((SELECT id FROM gastos_retiros WHERE idempotency_key = ?), 'CREAR', ?, ?, ?);`,
      args: [
        effectiveKey,
        JSON.stringify({ tipo: cat, detalle: concepto, monto_salida: monto, origen_fondos: origenFondos, metodo_pago: metodo }),
        nowUtc,
        usuario || "sistema",
      ],
    },
    {
      sql: `INSERT OR IGNORE INTO commercial_events_outbox (
              event_id, event_type, entity_type, entity_id, action_type,
              idempotency_key, payload_canonical_hash, payload, status,
              retry_count, max_retries, created_at, updated_at
            ) VALUES (
              ?, 'EXPENSE_CONFIRMED', 'GASTO',
              (SELECT CAST(id AS TEXT) FROM gastos_retiros WHERE idempotency_key = ?),
              'CONFIRM',
              ?,
              'cf_hash',
              json_set(?, '$.gasto_id', (SELECT id FROM gastos_retiros WHERE idempotency_key = ?)),
              'PENDING', 0, 5, ?, ?
            );`,
      args: [
        eventId,
        effectiveKey,
        `COMM_EXPENSE_${effectiveKey}_CONFIRM`,
        JSON.stringify({
          tipo: cat,
          categoria: cat,
          detalle: concepto,
          monto_salida_cents: Math.round(monto * 100),
          origen_fondos: origenFondos,
          metodo_pago: metodo,
          usuario: usuario || "sistema",
          fecha_hora_utc: nowUtc,
          commercial_idempotency_key: effectiveKey,
        }),
        effectiveKey,
        nowUtc,
        nowUtc,
      ],
    },
  ];

  await client.batch(batchStatements, "write");

  const selectRes = await client.execute({
    sql: "SELECT * FROM gastos_retiros WHERE idempotency_key = ?;",
    args: [effectiveKey],
  });
  const row = selectRes.rows[0];

  return {
    ...mapearFilaGasto(row),
    status: "registrado",
  };
}

export async function listarGastos(client, { fecha = null, tipo = null, categoria = null, metodo_pago = null, incluir_anulados = false, limit = 200 } = {}) {
  let sql = `
    SELECT id, legacy_row_id, fecha_hora_utc, tipo, detalle, monto_salida, origen_fondos, metodo_pago, anulado, idempotency_key
    FROM gastos_retiros
    WHERE 1=1
  `;
  const args = [];
  if (!incluir_anulados) {
    sql += " AND anulado = 0";
  }
  const filtroTipo = tipo || categoria;
  if (filtroTipo) {
    sql += " AND tipo = ?";
    args.push(filtroTipo);
  }
  if (metodo_pago) {
    sql += " AND metodo_pago = ?";
    args.push(String(metodo_pago).toUpperCase());
  }
  if (fecha) {
    const { desdeUtc, hastaUtc } = obtenerRangoUtcDiaJujuy(fecha);
    sql += " AND fecha_hora_utc >= ? AND fecha_hora_utc <= ?";
    args.push(desdeUtc, hastaUtc);
  }
  sql += " ORDER BY fecha_hora_utc DESC, id DESC LIMIT ?;";
  args.push(Number(limit) || 200);

  const rs = await client.execute({ sql, args });
  return rs.rows.map(mapearFilaGasto);
}

export async function obtenerResumenGastos(client, { fecha = null, desde = null, hasta = null } = {}) {
  let sql = `
    SELECT
      COALESCE(SUM(CASE WHEN anulado = 0 THEN 1 ELSE 0 END), 0) as cantidad_gastos,
      COALESCE(SUM(CASE WHEN anulado != 0 THEN 1 ELSE 0 END), 0) as operaciones_anuladas,
      COALESCE(SUM(CASE WHEN anulado = 0 THEN monto_salida ELSE 0 END), 0) as total_gastos,
      COALESCE(SUM(CASE WHEN anulado = 0 AND metodo_pago = 'EFECTIVO' THEN monto_salida ELSE 0 END), 0) as total_efectivo,
      COALESCE(SUM(CASE WHEN anulado = 0 AND metodo_pago = 'TRANSFERENCIA' THEN monto_salida ELSE 0 END), 0) as total_transferencia,
      COALESCE(SUM(CASE WHEN anulado = 0 AND tipo = 'Gasto Operativo' THEN monto_salida ELSE 0 END), 0) as total_operativo,
      COALESCE(SUM(CASE WHEN anulado = 0 AND tipo = 'Pago a Proveedor' THEN monto_salida ELSE 0 END), 0) as total_proveedores,
      COALESCE(SUM(CASE WHEN anulado = 0 AND tipo = 'Retiro de Caja' THEN monto_salida ELSE 0 END), 0) as total_retiros,
      COALESCE(SUM(CASE WHEN anulado = 0 AND tipo = 'Otros' THEN monto_salida ELSE 0 END), 0) as total_otros
    FROM gastos_retiros
    WHERE 1=1
  `;
  const args = [];
  if (fecha) {
    const { desdeUtc, hastaUtc } = obtenerRangoUtcDiaJujuy(fecha);
    sql += " AND fecha_hora_utc >= ? AND fecha_hora_utc <= ?";
    args.push(desdeUtc, hastaUtc);
  } else {
    if (desde) {
      const { desdeUtc } = obtenerRangoUtcDiaJujuy(desde);
      sql += " AND fecha_hora_utc >= ?";
      args.push(desdeUtc);
    }
    if (hasta) {
      const { hastaUtc } = obtenerRangoUtcDiaJujuy(hasta);
      sql += " AND fecha_hora_utc <= ?";
      args.push(hastaUtc);
    }
  }

  const rs = await client.execute({ sql, args });
  const row = rs.rows[0] || {};
  const cantidadGastos = Number(row.cantidad_gastos) || 0;
  const operacionesAnuladas = Number(row.operaciones_anuladas) || 0;
  const totalGastos = Number(row.total_gastos) || 0;
  const totalEfectivo = Number(row.total_efectivo) || 0;
  const totalTransferencia = Number(row.total_transferencia) || 0;
  return {
    cantidad_gastos: cantidadGastos,
    operaciones_anuladas: operacionesAnuladas,
    total_gastos: totalGastos,
    total_efectivo: totalEfectivo,
    total_transferencia: totalTransferencia,
    total_operativo: Number(row.total_operativo) || 0,
    total_proveedores: Number(row.total_proveedores) || 0,
    total_retiros: Number(row.total_retiros) || 0,
    total_otros: Number(row.total_otros) || 0,
    // Aliases de compatibilidad
    total_operaciones: cantidadGastos,
    gastos_efvo: totalEfectivo,
    gastos_transf: totalTransferencia,
    gastos_total: totalGastos,
  };
}

export async function obtenerGastoPorId(client, gastoId) {
  const rs = await client.execute({ sql: "SELECT * FROM gastos_retiros WHERE id = ?;", args: [gastoId] });
  if (rs.rows.length === 0) return null;
  return mapearFilaGasto(rs.rows[0]);
}

export async function editarGasto(client, gastoId, datos, usuario) {
  const actual = await obtenerGastoPorId(client, gastoId);
  if (!actual) {
    throw new Error(`NOT_FOUND: Gasto ${gastoId} no encontrado.`);
  }
  if (actual.anulado) {
    throw new Error("CONFLICT: No se puede editar un gasto anulado.");
  }

  const nowUtc = new Date().toISOString();
  const updates = [];
  const args = [];

  if (datos.monto_salida !== undefined || datos.monto !== undefined) {
    const nuevoMonto = Number(datos.monto_salida !== undefined ? datos.monto_salida : datos.monto);
    if (!Number.isInteger(nuevoMonto) || nuevoMonto <= 0) {
      throw new Error("INVALID_INPUT: monto_salida debe ser entero > 0.");
    }
    updates.push("monto_salida = ?");
    args.push(nuevoMonto);
  }
  if (datos.detalle !== undefined || datos.concepto !== undefined) {
    const nuevoDetalle = String(datos.detalle !== undefined ? datos.detalle : datos.concepto).trim();
    if (!nuevoDetalle) {
      throw new Error("INVALID_INPUT: detalle no puede estar vacío.");
    }
    updates.push("detalle = ?");
    args.push(nuevoDetalle);
  }
  if (datos.tipo !== undefined || datos.categoria !== undefined) {
    updates.push("tipo = ?");
    args.push(String(datos.tipo !== undefined ? datos.tipo : datos.categoria).trim());
  }
  const metodoEfectivo =
    datos.metodo_pago !== undefined
      ? String(datos.metodo_pago).trim().toUpperCase()
      : String(actual.metodo_pago || "EFECTIVO").trim().toUpperCase();
  if (datos.metodo_pago !== undefined) {
    if (!["EFECTIVO", "TRANSFERENCIA"].includes(metodoEfectivo)) {
      throw new Error("INVALID_INPUT: metodo_pago inválido.");
    }
    updates.push("metodo_pago = ?");
    args.push(metodoEfectivo);
  }
  if (metodoEfectivo === "TRANSFERENCIA") {
    updates.push("origen_fondos = ?");
    args.push("Banco / Transferencia");
  } else if (datos.origen_fondos !== undefined) {
    updates.push("origen_fondos = ?");
    args.push(normalizarOrigenFondosWorker(datos.origen_fondos, "EFECTIVO"));
  } else if (
    datos.metodo_pago !== undefined &&
    String(actual.origen_fondos || "").trim().toLowerCase().startsWith("banco")
  ) {
    updates.push("origen_fondos = ?");
    args.push("Caja general");
  }

  if (updates.length > 0) {
    args.push(gastoId);
    await client.batch([
      { sql: `UPDATE gastos_retiros SET ${updates.join(", ")} WHERE id = ?;`, args },
      {
        sql: `INSERT INTO gastos_auditoria (gasto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
              VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
        args: [gastoId, JSON.stringify(actual), JSON.stringify(datos), nowUtc, usuario || "sistema"],
      }
    ], "write");
  }

  return obtenerGastoPorId(client, gastoId);
}

export async function anularGasto(client, gastoId, usuario, motivo) {
  const nowUtc = new Date().toISOString();
  const outboxStmt = enqueueOutboxStatement({
    eventType: "EXPENSE_VOIDED",
    entityType: "GASTO",
    entityId: gastoId,
    actionType: "VOID",
    idempotencyKey: `COMM_EXPENSE_${gastoId}_VOID`,
    payload: {
      gasto_id: gastoId,
      motivo,
      usuario: usuario || "sistema",
      reference_action: "CONFIRM",
      reference_idempotency_key: `COMM_EXPENSE_${gastoId}_CONFIRM`,
    },
    createdAt: nowUtc,
  });
  await client.batch([
    {
      sql: "UPDATE gastos_retiros SET anulado = 1 WHERE id = ?;",
      args: [gastoId],
    },
    {
      sql: `INSERT INTO gastos_auditoria (gasto_id, accion, valores_nuevos, fecha_utc, actor)
            VALUES (?, 'ANULAR', ?, ?, ?);`,
      args: [gastoId, JSON.stringify({ motivo }), nowUtc, usuario || "sistema"],
    },
    outboxStmt,
  ], "write");
  return { id: gastoId, anulado: true, motivo };
}

function mapearFilaCierreWorker(c) {
  const esV2 = Number(c.es_cierre_v2 || 0) === 1 ? 1 : 0;
  const efvoEspLegacy = normalizarMontoCierreWorker(c.efectivo_esperado);
  const efvoContLegacy = normalizarMontoCierreWorker(c.efectivo_contado);
  const difLegacy = normalizarMontoCierreWorker(c.diferencia);
  const vEfvoLegacy = normalizarMontoCierreWorker(c.total_ventas_efvo);
  const vTransfLegacy = normalizarMontoCierreWorker(c.total_ventas_transf);
  const gEfvoLegacy = normalizarMontoCierreWorker(c.total_gastos_efvo);
  const gTransfLegacy = normalizarMontoCierreWorker(c.total_gastos_transf);
  const bancoLegacy = normalizarMontoCierreWorker(c.total_banco);

  const cambioInicial = esV2 ? normalizarMontoCierreWorker(c.cambio_inicial) : 0;
  const ventasEfvoDr = esV2 ? normalizarMontoCierreWorker(c.ventas_efectivo_drugstore) : vEfvoLegacy;
  const ventasTransfDr = esV2 ? normalizarMontoCierreWorker(c.ventas_transferencia_drugstore) : vTransfLegacy;
  const gastosCd = esV2 ? normalizarMontoCierreWorker(c.gastos_caja_diaria) : gEfvoLegacy;
  const gastosCg = esV2 ? normalizarMontoCierreWorker(c.gastos_caja_general) : 0;
  const gastosTr = esV2 ? normalizarMontoCierreWorker(c.gastos_transferencia) : gTransfLegacy;
  const comprasEf = esV2 ? normalizarMontoCierreWorker(c.compras_efectivo) : 0;
  const comprasTr = esV2 ? normalizarMontoCierreWorker(c.compras_transferencia) : 0;
  const efvoEspCajon = esV2 ? normalizarMontoCierreWorker(c.efectivo_esperado_cajon) : efvoEspLegacy;
  const efvoContCajon = esV2 ? normalizarMontoCierreWorker(c.efectivo_contado_cajon) : efvoContLegacy;
  const difCajon = esV2 ? normalizarMontoCierreWorker(c.diferencia_cajon) : difLegacy;
  const cambioDejado = esV2 ? normalizarMontoCierreWorker(c.cambio_dejado_cajon) : 0;
  const paseCg = esV2 ? normalizarMontoCierreWorker(c.pase_caja_general) : 0;
  const cgAnt = esV2 ? normalizarMontoCierreWorker(c.caja_general_anterior) : 0;
  const cgEsp = esV2 ? normalizarMontoCierreWorker(c.caja_general_esperada) : 0;
  const cgReal = esV2 ? normalizarMontoCierreWorker(c.caja_general_real) : 0;
  const difCg = esV2 ? normalizarMontoCierreWorker(c.diferencia_caja_general) : 0;
  const transfReales = esV2 ? normalizarMontoCierreWorker(c.transferencias_reales) : 0;
  const difTransf = esV2 ? normalizarMontoCierreWorker(c.diferencia_transferencias) : 0;
  const netoDigital = esV2 ? normalizarMontoCierreWorker(c.neto_digital_dia) : bancoLegacy;
  const saldoDigitalEsp = esV2
    ? normalizarMontoCierreWorker(transfReales - difTransf)
    : netoDigital;
  const saldoDigitalAnt = esV2
    ? normalizarMontoCierreWorker(saldoDigitalEsp - netoDigital)
    : 0;
  const difTotal = esV2 ? normalizarMontoCierreWorker(difCajon + difCg + difTransf) : difLegacy;
  const totalVentasDr = normalizarMontoCierreWorker(ventasEfvoDr + ventasTransfDr);
  const actor = String(c.cerrado_por || "sistema");

  return {
    id: Number(c.id),
    fecha: String(c.fecha),
    // Campos v2 100% Drugstore
    cambio_inicial: cambioInicial,
    ventas_efectivo_drugstore: ventasEfvoDr,
    ventas_transferencia_drugstore: ventasTransfDr,
    total_ventas_drugstore: totalVentasDr,
    gastos_caja_diaria: gastosCd,
    gastos_caja_general: gastosCg,
    gastos_transferencia: gastosTr,
    compras_efectivo: comprasEf,
    compras_transferencia: comprasTr,
    efectivo_esperado_cajon: efvoEspCajon,
    efectivo_contado_cajon: efvoContCajon,
    diferencia_cajon: difCajon,
    cambio_dejado_cajon: cambioDejado,
    pase_caja_general: paseCg,
    caja_general_anterior: cgAnt,
    caja_general_esperada: cgEsp,
    caja_general_real: cgReal,
    diferencia_caja_general: difCg,
    transferencias_reales: transfReales,
    diferencia_transferencias: difTransf,
    neto_digital_dia: netoDigital,
    saldo_digital_anterior: saldoDigitalAnt,
    saldo_digital_esperado: saldoDigitalEsp,
    diferencia_total: difTotal,
    es_cierre_v2: esV2,
    responsable: actor,
    // Compatibilidad legacy
    efectivo_esperado: Math.round(efvoEspLegacy),
    efectivo_contado: Math.round(efvoContLegacy),
    efectivo_real: Math.round(efvoContLegacy),
    diferencia: Math.round(difLegacy),
    total_ventas_efvo: Math.round(vEfvoLegacy),
    total_ventas_transf: Math.round(vTransfLegacy),
    total_servicios_efvo: Number(c.total_servicios_efvo) || 0,
    total_servicios_transf: Number(c.total_servicios_transf) || 0,
    total_gastos_efvo: Math.round(gEfvoLegacy),
    total_gastos_transf: Math.round(gTransfLegacy),
    total_banco: Math.round(bancoLegacy),
    observaciones: c.observaciones || "",
    cerrado_por: actor,
    cerrado_en_utc: c.cerrado_en_utc || "",
    actualizado_en_utc: c.actualizado_en_utc || null,
  };
}

export async function calcularArqueoDiario(client, fechaStr = null) {
  const { inicioUtc19, finUtc19, fechaJujuy } = obtenerVentanaUtc19DiaJujuy(fechaStr);

  // O(1): Un único client.batch("read") para las 5 consultas del Arqueo 100% Drugstore
  const [vRs, gRs, rRs, prevRs, cRs] = await client.batch(
    [
      {
        sql: `SELECT
                COALESCE(COUNT(*), 0) AS cant_tickets,
                COALESCE(SUM(monto_efectivo), 0) AS efvo,
                COALESCE(SUM(monto_transferencia), 0) AS transf,
                COALESCE(SUM(total_venta), 0) AS total
              FROM tickets
              WHERE anulado = 0
                AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') >= ?
                AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') < ?;`,
        args: [inicioUtc19, finUtc19],
      },
      {
        sql: `SELECT
                COALESCE(SUM(CASE WHEN metodo_pago = 'EFECTIVO' AND LOWER(TRIM(COALESCE(origen_fondos, ''))) != 'caja general' THEN monto_salida ELSE 0 END), 0) AS gastos_caja_diaria,
                COALESCE(SUM(CASE WHEN metodo_pago = 'EFECTIVO' AND LOWER(TRIM(COALESCE(origen_fondos, ''))) = 'caja general' THEN monto_salida ELSE 0 END), 0) AS gastos_caja_general,
                COALESCE(SUM(CASE WHEN metodo_pago = 'TRANSFERENCIA' THEN monto_salida ELSE 0 END), 0) AS gastos_transferencia
              FROM gastos_retiros
              WHERE anulado = 0
                AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') >= ?
                AND replace(substr(fecha_hora_utc, 1, 19), 'T', ' ') < ?;`,
        args: [inicioUtc19, finUtc19],
      },
      {
        sql: `SELECT condicion_pago, total_final
              FROM compras_recepciones
              WHERE fecha_recepcion = ?;`,
        args: [fechaJujuy],
      },
      {
        sql: `SELECT fecha, cambio_dejado_cajon, caja_general_real, transferencias_reales
              FROM cierres_diarios
              WHERE fecha < ? AND es_cierre_v2 = 1
              ORDER BY fecha DESC, id DESC
              LIMIT 1;`,
        args: [fechaJujuy],
      },
      {
        sql: `SELECT *
              FROM cierres_diarios
              WHERE fecha = ?
              LIMIT 1;`,
        args: [fechaJujuy],
      },
    ],
    "read"
  );

  const cantTickets = Number(vRs.rows[0]?.cant_tickets) || 0;
  const ventasEfvo = normalizarMontoCierreWorker(vRs.rows[0]?.efvo);
  const ventasTransf = normalizarMontoCierreWorker(vRs.rows[0]?.transf);
  let totalVentas = normalizarMontoCierreWorker(vRs.rows[0]?.total);
  if (totalVentas === 0 && ventasEfvo + ventasTransf > 0) {
    totalVentas = normalizarMontoCierreWorker(ventasEfvo + ventasTransf);
  }

  const gastosCajaDiaria = normalizarMontoCierreWorker(gRs.rows[0]?.gastos_caja_diaria);
  const gastosCajaGeneral = normalizarMontoCierreWorker(gRs.rows[0]?.gastos_caja_general);
  const gastosTransf = normalizarMontoCierreWorker(gRs.rows[0]?.gastos_transferencia);
  const gastosEfvoTotal = normalizarMontoCierreWorker(gastosCajaDiaria + gastosCajaGeneral);
  const gastosTotal = normalizarMontoCierreWorker(gastosEfvoTotal + gastosTransf);

  let comprasEfvoCents = 0;
  let comprasTransfCents = 0;
  for (const row of rRs.rows || []) {
    const { categoria, mixtoEfectivo, mixtoTransferencia } =
      clasificarCondicionPagoResumenWorker(row.condicion_pago);
    const totalCents = Math.round(Number(row.total_final || 0) * 100);
    if (categoria === "efectivo") {
      comprasEfvoCents += totalCents;
    } else if (categoria === "transferencia") {
      comprasTransfCents += totalCents;
    } else if (categoria === "mixto") {
      if (mixtoEfectivo > 0) comprasEfvoCents += Math.round(mixtoEfectivo * 100);
      if (mixtoTransferencia > 0) comprasTransfCents += Math.round(mixtoTransferencia * 100);
    }
  }
  const comprasEfectivo = normalizarMontoCierreWorker(comprasEfvoCents / 100);
  const comprasTransferencia = normalizarMontoCierreWorker(comprasTransfCents / 100);

  const prevRow = prevRs.rows[0] || null;
  const cierreRow = cRs.rows[0] || null;
  const cierreExistente = cierreRow ? mapearFilaCierreWorker(cierreRow) : null;

  const tieneCierreAnterior = Boolean(prevRow);
  const fechaCierreAnterior = prevRow ? String(prevRow.fecha) : null;
  let cambioInicial = 0;
  let cajaGeneralAnterior = 0;
  let saldoDigitalAnterior = 0;
  if (prevRow) {
    cambioInicial = normalizarMontoCierreWorker(prevRow.cambio_dejado_cajon);
    cajaGeneralAnterior = normalizarMontoCierreWorker(prevRow.caja_general_real);
    saldoDigitalAnterior = normalizarMontoCierreWorker(prevRow.transferencias_reales);
  } else if (cierreExistente && cierreExistente.es_cierre_v2 === 1) {
    cambioInicial = normalizarMontoCierreWorker(cierreExistente.cambio_inicial);
    cajaGeneralAnterior = normalizarMontoCierreWorker(cierreExistente.caja_general_anterior);
    saldoDigitalAnterior = normalizarMontoCierreWorker(cierreExistente.saldo_digital_anterior);
  }

  const efectivoEsperadoCajon = normalizarMontoCierreWorker(
    cambioInicial + ventasEfvo - gastosCajaDiaria
  );
  const paseRef =
    cierreExistente && cierreExistente.es_cierre_v2 === 1
      ? cierreExistente.pase_caja_general
      : 0;
  const cajaGeneralEsperada = normalizarMontoCierreWorker(
    cajaGeneralAnterior + paseRef - comprasEfectivo - gastosCajaGeneral
  );
  const netoDigitalDia = normalizarMontoCierreWorker(
    ventasTransf - comprasTransferencia - gastosTransf
  );
  const saldoDigitalEsperado = normalizarMontoCierreWorker(
    saldoDigitalAnterior + netoDigitalDia
  );

  return {
    fecha: fechaJujuy,
    // Ventas 100% Drugstore
    cant_tickets: cantTickets,
    ventas_efectivo_drugstore: ventasEfvo,
    ventas_transferencia_drugstore: ventasTransf,
    total_ventas_drugstore: totalVentas,
    // Gastos separados por origen
    gastos_caja_diaria: gastosCajaDiaria,
    gastos_caja_general: gastosCajaGeneral,
    gastos_transferencia: gastosTransf,
    // Compras a preventistas (recepciones pagadas del día)
    compras_efectivo: comprasEfectivo,
    compras_transferencia: comprasTransferencia,
    // Arrastre entre días
    cambio_inicial: cambioInicial,
    caja_general_anterior: cajaGeneralAnterior,
    saldo_digital_anterior: saldoDigitalAnterior,
    tiene_cierre_anterior: tieneCierreAnterior,
    fecha_cierre_anterior: fechaCierreAnterior,
    // Totales base
    efectivo_esperado_cajon: efectivoEsperadoCajon,
    caja_general_esperada: cajaGeneralEsperada,
    neto_digital_dia: netoDigitalDia,
    saldo_digital_esperado: saldoDigitalEsperado,
    cierre_existente: cierreExistente,
    // Aliases de compatibilidad
    ventas_efvo: ventasEfvo,
    ventas_efectivo: ventasEfvo,
    ventas_transf: ventasTransf,
    total_ventas: totalVentas,
    gastos_efvo: gastosEfvoTotal,
    gastos_efectivo: gastosEfvoTotal,
    gastos_transf: gastosTransf,
    gastos_total: gastosTotal,
    efectivo_disponible_drugstore: ventasEfvo,
    efectivo_esperado: efectivoEsperadoCajon,
    total_banco: netoDigitalDia,
    diferencia: cierreExistente ? cierreExistente.diferencia_cajon : 0,
  };
}

export async function registrarCierreDiario(client, payload) {
  const fecha = normalizarFechaIsoJujuy(payload.fecha);

  const cambioDejadoCajon =
    payload.cambio_dejado_cajon !== undefined && payload.cambio_dejado_cajon !== null
      ? parseMontoNoNegativoWorker(payload.cambio_dejado_cajon, "cambio_dejado_cajon")
      : 0;

  let paseCajaGeneral;
  let efectivoContadoCajon;
  if (
    payload.pase_caja_general !== undefined &&
    payload.pase_caja_general !== null &&
    payload.pase_caja_general !== ""
  ) {
    paseCajaGeneral = parseMontoNoNegativoWorker(payload.pase_caja_general, "pase_caja_general");
    efectivoContadoCajon = normalizarMontoCierreWorker(paseCajaGeneral + cambioDejadoCajon);
  } else {
    const contadoRaw =
      payload.efectivo_contado_cajon !== undefined && payload.efectivo_contado_cajon !== null
        ? payload.efectivo_contado_cajon
        : payload.efectivo_contado !== undefined && payload.efectivo_contado !== null
        ? payload.efectivo_contado
        : payload.efectivo_real;
    efectivoContadoCajon = parseMontoNoNegativoWorker(contadoRaw, "efectivo_contado_cajon");
    paseCajaGeneral = normalizarMontoCierreWorker(efectivoContadoCajon - cambioDejadoCajon);
  }

  // Batch 1 (read): recálculo autoritativo de métricas del día y cierre previo
  const arqueo = await calcularArqueoDiario(client, fecha);

  let cambioInicial = arqueo.cambio_inicial;
  let cajaGeneralAnterior = arqueo.caja_general_anterior;
  let saldoDigitalAnterior = arqueo.saldo_digital_anterior;
  if (!arqueo.tiene_cierre_anterior) {
    if (payload.cambio_inicial_manual !== undefined && payload.cambio_inicial_manual !== null) {
      cambioInicial = parseMontoNoNegativoWorker(
        payload.cambio_inicial_manual,
        "cambio_inicial_manual"
      );
    }
    if (
      payload.caja_general_anterior_manual !== undefined &&
      payload.caja_general_anterior_manual !== null
    ) {
      cajaGeneralAnterior = parseMontoNoNegativoWorker(
        payload.caja_general_anterior_manual,
        "caja_general_anterior_manual"
      );
    }
    if (
      payload.saldo_digital_anterior_manual !== undefined &&
      payload.saldo_digital_anterior_manual !== null &&
      payload.saldo_digital_anterior_manual !== ""
    ) {
      saldoDigitalAnterior = parseMontoFinitoWorker(
        payload.saldo_digital_anterior_manual,
        "saldo_digital_anterior_manual"
      );
    }
  }

  const ventasEfvo = arqueo.ventas_efectivo_drugstore;
  const ventasTransf = arqueo.ventas_transferencia_drugstore;
  const gastosCd = arqueo.gastos_caja_diaria;
  const gastosCg = arqueo.gastos_caja_general;
  const gastosTr = arqueo.gastos_transferencia;
  const comprasEf = arqueo.compras_efectivo;
  const comprasTr = arqueo.compras_transferencia;

  const efectivoEsperadoCajon = normalizarMontoCierreWorker(
    cambioInicial + ventasEfvo - gastosCd
  );
  const diferenciaCajon = normalizarMontoCierreWorker(
    efectivoContadoCajon - efectivoEsperadoCajon
  );
  const cajaGeneralEsperada = normalizarMontoCierreWorker(
    cajaGeneralAnterior + paseCajaGeneral - comprasEf - gastosCg
  );

  const cajaGeneralReal =
    payload.caja_general_real !== undefined && payload.caja_general_real !== null
      ? parseMontoNoNegativoWorker(payload.caja_general_real, "caja_general_real")
      : cajaGeneralEsperada;
  const diferenciaCajaGeneral = normalizarMontoCierreWorker(
    cajaGeneralReal - cajaGeneralEsperada
  );

  const netoDigitalDia = normalizarMontoCierreWorker(
    ventasTransf - comprasTr - gastosTr
  );
  const saldoDigitalEsperado = normalizarMontoCierreWorker(
    saldoDigitalAnterior + netoDigitalDia
  );
  const transferenciasReales =
    payload.transferencias_reales !== undefined && payload.transferencias_reales !== null
      ? parseMontoNoNegativoWorker(payload.transferencias_reales, "transferencias_reales")
      : Math.max(0, saldoDigitalEsperado);
  const diferenciaTransferencias = normalizarMontoCierreWorker(
    transferenciasReales - saldoDigitalEsperado
  );

  const gastosEfvoTotal = normalizarMontoCierreWorker(gastosCd + gastosCg);
  const nowUtc = new Date().toISOString();
  const actor = String(payload.responsable || payload.cerrado_por || "sistema").trim() || "sistema";
  const observaciones =
    payload.observaciones !== undefined && payload.observaciones !== null
      ? String(payload.observaciones).trim()
      : "";

  // Batch 2 (write): Upsert atómico + lectura del registro guardado
  const [, savedRs] = await client.batch(
    [
      {
        sql: `INSERT INTO cierres_diarios (
                fecha, efectivo_esperado, efectivo_contado, diferencia,
                total_ventas_efvo, total_ventas_transf,
                total_servicios_efvo, total_servicios_transf,
                total_gastos_efvo, total_gastos_transf,
                total_banco, observaciones, cerrado_por, cerrado_en_utc,
                cambio_inicial, ventas_efectivo_drugstore,
                ventas_transferencia_drugstore, gastos_caja_diaria,
                gastos_caja_general, gastos_transferencia,
                compras_efectivo, compras_transferencia,
                efectivo_esperado_cajon, efectivo_contado_cajon,
                diferencia_cajon, cambio_dejado_cajon,
                pase_caja_general, caja_general_anterior,
                caja_general_esperada, caja_general_real,
                diferencia_caja_general, transferencias_reales,
                diferencia_transferencias, neto_digital_dia,
                es_cierre_v2
              ) VALUES (
                ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
              )
              ON CONFLICT(fecha) DO UPDATE SET
                efectivo_esperado = excluded.efectivo_esperado,
                efectivo_contado = excluded.efectivo_contado,
                diferencia = excluded.diferencia,
                total_ventas_efvo = excluded.total_ventas_efvo,
                total_ventas_transf = excluded.total_ventas_transf,
                total_servicios_efvo = 0,
                total_servicios_transf = 0,
                total_gastos_efvo = excluded.total_gastos_efvo,
                total_gastos_transf = excluded.total_gastos_transf,
                total_banco = excluded.total_banco,
                observaciones = excluded.observaciones,
                cerrado_por = excluded.cerrado_por,
                actualizado_en_utc = excluded.cerrado_en_utc,
                cambio_inicial = excluded.cambio_inicial,
                ventas_efectivo_drugstore = excluded.ventas_efectivo_drugstore,
                ventas_transferencia_drugstore = excluded.ventas_transferencia_drugstore,
                gastos_caja_diaria = excluded.gastos_caja_diaria,
                gastos_caja_general = excluded.gastos_caja_general,
                gastos_transferencia = excluded.gastos_transferencia,
                compras_efectivo = excluded.compras_efectivo,
                compras_transferencia = excluded.compras_transferencia,
                efectivo_esperado_cajon = excluded.efectivo_esperado_cajon,
                efectivo_contado_cajon = excluded.efectivo_contado_cajon,
                diferencia_cajon = excluded.diferencia_cajon,
                cambio_dejado_cajon = excluded.cambio_dejado_cajon,
                pase_caja_general = excluded.pase_caja_general,
                caja_general_anterior = excluded.caja_general_anterior,
                caja_general_esperada = excluded.caja_general_esperada,
                caja_general_real = excluded.caja_general_real,
                diferencia_caja_general = excluded.diferencia_caja_general,
                transferencias_reales = excluded.transferencias_reales,
                diferencia_transferencias = excluded.diferencia_transferencias,
                neto_digital_dia = excluded.neto_digital_dia,
                es_cierre_v2 = 1;`,
        args: [
          fecha,
          Math.round(efectivoEsperadoCajon),
          Math.round(efectivoContadoCajon),
          Math.round(diferenciaCajon),
          Math.round(ventasEfvo),
          Math.round(ventasTransf),
          Math.round(gastosEfvoTotal),
          Math.round(gastosTr),
          Math.round(netoDigitalDia),
          observaciones,
          actor,
          nowUtc,
          cambioInicial,
          ventasEfvo,
          ventasTransf,
          gastosCd,
          gastosCg,
          gastosTr,
          comprasEf,
          comprasTr,
          efectivoEsperadoCajon,
          efectivoContadoCajon,
          diferenciaCajon,
          cambioDejadoCajon,
          paseCajaGeneral,
          cajaGeneralAnterior,
          cajaGeneralEsperada,
          cajaGeneralReal,
          diferenciaCajaGeneral,
          transferenciasReales,
          diferenciaTransferencias,
          netoDigitalDia,
        ],
      },
      {
        sql: "SELECT * FROM cierres_diarios WHERE fecha = ? LIMIT 1;",
        args: [fecha],
      },
    ],
    "write"
  );

  return savedRs.rows.length > 0 ? mapearFilaCierreWorker(savedRs.rows[0]) : null;
}

export async function listarCierres(client, limitOrOpts = 30, offsetArg = 0) {
  let lim = 30;
  let off = 0;
  if (typeof limitOrOpts === "object" && limitOrOpts !== null) {
    lim = Number(limitOrOpts.limit) || 30;
    off = Number(limitOrOpts.offset) || 0;
  } else {
    lim = Number(limitOrOpts) || 30;
    off = Number(offsetArg) || 0;
  }
  lim = Math.max(1, Math.min(lim, 500));
  off = Math.max(0, off);

  const [rs] = await client.batch(
    [
      {
        sql: "SELECT * FROM cierres_diarios ORDER BY fecha DESC, id DESC LIMIT ? OFFSET ?;",
        args: [lim, off],
      },
    ],
    "read"
  );
  return (rs.rows || []).map(mapearFilaCierreWorker);
}

export async function obtenerCierrePorFecha(client, fecha) {
  const fechaIso = normalizarFechaIsoJujuy(fecha);
  const [rs] = await client.batch(
    [
      {
        sql: "SELECT * FROM cierres_diarios WHERE fecha = ? LIMIT 1;",
        args: [fechaIso],
      },
    ],
    "read"
  );
  if (rs.rows.length === 0) return null;
  return mapearFilaCierreWorker(rs.rows[0]);
}

// --- Módulo Preventistas ---
export async function listarProveedores(client) {
  const rs = await client.execute(
    "SELECT DISTINCT proveedor as nombre FROM productos WHERE activo = 1 AND proveedor IS NOT NULL AND TRIM(proveedor) != '' ORDER BY proveedor;"
  );
  return rs.rows.map((r) => String(r.nombre));
}

export async function listarProductosPorProveedor(client, proveedorNombre, incluirInactivos = false) {
  let sql = `
    SELECT id, id as id_producto, nombre, categoria, proveedor, unidad,
           precio_dia as precio, costo as costo_unitario, margen_ratio, activo
    FROM productos
    WHERE proveedor = ?
  `;
  if (!incluirInactivos) {
    sql += " AND activo = 1";
  }
  sql += " ORDER BY nombre;";
  const rs = await client.execute({
    sql,
    args: [proveedorNombre],
  });
  return rs.rows.map((row) => ({
    id: Number(row.id),
    id_producto: Number(row.id_producto),
    nombre: row.nombre,
    categoria: row.categoria,
    proveedor: row.proveedor,
    unidad: row.unidad,
    precio: Number(row.precio),
    precio_dia: Number(row.precio),
    precio_venta: Number(row.precio),
    costo: Number(row.costo_unitario),
    costo_unitario: Number(row.costo_unitario),
    margen_ratio: Number(row.margen_ratio || 0),
    activo: Number(row.activo),
  }));
}

export async function altaRapidaProductoPreventista(client, { proveedor, nombre, categoria, unidad, costo, costo_unitario, costo_normal, costo_promo, precio_venta, precio }, usuario) {
  const nowUtc = new Date().toISOString();
  const cnIn =
    costo_normal !== undefined && costo_normal !== null && !(typeof costo_normal === "string" && !costo_normal.trim())
      ? costo_normal
      : (costo !== undefined && costo !== null ? costo : (costo_unitario ?? 0));
  const { costoNormal: cnVal, costoPromo: cpVal, costo: costoFinal } = validarParCostosWorker(cnIn, costo_promo);
  const precioFinal = Number(precio_venta !== undefined ? precio_venta : (precio || 0));
  const catFinal = categoria || "Otro";
  const unidadFinal = unidad || "Unidad";
  const provFinal = String(proveedor || "General").trim() || "General";

  const cols = await columnasProductosWorker(client);
  const hasFc = cols.has("fecha_costo_actualizado");
  const hasFp = cols.has("fecha_precio_actualizado");
  const hasCn = cols.has("costo_normal");
  const hasCp = cols.has("costo_promo");

  const insertCols = ["nombre", "categoria", "proveedor", "unidad", "costo", "precio_dia", "activo", "fecha_actualizacion"];
  const insertArgs = [nombre, catFinal, provFinal, unidadFinal, costoFinal, precioFinal, 1, nowUtc];
  if (hasCn) {
    insertCols.push("costo_normal");
    insertArgs.push(cnVal);
  }
  if (hasCp) {
    insertCols.push("costo_promo");
    insertArgs.push(cpVal);
  }
  if (hasFc) {
    insertCols.push("fecha_costo_actualizado");
    insertArgs.push(nowUtc);
  }
  if (hasFp) {
    insertCols.push("fecha_precio_actualizado");
    insertArgs.push(nowUtc);
  }

  const res = await client.execute({
    sql: `INSERT INTO productos (${insertCols.join(", ")})
          VALUES (${insertCols.map(() => "?").join(", ")});`,
    args: insertArgs,
  });
  const prodId = Number(res.lastInsertRowid) || 1;

  const tienePP = await tieneTablaProductoProveedoresWorker(client);
  if (tienePP && provFinal) {
    const colsPp = await columnasProductoProveedoresWorker(client);
    const ppCols = ["producto_id", "proveedor", "costo", "nota", "fecha_actualizacion_costo"];
    const ppArgs = [prodId, provFinal, costoFinal, null, nowUtc];
    if (colsPp.has("es_principal")) {
      ppCols.push("es_principal");
      ppArgs.push(1);
    }
    if (colsPp.has("costo_normal")) {
      ppCols.push("costo_normal");
      ppArgs.push(cnVal);
    }
    if (colsPp.has("costo_promo")) {
      ppCols.push("costo_promo");
      ppArgs.push(cpVal);
    }
    await client.execute({
      sql: `INSERT OR IGNORE INTO producto_proveedores (${ppCols.join(", ")})
            VALUES (${ppCols.map(() => "?").join(", ")});`,
      args: ppArgs,
    });
  }

  await client.execute({
    sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'CREAR', ?, ?, ?);`,
    args: [prodId, JSON.stringify({ nombre, proveedor: provFinal, costo: costoFinal, costo_normal: cnVal, costo_promo: cpVal, precio_dia: precioFinal }), nowUtc, usuario || "sistema"],
  }).catch(() => {});

  return {
    id: prodId,
    id_producto: prodId,
    nombre,
    categoria: catFinal,
    proveedor: provFinal,
    unidad: unidadFinal,
    precio: precioFinal,
    precio_dia: precioFinal,
    precio_venta: precioFinal,
    costo: costoFinal,
    costo_unitario: costoFinal,
    costo_normal: cnVal,
    costo_promo: cpVal,
    margen_ratio: costoFinal > 0 ? Number(((precioFinal - costoFinal) / costoFinal).toFixed(4)) : 0,
    activo: 1,
    fecha_costo_actualizado: nowUtc,
    fecha_precio_actualizado: nowUtc,
  };
}

export async function actualizarPreciosPreventista(client, proveedor, cambios, usuario) {
  const nowUtc = new Date().toISOString();
  const cols = await columnasProductosWorker(client);
  const hasCn = cols.has("costo_normal");
  const hasCp = cols.has("costo_promo");
  const stmts = [];

  for (const c of cambios) {
    const updates = ["fecha_actualizacion = ?"];
    const args = [nowUtc];

    const hasCostInput =
      c.costo_normal !== undefined ||
      c.costo_promo !== undefined ||
      c.nuevo_costo !== undefined ||
      c.costo !== undefined ||
      c.costo_unitario !== undefined;

    if (hasCostInput) {
      const cnRaw =
        c.costo_normal !== undefined
          ? c.costo_normal
          : (c.nuevo_costo !== undefined
              ? c.nuevo_costo
              : (c.costo !== undefined ? c.costo : c.costo_unitario));
      const { costoNormal: cnVal, costoPromo: cpVal, costo: costoEf } = validarParCostosWorker(cnRaw, c.costo_promo);
      updates.push("costo = ?");
      args.push(costoEf);
      if (hasCn) {
        updates.push("costo_normal = ?");
        args.push(cnVal);
      }
      if (hasCp) {
        updates.push("costo_promo = ?");
        args.push(cpVal);
      }
    }
    if (c.nuevo_precio !== undefined || c.precio_venta !== undefined || c.precio !== undefined) {
      updates.push("precio_dia = ?");
      args.push(
        c.nuevo_precio !== undefined
          ? c.nuevo_precio
          : (c.precio_venta !== undefined ? c.precio_venta : c.precio)
      );
    }

    const prodId = c.producto_id || c.id_producto || c.id;
    args.push(prodId);
    args.push(proveedor);

    stmts.push({
      sql: `UPDATE productos SET ${updates.join(", ")} WHERE id = ? AND proveedor = ?;`,
      args,
    });
  }

  if (stmts.length > 0) {
    await client.batch(stmts, "write");
  }

  return { proveedor, actualizados: cambios.length, items: [] };
}

export async function crearPedidoPreventista(client, { id, fecha, proveedor_id, proveedor, observaciones, items, usuario }) {
  const pId = id || `ped-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const nowUtc = new Date().toISOString();
  const fechaPedido = fecha || normalizarFechaIsoJujuy(null);
  const provNombre = String(proveedor || proveedor_id || "").trim();
  if (!provNombre) {
    throw new Error("INVALID_INPUT: proveedor es obligatorio.");
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("INVALID_INPUT: El pedido debe contener al menos un ítem.");
  }

  let totalEstimado = 0;
  const itemsNormalizados = [];
  for (const it of items) {
    const cantidad = Number(it.cantidad);
    const costoUnit = Number(
      it.costo_unitario_estimado !== undefined
        ? it.costo_unitario_estimado
        : (it.costo_unitario !== undefined ? it.costo_unitario : (it.costo || 0))
    );
    const sub = Math.round(cantidad * costoUnit);
    totalEstimado += sub;
    itemsNormalizados.push({
      producto_id: it.producto_id || null,
      producto_nombre: it.producto_nombre || it.nombre || "Item",
      cantidad,
      costo_unitario: costoUnit,
      subtotal: sub,
    });
  }

  const obs = observaciones !== undefined && observaciones !== null
    ? String(observaciones)
    : "Pedido generado desde POS";

  const stmts = [
    {
      sql: `INSERT INTO pedidos_proveedor (id, fecha, proveedor, estado, total, observaciones, creado_en_utc, actualizado_en_utc)
            VALUES (?, ?, ?, 'PENDIENTE', ?, ?, ?, ?);`,
      args: [pId, fechaPedido, provNombre, totalEstimado, obs, nowUtc, nowUtc],
    }
  ];

  for (const it of itemsNormalizados) {
    stmts.push({
      sql: `INSERT INTO pedido_items (pedido_id, producto_id, producto_nombre, cantidad, costo_unitario, subtotal)
            VALUES (?, ?, ?, ?, ?, ?);`,
      args: [pId, it.producto_id, it.producto_nombre, it.cantidad, it.costo_unitario, it.subtotal],
    });
  }

  stmts.push({
    sql: `INSERT INTO pedidos_auditoria (pedido_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
          VALUES (?, 'CREAR_PEDIDO', NULL, ?, ?, ?);`,
    args: [pId, JSON.stringify({ proveedor: provNombre, total: totalEstimado, items_count: itemsNormalizados.length }), nowUtc, usuario || "sistema"],
  });

  await client.batch(stmts, "write");
  return obtenerDetallePedido(client, pId);
}

export async function listarPedidosPreventista(client, { proveedor = null, estado = null, limit = 100 } = {}) {
  let sql = "SELECT * FROM pedidos_proveedor WHERE 1=1";
  const args = [];
  if (proveedor) {
    sql += " AND proveedor = ?";
    args.push(proveedor);
  }
  if (estado) {
    sql += " AND estado = ?";
    args.push(estado);
  }
  sql += " ORDER BY fecha DESC, creado_en_utc DESC LIMIT ?;";
  args.push(Number(limit) || 100);
  const rs = await client.execute({ sql, args });
  return rs.rows.map((p) => ({
    id: p.id,
    fecha: p.fecha,
    proveedor: p.proveedor,
    estado: p.estado,
    total: Number(p.total) || 0,
    total_estimado: Number(p.total) || 0,
    observaciones: p.observaciones || null,
    creado_en_utc: p.creado_en_utc,
    actualizado_en_utc: p.actualizado_en_utc,
  }));
}

export async function obtenerDetallePedido(client, pedidoId) {
  const pRs = await client.execute({ sql: "SELECT * FROM pedidos_proveedor WHERE id = ?;", args: [pedidoId] });
  if (pRs.rows.length === 0) return null;
  const p = pRs.rows[0];
  const itemsRs = await client.execute({
    sql: "SELECT * FROM pedido_items WHERE pedido_id = ? ORDER BY id;",
    args: [pedidoId],
  });
  const items = itemsRs.rows.map((it) => ({
    id: Number(it.id),
    pedido_id: it.pedido_id,
    producto_id: it.producto_id !== null ? Number(it.producto_id) : null,
    producto_nombre: it.producto_nombre,
    cantidad: Number(it.cantidad),
    costo_unitario: Number(it.costo_unitario),
    subtotal: Number(it.subtotal),
  }));
  const cabecera = {
    id: p.id,
    fecha: p.fecha,
    proveedor: p.proveedor,
    estado: p.estado,
    total: Number(p.total) || 0,
    total_estimado: Number(p.total) || 0,
    observaciones: p.observaciones || null,
    creado_en_utc: p.creado_en_utc,
    actualizado_en_utc: p.actualizado_en_utc,
  };
  return {
    ...cabecera,
    items,
    pedido: cabecera,
  };
}

export async function cambiarEstadoPedido(client, pedidoId, nuevoEstado, observaciones, usuario) {
  const nowUtc = new Date().toISOString();
  await client.batch([
    {
      sql: "UPDATE pedidos_proveedor SET estado = ?, observaciones = COALESCE(?, observaciones), actualizado_en_utc = ? WHERE id = ?;",
      args: [nuevoEstado, observaciones !== undefined ? observaciones : null, nowUtc, pedidoId],
    },
    {
      sql: `INSERT INTO pedidos_auditoria (pedido_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
            VALUES (?, 'CAMBIAR_ESTADO', NULL, ?, ?, ?);`,
      args: [pedidoId, JSON.stringify({ nuevoEstado, observaciones }), nowUtc, usuario || "sistema"],
    }
  ], "write");
  const actualizado = await obtenerDetallePedido(client, pedidoId);
  return actualizado || { id: pedidoId, estado: nuevoEstado, observaciones, actualizado_por: usuario };
}

// --- Módulo Dashboard Financiero ---
export async function calcularMetricasDashboard(client, { desde = null, hasta = null, periodo = null } = {}) {
  const hoyJujuy = normalizarFechaIsoJujuy(null);
  const periodoNorm = (periodo || "").trim().toLowerCase();
  const periodoTipo = periodoNorm || (desde || hasta ? "personalizado" : "hoy");

  let desdeFinal = desde ? normalizarFechaIsoJujuy(desde) : null;
  let hastaFinal = hasta ? normalizarFechaIsoJujuy(hasta) : null;

  if (!desdeFinal && !hastaFinal && periodoNorm) {
    const [y, m, d] = hoyJujuy.split("-").map(Number);
    const pad = (n) => String(n).padStart(2, "0");
    if (periodoNorm === "ultimos_7_dias") {
      const dt = new Date(Date.UTC(y, m - 1, d - 6));
      desdeFinal = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
      hastaFinal = hoyJujuy;
    } else if (periodoNorm === "ultimos_30_dias") {
      const dt = new Date(Date.UTC(y, m - 1, d - 29));
      desdeFinal = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
      hastaFinal = hoyJujuy;
    } else {
      desdeFinal = hoyJujuy;
      hastaFinal = hoyJujuy;
    }
  } else if (desdeFinal || hastaFinal) {
    if (!desdeFinal) desdeFinal = hastaFinal;
    if (!hastaFinal) hastaFinal = desdeFinal;
    if (desdeFinal > hastaFinal) {
      const tmp = desdeFinal;
      desdeFinal = hastaFinal;
      hastaFinal = tmp;
    }
  }

  let filtroTickets = "";
  let filtroFechaSimple = "";
  let filtroCierres = "";
  const argsTickets = [];
  const argsSimple = [];
  const argsCierres = [];

  if (desdeFinal) {
    const { desdeUtc } = obtenerRangoUtcDiaJujuy(desdeFinal);
    filtroTickets += " AND t.fecha_hora_utc >= ?";
    filtroFechaSimple += " AND fecha_hora_utc >= ?";
    filtroCierres += " AND fecha >= ?";
    argsTickets.push(desdeUtc);
    argsSimple.push(desdeUtc);
    argsCierres.push(desdeFinal);
  }
  if (hastaFinal) {
    const { hastaUtc } = obtenerRangoUtcDiaJujuy(hastaFinal);
    filtroTickets += " AND t.fecha_hora_utc <= ?";
    filtroFechaSimple += " AND fecha_hora_utc <= ?";
    filtroCierres += " AND fecha <= ?";
    argsTickets.push(hastaUtc);
    argsSimple.push(hastaUtc);
    argsCierres.push(hastaFinal);
  }

  // Generar lista de días para serie temporal (máximo 31 días)
  const diasSerie = [];
  try {
    const [sy, sm, sd] = desdeFinal.split("-").map(Number);
    const [ey, em, ed] = hastaFinal.split("-").map(Number);
    let curr = new Date(Date.UTC(sy, sm - 1, sd));
    const end = new Date(Date.UTC(ey, em - 1, ed));
    const pad = (n) => String(n).padStart(2, "0");
    let count = 0;
    while (curr <= end && count <= 31) {
      diasSerie.push(`${curr.getUTCFullYear()}-${pad(curr.getUTCMonth() + 1)}-${pad(curr.getUTCDate())}`);
      curr = new Date(curr.getTime() + 86400000);
      count += 1;
    }
  } catch {
    diasSerie.push(hoyJujuy);
  }
  if (diasSerie.length === 0) {
    diasSerie.push(hoyJujuy);
  }

  const serieMap = {};
  for (const dIso of diasSerie) {
    serieMap[dIso] = {
      ventas_total: 0,
      servicios_total: 0,
      gastos_total: 0,
      adicionales_ganancia: 0,
      ventas_transf: 0,
      recargas_transf: 0,
      sube_mp_capital: 0,
      gastos_transf: 0,
    };
  }

  const utcToJujuyDateIso = (utcStr) => {
    if (!utcStr) return hoyJujuy;
    const s = String(utcStr).trim();
    const parsed = new Date(s.includes("T") ? s : s.replace(" ", "T") + (s.endsWith("Z") ? "" : "Z"));
    if (Number.isNaN(parsed.getTime())) return s.slice(0, 10);
    const dt = new Date(parsed.getTime() - 3 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
  };

  // Caja A: Ventas de productos con costo congelado en ticket_items (fallback a productos.costo solo si NULL)
  const [rsTicketsRows, rsTicketItems, rsServicios, rsGastosRows, rsCierres] = await Promise.all([
    client.execute({
      sql: `SELECT t.id, t.fecha_hora_utc, t.total_venta, t.monto_efectivo, t.monto_transferencia
            FROM tickets t
            WHERE t.anulado = 0 ${filtroTickets};`,
      args: argsTickets,
    }),
    client.execute({
      sql: `SELECT
              COALESCE(SUM(ti.subtotal), 0) as ingresos_items,
              COALESCE(SUM(CAST(ROUND(ti.cantidad * COALESCE(ti.costo_unitario, p.costo, 0)) AS INTEGER)), 0) as costo_estimado,
              SUM(CASE WHEN ti.costo_unitario IS NULL AND p.id IS NULL THEN 1 ELSE 0 END) as items_sin_costo
            FROM ticket_items ti
            JOIN tickets t ON t.id = ti.ticket_id
            LEFT JOIN productos p ON p.id = ti.producto_id
            WHERE t.anulado = 0 ${filtroTickets};`,
      args: argsTickets,
    }),
    client.execute({
      sql: `SELECT *
            FROM cargas_servicios
            WHERE anulado = 0 ${filtroFechaSimple};`,
      args: argsSimple,
    }),
    client.execute({
      sql: `SELECT fecha_hora_utc, monto_salida, metodo_pago, tipo
            FROM gastos_retiros
            WHERE anulado = 0 ${filtroFechaSimple};`,
      args: argsSimple,
    }),
    client.execute({
      sql: `SELECT * FROM cierres_diarios WHERE 1=1 ${filtroCierres} ORDER BY fecha DESC LIMIT 60;`,
      args: argsCierres,
    }),
  ]);

  const ti = rsTicketItems.rows[0] || {};

  let cantidadTickets = 0;
  let ventasBrutas = 0;
  let ventasEfectivo = 0;
  let ventasTransferencia = 0;

  for (const trow of rsTicketsRows.rows) {
    cantidadTickets += 1;
    const tot = Number(trow.total_venta) || 0;
    const efv = Number(trow.monto_efectivo) || 0;
    const trf = Number(trow.monto_transferencia) || 0;
    ventasBrutas += tot;
    ventasEfectivo += efv;
    ventasTransferencia += trf;

    const fIso = utcToJujuyDateIso(trow.fecha_hora_utc);
    if (serieMap[fIso]) {
      serieMap[fIso].ventas_total += tot;
      serieMap[fIso].ventas_transf += trf;
    }
  }

  const costoMercaderia = Number(ti.costo_estimado) || 0;
  const gananciaBrutaProductos = ventasBrutas - costoMercaderia;
  const margenBrutoPct = ventasBrutas > 0 ? Number(((gananciaBrutaProductos / ventasBrutas) * 100).toFixed(1)) : 0;
  const itemsSinCosto = Number(ti.items_sin_costo) || 0;

  let cantidadCargas = 0;
  let capitalCargado = 0;
  let gananciaComisiones = 0;
  let totalCobradoServicios = 0;
  let serviciosEfectivo = 0;
  let serviciosTransferencia = 0;

  let bTotal = 0;
  let bEfvo = 0;
  let bTransf = 0;
  let bCount = 0;

  let cEfvo = 0;
  let cTransf = 0;

  let eTotal = 0;
  let eEfvo = 0;
  let eTransf = 0;
  let eCount = 0;

  let subeMpCapital = 0;
  const desgloseServiciosMap = {};

  for (const r of rsServicios.rows) {
    cantidadCargas += 1;
    const cap = Number(r.monto_carga) || 0;
    const adic = Number(r.monto_adicional) || 0;
    const cob = Number(r.total_cobrado) || 0;
    const efv = Number(r.pago_efectivo) || 0;
    const trf = Number(r.pago_transferencia) || 0;

    capitalCargado += cap;
    gananciaComisiones += adic;
    totalCobradoServicios += cob;
    serviciosEfectivo += efv;
    serviciosTransferencia += trf;

    const capTransf = Math.min(trf, cap);
    const capEfvo = Math.max(0, cap - capTransf);
    const adicTransf = Math.max(0, trf - cap);
    const adicEfvo = Math.max(0, adic - adicTransf);

    cEfvo += adicEfvo;
    cTransf += adicTransf;

    const { categoria } = clasificarServicio(r.servicio, r.plataforma_origen);
    if (categoria === "CLARO") {
      eTotal += cap;
      eEfvo += capEfvo;
      eTransf += capTransf;
      eCount += 1;
    } else if (categoria === "SUBE_MP") {
      subeMpCapital += cap;
    } else {
      bTotal += cap;
      bEfvo += capEfvo;
      bTransf += capTransf;
      bCount += 1;
    }

    const srvNombre = String(r.servicio_destino || r.servicio || "Servicio").trim();
    const tieneOrigenExplicito = Boolean(r.plataforma_origen && String(r.plataforma_origen).trim());
    const platOrigen = tieneOrigenExplicito
      ? String(r.plataforma_origen).trim()
      : "Histórico (sin origen especificado)";
    const keyDesglose = `${platOrigen}::${srvNombre}`;
    if (!desgloseServiciosMap[keyDesglose]) {
      desgloseServiciosMap[keyDesglose] = {
        plataforma_origen: platOrigen,
        servicio_destino: srvNombre,
        categoria,
        cantidad_operaciones: 0,
        capital_total: 0,
        adicional_total: 0,
        total_cobrado: 0,
        cobrado_efectivo: 0,
        cobrado_transferencia: 0,
        medio_pago: "EFECTIVO",
        fondo_receptor: "",
        cuenta_utilizada:
          platOrigen === "CLARO COMERCIOS" || categoria === "CLARO"
            ? "1230 — Claro Comercios Digital"
            : platOrigen === "MERCADO PAGO" || categoria === "SUBE_MP"
            ? "1210 — Mercado Pago Propio"
            : "1220 — PREPAY Digital",
      };
    }
    desgloseServiciosMap[keyDesglose].cantidad_operaciones += 1;
    desgloseServiciosMap[keyDesglose].capital_total += cap;
    desgloseServiciosMap[keyDesglose].adicional_total += adic;
    desgloseServiciosMap[keyDesglose].total_cobrado += cob;
    desgloseServiciosMap[keyDesglose].cobrado_efectivo += efv;
    desgloseServiciosMap[keyDesglose].cobrado_transferencia += trf;
    const totEfvo = desgloseServiciosMap[keyDesglose].cobrado_efectivo;
    const totTrf = desgloseServiciosMap[keyDesglose].cobrado_transferencia;
    desgloseServiciosMap[keyDesglose].medio_pago =
      totEfvo > 0 && totTrf > 0 ? "MIXTO" : totTrf > 0 ? "TRANSFERENCIA" : "EFECTIVO";
    if (platOrigen === "CLARO COMERCIOS" || categoria === "CLARO") {
      desgloseServiciosMap[keyDesglose].fondo_receptor =
        totEfvo > 0 && totTrf > 0
          ? "1150 (Claro físico) + 1140 (Adicionales) / 1210 (Mercado Pago)"
          : totTrf > 0
          ? "1210 (Mercado Pago Propio)"
          : "1150 (Claro físico) + 1140 (Adicionales)";
    } else if (platOrigen === "MERCADO PAGO" || categoria === "SUBE_MP") {
      desgloseServiciosMap[keyDesglose].fondo_receptor =
        totEfvo > 0 && totTrf > 0
          ? "1110 (Drugstore diario) + 1140 (Adicionales) / 1210 (Mercado Pago)"
          : totTrf > 0
          ? "1210 (Mercado Pago Propio)"
          : "1110 (Drugstore diario) + 1140 (Adicionales)";
    } else {
      desgloseServiciosMap[keyDesglose].fondo_receptor =
        totEfvo > 0 && totTrf > 0
          ? "1160 (PREPAY diario) + 1140 (Adicionales) / 1210 (MP) + Comp. 1120 → 1130"
          : totTrf > 0
          ? "1210 (Mercado Pago) + Compensación 1120 → 1130"
          : "1160 (PREPAY diario) + 1140 (Adicionales)";
    }

    const fIso = utcToJujuyDateIso(r.fecha_hora_utc);
    if (serieMap[fIso]) {
      serieMap[fIso].servicios_total += cob;
      serieMap[fIso].adicionales_ganancia += adic;
      serieMap[fIso].recargas_transf += trf;
      if (categoria === "SUBE_MP") {
        serieMap[fIso].sube_mp_capital += cap;
      }
    }
  }

  let cantidadGastos = 0;
  let totalSalidas = 0;
  let salidasEfectivo = 0;
  let salidasTransferencia = 0;
  let gastosOperativos = 0;
  let pagosProveedores = 0;
  let retirosCaja = 0;
  let otrosGastos = 0;

  for (const grow of rsGastosRows.rows) {
    cantidadGastos += 1;
    const monto = Number(grow.monto_salida) || 0;
    const metodo = String(grow.metodo_pago || "EFECTIVO").toUpperCase();
    const tipo = String(grow.tipo || "Otros");

    totalSalidas += monto;
    if (metodo === "TRANSFERENCIA") {
      salidasTransferencia += monto;
    } else {
      salidasEfectivo += monto;
    }

    if (tipo === "Gasto Operativo") gastosOperativos += monto;
    else if (tipo === "Pago a Proveedor") pagosProveedores += monto;
    else if (tipo === "Retiro de Caja") retirosCaja += monto;
    else otrosGastos += monto;

    const fIso = utcToJujuyDateIso(grow.fecha_hora_utc);
    if (serieMap[fIso]) {
      serieMap[fIso].gastos_total += monto;
      if (metodo === "TRANSFERENCIA") {
        serieMap[fIso].gastos_transf += monto;
      }
    }
  }

  const gananciaBrutaTotal = gananciaBrutaProductos + gananciaComisiones;
  const resultadoOperativoNeto = gananciaBrutaTotal - gastosOperativos;

  const entradasEfectivo = ventasEfectivo + serviciosEfectivo;
  const efectivoNetoEsperado = entradasEfectivo - salidasEfectivo;

  const entradasBanco = ventasTransferencia + serviciosTransferencia;
  const saldoNetoBanco = entradasBanco - salidasTransferencia;
  const totalBancoNeto = ventasTransferencia + serviciosTransferencia - subeMpCapital - salidasTransferencia;

  const cierresList = rsCierres.rows.map((c) => ({
    id: Number(c.id),
    fecha: c.fecha,
    efectivo_esperado: Number(c.efectivo_esperado) || 0,
    efectivo_contado: Number(c.efectivo_contado) || 0,
    diferencia: Number(c.diferencia) || 0,
    total_ventas_efvo: Number(c.total_ventas_efvo) || 0,
    total_ventas_transf: Number(c.total_ventas_transf) || 0,
    total_servicios_efvo: Number(c.total_servicios_efvo) || 0,
    total_servicios_transf: Number(c.total_servicios_transf) || 0,
    total_gastos_efvo: Number(c.total_gastos_efvo) || 0,
    total_gastos_transf: Number(c.total_gastos_transf) || 0,
    total_banco: Number(c.total_banco) || 0,
    observaciones: c.observaciones || null,
    cerrado_por: c.cerrado_por,
    cerrado_en_utc: c.cerrado_en_utc,
  }));

  let sumaContadoCierres = 0;
  let sumaEsperadoCierres = 0;
  let diferenciaAcumuladaCierres = 0;
  for (const c of cierresList) {
    sumaContadoCierres += c.efectivo_contado;
    sumaEsperadoCierres += c.efectivo_esperado;
    diferenciaAcumuladaCierres += c.diferencia;
  }

  const serieTemporal = diasSerie.map((dIso) => {
    const s = serieMap[dIso] || {};
    const bNeto =
      (s.ventas_transf || 0) +
      (s.recargas_transf || 0) -
      (s.sube_mp_capital || 0) -
      (s.gastos_transf || 0);
    const etiqueta = `${dIso.slice(8, 10)}/${dIso.slice(5, 7)}`;
    return {
      fecha: dIso,
      etiqueta,
      ventas_total: s.ventas_total || 0,
      servicios_total: s.servicios_total || 0,
      gastos_total: s.gastos_total || 0,
      adicionales_ganancia: s.adicionales_ganancia || 0,
      banco_neto: bNeto,
    };
  });

  return {
    periodo_tipo: periodoTipo,
    desde: desdeFinal || hoyJujuy,
    hasta: hastaFinal || hoyJujuy,
    esquema_completo: true,
    tablas_faltantes: [],
    advertencia_esquema: null,
    desglose_servicios: Object.values(desgloseServiciosMap),
    caja_a: {
      nombre: "Caja A — Ventas de Productos",
      total_ventas: ventasBrutas,
      ventas_efvo: ventasEfectivo,
      ventas_transf: ventasTransferencia,
      efectivo_disponible_drugstore: ventasEfectivo,
      ganancia_estimada_ventas: Math.round(ventasBrutas * 0.1),
      es_estimacion_heredada: true,
      cantidad_tickets: cantidadTickets,
      ganancia_bruta_real: cantidadTickets > 0 ? gananciaBrutaProductos : null,
      costo_historico_total: costoMercaderia,
      ventas_con_costo_completo: itemsSinCosto === 0 ? cantidadTickets : Math.max(0, cantidadTickets - itemsSinCosto),
      ventas_con_costo_incompleto: itemsSinCosto > 0 ? 1 : 0,
      items_con_costo_desconocido: itemsSinCosto,
      margen_bruto_porcentaje: cantidadTickets > 0 ? margenBrutoPct : null,
      tiene_costos_completos: cantidadTickets > 0 && itemsSinCosto === 0,
      // Alias de compatibilidad
      ventas_brutas: ventasBrutas,
      costo_mercaderia_vendida: costoMercaderia,
      ganancia_bruta_productos: gananciaBrutaProductos,
      margen_bruto_pct: margenBrutoPct,
      cobrado_efectivo: ventasEfectivo,
      cobrado_transferencia: ventasTransferencia,
      items_sin_costo_catalogo: itemsSinCosto,
      nota_metodologica: "Costo histórico congelado al momento de cada venta (ticket_items.costo_unitario).",
    },
    caja_b: {
      nombre: "Caja B — Servicios y Cargas Virtuales",
      capital_total: bTotal,
      capital_efvo: bEfvo,
      capital_transf: bTransf,
      cantidad_operaciones: bCount,
      // Alias de compatibilidad
      cantidad_cargas: cantidadCargas,
      capital_cargado: capitalCargado,
      ganancia_comisiones: gananciaComisiones,
      total_cobrado: totalCobradoServicios,
      cobrado_efectivo: serviciosEfectivo,
      cobrado_transferencia: serviciosTransferencia,
    },
    caja_c: {
      nombre: "Caja C — Adicionales Cobrados en Servicios",
      ganancia_adicional_total: gananciaComisiones,
      adicional_efvo: cEfvo,
      adicional_transf: cTransf,
      cantidad_operaciones: cantidadCargas,
      // Alias de compatibilidad
      ganancia_bruta_productos: gananciaBrutaProductos,
      ganancia_comisiones_servicios: gananciaComisiones,
      ganancia_bruta_total: gananciaBrutaTotal,
      gastos_operativos: gastosOperativos,
      resultado_operativo_neto: resultadoOperativoNeto,
      pagos_proveedores_informativo: pagosProveedores,
      retiros_caja_informativo: retirosCaja,
      otros_egresos_informativo: otrosGastos,
    },
    caja_d: {
      nombre: "Caja D — Flujo Digital / Transferencias del Período",
      ventas_transf: ventasTransferencia,
      recargas_transf: serviciosTransferencia,
      sube_mp_capital: subeMpCapital,
      gastos_transf: salidasTransferencia,
      total_banco_neto: totalBancoNeto,
      // Alias de compatibilidad
      entradas_ventas_efvo: ventasEfectivo,
      entradas_servicios_efvo: serviciosEfectivo,
      total_entradas_efvo: entradasEfectivo,
      salidas_gastos_efvo: salidasEfectivo,
      efectivo_neto_esperado: efectivoNetoEsperado,
    },
    caja_e: {
      nombre: "Caja E — Claro (Solo Capital)",
      capital_total: eTotal,
      capital_efvo: eEfvo,
      capital_transf: eTransf,
      cantidad_operaciones: eCount,
      // Alias de compatibilidad
      entradas_ventas_transf: ventasTransferencia,
      entradas_servicios_transf: serviciosTransferencia,
      total_entradas_transf: entradasBanco,
      salidas_gastos_transf: salidasTransferencia,
      saldo_neto_banco: saldoNetoBanco,
    },
    gastos: {
      gastos_total: totalSalidas,
      gastos_efvo: salidasEfectivo,
      gastos_transf: salidasTransferencia,
      cantidad_gastos: cantidadGastos,
      // Alias de compatibilidad
      cantidad_movimientos: cantidadGastos,
      total_salidas: totalSalidas,
      salidas_efectivo: salidasEfectivo,
      salidas_transferencia: salidasTransferencia,
      gastos_operativos: gastosOperativos,
      pagos_proveedores: pagosProveedores,
      retiros_caja: retirosCaja,
      otros_gastos: otrosGastos,
    },
    conciliacion_cajon: {
      ventas_efvo: ventasEfectivo,
      servicios_efvo: serviciosEfectivo,
      gastos_efvo: salidasEfectivo,
      d_recargas: serviciosTransferencia,
      efectivo_esperado_cajon: efectivoNetoEsperado,
      // Alias de compatibilidad
      cantidad_cierres_registrados: cierresList.length,
      ultimo_cierre: cierresList[0] || null,
      suma_efectivo_esperado_en_cierres: sumaEsperadoCierres,
      suma_efectivo_contado_en_cierres: sumaContadoCierres,
      diferencia_acumulada_cierres: diferenciaAcumuladaCierres,
    },
    serie_temporal: serieTemporal,
    cierres: cierresList,
  };
}

// --- Módulo System Readiness ---
const MIGRACIONES_ESPERADAS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const TABLAS_REQUERIDAS_READINESS = [
  "_schema_migrations",
  "productos",
  "productos_auditoria",
  "tickets",
  "ticket_items",
  "ventas_auditoria",
  "cargas_servicios",
  "cargas_servicios_auditoria",
  "gastos_retiros",
  "gastos_auditoria",
  "cierres_diarios",
  "pedidos_proveedor",
  "pedido_items",
  "pedidos_auditoria",
  "auth_scram_challenges",
];

export async function comprobarReadinessEsquema(client) {
  const masterRs = await client.execute(
    "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%';"
  );
  const tablasPresentes = new Set();
  const indicesPresentes = new Set();
  for (const r of masterRs.rows) {
    if (r.type === "table") tablasPresentes.add(String(r.name));
    if (r.type === "index") indicesPresentes.add(String(r.name));
  }

  let versiones = [];
  if (tablasPresentes.has("_schema_migrations")) {
    const rs = await client.execute("SELECT version, nombre FROM _schema_migrations ORDER BY version;");
    versiones = rs.rows.map((r) => Number(r.version));
  }

  const migracionesPendientes = MIGRACIONES_ESPERADAS.filter((v) => !versiones.includes(v));
  const tablasFaltantes = TABLAS_REQUERIDAS_READINESS.filter((t) => !tablasPresentes.has(t));
  const inconsistencias = [];

  // Verificar esquema real de auth_scram_challenges (migración 011)
  if (!tablasPresentes.has("auth_scram_challenges")) {
    inconsistencias.push("Tabla requerida 'auth_scram_challenges' (migración 011) no existe.");
  } else {
    const infoRs = await client.execute("PRAGMA table_info('auth_scram_challenges');");
    const cols = new Set(infoRs.rows.map((c) => String(c.name)));
    for (const colReq of ["jti", "exp", "used", "creado_en_utc"]) {
      if (!cols.has(colReq)) {
        inconsistencias.push(`Columna requerida 'auth_scram_challenges.${colReq}' no existe.`);
      }
    }
    for (const idxReq of ["idx_scram_challenges_exp", "idx_scram_challenges_used"]) {
      if (!indicesPresentes.has(idxReq)) {
        inconsistencias.push(`Índice requerido '${idxReq}' en 'auth_scram_challenges' no existe.`);
      }
    }
  }

  // Verificar costo_unitario en ticket_items (migración 009)
  if (tablasPresentes.has("ticket_items")) {
    const tiColsRs = await client.execute("PRAGMA table_info('ticket_items');");
    const tiCols = new Set(tiColsRs.rows.map((c) => String(c.name)));
    if (!tiCols.has("costo_unitario")) {
      inconsistencias.push("Columna requerida 'ticket_items.costo_unitario' (migración 009) no existe.");
    }
  }

  const listo =
    migracionesPendientes.length === 0 &&
    tablasFaltantes.length === 0 &&
    inconsistencias.length === 0;

  let codigoEstado = "LISTO";
  if (inconsistencias.length > 0) {
    codigoEstado = "ESQUEMA_INCONSISTENTE";
  } else if (migracionesPendientes.length > 0 || tablasFaltantes.length > 0) {
    codigoEstado = "MIGRACIONES_PENDIENTES";
  }

  return {
    status: listo ? "PREPARADO" : "NO_PREPARADO",
    listo,
    esquema_completo: listo,
    codigo_estado: codigoEstado,
    mensaje_operativo: listo
      ? "Esquema de base de datos verificado y listo (migraciones 001..011 completas)."
      : `Esquema incompleto o inconsistente (${codigoEstado}).`,
    migraciones_requeridas: MIGRACIONES_ESPERADAS,
    migraciones_aplicadas: versiones,
    versiones_aplicadas: versiones,
    migraciones_pendientes: migracionesPendientes,
    tablas_requeridas: TABLAS_REQUERIDAS_READINESS,
    tablas_presentes: Array.from(tablasPresentes).sort(),
    tablas_faltantes: tablasFaltantes,
    inconsistencias,
    comando_migracion: "python scripts/run_migrations.py --env dev",
  };
}


// --- Funciones de Inicialización para Entornos de Prueba Local (:memory:) ---

export async function inicializarEsquemaCompleto(client) {
  await client.batch([
    `CREATE TABLE IF NOT EXISTS _schema_migrations (
      version INTEGER PRIMARY KEY,
      nombre TEXT NOT NULL,
      aplicado_en TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS productos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre TEXT NOT NULL COLLATE NOCASE,
      categoria TEXT NOT NULL DEFAULT 'Otro',
      proveedor TEXT NOT NULL DEFAULT 'General',
      unidad TEXT NOT NULL DEFAULT 'Unidad',
      costo REAL NOT NULL DEFAULT 0 CHECK (costo >= 0),
      costo_normal REAL,
      costo_promo REAL,
      precio_dia INTEGER NOT NULL CHECK (precio_dia >= 0),
      precio_noche INTEGER NOT NULL DEFAULT 0,
      margen_ratio REAL AS (CASE WHEN costo > 0 THEN ROUND ((CAST (precio_dia AS REAL) - costo) / costo, 4) ELSE 0.0 END) VIRTUAL,
      activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
      fecha_actualizacion TEXT NOT NULL DEFAULT (datetime ('now')),
      fecha_costo_actualizado TEXT DEFAULT NULL,
      fecha_precio_actualizado TEXT DEFAULT NULL,
      controla_stock INTEGER NOT NULL DEFAULT 0,
      stock_actual REAL NOT NULL DEFAULT 0,
      stock_minimo REAL NOT NULL DEFAULT 0,
      fecha_stock_actualizado TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS producto_proveedores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      producto_id INTEGER NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
      proveedor TEXT NOT NULL,
      costo REAL NOT NULL CHECK(costo >= 0),
      costo_normal REAL,
      costo_promo REAL,
      nota TEXT,
      fecha_actualizacion_costo TEXT,
      es_principal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(producto_id, proveedor COLLATE NOCASE)
    );`,
    `CREATE INDEX IF NOT EXISTS idx_producto_proveedores_producto ON producto_proveedores(producto_id);`,
    `CREATE INDEX IF NOT EXISTS idx_producto_proveedores_principal ON producto_proveedores(producto_id, es_principal);`,
    `CREATE TABLE IF NOT EXISTS productos_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      producto_id INTEGER NOT NULL,
      accion TEXT NOT NULL,
      valores_anteriores TEXT,
      valores_nuevos TEXT NOT NULL,
      fecha_utc TEXT NOT NULL DEFAULT (datetime('now')),
      actor TEXT NOT NULL DEFAULT 'sistema'
    );`,
    `CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      fecha_hora_utc TEXT NOT NULL DEFAULT (datetime('now')),
      total_venta INTEGER NOT NULL CHECK (total_venta >= 0),
      monto_efectivo INTEGER NOT NULL DEFAULT 0 CHECK (monto_efectivo >= 0),
      monto_transferencia INTEGER NOT NULL DEFAULT 0 CHECK (monto_transferencia >= 0),
      metodo_pago TEXT NOT NULL CHECK (metodo_pago IN ('EFECTIVO', 'TRANSFERENCIA', 'MIXTO')),
      es_nocturno INTEGER NOT NULL DEFAULT 0 CHECK (es_nocturno IN (0, 1)),
      anulado INTEGER NOT NULL DEFAULT 0 CHECK (anulado IN (0, 1)),
      motivo_anulacion TEXT,
      CONSTRAINT chk_ticket_balance CHECK (total_venta = monto_efectivo + monto_transferencia)
    );`,
    `CREATE TABLE IF NOT EXISTS ticket_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL,
      producto_id INTEGER,
      producto_nombre TEXT NOT NULL,
      cantidad REAL NOT NULL CHECK (cantidad > 0),
      unidad TEXT NOT NULL DEFAULT 'Unidad',
      precio_unitario INTEGER NOT NULL CHECK (precio_unitario >= 0),
      subtotal INTEGER NOT NULL CHECK (subtotal >= 0),
      metodo_pago TEXT NOT NULL,
      costo_unitario INTEGER,
      FOREIGN KEY (ticket_id) REFERENCES tickets (id) ON DELETE CASCADE
    );`,
    `CREATE TABLE IF NOT EXISTS ventas_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL,
      item_id INTEGER,
      accion TEXT NOT NULL,
      motivo TEXT,
      usuario TEXT NOT NULL DEFAULT 'sistema',
      datos_previos_json TEXT,
      datos_nuevos_json TEXT,
      creado_en_utc TEXT NOT NULL DEFAULT (datetime ('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS cargas_servicios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      legacy_row_id TEXT,
      fecha_hora_utc TEXT NOT NULL DEFAULT (datetime('now')),
      servicio TEXT NOT NULL COLLATE NOCASE,
      monto_carga INTEGER NOT NULL CHECK (monto_carga > 0),
      monto_adicional INTEGER NOT NULL DEFAULT 0 CHECK (monto_adicional >= 0),
      total_cobrado INTEGER NOT NULL CHECK (total_cobrado >= 0),
      pago_efectivo INTEGER NOT NULL DEFAULT 0 CHECK (pago_efectivo >= 0),
      pago_transferencia INTEGER NOT NULL DEFAULT 0 CHECK (pago_transferencia >= 0),
      anulado INTEGER NOT NULL DEFAULT 0 CHECK (anulado IN (0, 1)),
      idempotency_key TEXT DEFAULT NULL,
      plataforma_origen TEXT DEFAULT NULL,
      servicio_destino TEXT DEFAULT NULL
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_cargas_servicios_idempotency_key
      ON cargas_servicios (idempotency_key)
      WHERE idempotency_key IS NOT NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_cargas_plataforma_origen ON cargas_servicios(plataforma_origen);`,
    `CREATE INDEX IF NOT EXISTS idx_cargas_servicio_destino ON cargas_servicios(servicio_destino);`,
    `CREATE TABLE IF NOT EXISTS cargas_servicios_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      carga_id INTEGER NOT NULL,
      accion TEXT NOT NULL,
      valores_anteriores TEXT,
      valores_nuevos TEXT NOT NULL,
      fecha_utc TEXT NOT NULL DEFAULT (datetime('now')),
      actor TEXT NOT NULL DEFAULT 'sistema'
    );`,
    `CREATE TABLE IF NOT EXISTS gastos_retiros (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      legacy_row_id TEXT,
      fecha_hora_utc TEXT NOT NULL DEFAULT (datetime('now')),
      tipo TEXT NOT NULL DEFAULT 'General',
      detalle TEXT NOT NULL,
      monto_salida INTEGER NOT NULL CHECK (monto_salida > 0),
      origen_fondos TEXT DEFAULT 'Caja diaria',
      metodo_pago TEXT NOT NULL CHECK (metodo_pago IN ('EFECTIVO', 'TRANSFERENCIA')),
      anulado INTEGER NOT NULL DEFAULT 0 CHECK (anulado IN (0, 1)),
      idempotency_key TEXT DEFAULT NULL
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_gastos_retiros_idempotency_key
      ON gastos_retiros (idempotency_key)
      WHERE idempotency_key IS NOT NULL;`,
    `CREATE TABLE IF NOT EXISTS gastos_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gasto_id INTEGER NOT NULL,
      accion TEXT NOT NULL,
      valores_anteriores TEXT,
      valores_nuevos TEXT NOT NULL,
      fecha_utc TEXT NOT NULL DEFAULT (datetime('now')),
      actor TEXT NOT NULL DEFAULT 'sistema'
    );`,
    `CREATE TABLE IF NOT EXISTS cierres_diarios (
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
    );`,
    `CREATE INDEX IF NOT EXISTS idx_cierres_v2_fecha ON cierres_diarios (es_cierre_v2, fecha DESC);`,
    `CREATE TABLE IF NOT EXISTS pedidos_proveedor (
      id TEXT PRIMARY KEY,
      fecha TEXT NOT NULL,
      proveedor TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'PENDIENTE',
      total REAL NOT NULL DEFAULT 0,
      observaciones TEXT,
      creado_en_utc TEXT NOT NULL DEFAULT (datetime('now')),
      actualizado_en_utc TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS pedido_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT NOT NULL,
      producto_id INTEGER,
      producto_nombre TEXT NOT NULL,
      cantidad REAL NOT NULL,
      costo_unitario REAL NOT NULL DEFAULT 0,
      subtotal REAL NOT NULL DEFAULT 0
    );`,
    `CREATE TABLE IF NOT EXISTS pedidos_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pedido_id TEXT NOT NULL,
      accion TEXT NOT NULL,
      valores_anteriores TEXT,
      valores_nuevos TEXT NOT NULL,
      fecha_utc TEXT NOT NULL DEFAULT (datetime('now')),
      actor TEXT NOT NULL DEFAULT 'sistema'
    );`,
    `CREATE TABLE IF NOT EXISTS auth_scram_challenges (
      jti TEXT PRIMARY KEY,
      exp INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
      creado_en_utc TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE INDEX IF NOT EXISTS idx_scram_challenges_exp ON auth_scram_challenges(exp);`,
    `CREATE INDEX IF NOT EXISTS idx_scram_challenges_used ON auth_scram_challenges(used, exp);`,
    `CREATE TABLE IF NOT EXISTS tesoreria_fondos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      codigo TEXT NOT NULL UNIQUE,
      nombre TEXT NOT NULL,
      naturaleza TEXT NOT NULL,
      titularidad TEXT NOT NULL,
      moneda TEXT NOT NULL DEFAULT 'ARS',
      estado TEXT NOT NULL DEFAULT 'ACTIVO',
      saldo_centavos INTEGER NOT NULL DEFAULT 0,
      permite_sobregiro INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      creado_por TEXT NOT NULL DEFAULT 'SISTEMA',
      actualizado_por TEXT NOT NULL DEFAULT 'SISTEMA',
      saldo_inicial_cents INTEGER NOT NULL DEFAULT 0,
      saldo_inicial_configurado_en TEXT DEFAULT NULL,
      saldo_inicial_configurado_por TEXT DEFAULT NULL,
      estado_configuracion TEXT NOT NULL DEFAULT 'INICIAL_CERO'
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_fondos_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fondo_id INTEGER NOT NULL,
      codigo TEXT NOT NULL,
      accion TEXT NOT NULL,
      usuario TEXT NOT NULL,
      valores_previos TEXT,
      valores_nuevos TEXT NOT NULL,
      motivo TEXT,
      timestamp_utc TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_jornadas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      numero_jornada INTEGER NOT NULL UNIQUE,
      estado TEXT NOT NULL DEFAULT 'ABIERTA',
      fecha_apertura_utc TEXT NOT NULL,
      abierta_por TEXT NOT NULL,
      fecha_cierre_utc TEXT,
      cerrada_por TEXT,
      observaciones_apertura TEXT,
      observaciones_cierre TEXT,
      version INTEGER NOT NULL DEFAULT 1
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_jornada_detalles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jornada_id INTEGER NOT NULL,
      fondo_id INTEGER NOT NULL,
      codigo_fondo TEXT NOT NULL,
      saldo_apertura_centavos INTEGER NOT NULL,
      saldo_cierre_esperado_centavos INTEGER,
      saldo_cierre_arqueado_centavos INTEGER,
      diferencia_centavos INTEGER,
      UNIQUE (jornada_id, fondo_id)
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_idempotencia (
      idempotency_key TEXT PRIMARY KEY,
      operation_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      response_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SUCCESS',
      created_at TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      user_id TEXT NOT NULL,
      details_json TEXT NOT NULL,
      timestamp_utc TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_movimientos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT UNIQUE,
      journal_id INTEGER NOT NULL,
      fund_id INTEGER NOT NULL,
      movement_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'ARS',
      counterpart TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_reference TEXT,
      created_by TEXT NOT NULL,
      terminal_id TEXT NOT NULL DEFAULT 'TERM-01',
      status TEXT NOT NULL DEFAULT 'POSTED',
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      is_reversal INTEGER NOT NULL DEFAULT 0,
      reversal_of_id TEXT,
      reversed_amount_cents INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_traslados (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT UNIQUE,
      journal_id INTEGER NOT NULL,
      origin_fund_id INTEGER NOT NULL,
      destination_fund_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'ARS',
      reason TEXT NOT NULL,
      evidence_reference TEXT,
      dispatched_by TEXT NOT NULL,
      dispatched_at TEXT NOT NULL,
      received_by TEXT,
      received_at TEXT,
      cancelled_by TEXT,
      cancelled_at TEXT,
      cancellation_reason TEXT,
      status TEXT NOT NULL DEFAULT 'IN_TRANSIT',
      exit_movement_id TEXT NOT NULL,
      entry_movement_id TEXT,
      cancel_movement_id TEXT,
      is_reversed INTEGER NOT NULL DEFAULT 0,
      reversed_by_transfer_id TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_reservas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reservation_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT UNIQUE,
      journal_id INTEGER NOT NULL,
      fund_id INTEGER NOT NULL,
      original_amount_cents INTEGER NOT NULL,
      applied_amount_cents INTEGER NOT NULL DEFAULT 0,
      released_amount_cents INTEGER NOT NULL DEFAULT 0,
      pending_amount_cents INTEGER NOT NULL,
      reason TEXT NOT NULL,
      beneficiary TEXT NOT NULL,
      obligation_id TEXT,
      evidence_reference TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE'
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_reserva_movimientos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reservation_id TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      reason TEXT NOT NULL,
      evidence_reference TEXT,
      performed_by TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      is_reversed INTEGER NOT NULL DEFAULT 0,
      reversed_by_operation_id INTEGER
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_arqueos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reconciliation_id TEXT NOT NULL UNIQUE,
      journal_id INTEGER NOT NULL,
      fund_id INTEGER NOT NULL,
      reconciliation_type TEXT NOT NULL DEFAULT 'TOTAL',
      expected_amount_cents INTEGER NOT NULL,
      verified_amount_cents INTEGER NOT NULL,
      difference_cents INTEGER NOT NULL,
      difference_type TEXT NOT NULL,
      in_transit_out_cents INTEGER NOT NULL DEFAULT 0,
      in_transit_in_cents INTEGER NOT NULL DEFAULT 0,
      active_reservations_cents INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      shift_name TEXT,
      is_digital INTEGER NOT NULL DEFAULT 0,
      evidence_reference TEXT,
      consultation_timestamp TEXT,
      authorized_by TEXT,
      authorized_at TEXT,
      authorization_notes TEXT,
      notes_history_json TEXT DEFAULT '[]'
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_expedientes_diferencias (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id TEXT NOT NULL UNIQUE,
      reconciliation_id TEXT NOT NULL,
      journal_id INTEGER NOT NULL,
      fund_id INTEGER NOT NULL,
      difference_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN',
      investigation_notes TEXT NOT NULL,
      resolution_notes TEXT,
      evidence_reference TEXT,
      opened_by TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      resolved_by TEXT,
      resolved_at TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_cierres (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      closure_id TEXT NOT NULL UNIQUE,
      journal_id INTEGER NOT NULL UNIQUE,
      closed_by TEXT NOT NULL,
      closed_at TEXT NOT NULL,
      total_registered_cents INTEGER NOT NULL,
      total_available_cents INTEGER NOT NULL,
      total_reserved_cents INTEGER NOT NULL,
      total_in_transit_cents INTEGER NOT NULL,
      total_custody_cents INTEGER NOT NULL,
      sweep_transfer_id TEXT,
      sweep_amount_cents INTEGER NOT NULL DEFAULT 0,
      prepay_sweep_transfer_id TEXT,
      prepay_sweep_amount_cents INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT NOT NULL,
      observations TEXT,
      status TEXT NOT NULL DEFAULT 'CONFIRMED'
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_reversiones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reversal_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT UNIQUE,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      original_amount_cents INTEGER NOT NULL,
      reversed_amount_cents INTEGER NOT NULL,
      counter_movement_id TEXT,
      reason TEXT NOT NULL,
      evidence_reference TEXT,
      authorized_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'COMPLETED'
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_auditoria_eventos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      sequence_number INTEGER NOT NULL UNIQUE,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      user_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL DEFAULT 'TERM-01',
      payload_json TEXT NOT NULL,
      prev_canonical_hash TEXT NOT NULL,
      canonical_hash TEXT NOT NULL UNIQUE
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      last_error TEXT,
      created_at TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      published_at TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_eventos_consumidos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      consumer_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      consumed_at TEXT NOT NULL,
      UNIQUE (consumer_id, event_id)
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_obligaciones_apertura (
      codigo TEXT PRIMARY KEY,
      nombre TEXT NOT NULL,
      descripcion TEXT NOT NULL,
      saldo_inicial_cents INTEGER NOT NULL DEFAULT 0,
      configurado_en TEXT DEFAULT NULL,
      configurado_por TEXT DEFAULT NULL,
      estado_configuracion TEXT NOT NULL DEFAULT 'INICIAL_CERO'
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_saldos_iniciales_auditoria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_codigo TEXT NOT NULL,
      item_nombre TEXT NOT NULL,
      categoria TEXT NOT NULL,
      saldo_anterior_cents INTEGER NOT NULL,
      saldo_nuevo_cents INTEGER NOT NULL,
      fecha_hora TEXT NOT NULL,
      usuario_responsable TEXT NOT NULL,
      motivo TEXT NOT NULL,
      referencia_autorizacion TEXT,
      jornada_id INTEGER,
      es_apertura_inicial INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_cuenta_corriente_david (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      journal_id INTEGER NOT NULL,
      operation_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      saldo_deuda_anterior_cents INTEGER NOT NULL,
      saldo_deuda_resultante_cents INTEGER NOT NULL,
      saldo_1220_anterior_cents INTEGER NOT NULL,
      saldo_1220_resultante_cents INTEGER NOT NULL,
      saldo_1130_anterior_cents INTEGER NOT NULL,
      saldo_1130_resultante_cents INTEGER NOT NULL,
      tesoreria_movement_id TEXT,
      referencia TEXT NOT NULL,
      motivo TEXT NOT NULL,
      fecha_referencia TEXT NOT NULL,
      creado_por TEXT NOT NULL,
      creado_en_utc TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_anticipos_preventistas (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      journal_id INTEGER NOT NULL,
      proveedor TEXT NOT NULL,
      pedido_id TEXT,
      monto_original_cents INTEGER NOT NULL,
      monto_repuesto_cents INTEGER NOT NULL DEFAULT 0,
      saldo_pendiente_cents INTEGER NOT NULL,
      estado TEXT NOT NULL DEFAULT 'PENDIENTE_REPOSICION',
      motivo TEXT NOT NULL,
      referencia_documento TEXT,
      movement_1130_id TEXT NOT NULL,
      creado_por TEXT NOT NULL,
      creado_en_utc TEXT NOT NULL,
      actualizado_en_utc TEXT NOT NULL,
      repuesto_completo_en_utc TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_reposiciones_preventistas (
      id TEXT PRIMARY KEY,
      anticipo_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      journal_id INTEGER NOT NULL,
      monto_total_repuesto_cents INTEGER NOT NULL,
      monto_desde_1120_cents INTEGER NOT NULL DEFAULT 0,
      monto_desde_1110_cents INTEGER NOT NULL DEFAULT 0,
      transfer_1120_id TEXT,
      transfer_1110_id TEXT,
      motivo TEXT NOT NULL,
      ejecutado_por TEXT NOT NULL,
      creado_en_utc TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS commercial_events_outbox (
      sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      payload_canonical_hash TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 5,
      error_message TEXT,
      tesoreria_movement_id TEXT,
      reprocessed_by TEXT,
      reprocessed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      published_at TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_prepay_cargo_diario (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jornada_id INTEGER NOT NULL,
      fecha_jornada TEXT NOT NULL,
      estado TEXT NOT NULL CHECK(estado IN ('PENDING_RESERVATION', 'RESERVED', 'CONFIRMED', 'APPLIED', 'RELEASED')),
      titular_reserva_id TEXT NOT NULL,
      titular_commercial_ticket_id TEXT,
      titular_idempotency_key TEXT NOT NULL,
      amount_cents INTEGER NOT NULL DEFAULT 35000 CHECK(amount_cents > 0),
      created_at TEXT NOT NULL,
      confirmed_at TEXT,
      applied_at TEXT,
      released_at TEXT,
      updated_at TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
      UNIQUE(jornada_id)
    );`,
    `CREATE TABLE IF NOT EXISTS tesoreria_prepay_coordinacion (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coordination_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL,
      jornada_id INTEGER NOT NULL,
      servicio_destino TEXT NOT NULL,
      plataforma TEXT NOT NULL DEFAULT 'PREPAY',
      monto_capital_cents INTEGER NOT NULL CHECK(monto_capital_cents > 0),
      monto_adicional_cents INTEGER NOT NULL DEFAULT 0 CHECK(monto_adicional_cents >= 0),
      pago_efvo_cents INTEGER NOT NULL DEFAULT 0 CHECK(pago_efvo_cents >= 0),
      pago_transf_cents INTEGER NOT NULL DEFAULT 0 CHECK(pago_transf_cents >= 0),
      asume_cargo_diario INTEGER NOT NULL CHECK(asume_cargo_diario IN (0, 1)),
      monto_cargo_cents INTEGER NOT NULL DEFAULT 0 CHECK(monto_cargo_cents >= 0),
      capital_reservation_id TEXT NOT NULL,
      fee_reservation_id TEXT,
      estado TEXT NOT NULL CHECK(estado IN (
        'RESERVATION_REQUESTED', 'ACTIVE', 'COMMERCIAL_COMMITTED', 'COMMERCIAL_REJECTED',
        'RELEASE_PENDING', 'RELEASED', 'APPLICATION_PENDING', 'FULLY_APPLIED',
        'RECONCILIATION_REQUIRED', 'EXPIRED'
      )),
      commercial_ticket_id INTEGER,
      worker_movement_ids TEXT,
      error_detail TEXT,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS proveedor_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      preventista_real TEXT NOT NULL,
      cuit TEXT,
      razon_social_patron TEXT,
      palabras_clave TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(preventista_real, cuit, razon_social_patron)
    );`,
    `CREATE TABLE IF NOT EXISTS producto_proveedor_codigos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      preventista TEXT NOT NULL,
      codigo_proveedor TEXT,
      descripcion_normalizada TEXT NOT NULL,
      producto_id INTEGER REFERENCES productos(id) ON DELETE CASCADE,
      unidades_por_bulto REAL NOT NULL DEFAULT 1,
      desglose_json TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );`,
    `CREATE INDEX IF NOT EXISTS idx_ppc_lookup ON producto_proveedor_codigos(preventista, codigo_proveedor);`,
    `CREATE TABLE IF NOT EXISTS compras_recepciones (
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
    );`,
    `CREATE INDEX IF NOT EXISTS idx_recepciones_fecha ON compras_recepciones(fecha_recepcion DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_recepciones_dedup ON compras_recepciones(preventista, numero_comprobante);`,
    `CREATE TABLE IF NOT EXISTS compras_recepciones_items (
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
    );`,
    `CREATE INDEX IF NOT EXISTS idx_recepciones_items_rec ON compras_recepciones_items(recepcion_id);`,
    `CREATE TABLE IF NOT EXISTS stock_movimientos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      producto_id INTEGER NOT NULL REFERENCES productos(id),
      fecha_hora_utc TEXT NOT NULL,
      tipo TEXT NOT NULL,
      cantidad_delta REAL NOT NULL,
      stock_anterior REAL NOT NULL,
      stock_nuevo REAL NOT NULL,
      referencia_tipo TEXT,
      referencia_id TEXT,
      motivo TEXT,
      usuario TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS idx_stock_mov_prod_fecha ON stock_movimientos(producto_id, fecha_hora_utc DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_stock_mov_ref ON stock_movimientos(referencia_tipo, referencia_id);`,
    `CREATE INDEX IF NOT EXISTS idx_productos_controla_stock ON productos(controla_stock);`
  ], "write");

  const aliasesSeed = [
    ["Coca Cola", "30518408689", "SALTA REFRESCOS", "ARCACONTINENTAL,COCA-COLA"],
    ["Lays", "33715465499", "DTS CABRERA", "CABRERA SRL,CHEETOS,DORITOS,LAYS"],
    ["Vinería San Juan", "33712310729", "SAN JUAN SRL", "AV. ALTE. BROWN 894"],
    ["Arcor", "30716165317", "2 G SRL", "DOS G DISTRIBUIDOR,TOKIN,MISKY"],
    ["Manaos", "30717126064", "JR DISTRIBUIDORA", "MANAOS,PLACER"],
    ["Norte", "30652910234", "ZACARIAS PEJINAKIS", "PEJINAKIS,PROMO ULEV"],
    ["7 Colores", "33718110349", "RAMAR", "PRITTY,361,ASILO.RECESO"],
    ["Talca", null, null, "SODA TALCA,SIFON SODA TALCA"],
    ["Vinería Tonel", null, "VINERIA", "TONEL,VENTA DE BEBIDAS EN GRAL"],
  ];
  for (const [prev, cuit, rs, kw] of aliasesSeed) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
            SELECT ?, ?, ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM proveedor_aliases
              WHERE preventista_real = ?
                AND COALESCE(cuit, '') = COALESCE(?, '')
                AND COALESCE(razon_social_patron, '') = COALESCE(?, '')
            );`,
      args: [prev, cuit, rs, kw, prev, cuit, rs],
    });
  }

  const nombresMigraciones = {
    1: "001_initial_schema",
    2: "002_seed_categories",
    3: "003_sales_audit_and_cancellation",
    4: "004_services_and_virtual_loads",
    5: "005_expenses_and_cash_reconciliation",
    6: "006_suppliers_and_orders",
    7: "007_products_audit_and_soft_delete",
    8: "008_services_expenses_audit",
    9: "009_ticket_items_cost_snapshot",
    10: "010_idempotency_keys",
    11: "011_auth_scram_challenges",
  };

  for (let m = 1; m <= 11; m++) {
    await client.execute({
      sql: "INSERT OR IGNORE INTO _schema_migrations (version, nombre, aplicado_en) VALUES (?, ?, datetime('now'));",
      args: [m, nombresMigraciones[m] || `00${m}_migration`],
    });
  }

  // Sembrar 10 fondos canónicos y 3 obligaciones si no existen
  const fondosInit = [
    { codigo: "1110", nombre: "Drugstore Diario", nat: "EFECTIVO", tit: "PROPIA" },
    { codigo: "1120", nombre: "Drugstore Acumulado", nat: "EFECTIVO", tit: "PROPIA" },
    { codigo: "1130", nombre: "Prepay Efectivo", nat: "EFECTIVO", tit: "PROPIA" },
    { codigo: "1140", nombre: "Adicionales Efectivo", nat: "ADICIONALES_PARTICULARES", tit: "PROPIA" },
    { codigo: "1150", nombre: "Claro Efectivo", nat: "RECAUDACION_TERCEROS", tit: "CUSTODIA" },
    { codigo: "1160", nombre: "Prepay Diario Efectivo", nat: "EFECTIVO", tit: "PROPIA" },
    { codigo: "1210", nombre: "Mercado Pago Propio", nat: "BILLETERA_VIRTUAL", tit: "PROPIA" },
    { codigo: "1220", nombre: "Prepay Digital Saldo", nat: "BILLETERA_VIRTUAL", tit: "PROPIA" },
    { codigo: "1230", nombre: "Claro Comercios Digital Saldo", nat: "BILLETERA_VIRTUAL", tit: "PROPIA" },
    { codigo: "1310", nombre: "Cobranzas en Tránsito Preventistas", nat: "TRANSITO_PREVENTISTAS", tit: "TRANSITO" },
  ];

  for (const f of fondosInit) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO tesoreria_fondos (codigo, nombre, naturaleza, titularidad, saldo_centavos, saldo_inicial_cents, estado_configuracion)
            VALUES (?, ?, ?, ?, 0, 0, 'INICIAL_CERO');`,
      args: [f.codigo, f.nombre, f.nat, f.tit],
    });
  }

  const obligInit = [
    { codigo: "DAVID", nombre: "Deuda pendiente con David", desc: "Obligación acumulada por liquidaciones PREPAY" },
    { codigo: "CLARO", nombre: "Obligaciones circuito Claro / Ezequiel", desc: "Liquidaciones pendientes servicio Claro" },
    { codigo: "PREVENTISTAS", nombre: "Obligaciones de reposición Preventistas (histórico)", desc: "Anticipos y reposiciones de mercadería" },
  ];

  for (const ob of obligInit) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO tesoreria_obligaciones_apertura (codigo, nombre, descripcion, saldo_inicial_cents, estado_configuracion)
            VALUES (?, ?, ?, 0, 'INICIAL_CERO');`,
      args: [ob.codigo, ob.nombre, ob.desc],
    });
  }
}

export async function poblarDatosPrueba(client) {
  await client.batch([
    {
      sql: `INSERT OR IGNORE INTO productos (id, nombre, categoria, proveedor, unidad, costo, costo_normal, costo_promo, precio_dia, activo)
            VALUES (1, 'Alfajor Chocolate', 'Kiosco', 'Distribuidora San Salvador', 'Unidad', 950, 950, NULL, 1500, 1);`,
    },
    {
      sql: `INSERT OR IGNORE INTO productos (id, nombre, categoria, proveedor, unidad, costo, costo_normal, costo_promo, precio_dia, activo)
            VALUES (2, 'Paracetamol 500mg', 'Farmacia', 'Droguería del Sur', 'Unidad', 1400, 1400, NULL, 2200, 1);`,
    },
    {
      sql: `INSERT OR IGNORE INTO productos (id, nombre, categoria, proveedor, unidad, costo, costo_normal, costo_promo, precio_dia, activo)
            VALUES (3, 'Producto Descontinuado', 'Kiosco', 'Distribuidora San Salvador', 'Unidad', 300, 300, NULL, 500, 0);`,
    },
    {
      sql: `INSERT OR IGNORE INTO producto_proveedores (producto_id, proveedor, costo, costo_normal, costo_promo, nota, fecha_actualizacion_costo, es_principal)
            VALUES (1, 'Distribuidora San Salvador', 950, 950, NULL, NULL, NULL, 1);`,
    },
    {
      sql: `INSERT OR IGNORE INTO producto_proveedores (producto_id, proveedor, costo, costo_normal, costo_promo, nota, fecha_actualizacion_costo, es_principal)
            VALUES (2, 'Droguería del Sur', 1400, 1400, NULL, NULL, NULL, 1);`,
    },
    {
      sql: `INSERT OR IGNORE INTO producto_proveedores (producto_id, proveedor, costo, costo_normal, costo_promo, nota, fecha_actualizacion_costo, es_principal)
            VALUES (3, 'Distribuidora San Salvador', 300, 300, NULL, NULL, NULL, 1);`,
    }
  ], "write");
}

function formatMoneyWorker(cents) {
  const n = Number(cents || 0);
  const neg = n < 0;
  const abs = Math.abs(Math.trunc(n));
  const entera = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const dec = (abs % 100).toString().padStart(2, "0");
  return `${neg ? "-" : ""}$${entera},${dec}`;
}

// --- Módulo Tesorería y Saldos Iniciales / Aperturas ---

export async function obtenerSaldosInicialesWorker(client) {
  const resFondos = await client.execute({
    sql: `SELECT id, codigo, nombre, saldo_centavos, saldo_inicial_cents, saldo_inicial_configurado_en,
                 saldo_inicial_configurado_por, estado_configuracion
          FROM tesoreria_fondos ORDER BY codigo ASC;`,
    args: []
  });

  const resOblig = await client.execute({
    sql: `SELECT codigo, nombre, descripcion, saldo_inicial_cents, configurado_en,
                 configurado_por, estado_configuracion
          FROM tesoreria_obligaciones_apertura ORDER BY codigo ASC;`,
    args: []
  });

  const fondosFisicos = [];
  const cuentasDigitales = [];
  let totalFisicosCents = 0;
  let totalDigitalesCents = 0;
  let totalActualFisicosCents = 0;
  let totalActualDigitalesCents = 0;
  let conteoAbiertos = 0;
  let conteoPendientes = 0;

  for (const row of resFondos.rows) {
    const cod = String(row.codigo);
    let tieneMovs = false;
    try {
      const mRes = await client.execute({
        sql: "SELECT count(*) as cnt FROM tesoreria_movimientos WHERE fund_id = ?;",
        args: [Number(row.id)],
      });
      tieneMovs = Number(mRes.rows[0]?.cnt || 0) > 0;
    } catch {}
    const sInit = Number(row.saldo_inicial_cents ?? 0);
    const sAct = Number(row.saldo_centavos ?? 0);
    const rawConf = String(row.estado_configuracion || "");
    const isOpen = (rawConf === "CONFIGURADO" || (sInit > 0 && row.saldo_inicial_configurado_en));
    const estadoApertura = isOpen ? "OPENED" : "PENDING_OPENING";
    if (estadoApertura === "OPENED") {
      conteoAbiertos++;
    } else {
      conteoPendientes++;
    }
    const subestado = (estadoApertura === "OPENED")
      ? "CONFIRMADO"
      : (tieneMovs ? "MOVIMIENTOS_POSTERIORES_REGISTRADOS" : "SIN_MOVIMIENTOS");

    const item = {
      codigo: cod,
      nombre: String(row.nombre),
      categoria: ["1110", "1120", "1130", "1140", "1150", "1160"].includes(cod) ? "FONDO_FISICO" : "CUENTA_DIGITAL",
      saldo_inicial_cents: sInit,
      saldo_actual_cents: sAct,
      saldo_inicial_formateado: formatMoneyWorker(sInit),
      saldo_actual_formateado: formatMoneyWorker(sAct),
      estado_apertura: estadoApertura,
      subestado_apertura: subestado,
      disponibilidad_confirmada: (estadoApertura === "OPENED"),
      configurado_en: row.saldo_inicial_configurado_en || null,
      configurado_por: row.saldo_inicial_configurado_por || null,
      estado_configuracion: row.estado_configuracion || (isOpen ? "CONFIGURADO" : "INICIAL_CERO"),
      tiene_movimientos: tieneMovs,
      puede_editar_apertura: !tieneMovs || isOpen,
      editable: !tieneMovs || isOpen,
    };
    if (item.categoria === "FONDO_FISICO") {
      fondosFisicos.push(item);
      totalFisicosCents += item.saldo_inicial_cents;
      totalActualFisicosCents += item.saldo_actual_cents;
    } else {
      cuentasDigitales.push(item);
      totalDigitalesCents += item.saldo_inicial_cents;
      totalActualDigitalesCents += item.saldo_actual_cents;
    }
  }

  const obligaciones = [];
  let totalObligacionesCents = 0;
  let totalActualObligacionesCents = 0;
  for (const row of resOblig.rows) {
    const cod = String(row.codigo);
    const sInit = Number(row.saldo_inicial_cents ?? 0);
    let tieneMovs = false;
    let sAct = sInit;
    if (cod === "DAVID") {
      try {
        const dRes = await client.execute("SELECT saldo_deuda_resultante_cents FROM tesoreria_cuenta_corriente_david ORDER BY id DESC LIMIT 1;");
        if (dRes.rows.length > 0) {
          tieneMovs = true;
          sAct = Number(dRes.rows[0].saldo_deuda_resultante_cents);
        }
      } catch {}
    } else if (cod === "PREVENTISTAS") {
      try {
        const pRes = await client.execute("SELECT count(*) as cnt, COALESCE(SUM(saldo_pendiente_cents), 0) as pend FROM tesoreria_anticipos_preventistas;");
        if (Number(pRes.rows[0]?.cnt || 0) > 0) {
          tieneMovs = true;
          sAct = sInit + Number(pRes.rows[0]?.pend || 0);
        }
      } catch {}
    }
    const rawConf = String(row.estado_configuracion || "");
    const isOpen = (rawConf === "CONFIGURADO" || (sInit > 0 && row.configurado_en));
    const estadoApertura = isOpen ? "OPENED" : "PENDING_OPENING";

    obligaciones.push({
      codigo: cod,
      nombre: String(row.nombre),
      categoria: "OBLIGACION",
      saldo_inicial_cents: sInit,
      saldo_actual_cents: sAct,
      saldo_inicial_formateado: formatMoneyWorker(sInit),
      saldo_actual_formateado: formatMoneyWorker(sAct),
      estado_apertura: estadoApertura,
      disponibilidad_confirmada: (estadoApertura === "OPENED"),
      configurado_en: row.configurado_en || null,
      configurado_por: row.configurado_por || null,
      estado_configuracion: row.estado_configuracion || (isOpen ? "CONFIGURADO" : "INICIAL_CERO"),
      tiene_movimientos: tieneMovs,
      puede_editar_apertura: !tieneMovs || isOpen,
      editable: !tieneMovs || isOpen,
    });
    totalObligacionesCents += sInit;
    totalActualObligacionesCents += sAct;
  }

  const aperturaCompleta = (conteoPendientes === 0);

  return {
    fondos_fisicos: fondosFisicos,
    cuentas_digitales: cuentasDigitales,
    obligaciones,
    total_fondos_fisicos_cents: totalFisicosCents,
    total_cuentas_digitales_cents: totalDigitalesCents,
    total_obligaciones_cents: totalObligacionesCents,
    total_actual_fondos_fisicos_cents: totalActualFisicosCents,
    total_actual_cuentas_digitales_cents: totalActualDigitalesCents,
    total_actual_obligaciones_cents: totalActualObligacionesCents,
    conteo_abiertos: conteoAbiertos,
    conteo_pendientes: conteoPendientes,
    apertura_completa: aperturaCompleta,
    estado_general_apertura: aperturaCompleta ? "COMPLETO" : "DIFERIDO_PENDIENTE",
  };
}

export async function modificarSaldoInicialWorker(client, { codigo, saldo_nuevo_cents, usuario, motivo, referencia_autorizacion = null }) {
  if (!usuario || typeof usuario !== "string" || !usuario.trim()) {
    throw new Error("INVALID_INPUT: El usuario responsable es obligatorio.");
  }
  if (!motivo || typeof motivo !== "string" || motivo.trim().length < 3) {
    throw new Error("INVALID_INPUT: El motivo de modificación de saldo inicial es obligatorio (mínimo 3 caracteres).");
  }
  if (!Number.isInteger(saldo_nuevo_cents) || saldo_nuevo_cents < 0) {
    throw new Error("INVALID_INPUT: El saldo nuevo debe ser un número entero mayor o igual a 0 centavos.");
  }

  const cod = String(codigo).trim().toUpperCase();

  // 1. Verificar si es un fondo
  const resFondo = await client.execute({
    sql: "SELECT id, codigo, nombre, saldo_centavos, saldo_inicial_cents FROM tesoreria_fondos WHERE codigo = ?;",
    args: [cod]
  });

  if (resFondo.rows.length > 0) {
    const f = resFondo.rows[0];
    const movCount = await client.execute({
      sql: "SELECT count(*) as cnt FROM tesoreria_movimientos WHERE fund_id = ?;",
      args: [Number(f.id)]
    });
    if (movCount.rows.length > 0 && Number(movCount.rows[0].cnt) > 0) {
      throw new Error(`CONFLICT: El fondo ${cod} ya posee movimientos registrados. No se puede alterar retroactivamente el saldo inicial sin un procedimiento de regularización auditado.`);
    }

    const saldoAnterior = Number(f.saldo_inicial_cents ?? 0);
    const cat = ["1110", "1120", "1130", "1140", "1150", "1160"].includes(cod) ? "FONDO_FISICO" : "CUENTA_DIGITAL";

    await client.batch([
      {
        sql: `UPDATE tesoreria_fondos
              SET saldo_inicial_cents = ?,
                  saldo_centavos = ?,
                  saldo_inicial_configurado_en = datetime('now'),
                  saldo_inicial_configurado_por = ?,
                  estado_configuracion = 'CONFIGURADO',
                  updated_at = datetime('now'),
                  actualizado_por = ?
              WHERE codigo = ?;`,
        args: [saldo_nuevo_cents, saldo_nuevo_cents, usuario, usuario, cod]
      },
      {
        sql: `INSERT INTO tesoreria_saldos_iniciales_auditoria (
                item_codigo, item_nombre, categoria, saldo_anterior_cents, saldo_nuevo_cents,
                fecha_hora, usuario_responsable, motivo, referencia_autorizacion, es_apertura_inicial
              ) VALUES (?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, 0);`,
        args: [cod, String(f.nombre), cat, saldoAnterior, saldo_nuevo_cents, usuario, motivo.trim(), referencia_autorizacion ? String(referencia_autorizacion).trim() : null]
      }
    ], "write");

    return {
      status: "SUCCESS",
      item_codigo: cod,
      item_nombre: String(f.nombre),
      categoria: cat,
      saldo_anterior_cents: saldoAnterior,
      saldo_nuevo_cents,
      saldo_anterior_formateado: formatMoneyWorker(saldoAnterior),
      saldo_nuevo_formateado: formatMoneyWorker(saldo_nuevo_cents),
      usuario_responsable: usuario,
      motivo: motivo.trim(),
      referencia_autorizacion: referencia_autorizacion || null,
      fecha_hora: new Date().toISOString()
    };
  }

  // 2. Verificar si es una obligación (soporta tanto DAVID como OBL_DAVID)
  const codOblig = cod.startsWith("OBL_") ? cod.slice(4) : cod;
  const resOblig = await client.execute({
    sql: "SELECT codigo, nombre, descripcion, saldo_inicial_cents FROM tesoreria_obligaciones_apertura WHERE codigo IN (?, ?);",
    args: [cod, codOblig]
  });

  if (resOblig.rows.length > 0) {
    const ob = resOblig.rows[0];
    const dbCod = String(ob.codigo);
    if (dbCod === "DAVID" || dbCod === "OBL_DAVID") {
      const movDavid = await client.execute("SELECT count(*) as cnt FROM tesoreria_cuenta_corriente_david;");
      if (movDavid.rows.length > 0 && Number(movDavid.rows[0].cnt) > 0) {
        throw new Error("CONFLICT: La cuenta corriente de David ya posee movimientos registrados. Debe utilizar el procedimiento de regularización/reconocimiento formal.");
      }
    }

    const saldoAnterior = Number(ob.saldo_inicial_cents ?? 0);

    await client.batch([
      {
        sql: `UPDATE tesoreria_obligaciones_apertura
              SET saldo_inicial_cents = ?,
                  configurado_en = datetime('now'),
                  configurado_por = ?,
                  estado_configuracion = 'CONFIGURADO'
              WHERE codigo = ?;`,
        args: [saldo_nuevo_cents, usuario, dbCod]
      },
      {
        sql: `INSERT INTO tesoreria_saldos_iniciales_auditoria (
                item_codigo, item_nombre, categoria, saldo_anterior_cents, saldo_nuevo_cents,
                fecha_hora, usuario_responsable, motivo, referencia_autorizacion, es_apertura_inicial
              ) VALUES (?, ?, 'OBLIGACION', ?, ?, datetime('now'), ?, ?, ?, 0);`,
        args: [cod, String(ob.nombre), saldoAnterior, saldo_nuevo_cents, usuario, motivo.trim(), referencia_autorizacion ? String(referencia_autorizacion).trim() : null]
      }
    ], "write");

    return {
      status: "SUCCESS",
      item_codigo: cod,
      item_nombre: String(ob.nombre),
      categoria: "OBLIGACION",
      saldo_anterior_cents: saldoAnterior,
      saldo_nuevo_cents,
      saldo_anterior_formateado: formatMoneyWorker(saldoAnterior),
      saldo_nuevo_formateado: formatMoneyWorker(saldo_nuevo_cents),
      usuario_responsable: usuario,
      motivo: motivo.trim(),
      referencia_autorizacion: referencia_autorizacion || null,
      fecha_hora: new Date().toISOString()
    };
  }

  throw new Error(`NOT_FOUND: Código '${cod}' no reconocido como fondo de tesorería ni obligación configurable.`);
}

export async function obtenerHistorialAperturasWorker(client) {
  const res = await client.execute(
    "SELECT * FROM tesoreria_saldos_iniciales_auditoria ORDER BY fecha_hora DESC, id DESC;"
  );
  return res.rows.map(r => {
    const sAnt = Number(r.saldo_anterior_cents);
    const sNvo = Number(r.saldo_nuevo_cents);
    return {
      id: Number(r.id),
      item_codigo: String(r.item_codigo),
      item_nombre: String(r.item_nombre),
      categoria: String(r.categoria),
      saldo_anterior_cents: sAnt,
      saldo_nuevo_cents: sNvo,
      saldo_anterior_formateado: formatMoneyWorker(sAnt),
      saldo_nuevo_formateado: formatMoneyWorker(sNvo),
      fecha_hora: String(r.fecha_hora),
      usuario_responsable: String(r.usuario_responsable),
      motivo: String(r.motivo),
      referencia_autorizacion: r.referencia_autorizacion ? String(r.referencia_autorizacion) : null,
      jornada_id: r.jornada_id ? Number(r.jornada_id) : null,
      es_apertura_inicial: Boolean(r.es_apertura_inicial)
    };
  });
}

export async function obtenerFondosTesoreriaWorker(client) {
  const res = await client.execute(
    "SELECT id, codigo, nombre, naturaleza, titularidad, moneda, estado, saldo_centavos, permite_sobregiro, version, saldo_inicial_cents, estado_configuracion FROM tesoreria_fondos ORDER BY codigo ASC;"
  );
  return res.rows.map(r => ({
    id: Number(r.id),
    codigo: String(r.codigo),
    nombre: String(r.nombre),
    naturaleza: String(r.naturaleza),
    titularidad: String(r.titularidad),
    moneda: String(r.moneda),
    estado: String(r.estado),
    saldo_centavos: Number(r.saldo_centavos),
    permite_sobregiro: Number(r.permite_sobregiro),
    version: Number(r.version),
    saldo_inicial_cents: Number(r.saldo_inicial_cents ?? 0),
    estado_configuracion: String(r.estado_configuracion || "INICIAL_CERO")
  }));
}

export async function obtenerResumenTesoreriaWorker(client) {
  const fondos = await obtenerFondosTesoreriaWorker(client);
  const fisica = fondos.filter(f => ["1110", "1120", "1130", "1140", "1150", "1160"].includes(f.codigo));
  const digital = fondos.filter(f => ["1210", "1220", "1230", "1310"].includes(f.codigo));

  const totalFisicoCents = fisica.reduce((acc, f) => acc + f.saldo_centavos, 0);
  const totalDigitalCents = digital.reduce((acc, f) => acc + f.saldo_centavos, 0);

  return {
    total_efectivo_fisico_cents: totalFisicoCents,
    total_cuentas_digitales_cents: totalDigitalCents,
    total_disponible_cents: totalFisicoCents + totalDigitalCents,
    fondos_count: fondos.length,
    fondos
  };
}

export async function obtenerCCDavidWorker(client) {
  const obRes = await client.execute({
    sql: "SELECT saldo_inicial_cents FROM tesoreria_obligaciones_apertura WHERE codigo = 'DAVID';",
    args: []
  });
  const saldoInicialDavid = obRes.rows.length > 0 ? Number(obRes.rows[0].saldo_inicial_cents ?? 0) : 0;

  let movimientos = [];
  try {
    const movRes = await client.execute("SELECT * FROM tesoreria_cuenta_corriente_david ORDER BY creado_en_utc DESC;");
    movimientos = movRes.rows.map(r => ({
      id: Number(r.id),
      idempotency_key: String(r.idempotency_key),
      tipo_operacion: String(r.tipo_operacion),
      monto_cents: Number(r.monto_cents),
      saldo_deuda_resultante_cents: Number(r.saldo_deuda_resultante_cents),
      creado_en_utc: String(r.creado_en_utc),
      actor: String(r.actor),
      motivo: String(r.motivo)
    }));
  } catch {}

  const deudaActual = movimientos.length > 0 ? movimientos[0].saldo_deuda_resultante_cents : saldoInicialDavid;

  return {
    obligacion_pendiente_cents: deudaActual,
    saldo_inicial_cents: saldoInicialDavid,
    total_movimientos: movimientos.length,
    movimientos
  };
}

export async function obtenerPreventistasResumenWorker(client) {
  let anticipos = [];
  try {
    const antRes = await client.execute("SELECT * FROM tesoreria_anticipos_preventistas ORDER BY creado_en_utc DESC;");
    anticipos = antRes.rows.map(r => ({
      id: String(r.id),
      proveedor: String(r.proveedor),
      monto_original_cents: Number(r.monto_original_cents),
      motivo: String(r.motivo),
      creado_por: String(r.creado_por),
      creado_en_utc: String(r.creado_en_utc)
    }));
  } catch {}

  return {
    total_anticipos: anticipos.length,
    anticipos
  };
}
