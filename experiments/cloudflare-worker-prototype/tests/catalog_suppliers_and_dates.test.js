/**
 * Suite de paridad del Cloudflare Worker:
 * Comparador Multi-Preventista (auto-más barato), fechas independientes costo/precio,
 * RBAC en /api/catalog/:id/suppliers* y limpieza en Smart Delete físico.
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createClient } from "@libsql/client";
import { inicializarEsquemaCompleto, poblarDatosPrueba } from "../src/db/adapter.js";
import { ScramServer } from "../src/auth/scram.js";
import { handleRequest, generarJwt } from "../src/api/router.js";

test("Worker Paridad: Multi-preventista auto-más barato, protección $0, fechas selectivas, RBAC y Smart Delete", async () => {
  const dbClient = createClient({ url: ":memory:" });
  await inicializarEsquemaCompleto(dbClient);
  await poblarDatosPrueba(dbClient);

  const jwtSecret = crypto.randomBytes(32);
  const serverSecret = crypto.randomBytes(32);
  const env = { JWT_SECRET: jwtSecret, SCRAM_SERVER_SECRET: serverSecret };
  const scramServer = new ScramServer(new Map(), serverSecret);

  const adminToken = generarJwt("alan", "admin", jwtSecret, 3600);
  const operadorToken = generarJwt("cajero", "operador", jwtSecret, 3600);

  const dispatch = async (method, path, body = null, token = adminToken) => {
    const init = {
      method,
      headers: new Headers({
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      }),
    };
    if (body !== null) {
      init.body = JSON.stringify(body);
    }
    const req = new Request(`http://127.0.0.1:8787${path}`, init);
    const resp = await handleRequest(req, env, dbClient, scramServer);
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  };

  // 1. Crear producto -> crea fila inicial en producto_proveedores y ambas fechas en now
  const createRes = await dispatch("POST", "/api/catalog", {
    nombre: "Speed 473cc",
    categoria: "Bebidas e Infusiones",
    proveedor: "Vinería Tonel",
    unidad: "Unidad",
    costo: 1200,
    precio_venta: 1800,
  });
  assert.equal(createRes.status, 201);
  const pid = createRes.data.id_producto;
  assert.equal(createRes.data.proveedor, "Vinería Tonel");
  assert.equal(createRes.data.costo, 1200);
  assert.ok(createRes.data.fecha_costo_actualizado);
  assert.ok(createRes.data.fecha_precio_actualizado);
  assert.equal(createRes.data.proveedores.length, 1);

  // 2. RBAC: operador debe recibir 403 en todos los endpoints /suppliers
  assert.equal((await dispatch("GET", `/api/catalog/${pid}/suppliers`, null, operadorToken)).status, 403);
  assert.equal(
    (await dispatch("POST", `/api/catalog/${pid}/suppliers`, { proveedor: "Yaguar", costo: 1000 }, operadorToken)).status,
    403
  );

  // 3. Agregar preventista más barato (con trailing slash) -> sincroniza automáticamente productos
  const addRes = await dispatch("POST", `/api/catalog/${pid}/suppliers/`, {
    proveedor: "Yaguar",
    costo: 1050,
    nota: "Pack x6",
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.data.proveedor, "Yaguar");
  assert.equal(addRes.data.costo, 1050);
  assert.deepEqual(
    addRes.data.proveedores.map((s) => s.proveedor),
    ["Yaguar", "Vinería Tonel"]
  );

  // 4. Protección contra $0: cotización en $0 no gana contra $1050
  const zeroRes = await dispatch("POST", `/api/catalog/${pid}/suppliers`, {
    proveedor: "Sin Precio",
    costo: 0,
    nota: "Consultar",
  });
  assert.equal(zeroRes.status, 200);
  assert.equal(zeroRes.data.proveedor, "Yaguar");
  assert.equal(zeroRes.data.costo, 1050);
  assert.deepEqual(
    zeroRes.data.proveedores.map((s) => s.costo),
    [0, 1050, 1200]
  );

  // 5. Upsert case-insensitive sobre "yaguar" subiéndole el costo a $1350 -> Vinería Tonel ($1200) gana
  const upsertRes = await dispatch("POST", `/api/catalog/${pid}/suppliers`, {
    proveedor: "yaguar",
    costo: 1350,
  });
  assert.equal(upsertRes.status, 200);
  assert.equal(upsertRes.data.proveedores.length, 3);
  assert.equal(upsertRes.data.proveedor, "Vinería Tonel");
  assert.equal(upsertRes.data.costo, 1200);

  // 6. GET /api/catalog/:id y GET /api/catalog/:id/suppliers
  const getOne = await dispatch("GET", `/api/catalog/${pid}`);
  assert.equal(getOne.status, 200);
  assert.equal(getOne.data.proveedores.length, 3);

  const listSup = await dispatch("GET", `/api/catalog/${pid}/suppliers/`);
  assert.equal(listSup.status, 200);
  assert.equal(listSup.data.length, 3);

  // 7. Fechas selectivas: fijar fechas base antiguas y verificar qué las modifica
  const baseCostoDate = "2026-08-01T10:00:00.000Z";
  const basePrecioDate = "2026-08-05T10:00:00.000Z";
  await dbClient.execute({
    sql: "UPDATE productos SET fecha_costo_actualizado = ?, fecha_precio_actualizado = ? WHERE id = ?;",
    args: [baseCostoDate, basePrecioDate, pid],
  });
  const tonel = listSup.data.find((s) => s.proveedor === "Vinería Tonel");
  await dbClient.execute({
    sql: "UPDATE producto_proveedores SET fecha_actualizacion_costo = ? WHERE id = ?;",
    args: [baseCostoDate, tonel.id],
  });

  // Editar solo nota del proveedor NO altera fecha_actualizacion_costo ni fechas del producto
  const patchNotaRes = await dispatch("PATCH", `/api/catalog/${pid}/suppliers/${tonel.id}/`, {
    nota: "Solo efectivo",
  });
  assert.equal(patchNotaRes.status, 200);
  const tonelPost = patchNotaRes.data.proveedores.find((s) => s.id === tonel.id);
  assert.equal(tonelPost.nota, "Solo efectivo");
  assert.equal(tonelPost.fecha_actualizacion_costo, baseCostoDate);
  assert.equal(patchNotaRes.data.fecha_costo_actualizado, baseCostoDate);
  assert.equal(patchNotaRes.data.fecha_precio_actualizado, basePrecioDate);

  // Editar solo nombre en PATCH /api/catalog/:id NO altera fechas
  const patchNomRes = await dispatch("PATCH", `/api/catalog/${pid}`, {
    nombre: "Speed Energizante 473cc",
    proveedor: "Vinería Tonel",
    costo: 1200,
    precio_venta: 1800,
  });
  assert.equal(patchNomRes.status, 200);
  assert.equal(patchNomRes.data.fecha_costo_actualizado, baseCostoDate);
  assert.equal(patchNomRes.data.fecha_precio_actualizado, basePrecioDate);

  // Editar solo precio_venta actualiza únicamente fecha_precio_actualizado
  const patchPrecioRes = await dispatch("PATCH", `/api/catalog/${pid}`, {
    precio_venta: 2000,
  });
  assert.equal(patchPrecioRes.status, 200);
  assert.equal(patchPrecioRes.data.fecha_costo_actualizado, baseCostoDate);
  assert.notEqual(patchPrecioRes.data.fecha_precio_actualizado, basePrecioDate);

  // Editar costo en PATCH /api/catalog/:id/suppliers/:supplier_id para ganar -> actualiza fecha_costo_actualizado
  const yaguar = patchPrecioRes.data.proveedores.find((s) => s.proveedor.toLowerCase() === "yaguar");
  const patchWinRes = await dispatch("PATCH", `/api/catalog/${pid}/suppliers/${yaguar.id}`, {
    costo: 1100,
  });
  assert.equal(patchWinRes.status, 200);
  assert.equal(patchWinRes.data.proveedor.toLowerCase(), "yaguar");
  assert.equal(patchWinRes.data.costo, 1100);
  assert.notEqual(patchWinRes.data.fecha_costo_actualizado, baseCostoDate);

  // 8. Eliminar cotización ganadora -> recalcula al siguiente más barato (Vinería Tonel $1200)
  const delSupRes = await dispatch("DELETE", `/api/catalog/${pid}/suppliers/${yaguar.id}/`);
  assert.equal(delSupRes.status, 200);
  assert.equal(delSupRes.data.proveedor, "Vinería Tonel");
  assert.equal(delSupRes.data.costo, 1200);
  assert.equal(delSupRes.data.proveedores.length, 2);

  // 9. Smart Delete físico limpia producto_proveedores en batch atómico
  const delProdRes = await dispatch("DELETE", `/api/catalog/${pid}`);
  assert.equal(delProdRes.status, 200);
  assert.equal(delProdRes.data.eliminado_fisico, true);

  const remPp = await dbClient.execute({
    sql: "SELECT COUNT(*) as cnt FROM producto_proveedores WHERE producto_id = ?;",
    args: [pid],
  });
  assert.equal(Number(remPp.rows[0].cnt), 0);
});
