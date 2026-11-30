/**
 * Suite de paridad del Cloudflare Worker:
 * Comparador Multi-Preventista (Opción A: selección manual por defecto + fallback al más reciente),
 * activación en 1 clic (/activate), fechas independientes costo/precio, RBAC y Smart Delete físico.
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createClient } from "@libsql/client";
import { inicializarEsquemaCompleto, poblarDatosPrueba } from "../src/db/adapter.js";
import { ScramServer } from "../src/auth/scram.js";
import { handleRequest, generarJwt } from "../src/api/router.js";

test("Worker Paridad Opción A: Manual por defecto, /activate 1 clic, fallback más reciente, fechas selectivas, RBAC y Smart Delete", async () => {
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

  // 1. Crear producto -> crea fila inicial con es_principal = true y ambas fechas en now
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
  assert.equal(createRes.data.proveedores[0].es_principal, true);

  // Fijar fechas base antiguas para verificar precisión de actualización
  const baseCostoDate = "2026-08-01T10:00:00.000Z";
  const basePrecioDate = "2026-08-05T10:00:00.000Z";
  await dbClient.execute({
    sql: "UPDATE productos SET fecha_costo_actualizado = ?, fecha_precio_actualizado = ? WHERE id = ?;",
    args: [baseCostoDate, basePrecioDate, pid],
  });
  await dbClient.execute({
    sql: "UPDATE producto_proveedores SET fecha_actualizacion_costo = ? WHERE producto_id = ?;",
    args: [baseCostoDate, pid],
  });

  // 2. Agregar preventista MÁS BARATO (Yaguar $1050) con activar por defecto (false) -> NO pisa a Tonel
  const addRes = await dispatch("POST", `/api/catalog/${pid}/suppliers/`, {
    proveedor: "Yaguar",
    costo: 1050,
    nota: "Pack x6",
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.data.proveedor, "Vinería Tonel");
  assert.equal(addRes.data.costo, 1200);
  assert.equal(addRes.data.fecha_costo_actualizado, baseCostoDate);
  assert.deepEqual(
    addRes.data.proveedores.map((s) => s.proveedor),
    ["Yaguar", "Vinería Tonel"]
  );
  assert.deepEqual(
    addRes.data.proveedores.map((s) => s.es_principal),
    [false, true]
  );

  const yaguar = addRes.data.proveedores.find((s) => s.proveedor === "Yaguar");
  const tonel = addRes.data.proveedores.find((s) => s.proveedor === "Vinería Tonel");

  // 3. RBAC: operador recibe 403 en GET, POST y /activate
  assert.equal((await dispatch("GET", `/api/catalog/${pid}/suppliers`, null, operadorToken)).status, 403);
  assert.equal(
    (await dispatch("POST", `/api/catalog/${pid}/suppliers`, { proveedor: "Otro", costo: 900 }, operadorToken)).status,
    403
  );
  assert.equal(
    (await dispatch("POST", `/api/catalog/${pid}/suppliers/${yaguar.id}/activate`, null, operadorToken)).status,
    403
  );

  // 4. Editar costo de cotización NO activa (Yaguar $980, activar=false) -> NO pisa al activo
  const patchNonAct = await dispatch("PATCH", `/api/catalog/${pid}/suppliers/${yaguar.id}/`, {
    costo: 980,
    nota: "Solo efectivo",
  });
  assert.equal(patchNonAct.status, 200);
  assert.equal(patchNonAct.data.proveedor, "Vinería Tonel");
  assert.equal(patchNonAct.data.costo, 1200);
  assert.equal(patchNonAct.data.fecha_costo_actualizado, baseCostoDate);

  // 5. Editar solo nota de la cotización ACTIVA -> NO cambia fecha_actualizacion_costo ni fechas del producto
  const patchNotaAct = await dispatch("PATCH", `/api/catalog/${pid}/suppliers/${tonel.id}`, {
    nota: "Sin cargo flete",
  });
  assert.equal(patchNotaAct.status, 200);
  const tonelPostNota = patchNotaAct.data.proveedores.find((s) => s.id === tonel.id);
  assert.equal(tonelPostNota.nota, "Sin cargo flete");
  assert.equal(tonelPostNota.fecha_actualizacion_costo, baseCostoDate);
  assert.equal(patchNotaAct.data.fecha_costo_actualizado, baseCostoDate);
  assert.equal(patchNotaAct.data.fecha_precio_actualizado, basePrecioDate);

  // 6. Excepción lógica: editar costo de la cotización YA ACTIVA (Tonel $1250) -> SÍ sincroniza y actualiza fecha_costo_actualizado
  const patchCostoAct = await dispatch("PATCH", `/api/catalog/${pid}/suppliers/${tonel.id}`, {
    costo: 1250,
  });
  assert.equal(patchCostoAct.status, 200);
  assert.equal(patchCostoAct.data.proveedor, "Vinería Tonel");
  assert.equal(patchCostoAct.data.costo, 1250);
  assert.notEqual(patchCostoAct.data.fecha_costo_actualizado, baseCostoDate);
  assert.equal(patchCostoAct.data.fecha_precio_actualizado, basePrecioDate);

  // 7. Activación en 1 clic via POST /api/catalog/:id/suppliers/:supplier_id/activate (con trailing slash)
  await dbClient.execute({
    sql: "UPDATE productos SET fecha_costo_actualizado = ? WHERE id = ?;",
    args: [baseCostoDate, pid],
  });
  const actRes = await dispatch("POST", `/api/catalog/${pid}/suppliers/${yaguar.id}/activate/`);
  assert.equal(actRes.status, 200);
  assert.equal(actRes.data.proveedor, "Yaguar");
  assert.equal(actRes.data.costo, 980);
  assert.notEqual(actRes.data.fecha_costo_actualizado, baseCostoDate);
  assert.equal(actRes.data.proveedores.find((s) => s.id === yaguar.id).es_principal, true);
  assert.equal(actRes.data.proveedores.find((s) => s.id === tonel.id).es_principal, false);

  // 8. Agregar nuevo proveedor más caro CON activar: true -> pasa a ser el único activo
  const addActRes = await dispatch("POST", `/api/catalog/${pid}/suppliers`, {
    proveedor: "Mayorista Norte",
    costo: 1400,
    nota: "Entrega inmediata",
    activar: true,
  });
  assert.equal(addActRes.status, 200);
  assert.equal(addActRes.data.proveedor, "Mayorista Norte");
  assert.equal(addActRes.data.costo, 1400);
  const norte = addActRes.data.proveedores.find((s) => s.proveedor === "Mayorista Norte");
  assert.equal(norte.es_principal, true);
  assert.equal(addActRes.data.proveedores.filter((s) => s.es_principal).length, 1);

  // 9. PATCH /api/catalog/:id cambiando precio_venta NO toca fecha_costo_actualizado; cambiando proveedor/costo directo lo marca es_principal=true
  const fcAntesDirecto = addActRes.data.fecha_costo_actualizado;
  const patchPrecio = await dispatch("PATCH", `/api/catalog/${pid}`, { precio_venta: 2100 });
  assert.equal(patchPrecio.status, 200);
  assert.equal(patchPrecio.data.fecha_costo_actualizado, fcAntesDirecto);
  assert.notEqual(patchPrecio.data.fecha_precio_actualizado, basePrecioDate);

  const patchDirecto = await dispatch("PATCH", `/api/catalog/${pid}`, {
    proveedor: "Vinería Tonel",
    costo: 1280,
  });
  assert.equal(patchDirecto.status, 200);
  assert.equal(patchDirecto.data.proveedor, "Vinería Tonel");
  assert.equal(patchDirecto.data.costo, 1280);
  assert.equal(patchDirecto.data.proveedores.find((s) => s.id === tonel.id).es_principal, true);

  // 10. Eliminar proveedor activo (Tonel) -> fallback automático al MÁS RECIENTEMENTE ACTUALIZADO (Mayorista Norte $1400, aunque Yaguar $980 sea más barato)
  await dbClient.execute({
    sql: "UPDATE producto_proveedores SET fecha_actualizacion_costo = ? WHERE id = ?;",
    args: ["2026-09-01T10:00:00.000Z", yaguar.id],
  });
  await dbClient.execute({
    sql: "UPDATE producto_proveedores SET fecha_actualizacion_costo = ? WHERE id = ?;",
    args: ["2026-11-29T22:00:00.000Z", norte.id],
  });

  const delActiveRes = await dispatch("DELETE", `/api/catalog/${pid}/suppliers/${tonel.id}/`);
  assert.equal(delActiveRes.status, 200);
  assert.equal(delActiveRes.data.proveedor, "Mayorista Norte");
  assert.equal(delActiveRes.data.costo, 1400);
  assert.equal(delActiveRes.data.proveedores.find((s) => s.id === norte.id).es_principal, true);
  assert.equal(delActiveRes.data.proveedores.find((s) => s.id === yaguar.id).es_principal, false);

  // 11. Smart Delete físico limpia producto_proveedores en batch atómico
  const delProdRes = await dispatch("DELETE", `/api/catalog/${pid}`);
  assert.equal(delProdRes.status, 200);
  assert.equal(delProdRes.data.eliminado_fisico, true);

  const remPp = await dbClient.execute({
    sql: "SELECT COUNT(*) as cnt FROM producto_proveedores WHERE producto_id = ?;",
    args: [pid],
  });
  assert.equal(Number(remPp.rows[0].cnt), 0);
});
