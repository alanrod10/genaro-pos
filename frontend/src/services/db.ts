import {
  esStockControlado,
  Producto,
  ProductoDeleteResponse,
  ProductoInput,
  ProductoProveedor,
  ProductoProveedorInput,
  ProductoProveedorUpdateInput,
} from "../types/catalog";
import {
  ItemVentaInput,
  TicketDetalle,
  TicketResumen,
  VentaAuditoria,
  VentaLocal,
} from "../types/sales";
import { CargaServicio, CargaServicioInput, ResumenServicios } from "../types/services";
import {
  ArqueoDiario,
  CierreDiario,
  Gasto,
  GastoInput,
  ResumenGastos,
} from "../types/expenses";
import {
  PedidoItem,
  PedidoProveedor,
  PedidoProveedorDetalle,
} from "../types/preventistas";
import {
  PeriodoTipo,
  MetricasDashboard,
  PuntoSerieTemporal,
} from "../types/dashboard";

const DB_NAME = "genaro_pos_db";
const DB_VERSION = 7;

const STORE_VENTAS = "ventas_queue";
const STORE_VENTAS_DEMO = "ventas_demo";
const STORE_CATALOGO = "catalogo_cache";
const STORE_META = "meta";
const STORE_CATALOGO_DEMO = "catalogo_demo";
const STORE_SERVICIOS_DEMO = "servicios_demo";
const STORE_GASTOS_DEMO = "gastos_demo";
const STORE_CIERRES_DEMO = "cierres_demo";
const STORE_PEDIDOS_DEMO = "pedidos_demo";
const STORE_SERVICIOS_QUEUE = "servicios_queue";
const STORE_GASTOS_QUEUE = "gastos_queue";

// ==============================================================================
// REGISTROS ESTÁTICOS DE DEMOSTRACIÓN Y MIGRACIÓN SEGURA
// ==============================================================================

export const VENTAS_DEMO_INICIALES: VentaLocal[] = [
  {
    ticket_id: "T-20261024-001",
    creado_en: "2026-10-24T10:15:00Z",
    estado: "sincronizada",
    intentos: 0,
    anulado: false,
    payload: {
      ticket: {
        ticket_id: "T-20261024-001",
        fecha: "24/10/2026 10:15:00",
        total_venta: 3500,
        monto_efectivo: 3500,
        monto_transf: 0,
        metodo_pago: "EFECTIVO",
        anulado: false,
      },
      items: [
        {
          ticket_id: "T-20261024-001",
          producto: "Gaseosa Cola 500ml",
          cantidad: 2,
          unidad: "Unidad",
          precio_unit: 1000,
          subtotal: 2000,
          metodo_pago: "EFECTIVO",
        },
        {
          ticket_id: "T-20261024-001",
          producto: "Alfajor Triple Chocolate",
          cantidad: 1,
          unidad: "Unidad",
          precio_unit: 1500,
          subtotal: 1500,
          metodo_pago: "EFECTIVO",
        },
      ],
    },
    auditoria: [],
  },
  {
    ticket_id: "T-20261024-002",
    creado_en: "2026-10-24T11:45:00Z",
    estado: "sincronizada",
    intentos: 0,
    anulado: false,
    payload: {
      ticket: {
        ticket_id: "T-20261024-002",
        fecha: "24/10/2026 11:45:00",
        total_venta: 5000,
        monto_efectivo: 0,
        monto_transf: 5000,
        metodo_pago: "TRANSFERENCIA",
        anulado: false,
      },
      items: [
        {
          ticket_id: "T-20261024-002",
          producto: "Cigarrillos Box 20",
          cantidad: 1,
          unidad: "Unidad",
          precio_unit: 4000,
          subtotal: 4000,
          metodo_pago: "TRANSFERENCIA",
        },
        {
          ticket_id: "T-20261024-002",
          producto: "Chicle Menta",
          cantidad: 2,
          unidad: "Unidad",
          precio_unit: 500,
          subtotal: 1000,
          metodo_pago: "TRANSFERENCIA",
        },
      ],
    },
    auditoria: [],
  },
  {
    ticket_id: "T-20261024-003",
    creado_en: "2026-10-24T13:20:00Z",
    estado: "sincronizada",
    intentos: 0,
    anulado: false,
    payload: {
      ticket: {
        ticket_id: "T-20261024-003",
        fecha: "24/10/2026 13:20:00",
        total_venta: 4200,
        monto_efectivo: 2200,
        monto_transf: 2000,
        metodo_pago: "MIXTO",
        anulado: false,
      },
      items: [
        {
          ticket_id: "T-20261024-003",
          producto: "Galletitas Dulces",
          cantidad: 2,
          unidad: "Unidad",
          precio_unit: 1100,
          subtotal: 2200,
          metodo_pago: "MIXTO",
        },
        {
          ticket_id: "T-20261024-003",
          producto: "Agua Mineral 1.5L",
          cantidad: 2,
          unidad: "Unidad",
          precio_unit: 1000,
          subtotal: 2000,
          metodo_pago: "MIXTO",
        },
      ],
    },
    auditoria: [],
  },
];

/**
 * Valida si un ticket coincide inequívocamente con alguno de los registros estáticos
 * conocidos de VENTAS_DEMO_INICIALES.
 */
export function esTicketDemoConocido(ticket: VentaLocal): boolean {
  if (!ticket || !ticket.ticket_id || !ticket.payload || !ticket.payload.ticket) {
    return false;
  }
  const ref = VENTAS_DEMO_INICIALES.find((d) => d.ticket_id === ticket.ticket_id);
  if (!ref) return false;

  const t = ticket.payload.ticket;
  const rt = ref.payload.ticket;

  return (
    t.total_venta === rt.total_venta &&
    t.metodo_pago === rt.metodo_pago &&
    (t.monto_efectivo || 0) === (rt.monto_efectivo || 0) &&
    (t.monto_transf || 0) === (rt.monto_transf || 0) &&
    ticket.creado_en === ref.creado_en
  );
}

/**
 * Migra transaccionalmente los tickets demo conocidos desde ventas_queue hacia ventas_demo.
 * Si un ticket no coincide con los ejemplos conocidos, se conserva estrictamente en ventas_queue.
 */
export async function migrarTicketsDemoDeColaOperativa(db: IDBDatabase): Promise<{
  migrados: number;
  conservados: number;
}> {
  if (
    !db.objectStoreNames.contains(STORE_VENTAS) ||
    !db.objectStoreNames.contains(STORE_VENTAS_DEMO)
  ) {
    return { migrados: 0, conservados: 0 };
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_VENTAS, STORE_VENTAS_DEMO], "readwrite");
    const storeQueue = tx.objectStore(STORE_VENTAS);
    const storeDemo = tx.objectStore(STORE_VENTAS_DEMO);

    let migrados = 0;
    let conservados = 0;

    const getAllReq = storeQueue.getAll();
    getAllReq.onsuccess = () => {
      const tickets = (getAllReq.result || []) as VentaLocal[];
      for (const t of tickets) {
        if (esTicketDemoConocido(t)) {
          storeDemo.put(t);
          storeQueue.delete(t.ticket_id);
          migrados++;
        } else {
          conservados++;
        }
      }
    };
    getAllReq.onerror = () => reject(getAllReq.error);

    tx.oncomplete = () => resolve({ migrados, conservados });
    tx.onerror = () => reject(tx.error);
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;

      // 1. Cola persistente de ventas
      if (!db.objectStoreNames.contains(STORE_VENTAS)) {
        const store = db.createObjectStore(STORE_VENTAS, { keyPath: "ticket_id" });
        store.createIndex("estado", "estado", { unique: false });
        store.createIndex("creado_en", "creado_en", { unique: false });
      }

      // 2. Caché local de catálogo remoto
      if (!db.objectStoreNames.contains(STORE_CATALOGO)) {
        db.createObjectStore(STORE_CATALOGO, { keyPath: "id_producto" });
      }

      // 3. Metadatos (ej. fecha de última actualización de catálogo)
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "clave" });
      }

      // 4. Catálogo demo local editable e independiente (Fase 14.3)
      if (!db.objectStoreNames.contains(STORE_CATALOGO_DEMO)) {
        const storeDemo = db.createObjectStore(STORE_CATALOGO_DEMO, { keyPath: "id_producto" });
        storeDemo.createIndex("activo", "activo", { unique: false });
      }

      // 5. Historial de Cargas y Servicios Demo local e independiente (Fase 14.4)
      if (!db.objectStoreNames.contains(STORE_SERVICIOS_DEMO)) {
        const storeServicios = db.createObjectStore(STORE_SERVICIOS_DEMO, {
          keyPath: "id",
          autoIncrement: true,
        });
        storeServicios.createIndex("anulado", "anulado", { unique: false });
        storeServicios.createIndex("fecha", "fecha", { unique: false });
        storeServicios.createIndex("servicio", "servicio", { unique: false });
      }

      // 6. Gastos y Retiros Demo local e independiente (Fase 14.5)
      if (!db.objectStoreNames.contains(STORE_GASTOS_DEMO)) {
        const storeGastos = db.createObjectStore(STORE_GASTOS_DEMO, {
          keyPath: "id",
          autoIncrement: true,
        });
        storeGastos.createIndex("anulado", "anulado", { unique: false });
        storeGastos.createIndex("fecha", "fecha", { unique: false });
        storeGastos.createIndex("tipo", "tipo", { unique: false });
        storeGastos.createIndex("metodo_pago", "metodo_pago", { unique: false });
      }

      // 7. Cierres Diarios Demo (Fase 14.5)
      if (!db.objectStoreNames.contains(STORE_CIERRES_DEMO)) {
        db.createObjectStore(STORE_CIERRES_DEMO, { keyPath: "fecha" });
      }

      // 8. Pedidos a Proveedores Demo (Fase 14.7)
      if (!db.objectStoreNames.contains(STORE_PEDIDOS_DEMO)) {
        const storePedidos = db.createObjectStore(STORE_PEDIDOS_DEMO, { keyPath: "id" });
        storePedidos.createIndex("proveedor", "proveedor", { unique: false });
        storePedidos.createIndex("fecha", "fecha", { unique: false });
        storePedidos.createIndex("estado", "estado", { unique: false });
      }

      // 9. Ventas Demo locales e independientes (Fase 14.8)
      if (!db.objectStoreNames.contains(STORE_VENTAS_DEMO)) {
        const storeVentasDemo = db.createObjectStore(STORE_VENTAS_DEMO, { keyPath: "ticket_id" });
        storeVentasDemo.createIndex("estado", "estado", { unique: false });
        storeVentasDemo.createIndex("creado_en", "creado_en", { unique: false });
      }

      // 10. Cola offline persistente de Servicios para Modo Conectado (Sección 21)
      if (!db.objectStoreNames.contains(STORE_SERVICIOS_QUEUE)) {
        const storeSrvQueue = db.createObjectStore(STORE_SERVICIOS_QUEUE, {
          keyPath: "idempotency_key",
        });
        storeSrvQueue.createIndex("estado", "estado", { unique: false });
        storeSrvQueue.createIndex("creado_en", "creado_en", { unique: false });
      }

      // 11. Cola offline persistente de Gastos para Modo Conectado (Sección 21)
      if (!db.objectStoreNames.contains(STORE_GASTOS_QUEUE)) {
        const storeGasQueue = db.createObjectStore(STORE_GASTOS_QUEUE, {
          keyPath: "idempotency_key",
        });
        storeGasQueue.createIndex("estado", "estado", { unique: false });
        storeGasQueue.createIndex("creado_en", "creado_en", { unique: false });
      }
    };

    request.onsuccess = async () => {
      const db = request.result;
      try {
        await migrarTicketsDemoDeColaOperativa(db);
      } catch (err) {
        console.warn("Advertencia en migración transaccional de ventas demo:", err);
      }
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

export function resetDBInstance(): void {
  dbPromise = null;
}

// ==============================================================================
// OPERACIONES SOBRE LA COLA DE VENTAS
// ==============================================================================

export async function guardarVentaLocal(venta: VentaLocal): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS, "readwrite");
    const store = tx.objectStore(STORE_VENTAS);
    const req = store.put(venta);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function obtenerVentaLocal(ticket_id: string): Promise<VentaLocal | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS, "readonly");
    const store = tx.objectStore(STORE_VENTAS);
    const req = store.get(ticket_id);
    req.onsuccess = () => resolve(req.result as VentaLocal | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function listarVentasLocales(): Promise<VentaLocal[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS, "readonly");
    const store = tx.objectStore(STORE_VENTAS);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as VentaLocal[];
      // Ordenar por fecha descendente
      items.sort((a, b) => new Date(b.creado_en).getTime() - new Date(a.creado_en).getTime());
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function actualizarEstadoVenta(
  ticket_id: string,
  updates: Partial<VentaLocal>
): Promise<VentaLocal | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS, "readwrite");
    const store = tx.objectStore(STORE_VENTAS);
    const getReq = store.get(ticket_id);

    getReq.onsuccess = () => {
      const actual = getReq.result as VentaLocal | undefined;
      if (!actual) {
        resolve(undefined);
        return;
      }
      const nuevo: VentaLocal = { ...actual, ...updates };
      const putReq = store.put(nuevo);
      putReq.onsuccess = () => resolve(nuevo);
      putReq.onerror = () => reject(putReq.error);
    };
    getReq.onerror = () => reject(getReq.error);
  });
}

export async function eliminarVentaLocal(ticketId: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const stores: string[] = [];
    if (db.objectStoreNames.contains(STORE_VENTAS)) {
      stores.push(STORE_VENTAS);
    }
    if (db.objectStoreNames.contains("ventas_locales")) {
      stores.push("ventas_locales");
    }
    if (db.objectStoreNames.contains(STORE_VENTAS_DEMO)) {
      stores.push(STORE_VENTAS_DEMO);
    }

    if (stores.length === 0) {
      resolve();
      return;
    }

    const tx = db.transaction(stores, "readwrite");
    for (const s of stores) {
      tx.objectStore(s).delete(ticketId);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// ==============================================================================
// OPERACIONES SOBRE VENTAS DEMO (STORE_VENTAS_DEMO)
// ==============================================================================

export async function guardarVentaDemo(venta: VentaLocal): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_VENTAS_DEMO);
    const req = store.put(venta);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function obtenerVentaDemo(ticket_id: string): Promise<VentaLocal | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS_DEMO, "readonly");
    const store = tx.objectStore(STORE_VENTAS_DEMO);
    const req = store.get(ticket_id);
    req.onsuccess = () => resolve(req.result as VentaLocal | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function listarVentasDemo(): Promise<VentaLocal[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS_DEMO, "readonly");
    const store = tx.objectStore(STORE_VENTAS_DEMO);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as VentaLocal[];
      // Ordenar por fecha descendente
      items.sort((a, b) => new Date(b.creado_en).getTime() - new Date(a.creado_en).getTime());
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function actualizarEstadoVentaDemo(
  ticket_id: string,
  updates: Partial<VentaLocal>
): Promise<VentaLocal | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VENTAS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_VENTAS_DEMO);
    const getReq = store.get(ticket_id);

    getReq.onsuccess = () => {
      const actual = getReq.result as VentaLocal | undefined;
      if (!actual) {
        resolve(undefined);
        return;
      }
      const nuevo: VentaLocal = { ...actual, ...updates };
      const putReq = store.put(nuevo);
      putReq.onsuccess = () => resolve(nuevo);
      putReq.onerror = () => reject(putReq.error);
    };
    getReq.onerror = () => reject(getReq.error);
  });
}

export async function inicializarVentasDemoSiVacio(): Promise<void> {
  const actuales = await listarVentasDemo();
  if (actuales.length === 0) {
    for (const v of VENTAS_DEMO_INICIALES) {
      await guardarVentaDemo(v);
    }
  }
}

export async function listarVentasHistorialDemo(filtros?: {
  fecha?: string;
  metodo_pago?: string;
  busqueda?: string;
  incluir_anuladas?: boolean;
}): Promise<TicketResumen[]> {
  await inicializarVentasDemoSiVacio();
  const lista = await listarVentasDemo();

  let resultado = lista.map((v) => {
    const isAnulado = Boolean(v.anulado || v.payload.ticket.anulado);
    const resumenItems = v.payload.items
      .map((it) => `${it.producto} x${it.cantidad}`)
      .join(", ");

    return {
      ticket_id: v.ticket_id,
      fecha: v.payload.ticket.fecha || fechaArgentinaTexto(new Date(v.creado_en)),
      fecha_hora_utc: v.creado_en,
      total_venta: v.payload.ticket.total_venta,
      monto_efectivo: v.payload.ticket.monto_efectivo,
      monto_transferencia: v.payload.ticket.monto_transf,
      monto_transf: v.payload.ticket.monto_transf,
      metodo_pago: v.payload.ticket.metodo_pago,
      cantidad_items: v.payload.items.length,
      anulado: isAnulado,
      motivo_anulacion: v.motivo_anulacion || v.payload.ticket.motivo_anulacion,
      resumen_items: resumenItems,
    } as TicketResumen;
  });

  if (filtros) {
    if (filtros.incluir_anuladas === false) {
      resultado = resultado.filter((t) => !t.anulado);
    }

    if (filtros.metodo_pago && filtros.metodo_pago !== "TODOS") {
      resultado = resultado.filter(
        (t) => t.metodo_pago.toUpperCase() === filtros.metodo_pago?.toUpperCase()
      );
    }

    if (filtros.fecha) {
      const targetDate = filtros.fecha.trim();
      resultado = resultado.filter((t) => {
        try {
          if (t.fecha_hora_utc?.startsWith(targetDate)) return true;
          const [d, m, y] = t.fecha.split(" ")[0].split("/").map(Number);
          const tDate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
          return tDate === targetDate;
        } catch {
          return false;
        }
      });
    }

    if (filtros.busqueda && filtros.busqueda.trim()) {
      const q = filtros.busqueda.trim().toLowerCase();
      resultado = resultado.filter((t) => {
        const matchId = t.ticket_id.toLowerCase().includes(q);
        const matchItems = t.resumen_items?.toLowerCase().includes(q) || false;
        return matchId || matchItems;
      });
    }
  }

  return resultado;
}

export async function obtenerDetalleTicketDemo(
  ticket_id: string
): Promise<TicketDetalle | undefined> {
  await inicializarVentasDemoSiVacio();
  const v = await obtenerVentaDemo(ticket_id);
  if (!v) return undefined;

  const isAnulado = Boolean(v.anulado || v.payload.ticket.anulado);

  return {
    ticket_id: v.ticket_id,
    fecha: v.payload.ticket.fecha || fechaArgentinaTexto(new Date(v.creado_en)),
    fecha_hora_utc: v.creado_en,
    total_venta: v.payload.ticket.total_venta,
    monto_efectivo: v.payload.ticket.monto_efectivo,
    monto_transferencia: v.payload.ticket.monto_transf,
    monto_transf: v.payload.ticket.monto_transf,
    metodo_pago: v.payload.ticket.metodo_pago,
    anulado: isAnulado,
    motivo_anulacion: v.motivo_anulacion || v.payload.ticket.motivo_anulacion,
    items: v.payload.items,
    auditoria: v.auditoria || [],
  };
}

export async function anularVentaDemo(
  ticket_id: string,
  motivo: string = "Anulación solicitada por usuario",
  usuario: string = "sistema"
): Promise<TicketDetalle> {
  const actual = await obtenerVentaDemo(ticket_id);
  if (!actual) {
    throw new Error(`El ticket '${ticket_id}' no existe.`);
  }

  const prevTotal = actual.payload.ticket.total_venta;
  const nuevoAuditoria: VentaAuditoria = {
    id: Date.now(),
    ticket_id,
    accion: "ANULACION",
    motivo,
    usuario,
    datos_previos_json: JSON.stringify({
      total_venta: prevTotal,
      anulado: Boolean(actual.anulado),
    }),
    datos_nuevos_json: JSON.stringify({
      total_venta: prevTotal,
      anulado: true,
      motivo_anulacion: motivo,
    }),
    creado_en_utc: new Date().toISOString(),
  };

  const listaAudit = [...(actual.auditoria || []), nuevoAuditoria];

  const updatedPayload = {
    ...actual.payload,
    ticket: {
      ...actual.payload.ticket,
      anulado: true,
      motivo_anulacion: motivo,
    },
  };

  const updatedVenta: VentaLocal = {
    ...actual,
    anulado: true,
    motivo_anulacion: motivo,
    payload: updatedPayload,
    auditoria: listaAudit,
  };

  await guardarVentaDemo(updatedVenta);

  return {
    ticket_id,
    fecha: updatedPayload.ticket.fecha,
    fecha_hora_utc: actual.creado_en,
    total_venta: updatedPayload.ticket.total_venta,
    monto_efectivo: updatedPayload.ticket.monto_efectivo,
    monto_transferencia: updatedPayload.ticket.monto_transf,
    monto_transf: updatedPayload.ticket.monto_transf,
    metodo_pago: updatedPayload.ticket.metodo_pago,
    anulado: true,
    motivo_anulacion: motivo,
    items: updatedPayload.items,
    auditoria: listaAudit,
  };
}

export async function editarItemVentaDemo(
  ticket_id: string,
  itemIndex: number,
  nuevaCantidad?: number,
  nuevoSubtotal?: number,
  usuario: string = "sistema"
): Promise<TicketDetalle> {
  const actual = await obtenerVentaDemo(ticket_id);
  if (!actual) {
    throw new Error(`El ticket '${ticket_id}' no existe.`);
  }
  if (actual.anulado || actual.payload.ticket.anulado) {
    throw new Error(`No se puede modificar un ticket anulado ('${ticket_id}').`);
  }
  if (itemIndex < 0 || itemIndex >= actual.payload.items.length) {
    throw new Error(`El índice de ítem (${itemIndex}) no existe en el ticket.`);
  }

  const items = [...actual.payload.items];
  const itemActual = items[itemIndex];

  const cantFinal =
    nuevaCantidad !== undefined && nuevaCantidad > 0 ? nuevaCantidad : itemActual.cantidad;
  const subtotalFinal =
    nuevoSubtotal !== undefined && nuevoSubtotal >= 0
      ? nuevoSubtotal
      : Math.round(cantFinal * itemActual.precio_unit);

  const prevItem = { ...itemActual };
  items[itemIndex] = {
    ...itemActual,
    cantidad: cantFinal,
    subtotal: subtotalFinal,
  };

  const newTotal = items.reduce((acc, it) => acc + it.subtotal, 0);
  const oldTotal = actual.payload.ticket.total_venta;
  const efvo = actual.payload.ticket.monto_efectivo;
  const transf = actual.payload.ticket.monto_transf;
  const diff = oldTotal - newTotal;

  let newEfvo = efvo;
  let newTransf = transf;
  let isAnulado = false;
  let motivoAnulacion: string | undefined;

  if (newTotal <= 0) {
    isAnulado = true;
    motivoAnulacion = "Total recalculado en $0";
    newEfvo = 0;
    newTransf = 0;
  } else {
    if (diff > 0) {
      if (efvo >= diff) {
        newEfvo = efvo - diff;
      } else {
        newEfvo = 0;
        newTransf = Math.max(0, transf - (diff - efvo));
      }
    } else if (diff < 0) {
      if (transf > 0 && efvo === 0) {
        newTransf = transf - diff;
      } else {
        newEfvo = efvo - diff;
      }
    }

    if (newEfvo + newTransf !== newTotal) {
      newEfvo = Math.max(0, newTotal - newTransf);
    }
  }

  let newMetodo = actual.payload.ticket.metodo_pago;
  if (newEfvo > 0 && newTransf > 0) {
    newMetodo = "MIXTO";
  } else if (newEfvo > 0) {
    newMetodo = "EFECTIVO";
  } else {
    newMetodo = "TRANSFERENCIA";
  }

  const nuevoAuditoria: VentaAuditoria = {
    id: Date.now(),
    ticket_id,
    item_id: itemIndex,
    accion: "EDICION_ITEM",
    motivo: `Modificado ${itemActual.producto}`,
    usuario,
    datos_previos_json: JSON.stringify(prevItem),
    datos_nuevos_json: JSON.stringify(items[itemIndex]),
    creado_en_utc: new Date().toISOString(),
  };

  const listaAudit = [...(actual.auditoria || []), nuevoAuditoria];

  const updatedPayload = {
    ticket: {
      ...actual.payload.ticket,
      total_venta: newTotal,
      monto_efectivo: newEfvo,
      monto_transf: newTransf,
      metodo_pago: newMetodo,
      anulado: isAnulado,
      motivo_anulacion: motivoAnulacion,
    },
    items,
  };

  const updatedVenta: VentaLocal = {
    ...actual,
    anulado: isAnulado,
    motivo_anulacion: motivoAnulacion,
    payload: updatedPayload,
    auditoria: listaAudit,
  };

  await guardarVentaDemo(updatedVenta);

  return {
    ticket_id,
    fecha: updatedPayload.ticket.fecha,
    fecha_hora_utc: actual.creado_en,
    total_venta: newTotal,
    monto_efectivo: newEfvo,
    monto_transferencia: newTransf,
    monto_transf: newTransf,
    metodo_pago: newMetodo,
    anulado: isAnulado,
    motivo_anulacion: motivoAnulacion,
    items,
    auditoria: listaAudit,
  };
}

// ==============================================================================
// OPERACIONES SOBRE EL CATÁLOGO CACHEADO
// ==============================================================================

export async function guardarCatalogoCache(productos: Producto[]): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_CATALOGO, STORE_META], "readwrite");
    const catStore = tx.objectStore(STORE_CATALOGO);
    const metaStore = tx.objectStore(STORE_META);

    catStore.clear();
    for (const prod of productos) {
      catStore.put(prod);
    }
    metaStore.put({ clave: "catalogo_actualizado_en", valor: new Date().toISOString() });

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function obtenerCatalogoCache(): Promise<{
  productos: Producto[];
  actualizado_en?: string;
}> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_CATALOGO, STORE_META], "readonly");
    const catStore = tx.objectStore(STORE_CATALOGO);
    const metaStore = tx.objectStore(STORE_META);

    const catReq = catStore.getAll();
    const metaReq = metaStore.get("catalogo_actualizado_en");

    tx.oncomplete = () => {
      resolve({
        productos: (catReq.result || []) as Producto[],
        actualizado_en: metaReq.result ? (metaReq.result.valor as string) : undefined,
      });
    };
    tx.onerror = () => reject(tx.error);
  });
}

function round3Local(v: number): number {
  const res = Math.round(Number(v || 0) * 1000) / 1000;
  return Object.is(res, -0) ? 0 : res;
}

/**
 * Descuenta en memoria stock_actual de productos con controla_stock activo tras una venta
 * (tanto online como encolada offline). Jamás bloquea ni recorta negativos.
 */
export function aplicarDescuentoStockProductos(
  productos: Producto[],
  items: ItemVentaInput[]
): Producto[] {
  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(productos)) {
    return productos;
  }

  const byId = new Map<number, number>();
  const byName = new Map<string, number>();

  for (const it of items) {
    const qty = Number(it.cantidad || 0);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    if (it.producto_id !== undefined && it.producto_id !== null && Number.isFinite(Number(it.producto_id))) {
      const pid = Number(it.producto_id);
      byId.set(pid, round3Local((byId.get(pid) || 0) + qty));
    } else if (it.producto && it.producto.trim()) {
      const key = it.producto.trim().toLowerCase();
      byName.set(key, round3Local((byName.get(key) || 0) + qty));
    }
  }

  if (byId.size === 0 && byName.size === 0) return productos;

  // Evitar ambigüedad por nombre si existieran duplicados
  const nameCounts = new Map<string, number>();
  for (const p of productos) {
    const k = p.nombre.trim().toLowerCase();
    nameCounts.set(k, (nameCounts.get(k) || 0) + 1);
  }

  const nowIso = new Date().toISOString();
  let changed = false;

  const next = productos.map((prod) => {
    if (!esStockControlado(prod)) return prod;
    let delta = 0;
    const dId = byId.get(prod.id_producto);
    if (dId) delta = round3Local(delta + dId);
    const nameKey = prod.nombre.trim().toLowerCase();
    if (nameCounts.get(nameKey) === 1) {
      const dName = byName.get(nameKey);
      if (dName) delta = round3Local(delta + dName);
    }
    if (delta <= 0) return prod;
    changed = true;
    const stockAnt = Number(prod.stock_actual ?? 0);
    return {
      ...prod,
      stock_actual: round3Local(stockAnt - delta),
      fecha_stock_actualizado: nowIso,
    };
  });

  return changed ? next : productos;
}

export async function descontarStockCatalogoLocal(
  items: ItemVentaInput[],
  usarAlmacenDemo: boolean
): Promise<void> {
  if (!Array.isArray(items) || items.length === 0) return;
  const storeName = usarAlmacenDemo ? STORE_CATALOGO_DEMO : STORE_CATALOGO;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    const getAllReq = store.getAll();
    getAllReq.onsuccess = () => {
      const actuales = (getAllReq.result || []) as Producto[];
      if (actuales.length === 0) return;
      const actualizados = aplicarDescuentoStockProductos(actuales, items);
      if (actualizados !== actuales) {
        for (const p of actualizados) {
          store.put(p);
        }
      }
    };
    getAllReq.onerror = () => reject(getAllReq.error);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function actualizarProductoDemoDirecto(
  id_producto: number,
  mutator: (p: Producto) => Producto
): Promise<Producto | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.get(id_producto);
    let resultado: Producto | null = null;
    req.onsuccess = () => {
      const actual = req.result as Producto | undefined;
      if (!actual) return;
      resultado = mutator(asegurarProveedoresInicialesDemo(actual));
      store.put(resultado);
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => resolve(resultado);
    tx.onerror = () => reject(tx.error);
  });
}

// ==============================================================================
// OPERACIONES DEL CATÁLOGO DEMO INDEPENDIENTE (Modo Demo Público / Offline)
// ==============================================================================

function normalizarTsDemo(ts?: string | null): string {
  if (!ts) return "";
  return String(ts).trim().replace("T", " ").replace(/Z$/i, "");
}

function ordenarCotizacionesDemo(lista: ProductoProveedor[]): ProductoProveedor[] {
  return [...lista].sort((a, b) => {
    const ca = Number(a.costo || 0);
    const cb = Number(b.costo || 0);
    if (Math.abs(ca - cb) > 1e-6) return ca - cb;
    const ta = normalizarTsDemo(a.fecha_actualizacion_costo);
    const tb = normalizarTsDemo(b.fecha_actualizacion_costo);
    if (Boolean(ta) !== Boolean(tb)) return ta ? -1 : 1;
    if (ta !== tb) return ta > tb ? -1 : 1;
    return Number(a.id || 0) - Number(b.id || 0);
  });
}

function compararFallbackRecienteDemo(a: ProductoProveedor, b: ProductoProveedor): number {
  const ta = normalizarTsDemo(a.fecha_actualizacion_costo);
  const tb = normalizarTsDemo(b.fecha_actualizacion_costo);
  if (ta !== tb) return ta > tb ? -1 : 1;
  const ca = Number(a.costo || 0);
  const cb = Number(b.costo || 0);
  const pa = ca > 0 ? 0 : 1;
  const pb = cb > 0 ? 0 : 1;
  if (pa !== pb) return pa - pb;
  if (Math.abs(ca - cb) > 1e-6) return ca - cb;
  return Number(a.id || 0) - Number(b.id || 0);
}

function sincronizarProveedoresActivoDemo(
  lista: ProductoProveedor[]
): { proveedores: ProductoProveedor[]; activo: ProductoProveedor | null } {
  if (!lista || lista.length === 0) {
    return { proveedores: [], activo: null };
  }
  const principales = lista.filter((c) => c.es_principal === true);
  let ganador: ProductoProveedor;
  if (principales.length === 1) {
    ganador = principales[0];
  } else if (principales.length > 1) {
    ganador = [...principales].sort(compararFallbackRecienteDemo)[0];
  } else {
    ganador = [...lista].sort(compararFallbackRecienteDemo)[0];
  }
  const normalizados = ordenarCotizacionesDemo(
    lista.map((c) => ({ ...c, es_principal: c.id === ganador.id }))
  );
  const activoFinal = normalizados.find((c) => c.id === ganador.id) || null;
  return { proveedores: normalizados, activo: activoFinal };
}

function asegurarProveedoresInicialesDemo(prod: Producto): Producto {
  const tieneProvs = Array.isArray(prod.proveedores);
  const provLimpio = (prod.proveedor || "").trim();
  let proveedores: ProductoProveedor[];
  if (tieneProvs) {
    const base = prod.proveedores!;
    const hasPrincipal = base.some((s) => s.es_principal === true);
    if (hasPrincipal || base.length === 0) {
      proveedores = sincronizarProveedoresActivoDemo(base).proveedores;
    } else {
      const matchIdx = base.findIndex(
        (s) => s.proveedor.trim().toLowerCase() === provLimpio.toLowerCase()
      );
      const marcados =
        matchIdx >= 0
          ? base.map((s, i) => ({ ...s, es_principal: i === matchIdx }))
          : base;
      proveedores = sincronizarProveedoresActivoDemo(marcados).proveedores;
    }
  } else {
    proveedores = provLimpio
      ? [
          {
            id: prod.id_producto * 1000 + 1,
            producto_id: prod.id_producto,
            proveedor: provLimpio,
            costo: Number(prod.costo || 0),
            nota: null,
            fecha_actualizacion_costo: prod.fecha_costo_actualizado ?? null,
            es_principal: true,
          },
        ]
      : [];
  }

  const costoNormalBase =
    prod.costo_normal !== undefined && prod.costo_normal !== null
      ? Number(prod.costo_normal)
      : Number(prod.costo || 0);
  const costoPromoBase =
    prod.costo_promo !== undefined && prod.costo_promo !== null
      ? Number(prod.costo_promo)
      : null;

  return {
    ...prod,
    costo_normal: costoNormalBase,
    costo_promo: costoPromoBase,
    activo: prod.activo !== undefined ? prod.activo : true,
    fecha_costo_actualizado: prod.fecha_costo_actualizado ?? null,
    fecha_precio_actualizado: prod.fecha_precio_actualizado ?? null,
    controla_stock: prod.controla_stock === 1 || prod.controla_stock === true ? 1 : 0,
    stock_actual: Number.isFinite(Number(prod.stock_actual)) ? round3Local(Number(prod.stock_actual)) : 0,
    stock_minimo: Number.isFinite(Number(prod.stock_minimo)) ? round3Local(Number(prod.stock_minimo)) : 0,
    fecha_stock_actualizado: prod.fecha_stock_actualizado ?? null,
    proveedores: proveedores.map((s) => ({
      ...s,
      costo_normal:
        s.costo_normal !== undefined && s.costo_normal !== null
          ? Number(s.costo_normal)
          : Number(s.costo || 0),
      costo_promo:
        s.costo_promo !== undefined && s.costo_promo !== null
          ? Number(s.costo_promo)
          : null,
    })),
  };
}

export async function inicializarCatalogoDemoSiVacio(
  productosBase: Producto[]
): Promise<Producto[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const countReq = store.count();

    countReq.onsuccess = () => {
      if (countReq.result === 0) {
        const preparados = productosBase.map(asegurarProveedoresInicialesDemo);
        for (const prod of preparados) {
          store.put(prod);
        }
        tx.oncomplete = () => {
          resolve(preparados);
        };
      } else {
        const getAllReq = store.getAll();
        getAllReq.onsuccess = () => {
          resolve(((getAllReq.result || []) as Producto[]).map(asegurarProveedoresInicialesDemo));
        };
      }
    };
    countReq.onerror = () => reject(countReq.error);
  });
}

export async function listarProductosDemo(
  soloActivos: boolean = false
): Promise<Producto[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readonly");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.getAll();

    req.onsuccess = () => {
      let items = ((req.result || []) as Producto[]).map(asegurarProveedoresInicialesDemo);
      if (soloActivos) {
        items = items.filter((p) => p.activo !== false);
      }
      items.sort((a, b) => a.id_producto - b.id_producto);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

function normalizarMontoDemo(val: number): number {
  const rounded = Number(Number(val).toFixed(2));
  return Number.isInteger(rounded) ? rounded : rounded;
}

function validarParCostosDemo(
  costoNormalRaw: number | string | undefined,
  costoPromoRaw: number | string | null | undefined
): { costoNormal: number; costoPromo: number | null; costo: number } {
  const cnNum = Number(costoNormalRaw ?? 0);
  if (!Number.isFinite(cnNum) || cnNum < 0) {
    throw new Error("El costo normal debe ser un número mayor o igual a cero.");
  }
  const costoNormal = normalizarMontoDemo(cnNum);

  let costoPromo: number | null = null;
  const hasPromo =
    costoPromoRaw !== null &&
    costoPromoRaw !== undefined &&
    !(typeof costoPromoRaw === "string" && !costoPromoRaw.trim());

  if (hasPromo) {
    const cpNum = Number(costoPromoRaw);
    if (!Number.isFinite(cpNum)) {
      throw new Error("El costo con descuento (promo) debe ser un número válido.");
    }
    const cpRounded = normalizarMontoDemo(cpNum);
    if (costoNormal <= 0) {
      throw new Error("Para cargar un costo con descuento (promo), el costo normal debe ser mayor a cero.");
    }
    if (cpRounded <= 0) {
      throw new Error("El costo con descuento (promo) debe ser mayor a cero.");
    }
    if (cpRounded >= costoNormal) {
      throw new Error("El costo con descuento (promo) debe ser estrictamente menor al costo normal.");
    }
    costoPromo = cpRounded;
  }

  return {
    costoNormal,
    costoPromo,
    costo: costoPromo !== null ? costoPromo : costoNormal,
  };
}

function huboCambioCostosDemo(
  cnAnt: number,
  cpAnt: number | null | undefined,
  cAnt: number,
  cnNuev: number,
  cpNuev: number | null | undefined,
  cNuev: number
): boolean {
  if (Math.abs(Number(cnAnt || 0) - Number(cnNuev || 0)) > 1e-6) return true;
  if (Math.abs(Number(cAnt || 0) - Number(cNuev || 0)) > 1e-6) return true;
  const antNull = cpAnt === null || cpAnt === undefined;
  const nuevNull = cpNuev === null || cpNuev === undefined;
  if (antNull !== nuevNull) return true;
  if (!antNull && !nuevNull && Math.abs(Number(cpAnt) - Number(cpNuev)) > 1e-6) return true;
  return false;
}

export async function crearProductoDemo(
  datos: ProductoInput
): Promise<Producto> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);

  // Validación de unicidad de nombre (insensible a mayúsculas)
  const duplicado = productos.find(
    (p) => p.nombre.trim().toLowerCase() === datos.nombre.trim().toLowerCase()
  );
  if (duplicado) {
    throw new Error(`Ya existe un producto con el nombre "${datos.nombre.trim()}".`);
  }

  const maxId = productos.reduce((max, p) => Math.max(max, p.id_producto), 0);
  const nuevoId = maxId + 1;
  const cnIn = datos.costo_normal !== undefined ? datos.costo_normal : (datos.costo ?? 0);
  const { costoNormal, costoPromo, costo } = validarParCostosDemo(cnIn, datos.costo_promo);
  const precio = Math.round(Number(datos.precio_venta) || 0);
  const margen = costo > 0 ? parseFloat(((precio - costo) / costo).toFixed(4)) : 0.0;
  const nowIso = new Date().toISOString();
  const fecha = nowIso.split("T")[0];
  const provLimpio = datos.proveedor.trim() || "General";

  const proveedores: ProductoProveedor[] = provLimpio
    ? [
        {
          id: nuevoId * 1000 + 1,
          producto_id: nuevoId,
          proveedor: provLimpio,
          costo,
          costo_normal: costoNormal,
          costo_promo: costoPromo,
          nota: null,
          fecha_actualizacion_costo: nowIso,
          es_principal: true,
        },
      ]
    : [];

  const nuevo: Producto = {
    id_producto: nuevoId,
    nombre: datos.nombre.trim(),
    categoria: datos.categoria.trim() || "Otro",
    proveedor: provLimpio,
    unidad: datos.unidad.trim() || "Unidad",
    costo,
    costo_normal: costoNormal,
    costo_promo: costoPromo,
    precio_venta: precio,
    precio_dia: precio,
    precio_noche: precio,
    margen_porcentaje: margen,
    activo: datos.activo !== undefined ? datos.activo : true,
    fecha_act: fecha,
    fecha_costo_actualizado: nowIso,
    fecha_precio_actualizado: nowIso,
    proveedores,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.add(nuevo);
    req.onsuccess = () => resolve(nuevo);
    req.onerror = () => reject(req.error);
  });
}

export async function editarProductoDemo(
  id_producto: number,
  cambios: Partial<ProductoInput>
): Promise<Producto> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const actual = productos.find((p) => p.id_producto === id_producto);
  if (!actual) {
    throw new Error(`No se encontró el producto con ID ${id_producto}.`);
  }

  if (cambios.nombre && cambios.nombre.trim()) {
    const duplicado = productos.find(
      (p) =>
        p.id_producto !== id_producto &&
        p.nombre.trim().toLowerCase() === cambios.nombre!.trim().toLowerCase()
    );
    if (duplicado) {
      throw new Error(`Ya existe otro producto con el nombre "${cambios.nombre.trim()}".`);
    }
  }

  const nowIso = new Date().toISOString();
  const costoAnterior = Number(actual.costo || 0);
  const cnAnterior = Number(actual.costo_normal ?? costoAnterior);
  const cpAnterior = actual.costo_promo ?? null;
  const precioAnterior = Number(actual.precio_venta ?? actual.precio_dia ?? 0);
  const provAnterior = (actual.proveedor || "General").trim();

  let costoFinal = costoAnterior;
  let cnFinal = cnAnterior;
  let cpFinal: number | null = cpAnterior;
  let cambioCostoReal = false;

  const hasCnKey = cambios.costo_normal !== undefined && cambios.costo_normal !== null;
  const hasCpKey = Object.prototype.hasOwnProperty.call(cambios, "costo_promo");
  const hasCKey = cambios.costo !== undefined && cambios.costo !== null;

  if (hasCnKey || hasCpKey || hasCKey) {
    let cnIn: number;
    let cpIn: number | null | undefined;
    if (hasCnKey) {
      cnIn = Number(cambios.costo_normal);
      cpIn = hasCpKey ? cambios.costo_promo : cpAnterior;
    } else if (hasCKey) {
      cnIn = Number(cambios.costo);
      cpIn = hasCpKey ? cambios.costo_promo : null;
    } else {
      cnIn = cnAnterior;
      cpIn = cambios.costo_promo;
    }
    const res = validarParCostosDemo(cnIn, cpIn);
    cnFinal = res.costoNormal;
    cpFinal = res.costoPromo;
    costoFinal = res.costo;
    cambioCostoReal = huboCambioCostosDemo(cnAnterior, cpAnterior, costoAnterior, cnFinal, cpFinal, costoFinal);
  }

  const precioFinal =
    cambios.precio_venta !== undefined
      ? Math.round(Number(cambios.precio_venta) || 0)
      : precioAnterior;
  let provFinal =
    cambios.proveedor !== undefined ? cambios.proveedor.trim() || "General" : provAnterior;

  const cambioPrecioReal = Math.abs(precioFinal - precioAnterior) > 1e-6;
  const cambioProvReal =
    cambios.proveedor !== undefined && provFinal.toLowerCase() !== provAnterior.toLowerCase();

  let proveedores = [...(actual.proveedores || [])];
  let fechaCosto = actual.fecha_costo_actualizado ?? null;
  const fechaPrecio = cambioPrecioReal ? nowIso : (actual.fecha_precio_actualizado ?? null);

  if ((cambioCostoReal || cambioProvReal) && provFinal) {
    proveedores = proveedores.map((s) => ({ ...s, es_principal: false }));
    const idx = proveedores.findIndex(
      (s) => s.proveedor.trim().toLowerCase() === provFinal.toLowerCase()
    );
    if (idx >= 0) {
      const prev = proveedores[idx];
      const cambioCotCosto = huboCambioCostosDemo(
        Number(prev.costo_normal ?? prev.costo ?? 0),
        prev.costo_promo ?? null,
        Number(prev.costo || 0),
        cnFinal,
        cpFinal,
        costoFinal
      );
      proveedores[idx] = {
        ...prev,
        proveedor: provFinal,
        costo: costoFinal,
        costo_normal: cnFinal,
        costo_promo: cpFinal,
        fecha_actualizacion_costo: cambioCotCosto ? nowIso : (prev.fecha_actualizacion_costo ?? null),
        es_principal: true,
      };
    } else {
      const maxSupId = proveedores.reduce((m, s) => Math.max(m, s.id), id_producto * 1000);
      proveedores.push({
        id: maxSupId + 1,
        producto_id: id_producto,
        proveedor: provFinal,
        costo: costoFinal,
        costo_normal: cnFinal,
        costo_promo: cpFinal,
        nota: null,
        fecha_actualizacion_costo: nowIso,
        es_principal: true,
      });
    }
    const sync = sincronizarProveedoresActivoDemo(proveedores);
    proveedores = sync.proveedores;
    if (sync.activo) {
      provFinal = sync.activo.proveedor;
      costoFinal = sync.activo.costo;
      cnFinal = sync.activo.costo_normal ?? sync.activo.costo;
      cpFinal = sync.activo.costo_promo ?? null;
      if (huboCambioCostosDemo(cnAnterior, cpAnterior, costoAnterior, cnFinal, cpFinal, costoFinal)) {
        fechaCosto = nowIso;
      }
    }
  } else if (cambioCostoReal) {
    fechaCosto = nowIso;
  }

  const margen = costoFinal > 0 ? parseFloat(((precioFinal - costoFinal) / costoFinal).toFixed(4)) : 0.0;

  const actualizado: Producto = {
    ...actual,
    nombre: cambios.nombre !== undefined ? cambios.nombre.trim() : actual.nombre,
    categoria:
      cambios.categoria !== undefined ? cambios.categoria.trim() : actual.categoria,
    proveedor: provFinal,
    unidad: cambios.unidad !== undefined ? cambios.unidad.trim() : actual.unidad,
    costo: costoFinal,
    costo_normal: cnFinal,
    costo_promo: cpFinal,
    precio_venta: precioFinal,
    precio_dia: precioFinal,
    precio_noche: precioFinal,
    margen_porcentaje: margen,
    activo: cambios.activo !== undefined ? cambios.activo : actual.activo,
    fecha_act: nowIso.split("T")[0],
    fecha_costo_actualizado: fechaCosto,
    fecha_precio_actualizado: fechaPrecio,
    proveedores,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function agregarProveedorProductoDemo(
  id_producto: number,
  datos: ProductoProveedorInput
): Promise<Producto> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const actual = productos.find((p) => p.id_producto === id_producto);
  if (!actual) {
    throw new Error(`No se encontró el producto con ID ${id_producto}.`);
  }

  const provLimpio = (datos.proveedor || "").trim();
  if (!provLimpio) {
    throw new Error("El nombre del preventista es obligatorio.");
  }
  const cnIn = datos.costo_normal !== undefined ? datos.costo_normal : datos.costo;
  if (cnIn === undefined || cnIn === null) {
    throw new Error("El costo del preventista es obligatorio.");
  }
  const { costoNormal, costoPromo, costo: costoNum } = validarParCostosDemo(cnIn, datos.costo_promo);

  const nowIso = new Date().toISOString();
  const tieneNota = Object.prototype.hasOwnProperty.call(datos, "nota");
  const notaLimpia =
    datos.nota !== undefined && datos.nota !== null && String(datos.nota).trim()
      ? String(datos.nota).trim()
      : null;
  const activar = Boolean(datos.activar);

  let proveedores = [...(actual.proveedores || [])];
  if (activar) {
    proveedores = proveedores.map((s) => ({ ...s, es_principal: false }));
  }
  const idx = proveedores.findIndex(
    (s) => s.proveedor.trim().toLowerCase() === provLimpio.toLowerCase()
  );

  if (idx >= 0) {
    const prev = proveedores[idx];
    const cambioCosto = huboCambioCostosDemo(
      Number(prev.costo_normal ?? prev.costo ?? 0),
      prev.costo_promo ?? null,
      Number(prev.costo || 0),
      costoNormal,
      costoPromo,
      costoNum
    );
    proveedores[idx] = {
      ...prev,
      proveedor: provLimpio,
      costo: costoNum,
      costo_normal: costoNormal,
      costo_promo: costoPromo,
      nota: tieneNota ? notaLimpia : (prev.nota ?? null),
      fecha_actualizacion_costo: cambioCosto ? nowIso : (prev.fecha_actualizacion_costo ?? null),
      es_principal: activar ? true : Boolean(prev.es_principal),
    };
  } else {
    const maxSupId = proveedores.reduce((m, s) => Math.max(m, s.id), id_producto * 1000);
    proveedores.push({
      id: maxSupId + 1,
      producto_id: id_producto,
      proveedor: provLimpio,
      costo: costoNum,
      costo_normal: costoNormal,
      costo_promo: costoPromo,
      nota: notaLimpia,
      fecha_actualizacion_costo: nowIso,
      es_principal: activar,
    });
  }

  const sync = sincronizarProveedoresActivoDemo(proveedores);
  proveedores = sync.proveedores;
  const ganador = sync.activo;
  const costoAnterior = Number(actual.costo || 0);
  const cnAnterior = Number(actual.costo_normal ?? costoAnterior);
  const cpAnterior = actual.costo_promo ?? null;
  const nuevoProv = ganador ? ganador.proveedor : actual.proveedor;
  const nuevoCosto = ganador ? ganador.costo : actual.costo;
  const nuevoCn = ganador ? (ganador.costo_normal ?? ganador.costo) : cnAnterior;
  const nuevoCp = ganador ? (ganador.costo_promo ?? null) : cpAnterior;
  const cambioCostoProd = huboCambioCostosDemo(cnAnterior, cpAnterior, costoAnterior, nuevoCn, nuevoCp, nuevoCosto);
  const precio = Number(actual.precio_venta ?? actual.precio_dia ?? 0);
  const margen = nuevoCosto > 0 ? parseFloat(((precio - nuevoCosto) / nuevoCosto).toFixed(4)) : 0.0;

  const actualizado: Producto = {
    ...actual,
    proveedor: nuevoProv,
    costo: nuevoCosto,
    costo_normal: nuevoCn,
    costo_promo: nuevoCp,
    margen_porcentaje: margen,
    fecha_costo_actualizado: cambioCostoProd ? nowIso : (actual.fecha_costo_actualizado ?? null),
    proveedores,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function actualizarProveedorProductoDemo(
  id_producto: number,
  supplierId: number,
  cambios: ProductoProveedorUpdateInput
): Promise<Producto> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const actual = productos.find((p) => p.id_producto === id_producto);
  if (!actual) {
    throw new Error(`No se encontró el producto con ID ${id_producto}.`);
  }

  let proveedores = [...(actual.proveedores || [])];
  const idx = proveedores.findIndex((s) => s.id === supplierId);
  if (idx < 0) {
    throw new Error(`No existe la cotización ID ${supplierId} para el producto ID ${id_producto}.`);
  }

  const prev = proveedores[idx];
  const nowIso = new Date().toISOString();

  let nuevoProv = prev.proveedor;
  if (cambios.proveedor !== undefined) {
    nuevoProv = cambios.proveedor.trim();
    if (!nuevoProv) {
      throw new Error("El nombre del preventista no puede estar vacío.");
    }
    const dup = proveedores.find(
      (s) => s.id !== supplierId && s.proveedor.trim().toLowerCase() === nuevoProv.toLowerCase()
    );
    if (dup) {
      throw new Error(`El producto ya tiene una cotización registrada para '${nuevoProv}'.`);
    }
  }

  const prevCosto = Number(prev.costo || 0);
  const prevCn = Number(prev.costo_normal ?? prevCosto);
  const prevCp = prev.costo_promo ?? null;

  let nuevoCosto = prevCosto;
  let nuevoCn = prevCn;
  let nuevoCp: number | null = prevCp;
  let cambioCosto = false;

  const hasCnKey = cambios.costo_normal !== undefined && cambios.costo_normal !== null;
  const hasCpKey = Object.prototype.hasOwnProperty.call(cambios, "costo_promo");
  const hasCKey = cambios.costo !== undefined && cambios.costo !== null;

  if (hasCnKey || hasCpKey || hasCKey) {
    let cnIn: number;
    let cpIn: number | null | undefined;
    if (hasCnKey) {
      cnIn = Number(cambios.costo_normal);
      cpIn = hasCpKey ? cambios.costo_promo : prevCp;
    } else if (hasCKey) {
      cnIn = Number(cambios.costo);
      cpIn = hasCpKey ? cambios.costo_promo : null;
    } else {
      cnIn = prevCn;
      cpIn = cambios.costo_promo;
    }
    const res = validarParCostosDemo(cnIn, cpIn);
    nuevoCn = res.costoNormal;
    nuevoCp = res.costoPromo;
    nuevoCosto = res.costo;
    cambioCosto = huboCambioCostosDemo(prevCn, prevCp, prevCosto, nuevoCn, nuevoCp, nuevoCosto);
  }

  let nuevaNota = prev.nota ?? null;
  if (Object.prototype.hasOwnProperty.call(cambios, "nota")) {
    nuevaNota =
      cambios.nota !== undefined && cambios.nota !== null && String(cambios.nota).trim()
        ? String(cambios.nota).trim()
        : null;
  }

  const activar = Boolean(cambios.activar);
  if (activar) {
    proveedores = proveedores.map((s) => ({ ...s, es_principal: false }));
  }

  proveedores[idx] = {
    ...prev,
    proveedor: nuevoProv,
    costo: nuevoCosto,
    costo_normal: nuevoCn,
    costo_promo: nuevoCp,
    nota: nuevaNota,
    fecha_actualizacion_costo: cambioCosto ? nowIso : (prev.fecha_actualizacion_costo ?? null),
    es_principal: activar ? true : Boolean(prev.es_principal),
  };

  const sync = sincronizarProveedoresActivoDemo(proveedores);
  proveedores = sync.proveedores;
  const ganador = sync.activo;
  const costoAnterior = Number(actual.costo || 0);
  const cnAnterior = Number(actual.costo_normal ?? costoAnterior);
  const cpAnterior = actual.costo_promo ?? null;
  const ganadorProv = ganador ? ganador.proveedor : actual.proveedor;
  const ganadorCosto = ganador ? ganador.costo : actual.costo;
  const ganadorCn = ganador ? (ganador.costo_normal ?? ganador.costo) : cnAnterior;
  const ganadorCp = ganador ? (ganador.costo_promo ?? null) : cpAnterior;
  const cambioCostoProd = huboCambioCostosDemo(cnAnterior, cpAnterior, costoAnterior, ganadorCn, ganadorCp, ganadorCosto);
  const precio = Number(actual.precio_venta ?? actual.precio_dia ?? 0);
  const margen = ganadorCosto > 0 ? parseFloat(((precio - ganadorCosto) / ganadorCosto).toFixed(4)) : 0.0;

  const actualizado: Producto = {
    ...actual,
    proveedor: ganadorProv,
    costo: ganadorCosto,
    costo_normal: ganadorCn,
    costo_promo: ganadorCp,
    margen_porcentaje: margen,
    fecha_costo_actualizado: cambioCostoProd ? nowIso : (actual.fecha_costo_actualizado ?? null),
    proveedores,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function activarProveedorProductoDemo(
  id_producto: number,
  supplierId: number
): Promise<Producto> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const actual = productos.find((p) => p.id_producto === id_producto);
  if (!actual) {
    throw new Error(`No se encontró el producto con ID ${id_producto}.`);
  }

  const prevProvs = [...(actual.proveedores || [])];
  if (!prevProvs.some((s) => s.id === supplierId)) {
    throw new Error(`No existe la cotización ID ${supplierId} para el producto ID ${id_producto}.`);
  }

  const marcados = prevProvs.map((s) => ({ ...s, es_principal: s.id === supplierId }));
  const sync = sincronizarProveedoresActivoDemo(marcados);
  const ganador = sync.activo!;
  const nowIso = new Date().toISOString();
  const costoAnterior = Number(actual.costo || 0);
  const cnAnterior = Number(actual.costo_normal ?? costoAnterior);
  const cpAnterior = actual.costo_promo ?? null;
  const ganadorCn = ganador.costo_normal ?? ganador.costo;
  const ganadorCp = ganador.costo_promo ?? null;
  const cambioCostoProd = huboCambioCostosDemo(cnAnterior, cpAnterior, costoAnterior, ganadorCn, ganadorCp, ganador.costo);
  const precio = Number(actual.precio_venta ?? actual.precio_dia ?? 0);
  const margen = ganador.costo > 0 ? parseFloat(((precio - ganador.costo) / ganador.costo).toFixed(4)) : 0.0;

  const actualizado: Producto = {
    ...actual,
    proveedor: ganador.proveedor,
    costo: ganador.costo,
    costo_normal: ganadorCn,
    costo_promo: ganadorCp,
    margen_porcentaje: margen,
    fecha_costo_actualizado: cambioCostoProd ? nowIso : (actual.fecha_costo_actualizado ?? null),
    proveedores: sync.proveedores,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function eliminarProveedorProductoDemo(
  id_producto: number,
  supplierId: number
): Promise<Producto> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const actual = productos.find((p) => p.id_producto === id_producto);
  if (!actual) {
    throw new Error(`No se encontró el producto con ID ${id_producto}.`);
  }

  const prevProvs = [...(actual.proveedores || [])];
  if (!prevProvs.some((s) => s.id === supplierId)) {
    throw new Error(`No existe la cotización ID ${supplierId} para el producto ID ${id_producto}.`);
  }

  const sync = sincronizarProveedoresActivoDemo(prevProvs.filter((s) => s.id !== supplierId));
  const restantes = sync.proveedores;
  const nowIso = new Date().toISOString();

  let actualizado: Producto;
  if (restantes.length === 0) {
    actualizado = {
      ...actual,
      proveedores: [],
    };
  } else {
    const ganador = sync.activo!;
    const costoAnterior = Number(actual.costo || 0);
    const cnAnterior = Number(actual.costo_normal ?? costoAnterior);
    const cpAnterior = actual.costo_promo ?? null;
    const ganadorCn = ganador.costo_normal ?? ganador.costo;
    const ganadorCp = ganador.costo_promo ?? null;
    const cambioCostoProd = huboCambioCostosDemo(cnAnterior, cpAnterior, costoAnterior, ganadorCn, ganadorCp, ganador.costo);
    const precio = Number(actual.precio_venta ?? actual.precio_dia ?? 0);
    const margen = ganador.costo > 0 ? parseFloat(((precio - ganador.costo) / ganador.costo).toFixed(4)) : 0.0;

    actualizado = {
      ...actual,
      proveedor: ganador.proveedor,
      costo: ganador.costo,
      costo_normal: ganadorCn,
      costo_promo: ganadorCp,
      margen_porcentaje: margen,
      fecha_costo_actualizado: cambioCostoProd ? nowIso : (actual.fecha_costo_actualizado ?? null),
      proveedores: restantes,
    };
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function cambiarEstadoProductoDemo(
  id_producto: number,
  activo: boolean
): Promise<Producto> {
  return editarProductoDemo(id_producto, { activo });
}

export async function eliminarProductoDemo(
  id_producto: number
): Promise<ProductoDeleteResponse> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const actual = productos.find((p) => p.id_producto === id_producto);
  if (!actual) {
    throw new Error(`No se encontró el producto con ID ${id_producto}.`);
  }

  // Verificar si el producto tiene ventas en la base demo o en la cola local
  await inicializarVentasDemoSiVacio();
  const ventasDemo = await listarVentasDemo();
  const ventasQueue = await listarVentasLocales();
  const todasVentas = [...ventasDemo, ...ventasQueue];

  const nomNorm = actual.nombre.trim().toLowerCase();
  const tieneVentas = todasVentas.some((v) =>
    (v.payload?.items || []).some(
      (it: any) =>
        it.producto_id === id_producto ||
        String(it.producto || "").trim().toLowerCase() === nomNorm
    )
  );

  if (tieneVentas) {
    await editarProductoDemo(id_producto, { activo: false });
    return {
      id_producto,
      nombre: actual.nombre,
      status: "desactivado",
      accion: "baja_logica",
      eliminado_fisico: false,
      activo: false,
      tiene_ventas: true,
      mensaje: `El producto '${actual.nombre}' posee ventas registradas y fue desactivado lógicamente.`,
    };
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOGO_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CATALOGO_DEMO);
    const req = store.delete(id_producto);
    req.onsuccess = () =>
      resolve({
        id_producto,
        nombre: actual.nombre,
        status: "eliminado",
        accion: "borrado_fisico",
        eliminado_fisico: true,
        activo: false,
        tiene_ventas: false,
        mensaje: `Producto '${actual.nombre}' eliminado físicamente del catálogo.`,
      });
    req.onerror = () => reject(req.error);
  });
}

// ==============================================================================
// HISTORIAL DE CARGAS Y SERVICIOS DEMO (IndexedDB Aislado)
// ==============================================================================

export function fechaArgentinaTexto(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Argentina/Jujuy",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
  const hRaw = get("hour");
  const h = hRaw === "24" ? "00" : hRaw;
  return `${get("day")}/${get("month")}/${get("year")} ${h}:${get("minute")}:${get("second")}`;
}

export const CARGAS_DEMO_INICIALES: CargaServicio[] = [
  {
    id: 1,
    fecha: "24/10/2026 10:30:00",
    servicio: "Claro",
    monto_carga: 3000,
    monto_adicional: 200,
    total_cobrado: 3200,
    pago_efvo: 3200,
    pago_transf: 0,
    anulado: false,
  },
  {
    id: 2,
    fecha: "24/10/2026 11:15:00",
    servicio: "SUBE",
    monto_carga: 2000,
    monto_adicional: 100,
    total_cobrado: 2100,
    pago_efvo: 2100,
    pago_transf: 0,
    anulado: false,
  },
  {
    id: 3,
    fecha: "24/10/2026 12:45:00",
    servicio: "Personal",
    monto_carga: 4000,
    monto_adicional: 200,
    total_cobrado: 4200,
    pago_efvo: 0,
    pago_transf: 4200,
    anulado: false,
  },
  {
    id: 4,
    fecha: "24/10/2026 13:20:00",
    servicio: "SUBE (MP)",
    monto_carga: 2000,
    monto_adicional: 100,
    total_cobrado: 2100,
    pago_efvo: 2100,
    pago_transf: 0,
    anulado: false,
  },
];

export async function inicializarServiciosDemoSiVacio(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_SERVICIOS_DEMO);
    const countReq = store.count();

    countReq.onsuccess = () => {
      if (countReq.result === 0) {
        for (const carga of CARGAS_DEMO_INICIALES) {
          store.put(carga);
        }
      }
      resolve();
    };
    countReq.onerror = () => reject(countReq.error);
  });
}

export async function listarServiciosDemo(
  incluirAnuladas: boolean = false
): Promise<CargaServicio[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_DEMO, "readonly");
    const store = tx.objectStore(STORE_SERVICIOS_DEMO);
    const req = store.getAll();

    req.onsuccess = () => {
      let items = (req.result || []) as CargaServicio[];
      if (!incluirAnuladas) {
        items = items.filter((c) => !c.anulado);
      }
      // Ordenar por ID descendente
      items.sort((a, b) => b.id - a.id);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function guardarCargaDemo(
  carga: CargaServicioInput
): Promise<CargaServicio> {
  const db = await openDB();
  const fecha = carga.fecha || fechaArgentinaTexto();
  const esperadoTotal = carga.monto_carga + carga.monto_adicional;

  if (carga.monto_carga <= 0) {
    throw new Error("El monto de la carga debe ser mayor a cero.");
  }
  if (carga.monto_adicional < 0) {
    throw new Error("El recargo no puede ser negativo.");
  }
  if (carga.pago_efvo < 0 || carga.pago_transf < 0) {
    throw new Error("Los importes de pago no pueden ser negativos.");
  }
  if (carga.pago_efvo + carga.pago_transf !== esperadoTotal) {
    throw new Error(
      `La suma de efectivo ($${carga.pago_efvo}) y transferencia ($${carga.pago_transf}) debe coincidir con el total ($${esperadoTotal}).`
    );
  }

  if (carga.idempotency_key) {
    const todos = await listarServiciosDemo(true);
    const existente = todos.find((c) => c.idempotency_key === carga.idempotency_key);
    if (existente) {
      const srvNombre = (carga.servicio || carga.servicio_destino || "Otro").trim();
      if (
        existente.servicio.toLowerCase() === srvNombre.toLowerCase() &&
        existente.monto_carga === carga.monto_carga &&
        existente.monto_adicional === carga.monto_adicional &&
        existente.pago_efvo === carga.pago_efvo &&
        existente.pago_transf === carga.pago_transf &&
        !existente.anulado
      ) {
        return existente;
      }
      throw new Error(
        `Conflicto de idempotencia: la clave '${carga.idempotency_key}' ya fue utilizada con datos diferentes.`
      );
    }
  }

  const srvNombre = (carga.servicio || carga.servicio_destino || "Otro").trim();
  const nuevoItem: Omit<CargaServicio, "id"> = {
    fecha,
    servicio: srvNombre,
    plataforma_origen: carga.plataforma_origen || null,
    servicio_destino: carga.servicio_destino || srvNombre,
    monto_carga: carga.monto_carga,
    monto_adicional: carga.monto_adicional,
    total_cobrado: esperadoTotal,
    pago_efvo: carga.pago_efvo,
    pago_transf: carga.pago_transf,
    anulado: false,
    idempotency_key: carga.idempotency_key,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_SERVICIOS_DEMO);
    const req = store.add(nuevoItem);

    req.onsuccess = () => {
      const id = Number(req.result);
      resolve({ id, ...nuevoItem });
    };
    req.onerror = () => reject(req.error);
  });
}

export async function editarCargaDemo(
  id: number,
  cambios: CargaServicioInput
): Promise<CargaServicio> {
  const db = await openDB();
  const cargas = await listarServiciosDemo(true);
  const actual = cargas.find((c) => c.id === id);
  if (!actual) {
    throw new Error(`No se encontró la carga con ID ${id}.`);
  }
  if (actual.anulado) {
    throw new Error("No se puede editar una carga anulada.");
  }

  const nuevoCarga = cambios.monto_carga ?? actual.monto_carga;
  const nuevoAdic = cambios.monto_adicional ?? actual.monto_adicional;
  const esperadoTotal = nuevoCarga + nuevoAdic;
  const nuevoEfvo = cambios.pago_efvo ?? actual.pago_efvo;
  const nuevoTransf = cambios.pago_transf ?? actual.pago_transf;

  if (nuevoCarga <= 0) {
    throw new Error("El monto de la carga debe ser mayor a cero.");
  }
  if (nuevoAdic < 0) {
    throw new Error("El recargo no puede ser negativo.");
  }
  if (nuevoEfvo + nuevoTransf !== esperadoTotal) {
    throw new Error(
      `La suma de efectivo ($${nuevoEfvo}) y transferencia ($${nuevoTransf}) debe coincidir con el total ($${esperadoTotal}).`
    );
  }

  const actualizado: CargaServicio = {
    ...actual,
    fecha: cambios.fecha || actual.fecha,
    servicio: cambios.servicio ? cambios.servicio.trim() : actual.servicio,
    monto_carga: nuevoCarga,
    monto_adicional: nuevoAdic,
    total_cobrado: esperadoTotal,
    pago_efvo: nuevoEfvo,
    pago_transf: nuevoTransf,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_SERVICIOS_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function anularCargaDemo(id: number): Promise<CargaServicio> {
  const db = await openDB();
  const cargas = await listarServiciosDemo(true);
  const actual = cargas.find((c) => c.id === id);
  if (!actual) {
    throw new Error(`No se encontró la carga con ID ${id}.`);
  }

  const anulado: CargaServicio = {
    ...actual,
    anulado: true,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_SERVICIOS_DEMO);
    const req = store.put(anulado);
    req.onsuccess = () => resolve(anulado);
    req.onerror = () => reject(req.error);
  });
}

export function clasificarServicio(servicio: string | undefined): "CLARO" | "SUBE_MP" | "PREPAY" {
  const norm = String(servicio || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (norm.includes("claro")) {
    return "CLARO";
  }
  if (norm.includes("sube") && (norm.includes("mp") || norm.includes("mercado"))) {
    return "SUBE_MP";
  }
  return "PREPAY";
}

export async function calcularResumenServiciosDemo(
  fechaFiltro?: string
): Promise<ResumenServicios> {
  const cargas = await listarServiciosDemo(true);

  // Filtrado opcional por fecha (YYYY-MM-DD o DD/MM/YYYY)
  let filtradas = cargas;
  if (fechaFiltro) {
    const ff = fechaFiltro.trim();
    let target = ff;
    if (ff.includes("/")) {
      const [d, m, y] = ff.split("/").map((p) => Number(p));
      target = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }

    filtradas = cargas.filter((c) => {
      try {
        const [d, m, y] = c.fecha.split(" ")[0].split("/").map((p) => Number(p));
        const cDate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        return cDate === target;
      } catch {
        return false;
      }
    });
  }

  const activas = filtradas.filter((c) => !c.anulado);
  const anuladas = filtradas.filter((c) => c.anulado);

  let capital_prepay = 0;
  let capital_claro = 0;
  let capital_sube_mp = 0;

  for (const c of activas) {
    const cat = clasificarServicio(c.servicio);
    if (cat === "CLARO") {
      capital_claro += c.monto_carga;
    } else if (cat === "SUBE_MP") {
      capital_sube_mp += c.monto_carga;
    } else {
      capital_prepay += c.monto_carga;
    }
  }

  return {
    total_operaciones: activas.length,
    total_cobrado: activas.reduce((acc, c) => acc + c.total_cobrado, 0),
    total_capital: activas.reduce((acc, c) => acc + c.monto_carga, 0),
    total_adicional: activas.reduce((acc, c) => acc + c.monto_adicional, 0),
    total_efectivo: activas.reduce((acc, c) => acc + c.pago_efvo, 0),
    total_transferencia: activas.reduce((acc, c) => acc + c.pago_transf, 0),
    capital_prepay,
    capital_claro,
    capital_sube_mp,
    operaciones_anuladas: anuladas.length,
  };
}

// ==============================================================================
// GASTOS, RETIROS, ARQUEO Y CIERRES DEMO (IndexedDB Aislado)
// ==============================================================================

export const GASTOS_DEMO_INICIALES: Gasto[] = [
  {
    id: 1,
    fecha: "24/10/2026 11:30:00",
    tipo: "Comida",
    detalle: "Panadería y medialunas",
    monto_salida: 2500,
    origen_fondos: "Caja diaria",
    metodo_pago: "EFECTIVO",
    anulado: false,
  },
  {
    id: 2,
    fecha: "24/10/2026 13:45:00",
    tipo: "Limpieza",
    detalle: "Artículos de limpieza y bolsas",
    monto_salida: 1800,
    origen_fondos: "Caja diaria",
    metodo_pago: "EFECTIVO",
    anulado: false,
  },
  {
    id: 3,
    fecha: "24/10/2026 15:10:00",
    tipo: "Servicios del local",
    detalle: "Abono de Internet y conectividad",
    monto_salida: 14000,
    origen_fondos: "Banco",
    metodo_pago: "TRANSFERENCIA",
    anulado: false,
  },
];

export async function inicializarGastosDemoSiVacio(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_GASTOS_DEMO);
    const countReq = store.count();

    countReq.onsuccess = () => {
      if (countReq.result === 0) {
        for (const gasto of GASTOS_DEMO_INICIALES) {
          store.put(gasto);
        }
      }
      resolve();
    };
    countReq.onerror = () => reject(countReq.error);
  });
}

export async function listarGastosDemo(incluirAnulados: boolean = false): Promise<Gasto[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_DEMO, "readonly");
    const store = tx.objectStore(STORE_GASTOS_DEMO);
    const req = store.getAll();

    req.onsuccess = () => {
      let items = (req.result || []) as Gasto[];
      if (!incluirAnulados) {
        items = items.filter((g) => !g.anulado);
      }
      items.sort((a, b) => b.id - a.id);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

function normalizarOrigenFondosDemo(origenRaw: string | undefined, metodo: "EFECTIVO" | "TRANSFERENCIA"): string {
  if (metodo === "TRANSFERENCIA") return "Banco / Transferencia";
  const raw = String(origenRaw || "").trim();
  if (!raw) return "Caja general";
  const low = raw.toLowerCase();
  if (low === "caja general") return "Caja general";
  if (low === "caja diaria") return "Caja diaria";
  return raw;
}

function round2Demo(val: number): number {
  const num = Math.round(Number(val || 0) * 100) / 100;
  return Math.abs(num) < 1e-9 ? 0 : num;
}

export async function guardarGastoDemo(gasto: GastoInput): Promise<Gasto> {
  const db = await openDB();
  const detalle = gasto.detalle.trim();
  if (!detalle) {
    throw new Error("El concepto o detalle del gasto es obligatorio.");
  }
  if (gasto.monto_salida <= 0) {
    throw new Error("El importe del gasto debe ser mayor a cero.");
  }

  const metodoNorm = (gasto.metodo_pago || "EFECTIVO").toUpperCase() as "EFECTIVO" | "TRANSFERENCIA";
  const origenNorm = normalizarOrigenFondosDemo(gasto.origen_fondos, metodoNorm);

  if (gasto.idempotency_key) {
    const todos = await listarGastosDemo(true);
    const existente = todos.find((g) => g.idempotency_key === gasto.idempotency_key);
    if (existente) {
      if (
        existente.detalle === detalle &&
        existente.monto_salida === Math.round(gasto.monto_salida) &&
        existente.tipo.toLowerCase() === (gasto.tipo ? gasto.tipo.trim() : "General").toLowerCase() &&
        existente.origen_fondos.toLowerCase() === origenNorm.toLowerCase() &&
        existente.metodo_pago === metodoNorm &&
        !existente.anulado
      ) {
        return existente;
      }
      throw new Error(
        `Conflicto de idempotencia: la clave '${gasto.idempotency_key}' ya fue utilizada con datos diferentes.`
      );
    }
  }

  const nuevoItem: Omit<Gasto, "id"> = {
    fecha: gasto.fecha || fechaArgentinaTexto(),
    tipo: gasto.tipo ? gasto.tipo.trim() : "General",
    detalle,
    monto_salida: Math.round(gasto.monto_salida),
    origen_fondos: origenNorm,
    metodo_pago: metodoNorm,
    anulado: false,
    idempotency_key: gasto.idempotency_key,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_GASTOS_DEMO);
    const req = store.add(nuevoItem);

    req.onsuccess = () => {
      const id = Number(req.result);
      resolve({ id, ...nuevoItem });
    };
    req.onerror = () => reject(req.error);
  });
}

export async function editarGastoDemo(id: number, cambios: GastoInput): Promise<Gasto> {
  const db = await openDB();
  const gastos = await listarGastosDemo(true);
  const actual = gastos.find((g) => g.id === id);
  if (!actual) {
    throw new Error(`No se encontró el gasto con ID ${id}.`);
  }
  if (actual.anulado) {
    throw new Error("No se puede editar un gasto anulado.");
  }

  const detalle = cambios.detalle ? cambios.detalle.trim() : actual.detalle;
  if (!detalle) {
    throw new Error("El concepto del gasto no puede estar vacío.");
  }
  const monto = cambios.monto_salida !== undefined ? Math.round(cambios.monto_salida) : actual.monto_salida;
  if (monto <= 0) {
    throw new Error("El importe del gasto debe ser mayor a cero.");
  }

  const metodoEditado = (cambios.metodo_pago || actual.metodo_pago) as "EFECTIVO" | "TRANSFERENCIA";
  const origenEditado =
    metodoEditado === "TRANSFERENCIA"
      ? "Banco / Transferencia"
      : cambios.origen_fondos !== undefined
      ? normalizarOrigenFondosDemo(cambios.origen_fondos, "EFECTIVO")
      : actual.origen_fondos.toLowerCase().startsWith("banco")
      ? "Caja general"
      : actual.origen_fondos;

  const actualizado: Gasto = {
    ...actual,
    fecha: cambios.fecha || actual.fecha,
    tipo: cambios.tipo !== undefined ? cambios.tipo.trim() : actual.tipo,
    detalle,
    monto_salida: monto,
    origen_fondos: origenEditado,
    metodo_pago: metodoEditado,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_GASTOS_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function anularGastoDemo(id: number): Promise<Gasto> {
  const db = await openDB();
  const gastos = await listarGastosDemo(true);
  const actual = gastos.find((g) => g.id === id);
  if (!actual) {
    throw new Error(`No se encontró el gasto con ID ${id}.`);
  }

  const anulado: Gasto = {
    ...actual,
    anulado: true,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_GASTOS_DEMO);
    const req = store.put(anulado);
    req.onsuccess = () => resolve(anulado);
    req.onerror = () => reject(req.error);
  });
}

export async function calcularResumenGastosDemo(fechaFiltro?: string): Promise<ResumenGastos> {
  const gastos = await listarGastosDemo(true);
  let filtrados = gastos;

  if (fechaFiltro) {
    const ff = fechaFiltro.trim();
    let target = ff;
    if (ff.includes("/")) {
      const [d, m, y] = ff.split("/").map(Number);
      target = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }

    filtrados = gastos.filter((g) => {
      try {
        const [d, m, y] = g.fecha.split(" ")[0].split("/").map(Number);
        const gDate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        return gDate === target;
      } catch {
        return false;
      }
    });
  }

  const activas = filtrados.filter((g) => !g.anulado);
  const anuladas = filtrados.filter((g) => g.anulado);

  const gastos_efvo = activas
    .filter((g) => g.metodo_pago === "EFECTIVO")
    .reduce((acc, g) => acc + g.monto_salida, 0);
  const gastos_transf = activas
    .filter((g) => g.metodo_pago === "TRANSFERENCIA")
    .reduce((acc, g) => acc + g.monto_salida, 0);

  return {
    total_operaciones: activas.length,
    gastos_efvo,
    gastos_transf,
    gastos_total: gastos_efvo + gastos_transf,
    operaciones_anuladas: anuladas.length,
  };
}

export async function calcularArqueoDemo(
  fechaFiltro?: string,
  comprasDia?: { compras_efectivo?: number; compras_transferencia?: number }
): Promise<ArqueoDiario> {
  const rawFecha = fechaFiltro || fechaArgentinaTexto().split(" ")[0];
  const targetISO = extraerFechaISO(rawFecha) || rawFecha;

  // 1. Ventas 100% Drugstore (filtradas por fecha cuando se especifica fechaFiltro)
  const ventas = await listarVentasDemo();
  let ventas_efvo = 0;
  let ventas_transf = 0;
  let total_ventas = 0;
  let cant_tickets = 0;

  for (const v of ventas) {
    if (v.anulado || v.payload.ticket.anulado) continue;
    if (fechaFiltro) {
      const vFechaISO = extraerFechaISO(v.payload.ticket.fecha || v.creado_en);
      if (vFechaISO !== targetISO) continue;
    }
    cant_tickets += 1;
    ventas_efvo += v.payload.ticket.monto_efectivo || 0;
    ventas_transf += v.payload.ticket.monto_transf || 0;
    total_ventas += v.payload.ticket.total_venta || 0;
  }

  // 2. Gastos separados por origen (Caja diaria vs Caja general vs Transferencia)
  const todosGastos = await listarGastosDemo(false);
  const gastosDelDia = fechaFiltro
    ? todosGastos.filter((g) => extraerFechaISO(g.fecha) === targetISO)
    : todosGastos;

  let gastos_caja_diaria = 0;
  let gastos_caja_general = 0;
  let gastos_transferencia = 0;
  for (const g of gastosDelDia) {
    if (g.metodo_pago === "TRANSFERENCIA") {
      gastos_transferencia += g.monto_salida;
    } else if (String(g.origen_fondos || "").trim().toLowerCase() === "caja general") {
      gastos_caja_general += g.monto_salida;
    } else {
      gastos_caja_diaria += g.monto_salida;
    }
  }

  const compras_efectivo = round2Demo(comprasDia?.compras_efectivo || 0);
  const compras_transferencia = round2Demo(comprasDia?.compras_transferencia || 0);

  // 3. Arrastre del último cierre v2 previo y cierre existente de la fecha
  const todosCierres = await listarCierresDemo();
  const cierrePrevio = todosCierres
    .filter((c) => c.es_cierre_v2 === 1 && c.fecha < targetISO)
    .sort((a, b) => b.fecha.localeCompare(a.fecha))[0];
  const cierreExistente = todosCierres.find((c) => c.fecha === targetISO) || null;

  const tiene_cierre_anterior = Boolean(cierrePrevio);
  const fecha_cierre_anterior = cierrePrevio ? cierrePrevio.fecha : null;
  let cambio_inicial = 0;
  let caja_general_anterior = 0;
  let saldo_digital_anterior = 0;
  if (cierrePrevio) {
    cambio_inicial = round2Demo(cierrePrevio.cambio_dejado_cajon || 0);
    caja_general_anterior = round2Demo(cierrePrevio.caja_general_real || 0);
    saldo_digital_anterior = round2Demo(cierrePrevio.transferencias_reales || 0);
  } else if (cierreExistente && cierreExistente.es_cierre_v2 === 1) {
    cambio_inicial = round2Demo(cierreExistente.cambio_inicial || 0);
    caja_general_anterior = round2Demo(cierreExistente.caja_general_anterior || 0);
    saldo_digital_anterior = round2Demo(cierreExistente.saldo_digital_anterior ?? 0);
  }

  const gastos_efvo = round2Demo(gastos_caja_diaria + gastos_caja_general);
  const gastos_total = round2Demo(gastos_efvo + gastos_transferencia);
  const efectivo_esperado_cajon = round2Demo(cambio_inicial + ventas_efvo - gastos_caja_diaria);
  const paseRef =
    cierreExistente && cierreExistente.es_cierre_v2 === 1
      ? cierreExistente.pase_caja_general || 0
      : 0;
  const caja_general_esperada = round2Demo(
    caja_general_anterior + paseRef - compras_efectivo - gastos_caja_general
  );
  const neto_digital_dia = round2Demo(
    ventas_transf - compras_transferencia - gastos_transferencia
  );
  const saldo_digital_esperado = round2Demo(saldo_digital_anterior + neto_digital_dia);

  return {
    fecha: targetISO,
    cant_tickets,
    ventas_efectivo_drugstore: ventas_efvo,
    ventas_transferencia_drugstore: ventas_transf,
    total_ventas_drugstore: total_ventas,
    gastos_caja_diaria,
    gastos_caja_general,
    gastos_transferencia,
    compras_efectivo,
    compras_transferencia,
    cambio_inicial,
    caja_general_anterior,
    saldo_digital_anterior,
    tiene_cierre_anterior,
    fecha_cierre_anterior,
    efectivo_esperado_cajon,
    caja_general_esperada,
    neto_digital_dia,
    saldo_digital_esperado,
    cierre_existente: cierreExistente,
    // Aliases de compatibilidad
    ventas_efvo,
    ventas_efectivo: ventas_efvo,
    ventas_transf,
    total_ventas,
    gastos_efvo,
    gastos_efectivo: gastos_efvo,
    gastos_transf: gastos_transferencia,
    gastos_total,
    efectivo_disponible_drugstore: ventas_efvo,
    efectivo_esperado: efectivo_esperado_cajon,
    total_banco: neto_digital_dia,
  };
}

function enriquecerCierreDemo(c: CierreDiario): CierreDiario {
  const esV2 = c.es_cierre_v2 === 1;
  const saldo_digital_esperado = esV2
    ? round2Demo((c.transferencias_reales || 0) - (c.diferencia_transferencias || 0))
    : round2Demo(c.neto_digital_dia || c.total_banco || 0);
  const saldo_digital_anterior = esV2
    ? round2Demo(saldo_digital_esperado - (c.neto_digital_dia || 0))
    : 0;
  return {
    ...c,
    saldo_digital_anterior:
      c.saldo_digital_anterior !== undefined ? round2Demo(c.saldo_digital_anterior) : saldo_digital_anterior,
    saldo_digital_esperado:
      c.saldo_digital_esperado !== undefined ? round2Demo(c.saldo_digital_esperado) : saldo_digital_esperado,
  };
}

export async function guardarCierreDemo(
  cierre: Partial<CierreDiario> & {
    fecha: string;
    cambio_inicial_manual?: number;
    caja_general_anterior_manual?: number;
    saldo_digital_anterior_manual?: number;
  },
  comprasDia?: { compras_efectivo?: number; compras_transferencia?: number }
): Promise<CierreDiario> {
  const db = await openDB();
  const fecha = extraerFechaISO(cierre.fecha.trim()) || cierre.fecha.trim();
  if (!fecha) {
    throw new Error("La fecha de cierre es obligatoria.");
  }

  const arqueo = await calcularArqueoDemo(fecha, comprasDia);
  const cambio_inicial = arqueo.tiene_cierre_anterior
    ? arqueo.cambio_inicial
    : cierre.cambio_inicial_manual !== undefined
    ? round2Demo(cierre.cambio_inicial_manual)
    : cierre.cambio_inicial !== undefined
    ? round2Demo(cierre.cambio_inicial)
    : arqueo.cambio_inicial;

  const caja_general_anterior = arqueo.tiene_cierre_anterior
    ? arqueo.caja_general_anterior
    : cierre.caja_general_anterior_manual !== undefined
    ? round2Demo(cierre.caja_general_anterior_manual)
    : cierre.caja_general_anterior !== undefined
    ? round2Demo(cierre.caja_general_anterior)
    : arqueo.caja_general_anterior;

  const saldo_digital_anterior = arqueo.tiene_cierre_anterior
    ? arqueo.saldo_digital_anterior
    : cierre.saldo_digital_anterior_manual !== undefined
    ? round2Demo(cierre.saldo_digital_anterior_manual)
    : cierre.saldo_digital_anterior !== undefined
    ? round2Demo(cierre.saldo_digital_anterior)
    : arqueo.saldo_digital_anterior;

  const esLlamadaV2 =
    cierre.pase_caja_general !== undefined ||
    cierre.efectivo_contado_cajon !== undefined ||
    cierre.cambio_dejado_cajon !== undefined ||
    cierre.caja_general_real !== undefined ||
    cierre.transferencias_reales !== undefined ||
    cierre.cambio_inicial_manual !== undefined ||
    cierre.caja_general_anterior_manual !== undefined ||
    cierre.saldo_digital_anterior_manual !== undefined;

  let efectivo_esperado_cajon = round2Demo(
    cambio_inicial + arqueo.ventas_efectivo_drugstore - arqueo.gastos_caja_diaria
  );
  if (
    !esLlamadaV2 &&
    cierre.efectivo_esperado !== undefined &&
    arqueo.ventas_efectivo_drugstore === 0 &&
    arqueo.gastos_caja_diaria === 0 &&
    cambio_inicial === 0
  ) {
    efectivo_esperado_cajon = round2Demo(cierre.efectivo_esperado);
  }

  const cambio_dejado_cajon = round2Demo(cierre.cambio_dejado_cajon ?? 0);
  let pase_caja_general: number;
  let efectivo_contado_cajon: number;
  if (cierre.pase_caja_general !== undefined) {
    pase_caja_general = round2Demo(cierre.pase_caja_general);
    efectivo_contado_cajon = round2Demo(pase_caja_general + cambio_dejado_cajon);
  } else {
    efectivo_contado_cajon = round2Demo(
      cierre.efectivo_contado_cajon ?? cierre.efectivo_contado ?? 0
    );
    pase_caja_general = round2Demo(efectivo_contado_cajon - cambio_dejado_cajon);
  }

  const diferencia_cajon = round2Demo(efectivo_contado_cajon - efectivo_esperado_cajon);
  const caja_general_esperada = round2Demo(
    caja_general_anterior + pase_caja_general - arqueo.compras_efectivo - arqueo.gastos_caja_general
  );
  const caja_general_real =
    cierre.caja_general_real !== undefined
      ? round2Demo(cierre.caja_general_real)
      : caja_general_esperada;
  const diferencia_caja_general = round2Demo(caja_general_real - caja_general_esperada);

  const neto_digital_dia = round2Demo(
    arqueo.ventas_transferencia_drugstore - arqueo.compras_transferencia - arqueo.gastos_transferencia
  );
  const saldo_digital_esperado = round2Demo(saldo_digital_anterior + neto_digital_dia);
  const transferencias_reales =
    cierre.transferencias_reales !== undefined
      ? round2Demo(cierre.transferencias_reales)
      : Math.max(0, saldo_digital_esperado);
  const diferencia_transferencias = round2Demo(
    transferencias_reales - saldo_digital_esperado
  );
  const diferencia_total = round2Demo(
    diferencia_cajon + diferencia_caja_general + diferencia_transferencias
  );
  const actor = (cierre.responsable || cierre.cerrado_por || "Alan").trim();

  const item: CierreDiario = {
    id: cierre.id || Date.now(),
    fecha,
    cambio_inicial,
    ventas_efectivo_drugstore: arqueo.ventas_efectivo_drugstore,
    ventas_transferencia_drugstore: arqueo.ventas_transferencia_drugstore,
    total_ventas_drugstore: arqueo.total_ventas_drugstore,
    gastos_caja_diaria: arqueo.gastos_caja_diaria,
    gastos_caja_general: arqueo.gastos_caja_general,
    gastos_transferencia: arqueo.gastos_transferencia,
    compras_efectivo: arqueo.compras_efectivo,
    compras_transferencia: arqueo.compras_transferencia,
    efectivo_esperado_cajon,
    efectivo_contado_cajon,
    diferencia_cajon,
    cambio_dejado_cajon,
    pase_caja_general,
    caja_general_anterior,
    caja_general_esperada,
    caja_general_real,
    diferencia_caja_general,
    transferencias_reales,
    diferencia_transferencias,
    neto_digital_dia,
    saldo_digital_anterior,
    saldo_digital_esperado,
    diferencia_total,
    es_cierre_v2: 1,
    responsable: actor,
    efectivo_esperado: Math.round(efectivo_esperado_cajon),
    efectivo_contado: Math.round(efectivo_contado_cajon),
    diferencia: Math.round(diferencia_cajon),
    total_ventas_efvo: Math.round(arqueo.ventas_efectivo_drugstore),
    total_ventas_transf: Math.round(arqueo.ventas_transferencia_drugstore),
    total_servicios_efvo: 0,
    total_servicios_transf: 0,
    total_gastos_efvo: Math.round(arqueo.gastos_efvo),
    total_gastos_transf: Math.round(arqueo.gastos_transferencia),
    total_banco: Math.round(neto_digital_dia),
    observaciones: cierre.observaciones || "",
    cerrado_por: actor,
    cerrado_en_utc: new Date().toISOString(),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CIERRES_DEMO, "readwrite");
    const store = tx.objectStore(STORE_CIERRES_DEMO);
    const req = store.put(item);
    req.onsuccess = () => resolve(item);
    req.onerror = () => reject(req.error);
  });
}

export async function obtenerCierreDemo(fecha: string): Promise<CierreDiario | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CIERRES_DEMO, "readonly");
    const store = tx.objectStore(STORE_CIERRES_DEMO);
    const req = store.get(fecha.trim());
    req.onsuccess = () => {
      const raw = req.result as CierreDiario | undefined;
      resolve(raw ? enriquecerCierreDemo(raw) : undefined);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function listarCierresDemo(): Promise<CierreDiario[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CIERRES_DEMO, "readonly");
    const store = tx.objectStore(STORE_CIERRES_DEMO);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = ((req.result || []) as CierreDiario[]).map(enriquecerCierreDemo);
      items.sort((a, b) => b.fecha.localeCompare(a.fecha));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

// ==============================================================================
// 8. OPERACIONES DE PREVENTISTAS Y PEDIDOS (DEMO LOCAL INDEXEDDB)
// ==============================================================================

export async function listarProveedoresDemo(): Promise<string[]> {
  const productos = await listarProductosDemo(false);
  const provSet = new Set<string>();
  for (const p of productos) {
    const pr = (p.proveedor || "").trim();
    if (pr) provSet.add(pr);
  }
  return Array.from(provSet).sort((a, b) => a.localeCompare(b, "es", { sensitivity: "base" }));
}

export async function listarProductosPorProveedorDemo(proveedor: string): Promise<Producto[]> {
  const productos = await listarProductosDemo(false);
  const target = proveedor.trim().toLowerCase();
  return productos.filter((p) => (p.proveedor || "").trim().toLowerCase() === target);
}

export async function guardarPreciosLoteDemo(
  proveedor: string,
  cambios: Array<{ id_producto: number; costo: number; precio_venta: number }>
): Promise<{ actualizados: number; mensaje: string }> {
  const db = await openDB();
  const productos = await listarProductosDemo(false);
  const mapa = new Map(productos.map((p) => [p.id_producto, p]));

  let actualizados = 0;
  const hoyStr = new Date().toISOString().split("T")[0];

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_CATALOGO_DEMO, STORE_CATALOGO], "readwrite");
    const storeDemo = tx.objectStore(STORE_CATALOGO_DEMO);
    const storeCache = tx.objectStore(STORE_CATALOGO);

    for (const c of cambios) {
      const prod = mapa.get(c.id_producto);
      if (!prod) continue;

      const nCosto = Math.round(Number(c.costo) || 0);
      const nPrecio = Math.round(Number(c.precio_venta) || 0);

      if (prod.costo !== nCosto || (prod.precio_venta ?? prod.precio_dia) !== nPrecio) {
        const nuevoMargen = nCosto > 0 ? parseFloat(((nPrecio - nCosto) / nCosto).toFixed(4)) : 0.0;
        const actualizado: Producto = {
          ...prod,
          costo: nCosto,
          precio_venta: nPrecio,
          precio_dia: nPrecio,
          precio_noche: nPrecio,
          margen_porcentaje: nuevoMargen,
          fecha_act: hoyStr,
        };

        storeDemo.put(actualizado);
        storeCache.put(actualizado);
        actualizados++;
      }
    }

    tx.oncomplete = () => {
      resolve({
        actualizados,
        mensaje: `Se actualizaron ${actualizados} productos para ${proveedor}.`,
      });
    };
    tx.onerror = () => reject(tx.error);
  });
}

export async function inicializarPedidosDemoSiVacio(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEDIDOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_PEDIDOS_DEMO);
    const countReq = store.count();

    countReq.onsuccess = () => {
      if (countReq.result === 0) {
        const seedPedidos: PedidoProveedorDetalle[] = [
          {
            id: "PED-20261024-001",
            fecha: "2026-10-24",
            proveedor: "Coca Cola",
            estado: "PENDIENTE",
            total: 54000,
            observaciones: "Entrega programada para el lunes por la mañana.",
            creado_en_utc: new Date().toISOString(),
            actualizado_en_utc: new Date().toISOString(),
            items_count: 2,
            items: [
              {
                id: 1,
                producto_id: 1,
                producto_nombre: "Coca Cola 2.25L",
                cantidad: 18,
                costo_unitario: 2000,
                subtotal: 36000,
              },
              {
                id: 2,
                producto_id: 2,
                producto_nombre: "Sprite 2.25L",
                cantidad: 10,
                costo_unitario: 1800,
                subtotal: 18000,
              },
            ],
          },
          {
            id: "PED-20261023-001",
            fecha: "2026-10-23",
            proveedor: "Cervecería Quilmes",
            estado: "RECIBIDO",
            total: 37000,
            observaciones: "Mercadería recibida conforme en depósito.",
            creado_en_utc: new Date(Date.now() - 86400000).toISOString(),
            actualizado_en_utc: new Date(Date.now() - 43200000).toISOString(),
            items_count: 2,
            items: [
              {
                id: 3,
                producto_id: 3,
                producto_nombre: "Quilmes Clásica 1L",
                cantidad: 10,
                costo_unitario: 1500,
                subtotal: 15000,
              },
              {
                id: 4,
                producto_id: 4,
                producto_nombre: "Stella Artois 1L",
                cantidad: 10,
                costo_unitario: 2200,
                subtotal: 22000,
              },
            ],
          },
        ];

        for (const p of seedPedidos) {
          store.put(p);
        }
      }
      resolve();
    };
    countReq.onerror = () => reject(countReq.error);
  });
}

export async function listarPedidosDemo(filtros?: {
  proveedor?: string;
  fecha?: string;
  estado?: string;
}): Promise<PedidoProveedor[]> {
  await inicializarPedidosDemoSiVacio();
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEDIDOS_DEMO, "readonly");
    const store = tx.objectStore(STORE_PEDIDOS_DEMO);
    const req = store.getAll();

    req.onsuccess = () => {
      let items = (req.result || []) as PedidoProveedorDetalle[];

      if (filtros?.proveedor && filtros.proveedor.trim()) {
        const pr = filtros.proveedor.trim().toLowerCase();
        items = items.filter((p) => p.proveedor.trim().toLowerCase() === pr);
      }
      if (filtros?.fecha && filtros.fecha.trim()) {
        items = items.filter((p) => p.fecha === filtros.fecha!.trim());
      }
      if (filtros?.estado && filtros.estado.trim() && filtros.estado.toUpperCase() !== "TODOS") {
        const est = filtros.estado.trim().toUpperCase();
        items = items.filter((p) => p.estado === est);
      }

      items.sort((a, b) => {
        const c = b.fecha.localeCompare(a.fecha);
        return c !== 0 ? c : b.id.localeCompare(a.id);
      });

      const res: PedidoProveedor[] = items.map((p) => ({
        id: p.id,
        fecha: p.fecha,
        proveedor: p.proveedor,
        estado: p.estado,
        total: p.total,
        observaciones: p.observaciones,
        creado_en_utc: p.creado_en_utc,
        actualizado_en_utc: p.actualizado_en_utc,
        items_count: p.items?.length || p.items_count || 0,
      }));

      resolve(res);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function obtenerDetallePedidoDemo(id: string): Promise<PedidoProveedorDetalle | null> {
  await inicializarPedidosDemoSiVacio();
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEDIDOS_DEMO, "readonly");
    const store = tx.objectStore(STORE_PEDIDOS_DEMO);
    const req = store.get(id);

    req.onsuccess = () => resolve((req.result as PedidoProveedorDetalle) || null);
    req.onerror = () => reject(req.error);
  });
}

export async function crearPedidoDemo(datos: {
  proveedor: string;
  fecha?: string;
  observaciones?: string;
  items: PedidoItem[];
}): Promise<PedidoProveedorDetalle> {
  const prov = (datos.proveedor || "").trim();
  if (!prov) {
    throw new Error("El proveedor es obligatorio para registrar un pedido.");
  }
  if (!datos.items || datos.items.length === 0) {
    throw new Error("El pedido debe contener al menos un producto.");
  }

  const pedidos = await listarPedidosDemo();
  const hoyStr = new Date().toISOString().split("T")[0];
  const hoyComp = hoyStr.replace(/-/g, "");
  const prefijo = `PED-${hoyComp}-`;
  const delDia = pedidos.filter((p) => p.id.startsWith(prefijo));
  const nuevoId = `${prefijo}${String(delDia.length + 1).padStart(3, "0")}`;

  let total = 0;
  const itemsProcesados: PedidoItem[] = datos.items.map((it, idx) => {
    const cant = Math.max(1, Number(it.cantidad) || 1);
    const costo = Math.max(0, Number(it.costo_unitario) || 0);
    const subtotal = Math.round(cant * costo);
    total += subtotal;
    return {
      id: idx + 1,
      producto_id: it.producto_id,
      producto_nombre: it.producto_nombre.trim(),
      cantidad: cant,
      costo_unitario: costo,
      subtotal,
    };
  });

  const nuevoPedido: PedidoProveedorDetalle = {
    id: nuevoId,
    fecha: datos.fecha?.trim() || hoyStr,
    proveedor: prov,
    estado: "PENDIENTE",
    total,
    observaciones: datos.observaciones?.trim() || "",
    creado_en_utc: new Date().toISOString(),
    actualizado_en_utc: new Date().toISOString(),
    items_count: itemsProcesados.length,
    items: itemsProcesados,
  };

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEDIDOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_PEDIDOS_DEMO);
    const req = store.add(nuevoPedido);
    req.onsuccess = () => resolve(nuevoPedido);
    req.onerror = () => reject(req.error);
  });
}

export async function cambiarEstadoPedidoDemo(
  id: string,
  nuevoEstado: "PENDIENTE" | "RECIBIDO" | "CANCELADO",
  observaciones?: string
): Promise<PedidoProveedor> {
  const detalle = await obtenerDetallePedidoDemo(id);
  if (!detalle) {
    throw new Error(`No se encontró el pedido ${id}.`);
  }

  let obs = detalle.observaciones || "";
  if (observaciones && observaciones.trim()) {
    obs = obs ? `${obs} | ${observaciones.trim()}` : observaciones.trim();
  }

  const actualizado: PedidoProveedorDetalle = {
    ...detalle,
    estado: nuevoEstado,
    observaciones: obs,
    actualizado_en_utc: new Date().toISOString(),
  };

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEDIDOS_DEMO, "readwrite");
    const store = tx.objectStore(STORE_PEDIDOS_DEMO);
    const req = store.put(actualizado);
    req.onsuccess = () => resolve(actualizado);
    req.onerror = () => reject(req.error);
  });
}

export async function cancelarPedidoDemo(id: string, motivo: string): Promise<PedidoProveedor> {
  if (!motivo.trim()) {
    throw new Error("El motivo de cancelación es obligatorio.");
  }
  return cambiarEstadoPedidoDemo(id, "CANCELADO", `Cancelación: ${motivo.trim()}`);
}

// ==============================================================================
// 9. DASHBOARD FINANCIERO Y REPORTES (VISOR) DEMO LOCAL
// ==============================================================================

export function formatearFechaISO(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Jujuy",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function extraerFechaISO(fechaStr: string | undefined): string {
  if (!fechaStr) return "";
  const f = fechaStr.trim();
  if (f.includes("T")) {
    return f.split("T")[0];
  }
  const parteFecha = f.split(" ")[0];
  if (parteFecha.includes("/")) {
    const parts = parteFecha.split("/").map((p) => p.trim());
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
      } else {
        return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
      }
    }
  }
  if (parteFecha.includes("-")) {
    return parteFecha;
  }
  return parteFecha;
}

export async function calcularMetricasDashboardDemo(
  desdeParam?: string,
  hastaParam?: string,
  periodoTipo: PeriodoTipo = "hoy"
): Promise<MetricasDashboard> {
  const hoyObj = new Date();
  const hoyISO = formatearFechaISO(hoyObj);

  let desde = hoyISO;
  let hasta = hoyISO;

  if (periodoTipo === "hoy") {
    desde = hoyISO;
    hasta = hoyISO;
  } else if (periodoTipo === "ultimos_7_dias") {
    const d = new Date(hoyObj);
    d.setDate(d.getDate() - 6);
    desde = formatearFechaISO(d);
    hasta = hoyISO;
  } else if (periodoTipo === "ultimos_30_dias") {
    const d = new Date(hoyObj);
    d.setDate(d.getDate() - 29);
    desde = formatearFechaISO(d);
    hasta = hoyISO;
  } else if (periodoTipo === "personalizado") {
    desde = desdeParam ? extraerFechaISO(desdeParam) : hoyISO;
    hasta = hastaParam ? extraerFechaISO(hastaParam) : hoyISO;
    if (desde > hasta) {
      const tmp = desde;
      desde = hasta;
      hasta = tmp;
    }
  }

  // Asegurar carga inicial en demo si están vacíos
  await Promise.all([
    inicializarVentasDemoSiVacio(),
    inicializarServiciosDemoSiVacio(),
    inicializarGastosDemoSiVacio(),
  ]);

  const [todasVentas, todasCargas, todosGastos, todosCierres] = await Promise.all([
    listarVentasDemo(),
    listarServiciosDemo(true),
    listarGastosDemo(true),
    listarCierresDemo(),
  ]);

  // Generar lista de días para serie temporal
  const diasSerie: string[] = [];
  try {
    let curr = new Date(desde + "T12:00:00Z");
    const end = new Date(hasta + "T12:00:00Z");
    let safeCount = 0;
    while (curr <= end && safeCount <= 31) {
      diasSerie.push(formatearFechaISO(curr));
      curr.setUTCDate(curr.getUTCDate() + 1);
      safeCount++;
    }
  } catch {
    diasSerie.push(hoyISO);
  }

  // Acumuladores diarios
  const serieMap = new Map<
    string,
    {
      ventas_total: number;
      servicios_total: number;
      gastos_total: number;
      adicionales_ganancia: number;
      ventas_transf: number;
      recargas_transf: number;
      sube_mp_capital: number;
      gastos_transf: number;
    }
  >();

  for (const d of diasSerie) {
    serieMap.set(d, {
      ventas_total: 0,
      servicios_total: 0,
      gastos_total: 0,
      adicionales_ganancia: 0,
      ventas_transf: 0,
      recargas_transf: 0,
      sube_mp_capital: 0,
      gastos_transf: 0,
    });
  }

  // 1. Filtrar y procesar Ventas (Caja A)
  let total_ventas = 0;
  let ventas_efvo = 0;
  let ventas_transf = 0;
  let cantidad_tickets = 0;

  let costo_historico_total = 0;
  let suma_ganancia_bruta = 0;
  let suma_subtotal_con_costo = 0;
  let ventas_con_costo_completo = 0;
  let ventas_con_costo_incompleto = 0;
  let items_con_costo_desconocido = 0;

  for (const v of todasVentas) {
    if (v.anulado || v.payload.ticket.anulado) continue;
    const fISO = extraerFechaISO(v.payload.ticket.fecha || v.creado_en);
    if (fISO >= desde && fISO <= hasta) {
      const tot = v.payload.ticket.total_venta || 0;
      const efv = v.payload.ticket.monto_efectivo || 0;
      const trf = v.payload.ticket.monto_transf || 0;

      total_ventas += tot;
      ventas_efvo += efv;
      ventas_transf += trf;
      cantidad_tickets++;

      // Análisis de costo histórico congelado ítem por ítem
      let ticketTieneTodosCostos = true;
      let ticketCostoTotal = 0;

      if (!v.payload.items || v.payload.items.length === 0) {
        ticketTieneTodosCostos = false;
      } else {
        for (const item of v.payload.items) {
          if (
            item.costo_unitario !== undefined &&
            item.costo_unitario !== null &&
            !isNaN(Number(item.costo_unitario))
          ) {
            ticketCostoTotal += Number(item.costo_unitario) * Number(item.cantidad);
          } else {
            ticketTieneTodosCostos = false;
            items_con_costo_desconocido++;
          }
        }
      }

      if (ticketTieneTodosCostos) {
        ventas_con_costo_completo++;
        costo_historico_total += ticketCostoTotal;
        const gananciaTicket = tot - ticketCostoTotal;
        suma_ganancia_bruta += gananciaTicket;
        suma_subtotal_con_costo += tot;
      } else {
        ventas_con_costo_incompleto++;
      }

      const s = serieMap.get(fISO);
      if (s) {
        s.ventas_total += tot;
        s.ventas_transf += trf;
      }
    }
  }

  const ganancia_bruta_real =
    ventas_con_costo_completo > 0 ? Math.round(suma_ganancia_bruta) : null;
  const margen_bruto_porcentaje =
    ventas_con_costo_completo > 0 && suma_subtotal_con_costo > 0
      ? Math.round((suma_ganancia_bruta / suma_subtotal_con_costo) * 1000) / 10
      : null;
  const tiene_costos_completos =
    ventas_con_costo_completo > 0 && ventas_con_costo_incompleto === 0;

  // 2. Filtrar y procesar Cargas y Servicios (Caja B, C, D recargas, E)
  let d_recargas = 0;
  let b_total = 0;
  let b_efvo = 0;
  let b_transf = 0;
  let b_count = 0;

  let c_total = 0;
  let c_efvo = 0;
  let c_transf = 0;
  let c_count = 0;

  let e_total = 0;
  let e_efvo = 0;
  let e_transf = 0;
  let e_count = 0;

  let sube_mp_capital = 0;
  let servicios_efvo_total = 0;

  for (const c of todasCargas) {
    if (c.anulado) continue;
    const fISO = extraerFechaISO(c.fecha);
    if (fISO >= desde && fISO <= hasta) {
      d_recargas += c.pago_transf;
      servicios_efvo_total += c.pago_efvo;

      // Desglose idéntico a mostrar_visor() en app.py
      const cap_transf = Math.min(c.pago_transf, c.monto_carga);
      const cap_efvo = Math.max(0, c.monto_carga - cap_transf);
      const adic_transf = Math.max(0, c.pago_transf - c.monto_carga);
      const adic_efvo = Math.max(0, c.monto_adicional - adic_transf);

      const catSrv = clasificarServicio(c.servicio);
      if (catSrv === "CLARO") {
        e_total += c.monto_carga;
        e_efvo += cap_efvo;
        e_transf += cap_transf;
        e_count++;
      } else if (catSrv === "SUBE_MP") {
        sube_mp_capital += c.monto_carga;
      } else {
        b_total += c.monto_carga;
        b_efvo += cap_efvo;
        b_transf += cap_transf;
        b_count++;
      }

      c_total += c.monto_adicional;
      c_efvo += adic_efvo;
      c_transf += adic_transf;
      c_count++;

      const s = serieMap.get(fISO);
      if (s) {
        s.servicios_total += c.total_cobrado;
        s.adicionales_ganancia += c.monto_adicional;
        s.recargas_transf += c.pago_transf;
        if (catSrv === "SUBE_MP") {
          s.sube_mp_capital += c.monto_carga;
        }
      }
    }
  }

  // 3. Filtrar y procesar Gastos
  let gastos_efvo = 0;
  let gastos_transf = 0;
  let cantidad_gastos = 0;

  for (const g of todosGastos) {
    if (g.anulado) continue;
    const fISO = extraerFechaISO(g.fecha);
    if (fISO >= desde && fISO <= hasta) {
      if (g.metodo_pago === "EFECTIVO") {
        gastos_efvo += g.monto_salida;
      } else {
        gastos_transf += g.monto_salida;
      }
      cantidad_gastos++;

      const s = serieMap.get(fISO);
      if (s) {
        s.gastos_total += g.monto_salida;
        if (g.metodo_pago === "TRANSFERENCIA") {
          s.gastos_transf += g.monto_salida;
        }
      }
    }
  }

  // 4. Conciliaciones y cálculos finales
  // Caja A: efectivo disponible de ventas drugstore = ventas_efvo
  const efectivo_disponible_drugstore = ventas_efvo;

  // Caja D: Banco total = ventas_transf + d_recargas - sube_mp_capital - gastos_transf
  const total_banco_neto = ventas_transf + d_recargas - sube_mp_capital - gastos_transf;

  // Efectivo físico esperado en cajón:
  // Ventas efvo + Servicios efvo - Gastos efvo (sin restar transferencias d_recargas ni enmascarar con Math.max)
  const efectivo_esperado_cajon = ventas_efvo + servicios_efvo_total - gastos_efvo;

  // Serie temporal ordenada
  const serie_temporal: PuntoSerieTemporal[] = diasSerie.map((fISO) => {
    const s = serieMap.get(fISO) || {
      ventas_total: 0,
      servicios_total: 0,
      gastos_total: 0,
      adicionales_ganancia: 0,
      ventas_transf: 0,
      recargas_transf: 0,
      sube_mp_capital: 0,
      gastos_transf: 0,
    };
    const bNeto = s.ventas_transf + s.recargas_transf - s.sube_mp_capital - s.gastos_transf;
    const [, m, d] = fISO.split("-");
    return {
      fecha: fISO,
      etiqueta: `${d}/${m}`,
      ventas_total: s.ventas_total,
      servicios_total: s.servicios_total,
      gastos_total: s.gastos_total,
      adicionales_ganancia: s.adicionales_ganancia,
      banco_neto: bNeto,
    };
  });

  // Filtrar cierres dentro del período
  const cierresFiltrados = todosCierres.filter((c) => {
    const fISO = extraerFechaISO(c.fecha);
    return fISO >= desde && fISO <= hasta;
  });

  return {
    periodo_tipo: periodoTipo,
    desde,
    hasta,
    caja_a: {
      total_ventas,
      ventas_efvo,
      ventas_transf,
      efectivo_disponible_drugstore,
      ganancia_estimada_ventas: Math.round(total_ventas * 0.1),
      es_estimacion_heredada: true,
      cantidad_tickets,
      ganancia_bruta_real,
      costo_historico_total,
      ventas_con_costo_completo,
      ventas_con_costo_incompleto,
      items_con_costo_desconocido,
      margen_bruto_porcentaje,
      tiene_costos_completos,
    },
    caja_b: {
      capital_total: b_total,
      capital_efvo: b_efvo,
      capital_transf: b_transf,
      cantidad_operaciones: b_count,
    },
    caja_c: {
      ganancia_adicional_total: c_total,
      adicional_efvo: c_efvo,
      adicional_transf: c_transf,
      cantidad_operaciones: c_count,
    },
    caja_d: {
      ventas_transf,
      recargas_transf: d_recargas,
      sube_mp_capital,
      gastos_transf,
      total_banco_neto,
    },
    caja_e: {
      capital_total: e_total,
      capital_efvo: e_efvo,
      capital_transf: e_transf,
      cantidad_operaciones: e_count,
    },
    gastos: {
      gastos_total: gastos_efvo + gastos_transf,
      gastos_efvo,
      gastos_transf,
      cantidad_gastos,
    },
    conciliacion_cajon: {
      ventas_efvo,
      servicios_efvo: servicios_efvo_total,
      gastos_efvo,
      d_recargas,
      efectivo_esperado_cajon,
    },
    serie_temporal,
    cierres: cierresFiltrados,
    esquema_completo: true,
    tablas_faltantes: [],
    advertencia_esquema: null,
  };
}

// ==============================================================================
// 10. COLA OFFLINE PERSISTENTE DE SERVICIOS Y GASTOS (MODO CONECTADO - SECCIÓN 21)
// ==============================================================================

export interface ServicioColaLocal {
  idempotency_key: string;
  payload: CargaServicioInput;
  estado: "pendiente" | "sincronizando" | "sincronizada" | "requiere_revision";
  intentos: number;
  ultimo_error?: string;
  codigo_http?: number;
  creado_en: string;
  sincronizado_en?: string;
}

export interface GastoColaLocal {
  idempotency_key: string;
  payload: GastoInput;
  estado: "pendiente" | "sincronizando" | "sincronizada" | "requiere_revision";
  intentos: number;
  ultimo_error?: string;
  codigo_http?: number;
  creado_en: string;
  sincronizado_en?: string;
}

export async function guardarServicioColaLocal(
  payload: CargaServicioInput
): Promise<ServicioColaLocal> {
  const db = await openDB();
  const key =
    payload.idempotency_key ||
    `srv-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 9)}`;
  const item: ServicioColaLocal = {
    idempotency_key: key,
    payload: { ...payload, idempotency_key: key },
    estado: "pendiente",
    intentos: 0,
    creado_en: new Date().toISOString(),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_QUEUE, "readwrite");
    const store = tx.objectStore(STORE_SERVICIOS_QUEUE);
    const req = store.put(item);
    req.onsuccess = () => resolve(item);
    req.onerror = () => reject(req.error);
  });
}

export async function listarServiciosColaLocal(): Promise<ServicioColaLocal[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_QUEUE, "readonly");
    const store = tx.objectStore(STORE_SERVICIOS_QUEUE);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as ServicioColaLocal[];
      items.sort((a, b) => a.creado_en.localeCompare(b.creado_en));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function actualizarEstadoServicioColaLocal(
  idempotency_key: string,
  cambios: Partial<ServicioColaLocal>
): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SERVICIOS_QUEUE, "readwrite");
    const store = tx.objectStore(STORE_SERVICIOS_QUEUE);
    const getReq = store.get(idempotency_key);
    getReq.onsuccess = () => {
      const actual = getReq.result as ServicioColaLocal | undefined;
      if (!actual) {
        resolve();
        return;
      }
      store.put({ ...actual, ...cambios });
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function guardarGastoColaLocal(payload: GastoInput): Promise<GastoColaLocal> {
  const db = await openDB();
  const key =
    payload.idempotency_key ||
    `gst-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 9)}`;
  const item: GastoColaLocal = {
    idempotency_key: key,
    payload: { ...payload, idempotency_key: key },
    estado: "pendiente",
    intentos: 0,
    creado_en: new Date().toISOString(),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_QUEUE, "readwrite");
    const store = tx.objectStore(STORE_GASTOS_QUEUE);
    const req = store.put(item);
    req.onsuccess = () => resolve(item);
    req.onerror = () => reject(req.error);
  });
}

export async function listarGastosColaLocal(): Promise<GastoColaLocal[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_QUEUE, "readonly");
    const store = tx.objectStore(STORE_GASTOS_QUEUE);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as GastoColaLocal[];
      items.sort((a, b) => a.creado_en.localeCompare(b.creado_en));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function actualizarEstadoGastoColaLocal(
  idempotency_key: string,
  cambios: Partial<GastoColaLocal>
): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GASTOS_QUEUE, "readwrite");
    const store = tx.objectStore(STORE_GASTOS_QUEUE);
    const getReq = store.get(idempotency_key);
    getReq.onsuccess = () => {
      const actual = getReq.result as GastoColaLocal | undefined;
      if (!actual) {
        resolve();
        return;
      }
      store.put({ ...actual, ...cambios });
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}


