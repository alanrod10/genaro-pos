export const PROVEEDOR_SIN_BOLETA = "Vendedor Ambulante";

export const CANONICAL_PREVENTISTAS = [
  "Coca Cola",
  "Lays",
  "Vinería San Juan",
  "Arcor",
  "Manaos",
  "Norte",
  "7 Colores",
  "Talca",
  "Vinería Tonel",
] as const;

export interface ReceptionExtractFileIn {
  mime_type: string;
  data_base64: string;
  filename?: string;
}

export interface ReceptionExtractIn {
  files: ReceptionExtractFileIn[];
}

export interface ReceptionDesgloseSugerido {
  producto_id?: number | null;
  producto_nombre: string;
  multiplicador_cantidad: number;
  unidades_por_bulto: number;
  porcentaje_importe: number;
  costo_actual?: number | null;
  costo_normal_actual?: number | null;
  costo_promo_actual?: number | null;
  precio_venta_actual?: number | null;
}

export interface ReceptionExtractedItem {
  incluido: boolean;
  codigo_proveedor?: string | null;
  descripcion: string;
  cantidad: number;
  unidades_por_bulto: number;
  importe_linea_raw: number;
  importe_prorrateado: number;
  costo_unitario_final: number;
  es_informativo_cero: boolean;
  producto_id?: number | null;
  producto_nombre?: string | null;
  vinculo_memorizado: boolean;
  es_desglose: boolean;
  desglose_sugerido?: ReceptionDesgloseSugerido[] | null;
  costo_actual?: number | null;
  costo_normal_actual?: number | null;
  costo_promo_actual?: number | null;
  precio_venta_actual?: number | null;
}

export interface ReceptionExtractResponse {
  fecha_recepcion: string;
  preventista_sugerido: string;
  alias_criterio?: string | null;
  emisor_razon_social?: string | null;
  emisor_cuit?: string | null;
  tipo_comprobante?: string | null;
  numero_comprobante?: string | null;
  condicion_pago?: string | null;
  subtotal_items: number;
  impuestos_percepciones: number;
  total_final: number;
  factor_prorrateo: number;
  diferencia_prorrateo: number;
  porcentaje_prorrateo: number;
  diferencia_matematica: number;
  posible_duplicado: boolean;
  recepcion_duplicada_id?: number | null;
  observaciones_extraccion?: string | null;
  items: ReceptionExtractedItem[];
}

export interface NuevoProductoInlineInput {
  nombre: string;
  categoria: string;
  unidad: string;
  precio_venta: number;
  costo_normal_opcional?: number | null;
}

export interface ReceptionItemInput {
  incluido: boolean;
  codigo_proveedor?: string | null;
  descripcion_comprobante: string;
  producto_id?: number | null;
  producto_nombre?: string | null;
  crear_producto_nuevo?: NuevoProductoInlineInput | null;
  es_desglose?: boolean;
  grupo_desglose?: string | null;
  cantidad_linea_original?: number | null;
  cantidad: number;
  unidades_por_bulto: number;
  importe_linea_raw: number;
  importe_prorrateado?: number;
  costo_unitario_final?: number;
  tipo_costo: "normal" | "promo";
  costo_normal_override?: number | null;
  precio_venta_nuevo?: number | null;
  actualizar_catalogo: boolean;
  activar_como_actual: boolean;
}

export interface ReceptionCreateInput {
  fecha_recepcion: string;
  preventista: string;
  es_sin_boleta: boolean;
  emisor_razon_social?: string | null;
  emisor_cuit?: string | null;
  tipo_comprobante?: string | null;
  numero_comprobante?: string | null;
  condicion_pago?: string | null;
  subtotal_raw?: number;
  impuestos_percepciones?: number;
  total_final: number;
  observaciones?: string | null;
  items: ReceptionItemInput[];
}

export interface ReceptionItemRecord {
  id: number;
  recepcion_id: number;
  codigo_proveedor?: string | null;
  descripcion_comprobante: string;
  producto_id?: number | null;
  producto_nombre?: string | null;
  es_desglose: boolean;
  cantidad: number;
  unidades_por_bulto: number;
  importe_linea_raw: number;
  importe_prorrateado: number;
  costo_unitario_final: number;
  tipo_costo: "normal" | "promo" | string;
  actualizo_catalogo: boolean;
}

export interface ReceptionSummary {
  id: number;
  fecha_recepcion: string;
  preventista: string;
  es_sin_boleta: boolean;
  emisor_razon_social?: string | null;
  emisor_cuit?: string | null;
  tipo_comprobante?: string | null;
  numero_comprobante?: string | null;
  condicion_pago?: string | null;
  subtotal_raw: number;
  impuestos_percepciones: number;
  total_final: number;
  observaciones?: string | null;
  usuario?: string | null;
  created_at?: string | null;
  cantidad_items: number;
}

export interface ReceptionDetail extends ReceptionSummary {
  items: ReceptionItemRecord[];
}

export interface ReceptionSaveResponse {
  recepcion: ReceptionDetail;
  productos_creados: number;
  costos_actualizados: number;
  items_guardados: number;
  posible_duplicado: boolean;
  mensaje: string;
}

export interface ReceptionListResponse {
  total: number;
  recepciones: ReceptionSummary[];
}

export interface ReceptionDeleteResponse {
  status: string;
  id: number;
  mensaje: string;
}

export function fechaHoyArgentina(): string {
  const now = new Date();
  const arMs = now.getTime() - 3 * 60 * 60 * 1000;
  const dt = new Date(arMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export interface ProrrateoInputRow {
  incluido: boolean;
  cantidad: number;
  unidades_por_bulto: number;
  importe_linea_raw: number;
}

export interface ProrrateoComputedItem {
  importe_prorrateado: number;
  costo_unitario_final: number;
}

export interface ProrrateoResult {
  items: ProrrateoComputedItem[];
  activosCount: number;
  sumaSubtotalesActivos: number;
  totalFinalEfectivo: number;
  diferenciaProrrateo: number;
  porcentajeProrrateo: number;
  factorProrrateo: number;
}

/**
 * Calcula prorrateo exacto al centavo (paridad 100% con backend Python y Worker).
 * Excluye líneas destildadas o con importe <= 0 y ajusta el centavo residual en el ítem mayor.
 */
export function calcularProrrateoLive(
  rows: ProrrateoInputRow[],
  totalFinalInput: number | null
): ProrrateoResult {
  const resultItems: ProrrateoComputedItem[] = rows.map(() => ({
    importe_prorrateado: 0,
    costo_unitario_final: 0,
  }));

  const activeIndices: number[] = [];
  const rawCents = new Map<number, number>();
  let sumRawCents = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const imp = Number.isFinite(r.importe_linea_raw) && r.importe_linea_raw > 0 ? r.importe_linea_raw : 0;
    if (r.incluido && imp > 0) {
      const cents = Math.round(imp * 100);
      rawCents.set(i, cents);
      sumRawCents += cents;
      activeIndices.push(i);
    }
  }

  const sumaSubtotalesActivos = Number((sumRawCents / 100).toFixed(2));
  const totalFinalEfectivo =
    totalFinalInput !== null && Number.isFinite(totalFinalInput) && totalFinalInput > 0
      ? Number(totalFinalInput.toFixed(2))
      : sumaSubtotalesActivos;
  const totalCents = Math.round(totalFinalEfectivo * 100);

  if (activeIndices.length === 0 || sumRawCents <= 0 || totalCents <= 0) {
    return {
      items: resultItems,
      activosCount: activeIndices.length,
      sumaSubtotalesActivos,
      totalFinalEfectivo,
      diferenciaProrrateo: 0,
      porcentajeProrrateo: 0,
      factorProrrateo: 1,
    };
  }

  const proCents = new Map<number, number>();
  let sumProCents = 0;
  for (const idx of activeIndices) {
    const pc = Math.round((totalCents * (rawCents.get(idx) || 0)) / sumRawCents);
    proCents.set(idx, pc);
    sumProCents += pc;
  }

  const diffCents = totalCents - sumProCents;
  if (diffCents !== 0) {
    let maxIdx = activeIndices[0];
    let maxVal = rawCents.get(maxIdx) || 0;
    for (const idx of activeIndices) {
      const v = rawCents.get(idx) || 0;
      if (v > maxVal) {
        maxVal = v;
        maxIdx = idx;
      }
    }
    proCents.set(maxIdx, (proCents.get(maxIdx) || 0) + diffCents);
  }

  for (const idx of activeIndices) {
    const impProrr = Number(((proCents.get(idx) || 0) / 100).toFixed(2));
    const cant = rows[idx].cantidad > 0 ? rows[idx].cantidad : 1;
    const bulto = rows[idx].unidades_por_bulto > 0 ? rows[idx].unidades_por_bulto : 1;
    const costoUnit = Number((impProrr / (cant * bulto)).toFixed(2));
    resultItems[idx] = {
      importe_prorrateado: impProrr,
      costo_unitario_final: costoUnit,
    };
  }

  const diferenciaProrrateo = Number((totalFinalEfectivo - sumaSubtotalesActivos).toFixed(2));
  const porcentajeProrrateo = Number(((diferenciaProrrateo / sumaSubtotalesActivos) * 100).toFixed(2));
  const factorProrrateo = Number((totalFinalEfectivo / sumaSubtotalesActivos).toFixed(6));

  return {
    items: resultItems,
    activosCount: activeIndices.length,
    sumaSubtotalesActivos,
    totalFinalEfectivo,
    diferenciaProrrateo,
    porcentajeProrrateo,
    factorProrrateo,
  };
}
