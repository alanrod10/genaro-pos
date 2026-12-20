/**
 * Suite de paridad y regresión O(1) del Cloudflare Worker para Control de Stock Selectivo (Migración 019).
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createClient } from "@libsql/client";
import { inicializarEsquemaCompleto, poblarDatosPrueba } from "../src/db/adapter.js";
import { ScramServer } from "../src/auth/scram.js";
import { handleRequest, generarJwt } from "../src/api/router.js";

function createInstrumentedClient(rawClient) {
  let executeCalls = 0;
  let batchCalls = 0;
  const wrapped = {
    execute(...args) {
      executeCalls++;
      return rawClient.execute(...args);
    },
    batch(...args) {
      batchCalls++;
      return rawClient.batch(...args);
    },
    close() {
      return rawClient.close?.();
    },
    resetCounters() {
      executeCalls = 0;
      batchCalls = 0;
    },
    getCounts() {
      return {
        executeCalls,
        batchCalls,
        totalSubrequests: executeCalls + batchCalls,
      };
    },
  };
  return wrapped;
}

function makeDispatcher(dbClient) {
  const jwtSecret = crypto.randomBytes(32);
  const serverSecret = crypto.randomBytes(32);
  const scramServer = new ScramServer(new Map(), serverSecret);
  const adminToken = generarJwt("alan", "admin", jwtSecret, 3600);
  const operadorToken = generarJwt("cajero", "operador", jwtSecret, 3600);

  const dispatch = async (method, path, body = null, { token = adminToken } = {}) => {
    const env = {
      JWT_SECRET: jwtSecret,
      SCRAM_SERVER_SECRET: serverSecret,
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

  return { dispatch, adminToken, operadorToken };
}

test("Worker Paridad Mig 019: Endpoints /api/stock*, ventas con negativo, anulación, recepción y RBAC", async () => {
  const dbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(dbClient);
  await poblarDatosPrueba(dbClient);
  const { dispatch, operadorToken } = makeDispatcher(dbClient);

  // Obtener productos sembrados
  const cat0 = await dispatch("GET", "/api/catalog");
  assert.equal(cat0.status, 200);
  assert.ok(cat0.data.productos.length >= 2);
  const p1 = cat0.data.productos[0];
  const p2 = cat0.data.productos[1];
  assert.equal(p1.controla_stock, 0);
  assert.equal(p1.stock_actual, 0);

  // RBAC: operador 403 en /api/stock, 200 en /api/catalog
  assert.equal((await dispatch("GET", "/api/catalog", null, { token: operadorToken })).status, 200);
  assert.equal((await dispatch("GET", "/api/stock", null, { token: operadorToken })).status, 403);
  assert.equal(
    (
      await dispatch(
        "POST",
        "/api/stock/config/bulk",
        { items: [{ producto_id: p1.id_producto, controla_stock: 1 }] },
        { token: operadorToken }
      )
    ).status,
    403
  );

  // Activar p1 con stock inicial 3 y mínimo 5
  const bulkRes = await dispatch("POST", "/api/stock/config/bulk", {
    items: [
      { producto_id: p1.id_producto, controla_stock: 1, stock_inicial: 3, stock_minimo: 5 },
    ],
  });
  assert.equal(bulkRes.status, 200);
  assert.equal(bulkRes.data.actualizados, 1);
  assert.equal(bulkRes.data.movimientos_creados, 1);

  // GET /api/stock + solo_alertas
  const listRes = await dispatch("GET", "/api/stock?solo_alertas=true");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.items.length, 1);
  assert.equal(listRes.data.items[0].estado_stock, "bajo");
  assert.equal(listRes.data.resumen.bajo_minimo, 1);

  // Venta con p1 repetido (2 + 3 = 5) -> stock pasa de 3 a -2 SIN BLOQUEAR; p2 no controlado intacto
  const totalSale = p1.precio_venta * 5 + p2.precio_venta * 1;
  const saleRes = await dispatch("POST", "/api/sales", {
    ticket: {
      ticket_id: "T-W-STOCK-1",
      fecha: "20/12/2026 12:00:00",
      total_venta: totalSale,
      monto_efectivo: totalSale,
      monto_transf: 0,
      metodo_pago: "EFECTIVO",
    },
    items: [
      {
        producto_id: p1.id_producto,
        producto: p1.nombre,
        cantidad: 2,
        unidad: "Unidad",
        precio_unit: p1.precio_venta,
        subtotal: p1.precio_venta * 2,
      },
      {
        producto_id: p1.id_producto,
        producto: p1.nombre,
        cantidad: 3,
        unidad: "Unidad",
        precio_unit: p1.precio_venta,
        subtotal: p1.precio_venta * 3,
      },
      {
        producto_id: p2.id_producto,
        producto: p2.nombre,
        cantidad: 1,
        unidad: "Unidad",
        precio_unit: p2.precio_venta,
        subtotal: p2.precio_venta,
      },
    ],
  });
  assert.equal(saleRes.status, 201);

  const stAfterSale = await dispatch("GET", "/api/stock");
  assert.equal(stAfterSale.data.items[0].stock_actual, -2);
  assert.equal(stAfterSale.data.items[0].estado_stock, "sin_stock");
  assert.equal(stAfterSale.data.items[0].valorizado, 0);
  assert.equal(stAfterSale.data.resumen.valorizado_total, 0);

  // Anular venta -> reintegra +5 -> vuelve a 3
  const voidRes = await dispatch("POST", "/api/sales/T-W-STOCK-1/anular", {
    motivo: "Anulación prueba",
  });
  assert.equal(voidRes.status, 200);
  assert.equal((await dispatch("GET", "/api/stock")).data.items[0].stock_actual, 3);

  // Recepción con sumar_stock: true (2 bultos x 6 = +12 -> 15)
  const recRes = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-20",
    preventista: "Coca Cola",
    numero_comprobante: "FC-W-001",
    total_final: 12000,
    items: [
      {
        incluido: true,
        descripcion_comprobante: "Pack x6",
        producto_id: p1.id_producto,
        cantidad: 2,
        unidades_por_bulto: 6,
        importe_linea_raw: 12000,
        tipo_costo: "normal",
        actualizar_catalogo: false,
        sumar_stock: true,
      },
    ],
  });
  assert.equal(recRes.status, 201);
  assert.equal(recRes.data.productos_stock_actualizados, 1);
  const recId = recRes.data.recepcion.id;
  assert.equal((await dispatch("GET", "/api/stock")).data.items[0].stock_actual, 15);

  // Eliminar recepción revierte -12 -> vuelve a 3
  const delRec = await dispatch("DELETE", `/api/receptions/${recId}`);
  assert.equal(delRec.status, 200);
  assert.equal((await dispatch("GET", "/api/stock")).data.items[0].stock_actual, 3);

  // Conteo físico (3 -> 10) + Merma (4 -> 6) + PATCH mínimo + Kardex
  const conteo = await dispatch("POST", `/api/stock/${p1.id_producto}/conteo`, {
    stock_fisico: 10,
    motivo: "Conteo turno",
  });
  assert.equal(conteo.status, 200);
  assert.equal(conteo.data.item.stock_actual, 10);
  assert.equal(conteo.data.movimiento.cantidad_delta, 7);

  const merma = await dispatch("POST", `/api/stock/${p1.id_producto}/ajuste`, {
    cantidad_delta: 4,
    tipo: "merma",
    motivo: "Rotura",
  });
  assert.equal(merma.status, 200);
  assert.equal(merma.data.item.stock_actual, 6);
  assert.equal(merma.data.movimiento.cantidad_delta, -4);

  const patchMin = await dispatch("PATCH", `/api/stock/${p1.id_producto}/minimo`, {
    stock_minimo: 2,
  });
  assert.equal(patchMin.status, 200);
  assert.equal(patchMin.data.estado_stock, "ok");

  const kardex = await dispatch("GET", `/api/stock/${p1.id_producto}/movimientos`);
  assert.equal(kardex.status, 200);
  assert.ok(kardex.data.total >= 6);
  assert.ok(kardex.data.movimientos[0].fecha_hora_jujuy.includes("/"));
});

test("Worker Regresión Subrequests O(1): 10 productos en venta (=2), 20 ítems en recepción (=3) y 20 en bulk config (=2)", async () => {
  const rawClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(rawClient);

  // Crear 20 productos en catálogo
  const seedStmts = [];
  for (let i = 1; i <= 20; i++) {
    seedStmts.push({
      sql: `INSERT INTO productos (id, nombre, categoria, proveedor, unidad, costo, costo_normal, precio_dia, precio_noche, activo)
            VALUES (?, ?, 'Bebidas e Infusiones', 'Coca Cola', 'Unidad', 500, 500, 1000, 1000, 1);`,
      args: [i, `Prod Stock O1 #${i}`],
    });
  }
  await rawClient.batch(seedStmts, "write");

  const dbClient = createInstrumentedClient(rawClient);
  const { dispatch } = makeDispatcher(dbClient);

  // 1. Bulk config de 20 productos -> EXACTAMENTE 2 subrequests (1 batch read + 1 batch write)
  dbClient.resetCounters();
  const bulkItems = Array.from({ length: 20 }, (_, idx) => ({
    producto_id: idx + 1,
    controla_stock: 1,
    stock_inicial: 50,
    stock_minimo: 5,
  }));
  const bulkRes = await dispatch("POST", "/api/stock/config/bulk", { items: bulkItems });
  assert.equal(bulkRes.status, 200);
  assert.equal(bulkRes.data.actualizados, 20);
  const bulkCounts = dbClient.getCounts();
  assert.equal(
    bulkCounts.totalSubrequests,
    2,
    `Bulk config de 20 productos debe usar 2 subrequests, usó ${bulkCounts.totalSubrequests}`
  );

  // 2. Venta de 10 productos controlados -> EXACTAMENTE 2 subrequests (1 batch read + 1 batch write)
  dbClient.resetCounters();
  const saleItems = Array.from({ length: 10 }, (_, idx) => ({
    producto_id: idx + 1,
    producto: `Prod Stock O1 #${idx + 1}`,
    cantidad: 2,
    unidad: "Unidad",
    precio_unit: 1000,
    subtotal: 2000,
  }));
  const saleRes = await dispatch("POST", "/api/sales", {
    ticket: {
      ticket_id: "T-O1-10PRODS",
      fecha: "20/12/2026 15:00:00",
      total_venta: 20000,
      monto_efectivo: 20000,
      monto_transf: 0,
      metodo_pago: "EFECTIVO",
    },
    items: saleItems,
  });
  assert.equal(saleRes.status, 201);
  const saleCounts = dbClient.getCounts();
  assert.equal(
    saleCounts.totalSubrequests,
    2,
    `Venta de 10 productos controlados debe usar 2 subrequests, usó ${saleCounts.totalSubrequests}`
  );

  // 3. Recepción de 20 ítems controlados -> EXACTAMENTE 3 subrequests
  dbClient.resetCounters();
  const recItems = Array.from({ length: 20 }, (_, idx) => ({
    incluido: true,
    descripcion_comprobante: `Item Rec #${idx + 1}`,
    producto_id: idx + 1,
    cantidad: 1,
    unidades_por_bulto: 12,
    importe_linea_raw: 6000,
    tipo_costo: "normal",
    actualizar_catalogo: true,
    activar_como_actual: true,
    sumar_stock: true,
  }));
  const recRes = await dispatch("POST", "/api/receptions", {
    fecha_recepcion: "2026-12-20",
    preventista: "Coca Cola",
    numero_comprobante: "FC-O1-20ITEMS",
    total_final: 120000,
    items: recItems,
  });
  assert.equal(recRes.status, 201);
  assert.equal(recRes.data.productos_stock_actualizados, 20);
  const recCounts = dbClient.getCounts();
  assert.equal(
    recCounts.totalSubrequests,
    3,
    `Recepción de 20 ítems controlados debe usar exactamente 3 subrequests, usó ${recCounts.totalSubrequests}`
  );

  // Verificar saldos finales en DB (1..10: 50 - 2 + 12 = 60; 11..20: 50 + 12 = 62)
  const rsCheck = await rawClient.execute(
    "SELECT id, stock_actual FROM productos ORDER BY id ASC;"
  );
  assert.equal(Number(rsCheck.rows[0].stock_actual), 60);
  assert.equal(Number(rsCheck.rows[9].stock_actual), 60);
  assert.equal(Number(rsCheck.rows[10].stock_actual), 62);
  assert.equal(Number(rsCheck.rows[19].stock_actual), 62);
});
