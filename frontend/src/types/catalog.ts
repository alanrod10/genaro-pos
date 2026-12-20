export const CATEGORIAS_CANONICAS = [
  "Golosinas y Chocolates",
  "Galletitas y Alfajores",
  "Snacks y Salados",
  "Bebidas e Infusiones",
  "Bebidas con Alcohol",
  "Cigarrillos y Tabaquería",
  "Panadería y Fiambrería",
  "Almacén y Lácteos",
  "Librería y Regalería",
  "Higiene y Cuidado Personal",
  "Otros",
] as const;

export type CategoriaCanonica = (typeof CATEGORIAS_CANONICAS)[number];

export interface ProductoProveedor {
  id: number;
  producto_id?: number;
  proveedor: string;
  costo: number;
  costo_normal?: number;
  costo_promo?: number | null;
  nota?: string | null;
  fecha_actualizacion_costo?: string | null;
  es_principal?: boolean;
}

export interface ProductoProveedorInput {
  proveedor: string;
  costo?: number;
  costo_normal?: number;
  costo_promo?: number | null;
  nota?: string | null;
  activar?: boolean;
}

export interface ProductoProveedorUpdateInput {
  proveedor?: string;
  costo?: number;
  costo_normal?: number;
  costo_promo?: number | null;
  nota?: string | null;
  activar?: boolean;
}

export interface Producto {
  id_producto: number;
  nombre: string;
  categoria: string;
  proveedor: string;
  unidad: string;
  costo: number;
  costo_normal?: number;
  costo_promo?: number | null;
  margen_porcentaje: number;
  precio_venta: number;
  precio_dia?: number;
  precio_noche?: number;
  codigo_barras?: string;
  activo: boolean;
  fecha_act: string;
  fecha_costo_actualizado?: string | null;
  fecha_precio_actualizado?: string | null;
  controla_stock?: boolean | number;
  stock_actual?: number;
  stock_minimo?: number;
  fecha_stock_actualizado?: string | null;
  proveedores?: ProductoProveedor[];
}

export function esStockControlado(prod?: Pick<Producto, "controla_stock"> | null): boolean {
  if (!prod) return false;
  return prod.controla_stock === 1 || prod.controla_stock === true;
}

export interface ProductoInput {
  nombre: string;
  categoria: string;
  proveedor: string;
  unidad: string;
  costo?: number;
  costo_normal?: number;
  costo_promo?: number | null;
  precio_venta: number;
  activo?: boolean;
}

export interface ProductoDeleteResponse {
  id_producto: number;
  nombre: string;
  status: string;
  accion: "borrado_fisico" | "baja_logica" | string;
  eliminado_fisico: boolean;
  activo: boolean;
  tiene_ventas: boolean;
  mensaje: string;
}

export interface CatalogoResponse {
  total: number;
  productos: Producto[];
}

