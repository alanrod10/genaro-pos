export type EstadoStock = "sin_stock" | "bajo" | "ok";

export type TipoMovimientoStock =
  | "stock_inicial"
  | "venta"
  | "anulacion_venta"
  | "recepcion"
  | "eliminacion_recepcion"
  | "conteo_fisico"
  | "ajuste_manual"
  | "merma";

export interface StockItem {
  id: number;
  id_producto: number;
  nombre: string;
  categoria: string;
  proveedor: string;
  unidad: string;
  costo_vigente: number;
  precio_venta: number;
  controla_stock: number;
  stock_actual: number;
  stock_minimo: number;
  fecha_stock_actualizado?: string | null;
  fecha_stock_actualizado_jujuy?: string | null;
  estado_stock: EstadoStock;
  valorizado: number;
}

export interface StockResumen {
  total_controlados: number;
  sin_stock_o_negativo: number;
  bajo_minimo: number;
  ok: number;
  valorizado_total: number;
}

export interface StockListResponse {
  items: StockItem[];
  resumen: StockResumen;
}

export interface StockBulkConfigItemInput {
  producto_id: number;
  controla_stock: boolean | number;
  stock_inicial?: number | null;
  stock_minimo?: number | null;
}

export interface StockBulkConfigResponse {
  actualizados: number;
  movimientos_creados: number;
  items: StockItem[];
  mensaje: string;
}

export interface StockConteoInput {
  stock_fisico: number;
  motivo?: string;
}

export interface StockAjusteInput {
  cantidad_delta: number;
  tipo: "ajuste_manual" | "merma";
  motivo: string;
}

export interface StockMovimiento {
  id: number;
  producto_id: number;
  fecha_hora_utc: string;
  fecha_hora_jujuy: string;
  tipo: TipoMovimientoStock | string;
  cantidad_delta: number;
  stock_anterior: number;
  stock_nuevo: number;
  referencia_tipo?: string | null;
  referencia_id?: string | null;
  motivo?: string | null;
  usuario?: string | null;
}

export interface StockMovimientoOpResponse {
  item: StockItem;
  movimiento: StockMovimiento;
  mensaje: string;
}

export interface StockMovimientosListResponse {
  producto_id: number;
  producto_nombre: string;
  controla_stock: number;
  stock_actual: number;
  stock_minimo: number;
  total: number;
  limit: number;
  offset: number;
  movimientos: StockMovimiento[];
}
