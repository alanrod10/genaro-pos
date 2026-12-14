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
