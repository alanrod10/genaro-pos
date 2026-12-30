export type MetodoPagoGasto = "EFECTIVO" | "TRANSFERENCIA";

export type OrigenFondosGasto = "Caja general" | "Caja diaria" | "Banco / Transferencia" | string;

export interface Gasto {
  id: number;
  fecha: string;
  tipo: string;
  detalle: string;
  monto_salida: number;
  origen_fondos: string;
  metodo_pago: MetodoPagoGasto;
  anulado: boolean;
  idempotency_key?: string;
}

export interface GastoInput {
  detalle: string;
  monto_salida: number;
  tipo?: string;
  origen_fondos?: string;
  metodo_pago?: MetodoPagoGasto;
  fecha?: string;
  idempotency_key?: string;
}

export interface ResumenGastos {
  total_operaciones: number;
  gastos_efvo: number;
  gastos_transf: number;
  gastos_total: number;
  operaciones_anuladas: number;
}

export interface CierreDiario {
  id?: number;
  fecha: string;
  // Campos v2 100% Drugstore
  cambio_inicial: number;
  ventas_efectivo_drugstore: number;
  ventas_transferencia_drugstore: number;
  total_ventas_drugstore?: number;
  gastos_caja_diaria: number;
  gastos_caja_general: number;
  gastos_transferencia: number;
  compras_efectivo: number;
  compras_transferencia: number;
  efectivo_esperado_cajon: number;
  efectivo_contado_cajon: number;
  diferencia_cajon: number;
  cambio_dejado_cajon: number;
  pase_caja_general: number;
  caja_general_anterior: number;
  caja_general_esperada: number;
  caja_general_real: number;
  diferencia_caja_general: number;
  transferencias_reales: number;
  diferencia_transferencias: number;
  neto_digital_dia: number;
  saldo_digital_anterior?: number;
  saldo_digital_esperado?: number;
  diferencia_total?: number;
  es_cierre_v2?: number;
  responsable?: string;
  // Campos legacy de retrocompatibilidad
  efectivo_esperado: number;
  efectivo_contado: number;
  diferencia: number;
  total_ventas_efvo: number;
  total_ventas_transf: number;
  total_servicios_efvo?: number;
  total_servicios_transf?: number;
  total_gastos_efvo: number;
  total_gastos_transf: number;
  total_banco: number;
  observaciones?: string;
  cerrado_por?: string;
  cerrado_en_utc?: string;
  actualizado_en_utc?: string | null;
}

export interface CierreDiarioInput {
  fecha: string;
  pase_caja_general?: number;
  efectivo_contado_cajon?: number;
  cambio_dejado_cajon?: number;
  caja_general_real?: number;
  transferencias_reales?: number;
  cambio_inicial_manual?: number;
  caja_general_anterior_manual?: number;
  saldo_digital_anterior_manual?: number;
  responsable?: string;
  observaciones?: string;
  // Aliases legacy aceptados por tests/clientes previos
  efectivo_esperado?: number;
  efectivo_contado?: number;
  diferencia?: number;
  total_ventas_efvo?: number;
  total_ventas_transf?: number;
  total_servicios_efvo?: number;
  total_servicios_transf?: number;
  total_gastos_efvo?: number;
  total_gastos_transf?: number;
  total_banco?: number;
  cerrado_por?: string;
}

export interface ArqueoDiario {
  fecha: string;
  // Ventas 100% Drugstore
  cant_tickets: number;
  ventas_efectivo_drugstore: number;
  ventas_transferencia_drugstore: number;
  total_ventas_drugstore: number;
  // Gastos y Retiros separados por origen
  gastos_caja_diaria: number;
  gastos_caja_general: number;
  gastos_transferencia: number;
  // Compras a Preventistas (Recepciones pagadas del día)
  compras_efectivo: number;
  compras_transferencia: number;
  // Arrastre entre días
  cambio_inicial: number;
  caja_general_anterior: number;
  saldo_digital_anterior: number;
  tiene_cierre_anterior: boolean;
  fecha_cierre_anterior?: string | null;
  // Totales base
  efectivo_esperado_cajon: number;
  caja_general_esperada: number;
  neto_digital_dia: number;
  saldo_digital_esperado: number;
  cierre_existente?: CierreDiario | null;
  // Aliases de compatibilidad
  ventas_efvo: number;
  ventas_efectivo?: number;
  ventas_transf: number;
  total_ventas: number;
  gastos_efvo: number;
  gastos_efectivo?: number;
  gastos_transf: number;
  gastos_total: number;
  efectivo_disponible_drugstore: number;
  efectivo_esperado: number;
  total_banco: number;
}
