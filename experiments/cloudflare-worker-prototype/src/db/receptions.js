/**
 * Módulo de Recepción de Mercadería para Cloudflare Workers + Turso (libSQL).
 * Paridad 100% con db/receptions.py y api/routers/receptions.py (Migración 018):
 * - Lectura multimodal multiparte en memoria vía Gemini 2.5 Flash REST API (Structured Outputs).
 * - Resolución de preventista por proveedor_aliases (CUIT -> razón social -> palabras clave).
 * - Memoria por preventista de códigos/divisores/combos (producto_proveedor_codigos).
 * - Prorrateo exacto al centavo excluyendo líneas informativas en $0.
 * - Guardado atómico en un único client.batch(..., "write") + sincronización Mig 015/016/017.
 */

import {
  obtenerProductoDetalle,
  normalizarFechaIsoJujuy,
} from "./adapter.js";

export const PROVEEDOR_SIN_BOLETA = "Vendedor Ambulante";
const MAX_FILES_PER_EXTRACT = 6;
const MAX_FILE_SIZE_BYTES = 12 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
export const GEMINI_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_FLASH_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
];
export const GEMINI_RETRYABLE_STATUS_CODES = new Set([404, 429, 500, 502, 503, 504]);
const GEMINI_SAME_MODEL_RETRY_STATUS_CODES = new Set([429, 503]);
const GEMINI_ATTEMPT_TIMEOUT_MS = 30000;
const GEMINI_RETRY_BACKOFF_MS = 1500;
const GEMINI_API_URL = `${GEMINI_API_BASE}/${GEMINI_MODEL}:generateContent`;

const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    emisor_razon_social: { type: "STRING", nullable: true },
    emisor_cuit: { type: "STRING", nullable: true },
    tipo_comprobante: { type: "STRING", nullable: true },
    numero_comprobante: { type: "STRING", nullable: true },
    condicion_pago: { type: "STRING", nullable: true },
    subtotal_items: { type: "NUMBER" },
    impuestos_percepciones: { type: "NUMBER" },
    total_final: { type: "NUMBER" },
    observaciones_extraccion: { type: "STRING", nullable: true },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          codigo_proveedor: { type: "STRING", nullable: true },
          descripcion: { type: "STRING" },
          cantidad: { type: "NUMBER" },
          importe_linea: { type: "NUMBER" },
          es_informativo_cero: { type: "BOOLEAN" },
        },
        required: ["descripcion", "cantidad", "importe_linea", "es_informativo_cero"],
      },
    },
  },
  required: ["subtotal_items", "impuestos_percepciones", "total_final", "items"],
};

const GEMINI_EXTRACTION_PROMPT = `Sos un experto en lectura contable de facturas, remitos y presupuestos mayoristas de Argentina (kiosco/drugstore).
Analizá todas las hojas/imágenes adjuntas en orden: pertenecen a UN MISMO comprobante de compra multiparte.

REGLAS ESTRICTAS:
1. Unificación multiparte: combiná cabecera, renglones de todas las hojas y pie con el total final. Si dos fotos se solapan parcialmente en el medio, NO dupliques renglones repetidos por solapamiento.
2. Emisor: extraé emisor_razon_social y emisor_cuit del PROVEEDOR/EMISOR (arriba), NUNCA del comprador/cliente. emisor_cuit debe contener solo dígitos (11 dígitos sin guiones).
3. Formatos numéricos mixtos de Argentina: distinguí separadores de miles vs decimales (ej. 3,916.990 = 3916.99; 4.502,59 = 4502.59; 48.918,07 = 48918.07). Devolvé números JSON estándar con punto decimal.
4. Factura A (ej. 2 G SRL): los renglones muestran importes netos sin IVA (importe_linea) y el IVA figura al pie en impuestos_percepciones, sumando a total_final.
5. Factura B / Remitos con percepciones (ej. Salta Refrescos S.A.): los renglones traen su subtotal (importe_linea) y las percepciones DGR/IIBB figuran al pie en impuestos_percepciones, sumando a total_final.
6. Líneas informativas en $0 (ej. PEDIDO AC DIGITAL): incluilas con importe_linea: 0 y es_informativo_cero: true. Para ítems reales con importe > 0, es_informativo_cero: false.
7. cantidad: cantidad facturada del renglón (bultos, packs o unidades según figure en la boleta; default 1 si no está clara).
8. total_final: el importe TOTAL FINAL REAL a pagar del pie del comprobante.
Devolvé exclusivamente el JSON conforme al esquema.`;

function round2(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(2));
}

function normalizarMontoOpt(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "string" && !val.trim()) return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return round2(num);
}

function validarParCostosRec(costoNormalRaw, costoPromoRaw) {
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
  const costoNormal = round2(cnNum);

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
    const cpRounded = round2(cpNum);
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

  return {
    costoNormal,
    costoPromo,
    costo: costoPromo !== null ? costoPromo : costoNormal,
  };
}

function huboCambioCostosRec(cnAnt, cpAnt, cAnt, cnNuev, cpNuev, cNuev) {
  if (Math.abs(Number(cnAnt || 0) - Number(cnNuev || 0)) > 1e-6) return true;
  if (Math.abs(Number(cAnt || 0) - Number(cNuev || 0)) > 1e-6) return true;
  const antNull = cpAnt === null || cpAnt === undefined;
  const nuevNull = cpNuev === null || cpNuev === undefined;
  if (antNull !== nuevNull) return true;
  if (!antNull && !nuevNull && Math.abs(Number(cpAnt) - Number(cpNuev)) > 1e-6) return true;
  return false;
}

export function normalizarCuitWorker(cuit) {
  if (!cuit) return null;
  const digits = String(cuit).replace(/\D/g, "");
  return digits ? digits : null;
}

export function normalizarDescripcionWorker(desc) {
  return String(desc || "").trim().replace(/\s+/g, " ").toUpperCase();
}

function sinAcentosUpper(texto) {
  if (!texto) return "";
  return String(texto)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function limpiarCodigoProveedor(codigo) {
  if (codigo === null || codigo === undefined) return null;
  const s = String(codigo).trim();
  return s ? s : null;
}

export function normalizarFechaRecepcionWorker(valor) {
  if (valor === null || valor === undefined || !String(valor).trim()) {
    return normalizarFechaIsoJujuy(null);
  }
  const s = String(valor).trim().split(" ")[0];
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d) {
      return s;
    }
    throw new Error(`INVALID_INPUT: Fecha de recepción inválida: '${valor}'.`);
  }
  const mAr = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mAr) {
    const d = Number(mAr[1]);
    const m = Number(mAr[2]);
    const y = Number(mAr[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d) {
      const pad = (n) => String(n).padStart(2, "0");
      return `${y}-${pad(m)}-${pad(d)}`;
    }
    throw new Error(`INVALID_INPUT: Fecha de recepción inválida: '${valor}'.`);
  }
  throw new Error(`INVALID_INPUT: Formato de fecha_recepcion inválido: '${valor}'. Use YYYY-MM-DD.`);
}

export function calcularProrrateoItemsWorker(items, totalFinal = null) {
  const preparados = [];
  const activosIndices = [];

  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx];
    const it = { ...raw };
    const impIn = raw.importe_linea_raw !== undefined && raw.importe_linea_raw !== null
      ? raw.importe_linea_raw
      : (raw.importe_linea ?? 0);
    let impVal = round2(impIn);
    if (impVal < 0) impVal = 0;

    const esInfoCero = Boolean(raw.es_informativo_cero) || impVal <= 0;
    const incluido = raw.incluido !== undefined && raw.incluido !== null ? Boolean(raw.incluido) : !esInfoCero;
    let cant = Number(raw.cantidad || 1);
    if (!Number.isFinite(cant) || cant <= 0) cant = 1;
    let bulto = Number(raw.unidades_por_bulto || 1);
    if (!Number.isFinite(bulto) || bulto <= 0) bulto = 1;

    it.importe_linea_raw = impVal;
    it.es_informativo_cero = Boolean(raw.es_informativo_cero);
    it.incluido = incluido;
    it.cantidad = cant;
    it.unidades_por_bulto = bulto;
    it.importe_prorrateado = 0;
    it.costo_unitario_final = 0;

    preparados.push(it);
    if (incluido && impVal > 0) {
      activosIndices.push(idx);
    }
  }

  const rawCentsMap = new Map();
  let sumRawCents = 0;
  for (const idx of activosIndices) {
    const rc = Math.round(preparados[idx].importe_linea_raw * 100);
    rawCentsMap.set(idx, rc);
    sumRawCents += rc;
  }
  const sumaSubtotalesActivos = round2(sumRawCents / 100);
  const totalFinalEfectivo =
    totalFinal !== null && totalFinal !== undefined && Number(totalFinal) > 0
      ? round2(Number(totalFinal))
      : sumaSubtotalesActivos;
  const totalCents = Math.round(totalFinalEfectivo * 100);

  let factorProrrateo = 1;
  let diferenciaProrrateo = 0;
  let porcentajeProrrateo = 0;

  if (activosIndices.length > 0 && sumRawCents > 0 && totalCents > 0) {
    const proCentsMap = new Map();
    let sumProCents = 0;
    for (const idx of activosIndices) {
      const pc = Math.round((totalCents * rawCentsMap.get(idx)) / sumRawCents);
      proCentsMap.set(idx, pc);
      sumProCents += pc;
    }

    const diffCents = totalCents - sumProCents;
    if (diffCents !== 0) {
      let maxIdx = activosIndices[0];
      let maxVal = rawCentsMap.get(maxIdx);
      for (const idx of activosIndices) {
        const val = rawCentsMap.get(idx);
        if (val > maxVal) {
          maxVal = val;
          maxIdx = idx;
        }
      }
      proCentsMap.set(maxIdx, proCentsMap.get(maxIdx) + diffCents);
    }

    for (const idx of activosIndices) {
      const impProrr = round2(proCentsMap.get(idx) / 100);
      const divisor = preparados[idx].cantidad * preparados[idx].unidades_por_bulto;
      const costoUnit = divisor > 0 ? round2(impProrr / divisor) : 0;
      preparados[idx].importe_prorrateado = impProrr;
      preparados[idx].costo_unitario_final = costoUnit;
    }

    factorProrrateo = Number((totalFinalEfectivo / sumaSubtotalesActivos).toFixed(6));
    diferenciaProrrateo = round2(totalFinalEfectivo - sumaSubtotalesActivos);
    porcentajeProrrateo = round2((diferenciaProrrateo / sumaSubtotalesActivos) * 100);
  }

  return {
    items: preparados,
    suma_subtotales_activos: sumaSubtotalesActivos,
    total_final_efectivo: totalFinalEfectivo,
    factor_prorrateo: factorProrrateo,
    diferencia_prorrateo: diferenciaProrrateo,
    porcentaje_prorrateo: porcentajeProrrateo,
  };
}

function validarArchivosExtraccionWorker(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("INVALID_INPUT: Debe adjuntar al menos 1 archivo (imagen o PDF) para analizar.");
  }
  if (files.length > MAX_FILES_PER_EXTRACT) {
    throw new Error(
      `INVALID_INPUT: Se permiten como máximo ${MAX_FILES_PER_EXTRACT} páginas/archivos por extracción.`
    );
  }

  const limpios = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i] || {};
    let mime = String(f.mime_type || "").trim().toLowerCase();
    let b64 = String(f.data_base64 || "").trim();

    if (b64.startsWith("data:") && b64.includes(",")) {
      const commaIdx = b64.indexOf(",");
      const header = b64.slice(0, commaIdx);
      const payload = b64.slice(commaIdx + 1).trim();
      if (!mime) {
        const m = header.match(/^data:([^;]+);base64$/i);
        if (m) mime = m[1].trim().toLowerCase();
      }
      b64 = payload;
    }

    if (mime === "image/jpg") mime = "image/jpeg";
    if (!ALLOWED_MIME_TYPES.has(mime)) {
      throw new Error(
        `INVALID_INPUT: Archivo #${i + 1}: tipo MIME no soportado ('${mime}'). Use JPG, PNG, WEBP o PDF.`
      );
    }
    if (!b64) {
      throw new Error(`INVALID_INPUT: Archivo #${i + 1}: contenido base64 vacío.`);
    }
    // Validación básica de base64 y tamaño en memoria
    const cleanB64 = b64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64) || cleanB64.length % 4 !== 0) {
      throw new Error(`INVALID_INPUT: Archivo #${i + 1}: contenido base64 inválido.`);
    }
    const approxBytes = Math.floor((cleanB64.length * 3) / 4);
    if (approxBytes === 0) {
      throw new Error(`INVALID_INPUT: Archivo #${i + 1}: archivo vacío.`);
    }
    if (approxBytes > MAX_FILE_SIZE_BYTES) {
      throw new Error(`INVALID_INPUT: Archivo #${i + 1}: supera el límite máximo permitido de 12 MB.`);
    }

    limpios.push({ mime_type: mime, data_base64: cleanB64 });
  }
  return limpios;
}

function sanitizarMensajeGeminiWorker(texto, apiKey) {
  if (!texto) return "";
  let limpio = String(texto);
  if (apiKey && String(apiKey).trim()) {
    limpio = limpio.split(String(apiKey).trim()).join("[REDACTED]");
  }
  limpio = limpio.replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED]");
  limpio = limpio.replace(/\s+/g, " ").trim();
  return limpio.slice(0, 600);
}

function esErrorApiKeyGoogleWorker(detalle) {
  return /API_KEY_INVALID|API key not valid|API key invalid/i.test(String(detalle || ""));
}

function formatearErrorGoogleObjWorker(errObj) {
  let msg = String(errObj.message || errObj.status || "").trim();
  if (errObj.details && (!Array.isArray(errObj.details) || errObj.details.length > 0)) {
    try {
      const detStr = JSON.stringify(errObj.details);
      if (detStr && detStr !== "{}" && detStr !== "[]") {
        msg = msg ? `${msg} | details=${detStr}` : `details=${detStr}`;
      }
    } catch {
      // ignorar fallo de serialización
    }
  }
  return msg;
}

async function extraerMensajeErrorGoogleWorker(resp, apiKey) {
  let msg = "";
  try {
    const raw = await resp.text();
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const errObj = parsed.error;
          if (errObj && typeof errObj === "object") {
            msg = formatearErrorGoogleObjWorker(errObj);
          } else if (typeof errObj === "string") {
            msg = errObj;
          }
        } else if (Array.isArray(parsed) && parsed[0]?.error) {
          msg = formatearErrorGoogleObjWorker(parsed[0].error);
        }
      } catch {
        if (!raw.trimStart().startsWith("<")) {
          msg = raw.slice(0, 300);
        }
      }
    }
  } catch {
    msg = "";
  }
  return sanitizarMensajeGeminiWorker(msg, apiKey);
}

function construirCadenaModelosGeminiWorker(preferredModel) {
  const candidatos = [];
  let pref = String(preferredModel || "").trim();
  if (pref.startsWith("models/")) {
    pref = pref.slice("models/".length).trim();
  }
  if (pref) candidatos.push(pref);
  for (const m of GEMINI_FLASH_MODELS) {
    if (!candidatos.includes(m)) candidatos.push(m);
  }
  return candidatos;
}

export async function llamarGeminiExtraccionWorker(
  files,
  apiKey,
  fetchFn = globalThis.fetch,
  options = {}
) {
  const parts = files.map((f) => ({
    inlineData: {
      mimeType: f.mime_type,
      data: f.data_base64,
    },
  }));
  parts.push({ text: GEMINI_EXTRACTION_PROMPT });

  const retryDelayMs =
    options?.retryDelayMs !== undefined && options?.retryDelayMs !== null
      ? Math.max(0, Number(options.retryDelayMs))
      : GEMINI_RETRY_BACKOFF_MS;

  const modelos = construirCadenaModelosGeminiWorker(options?.preferredModel);
  const intentosFallidos = [];
  let ultimoDetalleTransitorio = "";
  let resp = null;

  for (const modelo of modelos) {
    const url = `${GEMINI_API_BASE}/${modelo}:generateContent`;
    let usarSchema = true;
    let intentos503o429 = 0;
    let exitoModelo = false;

    while (true) {
      const genConfig = {
        responseMimeType: "application/json",
      };
      if (usarSchema) {
        genConfig.responseSchema = GEMINI_RESPONSE_SCHEMA;
      }

      const body = {
        contents: [{ role: "user", parts }],
        generationConfig: genConfig,
      };

      let currentResp;
      try {
        const fetchInit = {
          method: "POST",
          headers: {
            "x-goog-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        };
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
          fetchInit.signal = AbortSignal.timeout(GEMINI_ATTEMPT_TIMEOUT_MS);
        }
        currentResp = await fetchFn(url, fetchInit);
      } catch (err) {
        const errName = String(err?.name || "");
        const errMsg = String(err?.message || err || "");
        const isTimeout =
          errName === "TimeoutError" ||
          errName === "AbortError" ||
          /timeout|timed out/i.test(errMsg);
        if (isTimeout) {
          intentosFallidos.push(`${modelo} (timeout)`);
          ultimoDetalleTransitorio = "Tiempo de espera agotado al conectar con Gemini API";
          break;
        }
        const errRed = sanitizarMensajeGeminiWorker(errMsg, apiKey);
        throw new Error(`GEMINI_UPSTREAM_ERROR: Error de red al invocar Gemini API: ${errRed}`);
      }

      if (currentResp.status === 400) {
        const det400 = await extraerMensajeErrorGoogleWorker(currentResp, apiKey);
        if (usarSchema && !esErrorApiKeyGoogleWorker(det400)) {
          usarSchema = false;
          continue;
        }
        const sufijo400 = det400 ? `: ${det400}` : ".";
        throw new Error(
          `GEMINI_UPSTREAM_ERROR: Gemini API (${modelo}) devolvió error HTTP 400${sufijo400}`
        );
      }

      if (GEMINI_SAME_MODEL_RETRY_STATUS_CODES.has(currentResp.status)) {
        const detSat = await extraerMensajeErrorGoogleWorker(currentResp, apiKey);
        if (detSat) ultimoDetalleTransitorio = detSat;
        intentos503o429 += 1;
        if (intentos503o429 < 2) {
          if (retryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          }
          continue;
        }
        intentosFallidos.push(`${modelo} [HTTP ${currentResp.status} x2]`);
        break;
      }

      if (GEMINI_RETRYABLE_STATUS_CODES.has(currentResp.status)) {
        const detRetry = await extraerMensajeErrorGoogleWorker(currentResp, apiKey);
        intentosFallidos.push(`${modelo} [HTTP ${currentResp.status}]`);
        if (detRetry) ultimoDetalleTransitorio = detRetry;
        break;
      }

      if (!currentResp.ok) {
        const detErr = await extraerMensajeErrorGoogleWorker(currentResp, apiKey);
        const sufijo = detErr ? `: ${detErr}` : ".";
        throw new Error(
          `GEMINI_UPSTREAM_ERROR: Gemini API (${modelo}) devolvió error HTTP ${currentResp.status}${sufijo}`
        );
      }

      resp = currentResp;
      exitoModelo = true;
      break;
    }

    if (exitoModelo) {
      break;
    }
  }

  if (!resp) {
    const sufijoTransitorio = ultimoDetalleTransitorio ? `: ${ultimoDetalleTransitorio}` : ".";
    throw new Error(
      `GEMINI_UPSTREAM_ERROR: Gemini API no disponible tras probar modelos de respaldo (${intentosFallidos.join(", ")})${sufijoTransitorio}`
    );
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error("GEMINI_UPSTREAM_ERROR: Respuesta no JSON desde Gemini API.");
  }

  const partsOut = data?.candidates?.[0]?.content?.parts || [];
  const nonThoughtTexts = partsOut
    .filter((p) => p && typeof p === "object" && p.text && !p.thought)
    .map((p) => String(p.text));
  const rawText =
    nonThoughtTexts.length > 0
      ? nonThoughtTexts[nonThoughtTexts.length - 1]
      : partsOut?.[0]?.text;
  if (!rawText) {
    throw new Error("GEMINI_UPSTREAM_ERROR: Respuesta inesperada de Gemini API sin contenido estructurado.");
  }

  let cleaned = String(rawText).trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error("GEMINI_UPSTREAM_ERROR: Gemini devolvió un JSON inválido.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("GEMINI_UPSTREAM_ERROR: El resultado estructurado de Gemini debe ser un objeto JSON.");
  }
  return parsed;
}

async function verificarTablasRecepcionWorker(client) {
  const rs = await client.execute({
    sql: `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('proveedor_aliases', 'producto_proveedor_codigos', 'compras_recepciones', 'compras_recepciones_items');`,
    args: [],
  });
  const set = new Set(rs.rows.map((r) => String(r.name)));
  const faltantes = [
    "proveedor_aliases",
    "producto_proveedor_codigos",
    "compras_recepciones",
    "compras_recepciones_items",
  ].filter((t) => !set.has(t));
  if (faltantes.length > 0) {
    throw new Error(
      `SCHEMA_NOT_READY: Faltan tablas de Recepción de Mercadería (${faltantes.join(", ")}). Aplique migración 018.`
    );
  }
}

async function resolverPreventistaAliasWorker(client, emisorCuit, emisorRs, obsExt, items) {
  const cuitLimpio = normalizarCuitWorker(emisorCuit);
  const rsNorm = sinAcentosUpper(emisorRs);
  const rs = await client.execute(
    "SELECT preventista_real, cuit, razon_social_patron, palabras_clave FROM proveedor_aliases ORDER BY id ASC;"
  );
  const aliases = rs.rows;

  if (cuitLimpio) {
    for (const row of aliases) {
      const aCuit = normalizarCuitWorker(row.cuit);
      if (aCuit && aCuit === cuitLimpio) {
        return { preventista: String(row.preventista_real).trim(), criterio: "cuit" };
      }
    }
  }

  if (rsNorm) {
    for (const row of aliases) {
      const patron = sinAcentosUpper(row.razon_social_patron);
      if (patron && rsNorm.includes(patron)) {
        return { preventista: String(row.preventista_real).trim(), criterio: "razon_social" };
      }
    }
  }

  const partes = [rsNorm, sinAcentosUpper(obsExt)];
  for (const it of items) {
    partes.push(sinAcentosUpper(it?.codigo_proveedor));
    partes.push(sinAcentosUpper(it?.descripcion));
  }
  const textoCompleto = partes.filter(Boolean).join(" ");

  if (textoCompleto) {
    for (const row of aliases) {
      const rawKw = String(row.palabras_clave || "").trim();
      if (!rawKw) continue;
      for (const kw of rawKw.split(",")) {
        const kwNorm = sinAcentosUpper(kw);
        if (kwNorm && textoCompleto.includes(kwNorm)) {
          return { preventista: String(row.preventista_real).trim(), criterio: "palabras_clave" };
        }
      }
    }
  }

  return { preventista: String(emisorRs || "").trim(), criterio: null };
}

async function verificarDuplicadoWorker(client, preventista, numeroComprobante) {
  const prev = String(preventista || "").trim();
  const num = String(numeroComprobante || "").trim();
  if (!prev || !num) return { posible_duplicado: false, recepcion_duplicada_id: null };

  const rs = await client.execute({
    sql: `SELECT id FROM compras_recepciones
          WHERE LOWER(TRIM(preventista)) = LOWER(TRIM(?))
            AND LOWER(TRIM(COALESCE(numero_comprobante, ''))) = LOWER(TRIM(?))
          ORDER BY id DESC LIMIT 1;`,
    args: [prev, num],
  });
  if (rs.rows.length > 0) {
    return { posible_duplicado: true, recepcion_duplicada_id: Number(rs.rows[0].id) };
  }
  return { posible_duplicado: false, recepcion_duplicada_id: null };
}

async function cargarMemoriaCodigosWorker(client, preventista) {
  const porCodigo = new Map();
  const porCodigoSinCeros = new Map();
  const porDesc = new Map();
  if (!preventista || !preventista.trim()) {
    return { porCodigo, porCodigoSinCeros, porDesc };
  }

  const rs = await client.execute({
    sql: `SELECT id, codigo_proveedor, descripcion_normalizada, producto_id, unidades_por_bulto, desglose_json
          FROM producto_proveedor_codigos
          WHERE LOWER(TRIM(preventista)) = LOWER(TRIM(?))
          ORDER BY updated_at DESC, id DESC;`,
    args: [preventista.trim()],
  });

  for (const row of rs.rows) {
    const entry = {
      id: Number(row.id),
      codigo_proveedor: limpiarCodigoProveedor(row.codigo_proveedor),
      descripcion_normalizada: normalizarDescripcionWorker(row.descripcion_normalizada),
      producto_id: row.producto_id !== null && row.producto_id !== undefined ? Number(row.producto_id) : null,
      unidades_por_bulto: Number(row.unidades_por_bulto || 1),
      desglose_json: row.desglose_json && String(row.desglose_json).trim() ? String(row.desglose_json) : null,
    };
    if (entry.codigo_proveedor) {
      const cLow = entry.codigo_proveedor.toLowerCase();
      if (!porCodigo.has(cLow)) porCodigo.set(cLow, entry);
      const cNoZeros = cLow.replace(/^0+/, "");
      if (cNoZeros && !porCodigoSinCeros.has(cNoZeros)) porCodigoSinCeros.set(cNoZeros, entry);
    }
    if (entry.descripcion_normalizada && !porDesc.has(entry.descripcion_normalizada)) {
      porDesc.set(entry.descripcion_normalizada, entry);
    }
  }
  return { porCodigo, porCodigoSinCeros, porDesc };
}

export async function extraerComprobanteRecepcionWorker(client, body, env) {
  const archivosLimpios = validarArchivosExtraccionWorker(body?.files);

  const apiKey = String(env?.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error(
      "GEMINI_NOT_CONFIGURED: GEMINI_API_KEY no configurada en el servidor. Configurala con 'wrangler secret put GEMINI_API_KEY --env live', o utilizá Carga Manual (Sin boleta)."
    );
  }

  await verificarTablasRecepcionWorker(client);
  const fetchImpl = typeof env?.GEMINI_FETCH === "function" ? env.GEMINI_FETCH : globalThis.fetch;
  const extraido = await llamarGeminiExtraccionWorker(archivosLimpios, apiKey, fetchImpl, {
    preferredModel: env?.GEMINI_MODEL,
    retryDelayMs: env?.GEMINI_RETRY_DELAY_MS,
  });

  const emisorRs = extraido.emisor_razon_social ? String(extraido.emisor_razon_social).trim() : null;
  const emisorCuit = normalizarCuitWorker(extraido.emisor_cuit);
  const tipoComp = extraido.tipo_comprobante ? String(extraido.tipo_comprobante).trim() : null;
  const numComp = extraido.numero_comprobante ? String(extraido.numero_comprobante).trim() : null;
  const condPago = extraido.condicion_pago ? String(extraido.condicion_pago).trim() : null;
  const obsExt = extraido.observaciones_extraccion ? String(extraido.observaciones_extraccion).trim() : null;
  const rawItems = Array.isArray(extraido.items) ? extraido.items : [];

  const { preventista: preventistaSugerido, criterio: aliasCriterio } =
    await resolverPreventistaAliasWorker(client, emisorCuit, emisorRs, obsExt, rawItems);
  const { posible_duplicado, recepcion_duplicada_id } = await verificarDuplicadoWorker(
    client,
    preventistaSugerido,
    numComp
  );

  const { porCodigo, porCodigoSinCeros, porDesc } = await cargarMemoriaCodigosWorker(
    client,
    preventistaSugerido
  );

  const cacheProds = new Map();
  const getProdSnap = async (pid) => {
    if (pid === null || pid === undefined) return null;
    const n = Number(pid);
    if (cacheProds.has(n)) return cacheProds.get(n);
    const p = await obtenerProductoDetalle(client, n);
    const snap = p
      ? {
          producto_id: Number(p.id_producto),
          producto_nombre: p.nombre,
          costo_actual: p.costo,
          costo_normal_actual: p.costo_normal ?? p.costo,
          costo_promo_actual: p.costo_promo ?? null,
          precio_venta_actual: p.precio_venta,
        }
      : null;
    cacheProds.set(n, snap);
    return snap;
  };

  const itemsEnriquecidos = [];
  for (const rawIt of rawItems) {
    const cod = limpiarCodigoProveedor(rawIt?.codigo_proveedor);
    const desc = String(rawIt?.descripcion || "").trim() || "Ítem sin descripción";
    const descNorm = normalizarDescripcionWorker(desc);
    let cant = Number(rawIt?.cantidad || 1);
    if (!Number.isFinite(cant) || cant <= 0) cant = 1;
    const impLinea = round2(rawIt?.importe_linea || 0);
    const esCero = Boolean(rawIt?.es_informativo_cero) || impLinea <= 0;

    let mem = null;
    if (cod) {
      const cLow = cod.toLowerCase();
      mem = porCodigo.get(cLow) || porCodigoSinCeros.get(cLow.replace(/^0+/, "")) || null;
    }
    if (!mem && descNorm) {
      mem = porDesc.get(descNorm) || null;
    }

    let producto_id = null;
    let producto_nombre = null;
    let unidades_por_bulto = 1;
    let vinculo_memorizado = false;
    let es_desglose = false;
    let desglose_sugerido = null;
    const presentaciones_sugeridas = [];
    let costo_actual = null;
    let costo_normal_actual = null;
    let costo_promo_actual = null;
    let precio_venta_actual = null;

    if (mem) {
      let esModoPresentaciones = false;
      let rawPresMem = [];
      if (mem.desglose_json) {
        try {
          const parsedDesg = JSON.parse(mem.desglose_json);
          if (Array.isArray(parsedDesg) && parsedDesg.length > 0) {
            const hidratado = [];
            for (const sub of parsedDesg) {
              const snap = sub?.producto_id != null ? await getProdSnap(sub.producto_id) : null;
              hidratado.push({
                producto_id: snap ? snap.producto_id : null,
                producto_nombre: snap ? snap.producto_nombre : String(sub?.producto_nombre || ""),
                multiplicador_cantidad: Number(sub?.multiplicador_cantidad || 1),
                unidades_por_bulto: Number(sub?.unidades_por_bulto || 1),
                porcentaje_importe: Number(sub?.porcentaje_importe || 100 / parsedDesg.length),
                costo_actual: snap ? snap.costo_actual : null,
                costo_normal_actual: snap ? snap.costo_normal_actual : null,
                costo_promo_actual: snap ? snap.costo_promo_actual : null,
                precio_venta_actual: snap ? snap.precio_venta_actual : null,
              });
            }
            desglose_sugerido = hidratado;
            es_desglose = true;
            vinculo_memorizado = true;
            if (hidratado.length === 1 && hidratado[0].producto_id !== null) {
              producto_id = hidratado[0].producto_id;
              producto_nombre = hidratado[0].producto_nombre;
              unidades_por_bulto = hidratado[0].unidades_por_bulto;
              costo_actual = hidratado[0].costo_actual;
              costo_normal_actual = hidratado[0].costo_normal_actual;
              costo_promo_actual = hidratado[0].costo_promo_actual;
              precio_venta_actual = hidratado[0].precio_venta_actual;
            }
          } else if (
            parsedDesg &&
            typeof parsedDesg === "object" &&
            !Array.isArray(parsedDesg) &&
            parsedDesg.tipo === "presentaciones"
          ) {
            esModoPresentaciones = true;
            if (Array.isArray(parsedDesg.items)) {
              rawPresMem = parsedDesg.items.filter((x) => x && typeof x === "object");
            }
          }
        } catch {
          desglose_sugerido = null;
        }
      }

      if (!vinculo_memorizado && mem.producto_id !== null) {
        const snap = await getProdSnap(mem.producto_id);
        if (snap) {
          producto_id = snap.producto_id;
          producto_nombre = snap.producto_nombre;
          unidades_por_bulto = Number(mem.unidades_por_bulto || 1);
          costo_actual = snap.costo_actual;
          costo_normal_actual = snap.costo_normal_actual;
          costo_promo_actual = snap.costo_promo_actual;
          precio_venta_actual = snap.precio_venta_actual;
          vinculo_memorizado = true;
        }
      }

      if (esModoPresentaciones && rawPresMem.length > 0) {
        const vistosPres = new Set(producto_id !== null ? [Number(producto_id)] : []);
        for (const pMem of rawPresMem) {
          if (pMem.producto_id === null || pMem.producto_id === undefined) continue;
          const pPid = Number(pMem.producto_id);
          if (!Number.isInteger(pPid) || pPid <= 0 || vistosPres.has(pPid)) continue;
          const snapPres = await getProdSnap(pPid);
          if (!snapPres) {
            // Ignorar silenciosamente productos eliminados o inexistentes
            continue;
          }
          vistosPres.add(pPid);
          let bultoPres = Number(pMem.unidades_por_bulto || 1);
          if (!Number.isFinite(bultoPres) || bultoPres <= 0) bultoPres = 1;
          const tcPresRaw = String(pMem.tipo_costo || "normal").trim().toLowerCase();
          const tcPres = tcPresRaw === "promo" ? "promo" : "normal";
          presentaciones_sugeridas.push({
            producto_id: snapPres.producto_id,
            producto_nombre: snapPres.producto_nombre,
            unidades_por_bulto: bultoPres,
            tipo_costo: tcPres,
            costo_unitario_final: 0,
            costo_actual: snapPres.costo_actual,
            costo_normal_actual: snapPres.costo_normal_actual,
            costo_promo_actual: snapPres.costo_promo_actual,
            precio_venta_actual: snapPres.precio_venta_actual,
          });
        }
        if (presentaciones_sugeridas.length > 0) {
          vinculo_memorizado = true;
        }
      }
    }

    itemsEnriquecidos.push({
      incluido: !esCero,
      codigo_proveedor: cod,
      descripcion: desc,
      cantidad: cant,
      unidades_por_bulto,
      importe_linea_raw: impLinea,
      es_informativo_cero: esCero,
      producto_id,
      producto_nombre,
      vinculo_memorizado,
      es_desglose,
      desglose_sugerido,
      presentaciones_sugeridas,
      costo_actual,
      costo_normal_actual,
      costo_promo_actual,
      precio_venta_actual,
    });
  }

  const impuestosPercep = round2(extraido.impuestos_percepciones || 0);
  const totalFinalRaw = round2(extraido.total_final || 0);
  const prorr = calcularProrrateoItemsWorker(itemsEnriquecidos, totalFinalRaw);
  for (const itOut of prorr.items) {
    const impP = Number(itOut.importe_prorrateado || 0);
    const cantP = Number(itOut.cantidad || 1);
    if (Array.isArray(itOut.presentaciones_sugeridas)) {
      for (const ps of itOut.presentaciones_sugeridas) {
        const divPs = cantP * Number(ps.unidades_por_bulto || 1);
        ps.costo_unitario_final = impP > 0 && divPs > 0 ? round2(impP / divPs) : 0;
      }
    }
  }
  const sumaActivos = prorr.suma_subtotales_activos;
  const totalEfectivo = prorr.total_final_efectivo;
  const difMatematica = round2(totalEfectivo - round2(sumaActivos + impuestosPercep));

  return {
    fecha_recepcion: normalizarFechaIsoJujuy(null),
    preventista_sugerido: preventistaSugerido,
    alias_criterio: aliasCriterio,
    alias_encontrado: Boolean(aliasCriterio),
    emisor_razon_social: emisorRs,
    emisor_cuit: emisorCuit,
    tipo_comprobante: tipoComp,
    numero_comprobante: numComp,
    condicion_pago: condPago,
    subtotal_items: sumaActivos,
    impuestos_percepciones: impuestosPercep,
    total_final: totalEfectivo,
    factor_prorrateo: prorr.factor_prorrateo,
    diferencia_prorrateo: prorr.diferencia_prorrateo,
    porcentaje_prorrateo: prorr.porcentaje_prorrateo,
    diferencia_matematica: difMatematica,
    posible_duplicado,
    recepcion_duplicada_id,
    observaciones_extraccion: obsExt,
    items: prorr.items,
  };
}

function resolverPrecioVentaInputWorker(entry) {
  if (entry?.precio_venta !== undefined && entry?.precio_venta !== null) {
    return entry.precio_venta;
  }
  if (entry?.precio_venta_nuevo !== undefined && entry?.precio_venta_nuevo !== null) {
    return entry.precio_venta_nuevo;
  }
  return null;
}

function resolverActivarPreventistaWorker(entry) {
  if (entry?.activar_preventista !== undefined && entry?.activar_preventista !== null) {
    return Boolean(entry.activar_preventista);
  }
  if (entry?.activar_como_actual !== undefined && entry?.activar_como_actual !== null) {
    return Boolean(entry.activar_como_actual);
  }
  return true;
}

function validarPrecioVentaPositivoWorker(pvRaw, etiqueta) {
  if (
    typeof pvRaw === "boolean" ||
    pvRaw === null ||
    pvRaw === undefined ||
    (typeof pvRaw === "string" && !pvRaw.trim())
  ) {
    throw new Error(`INVALID_INPUT: ${etiqueta}: el precio de venta debe ser un número mayor a cero.`);
  }
  const pvNum = round2(Number(pvRaw));
  if (!Number.isFinite(pvNum) || pvNum <= 0) {
    throw new Error(`INVALID_INPUT: ${etiqueta}: el precio de venta debe ser un número mayor a cero.`);
  }
  return pvNum;
}

async function prevalidarEntradaCatalogoWorker({
  client,
  entry,
  costoU,
  preventista,
  etiqueta,
  nombresNuevosVistos,
  pidsEnTarjeta,
  prodsExistentesMap,
  exigirVinculo = false,
}) {
  const tipoCosto = String(entry.tipo_costo || "normal").trim().toLowerCase();
  if (tipoCosto !== "normal" && tipoCosto !== "promo") {
    throw new Error(`INVALID_INPUT: ${etiqueta}: tipo_costo debe ser 'normal' o 'promo'.`);
  }
  entry.tipo_costo = tipoCosto;

  if (entry.crear_producto_nuevo) {
    const np = entry.crear_producto_nuevo;
    const nomNuevo = String(np.nombre || "").trim();
    if (!nomNuevo) {
      throw new Error(`INVALID_INPUT: ${etiqueta}: el nombre del nuevo producto es obligatorio.`);
    }
    if (nombresNuevosVistos.has(nomNuevo.toLowerCase())) {
      throw new Error(`CONFLICT: El producto nuevo '${nomNuevo}' aparece duplicado en la misma recepción.`);
    }
    nombresNuevosVistos.add(nomNuevo.toLowerCase());

    const dupRs = await client.execute({
      sql: "SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE;",
      args: [nomNuevo],
    });
    if (dupRs.rows.length > 0) {
      throw new Error(`CONFLICT: Ya existe un producto en el catálogo con el nombre '${nomNuevo}'.`);
    }

    const pvRaw = np.precio_venta ?? resolverPrecioVentaInputWorker(entry);
    validarPrecioVentaPositivoWorker(pvRaw, etiqueta);

    if (tipoCosto === "promo") {
      const cnRaw = np.costo_normal_opcional ?? entry.costo_normal_override;
      if (cnRaw === undefined || cnRaw === null || (typeof cnRaw === "string" && !cnRaw.trim())) {
        throw new Error(
          `INVALID_INPUT: ${etiqueta}: al crear un producto en Promo debe indicar el Costo Normal (sin desc.).`
        );
      }
      validarParCostosRec(cnRaw, costoU);
    } else {
      validarParCostosRec(costoU, null);
    }
  } else if (entry.producto_id !== undefined && entry.producto_id !== null) {
    const pid = Number(entry.producto_id);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error(`INVALID_INPUT: ${etiqueta}: producto_id inválido.`);
    }
    if (pidsEnTarjeta.has(pid)) {
      throw new Error(
        `INVALID_INPUT: ${etiqueta}: el producto #${pid} está duplicado dentro del mismo renglón y sus presentaciones.`
      );
    }
    pidsEnTarjeta.add(pid);

    if (!prodsExistentesMap.has(pid)) {
      const pDet = await obtenerProductoDetalle(client, pid);
      if (!pDet) {
        throw new Error(`NOT_FOUND: ${etiqueta}: no existe ningún producto con ID ${pid}.`);
      }
      prodsExistentesMap.set(pid, {
        ...pDet,
        proveedores: (pDet.proveedores || []).map((s) => ({ ...s })),
      });
    }

    if (entry.actualizar_catalogo !== false) {
      const prodState = prodsExistentesMap.get(pid);
      if (tipoCosto === "promo") {
        const existingSup = prodState.proveedores.find(
          (s) => s.proveedor.trim().toLowerCase() === preventista.toLowerCase()
        );
        const cnCheck =
          entry.costo_normal_override !== undefined && entry.costo_normal_override !== null
            ? entry.costo_normal_override
            : (existingSup ? (existingSup.costo_normal ?? existingSup.costo) : (prodState.costo_normal ?? prodState.costo));
        validarParCostosRec(cnCheck, costoU);
      } else {
        validarParCostosRec(costoU, null);
      }

      const pvIn = resolverPrecioVentaInputWorker(entry);
      if (pvIn !== null) {
        validarPrecioVentaPositivoWorker(pvIn, etiqueta);
      }
    }
  } else if (exigirVinculo) {
    throw new Error(`INVALID_INPUT: ${etiqueta}: debe vincular un producto del catálogo o crear uno nuevo.`);
  }
}

function prepararStatementsSincronizarCatalogoWorker({
  entry,
  costoU,
  preventista,
  nowUtc,
  usuario,
  prodsExistentesMap,
  statements,
  seqIdx,
}) {
  const tipoCosto = entry.tipo_costo;
  const activar = resolverActivarPreventistaWorker(entry);
  const actualizarCatalogo = entry.actualizar_catalogo !== undefined ? Boolean(entry.actualizar_catalogo) : true;
  let productoNombre = entry.producto_nombre ? String(entry.producto_nombre).trim() : null;

  if (entry.crear_producto_nuevo) {
    const np = entry.crear_producto_nuevo;
    const nomNuevo = String(np.nombre).trim();
    const catNueva = String(np.categoria || "Otros").trim() || "Otros";
    const uniNueva = String(np.unidad || "Unidad").trim() || "Unidad";
    const pvNuevo = validarPrecioVentaPositivoWorker(
      np.precio_venta ?? resolverPrecioVentaInputWorker(entry),
      nomNuevo
    );
    const cnRaw = tipoCosto === "promo" ? (np.costo_normal_opcional ?? entry.costo_normal_override) : costoU;
    const cpRaw = tipoCosto === "promo" ? costoU : null;
    const { costoNormal: cnVal, costoPromo: cpVal, costo: costoEf } = validarParCostosRec(cnRaw, cpRaw);

    statements.push({
      sql: `INSERT INTO productos (
              nombre, categoria, proveedor, unidad, costo, costo_normal, costo_promo,
              precio_dia, precio_noche, activo, fecha_actualizacion,
              fecha_costo_actualizado, fecha_precio_actualizado
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?);`,
      args: [
        nomNuevo,
        catNueva,
        preventista,
        uniNueva,
        costoEf,
        cnVal,
        cpVal,
        pvNuevo,
        pvNuevo,
        nowUtc,
        nowUtc,
        nowUtc,
      ],
    });
    statements.push({
      sql: `INSERT OR IGNORE INTO producto_proveedores (
              producto_id, proveedor, costo, costo_normal, costo_promo,
              nota, fecha_actualizacion_costo, es_principal
            )
            VALUES ((SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE LIMIT 1), ?, ?, ?, ?, NULL, ?, 1);`,
      args: [nomNuevo, preventista, costoEf, cnVal, cpVal, nowUtc],
    });
    statements.push({
      sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
            VALUES (
              (SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE LIMIT 1),
              'CREAR', NULL, ?, ?, ?
            );`,
      args: [
        nomNuevo,
        JSON.stringify({
          nombre: nomNuevo,
          categoria: catNueva,
          proveedor: preventista,
          unidad: uniNueva,
          costo: costoEf,
          costo_normal: cnVal,
          costo_promo: cpVal,
          precio_venta: pvNuevo,
          activo: true,
        }),
        nowUtc,
        usuario,
      ],
    });

    return {
      productoIdRef: { nombreNuevo: nomNuevo },
      productoNombre: nomNuevo,
      actualizoFlag: 1,
      creado: true,
      actualizado: false,
      pvActualizado: false,
    };
  }

  if (entry.producto_id !== undefined && entry.producto_id !== null) {
    const pid = Number(entry.producto_id);
    const prodState = prodsExistentesMap.get(pid);
    productoNombre = prodState.nombre;

    if (actualizarCatalogo) {
      const anteriorSnap = JSON.parse(JSON.stringify(prodState));
      const existingSup = prodState.proveedores.find(
        (s) => s.proveedor.trim().toLowerCase() === preventista.toLowerCase()
      );

      let cnVal;
      let cpVal;
      let costoEf;
      if (tipoCosto === "promo") {
        const cnIn =
          entry.costo_normal_override !== undefined && entry.costo_normal_override !== null
            ? entry.costo_normal_override
            : (existingSup ? (existingSup.costo_normal ?? existingSup.costo) : (prodState.costo_normal ?? prodState.costo));
        const resC = validarParCostosRec(cnIn, costoU);
        cnVal = resC.costoNormal;
        cpVal = resC.costoPromo;
        costoEf = resC.costo;
      } else {
        const resC = validarParCostosRec(costoU, null);
        cnVal = resC.costoNormal;
        cpVal = null;
        costoEf = resC.costo;
      }

      if (existingSup) {
        const cambioSupCosto = huboCambioCostosRec(
          existingSup.costo_normal ?? existingSup.costo,
          existingSup.costo_promo,
          existingSup.costo,
          cnVal,
          cpVal,
          costoEf
        );
        const nuevaFechaSup = cambioSupCosto ? nowUtc : (existingSup.fecha_actualizacion_costo ?? null);
        statements.push({
          sql: `UPDATE producto_proveedores
                SET proveedor = ?, costo = ?, costo_normal = ?, costo_promo = ?, fecha_actualizacion_costo = ?
                WHERE producto_id = ? AND proveedor = ? COLLATE NOCASE;`,
          args: [preventista, costoEf, cnVal, cpVal, nuevaFechaSup, pid, existingSup.proveedor],
        });
        if (activar) {
          statements.push({
            sql: `UPDATE producto_proveedores
                  SET es_principal = CASE WHEN proveedor = ? COLLATE NOCASE THEN 1 ELSE 0 END
                  WHERE producto_id = ?;`,
            args: [preventista, pid],
          });
          for (const s of prodState.proveedores) {
            s.es_principal = s.proveedor.trim().toLowerCase() === preventista.toLowerCase();
          }
        }
        existingSup.proveedor = preventista;
        existingSup.costo = costoEf;
        existingSup.costo_normal = cnVal;
        existingSup.costo_promo = cpVal;
        existingSup.fecha_actualizacion_costo = nuevaFechaSup;
      } else {
        if (activar) {
          statements.push({
            sql: "UPDATE producto_proveedores SET es_principal = 0 WHERE producto_id = ?;",
            args: [pid],
          });
          for (const s of prodState.proveedores) s.es_principal = false;
        }
        const hasAnyPrincipal = prodState.proveedores.some((s) => s.es_principal);
        const becomesPrincipal = activar || !hasAnyPrincipal;
        statements.push({
          sql: `INSERT INTO producto_proveedores (
                  producto_id, proveedor, costo, costo_normal, costo_promo,
                  nota, fecha_actualizacion_costo, es_principal
                )
                VALUES (?, ?, ?, ?, ?, NULL, ?, ?);`,
          args: [pid, preventista, costoEf, cnVal, cpVal, nowUtc, becomesPrincipal ? 1 : 0],
        });
        prodState.proveedores.push({
          id: -1 - seqIdx,
          proveedor: preventista,
          costo: costoEf,
          costo_normal: cnVal,
          costo_promo: cpVal,
          nota: null,
          fecha_actualizacion_costo: nowUtc,
          es_principal: becomesPrincipal,
        });
      }

      const ganador = prodState.proveedores.find((s) => s.es_principal) || prodState.proveedores[0];
      const cambioProdCosto = huboCambioCostosRec(
        prodState.costo_normal ?? prodState.costo,
        prodState.costo_promo,
        prodState.costo,
        ganador.costo_normal ?? ganador.costo,
        ganador.costo_promo,
        ganador.costo
      );
      const cambioProdProv = ganador.proveedor !== prodState.proveedor;

      const pvIn = resolverPrecioVentaInputWorker(entry);
      const nuevoPv = pvIn !== null ? validarPrecioVentaPositivoWorker(pvIn, productoNombre) : null;
      const pvActualDb = Number(prodState.precio_venta ?? prodState.precio_dia ?? 0);
      const cambioPv = nuevoPv !== null && nuevoPv > 0 && Math.abs(nuevoPv - pvActualDb) > 0.005;

      if (cambioProdCosto || cambioProdProv || cambioPv) {
        const updCols = ["proveedor = ?", "costo = ?", "costo_normal = ?", "costo_promo = ?", "fecha_actualizacion = ?"];
        const updArgs = [
          ganador.proveedor,
          ganador.costo,
          ganador.costo_normal ?? ganador.costo,
          ganador.costo_promo ?? null,
          nowUtc,
        ];
        if (cambioProdCosto) {
          updCols.push("fecha_costo_actualizado = ?");
          updArgs.push(nowUtc);
          prodState.fecha_costo_actualizado = nowUtc;
        }
        if (cambioPv) {
          updCols.push("precio_dia = ?", "precio_noche = ?", "fecha_precio_actualizado = ?");
          updArgs.push(nuevoPv, nuevoPv, nowUtc);
          prodState.precio_venta = nuevoPv;
          prodState.precio_dia = nuevoPv;
          prodState.fecha_precio_actualizado = nowUtc;
        }
        updArgs.push(pid);
        statements.push({
          sql: `UPDATE productos SET ${updCols.join(", ")} WHERE id = ?;`,
          args: updArgs,
        });
        prodState.proveedor = ganador.proveedor;
        prodState.costo = ganador.costo;
        prodState.costo_normal = ganador.costo_normal ?? ganador.costo;
        prodState.costo_promo = ganador.costo_promo ?? null;
      }

      statements.push({
        sql: `INSERT INTO productos_auditoria (producto_id, accion, valores_anteriores, valores_nuevos, fecha_utc, actor)
              VALUES (?, 'EDITAR', ?, ?, ?, ?);`,
        args: [pid, JSON.stringify(anteriorSnap), JSON.stringify(prodState), nowUtc, usuario],
      });

      return {
        productoIdRef: pid,
        productoNombre,
        actualizoFlag: 1,
        creado: false,
        actualizado: true,
        pvActualizado: cambioPv,
      };
    }

    return {
      productoIdRef: pid,
      productoNombre,
      actualizoFlag: 0,
      creado: false,
      actualizado: false,
      pvActualizado: false,
    };
  }

  return {
    productoIdRef: null,
    productoNombre,
    actualizoFlag: 0,
    creado: false,
    actualizado: false,
    pvActualizado: false,
  };
}

function pushInsertReceptionItemStmtWorker(statements, {
  codProv,
  descripcionComprobante,
  productoIdRef,
  productoNombre,
  esDesgFlag,
  cantidad,
  unidadesPorBulto,
  importeLineaRaw,
  importeProrrateado,
  costoU,
  tipoCosto,
  actualizoFlag,
}) {
  if (productoIdRef && typeof productoIdRef === "object") {
    statements.push({
      sql: `INSERT INTO compras_recepciones_items (
              recepcion_id, codigo_proveedor, descripcion_comprobante, producto_id,
              producto_nombre, es_desglose, cantidad, unidades_por_bulto,
              importe_linea_raw, importe_prorrateado, costo_unitario_final,
              tipo_costo, actualizo_catalogo
            )
            VALUES (
              (SELECT MAX(id) FROM compras_recepciones),
              ?, ?, (SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE LIMIT 1),
              ?, ?, ?, ?, ?, ?, ?, ?, ?
            );`,
      args: [
        codProv,
        descripcionComprobante,
        productoIdRef.nombreNuevo,
        productoNombre,
        esDesgFlag,
        cantidad,
        unidadesPorBulto,
        importeLineaRaw,
        importeProrrateado,
        costoU,
        tipoCosto,
        actualizoFlag,
      ],
    });
  } else {
    statements.push({
      sql: `INSERT INTO compras_recepciones_items (
              recepcion_id, codigo_proveedor, descripcion_comprobante, producto_id,
              producto_nombre, es_desglose, cantidad, unidades_por_bulto,
              importe_linea_raw, importe_prorrateado, costo_unitario_final,
              tipo_costo, actualizo_catalogo
            )
            VALUES (
              (SELECT MAX(id) FROM compras_recepciones),
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            );`,
      args: [
        codProv,
        descripcionComprobante,
        productoIdRef,
        productoNombre,
        esDesgFlag,
        cantidad,
        unidadesPorBulto,
        importeLineaRaw,
        importeProrrateado,
        costoU,
        tipoCosto,
        actualizoFlag,
      ],
    });
  }
}

export async function guardarRecepcionWorker(client, body, usuario = "sistema") {
  await verificarTablasRecepcionWorker(client);

  const esSinBoleta = Boolean(body?.es_sin_boleta);
  const preventista = esSinBoleta
    ? PROVEEDOR_SIN_BOLETA
    : String(body?.preventista || "").trim();
  if (!preventista) {
    throw new Error("INVALID_INPUT: El campo 'preventista' es obligatorio.");
  }

  const fechaRecepcion = normalizarFechaRecepcionWorker(body?.fecha_recepcion);
  const emisorRs = body?.emisor_razon_social ? String(body.emisor_razon_social).trim() : null;
  const emisorCuit = normalizarCuitWorker(body?.emisor_cuit);
  const tipoComp = body?.tipo_comprobante
    ? String(body.tipo_comprobante).trim()
    : (esSinBoleta ? "SIN BOLETA" : null);
  const numComp = body?.numero_comprobante ? String(body.numero_comprobante).trim() : null;
  const condPago = body?.condicion_pago ? String(body.condicion_pago).trim() : null;
  const observaciones = body?.observaciones ? String(body.observaciones).trim() : null;

  const rawItems = Array.isArray(body?.items) ? body.items : [];
  const itemsActivosRaw = rawItems.filter((it) => it?.incluido !== false);
  if (itemsActivosRaw.length === 0) {
    throw new Error("INVALID_INPUT: La recepción debe incluir al menos un ítem activo.");
  }

  const totalFinalNum = body?.total_final !== undefined && body?.total_final !== null
    ? round2(Number(body.total_final))
    : 0;
  if (!Number.isFinite(totalFinalNum) || totalFinalNum < 0) {
    throw new Error("INVALID_INPUT: El total final no puede ser negativo.");
  }

  const todosTienenProrr = itemsActivosRaw.every(
    (it) => it?.importe_prorrateado !== undefined && it?.importe_prorrateado !== null && Number(it.importe_prorrateado) >= 0
  );
  const sumaProrrIn = todosTienenProrr
    ? round2(itemsActivosRaw.reduce((acc, it) => acc + Number(it.importe_prorrateado || 0), 0))
    : 0;

  let itemsCalc;
  let subtotalRawFinal;
  let totalFinalEfectivo;

  if (todosTienenProrr && totalFinalNum > 0 && Math.abs(sumaProrrIn - totalFinalNum) <= 0.02) {
    itemsCalc = itemsActivosRaw.map((it) => {
      const cant = Number(it.cantidad || 0);
      const bulto = Number(it.unidades_por_bulto || 1);
      if (!Number.isFinite(cant) || cant <= 0 || !Number.isFinite(bulto) || bulto <= 0) {
        throw new Error("INVALID_INPUT: Cantidad y unidades por bulto deben ser mayores a cero.");
      }
      const impRaw = round2(it.importe_linea_raw ?? it.importe_prorrateado ?? 0);
      const impProrr = round2(it.importe_prorrateado);
      return {
        ...it,
        cantidad: cant,
        unidades_por_bulto: bulto,
        importe_linea_raw: impRaw,
        importe_prorrateado: impProrr,
      };
    });
    const diffC =
      Math.round(totalFinalNum * 100) -
      itemsCalc.reduce((acc, it) => acc + Math.round(it.importe_prorrateado * 100), 0);
    if (diffC !== 0 && itemsCalc.length > 0) {
      let maxIdx = 0;
      for (let i = 1; i < itemsCalc.length; i++) {
        if (itemsCalc[i].importe_prorrateado > itemsCalc[maxIdx].importe_prorrateado) maxIdx = i;
      }
      itemsCalc[maxIdx].importe_prorrateado = round2(itemsCalc[maxIdx].importe_prorrateado + diffC / 100);
    }
    for (const it of itemsCalc) {
      it.costo_unitario_final = round2(it.importe_prorrateado / (it.cantidad * it.unidades_por_bulto));
    }
    subtotalRawFinal = round2(itemsCalc.reduce((acc, it) => acc + it.importe_linea_raw, 0));
    totalFinalEfectivo = totalFinalNum;
  } else {
    for (const it of itemsActivosRaw) {
      const cant = Number(it?.cantidad || 0);
      const bulto = Number(it?.unidades_por_bulto || 1);
      if (!Number.isFinite(cant) || cant <= 0 || !Number.isFinite(bulto) || bulto <= 0) {
        throw new Error("INVALID_INPUT: Cantidad y unidades por bulto deben ser mayores a cero.");
      }
    }
    const prorr = calcularProrrateoItemsWorker(itemsActivosRaw, totalFinalNum > 0 ? totalFinalNum : null);
    itemsCalc = prorr.items;
    subtotalRawFinal = prorr.suma_subtotales_activos;
    totalFinalEfectivo = prorr.total_final_efectivo;
  }

  const impuestosPercep =
    body?.impuestos_percepciones !== undefined && body?.impuestos_percepciones !== null
      ? round2(body.impuestos_percepciones)
      : round2(totalFinalEfectivo - subtotalRawFinal);

  const { posible_duplicado } = await verificarDuplicadoWorker(client, preventista, numComp);

  // PRE-LECTURA Y PRE-VALIDACIÓN COMPLETA (ÍTEMS PRINCIPALES + PRESENTACIONES) ANTES DEL BATCH ATÓMICO
  const nowUtc = new Date().toISOString();
  const nombresNuevosVistos = new Set();
  const prodsExistentesMap = new Map();

  for (let i = 0; i < itemsCalc.length; i++) {
    const it = itemsCalc[i];
    const desc = String(it.descripcion_comprobante || it.descripcion || "").trim();
    if (!desc) {
      throw new Error(`INVALID_INPUT: Ítem #${i + 1}: la descripción del comprobante es obligatoria.`);
    }
    it.descripcion_comprobante = desc;

    const rawPresList = it.presentaciones !== undefined && it.presentaciones !== null ? it.presentaciones : [];
    if (!Array.isArray(rawPresList)) {
      throw new Error(`INVALID_INPUT: Ítem #${i + 1}: 'presentaciones' debe ser un arreglo.`);
    }
    if (Boolean(it.es_desglose) && rawPresList.length > 0) {
      throw new Error(
        `INVALID_INPUT: Ítem #${i + 1}: no se puede combinar desglose de combo y presentaciones adicionales en el mismo renglón.`
      );
    }

    const pidsEnTarjeta = new Set();
    await prevalidarEntradaCatalogoWorker({
      client,
      entry: it,
      costoU: round2(it.costo_unitario_final),
      preventista,
      etiqueta: `Ítem #${i + 1}`,
      nombresNuevosVistos,
      pidsEnTarjeta,
      prodsExistentesMap,
      exigirVinculo: false,
    });

    const presPreparadas = [];
    const cantPadre = Number(it.cantidad);
    const impProrrPadre = Number(it.importe_prorrateado);
    for (let pIdx = 0; pIdx < rawPresList.length; pIdx++) {
      const pres = rawPresList[pIdx] && typeof rawPresList[pIdx] === "object" ? { ...rawPresList[pIdx] } : {};
      const bultoPres = Number(pres.unidades_por_bulto || 0);
      if (!Number.isFinite(cantPadre) || cantPadre <= 0 || !Number.isFinite(bultoPres) || bultoPres <= 0) {
        throw new Error(
          `INVALID_INPUT: Ítem #${i + 1} · Presentación #${pIdx + 1}: unidades por bulto debe ser mayor a cero.`
        );
      }
      const costoPres = round2(impProrrPadre / (cantPadre * bultoPres));
      pres.unidades_por_bulto = bultoPres;
      pres.costo_unitario_final = costoPres;
      await prevalidarEntradaCatalogoWorker({
        client,
        entry: pres,
        costoU: costoPres,
        preventista,
        etiqueta: `Ítem #${i + 1} · Presentación #${pIdx + 1}`,
        nombresNuevosVistos,
        pidsEnTarjeta,
        prodsExistentesMap,
        exigirVinculo: true,
      });
      presPreparadas.push(pres);
    }
    it._presentacionesCalc = presPreparadas;
  }

  // Cargar memoria existente de códigos y preparar upsert limpio de alias para el batch
  const { porCodigo: memPorCod, porDesc: memPorDesc } = await cargarMemoriaCodigosWorker(client, preventista);
  const recordarAlias = body?.recordar_alias !== false;
  let aliasUpsertStmts = [];
  if (!esSinBoleta && recordarAlias && (emisorCuit || emisorRs)) {
    aliasUpsertStmts = await prepararStatementsUpsertAliasWorker(client, {
      preventista,
      cuit: emisorCuit,
      razon_social_patron: emisorRs,
      palabras_clave: null,
      forzarPatron: false,
    });
  }

  // CONSTRUIR LOTE ATÓMICO ÚNICO (client.batch(..., "write"))
  const statements = [
    {
      sql: `INSERT INTO compras_recepciones (
              fecha_recepcion, preventista, es_sin_boleta, emisor_razon_social,
              emisor_cuit, tipo_comprobante, numero_comprobante, condicion_pago,
              subtotal_raw, impuestos_percepciones, total_final, observaciones, usuario
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      args: [
        fechaRecepcion,
        preventista,
        esSinBoleta ? 1 : 0,
        emisorRs,
        emisorCuit,
        tipoComp,
        numComp,
        condPago,
        subtotalRawFinal,
        impuestosPercep,
        totalFinalEfectivo,
        observaciones,
        usuario,
      ],
    },
  ];

  let productosCreados = 0;
  let costosActualizados = 0;
  let preciosVentaActualizados = 0;
  let itemsGuardados = 0;
  let seqIdx = 0;
  const desgloseGrupos = new Map();
  const memoriaPendiente = [];
  const memoriaPresentacionesDiferida = [];

  for (let i = 0; i < itemsCalc.length; i++) {
    const it = itemsCalc[i];
    const costoU = round2(it.costo_unitario_final);
    const tipoCosto = it.tipo_costo;
    const esDesgFlag = it.es_desglose ? 1 : 0;
    const codProv = limpiarCodigoProveedor(it.codigo_proveedor);

    const syncMain = prepararStatementsSincronizarCatalogoWorker({
      entry: it,
      costoU,
      preventista,
      nowUtc,
      usuario,
      prodsExistentesMap,
      statements,
      seqIdx: seqIdx++,
    });
    if (syncMain.creado) productosCreados++;
    if (syncMain.actualizado) costosActualizados++;
    if (syncMain.pvActualizado) preciosVentaActualizados++;

    pushInsertReceptionItemStmtWorker(statements, {
      codProv,
      descripcionComprobante: it.descripcion_comprobante,
      productoIdRef: syncMain.productoIdRef,
      productoNombre: syncMain.productoNombre,
      esDesgFlag,
      cantidad: it.cantidad,
      unidadesPorBulto: it.unidades_por_bulto,
      importeLineaRaw: it.importe_linea_raw,
      importeProrrateado: it.importe_prorrateado,
      costoU,
      tipoCosto,
      actualizoFlag: syncMain.actualizoFlag,
    });
    itemsGuardados++;

    const presMemRefs = [];
    for (const pres of it._presentacionesCalc || []) {
      const costoPres = round2(pres.costo_unitario_final);
      const syncPres = prepararStatementsSincronizarCatalogoWorker({
        entry: pres,
        costoU: costoPres,
        preventista,
        nowUtc,
        usuario,
        prodsExistentesMap,
        statements,
        seqIdx: seqIdx++,
      });
      if (syncPres.creado) productosCreados++;
      if (syncPres.actualizado) costosActualizados++;
      if (syncPres.pvActualizado) preciosVentaActualizados++;

      pushInsertReceptionItemStmtWorker(statements, {
        codProv,
        descripcionComprobante: it.descripcion_comprobante,
        productoIdRef: syncPres.productoIdRef,
        productoNombre: syncPres.productoNombre,
        esDesgFlag: 2,
        cantidad: it.cantidad,
        unidadesPorBulto: pres.unidades_por_bulto,
        importeLineaRaw: 0,
        importeProrrateado: 0,
        costoU: costoPres,
        tipoCosto: pres.tipo_costo,
        actualizoFlag: syncPres.actualizoFlag,
      });
      itemsGuardados++;

      if (syncPres.productoIdRef !== null) {
        presMemRefs.push({
          producto_id_ref: syncPres.productoIdRef,
          unidades_por_bulto: pres.unidades_por_bulto,
          tipo_costo: pres.tipo_costo,
        });
      }
    }

    // Memoria de vínculos (solo cuando no es sin boleta)
    if (!esSinBoleta && (syncMain.productoIdRef !== null || presMemRefs.length > 0)) {
      if (esDesgFlag === 1 && syncMain.productoIdRef !== null) {
        const gkey = String(
          it.grupo_desglose || `${codProv || ""}|${normalizarDescripcionWorker(it.descripcion_comprobante)}`
        );
        if (!desgloseGrupos.has(gkey)) desgloseGrupos.set(gkey, []);
        desgloseGrupos.get(gkey).push({
          codigo_proveedor: codProv,
          descripcion_comprobante: it.descripcion_comprobante,
          producto_id_ref: syncMain.productoIdRef,
          producto_nombre: syncMain.productoNombre,
          cantidad: it.cantidad,
          cantidad_linea_original: Number(it.cantidad_linea_original || it.cantidad || 1),
          unidades_por_bulto: it.unidades_por_bulto,
          importe_prorrateado: it.importe_prorrateado,
        });
      } else if (presMemRefs.length > 0) {
        const tieneNuevoEnPres = presMemRefs.some(
          (pm) => pm.producto_id_ref && typeof pm.producto_id_ref === "object"
        );
        if (!tieneNuevoEnPres) {
          const desgJson = JSON.stringify({
            tipo: "presentaciones",
            items: presMemRefs.map((pm) => ({
              producto_id: Number(pm.producto_id_ref),
              unidades_por_bulto: pm.unidades_por_bulto,
              tipo_costo: pm.tipo_costo,
            })),
          });
          memoriaPendiente.push({
            codigo_proveedor: codProv,
            descripcion_comprobante: it.descripcion_comprobante,
            producto_id_ref: syncMain.productoIdRef,
            unidades_por_bulto: it.unidades_por_bulto,
            desglose_json: desgJson,
          });
        } else {
          memoriaPresentacionesDiferida.push({
            codigo_proveedor: codProv,
            descripcion_comprobante: it.descripcion_comprobante,
            producto_id_ref: syncMain.productoIdRef,
            unidades_por_bulto: it.unidades_por_bulto,
            presMemRefs,
          });
        }
      } else {
        memoriaPendiente.push({
          codigo_proveedor: codProv,
          descripcion_comprobante: it.descripcion_comprobante,
          producto_id_ref: syncMain.productoIdRef,
          unidades_por_bulto: it.unidades_por_bulto,
          desglose_json: null,
        });
      }
    }
  }

  // Agregar memoria de códigos simples y presentaciones resueltas al batch atómico
  const pushUpsertMemoriaStmt = (
    targetStmts,
    { codigo_proveedor, descripcion_comprobante, producto_id_ref, unidades_por_bulto, desglose_json }
  ) => {
    const descNorm = normalizarDescripcionWorker(descripcion_comprobante);
    if (!descNorm) return;
    const existingMem = codigo_proveedor
      ? memPorCod.get(codigo_proveedor.toLowerCase())
      : memPorDesc.get(descNorm);

    const pidExpr = producto_id_ref && typeof producto_id_ref === "object"
      ? "(SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE LIMIT 1)"
      : "?";
    const pidArg = producto_id_ref && typeof producto_id_ref === "object"
      ? producto_id_ref.nombreNuevo
      : producto_id_ref;

    if (existingMem) {
      targetStmts.push({
        sql: `UPDATE producto_proveedor_codigos
              SET descripcion_normalizada = ?, producto_id = ${pidExpr}, unidades_por_bulto = ?, desglose_json = ?, updated_at = ?
              WHERE id = ?;`,
        args: [descNorm, pidArg, unidades_por_bulto, desglose_json, nowUtc, existingMem.id],
      });
    } else {
      targetStmts.push({
        sql: `INSERT INTO producto_proveedor_codigos (
                preventista, codigo_proveedor, descripcion_normalizada,
                producto_id, unidades_por_bulto, desglose_json, updated_at
              )
              VALUES (?, ?, ?, ${pidExpr}, ?, ?, ?);`,
        args: [preventista, codigo_proveedor, descNorm, pidArg, unidades_por_bulto, desglose_json, nowUtc],
      });
    }
  };

  if (!esSinBoleta) {
    for (const memItem of memoriaPendiente) {
      pushUpsertMemoriaStmt(statements, memItem);
    }

    for (const aliasStmt of aliasUpsertStmts) {
      statements.push(aliasStmt);
    }
  }

  const batchRes = await client.batch(statements, "write");
  const recepcionId = Number(batchRes[0].lastInsertRowid);

  // Persistir memoria diferida de desgloses de combos o presentaciones con alta inline recién creada
  if (!esSinBoleta && (desgloseGrupos.size > 0 || memoriaPresentacionesDiferida.length > 0)) {
    const postStmts = [];
    const resolveRefId = async (ref) => {
      if (ref && typeof ref === "object") {
        const rP = await client.execute({
          sql: "SELECT id FROM productos WHERE nombre = ? COLLATE NOCASE LIMIT 1;",
          args: [ref.nombreNuevo],
        });
        return rP.rows.length > 0 ? Number(rP.rows[0].id) : null;
      }
      return ref !== null && ref !== undefined ? Number(ref) : null;
    };

    for (const subs of desgloseGrupos.values()) {
      const totalGrupoImp = subs.reduce((acc, s) => acc + s.importe_prorrateado, 0);
      const cantOrig = subs[0].cantidad_linea_original || 1;
      const plantilla = [];
      for (const s of subs) {
        const resolvedPid = await resolveRefId(s.producto_id_ref);
        const pct = totalGrupoImp > 0
          ? Number(((s.importe_prorrateado / totalGrupoImp) * 100).toFixed(4))
          : Number((100 / subs.length).toFixed(4));
        plantilla.push({
          producto_id: resolvedPid,
          producto_nombre: s.producto_nombre,
          multiplicador_cantidad: Number((s.cantidad / cantOrig).toFixed(4)),
          unidades_por_bulto: s.unidades_por_bulto,
          porcentaje_importe: pct,
        });
      }
      const primPid = plantilla.length === 1 ? plantilla[0].producto_id : null;
      const primBulto = plantilla.length === 1 ? plantilla[0].unidades_por_bulto : 1;
      pushUpsertMemoriaStmt(postStmts, {
        codigo_proveedor: subs[0].codigo_proveedor,
        descripcion_comprobante: subs[0].descripcion_comprobante,
        producto_id_ref: primPid,
        unidades_por_bulto: primBulto,
        desglose_json: JSON.stringify(plantilla),
      });
    }

    for (const defPres of memoriaPresentacionesDiferida) {
      const mainPid = await resolveRefId(defPres.producto_id_ref);
      const resolvedPresItems = [];
      for (const pm of defPres.presMemRefs) {
        const rPid = await resolveRefId(pm.producto_id_ref);
        if (rPid !== null) {
          resolvedPresItems.push({
            producto_id: rPid,
            unidades_por_bulto: pm.unidades_por_bulto,
            tipo_costo: pm.tipo_costo,
          });
        }
      }
      pushUpsertMemoriaStmt(postStmts, {
        codigo_proveedor: defPres.codigo_proveedor,
        descripcion_comprobante: defPres.descripcion_comprobante,
        producto_id_ref: mainPid,
        unidades_por_bulto: defPres.unidades_por_bulto,
        desglose_json: resolvedPresItems.length > 0
          ? JSON.stringify({ tipo: "presentaciones", items: resolvedPresItems })
          : null,
      });
    }

    if (postStmts.length > 0) {
      await client.batch(postStmts, "write");
    }
  }

  const recepcion = await obtenerRecepcionPorIdWorker(client, recepcionId);
  const partesMsg = [
    `Recepción #${recepcionId} guardada`,
    `${costosActualizados} costo(s) actualizado(s)`,
  ];
  if (preciosVentaActualizados > 0) {
    partesMsg.push(`${preciosVentaActualizados} precio(s) de venta actualizado(s)`);
  }
  partesMsg.push(`${productosCreados} producto(s) creado(s).`);
  return {
    recepcion,
    productos_creados: productosCreados,
    productos_actualizados: costosActualizados,
    costos_actualizados: costosActualizados,
    precios_venta_actualizados: preciosVentaActualizados,
    items_guardados: itemsGuardados,
    posible_duplicado,
    mensaje: partesMsg.join(" · "),
  };
}

function mapearFilaRecepcionWorker(r, cantidadItems = 0) {
  return {
    id: Number(r.id),
    fecha_recepcion: String(r.fecha_recepcion),
    preventista: String(r.preventista),
    es_sin_boleta: Number(r.es_sin_boleta || 0) === 1,
    emisor_razon_social: r.emisor_razon_social !== null && r.emisor_razon_social !== undefined ? String(r.emisor_razon_social) : null,
    emisor_cuit: r.emisor_cuit !== null && r.emisor_cuit !== undefined ? String(r.emisor_cuit) : null,
    tipo_comprobante: r.tipo_comprobante !== null && r.tipo_comprobante !== undefined ? String(r.tipo_comprobante) : null,
    numero_comprobante: r.numero_comprobante !== null && r.numero_comprobante !== undefined ? String(r.numero_comprobante) : null,
    condicion_pago: r.condicion_pago !== null && r.condicion_pago !== undefined ? String(r.condicion_pago) : null,
    subtotal_raw: round2(r.subtotal_raw || 0),
    impuestos_percepciones: round2(r.impuestos_percepciones || 0),
    total_final: round2(r.total_final || 0),
    observaciones: r.observaciones !== null && r.observaciones !== undefined ? String(r.observaciones) : null,
    usuario: r.usuario !== null && r.usuario !== undefined ? String(r.usuario) : null,
    created_at: r.created_at !== null && r.created_at !== undefined ? String(r.created_at) : null,
    cantidad_items: Number(cantidadItems || 0),
  };
}

function mapearFilaItemWorker(r) {
  const rawDesg = Number(r.es_desglose || 0);
  const esDesgloseOut = rawDesg === 2 ? 2 : rawDesg === 1;
  return {
    id: Number(r.id),
    recepcion_id: Number(r.recepcion_id),
    codigo_proveedor: r.codigo_proveedor !== null && r.codigo_proveedor !== undefined ? String(r.codigo_proveedor) : null,
    descripcion_comprobante: String(r.descripcion_comprobante),
    producto_id: r.producto_id !== null && r.producto_id !== undefined ? Number(r.producto_id) : null,
    producto_nombre: r.producto_nombre !== null && r.producto_nombre !== undefined ? String(r.producto_nombre) : null,
    es_desglose: esDesgloseOut,
    cantidad: Number(r.cantidad || 1),
    unidades_por_bulto: Number(r.unidades_por_bulto || 1),
    importe_linea_raw: round2(r.importe_linea_raw || 0),
    importe_prorrateado: round2(r.importe_prorrateado || 0),
    costo_unitario_final: round2(r.costo_unitario_final || 0),
    tipo_costo: String(r.tipo_costo || "normal"),
    actualizo_catalogo: Number(r.actualizo_catalogo || 0) === 1,
  };
}

export async function listarRecepcionesWorker(
  client,
  { preventista = null, busqueda = null, desde = null, hasta = null, limit = 50, offset = 0 } = {}
) {
  const chk = await client.execute(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='compras_recepciones';"
  );
  if (chk.rows.length === 0) {
    return { total: 0, recepciones: [] };
  }

  const conds = ["1=1"];
  const args = [];

  if (preventista && String(preventista).trim() && String(preventista).trim().toUpperCase() !== "TODOS") {
    conds.push("LOWER(TRIM(r.preventista)) = LOWER(TRIM(?))");
    args.push(String(preventista).trim());
  }
  if (desde && String(desde).trim()) {
    conds.push("r.fecha_recepcion >= ?");
    args.push(normalizarFechaRecepcionWorker(desde));
  }
  if (hasta && String(hasta).trim()) {
    conds.push("r.fecha_recepcion <= ?");
    args.push(normalizarFechaRecepcionWorker(hasta));
  }
  if (busqueda && String(busqueda).trim()) {
    const p = `%${String(busqueda).trim()}%`;
    conds.push(
      "(r.preventista LIKE ? OR COALESCE(r.numero_comprobante, '') LIKE ? " +
        "OR COALESCE(r.emisor_razon_social, '') LIKE ? " +
        "OR COALESCE(r.observaciones, '') LIKE ? " +
        "OR EXISTS (SELECT 1 FROM compras_recepciones_items ri " +
        "WHERE ri.recepcion_id = r.id AND (ri.descripcion_comprobante LIKE ? OR COALESCE(ri.producto_nombre, '') LIKE ?)))"
    );
    args.push(p, p, p, p, p, p);
  }

  const whereSql = conds.join(" AND ");
  const cntRs = await client.execute({
    sql: `SELECT COUNT(*) as total FROM compras_recepciones r WHERE ${whereSql};`,
    args,
  });
  const total = Number(cntRs.rows[0]?.total || 0);

  const lim = Math.max(1, Math.min(Number(limit || 50), 200));
  const off = Math.max(0, Number(offset || 0));

  const rowsRs = await client.execute({
    sql: `SELECT
            r.id, r.fecha_recepcion, r.preventista, r.es_sin_boleta,
            r.emisor_razon_social, r.emisor_cuit, r.tipo_comprobante,
            r.numero_comprobante, r.condicion_pago, r.subtotal_raw,
            r.impuestos_percepciones, r.total_final, r.observaciones,
            r.usuario, r.created_at,
            (SELECT COUNT(*) FROM compras_recepciones_items ri WHERE ri.recepcion_id = r.id) AS cantidad_items
          FROM compras_recepciones r
          WHERE ${whereSql}
          ORDER BY r.fecha_recepcion DESC, r.id DESC
          LIMIT ? OFFSET ?;`,
    args: [...args, lim, off],
  });

  const recepciones = rowsRs.rows.map((r) => mapearFilaRecepcionWorker(r, r.cantidad_items));
  return { total, recepciones };
}

export async function obtenerRecepcionPorIdWorker(client, recepcionId) {
  const idNum = Number(recepcionId);
  if (!Number.isInteger(idNum) || idNum <= 0) return null;

  const chk = await client.execute(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='compras_recepciones';"
  );
  if (chk.rows.length === 0) return null;

  const rs = await client.execute({
    sql: `SELECT
            id, fecha_recepcion, preventista, es_sin_boleta,
            emisor_razon_social, emisor_cuit, tipo_comprobante,
            numero_comprobante, condicion_pago, subtotal_raw,
            impuestos_percepciones, total_final, observaciones,
            usuario, created_at
          FROM compras_recepciones
          WHERE id = ?;`,
    args: [idNum],
  });
  if (rs.rows.length === 0) return null;

  const itemsRs = await client.execute({
    sql: `SELECT
            id, recepcion_id, codigo_proveedor, descripcion_comprobante,
            producto_id, producto_nombre, es_desglose, cantidad,
            unidades_por_bulto, importe_linea_raw, importe_prorrateado,
            costo_unitario_final, tipo_costo, actualizo_catalogo
          FROM compras_recepciones_items
          WHERE recepcion_id = ?
          ORDER BY id ASC;`,
    args: [idNum],
  });

  const items = itemsRs.rows.map(mapearFilaItemWorker);
  const cabecera = mapearFilaRecepcionWorker(rs.rows[0], items.length);
  cabecera.items = items;
  return cabecera;
}

export async function eliminarRecepcionWorker(client, recepcionId) {
  await verificarTablasRecepcionWorker(client);
  const idNum = Number(recepcionId);
  if (!Number.isInteger(idNum) || idNum <= 0) {
    throw new Error(`NOT_FOUND: No existe ninguna recepción con ID ${recepcionId}.`);
  }

  const rs = await client.execute({
    sql: "SELECT id FROM compras_recepciones WHERE id = ?;",
    args: [idNum],
  });
  if (rs.rows.length === 0) {
    throw new Error(`NOT_FOUND: No existe ninguna recepción con ID ${recepcionId}.`);
  }

  await client.batch(
    [
      { sql: "DELETE FROM compras_recepciones_items WHERE recepcion_id = ?;", args: [idNum] },
      { sql: "DELETE FROM compras_recepciones WHERE id = ?;", args: [idNum] },
    ],
    "write"
  );

  return {
    status: "eliminada",
    id: idNum,
    mensaje: `Recepción #${idNum} eliminada correctamente.`,
  };
}

async function prepararStatementsUpsertAliasWorker(
  client,
  { preventista, cuit, razon_social_patron, palabras_clave, forzarPatron = false }
) {
  const prev = String(preventista || "").trim();
  const cuitNorm = normalizarCuitWorker(cuit);
  const rsNorm = razon_social_patron
    ? String(razon_social_patron).trim().replace(/\s+/g, " ").toUpperCase() || null
    : null;
  const kwNorm = palabras_clave
    ? String(palabras_clave).trim().replace(/\s+/g, " ") || null
    : null;

  if (!prev || prev.toLowerCase() === PROVEEDOR_SIN_BOLETA.toLowerCase() || (!cuitNorm && !rsNorm && !kwNorm)) {
    return [];
  }

  if (cuitNorm) {
    const rsCuit = await client.execute({
      sql: `SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave
            FROM proveedor_aliases
            WHERE REPLACE(REPLACE(COALESCE(cuit, ''), '-', ''), ' ', '') = ?
            ORDER BY id ASC
            LIMIT 1;`,
      args: [cuitNorm],
    });
    if (rsCuit.rows.length > 0) {
      const row = rsCuit.rows[0];
      const eid = Number(row.id);
      const oldPrev = String(row.preventista_real || "").trim();
      const oldRs = row.razon_social_patron && String(row.razon_social_patron).trim()
        ? String(row.razon_social_patron).trim()
        : null;
      const oldKw = row.palabras_clave && String(row.palabras_clave).trim()
        ? String(row.palabras_clave).trim()
        : null;
      let newRs;
      if (forzarPatron && rsNorm) {
        newRs = rsNorm;
      } else if (oldPrev.toLowerCase() === prev.toLowerCase() && oldRs) {
        newRs = oldRs;
      } else {
        newRs = rsNorm || oldRs;
      }
      const newKw = kwNorm !== null ? kwNorm : oldKw;
      return [
        {
          sql: `DELETE FROM proveedor_aliases
                WHERE id != ?
                  AND preventista_real = ?
                  AND COALESCE(cuit, '') = COALESCE(?, '')
                  AND COALESCE(razon_social_patron, '') = COALESCE(?, '');`,
          args: [eid, prev, cuitNorm, newRs],
        },
        {
          sql: `UPDATE proveedor_aliases
                SET preventista_real = ?, cuit = ?, razon_social_patron = ?, palabras_clave = ?
                WHERE id = ?;`,
          args: [prev, cuitNorm, newRs, newKw, eid],
        },
      ];
    }
  }

  if (!cuitNorm && rsNorm) {
    const rsPat = await client.execute({
      sql: `SELECT id, cuit, palabras_clave
            FROM proveedor_aliases
            WHERE LOWER(TRIM(COALESCE(razon_social_patron, ''))) = LOWER(TRIM(?))
            ORDER BY id ASC
            LIMIT 1;`,
      args: [rsNorm],
    });
    if (rsPat.rows.length > 0) {
      const row = rsPat.rows[0];
      const eid = Number(row.id);
      const oldCuit = normalizarCuitWorker(row.cuit);
      const oldKw = row.palabras_clave && String(row.palabras_clave).trim()
        ? String(row.palabras_clave).trim()
        : null;
      const newKw = kwNorm !== null ? kwNorm : oldKw;
      return [
        {
          sql: `DELETE FROM proveedor_aliases
                WHERE id != ?
                  AND preventista_real = ?
                  AND COALESCE(cuit, '') = COALESCE(?, '')
                  AND COALESCE(razon_social_patron, '') = COALESCE(?, '');`,
          args: [eid, prev, oldCuit, rsNorm],
        },
        {
          sql: `UPDATE proveedor_aliases
                SET preventista_real = ?, razon_social_patron = ?, palabras_clave = ?
                WHERE id = ?;`,
          args: [prev, rsNorm, newKw, eid],
        },
      ];
    }
  }

  const rsEx = await client.execute({
    sql: `SELECT id, palabras_clave
          FROM proveedor_aliases
          WHERE LOWER(TRIM(preventista_real)) = LOWER(TRIM(?))
            AND COALESCE(cuit, '') = COALESCE(?, '')
            AND LOWER(TRIM(COALESCE(razon_social_patron, ''))) = LOWER(TRIM(COALESCE(?, '')))
          LIMIT 1;`,
    args: [prev, cuitNorm, rsNorm],
  });
  if (rsEx.rows.length > 0) {
    const eid = Number(rsEx.rows[0].id);
    const oldKw = rsEx.rows[0].palabras_clave && String(rsEx.rows[0].palabras_clave).trim()
      ? String(rsEx.rows[0].palabras_clave).trim()
      : null;
    const newKw = kwNorm !== null ? kwNorm : oldKw;
    return [
      {
        sql: "UPDATE proveedor_aliases SET preventista_real = ?, palabras_clave = ? WHERE id = ?;",
        args: [prev, newKw, eid],
      },
    ];
  }

  return [
    {
      sql: `INSERT INTO proveedor_aliases (preventista_real, cuit, razon_social_patron, palabras_clave)
            VALUES (?, ?, ?, ?);`,
      args: [prev, cuitNorm, rsNorm, kwNorm],
    },
  ];
}

export async function listarAliasesPreventistasWorker(client) {
  await verificarTablasRecepcionWorker(client);
  const rs = await client.execute(
    `SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave, created_at
     FROM proveedor_aliases
     ORDER BY preventista_real COLLATE NOCASE ASC, id ASC;`
  );
  return {
    aliases: rs.rows.map((r) => ({
      id: Number(r.id),
      preventista_real: String(r.preventista_real),
      cuit: r.cuit !== null && r.cuit !== undefined ? String(r.cuit) : null,
      razon_social_patron:
        r.razon_social_patron !== null && r.razon_social_patron !== undefined
          ? String(r.razon_social_patron)
          : null,
      palabras_clave:
        r.palabras_clave !== null && r.palabras_clave !== undefined
          ? String(r.palabras_clave)
          : null,
      created_at: r.created_at ? String(r.created_at) : null,
    })),
  };
}

export async function guardarAliasPreventistaWorker(client, body) {
  await verificarTablasRecepcionWorker(client);
  const prev = String(body?.preventista_real || "").trim();
  if (!prev) {
    throw new Error("INVALID_INPUT: El campo 'preventista_real' es obligatorio.");
  }
  if (prev.toLowerCase() === PROVEEDOR_SIN_BOLETA.toLowerCase()) {
    throw new Error(`INVALID_INPUT: No se puede registrar un alias hacia '${PROVEEDOR_SIN_BOLETA}'.`);
  }

  const cuitNorm = normalizarCuitWorker(body?.cuit);
  const rsNorm = body?.razon_social_patron
    ? String(body.razon_social_patron).trim().replace(/\s+/g, " ").toUpperCase() || null
    : null;
  const kwNorm = body?.palabras_clave
    ? String(body.palabras_clave).trim().replace(/\s+/g, " ") || null
    : null;

  if (!cuitNorm && !rsNorm && !kwNorm) {
    throw new Error(
      "INVALID_INPUT: Debe indicar al menos CUIT, razón social o palabras clave para asociar el alias."
    );
  }

  const stmts = await prepararStatementsUpsertAliasWorker(client, {
    preventista: prev,
    cuit: cuitNorm,
    razon_social_patron: rsNorm,
    palabras_clave: kwNorm,
    forzarPatron: true,
  });
  if (stmts.length === 0) {
    throw new Error("INVALID_INPUT: No se pudo guardar el alias de preventista.");
  }

  await client.batch(stmts, "write");

  let findSql;
  let findArgs;
  if (cuitNorm) {
    findSql = `SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave, created_at
               FROM proveedor_aliases
               WHERE REPLACE(REPLACE(COALESCE(cuit, ''), '-', ''), ' ', '') = ?
               ORDER BY id DESC LIMIT 1;`;
    findArgs = [cuitNorm];
  } else if (rsNorm) {
    findSql = `SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave, created_at
               FROM proveedor_aliases
               WHERE LOWER(TRIM(COALESCE(razon_social_patron, ''))) = LOWER(TRIM(?))
               ORDER BY id DESC LIMIT 1;`;
    findArgs = [rsNorm];
  } else {
    findSql = `SELECT id, preventista_real, cuit, razon_social_patron, palabras_clave, created_at
               FROM proveedor_aliases
               WHERE LOWER(TRIM(preventista_real)) = LOWER(TRIM(?))
               ORDER BY id DESC LIMIT 1;`;
    findArgs = [prev];
  }

  const savedRs = await client.execute({ sql: findSql, args: findArgs });
  const r = savedRs.rows[0];
  return {
    alias: {
      id: Number(r.id),
      preventista_real: String(r.preventista_real),
      cuit: r.cuit !== null && r.cuit !== undefined ? String(r.cuit) : null,
      razon_social_patron:
        r.razon_social_patron !== null && r.razon_social_patron !== undefined
          ? String(r.razon_social_patron)
          : null,
      palabras_clave:
        r.palabras_clave !== null && r.palabras_clave !== undefined
          ? String(r.palabras_clave)
          : null,
      created_at: r.created_at ? String(r.created_at) : null,
    },
    mensaje: `Alias asociado correctamente a '${prev}'.`,
  };
}
