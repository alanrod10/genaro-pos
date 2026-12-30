/**
 * Regresión forense: Consistencia Historial vs Visor (>50 tickets por día),
 * agregación SQL sin LIMIT en client.batch("read"), paginación limit/offset
 * y paridad en Gastos (operaciones_anuladas + fecha local Argentina).
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createClient } from "@libsql/client";
import { inicializarEsquemaCompleto, poblarDatosPrueba } from "../src/db/adapter.js";
import { ScramServer, convertirPbkdf2HashAScramVerifier } from "../src/auth/scram.js";
import { handleRequest, generarJwt } from "../src/api/router.js";

function crearEntornoPrueba(dbClient) {
  const USER = "auditor_alan";
  const PASS = "ClaveSegura2026!";
  const salt = crypto.randomBytes(16);
  const salted = crypto.pbkdf2Sync(PASS, salt, 600000, 32, "sha256");
  const verifier = convertirPbkdf2HashAScramVerifier(
    `pbkdf2_sha256$600000$${salt.toString("hex")}$${salted.toString("hex")}`
  );
  verifier.role = "admin";

  const jwtSecret = crypto.randomBytes(32);
  const serverSecret = crypto.randomBytes(32);
  const scramServer = new ScramServer(new Map([[USER, verifier]]), serverSecret);
  const env = { JWT_SECRET: jwtSecret, SCRAM_SERVER_SECRET: serverSecret };
  const token = generarJwt(USER, "admin", jwtSecret);
  const authHeaders = { Authorization: `Bearer ${token}` };

  const dispatch = async (method, path, body = null) => {
    const init = {
      method,
      headers: new Headers({ "Content-Type": "application/json", ...authHeaders }),
    };
    if (body) init.body = JSON.stringify(body);
    const req = new Request(`http://127.0.0.1:8787${path}`, init);
    const resp = await handleRequest(req, env, dbClient, scramServer);
    const json = await resp.json();
    return { status: resp.status, data: json };
  };

  return { dispatch };
}

test("GET /api/sales: día con 56 tickets (54 activos + 2 anulados) devuelve resumen completo sin truncar, pagina con offset y coincide con Visor", async () => {
  const dbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(dbClient);
  await poblarDatosPrueba(dbClient);
  const { dispatch } = crearEntornoPrueba(dbClient);

  // Sembrar 56 tickets dentro del 2026-12-13 hora Jujuy (2026-12-13T03:10Z .. 2026-12-14T01:55Z):
  // - 30 activos en EFECTIVO de $4.000 = $120.000 (+1 de $1.900 = $121.900 -> 31 efvo)
  // - 23 activos en TRANSFERENCIA: 22 de $5.000 ($110.000) + 1 de $7.900 = $117.900
  // - 2 anulados (1 efvo $2.700 y 1 transf $6.500) que NO deben sumarse a facturado
  // Total activos: 54 tickets, $239.800 ($121.900 efvo + $117.900 transf)
  const specs = [];
  for (let i = 0; i < 30; i++) {
    specs.push({ total: 4000, efvo: 4000, transf: 0, metodo: "EFECTIVO", anulado: false });
  }
  specs.push({ total: 1900, efvo: 1900, transf: 0, metodo: "EFECTIVO", anulado: false });
  for (let i = 0; i < 22; i++) {
    specs.push({ total: 5000, efvo: 0, transf: 5000, metodo: "TRANSFERENCIA", anulado: false });
  }
  specs.push({ total: 7900, efvo: 0, transf: 7900, metodo: "TRANSFERENCIA", anulado: false });
  specs.push({ total: 2700, efvo: 2700, transf: 0, metodo: "EFECTIVO", anulado: true });
  specs.push({ total: 6500, efvo: 0, transf: 6500, metodo: "TRANSFERENCIA", anulado: true });

  assert.equal(specs.length, 56);

  const baseMs = Date.parse("2026-12-13T03:20:00.000Z");
  for (let idx = 0; idx < specs.length; idx++) {
    const sp = specs[idx];
    // Distribuir a lo largo de 22.5 horas (incluyendo madrugada UTC del 2026-12-14)
    const tsIso = new Date(baseMs + idx * 24 * 60 * 1000).toISOString();
    const ticketId = `T-FORENSE-${String(idx + 1).padStart(3, "0")}`;
    const createRes = await dispatch("POST", "/api/sales", {
      ticket: {
        id: ticketId,
        fecha_hora_utc: tsIso,
        total_venta: sp.total,
        monto_efectivo: sp.efvo,
        monto_transferencia: sp.transf,
        metodo_pago: sp.metodo,
      },
      items: [
        {
          producto_nombre: "Alfajor Chocolate",
          cantidad: 1,
          precio_unitario: sp.total,
          subtotal: sp.total,
        },
      ],
    });
    assert.equal(createRes.status, 201);
    if (sp.anulado) {
      const cancelRes = await dispatch("POST", `/api/sales/${ticketId}/anular`, {
        motivo: "Anulación prueba forense",
      });
      assert.equal(cancelRes.status, 200);
    }
  }

  // Ticket fuera de rango (22:30 ART del 12/12 = 2026-12-13T01:30:00.000Z) no debe contaminar el 13/12
  await dispatch("POST", "/api/sales", {
    ticket: {
      id: "T-DIA-ANTERIOR-NOCHE",
      fecha_hora_utc: "2026-12-13T01:30:00.000Z",
      total_venta: 9900,
      monto_efectivo: 9900,
      monto_transferencia: 0,
      metodo_pago: "EFECTIVO",
    },
    items: [{ producto_nombre: "Alfajor Chocolate", cantidad: 1, precio_unitario: 9900, subtotal: 9900 }],
  });

  // 1. Con limit=50 explícito: ventas trae 50, pero resumen refleja los 54 activos y $239.800 completos
  const page1 = await dispatch("GET", "/api/sales?fecha=2026-12-13&limit=50");
  assert.equal(page1.status, 200);
  assert.equal(page1.data.ventas.length, 50);
  assert.equal(page1.data.total, 56);
  assert.deepEqual(page1.data.resumen, {
    total_registros: 56,
    cant_activas: 54,
    cant_anuladas: 2,
    total_facturado: 239800,
    total_efectivo: 121900,
    total_transferencia: 117900,
  });

  // 2. Con limit=50&offset=50: devuelve exactamente los 6 tickets restantes sin solaparse
  const page2 = await dispatch("GET", "/api/sales?fecha=2026-12-13&limit=50&offset=50");
  assert.equal(page2.status, 200);
  assert.equal(page2.data.ventas.length, 6);
  assert.equal(page2.data.total, 56);
  assert.deepEqual(page2.data.resumen, page1.data.resumen);

  const idsPage1 = new Set(page1.data.ventas.map((v) => v.ticket_id));
  for (const v of page2.data.ventas) {
    assert.equal(idsPage1.has(v.ticket_id), false, `Ticket duplicado entre páginas: ${v.ticket_id}`);
  }

  // 3. Con fecha informada y sin limit explícito (default inteligente = 500): devuelve los 56 completos
  const fullDay = await dispatch("GET", "/api/sales?fecha=2026-12-13");
  assert.equal(fullDay.status, 200);
  assert.equal(fullDay.data.ventas.length, 56);
  assert.equal(fullDay.data.total, 56);

  // 4. Paridad exacta con Visor (Dashboard) para el mismo día 2026-12-13
  const visor = await dispatch(
    "GET",
    "/api/reports/dashboard?desde=2026-12-13&hasta=2026-12-13&periodo=personalizado"
  );
  assert.equal(visor.status, 200);
  assert.equal(visor.data.caja_a.cantidad_tickets, page1.data.resumen.cant_activas);
  assert.equal(visor.data.caja_a.total_ventas, page1.data.resumen.total_facturado);
  assert.equal(visor.data.caja_a.ventas_efvo, page1.data.resumen.total_efectivo);
  assert.equal(visor.data.caja_a.ventas_transf, page1.data.resumen.total_transferencia);
});

test("Gastos en Worker: obtenerResumenGastos incluye operaciones_anuladas y listarGastos incluye fecha local Argentina", async () => {
  const dbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(dbClient);
  const { dispatch } = crearEntornoPrueba(dbClient);

  const g1 = await dispatch("POST", "/api/expenses", {
    fecha_hora_utc: "2026-12-14T01:15:00.000Z", // 13/12/2026 22:15:00 ART
    monto_salida: 3500,
    detalle: "Bolsas camiseta",
    tipo: "Gasto Operativo",
    metodo_pago: "EFECTIVO",
  });
  assert.equal(g1.status, 201);
  assert.equal(g1.data.fecha, "13/12/2026 22:15:00");

  const g2 = await dispatch("POST", "/api/expenses", {
    fecha_hora_utc: "2026-12-14T01:45:00.000Z",
    monto_salida: 8000,
    detalle: "Gasto duplicado a anular",
    tipo: "Otros",
    metodo_pago: "TRANSFERENCIA",
  });
  assert.equal(g2.status, 201);

  const cancelRes = await dispatch("POST", `/api/expenses/${g2.data.id}/cancel`, {
    motivo: "Carga duplicada",
  });
  assert.equal(cancelRes.status, 200);

  const listRes = await dispatch("GET", "/api/expenses?fecha=2026-12-13&incluir_anulados=true");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.gastos.length, 2);
  assert.equal(listRes.data.gastos[1].fecha, "13/12/2026 22:15:00");

  const summaryRes = await dispatch("GET", "/api/expenses/summary?fecha=2026-12-13");
  assert.equal(summaryRes.status, 200);
  assert.equal(summaryRes.data.total_operaciones, 1);
  assert.equal(summaryRes.data.operaciones_anuladas, 1);
  assert.equal(summaryRes.data.gastos_total, 3500);
  assert.equal(summaryRes.data.gastos_efvo, 3500);
  assert.equal(summaryRes.data.gastos_transf, 0);
});

test("Cierre Diario 100% Drugstore en Worker: paridad total, recepciones, arrastre entre días, historial paginado y consumo O(1) en batch", async () => {
  const dbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(dbClient);
  const { dispatch } = crearEntornoPrueba(dbClient);

  // --- DÍA 1: 2026-12-20 ---
  // 1) Ventas Drugstore: $50.000 efvo + $30.000 transf = $80.000 (2 tickets)
  const v1 = await dispatch("POST", "/api/sales", {
    ticket: {
      id: "T-DRUG-D1-1",
      fecha_hora_utc: "2026-12-20T15:00:00.000Z",
      total_venta: 50000,
      monto_efectivo: 50000,
      monto_transferencia: 0,
      metodo_pago: "EFECTIVO",
    },
    items: [{ producto_nombre: "Gaseosa 2L", cantidad: 10, precio_unitario: 5000, subtotal: 50000 }],
  });
  assert.equal(v1.status, 201);

  const v2 = await dispatch("POST", "/api/sales", {
    ticket: {
      id: "T-DRUG-D1-2",
      fecha_hora_utc: "2026-12-20T20:00:00.000Z",
      total_venta: 30000,
      monto_efectivo: 0,
      monto_transferencia: 30000,
      metodo_pago: "TRANSFERENCIA",
    },
    items: [{ producto_nombre: "Vino Malbec", cantidad: 3, precio_unitario: 10000, subtotal: 30000 }],
  });
  assert.equal(v2.status, 201);

  // 2) Carga de servicio (Prepay/Claro) -> DEBE SER IGNORADA en Arqueo 100% Drugstore
  const srv = await dispatch("POST", "/api/services", {
    fecha_hora_utc: "2026-12-20T16:00:00.000Z",
    plataforma_origen: "PREPAY",
    servicio_destino: "SUBE",
    monto_carga: 25000,
    monto_adicional: 1300,
    total_cobrado: 26300,
    pago_efvo: 26300,
    pago_transf: 0,
  });
  assert.equal(srv.status, 201);

  // 3) Gastos y Retiros:
  //    - Default EFECTIVO -> Caja general ($4.000)
  //    - Explícito Caja diaria ($1.500)
  //    - TRANSFERENCIA -> Banco / Transferencia ($2.500)
  const gGen = await dispatch("POST", "/api/expenses", {
    fecha_hora_utc: "2026-12-20T17:00:00.000Z",
    detalle: "Uber mercadería",
    monto_salida: 4000,
    metodo_pago: "EFECTIVO",
  });
  assert.equal(gGen.status, 201);
  assert.equal(gGen.data.origen_fondos, "Caja general");

  const gDiaria = await dispatch("POST", "/api/expenses", {
    fecha_hora_utc: "2026-12-20T18:00:00.000Z",
    detalle: "Bolsas mostrador",
    monto_salida: 1500,
    metodo_pago: "EFECTIVO",
    origen_fondos: "Caja diaria",
  });
  assert.equal(gDiaria.status, 201);
  assert.equal(gDiaria.data.origen_fondos, "Caja diaria");

  const gTransf = await dispatch("POST", "/api/expenses", {
    fecha_hora_utc: "2026-12-20T19:00:00.000Z",
    detalle: "Internet local",
    monto_salida: 2500,
    metodo_pago: "TRANSFERENCIA",
  });
  assert.equal(gTransf.status, 201);
  assert.equal(gTransf.data.origen_fondos, "Banco / Transferencia");

  // 4) Compras a Preventistas (compras_recepciones) del 2026-12-20:
  //    - Efectivo $12.000
  //    - Transferencia $8.000
  //    - Mixto (Efectivo $5.000 + Transf. $3.500,50)
  //    - Cuenta Corriente $40.000 -> EXCLUIDA
  await dbClient.batch([
    {
      sql: `INSERT INTO compras_recepciones (fecha_recepcion, preventista, condicion_pago, subtotal_raw, impuestos_percepciones, total_final)
            VALUES ('2026-12-20', 'Coca-Cola', 'Efectivo', 12000, 0, 12000);`,
      args: [],
    },
    {
      sql: `INSERT INTO compras_recepciones (fecha_recepcion, preventista, condicion_pago, subtotal_raw, impuestos_percepciones, total_final)
            VALUES ('2026-12-20', 'Arcor', 'Transferencia', 8000, 0, 8000);`,
      args: [],
    },
    {
      sql: `INSERT INTO compras_recepciones (fecha_recepcion, preventista, condicion_pago, subtotal_raw, impuestos_percepciones, total_final)
            VALUES ('2026-12-20', 'Bagley', 'Mixto (Efectivo $5.000 + Transf. $3.500,50)', 8500.5, 0, 8500.5);`,
      args: [],
    },
    {
      sql: `INSERT INTO compras_recepciones (fecha_recepcion, preventista, condicion_pago, subtotal_raw, impuestos_percepciones, total_final)
            VALUES ('2026-12-20', 'Tabacalera', 'Cuenta Corriente', 40000, 0, 40000);`,
      args: [],
    },
  ], "write");

  // Espía de subrequests (batch vs execute)
  let batchCalls = 0;
  let executeCalls = 0;
  const origBatch = dbClient.batch.bind(dbClient);
  const origExecute = dbClient.execute.bind(dbClient);
  dbClient.batch = async (...args) => {
    batchCalls += 1;
    return origBatch(...args);
  };
  dbClient.execute = async (...args) => {
    executeCalls += 1;
    return origExecute(...args);
  };

  // Consultar Arqueo Día 1 -> exactamente 1 llamada batch y 0 execute
  const arqD1 = await dispatch("GET", "/api/expenses/arqueo?fecha=2026-12-20");
  assert.equal(arqD1.status, 200);
  assert.equal(batchCalls, 1, "GET /api/expenses/arqueo debe usar exactamente 1 client.batch");
  assert.equal(executeCalls, 0, "GET /api/expenses/arqueo no debe usar execute sueltos");

  assert.equal(arqD1.data.cant_tickets, 2);
  assert.equal(arqD1.data.ventas_efectivo_drugstore, 50000);
  assert.equal(arqD1.data.ventas_transferencia_drugstore, 30000);
  assert.equal(arqD1.data.total_ventas_drugstore, 80000);
  assert.equal(arqD1.data.gastos_caja_diaria, 1500);
  assert.equal(arqD1.data.gastos_caja_general, 4000);
  assert.equal(arqD1.data.gastos_transferencia, 2500);
  assert.equal(arqD1.data.compras_efectivo, 17000); // 12.000 + 5.000
  assert.equal(arqD1.data.compras_transferencia, 11500.5); // 8.000 + 3.500,50
  assert.equal(arqD1.data.tiene_cierre_anterior, false);
  assert.equal(arqD1.data.saldo_digital_anterior, 0);
  assert.equal(arqD1.data.efectivo_esperado_cajon, 48500); // 0 + 50.000 - 1.500 (ignora recarga $26.300)
  assert.equal(arqD1.data.neto_digital_dia, 15999.5); // 30.000 - 11.500,50 - 2.500
  assert.equal(arqD1.data.saldo_digital_esperado, 15999.5);

  // Guardar Cierre Día 1 via POST /api/expenses/cierre -> 2 calls batch, 0 execute
  batchCalls = 0;
  executeCalls = 0;
  // Con cambio_inicial_manual = 10.000, esperado_cajon = 10.000 + 50.000 - 1.500 = 58.500
  // pase_caja_general = 46.500 + cambio_dejado = 12.000 -> contado = 58.500 (dif 0)
  // Con caja_general_anterior_manual = 100.000 -> caja_general_esperada = 100.000 + 46.500 - 17.000 - 4.000 = 125.500
  // Caja general real = 125.000 (dif -500)
  // Con saldo_digital_anterior_manual = 45.607,5 -> saldo_digital_esperado = 45.607,5 + 15.999,5 = 61.607
  // Transferencias reales = 61.607 (dif 0)
  const cierreD1 = await dispatch("POST", "/api/expenses/cierre", {
    fecha: "2026-12-20",
    cambio_inicial_manual: 10000,
    caja_general_anterior_manual: 100000,
    saldo_digital_anterior_manual: 45607.5,
    pase_caja_general: 46500,
    cambio_dejado_cajon: 12000,
    caja_general_real: 125000,
    transferencias_reales: 61607,
    responsable: "Alan",
    observaciones: "Primer cierre v2",
  });
  assert.equal(cierreD1.status, 201);
  assert.equal(batchCalls, 2, "POST /api/expenses/cierre debe usar 2 llamadas batch (read + write)");
  assert.equal(executeCalls, 0);
  assert.equal(cierreD1.data.es_cierre_v2, 1);
  assert.equal(cierreD1.data.efectivo_esperado_cajon, 58500);
  assert.equal(cierreD1.data.efectivo_contado_cajon, 58500);
  assert.equal(cierreD1.data.diferencia_cajon, 0);
  assert.equal(cierreD1.data.pase_caja_general, 46500);
  assert.equal(cierreD1.data.caja_general_esperada, 125500);
  assert.equal(cierreD1.data.caja_general_real, 125000);
  assert.equal(cierreD1.data.diferencia_caja_general, -500);
  assert.equal(cierreD1.data.saldo_digital_anterior, 45607.5);
  assert.equal(cierreD1.data.saldo_digital_esperado, 61607);
  assert.equal(cierreD1.data.diferencia_transferencias, 0);
  assert.equal(cierreD1.data.diferencia_total, -500);
  assert.equal(cierreD1.data.responsable, "Alan");

  // --- DÍA 2: 2026-12-21 (Arrastre automático desde Día 1 incluyendo saldo digital $61.607) ---
  await dispatch("POST", "/api/sales", {
    ticket: {
      id: "T-DRUG-D2-1",
      fecha_hora_utc: "2026-12-21T14:00:00.000Z",
      total_venta: 35000,
      monto_efectivo: 20000,
      monto_transferencia: 15000,
      metodo_pago: "MIXTO",
    },
    items: [{ producto_nombre: "Snack", cantidad: 10, precio_unitario: 3500, subtotal: 35000 }],
  });
  await dispatch("POST", "/api/expenses", {
    fecha_hora_utc: "2026-12-21T16:00:00.000Z",
    detalle: "Pago servicio por MP",
    monto_salida: 3000,
    metodo_pago: "TRANSFERENCIA",
  });

  batchCalls = 0;
  executeCalls = 0;
  const arqD2 = await dispatch("GET", "/api/expenses/arqueo?fecha=2026-12-21");
  assert.equal(arqD2.status, 200);
  assert.equal(batchCalls, 1);
  assert.equal(executeCalls, 0);
  assert.equal(arqD2.data.tiene_cierre_anterior, true);
  assert.equal(arqD2.data.cambio_inicial, 12000); // arrastrado de cambio_dejado_cajon del Día 1
  assert.equal(arqD2.data.caja_general_anterior, 125000); // arrastrado de caja_general_real del Día 1
  assert.equal(arqD2.data.saldo_digital_anterior, 61607); // arrastrado de transferencias_reales del Día 1
  assert.equal(arqD2.data.neto_digital_dia, 12000); // 15.000 ventas transf - 3.000 gasto transf
  assert.equal(arqD2.data.saldo_digital_esperado, 73607); // 61.607 + 12.000
  assert.equal(arqD2.data.efectivo_esperado_cajon, 32000); // 12.000 + 20.000

  // Guardar cierre Día 2 con carga directa de pase_caja_general + cambio_dejado_cajon (2 batch, 0 execute)
  batchCalls = 0;
  executeCalls = 0;
  const cierreD2 = await dispatch("POST", "/api/expenses/cierre", {
    fecha: "2026-12-21",
    pase_caja_general: 22000,
    cambio_dejado_cajon: 10000,
    caja_general_real: 147000, // 125.000 + 22.000 pase
    transferencias_reales: 73707, // sobrante de +$100 respecto a 73.607
    responsable: "Yilda",
    observaciones: "Día 2 con billetes grandes + cambio chico",
  });
  assert.equal(cierreD2.status, 201);
  assert.equal(batchCalls, 2);
  assert.equal(executeCalls, 0);
  assert.equal(cierreD2.data.efectivo_contado_cajon, 32000);
  assert.equal(cierreD2.data.diferencia_cajon, 0);
  assert.equal(cierreD2.data.saldo_digital_anterior, 61607);
  assert.equal(cierreD2.data.saldo_digital_esperado, 73607);
  assert.equal(cierreD2.data.diferencia_transferencias, 100);
  assert.equal(cierreD2.data.diferencia_total, 100);

  // Consultar historial paginado GET /api/expenses/cierres?limit=1&offset=0 y offset=1
  batchCalls = 0;
  executeCalls = 0;
  const hist1 = await dispatch("GET", "/api/expenses/cierres?limit=1&offset=0");
  assert.equal(hist1.status, 200);
  assert.equal(batchCalls, 1, "GET /api/expenses/cierres debe usar 1 client.batch");
  assert.equal(executeCalls, 0);
  assert.equal(hist1.data.length, 1);
  assert.equal(hist1.data[0].fecha, "2026-12-21");
  assert.equal(hist1.data[0].responsable, "Yilda");
  assert.equal(hist1.data[0].saldo_digital_anterior, 61607);
  assert.equal(hist1.data[0].saldo_digital_esperado, 73607);

  const hist2 = await dispatch("GET", "/api/expenses/cierres?limit=1&offset=1");
  assert.equal(hist2.status, 200);
  assert.equal(hist2.data.length, 1);
  assert.equal(hist2.data[0].fecha, "2026-12-20");
  assert.equal(hist2.data[0].responsable, "Alan");
  assert.equal(hist2.data[0].saldo_digital_anterior, 45607.5);
  assert.equal(hist2.data[0].saldo_digital_esperado, 61607);
});
