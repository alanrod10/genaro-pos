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

export interface ReceptionPresentacionSugerida {
  producto_id: number;
  producto_nombre: string;
  unidades_por_bulto: number;
  tipo_costo: "normal" | "promo" | string;
  costo_unitario_final?: number;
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
  presentaciones_sugeridas?: ReceptionPresentacionSugerida[] | null;
  costo_actual?: number | null;
  costo_normal_actual?: number | null;
  costo_promo_actual?: number | null;
  precio_venta_actual?: number | null;
}

export interface ReceptionExtractResponse {
  fecha_recepcion: string;
  preventista_sugerido: string;
  alias_criterio?: string | null;
  alias_encontrado?: boolean;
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

export interface ReceptionPresentacionInput {
  producto_id?: number | null;
  producto_nombre?: string | null;
  crear_producto_nuevo?: NuevoProductoInlineInput | null;
  unidades_por_bulto: number;
  costo_unitario_final: number;
  tipo_costo: "normal" | "promo";
  costo_normal_override?: number | null;
  precio_venta?: number | null;
  actualizar_catalogo: boolean;
  activar_preventista: boolean;
  sumar_stock?: boolean;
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
  precio_venta?: number | null;
  precio_venta_nuevo?: number | null;
  actualizar_catalogo: boolean;
  activar_como_actual: boolean;
  activar_preventista?: boolean;
  sumar_stock?: boolean;
  presentaciones?: ReceptionPresentacionInput[];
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
  recordar_alias?: boolean;
  items: ReceptionItemInput[];
}

export interface ProveedorAliasInput {
  preventista_real: string;
  cuit?: string | null;
  razon_social_patron?: string | null;
  palabras_clave?: string | null;
}

export interface ProveedorAliasRecord {
  id: number;
  preventista_real: string;
  cuit?: string | null;
  razon_social_patron?: string | null;
  palabras_clave?: string | null;
  created_at?: string | null;
}

export interface ProveedorAliasSaveResponse {
  alias: ProveedorAliasRecord;
  mensaje: string;
}

export interface ProveedorAliasListResponse {
  aliases: ProveedorAliasRecord[];
}

export type CondicionPagoSelectValue =
  | "Efectivo"
  | "Transferencia"
  | "Mixto"
  | "Cuenta Corriente"
  | "Microcrédito / Cuotas"
  | "Otro";

export const CONDICIONES_PAGO_OPCIONES: ReadonlyArray<{
  value: CondicionPagoSelectValue;
  label: string;
}> = [
  { value: "Efectivo", label: "Efectivo" },
  { value: "Transferencia", label: "Transferencia" },
  { value: "Mixto", label: "Mixto (Efectivo + Transferencia)" },
  { value: "Cuenta Corriente", label: "Cuenta Corriente" },
  { value: "Microcrédito / Cuotas", label: "Microcrédito / Cuotas" },
  { value: "Otro", label: "Otro" },
];

function stripAccentsLower(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

export function normalizarCondicionPagoSelect(raw?: string | null): CondicionPagoSelectValue {
  if (!raw || !String(raw).trim()) return "Efectivo";
  const norm = stripAccentsLower(String(raw));
  if (norm.includes("mixto")) return "Mixto";
  if (
    norm.includes("transf") ||
    norm.includes("mercado pago") ||
    norm === "mp" ||
    norm.includes("debito") ||
    norm.includes("banc")
  ) {
    return "Transferencia";
  }
  if (
    norm.includes("cta") ||
    norm.includes("corriente") ||
    norm === "cc" ||
    norm.includes("fiado")
  ) {
    return "Cuenta Corriente";
  }
  if (
    norm.includes("microcredito") ||
    norm.includes("cuota") ||
    norm.includes("credito") ||
    norm.includes("financi")
  ) {
    return "Microcrédito / Cuotas";
  }
  if (norm.includes("contado") || norm.includes("efectivo") || norm === "cash") {
    return "Efectivo";
  }
  return "Otro";
}

function formatMontoArCompact(val: number): string {
  const num = Number(val || 0);
  return num.toLocaleString("es-AR", {
    minimumFractionDigits: Number.isInteger(num) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function formatearCondicionPagoGuardar(
  seleccion: CondicionPagoSelectValue,
  efectivoStr: string,
  transferenciaStr: string
): string {
  if (seleccion !== "Mixto") {
    return seleccion;
  }
  const efTrim = String(efectivoStr || "").trim();
  const trTrim = String(transferenciaStr || "").trim();
  const efNum = efTrim !== "" ? Number(efTrim) : null;
  const trNum = trTrim !== "" ? Number(trTrim) : null;
  const hasEf = efNum !== null && Number.isFinite(efNum) && efNum > 0;
  const hasTr = trNum !== null && Number.isFinite(trNum) && trNum > 0;
  if (!hasEf && !hasTr) {
    return "Mixto";
  }
  const efFinal = hasEf ? Number(efNum!.toFixed(2)) : 0;
  const trFinal = hasTr ? Number(trNum!.toFixed(2)) : 0;
  return `Mixto (Efectivo $${formatMontoArCompact(efFinal)} + Transf. $${formatMontoArCompact(trFinal)})`;
}

export interface ReceptionItemRecord {
  id: number;
  recepcion_id: number;
  codigo_proveedor?: string | null;
  descripcion_comprobante: string;
  producto_id?: number | null;
  producto_nombre?: string | null;
  es_desglose: boolean | number;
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
  productos_actualizados?: number;
  costos_actualizados: number;
  precios_venta_actualizados?: number;
  productos_stock_actualizados?: number;
  items_guardados: number;
  posible_duplicado: boolean;
  mensaje: string;
}

export interface ReceptionListResumen {
  cantidad_total: number;
  total_general: number;
  efectivo_total: number;
  efectivo_cantidad: number;
  transferencia_total: number;
  transferencia_cantidad: number;
  mixto_total: number;
  mixto_cantidad: number;
  mixto_efectivo: number;
  mixto_transferencia: number;
  otros_total: number;
  otros_cantidad: number;
}

export interface ReceptionListResponse {
  total: number;
  recepciones: ReceptionSummary[];
  resumen?: ReceptionListResumen;
}

function parsearMontoArgentino(rawNum?: string | null): number {
  if (!rawNum) return 0;
  let s = String(rawNum).trim().replace(/[^0-9.,]/g, "");
  if (!s) return 0;
  if (s.includes(".") && s.includes(",")) {
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) {
      s = s.replace(/\./g, "").replace(",", ".");
    } else {
      s = s.replace(/,/g, "");
    }
  } else if (s.includes(",")) {
    if (/^\d{1,3}(,\d{3})+$/.test(s)) {
      s = s.replace(/,/g, "");
    } else {
      s = s.replace(",", ".");
    }
  } else if (s.includes(".")) {
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
      s = s.replace(/\./g, "");
    }
  }
  const val = Number(s);
  return Number.isFinite(val) && val > 0 ? Number(val.toFixed(2)) : 0;
}

export type CondicionPagoCategoriaResumen =
  | "efectivo"
  | "transferencia"
  | "mixto"
  | "otros";

export function clasificarCondicionPagoResumen(condicionPago?: string | null): {
  categoria: CondicionPagoCategoriaResumen;
  mixtoEfectivo: number;
  mixtoTransferencia: number;
} {
  if (!condicionPago || !String(condicionPago).trim()) {
    return { categoria: "otros", mixtoEfectivo: 0, mixtoTransferencia: 0 };
  }
  const norm = stripAccentsLower(String(condicionPago)).replace(/\s+/g, " ");
  if (norm.startsWith("efectivo") || norm.startsWith("contado")) {
    return { categoria: "efectivo", mixtoEfectivo: 0, mixtoTransferencia: 0 };
  }
  if (norm.startsWith("transferencia") || norm.startsWith("transf")) {
    return { categoria: "transferencia", mixtoEfectivo: 0, mixtoTransferencia: 0 };
  }
  if (norm.startsWith("mixto")) {
    const mEf = norm.match(/(?:efectivo|efvo\.?)\s*\$?\s*([0-9]+(?:[.,][0-9]+)*)/);
    const mTr = norm.match(/(?:transferencia|transf\.?)\s*\$?\s*([0-9]+(?:[.,][0-9]+)*)/);
    const efVal = mEf ? parsearMontoArgentino(mEf[1]) : 0;
    const trVal = mTr ? parsearMontoArgentino(mTr[1]) : 0;
    return { categoria: "mixto", mixtoEfectivo: efVal, mixtoTransferencia: trVal };
  }
  return { categoria: "otros", mixtoEfectivo: 0, mixtoTransferencia: 0 };
}

export function calcularResumenRecepciones(
  recepciones: ReadonlyArray<Pick<ReceptionSummary, "condicion_pago" | "total_final">>
): ReceptionListResumen {
  let cantidadTotal = 0;
  let totalGeneralCents = 0;
  let efectivoCents = 0;
  let efectivoCantidad = 0;
  let transferenciaCents = 0;
  let transferenciaCantidad = 0;
  let mixtoCents = 0;
  let mixtoCantidad = 0;
  let mixtoEfCents = 0;
  let mixtoTrCents = 0;
  let otrosCents = 0;
  let otrosCantidad = 0;

  for (const r of recepciones) {
    const cents = Math.round(Number(r.total_final || 0) * 100);
    cantidadTotal += 1;
    totalGeneralCents += cents;

    const { categoria, mixtoEfectivo, mixtoTransferencia } = clasificarCondicionPagoResumen(
      r.condicion_pago
    );
    if (categoria === "efectivo") {
      efectivoCantidad += 1;
      efectivoCents += cents;
    } else if (categoria === "transferencia") {
      transferenciaCantidad += 1;
      transferenciaCents += cents;
    } else if (categoria === "mixto") {
      mixtoCantidad += 1;
      mixtoCents += cents;
      if (mixtoEfectivo > 0) mixtoEfCents += Math.round(mixtoEfectivo * 100);
      if (mixtoTransferencia > 0) mixtoTrCents += Math.round(mixtoTransferencia * 100);
    } else {
      otrosCantidad += 1;
      otrosCents += cents;
    }
  }

  const fromCents = (c: number) => Number((c / 100).toFixed(2));
  return {
    cantidad_total: cantidadTotal,
    total_general: fromCents(totalGeneralCents),
    efectivo_total: fromCents(efectivoCents),
    efectivo_cantidad: efectivoCantidad,
    transferencia_total: fromCents(transferenciaCents),
    transferencia_cantidad: transferenciaCantidad,
    mixto_total: fromCents(mixtoCents),
    mixto_cantidad: mixtoCantidad,
    mixto_efectivo: fromCents(mixtoEfCents),
    mixto_transferencia: fromCents(mixtoTrCents),
    otros_total: fromCents(otrosCents),
    otros_cantidad: otrosCantidad,
  };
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
