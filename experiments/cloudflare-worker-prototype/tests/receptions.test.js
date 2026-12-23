/**
 * Suite de paridad del Cloudflare Worker para Recepción de Mercadería (Migración 018):
 * - Extracción multimodal mockeada (sin llamadas reales a internet).
 * - Prorrateo exacto al centavo: Factura A (2 G SRL / Arcor) y Factura B + $0 (Salta Refrescos / Coca Cola).
 * - Desglose de combo (PROMO ULEV -> 12x Cerveza Norte 1L) + memoria en producto_proveedor_codigos.
 * - Carga manual sin boleta (Vendedor Ambulante).
 * - Sincronización atómica de catálogo (Mig 016/017), creación inline, RBAC (403), 503 sin GEMINI_API_KEY,
 *   listado, detalle y borrado en cascada.
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createClient } from "@libsql/client";
import { inicializarEsquemaCompleto, poblarDatosPrueba } from "../src/db/adapter.js";
import { GEMINI_FLASH_MODELS } from "../src/db/receptions.js";
import { ScramServer } from "../src/auth/scram.js";
import { handleRequest, generarJwt } from "../src/api/router.js";

const SAMPLE_B64 = Buffer.from("fake-invoice-image-bytes").toString("base64");

function makeGeminiMockFetch(payloadObj) {
  return async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(payloadObj) }],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
}

test("Worker Paridad Mig 018: Aliases, extracción mockeada, prorrateo exacto, desglose, catálogo, Vendedor Ambulante y RBAC", async () => {
  const dbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(dbClient);
  await poblarDatosPrueba(dbClient);

  const jwtSecret = crypto.randomBytes(32);
  const serverSecret = crypto.randomBytes(32);
  const scramServer = new ScramServer(new Map(), serverSecret);
  const adminToken = generarJwt("alan", "admin", jwtSecret, 3600);
  const operadorToken = generarJwt("cajero", "operador", jwtSecret, 3600);

  const dispatch = async (method, path, body = null, { token = adminToken, envExtra = {} } = {}) => {
    const env = {
      JWT_SECRET: jwtSecret,
      SCRAM_SERVER_SECRET: serverSecret,
      ...envExtra,
    };
    const init = {
      method,
      headers: new Headers({
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      }),
    };
    if (body !== null) init.body = JSON.stringify(body);
    const req = new Request(`http://127.0.0.1:8787${path}`, init);
    const resp = await handleRequest(req, env, dbClient, scramServer);
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  };

  // 1. Verificar 9 proveedor_aliases precargados
  const aliasesRs = await dbClient.execute("SELECT COUNT(*) as cnt FROM proveedor_aliases;");
  assert.equal(Number(aliasesRs.rows[0].cnt), 9);

  // 2. Sin GEMINI_API_KEY -> 503
  const noKeyRes = await dispatch("POST", "/api/receptions/extract", {
    files: [{ mime_type: "image/jpeg", data_base64: SAMPLE_B64 }],
  });
  assert.equal(noKeyRes.status, 503);
  assert.ok(String(noKeyRes.data.detail).includes("GEMINI_API_KEY"));

  // 3. RBAC: operador -> 403
  assert.equal((await dispatch("GET", "/api/receptions", null, { token: operadorToken })).status, 403);
  assert.equal(
    (
      await dispatch(
        "POST",
        "/api/receptions/extract",
        { files: [{ mime_type: "image/jpeg", data_base64: SAMPLE_B64 }] },
        { token: operadorToken, envExtra: { GEMINI_API_KEY: "test-key" } }
      )
    ).status,
    403
  );

  // 4. Factura A con IVA al pie (2 G SRL / Arcor: $3.721,15 -> $4.502,59)
  const mockFacturaA = {
    emisor_razon_social: "2 G SRL",
    emisor_cuit: "30-71616531-7",
    tipo_comprobante: "FACTURA A",
    numero_comprobante: "0003-00011223",
    condicion_pago: "CONTADO",
    subtotal_items: 3721.15,
    impuestos_percepciones: 781.44,
    total_final: 4502.59,
    items: [
      { codigo_proveedor: "101", descripcion: "TOKIN X24", cantidad: 1, importe_linea: 2210.5, es_informativo_cero: false },
      { codigo_proveedor: "102", descripcion: "MISKY BOLSA", cantidad: 1, importe_linea: 1510.65, es_informativo_cero: false },
    ],
  };
  const extA = await dispatch(
    "POST",
    "/api/receptions/extract/",
    { files: [{ mime_type: "image/jpeg", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: makeGeminiMockFetch(mockFacturaA) } }
  );
  assert.equal(extA.status, 200);
  assert.equal(extA.data.preventista_sugerido, "Arcor");
  assert.equal(extA.data.total_final, 4502.59);
  const sumProrrA = Number(
    extA.data.items.reduce((acc, it) => acc + Number(it.importe_prorrateado), 0).toFixed(2)
  );
  assert.equal(sumProrrA, 4502.59);

  // 5. Factura B Salta Refrescos / Coca Cola ($48.918,07 -> $49.465,51) + línea informativa $0
  const mockFacturaB = {
    emisor_razon_social: "SALTA REFRESCOS S.A.",
    emisor_cuit: "30518408689",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0015-00077889",
    subtotal_items: 48918.07,
    impuestos_percepciones: 547.44,
    total_final: 49465.51,
    items: [
      { codigo_proveedor: "99", descripcion: "PEDIDO AC DIGITAL", cantidad: 1, importe_linea: 0, es_informativo_cero: true },
      { codigo_proveedor: "501", descripcion: "COCA COLA 2.25L", cantidad: 2, importe_linea: 25410.07, es_informativo_cero: false },
      { codigo_proveedor: "502", descripcion: "SPRITE 2.25L", cantidad: 1, importe_linea: 12508.0, es_informativo_cero: false },
      { codigo_proveedor: "503", descripcion: "FANTA 1.5L", cantidad: 1, importe_linea: 11000.0, es_informativo_cero: false },
    ],
  };
  const extB = await dispatch(
    "POST",
    "/api/receptions/extract",
    {
      files: [
        { mime_type: "image/jpeg", data_base64: SAMPLE_B64 },
        { mime_type: "image/jpeg", data_base64: SAMPLE_B64 },
      ],
    },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: makeGeminiMockFetch(mockFacturaB) } }
  );
  assert.equal(extB.status, 200);
  assert.equal(extB.data.preventista_sugerido, "Coca Cola");
  assert.equal(extB.data.items[0].incluido, false);
  assert.equal(extB.data.items[0].importe_prorrateado, 0);
  const sumProrrB = Number(
    extB.data.items
      .filter((i) => i.incluido)
      .reduce((acc, it) => acc + Number(it.importe_prorrateado), 0)
      .toFixed(2)
  );
  assert.equal(sumProrrB, 49465.51);

  // 6. Desglose PROMO ULEV (Norte 004999 -> 12x Cerveza Norte 1L) + producto nuevo inline + Promo válida
  const pCerveza = await dispatch("POST", "/api/catalog", {
    nombre: "Cerveza Norte 1L",
    categoria: "Bebidas con Alcohol",
    proveedor: "Vinería Tonel",
    unidad: "Unidad",
    costo_normal: 1600,
    costo_promo: 1300,
    precio_venta: 2400,
  });
  assert.equal(pCerveza.status, 201);
  const cervezaId = pCerveza.data.id_producto;

  // Promo inválida (promo >= normal) debe fallar con 400 sin dejar filas en compras_recepciones
  const badPromo = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-03",
    preventista: "Norte",
    total_final: 24000,
    items: [
      {
        descripcion_comprobante: "CERVEZA PROMO MALA",
        producto_id: cervezaId,
        cantidad: 1,
        unidades_por_bulto: 12,
        importe_linea_raw: 24000, // 2000 >= 1600 normal
        tipo_costo: "promo",
        actualizar_catalogo: true,
      },
    ],
  });
  assert.equal(badPromo.status, 400);
  const cntAfterBad = await dbClient.execute("SELECT COUNT(*) as c FROM compras_recepciones;");
  assert.equal(Number(cntAfterBad.rows[0].c), 0);

  // Guardado exitoso: Normal limpia promo en cervezaId + crea producto nuevo inline
  const saveRes = await dispatch("POST", "/api/receptions/", {
    fecha_recepcion: "2026-12-03",
    preventista: "Norte",
    emisor_razon_social: "ZACARIAS PEJINAKIS",
    emisor_cuit: "30652910234",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0001-00055511",
    total_final: 21000,
    items: [
      {
        codigo_proveedor: "004999",
        descripcion_comprobante: "PROMO ULEV",
        producto_id: cervezaId,
        es_desglose: true,
        grupo_desglose: "grp-ulev",
        cantidad_linea_original: 1,
        cantidad: 1,
        unidades_por_bulto: 12,
        importe_linea_raw: 18600,
        importe_prorrateado: 18600, // 1550 normal
        tipo_costo: "normal",
        actualizar_catalogo: true,
        activar_como_actual: true,
      },
      {
        descripcion_comprobante: "HIELO ROLITO 2KG",
        crear_producto_nuevo: {
          nombre: "Hielo Rolito 2kg",
          categoria: "Bebidas e Infusiones",
          unidad: "Paquete",
          precio_venta: 1500,
        },
        cantidad: 3,
        unidades_por_bulto: 1,
        importe_linea_raw: 2400,
        importe_prorrateado: 2400, // 800/u
        tipo_costo: "normal",
      },
    ],
  });
  assert.equal(saveRes.status, 201);
  assert.equal(saveRes.data.costos_actualizados, 1);
  assert.equal(saveRes.data.productos_creados, 1);

  const cervAfter = await dispatch("GET", `/api/catalog/${cervezaId}`);
  assert.equal(cervAfter.data.proveedor, "Norte");
  assert.equal(cervAfter.data.costo, 1550);
  assert.equal(cervAfter.data.costo_normal, 1550);
  assert.equal(cervAfter.data.costo_promo, null);

  // Segundo escaneo con mismo código 004999 -> recupera memoria y marca posible_duplicado
  const mockNorte2 = {
    emisor_razon_social: "ZACARIAS PEJINAKIS",
    emisor_cuit: "30652910234",
    numero_comprobante: "0001-00055511",
    subtotal_items: 19200,
    impuestos_percepciones: 0,
    total_final: 19200,
    items: [
      { codigo_proveedor: "004999", descripcion: "PROMO ULEV", cantidad: 1, importe_linea: 19200, es_informativo_cero: false },
    ],
  };
  const extNorte2 = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "image/jpeg", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: makeGeminiMockFetch(mockNorte2) } }
  );
  assert.equal(extNorte2.status, 200);
  assert.equal(extNorte2.data.posible_duplicado, true);
  assert.equal(extNorte2.data.items[0].vinculo_memorizado, true);
  assert.equal(extNorte2.data.items[0].producto_id, cervezaId);
  assert.equal(extNorte2.data.items[0].unidades_por_bulto, 12);
  assert.equal(extNorte2.data.items[0].costo_unitario_final, 1600);

  // 7. Carga manual sin boleta -> preventista elegible (ej. "Panadería") y rechazo de preventista vacío
  const emptyManualRes = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-03",
    preventista: "   ",
    es_sin_boleta: true,
    total_final: 9000,
    items: [
      {
        descripcion_comprobante: "Pan francés",
        cantidad: 3,
        unidades_por_bulto: 1,
        importe_linea_raw: 9000,
        tipo_costo: "normal",
        actualizar_catalogo: false,
      },
    ],
  });
  assert.equal(emptyManualRes.status, 400);

  const manualRes = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-03",
    preventista: "Panadería",
    es_sin_boleta: true,
    condicion_pago: "Efectivo",
    total_final: 9000,
    observaciones: "Panadería diaria mañana",
    items: [
      {
        descripcion_comprobante: "Facturas x docena",
        cantidad: 3,
        unidades_por_bulto: 1,
        importe_linea_raw: 9000,
        tipo_costo: "normal",
        actualizar_catalogo: false,
      },
    ],
  });
  assert.equal(manualRes.status, 201);
  assert.equal(manualRes.data.recepcion.preventista, "Panadería");
  assert.equal(manualRes.data.recepcion.es_sin_boleta, true);
  assert.equal(manualRes.data.recepcion.condicion_pago, "Efectivo");

  // 8. Listado con resumen, detalle y eliminación en cascada
  const listRes = await dispatch("GET", "/api/receptions");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.total, 2);
  assert.ok(listRes.data.resumen);
  assert.equal(listRes.data.resumen.cantidad_total, 2);
  assert.equal(listRes.data.resumen.efectivo_total, 9000);
  assert.equal(listRes.data.resumen.otros_total, 21000);

  const recId = saveRes.data.recepcion.id;
  const detRes = await dispatch("GET", `/api/receptions/${recId}`);
  assert.equal(detRes.status, 200);
  assert.equal(detRes.data.items.length, 2);

  const delRes = await dispatch("DELETE", `/api/receptions/${recId}`);
  assert.equal(delRes.status, 200);
  assert.equal((await dispatch("GET", `/api/receptions/${recId}`)).status, 404);
  // Producto sigue intacto tras eliminar recepción
  assert.equal((await dispatch("GET", `/api/catalog/${cervezaId}`)).status, 200);

  // 9. Orden limpio de modelos, sin thinkingConfig, salto directo ante HTTP 404 y reintento 400 sin responseSchema
  assert.deepEqual(GEMINI_FLASH_MODELS, [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
  ]);

  const calledUrls = [];
  const sentConfigs = [];
  const fallbackFetch = async (url, init) => {
    calledUrls.push(url);
    const parsedBody = JSON.parse(init.body);
    sentConfigs.push(parsedBody.generationConfig);
    assert.equal("temperature" in parsedBody.generationConfig, false);
    assert.equal("thinkingConfig" in parsedBody.generationConfig, false);
    if (calledUrls.length === 1) {
      return new Response(
        JSON.stringify({ error: { code: 404, message: "models/gemini-3.5-flash-lite is not found" } }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }
    if (calledUrls.length === 2) {
      // Simula HTTP 400 genérico (no API key) -> reintenta mismo modelo una vez sin responseSchema
      return new Response(
        JSON.stringify({ error: { code: 400, message: "Request contains an invalid argument." } }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "thinking..." },
                { text: JSON.stringify(mockFacturaA) },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const extFallback = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: fallbackFetch, GEMINI_RETRY_DELAY_MS: 0 } }
  );
  assert.equal(extFallback.status, 200);
  assert.equal(calledUrls.length, 3);
  assert.ok(calledUrls[0].includes("gemini-3.5-flash-lite:generateContent"));
  assert.ok(calledUrls[1].includes("gemini-3.8-flash:generateContent"));
  assert.ok(calledUrls[2].includes("gemini-3.8-flash:generateContent"));
  assert.equal("responseSchema" in sentConfigs[0], true);
  assert.equal("responseSchema" in sentConfigs[1], true);
  assert.equal("responseSchema" in sentConfigs[2], false);
  assert.equal(sentConfigs[2].responseMimeType, "application/json");

  // Error HTTP 400 de API key inválida sale de inmediato (1 llamada), incluye error.details y jamás filtra GEMINI_API_KEY
  const secretKey = "AIzaSyWorkerSecretKeyNeverExpose123";
  let calls400Key = 0;
  const errFetch400 = async () => {
    calls400Key += 1;
    return new Response(
      JSON.stringify({
        error: {
          code: 400,
          message: `API key invalid (${secretKey}). Check AI Studio.`,
          details: [{ reason: "API_KEY_INVALID" }],
        },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  };
  const extErr400 = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: secretKey, GEMINI_FETCH: errFetch400, GEMINI_RETRY_DELAY_MS: 0 } }
  );
  assert.equal(calls400Key, 1);
  assert.equal(extErr400.status, 502);
  assert.ok(String(extErr400.data.detail).includes("HTTP 400"));
  assert.ok(String(extErr400.data.detail).includes("API key invalid"));
  assert.ok(String(extErr400.data.detail).includes("API_KEY_INVALID"));
  assert.equal(String(extErr400.data.detail).includes(secretKey), false);

  // 10. Reintento corto ante 503 (hasta 2 intentos por modelo) y salto al siguiente modelo si persiste
  const calledUrls503Once = [];
  const fetch503Once = async (url) => {
    calledUrls503Once.push(url);
    if (calledUrls503Once.length === 1) {
      return new Response(
        JSON.stringify({ error: { code: 503, message: "High demand momentary spike" } }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(mockFacturaA) }] } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  const ext503Once = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: fetch503Once, GEMINI_RETRY_DELAY_MS: 5 } }
  );
  assert.equal(ext503Once.status, 200);
  assert.equal(calledUrls503Once.length, 2);
  assert.ok(calledUrls503Once[0].includes("gemini-3.5-flash-lite:generateContent"));
  assert.ok(calledUrls503Once[1].includes("gemini-3.5-flash-lite:generateContent"));

  const calledUrls503 = [];
  const fallback503Fetch = async (url) => {
    calledUrls503.push(url);
    if (calledUrls503.length <= 2) {
      return new Response(
        JSON.stringify({
          error: {
            code: 503,
            message: "This model is currently experiencing high demand. Please try again later.",
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(mockFacturaA) }],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const ext503 = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: fallback503Fetch, GEMINI_RETRY_DELAY_MS: 0 } }
  );
  assert.equal(ext503.status, 200);
  assert.equal(calledUrls503.length, 3);
  assert.ok(calledUrls503[0].includes("gemini-3.5-flash-lite:generateContent"));
  assert.ok(calledUrls503[1].includes("gemini-3.5-flash-lite:generateContent"));
  assert.ok(calledUrls503[2].includes("gemini-3.8-flash:generateContent"));
  assert.equal(ext503.data.total_final, 4502.59);

  // Error 401/403 sale de inmediato en la primera llamada sin recorrer la cadena
  const calledUrls403 = [];
  const fetch403 = async (url) => {
    calledUrls403.push(url);
    return new Response(
      JSON.stringify({ error: { code: 403, message: "Permission denied" } }),
      { status: 403, headers: { "Content-Type": "application/json" } }
    );
  };
  const ext403 = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: fetch403, GEMINI_RETRY_DELAY_MS: 0 } }
  );
  assert.equal(ext403.status, 502);
  assert.equal(calledUrls403.length, 1);
  assert.ok(String(ext403.data.detail).includes("HTTP 403"));

  // 11. GET/POST /api/receptions/aliases + upsert limpio de alias al guardar + alias_encontrado en re-extracción
  const listAliasesInit = await dispatch("GET", "/api/receptions/aliases/");
  assert.equal(listAliasesInit.status, 200);
  assert.ok(listAliasesInit.data.aliases.length >= 9);

  const mockDonPedro = {
    emisor_razon_social: "DISTRIBUIDORA DON PEDRO S.R.L.",
    emisor_cuit: "30-70965418-3",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0002-00019999",
    condicion_pago: "CONTADO",
    subtotal_items: 30000,
    impuestos_percepciones: 0,
    total_final: 30000,
    items: [
      {
        codigo_proveedor: "200090",
        descripcion: "SECCO POMELO 1500X6",
        cantidad: 4,
        importe_linea: 30000,
        es_informativo_cero: false,
      },
    ],
  };

  const extDp1 = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: makeGeminiMockFetch(mockDonPedro) } }
  );
  assert.equal(extDp1.status, 200);
  assert.equal(extDp1.data.alias_encontrado, false);
  assert.equal(extDp1.data.preventista_sugerido, "DISTRIBUIDORA DON PEDRO S.R.L.");

  // POST /api/receptions/aliases guarda alias inicial y guardarRecepcion permite corregirlo sin conflicto UNIQUE
  const aliasPost1 = await dispatch("POST", "/api/receptions/aliases/", {
    preventista_real: "Don Pedro Temporal",
    cuit: "30-70965418-3",
    razon_social_patron: "DISTRIBUIDORA DON PEDRO S.R.L.",
  });
  assert.equal(aliasPost1.status, 200);
  assert.equal(aliasPost1.data.alias.preventista_real, "Don Pedro Temporal");

  const saveSecco = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-03",
    preventista: "Secco",
    emisor_razon_social: "DISTRIBUIDORA DON PEDRO S.R.L.",
    emisor_cuit: "30-70965418-3",
    condicion_pago: "Mixto (Efectivo $20.000 + Transf. $10.000)",
    total_final: 30000,
    recordar_alias: true,
    items: [
      {
        codigo_proveedor: "200090",
        descripcion_comprobante: "SECCO POMELO 1500X6",
        cantidad: 4,
        unidades_por_bulto: 6,
        importe_linea_raw: 30000,
        actualizar_catalogo: false,
      },
    ],
  });
  assert.equal(saveSecco.status, 201);
  assert.equal(
    saveSecco.data.recepcion.condicion_pago,
    "Mixto (Efectivo $20.000 + Transf. $10.000)"
  );

  const extDp2 = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: makeGeminiMockFetch(mockDonPedro) } }
  );
  assert.equal(extDp2.status, 200);
  assert.equal(extDp2.data.alias_encontrado, true);
  assert.equal(extDp2.data.alias_criterio, "cuit");
  assert.equal(extDp2.data.preventista_sugerido, "Secco");

  // 12. Paridad V4: PVP manual + regla estricta fecha_precio_actualizado, presentaciones múltiples
  //     sin duplicar gasto (Condar Café Bonafide #121 y #122), memoria presentaciones_sugeridas
  //     resiliente a IDs eliminados y validación atómica previa sin escrituras parciales.
  const fechaPrevia122 = "2026-10-01T12:00:00Z";
  await dbClient.execute({
    sql: `INSERT INTO productos (
            id, nombre, categoria, proveedor, unidad,
            costo, costo_normal, costo_promo, precio_dia, precio_noche,
            activo, fecha_costo_actualizado, fecha_precio_actualizado
          )
          VALUES
            (121, 'Caja X 18 Saquitos Bonafide Sensaciones', 'Bebidas e Infusiones', 'General', 'Unidad',
             3500, 3500, NULL, 5000, 5000, 1, '2026-09-15T10:00:00Z', NULL),
            (122, 'Saquito Café Bonafide Unidad', 'Bebidas e Infusiones', 'General', 'Unidad',
             200, 200, NULL, 300, 300, 1, '2026-09-15T10:00:00Z', ?);`,
    args: [fechaPrevia122],
  });

  const saveBonafide = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-06",
    preventista: "Condar",
    emisor_razon_social: "CONDAR DISTRIBUCIONES S.A.",
    emisor_cuit: "30-71122334-5",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0003-00088100",
    condicion_pago: "Efectivo",
    total_final: 3900,
    recordar_alias: true,
    items: [
      {
        incluido: true,
        codigo_proveedor: "4001",
        descripcion_comprobante: "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
        producto_id: 121,
        cantidad: 1,
        unidades_por_bulto: 1,
        importe_linea_raw: 3900,
        tipo_costo: "normal",
        precio_venta: 5200,
        actualizar_catalogo: true,
        activar_preventista: true,
        presentaciones: [
          {
            producto_id: 122,
            unidades_por_bulto: 18,
            costo_unitario_final: 216.67,
            tipo_costo: "normal",
            precio_venta: 300,
            actualizar_catalogo: true,
            activar_preventista: true,
          },
        ],
      },
    ],
  });
  assert.equal(saveBonafide.status, 201);
  assert.equal(saveBonafide.data.productos_actualizados, 2);
  assert.equal(saveBonafide.data.costos_actualizados, 2);
  assert.equal(saveBonafide.data.precios_venta_actualizados, 1);
  assert.equal(saveBonafide.data.items_guardados, 2);
  assert.equal(saveBonafide.data.recepcion.total_final, 3900);

  const recBonafideId = saveBonafide.data.recepcion.id;
  const sumItemsRs = await dbClient.execute({
    sql: `SELECT ROUND(SUM(importe_prorrateado), 2) as sum_prorr,
                 ROUND(SUM(importe_linea_raw), 2) as sum_raw
          FROM compras_recepciones_items
          WHERE recepcion_id = ?;`,
    args: [recBonafideId],
  });
  assert.equal(Number(sumItemsRs.rows[0].sum_prorr), 3900);
  assert.equal(Number(sumItemsRs.rows[0].sum_raw), 3900);

  const itemsBonafide = saveBonafide.data.recepcion.items;
  assert.equal(itemsBonafide.length, 2);
  assert.equal(itemsBonafide[0].producto_id, 121);
  assert.equal(itemsBonafide[0].es_desglose, false);
  assert.equal(itemsBonafide[0].costo_unitario_final, 3900);
  assert.equal(itemsBonafide[1].producto_id, 122);
  assert.equal(itemsBonafide[1].es_desglose, 2);
  assert.equal(itemsBonafide[1].importe_linea_raw, 0);
  assert.equal(itemsBonafide[1].importe_prorrateado, 0);
  assert.equal(itemsBonafide[1].costo_unitario_final, 216.67);

  const p121Rs = await dbClient.execute({
    sql: "SELECT costo, precio_dia, proveedor, fecha_precio_actualizado FROM productos WHERE id = 121;",
  });
  assert.equal(Number(p121Rs.rows[0].costo), 3900);
  assert.equal(Number(p121Rs.rows[0].precio_dia), 5200);
  assert.equal(p121Rs.rows[0].proveedor, "Condar");
  assert.ok(p121Rs.rows[0].fecha_precio_actualizado);

  const p122Rs = await dbClient.execute({
    sql: "SELECT costo, precio_dia, proveedor, fecha_precio_actualizado FROM productos WHERE id = 122;",
  });
  assert.equal(Number(p122Rs.rows[0].costo), 216.67);
  assert.equal(Number(p122Rs.rows[0].precio_dia), 300);
  assert.equal(p122Rs.rows[0].proveedor, "Condar");
  assert.equal(p122Rs.rows[0].fecha_precio_actualizado, fechaPrevia122);

  // Segunda extracción con código 4001 hidrata presentaciones_sugeridas e ignora IDs inexistentes
  await dbClient.execute({
    sql: `UPDATE producto_proveedor_codigos
          SET desglose_json = '{"tipo":"presentaciones","items":[{"producto_id":888888,"unidades_por_bulto":6,"tipo_costo":"normal"},{"producto_id":122,"unidades_por_bulto":18,"tipo_costo":"normal"}]}'
          WHERE codigo_proveedor = '4001';`,
  });

  const mockCondar = {
    emisor_razon_social: "CONDAR DISTRIBUCIONES S.A.",
    emisor_cuit: "30-71122334-5",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0003-00088101",
    condicion_pago: "CONTADO",
    subtotal_items: 3900,
    impuestos_percepciones: 0,
    total_final: 3900,
    items: [
      {
        codigo_proveedor: "4001",
        descripcion: "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
        cantidad: 1,
        importe_linea: 3900,
        es_informativo_cero: false,
      },
    ],
  };

  const extCondar = await dispatch(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "application/pdf", data_base64: SAMPLE_B64 }] },
    { envExtra: { GEMINI_API_KEY: "test-key", GEMINI_FETCH: makeGeminiMockFetch(mockCondar) } }
  );
  assert.equal(extCondar.status, 200);
  const itemExtCondar = extCondar.data.items[0];
  assert.equal(itemExtCondar.producto_id, 121);
  assert.equal(itemExtCondar.presentaciones_sugeridas.length, 1);
  assert.equal(itemExtCondar.presentaciones_sugeridas[0].producto_id, 122);
  assert.equal(itemExtCondar.presentaciones_sugeridas[0].unidades_por_bulto, 18);
  assert.equal(itemExtCondar.presentaciones_sugeridas[0].costo_unitario_final, 216.67);

  // Validaciones previas atómicas: producto_id duplicado y PVP <= 0
  const recsBeforeErrRs = await dbClient.execute("SELECT COUNT(*) as c FROM compras_recepciones;");
  const recsBeforeErr = Number(recsBeforeErrRs.rows[0].c);

  const dupPresRes = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-06",
    preventista: "Condar",
    total_final: 4500,
    items: [
      {
        descripcion_comprobante: "CAFE BONAFIDE",
        producto_id: 121,
        cantidad: 1,
        unidades_por_bulto: 1,
        importe_linea_raw: 4500,
        precio_venta: 5600,
        actualizar_catalogo: true,
        presentaciones: [
          {
            producto_id: 121,
            unidades_por_bulto: 18,
            precio_venta: 350,
            actualizar_catalogo: true,
          },
        ],
      },
    ],
  });
  assert.equal(dupPresRes.status, 400);

  const zeroPvpRes = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-06",
    preventista: "Condar",
    total_final: 4500,
    items: [
      {
        descripcion_comprobante: "CAFE BONAFIDE",
        producto_id: 121,
        cantidad: 1,
        unidades_por_bulto: 1,
        importe_linea_raw: 4500,
        precio_venta: 5600,
        actualizar_catalogo: true,
        presentaciones: [
          {
            producto_id: 122,
            unidades_por_bulto: 18,
            precio_venta: 0,
            actualizar_catalogo: true,
          },
        ],
      },
    ],
  });
  assert.equal(zeroPvpRes.status, 400);

  const recsAfterErrRs = await dbClient.execute("SELECT COUNT(*) as c FROM compras_recepciones;");
  assert.equal(Number(recsAfterErrRs.rows[0].c), recsBeforeErr);
  const p121AfterErrRs = await dbClient.execute("SELECT costo, precio_dia FROM productos WHERE id = 121;");
  assert.equal(Number(p121AfterErrRs.rows[0].costo), 3900);
  assert.equal(Number(p121AfterErrRs.rows[0].precio_dia), 5200);
});

test("Worker Regresión Subrequests O(1): POST /api/receptions y POST /api/receptions/extract con 25 ítems + presentaciones + 2 productos nuevos", async () => {
  const { createClient: createWebClient } = await import("@libsql/client/web");

  // 1. Verificar que @libsql/client/web envía cada batch ("read" y "write") en 1 único fetch() a /v2/pipeline
  const pipelineFetches = [];
  const mockPipelineFetch = async (input, init) => {
    const u = typeof input === "string" ? input : input.url;
    const bodyText = init?.body ? String(init.body) : (input instanceof Request ? await input.clone().text() : "");
    const parsedBody = bodyText ? JSON.parse(bodyText) : null;
    pipelineFetches.push({ url: u, reqTypes: (parsedBody?.requests || []).map((r) => r.type) });
    const results = (parsedBody?.requests || []).map((r) => {
      if (r.type === "batch") {
        return {
          type: "ok",
          response: {
            type: "batch",
            result: {
              step_results: r.batch.steps.map(() => ({
                cols: [{ name: "id" }],
                rows: [[{ type: "integer", value: "1" }]],
                affected_row_count: 1,
                last_insert_rowid: "1",
              })),
              step_errors: r.batch.steps.map(() => null),
            },
          },
        };
      }
      return { type: "ok", response: { type: r.type } };
    });
    return new Response(JSON.stringify({ baton: null, base_url: null, results }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const webClient = createWebClient({
    url: "https://mock-turso.example.turso.io",
    authToken: "mock-token",
    fetch: mockPipelineFetch,
  });
  await webClient.batch(["SELECT 1", "SELECT 2", "SELECT 3"], "read");
  await webClient.batch(["INSERT INTO t VALUES (1)", "UPDATE t SET x = 2"], "write");
  assert.equal(pipelineFetches.length, 2, "Cada batch (read/write) debe consumir exactamente 1 fetch HTTP");
  assert.ok(pipelineFetches[0].url.endsWith("/v2/pipeline"));
  assert.ok(pipelineFetches[1].url.endsWith("/v2/pipeline"));

  // 2. Preparar base en memoria con 23 productos principales + 5 productos de presentación (28 existentes)
  const rawDbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(rawDbClient);
  await poblarDatosPrueba(rawDbClient);

  const fechaPrecioBase = "2026-08-01T10:00:00Z";
  const seedStmts = [];
  for (let i = 1; i <= 23; i++) {
    const pid = 500 + i;
    const costoBase = 1000 + i * 10;
    const pvpBase = 1500 + i * 20;
    seedStmts.push({
      sql: `INSERT INTO productos (
              id, nombre, categoria, proveedor, unidad,
              costo, costo_normal, costo_promo, precio_dia, precio_noche,
              activo, fecha_costo_actualizado, fecha_precio_actualizado
            )
            VALUES (?, ?, 'Almacén', 'General', 'Unidad', ?, ?, NULL, ?, ?, 1, ?, ?);`,
      args: [pid, `Prod Yaguar ${i}`, costoBase, costoBase, pvpBase, pvpBase, fechaPrecioBase, fechaPrecioBase],
    });
  }
  for (let p = 1; p <= 5; p++) {
    const presPid = 600 + p;
    seedStmts.push({
      sql: `INSERT INTO productos (
              id, nombre, categoria, proveedor, unidad,
              costo, costo_normal, costo_promo, precio_dia, precio_noche,
              activo, fecha_costo_actualizado, fecha_precio_actualizado
            )
            VALUES (?, ?, 'Almacén', 'General', 'Unidad', 100, 100, NULL, 200, 200, 1, ?, ?);`,
      args: [presPid, `Pres Unidad Yaguar ${p}`, fechaPrecioBase, fechaPrecioBase],
    });
  }
  await rawDbClient.batch(seedStmts, "write");

  // Wrapper instrumentado para contar subrequests reales a Turso (cada execute o batch = 1 subrequest HTTP)
  const counter = { execute: 0, batch: 0, total: 0, log: [] };
  const resetCounter = () => {
    counter.execute = 0;
    counter.batch = 0;
    counter.total = 0;
    counter.log = [];
  };
  const countedClient = {
    async execute(stmt) {
      counter.execute += 1;
      counter.total += 1;
      counter.log.push({ type: "execute" });
      return rawDbClient.execute(stmt);
    },
    async batch(stmts, mode) {
      counter.batch += 1;
      counter.total += 1;
      counter.log.push({ type: "batch", mode, count: stmts.length });
      return rawDbClient.batch(stmts, mode);
    },
  };

  const jwtSecret = crypto.randomBytes(32);
  const serverSecret = crypto.randomBytes(32);
  const scramServer = new ScramServer(new Map(), serverSecret);
  const adminToken = generarJwt("alan", "admin", jwtSecret, 3600);

  const dispatchCounted = async (method, path, body = null, envExtra = {}) => {
    const env = {
      JWT_SECRET: jwtSecret,
      SCRAM_SERVER_SECRET: serverSecret,
      ...envExtra,
    };
    const req = new Request(`http://127.0.0.1:8787${path}`, {
      method,
      headers: new Headers({
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      }),
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const resp = await handleRequest(req, env, countedClient, scramServer);
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  };

  // 3. Construir factura grande de 25 ítems: 23 existentes (5 con presentaciones) + 2 productos nuevos
  const items25 = [];
  let sumRaw = 0;
  for (let i = 1; i <= 23; i++) {
    const pid = 500 + i;
    const impRaw = 2400 + i * 100;
    sumRaw += impRaw;
    const pvpBase = 1500 + i * 20;
    // Ítems impares cambian PVP (+150); ítems pares mantienen exactamente el mismo PVP
    const pvpEnviado = i % 2 === 1 ? pvpBase + 150 : pvpBase;
    const itemObj = {
      incluido: true,
      codigo_proveedor: `YAG-${String(i).padStart(3, "0")}`,
      descripcion_comprobante: `ARTICULO YAGUAR ${i} X2`,
      producto_id: pid,
      cantidad: 2,
      unidades_por_bulto: 1,
      importe_linea_raw: impRaw,
      tipo_costo: "normal",
      precio_venta: pvpEnviado,
      actualizar_catalogo: true,
      activar_preventista: true,
    };
    if (i <= 5) {
      itemObj.presentaciones = [
        {
          producto_id: 600 + i,
          unidades_por_bulto: 12,
          tipo_costo: "normal",
          precio_venta: i === 1 ? 250 : 200, // solo pres #1 cambia PVP
          actualizar_catalogo: true,
          activar_preventista: true,
        },
      ];
    }
    items25.push(itemObj);
  }

  // + 2 productos nuevos inline (ítems #24 y #25)
  items25.push({
    incluido: true,
    codigo_proveedor: "YAG-024",
    descripcion_comprobante: "NUEVO YAGUAR ALFA X6",
    crear_producto_nuevo: {
      nombre: "Nuevo Yaguar Alfa",
      categoria: "Almacén",
      unidad: "Unidad",
      precio_venta: 1950,
    },
    cantidad: 1,
    unidades_por_bulto: 6,
    importe_linea_raw: 7200,
    tipo_costo: "normal",
  });
  sumRaw += 7200;

  items25.push({
    incluido: true,
    codigo_proveedor: "YAG-025",
    descripcion_comprobante: "NUEVO YAGUAR BETA X10",
    crear_producto_nuevo: {
      nombre: "Nuevo Yaguar Beta",
      categoria: "Almacén",
      unidad: "Unidad",
      precio_venta: 1250,
    },
    cantidad: 1,
    unidades_por_bulto: 10,
    importe_linea_raw: 8500,
    tipo_costo: "normal",
  });
  sumRaw += 8500;

  // Total final con percepción/impuesto extra para ejercitar prorrateo exacto al centavo
  const totalFinalFactura = Number((sumRaw + 1735.47).toFixed(2));

  resetCounter();
  const saveBig = await dispatchCounted("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-07",
    preventista: "Yaguar",
    emisor_razon_social: "SUPERMERCADOS MAYORISTAS YAGUAR S.A.",
    emisor_cuit: "30-61122334-9",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0012-00099881",
    condicion_pago: "Transferencia",
    total_final: totalFinalFactura,
    recordar_alias: true,
    items: items25,
  });

  assert.equal(saveBig.status, 201);
  assert.ok(
    counter.total <= 5,
    `POST /api/receptions con 25 ítems + 5 presentaciones + 2 nuevos debe consumir <= 5 subrequests (consumió ${counter.total})`
  );
  assert.equal(counter.total, 3, `Esperado exactamente 3 subrequests batch en guardado (fue ${counter.total})`);

  // Verificar persistencia completa
  assert.equal(saveBig.data.productos_creados, 2);
  assert.equal(saveBig.data.costos_actualizados, 28); // 23 principales + 5 presentaciones
  assert.equal(saveBig.data.precios_venta_actualizados, 13); // 12 impares (1..23) + 1 presentación (#1)
  assert.equal(saveBig.data.items_guardados, 30); // 25 principales + 5 presentaciones (es_desglose=2)

  const bigRecId = saveBig.data.recepcion.id;
  const sumProrrRs = await rawDbClient.execute({
    sql: "SELECT ROUND(SUM(importe_prorrateado), 2) as sum_prorr, COUNT(*) as cnt FROM compras_recepciones_items WHERE recepcion_id = ?;",
    args: [bigRecId],
  });
  assert.equal(Number(sumProrrRs.rows[0].sum_prorr), totalFinalFactura);
  assert.equal(Number(sumProrrRs.rows[0].cnt), 30);

  // Verificar PVP + fecha_precio_actualizado selectiva
  const p501Rs = await rawDbClient.execute("SELECT proveedor, precio_dia, fecha_precio_actualizado FROM productos WHERE id = 501;");
  assert.equal(p501Rs.rows[0].proveedor, "Yaguar");
  assert.equal(Number(p501Rs.rows[0].precio_dia), 1670); // 1520 + 150
  assert.notEqual(p501Rs.rows[0].fecha_precio_actualizado, fechaPrecioBase);

  const p502Rs = await rawDbClient.execute("SELECT proveedor, precio_dia, fecha_precio_actualizado FROM productos WHERE id = 502;");
  assert.equal(p502Rs.rows[0].proveedor, "Yaguar");
  assert.equal(Number(p502Rs.rows[0].precio_dia), 1540); // sin cambios
  assert.equal(p502Rs.rows[0].fecha_precio_actualizado, fechaPrecioBase);

  const p601Rs = await rawDbClient.execute("SELECT proveedor, precio_dia, fecha_precio_actualizado FROM productos WHERE id = 601;");
  assert.equal(p601Rs.rows[0].proveedor, "Yaguar");
  assert.equal(Number(p601Rs.rows[0].precio_dia), 250);
  assert.notEqual(p601Rs.rows[0].fecha_precio_actualizado, fechaPrecioBase);

  const p602Rs = await rawDbClient.execute("SELECT proveedor, precio_dia, fecha_precio_actualizado FROM productos WHERE id = 602;");
  assert.equal(p602Rs.rows[0].proveedor, "Yaguar");
  assert.equal(Number(p602Rs.rows[0].precio_dia), 200);
  assert.equal(p602Rs.rows[0].fecha_precio_actualizado, fechaPrecioBase);

  // Verificar memoria guardada para los 25 códigos
  const memCntRs = await rawDbClient.execute(
    "SELECT COUNT(*) as cnt FROM producto_proveedor_codigos WHERE LOWER(TRIM(preventista)) = 'yaguar';"
  );
  assert.equal(Number(memCntRs.rows[0].cnt), 25);

  // 4. Test POST /api/receptions/extract con 25 ítems memorizados (+ 5 presentaciones): <= 3 subrequests DB tras Gemini
  const mockBigExtract = {
    emisor_razon_social: "SUPERMERCADOS MAYORISTAS YAGUAR S.A.",
    emisor_cuit: "30-61122334-9",
    tipo_comprobante: "FACTURA B",
    numero_comprobante: "0012-00099881",
    condicion_pago: "Transferencia",
    subtotal_items: sumRaw,
    impuestos_percepciones: 1735.47,
    total_final: totalFinalFactura,
    items: items25.map((it) => ({
      codigo_proveedor: it.codigo_proveedor,
      descripcion: it.descripcion_comprobante,
      cantidad: it.cantidad,
      importe_linea: it.importe_linea_raw,
      es_informativo_cero: false,
    })),
  };

  let dbCallsBeforeGemini = 0;
  let dbCallsAfterGemini = 0;
  let geminiCalled = false;
  const geminiFetchCounted = async () => {
    dbCallsBeforeGemini = counter.total;
    geminiCalled = true;
    return makeGeminiMockFetch(mockBigExtract)();
  };

  resetCounter();
  const extBig = await dispatchCounted(
    "POST",
    "/api/receptions/extract",
    { files: [{ mime_type: "image/jpeg", data_base64: SAMPLE_B64 }] },
    { GEMINI_API_KEY: "test-key", GEMINI_FETCH: geminiFetchCounted }
  );
  dbCallsAfterGemini = counter.total - dbCallsBeforeGemini;

  assert.equal(geminiCalled, true);
  assert.equal(extBig.status, 200);
  assert.ok(
    dbCallsAfterGemini <= 3,
    `POST /api/receptions/extract tras Gemini con 25 ítems debe consumir <= 3 subrequests DB (consumió ${dbCallsAfterGemini})`
  );
  assert.equal(dbCallsAfterGemini, 2, `Esperado exactamente 2 subrequests DB post-Gemini (fue ${dbCallsAfterGemini})`);
  assert.equal(counter.total, 3, `Esperado exactamente 3 subrequests DB totales en extract (fue ${counter.total})`);

  assert.equal(extBig.data.preventista_sugerido, "Yaguar");
  assert.equal(extBig.data.alias_encontrado, true);
  assert.equal(extBig.data.posible_duplicado, true);
  assert.equal(extBig.data.items.length, 25);
  for (let i = 0; i < 25; i++) {
    assert.equal(extBig.data.items[i].vinculo_memorizado, true, `Ítem #${i + 1} debe venir memorizado`);
    assert.ok(extBig.data.items[i].producto_id > 0, `Ítem #${i + 1} debe tener producto_id hidratado`);
    if (i < 5) {
      assert.equal(extBig.data.items[i].presentaciones_sugeridas.length, 1);
      assert.equal(extBig.data.items[i].presentaciones_sugeridas[0].producto_id, 601 + i);
      assert.ok(extBig.data.items[i].presentaciones_sugeridas[0].costo_unitario_final > 0);
    }
  }

  // 5. Paridad exacta de resumen en GET /api/receptions y consumo de 1 solo subrequest batch ("read")
  const resumenSamples = [
    { fecha: "2026-12-10", prev: "Panadería", cond: "Efectivo", total: 50000, sinBoleta: true },
    { fecha: "2026-12-11", prev: "Coca Cola", cond: "CONTADO", total: 30000, sinBoleta: false },
    { fecha: "2026-12-12", prev: "Arcor", cond: "Transferencia", total: 63494.85, sinBoleta: false },
    { fecha: "2026-12-13", prev: "Lays", cond: "Transf. Bancaria", total: 40000, sinBoleta: false },
    {
      fecha: "2026-12-14",
      prev: "Secco",
      cond: "Mixto (Efectivo $20.000 + Transf. $10.000)",
      total: 30000,
      sinBoleta: false,
    },
    { fecha: "2026-12-15", prev: "Norte", cond: "Cuenta Corriente", total: 25000, sinBoleta: false },
  ];
  for (const s of resumenSamples) {
    const r = await dispatchCounted("POST", "/api/receptions", {
      fecha_recepcion: s.fecha,
      preventista: s.prev,
      es_sin_boleta: s.sinBoleta,
      condicion_pago: s.cond,
      total_final: s.total,
      items: [
        {
          descripcion_comprobante: `Item ${s.prev}`,
          cantidad: 1,
          unidades_por_bulto: 1,
          importe_linea_raw: s.total,
          actualizar_catalogo: false,
        },
      ],
    });
    assert.equal(r.status, 201);
  }

  resetCounter();
  const listSummaryRes = await dispatchCounted(
    "GET",
    "/api/receptions?desde=2026-12-10&hasta=2026-12-20&limit=2"
  );
  assert.equal(listSummaryRes.status, 200);
  assert.equal(
    counter.total,
    1,
    `GET /api/receptions debe ejecutar listado + resumen en 1 solo subrequest batch (consumió ${counter.total})`
  );
  assert.equal(counter.batch, 1);
  assert.equal(counter.execute, 0);
  assert.equal(listSummaryRes.data.total, 6);
  assert.equal(listSummaryRes.data.recepciones.length, 2);
  assert.ok(listSummaryRes.data.recepciones.every((row) => typeof row.condicion_pago === "string"));
  assert.deepEqual(listSummaryRes.data.resumen, {
    cantidad_total: 6,
    total_general: 238494.85,
    efectivo_total: 80000,
    efectivo_cantidad: 2,
    transferencia_total: 103494.85,
    transferencia_cantidad: 2,
    mixto_total: 30000,
    mixto_cantidad: 1,
    mixto_efectivo: 20000,
    mixto_transferencia: 10000,
    otros_total: 25000,
    otros_cantidad: 1,
  });
});
