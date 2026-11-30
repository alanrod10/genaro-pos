import React, { useMemo, useState, useRef, useEffect } from "react";
import {
  CATEGORIAS_CANONICAS,
  Producto,
  ProductoInput,
  ProductoProveedor,
} from "../types/catalog";
import { getApiClient } from "../services/api";
import {
  coincideBusquedaProducto,
  ordenarProductosPorBusqueda,
  renderHighlightedText,
} from "../utils/search";

export interface InfoAntiguedadFecha {
  tieneRegistro: boolean;
  etiqueta: string;
  fechaHoraExacta: string;
  dias: number | null;
  supera60Dias: boolean;
}

const MS_PER_DAY = 86_400_000;

export function parsearFechaUtc(fechaStr?: string | null): Date | null {
  if (!fechaStr || !String(fechaStr).trim()) return null;
  const s = String(fechaStr).trim();
  let normalized = s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    normalized = `${s}T00:00:00Z`;
  } else if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    normalized = `${s.replace(/\s+/, "T")}Z`;
  }
  const dt = new Date(normalized);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export function evaluarAntiguedadFecha(
  fechaStr?: string | null,
  nowMs: number = Date.now()
): InfoAntiguedadFecha {
  const dt = parsearFechaUtc(fechaStr);
  if (!dt) {
    return {
      tieneRegistro: false,
      etiqueta: "Sin registro",
      fechaHoraExacta: "Sin registro histórico",
      dias: null,
      supera60Dias: false,
    };
  }

  const dias = Math.floor((nowMs - dt.getTime()) / MS_PER_DAY);
  const supera60Dias = dias > 60;

  // Formateo en hora de Argentina (UTC-3) consistente con GenaroPOS
  const arMs = dt.getTime() - 3 * 60 * 60 * 1000;
  const arDt = new Date(arMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dd = pad(arDt.getUTCDate());
  const mm = pad(arDt.getUTCMonth() + 1);
  const yyyy = arDt.getUTCFullYear();
  const yy = String(yyyy).slice(-2);
  const hh = pad(arDt.getUTCHours());
  const min = pad(arDt.getUTCMinutes());

  return {
    tieneRegistro: true,
    etiqueta: `${dd}/${mm}/${yy}`,
    fechaHoraExacta: `${dd}/${mm}/${yyyy} ${hh}:${min}`,
    dias,
    supera60Dias,
  };
}

function ordenarProveedoresProducto(lista?: ProductoProveedor[]): ProductoProveedor[] {
  if (!Array.isArray(lista)) return [];
  const normTs = (ts?: string | null) =>
    ts ? String(ts).trim().replace("T", " ").replace(/Z$/i, "") : "";
  return [...lista].sort((a, b) => {
    const ca = Number(a.costo || 0);
    const cb = Number(b.costo || 0);
    if (Math.abs(ca - cb) > 1e-6) return ca - cb;
    const ta = normTs(a.fecha_actualizacion_costo);
    const tb = normTs(b.fecha_actualizacion_costo);
    if (Boolean(ta) !== Boolean(tb)) return ta ? -1 : 1;
    if (ta !== tb) return ta > tb ? -1 : 1;
    return Number(a.id || 0) - Number(b.id || 0);
  });
}

export function normalizarCategoriaCanonica(categoria?: string): string {
  const raw = (categoria || "").trim();
  if ((CATEGORIAS_CANONICAS as readonly string[]).includes(raw)) {
    return raw;
  }
  const lower = raw.toLowerCase();
  if (lower.includes("golosina") || lower.includes("chocolate") || lower.includes("caramelo") || lower.includes("chicle")) {
    return "Golosinas y Chocolates";
  }
  if (lower.includes("galletita") || lower.includes("alfajor") || lower.includes("oblea")) {
    return "Galletitas y Alfajores";
  }
  if (lower.includes("snack") || lower.includes("salado") || lower.includes("papas")) {
    return "Snacks y Salados";
  }
  if (lower.includes("alcohol") || lower.includes("cerveza") || lower.includes("vino") || lower.includes("fernet")) {
    return "Bebidas con Alcohol";
  }
  if (lower.includes("bebida") || lower.includes("gaseosa") || lower.includes("agua") || lower.includes("jugo") || lower.includes("infusi")) {
    return "Bebidas e Infusiones";
  }
  if (lower.includes("cigarr") || lower.includes("tabac") || lower.includes("encendedor")) {
    return "Cigarrillos y Tabaquería";
  }
  if (lower.includes("panad") || lower.includes("fiambr") || lower.includes("queso") || lower.includes("jamon")) {
    return "Panadería y Fiambrería";
  }
  if (lower.includes("almac") || lower.includes("lácteo") || lower.includes("lacteo") || lower.includes("leche") || lower.includes("yerba")) {
    return "Almacén y Lácteos";
  }
  if (lower.includes("librer") || lower.includes("regal") || lower.includes("servicio") || lower.includes("fotocopia") || lower.includes("impresi")) {
    return "Librería y Regalería";
  }
  if (lower.includes("higien") || lower.includes("cuidado") || lower.includes("limpieza") || lower.includes("perfum")) {
    return "Higiene y Cuidado Personal";
  }
  return "Otros";
}

interface ProductAdminProps {
  productos: Producto[];
  onRefresh: () => Promise<void>;
  onAddToast: (mensaje: string, tipo?: "info" | "success" | "warning" | "error") => void;
  isDemo: boolean;
}

export const ProductAdmin: React.FC<ProductAdminProps> = ({
  productos,
  onRefresh,
  onAddToast,
  isDemo,
}) => {
  // Filtros
  const [busqueda, setBusqueda] = useState<string>("");
  const [categoriaFiltro, setCategoriaFiltro] = useState<string>("TODAS");
  const [estadoFiltro, setEstadoFiltro] = useState<"TODOS" | "ACTIVOS" | "INACTIVOS">("TODOS");

  // Estado del modal de creación / edición / duplicación
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [editingProduct, setEditingProduct] = useState<Producto | null>(null);
  const [isDuplicating, setIsDuplicating] = useState<boolean>(false);
  const [focusSuppliersOnOpen, setFocusSuppliersOnOpen] = useState<boolean>(false);

  // Campos del formulario
  const [formNombre, setFormNombre] = useState<string>("");
  const [formCategoria, setFormCategoria] = useState<string>("Golosinas y Chocolates");
  const [formProveedor, setFormProveedor] = useState<string>("General");
  const [formUnidad, setFormUnidad] = useState<string>("Unidad");
  const [formCosto, setFormCosto] = useState<number>(0);
  const [formPrecio, setFormPrecio] = useState<number>(0);
  const [formActivo, setFormActivo] = useState<boolean>(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const savingRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const inputNombreRef = useRef<HTMLInputElement | null>(null);
  const comparadorSectionRef = useRef<HTMLDivElement | null>(null);
  const inputNewSupplierRef = useRef<HTMLInputElement | null>(null);

  // Estado del Comparador de Preventistas dentro del modal
  const [newSupProveedor, setNewSupProveedor] = useState<string>("");
  const [newSupCosto, setNewSupCosto] = useState<string>("");
  const [newSupNota, setNewSupNota] = useState<string>("");
  const [newSupActivar, setNewSupActivar] = useState<boolean>(false);
  const [editingSupId, setEditingSupId] = useState<number | null>(null);
  const [editSupCosto, setEditSupCosto] = useState<string>("");
  const [editSupNota, setEditSupNota] = useState<string>("");
  const [editSupActivar, setEditSupActivar] = useState<boolean>(false);
  const [supplierError, setSupplierError] = useState<string | null>(null);
  const [isSupplierBusy, setIsSupplierBusy] = useState<boolean>(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Focalizar campo Nombre o sección de preventistas al abrir el modal
  useEffect(() => {
    if (!isModalOpen) return;
    if (focusSuppliersOnOpen && comparadorSectionRef.current) {
      comparadorSectionRef.current.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      inputNewSupplierRef.current?.focus();
    } else if (inputNombreRef.current) {
      inputNombreRef.current.focus();
      if (isDuplicating || inputNombreRef.current.value) {
        inputNombreRef.current.select();
      }
    }
  }, [isModalOpen, isDuplicating, focusSuppliersOnOpen]);

  // Categorías presentes en los productos
  const categoriasUnicas = useMemo(() => {
    const setCat = new Set(productos.map((p) => p.categoria || "Otro"));
    return ["TODAS", ...Array.from(setCat).sort()];
  }, [productos]);

  // Proveedores existentes en todo el catálogo (principales + alternativos) para datalist
  const proveedoresExistentes = useMemo(() => {
    const mapNorm = new Map<string, string>();
    const defaults = ["Distribuidora Central", "Dulces del Norte", "Local", "General"];
    for (const d of defaults) {
      mapNorm.set(d.toLowerCase(), d);
    }
    for (const p of productos) {
      if (p.proveedor && p.proveedor.trim()) {
        mapNorm.set(p.proveedor.trim().toLowerCase(), p.proveedor.trim());
      }
      if (Array.isArray(p.proveedores)) {
        for (const s of p.proveedores) {
          if (s.proveedor && s.proveedor.trim()) {
            mapNorm.set(s.proveedor.trim().toLowerCase(), s.proveedor.trim());
          }
        }
      }
    }
    return Array.from(mapNorm.values()).sort((a, b) => a.localeCompare(b, "es"));
  }, [productos]);

  // Cotizaciones ordenadas del producto actualmente en edición
  const editingSuppliersSorted = useMemo(() => {
    return ordenarProveedoresProducto(editingProduct?.proveedores);
  }, [editingProduct]);

  const cheapestSupplierId = useMemo(() => {
    const firstPositive = editingSuppliersSorted.find((s) => Number(s.costo) > 0);
    return firstPositive ? firstPositive.id : null;
  }, [editingSuppliersSorted]);

  const activeSupplierId = useMemo(() => {
    const explicit = editingSuppliersSorted.find((s) => s.es_principal === true);
    if (explicit) return explicit.id;
    const provTarget = (editingProduct?.proveedor || "").trim().toLowerCase();
    if (provTarget) {
      const byName = editingSuppliersSorted.find(
        (s) => s.proveedor.trim().toLowerCase() === provTarget
      );
      if (byName) return byName.id;
    }
    return null;
  }, [editingSuppliersSorted, editingProduct]);

  const resetComparatorInputs = () => {
    setNewSupProveedor("");
    setNewSupCosto("");
    setNewSupNota("");
    setNewSupActivar(false);
    setEditingSupId(null);
    setEditSupCosto("");
    setEditSupNota("");
    setEditSupActivar(false);
    setSupplierError(null);
  };

  // Filtrado de productos
  const productosFiltrados = useMemo(() => {
    const q = busqueda.trim();
    const filtrados = productos.filter((p) => {
      // Filtro de estado
      if (estadoFiltro === "ACTIVOS" && p.activo === false) return false;
      if (estadoFiltro === "INACTIVOS" && p.activo !== false) return false;

      // Filtro de categoría
      if (categoriaFiltro !== "TODAS" && p.categoria !== categoriaFiltro) return false;

      // Filtro de búsqueda unificado (incluye proveedores alternativos)
      if (q) {
        return coincideBusquedaProducto(p, q);
      }
      return true;
    });

    return ordenarProductosPorBusqueda(filtrados, q);
  }, [productos, estadoFiltro, categoriaFiltro, busqueda]);

  // Abrir modal para nuevo producto
  const handleOpenCreate = () => {
    setEditingProduct(null);
    setIsDuplicating(false);
    setFocusSuppliersOnOpen(false);
    setFormNombre("");
    setFormCategoria("Golosinas y Chocolates");
    setFormProveedor("General");
    setFormUnidad("Unidad");
    setFormCosto(0);
    setFormPrecio(0);
    setFormActivo(true);
    setFormError(null);
    resetComparatorInputs();
    setIsModalOpen(true);
  };

  // Abrir modal para duplicar producto (Clonado Rápido)
  const handleOpenDuplicate = (prod: Producto) => {
    setEditingProduct(null);
    setIsDuplicating(true);
    setFocusSuppliersOnOpen(false);
    setFormNombre(`${prod.nombre} (Copia)`);
    setFormCategoria(normalizarCategoriaCanonica(prod.categoria));
    setFormProveedor(prod.proveedor || "General");
    setFormUnidad(prod.unidad || "Unidad");
    setFormCosto(prod.costo);
    setFormPrecio(prod.precio_venta ?? prod.precio_dia ?? 0);
    setFormActivo(prod.activo !== false);
    setFormError(null);
    resetComparatorInputs();
    setIsModalOpen(true);
  };

  // Abrir modal para editar producto (opcionalmente directo en Comparador de Preventistas)
  const handleOpenEdit = (prod: Producto, focusSuppliers: boolean = false) => {
    setEditingProduct(prod);
    setIsDuplicating(false);
    setFocusSuppliersOnOpen(focusSuppliers);
    setFormNombre(prod.nombre);
    setFormCategoria(normalizarCategoriaCanonica(prod.categoria));
    setFormProveedor(prod.proveedor);
    setFormUnidad(prod.unidad);
    setFormCosto(prod.costo);
    setFormPrecio(prod.precio_venta ?? prod.precio_dia ?? 0);
    setFormActivo(prod.activo !== false);
    setFormError(null);
    resetComparatorInputs();
    setIsModalOpen(true);
  };

  // Guardar formulario principal
  const handleSave = async (e?: React.FormEvent | React.MouseEvent) => {
    if (e) e.preventDefault();
    if (isSaving || savingRef.current) return;
    setFormError(null);

    const nomLimpio = formNombre.trim();
    if (!nomLimpio) {
      setFormError("El nombre del producto es obligatorio.");
      return;
    }

    if (formCosto < 0) {
      setFormError("El costo no puede ser un número negativo.");
      return;
    }

    if (formPrecio <= 0) {
      setFormError("El precio de venta debe ser un número mayor a cero.");
      return;
    }

    savingRef.current = true;
    setIsSaving(true);
    const api = getApiClient();

    const payload: ProductoInput = {
      nombre: nomLimpio,
      categoria: formCategoria.trim() || "Otro",
      proveedor: formProveedor.trim() || "General",
      unidad: formUnidad.trim() || "Unidad",
      costo: Math.round(formCosto),
      precio_venta: Math.round(formPrecio),
      activo: formActivo,
    };

    try {
      if (editingProduct) {
        // Modificación puntual por ID
        const res = await api.editarProducto(editingProduct.id_producto, payload);
        if (res.status === 200 && res.data) {
          await onRefresh();
          if (!mountedRef.current) return;
          onAddToast(`Producto "${res.data.nombre}" actualizado correctamente.`, "success");
          setIsModalOpen(false);
        } else {
          if (mountedRef.current) setFormError(res.error || "Error al actualizar el producto.");
        }
      } else {
        // Alta de producto nuevo
        const res = await api.crearProducto(payload);
        if (res.status === 201 && res.data) {
          await onRefresh();
          if (!mountedRef.current) return;
          onAddToast(`Producto "${res.data.nombre}" añadido al catálogo.`, "success");
          setIsModalOpen(false);
        } else {
          if (mountedRef.current) setFormError(res.error || "Error al crear el producto.");
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error inesperado al guardar.";
      if (mountedRef.current) setFormError(msg);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setIsSaving(false);
    }
  };

  // Agregar nueva cotización en el Comparador de Preventistas sin cerrar el modal
  const handleAddSupplier = async () => {
    if (!editingProduct || isSupplierBusy) return;
    setSupplierError(null);

    const prov = newSupProveedor.trim();
    if (!prov) {
      setSupplierError("Ingresá el nombre del preventista.");
      return;
    }
    const costoNum = Number(newSupCosto);
    if (newSupCosto.trim() === "" || Number.isNaN(costoNum) || costoNum < 0) {
      setSupplierError("Ingresá un costo válido mayor o igual a 0.");
      return;
    }

    setIsSupplierBusy(true);
    const api = getApiClient();
    try {
      const res = await api.agregarProveedorProducto(editingProduct.id_producto, {
        proveedor: prov,
        costo: costoNum,
        nota: newSupNota.trim() || null,
        activar: newSupActivar,
      });
      if ((res.status === 200 || res.status === 201) && res.data) {
        await onRefresh();
        if (!mountedRef.current) return;
        setEditingProduct(res.data);
        setFormProveedor(res.data.proveedor);
        setFormCosto(res.data.costo);
        setNewSupProveedor("");
        setNewSupCosto("");
        setNewSupNota("");
        setNewSupActivar(false);
        onAddToast(`Cotización de "${prov}" guardada.`, "success");
      } else {
        if (mountedRef.current) setSupplierError(res.error || "No se pudo agregar la cotización.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al guardar preventista.";
      if (mountedRef.current) setSupplierError(msg);
    } finally {
      if (mountedRef.current) setIsSupplierBusy(false);
    }
  };

  const handleStartEditSupplier = (sup: ProductoProveedor) => {
    setSupplierError(null);
    setEditingSupId(sup.id);
    setEditSupCosto(String(sup.costo));
    setEditSupNota(sup.nota || "");
    setEditSupActivar(false);
  };

  const handleSaveInlineSupplier = async (sup: ProductoProveedor) => {
    if (!editingProduct || isSupplierBusy) return;
    setSupplierError(null);

    const costoNum = Number(editSupCosto);
    if (editSupCosto.trim() === "" || Number.isNaN(costoNum) || costoNum < 0) {
      setSupplierError("El costo debe ser un número mayor o igual a 0.");
      return;
    }

    const isAlreadyActive = sup.id === activeSupplierId;
    setIsSupplierBusy(true);
    const api = getApiClient();
    try {
      const res = await api.actualizarProveedorProducto(editingProduct.id_producto, sup.id, {
        costo: costoNum,
        nota: editSupNota.trim() || null,
        activar: isAlreadyActive ? false : editSupActivar,
      });
      if (res.status === 200 && res.data) {
        await onRefresh();
        if (!mountedRef.current) return;
        setEditingProduct(res.data);
        setFormProveedor(res.data.proveedor);
        setFormCosto(res.data.costo);
        setEditingSupId(null);
        setEditSupActivar(false);
        onAddToast(`Preventista "${sup.proveedor}" actualizado.`, "success");
      } else {
        if (mountedRef.current) setSupplierError(res.error || "No se pudo actualizar la cotización.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al editar preventista.";
      if (mountedRef.current) setSupplierError(msg);
    } finally {
      if (mountedRef.current) setIsSupplierBusy(false);
    }
  };

  const handleActivateSupplier = async (sup: ProductoProveedor) => {
    if (!editingProduct || isSupplierBusy) return;
    setSupplierError(null);
    setIsSupplierBusy(true);
    const api = getApiClient();
    try {
      const res = await api.activarProveedorProducto(editingProduct.id_producto, sup.id);
      if (res.status === 200 && res.data) {
        await onRefresh();
        if (!mountedRef.current) return;
        setEditingProduct(res.data);
        setFormProveedor(res.data.proveedor);
        setFormCosto(res.data.costo);
        if (editingSupId === sup.id) {
          setEditingSupId(null);
          setEditSupActivar(false);
        }
        onAddToast(`Preventista "${sup.proveedor}" activado como actual.`, "success");
      } else {
        if (mountedRef.current) setSupplierError(res.error || "No se pudo activar el preventista.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al activar preventista.";
      if (mountedRef.current) setSupplierError(msg);
    } finally {
      if (mountedRef.current) setIsSupplierBusy(false);
    }
  };

  const handleDeleteSupplier = async (sup: ProductoProveedor) => {
    if (!editingProduct || isSupplierBusy) return;
    setSupplierError(null);
    setIsSupplierBusy(true);
    const api = getApiClient();
    try {
      const res = await api.eliminarProveedorProducto(editingProduct.id_producto, sup.id);
      if (res.status === 200 && res.data) {
        await onRefresh();
        if (!mountedRef.current) return;
        setEditingProduct(res.data);
        setFormProveedor(res.data.proveedor);
        setFormCosto(res.data.costo);
        if (editingSupId === sup.id) {
          setEditingSupId(null);
        }
        onAddToast(`Cotización de "${sup.proveedor}" eliminada.`, "info");
      } else {
        if (mountedRef.current) setSupplierError(res.error || "No se pudo eliminar la cotización.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al eliminar preventista.";
      if (mountedRef.current) setSupplierError(msg);
    } finally {
      if (mountedRef.current) setIsSupplierBusy(false);
    }
  };

  // Activar o desactivar producto rápidamente
  const handleToggleStatus = async (prod: Producto) => {
    const nuevoEstado = !prod.activo;
    const api = getApiClient();
    try {
      const res = await api.cambiarEstadoProducto(prod.id_producto, nuevoEstado);
      if (res.status === 200 && res.data) {
        await onRefresh();
        if (!mountedRef.current) return;
        onAddToast(
          `Producto "${prod.nombre}" ${nuevoEstado ? "activado" : "desactivado"}.`,
          "info"
        );
      } else {
        onAddToast(res.error || "Error al cambiar estado.", "error");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al cambiar estado.";
      onAddToast(msg, "error");
    }
  };

  // Eliminación inteligente (Smart Delete) con confirmación rápida
  const handleDelete = async (prod: Producto) => {
    const confirmado =
      typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(
            `¿Estás seguro de eliminar "${prod.nombre}"?\n\nSi tiene ventas registradas se desactivará (baja lógica); si no tiene ventas se borrará definitivamente.`
          )
        : true;

    if (!confirmado) return;

    const api = getApiClient();
    try {
      const res = await api.eliminarProducto(prod.id_producto);
      if (res.status === 200 && res.data) {
        await onRefresh();
        if (!mountedRef.current) return;
        onAddToast(
          res.data.mensaje ||
            (res.data.eliminado_fisico
              ? `Producto "${prod.nombre}" eliminado definitivamente.`
              : `Producto "${prod.nombre}" desactivado lógicamente (posee ventas).`),
          res.data.eliminado_fisico ? "success" : "info"
        );
      } else {
        onAddToast(res.error || "Error al eliminar el producto.", "error");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al eliminar el producto.";
      onAddToast(msg, "error");
    }
  };

  // Renderizado compacto de etiqueta de fecha de costo/precio con alerta > 60 días
  const renderEtiquetaFecha = (
    fechaStr: string | null | undefined,
    testId: string
  ) => {
    const info = evaluarAntiguedadFecha(fechaStr);
    if (!info.tieneRegistro) {
      return (
        <div
          className="mt-0.5 text-[11px] font-normal text-stone-400 dark:text-stone-500"
          title="Sin registro histórico"
          data-testid={testId}
        >
          Sin registro
        </div>
      );
    }
    if (info.supera60Dias) {
      return (
        <div
          className="mt-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400"
          title={`Más de 60 días sin actualizar (${info.fechaHoraExacta})`}
          data-testid={testId}
        >
          ⚠ {info.etiqueta}
        </div>
      );
    }
    return (
      <div
        className="mt-0.5 text-[11px] font-normal text-stone-500 dark:text-stone-400"
        title={`Última actualización: ${info.fechaHoraExacta}`}
        data-testid={testId}
      >
        {info.etiqueta}
      </div>
    );
  };

  // Margen estimado proyectado en modal
  const margenEstimado = useMemo(() => {
    if (formCosto <= 0) return 0;
    return Math.round(((formPrecio - formCosto) / formCosto) * 10000) / 100;
  }, [formCosto, formPrecio]);

  return (
    <div className="product-admin-container" data-testid="product-admin-container">
      {/* Aviso informativo en Modo Demo */}
      {isDemo && (
        <div className="admin-demo-banner" data-testid="admin-demo-banner">
          🧪 <strong>MODO DEMO:</strong> Podés crear, editar, activar y desactivar productos de prueba.
          Los cambios se guardan localmente en tu navegador y no alteran la base de datos real.
        </div>
      )}

      {/* Barra de Controles y Filtros */}
      <div className="admin-toolbar">
        <div className="admin-toolbar-left">
          <input
            type="search"
            className="admin-search-input"
            placeholder="🔍 Buscar por nombre o proveedor..."
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            data-testid="admin-search-input"
          />

          <select
            className="admin-filter-select"
            value={categoriaFiltro}
            onChange={(e) => setCategoriaFiltro(e.target.value)}
            data-testid="admin-category-filter"
          >
            {categoriasUnicas.map((cat) => (
              <option key={cat} value={cat}>
                {cat === "TODAS" ? "Todas las Categorías" : cat}
              </option>
            ))}
          </select>

          <select
            className="admin-filter-select"
            value={estadoFiltro}
            onChange={(e) => setEstadoFiltro(e.target.value as any)}
            data-testid="admin-status-filter"
          >
            <option value="TODOS">Todos los Estados</option>
            <option value="ACTIVOS">Solo Activos</option>
            <option value="INACTIVOS">Solo Inactivos</option>
          </select>
        </div>

        <div className="admin-toolbar-right">
          <button
            type="button"
            className="btn-create-product"
            onClick={handleOpenCreate}
            data-testid="btn-new-product"
          >
            ➕ Nuevo Producto
          </button>
        </div>
      </div>

      {/* Resumen de contadores */}
      <div className="admin-stats-bar">
        <span>Total: <strong>{productos.length}</strong></span>
        <span>Mostrando: <strong>{productosFiltrados.length}</strong></span>
        <span>Activos: <strong className="text-green">{productos.filter((p) => p.activo !== false).length}</strong></span>
        <span>Inactivos: <strong className="text-red">{productos.filter((p) => p.activo === false).length}</strong></span>
      </div>

      {/* Vista de Tabla para Pantallas Grandes */}
      <div className="admin-table-wrapper">
        <table className="admin-table" data-testid="admin-table">
          <thead>
            <tr>
              <th className="sticky left-0 z-20 w-[80px] min-w-[80px] max-w-[80px] bg-[#F5EFE7] dark:bg-[#1D2026]">
                ID
              </th>
              <th className="sticky left-[80px] z-20 min-w-[200px] max-w-[320px] bg-[#F5EFE7] dark:bg-[#1D2026] border-r border-[#E5D9CF] dark:border-[#3A3F48]">
                Producto
              </th>
              <th>Categoría</th>
              <th>Proveedor</th>
              <th>Unidad</th>
              <th className="th-number">Costo</th>
              <th className="th-number">Precio Venta</th>
              <th className="th-number">Margen</th>
              <th>Estado</th>
              <th className="th-actions">Acciones</th>
            </tr>
          </thead>
          <tbody>
            {productosFiltrados.length === 0 ? (
              <tr>
                <td colSpan={10} className="td-empty">
                  No se encontraron productos con los filtros seleccionados.
                </td>
              </tr>
            ) : (
              productosFiltrados.map((prod) => {
                const precio = prod.precio_venta ?? prod.precio_dia ?? 0;
                const margenPct =
                  prod.costo > 0
                    ? Math.round(((precio - prod.costo) / prod.costo) * 10000) / 100
                    : 0;

                return (
                  <tr
                    key={prod.id_producto}
                    className={`group ${prod.activo === false ? "row-inactive" : ""}`}
                    data-testid={`admin-row-${prod.id_producto}`}
                  >
                    <td
                      className={`td-id sticky left-0 z-10 w-[80px] min-w-[80px] max-w-[80px] ${
                        prod.activo === false
                          ? "bg-[#F5EEE7] dark:bg-[#22252B]"
                          : "bg-white dark:bg-[#25282E]"
                      } group-hover:bg-[#F9F5EF] dark:group-hover:bg-[#2E333C]`}
                    >
                      #{prod.id_producto}
                    </td>
                    <td
                      className={`td-name sticky left-[80px] z-10 min-w-[200px] max-w-[320px] ${
                        prod.activo === false
                          ? "bg-[#F5EEE7] dark:bg-[#22252B]"
                          : "bg-white dark:bg-[#25282E]"
                      } group-hover:bg-[#F9F5EF] dark:group-hover:bg-[#2E333C] border-r border-[#E5D9CF] dark:border-[#3A3F48]`}
                    >
                      <strong>
                        {busqueda.trim() ? (
                          <>
                            <span className="sr-only">{prod.nombre}</span>
                            <span aria-hidden="true">{renderHighlightedText(prod.nombre, busqueda)}</span>
                          </>
                        ) : (
                          prod.nombre
                        )}
                      </strong>
                    </td>
                    <td><span className="badge-cat">{prod.categoria}</span></td>
                    <td className="td-muted">
                      <div className="inline-flex items-center gap-1.5 flex-wrap">
                        <span>{prod.proveedor}</span>
                        {(prod.proveedores?.length ?? 0) > 1 && (
                          <button
                            type="button"
                            onClick={() => handleOpenEdit(prod, true)}
                            className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/35 hover:bg-amber-500/25 cursor-pointer transition-colors"
                            title={`Ver y comparar ${prod.proveedores!.length} preventistas`}
                            data-testid={`badge-extra-suppliers-${prod.id_producto}`}
                          >
                            +{prod.proveedores!.length - 1}
                          </button>
                        )}
                      </div>
                    </td>
                    <td>{prod.unidad}</td>
                    <td className="td-number">
                      <div>${prod.costo.toLocaleString("es-AR")}</div>
                      {renderEtiquetaFecha(prod.fecha_costo_actualizado, `costo-date-${prod.id_producto}`)}
                    </td>
                    <td className="td-number td-price">
                      <div>${precio.toLocaleString("es-AR")}</div>
                      {renderEtiquetaFecha(prod.fecha_precio_actualizado, `precio-date-${prod.id_producto}`)}
                    </td>
                    <td className="td-number">
                      <span className={`badge-margin ${margenPct >= 30 ? "margin-high" : "margin-low"}`}>
                        {margenPct > 0 ? `+${margenPct}%` : `${margenPct}%`}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`badge-status ${prod.activo !== false ? "status-active" : "status-inactive"}`}
                      >
                        {prod.activo !== false ? "Activo" : "Inactivo"}
                      </span>
                    </td>
                    <td className="td-actions">
                      <button
                        type="button"
                        className="btn-action-edit"
                        onClick={() => handleOpenEdit(prod)}
                        title="Modificar producto"
                        data-testid={`btn-edit-${prod.id_producto}`}
                      >
                        ✏️ Editar
                      </button>
                      <button
                        type="button"
                        className="btn-action-duplicate"
                        onClick={() => handleOpenDuplicate(prod)}
                        title="Duplicar producto (Clonado rápido)"
                        data-testid={`btn-duplicate-${prod.id_producto}`}
                      >
                        📋 Duplicar
                      </button>
                      <button
                        type="button"
                        className={`btn-action-status ${prod.activo !== false ? "btn-deactivate" : "btn-activate"}`}
                        onClick={() => handleToggleStatus(prod)}
                        title={prod.activo !== false ? "Desactivar de Caja" : "Activar en Caja"}
                        data-testid={`btn-toggle-status-${prod.id_producto}`}
                      >
                        {prod.activo !== false ? "Desactivar" : "Activar"}
                      </button>
                      <button
                        type="button"
                        className="btn-action-delete"
                        onClick={() => handleDelete(prod)}
                        title="Eliminar producto (Smart Delete)"
                        data-testid={`btn-delete-${prod.id_producto}`}
                      >
                        🗑️ Eliminar
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Vista de Tarjetas para Celulares */}
      <div className="admin-cards-grid" data-testid="admin-cards-grid">
        {productosFiltrados.length === 0 ? (
          <div className="empty-catalog-message">
            <p>No se encontraron productos con los filtros seleccionados.</p>
          </div>
        ) : (
          productosFiltrados.map((prod) => {
            const precio = prod.precio_venta ?? prod.precio_dia ?? 0;
            const margenPct =
              prod.costo > 0
                ? Math.round(((precio - prod.costo) / prod.costo) * 10000) / 100
                : 0;

            return (
              <div
                key={prod.id_producto}
                className={`admin-mobile-card ${prod.activo === false ? "card-inactive" : ""}`}
                data-testid={`admin-card-${prod.id_producto}`}
              >
                <div className="card-top-row">
                  <div className="card-title-group">
                    <span className="card-id">#{prod.id_producto}</span>
                    <h4 className="card-product-name">
                      {busqueda.trim() ? (
                        <>
                          <span className="sr-only">{prod.nombre}</span>
                          <span aria-hidden="true">{renderHighlightedText(prod.nombre, busqueda)}</span>
                        </>
                      ) : (
                        prod.nombre
                      )}
                    </h4>
                  </div>
                  <span
                    className={`badge-status ${prod.activo !== false ? "status-active" : "status-inactive"}`}
                  >
                    {prod.activo !== false ? "Activo" : "Inactivo"}
                  </span>
                </div>

                <div className="card-meta-row">
                  <span className="badge-cat">{prod.categoria}</span>
                  <span className="card-unit">{prod.unidad}</span>
                  <span className="card-prov inline-flex items-center gap-1">
                    {prod.proveedor}
                    {(prod.proveedores?.length ?? 0) > 1 && (
                      <button
                        type="button"
                        onClick={() => handleOpenEdit(prod, true)}
                        className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/35 cursor-pointer"
                        title={`Ver y comparar ${prod.proveedores!.length} preventistas`}
                        data-testid={`card-badge-extra-suppliers-${prod.id_producto}`}
                      >
                        +{prod.proveedores!.length - 1}
                      </button>
                    )}
                  </span>
                </div>

                <div className="card-financial-row">
                  <div className="financial-box">
                    <span className="box-label">Costo</span>
                    <span className="box-val">${prod.costo.toLocaleString("es-AR")}</span>
                    {renderEtiquetaFecha(prod.fecha_costo_actualizado, `card-costo-date-${prod.id_producto}`)}
                  </div>
                  <div className="financial-box highlight-price">
                    <span className="box-label">Precio Venta</span>
                    <span className="box-val">${precio.toLocaleString("es-AR")}</span>
                    {renderEtiquetaFecha(prod.fecha_precio_actualizado, `card-precio-date-${prod.id_producto}`)}
                  </div>
                  <div className="financial-box">
                    <span className="box-label">Margen</span>
                    <span className={`box-val ${margenPct >= 30 ? "text-green" : "text-amber"}`}>
                      {margenPct > 0 ? `+${margenPct}%` : `${margenPct}%`}
                    </span>
                  </div>
                </div>

                <div className="card-actions-row">
                  <button
                    type="button"
                    className="btn-card-edit"
                    onClick={() => handleOpenEdit(prod)}
                    data-testid={`btn-card-edit-${prod.id_producto}`}
                  >
                    ✏️ Editar
                  </button>
                  <button
                    type="button"
                    className="btn-card-duplicate"
                    onClick={() => handleOpenDuplicate(prod)}
                    data-testid={`btn-card-duplicate-${prod.id_producto}`}
                  >
                    📋 Duplicar
                  </button>
                  <button
                    type="button"
                    className={`btn-card-status ${prod.activo !== false ? "btn-deactivate" : "btn-activate"}`}
                    onClick={() => handleToggleStatus(prod)}
                    data-testid={`btn-card-status-${prod.id_producto}`}
                  >
                    {prod.activo !== false ? "Desactivar" : "Activar"}
                  </button>
                  <button
                    type="button"
                    className="btn-card-delete"
                    onClick={() => handleDelete(prod)}
                    data-testid={`btn-card-delete-${prod.id_producto}`}
                  >
                    🗑️ Eliminar
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Modal de Creación / Edición */}
      {isModalOpen && (
        <div className="modal-backdrop" data-testid="product-modal">
          <div className={`modal-card admin-form-card ${editingProduct ? "!max-w-[780px] w-full" : ""}`}>
            <div className="modal-header">
              <h3 className="modal-title">
                {editingProduct ? `Editar Producto #${editingProduct.id_producto}` : "Alta de Producto"}
              </h3>
              <button
                type="button"
                className="btn-modal-close"
                onClick={() => setIsModalOpen(false)}
                disabled={isSaving || isSupplierBusy}
                data-testid="btn-close-modal"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSave} className="admin-product-form" data-testid="admin-product-form">
              <div className="modal-body">
                {formError && (
                  <div className="alert-box-error" data-testid="form-error-banner">
                    ⚠️ {formError}
                  </div>
                )}

                {/* Nombre */}
                <div className="form-group">
                  <label htmlFor="prod-nombre">
                    Nombre del Producto: <span className="req">*</span>
                  </label>
                  <input
                    ref={inputNombreRef}
                    id="prod-nombre"
                    type="text"
                    required
                    autoFocus={!focusSuppliersOnOpen}
                    className="form-input"
                    placeholder="Ej: Gaseosa Coca Cola Original 500ml"
                    value={formNombre}
                    onChange={(e) => setFormNombre(e.target.value)}
                    data-testid="input-prod-nombre"
                  />
                  <small className="form-helper-text" data-testid="nombre-helper-text">
                    Estructura sugerida: <strong>[TIPO] + [MARCA] + [VARIEDAD/SABOR] + [CONTENIDO/PESO]</strong> (Ej: <em>Gaseosa Coca Cola Original 500ml</em>)
                  </small>
                </div>

                {/* Categoría y Proveedor */}
                <div className="form-row">
                  <div className="form-group flex-1">
                    <label htmlFor="prod-cat">Categoría:</label>
                    <select
                      id="prod-cat"
                      className="form-input"
                      value={formCategoria}
                      onChange={(e) => setFormCategoria(e.target.value)}
                      data-testid="input-prod-categoria"
                    >
                      {CATEGORIAS_CANONICAS.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-group flex-1">
                    <label htmlFor="prod-prov">Proveedor:</label>
                    <input
                      id="prod-prov"
                      type="text"
                      list="proveedores-list"
                      className="form-input"
                      value={formProveedor}
                      onChange={(e) => setFormProveedor(e.target.value)}
                      data-testid="input-prod-proveedor"
                    />
                    <datalist id="proveedores-list">
                      {proveedoresExistentes.map((prov) => (
                        <option key={prov} value={prov} />
                      ))}
                    </datalist>
                  </div>
                </div>

                {/* Unidad */}
                <div className="form-group">
                  <label htmlFor="prod-uni">Unidad de Venta:</label>
                  <select
                    id="prod-uni"
                    className="form-input"
                    value={formUnidad}
                    onChange={(e) => setFormUnidad(e.target.value)}
                    data-testid="input-prod-unidad"
                  >
                    <option value="Unidad">Unidad</option>
                    <option value="Kg">Kilogramo (Kg)</option>
                    <option value="100g">100 gramos (100g)</option>
                    <option value="Litro">Litro</option>
                    <option value="Hoja">Hoja</option>
                    <option value="Paquete">Paquete</option>
                  </select>
                </div>

                {/* Costo y Precio de Venta */}
                <div className="form-row">
                  <div className="form-group flex-1">
                    <label htmlFor="prod-costo">Costo ($):</label>
                    <input
                      id="prod-costo"
                      type="number"
                      min="0"
                      step="50"
                      className="form-input"
                      value={formCosto || ""}
                      onChange={(e) => setFormCosto(Number(e.target.value))}
                      data-testid="input-prod-costo"
                    />
                  </div>

                  <div className="form-group flex-1">
                    <label htmlFor="prod-precio">
                      Precio de Venta ($): <span className="req">*</span>
                    </label>
                    <input
                      id="prod-precio"
                      type="number"
                      min="1"
                      step="50"
                      required
                      className="form-input highlight-input"
                      value={formPrecio || ""}
                      onChange={(e) => setFormPrecio(Number(e.target.value))}
                      data-testid="input-prod-precio"
                    />
                  </div>
                </div>

                {/* Aviso de sincronización con preventista activo cuando hay 2 o más preventistas */}
                {editingProduct && editingSuppliersSorted.length >= 2 && (
                  <div
                    className="text-xs px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300"
                    data-testid="multi-supplier-sync-notice"
                  >
                    🔄 <strong>Proveedor activo:</strong> El Proveedor y el Costo principal reflejan al preventista marcado como <strong>Activo</strong> en el comparador.
                  </div>
                )}

                {/* Margen Proyectado en Tiempo Real */}
                <div className="margin-preview-banner" data-testid="margin-preview-banner">
                  <span>Margen Proyectado:</span>
                  <strong className={margenEstimado >= 30 ? "text-green" : "text-amber"}>
                    {margenEstimado > 0 ? `+${margenEstimado}%` : `${margenEstimado}%`}
                  </strong>
                  <span className="preview-diff">
                    Ganancia bruta: ${(formPrecio - formCosto).toLocaleString("es-AR")}
                  </span>
                </div>

                {/* Bloque Comparador de Preventistas (solo en edición de producto existente) */}
                {editingProduct && (
                  <div
                    ref={comparadorSectionRef}
                    className="mt-2 p-3.5 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF7F2]/70 dark:bg-[#1D2026]/80 space-y-3"
                    data-testid="supplier-comparator-section"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div>
                        <h4 className="text-sm font-bold text-[#292522] dark:text-[#F4F0EA]">
                          🏷️ Comparador de Preventistas
                        </h4>
                        <p
                          className="text-[11px] text-stone-500 dark:text-stone-400"
                          data-testid="supplier-comparator-subtitle"
                        >
                          Ordenado de menor a mayor costo. Elegí manualmente el proveedor activo; si no elegís ninguno, se usa el más reciente.
                        </p>
                      </div>
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-stone-200/80 dark:bg-stone-700/70 text-stone-700 dark:text-stone-200">
                        {editingSuppliersSorted.length} {editingSuppliersSorted.length === 1 ? "cotización" : "cotizaciones"}
                      </span>
                    </div>

                    {supplierError && (
                      <div className="alert-box-error text-xs py-1.5 px-2.5" data-testid="supplier-error-banner">
                        ⚠️ {supplierError}
                      </div>
                    )}

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse" data-testid="supplier-comparator-table">
                        <thead>
                          <tr className="border-b border-[#E5D9CF] dark:border-[#3A3F48] text-[11px] uppercase tracking-wide text-stone-500 dark:text-stone-400">
                            <th className="py-1.5 pr-2">Preventista</th>
                            <th className="py-1.5 px-2 text-right">Costo</th>
                            <th className="py-1.5 px-2 text-right">Margen</th>
                            <th className="py-1.5 px-2">Nota</th>
                            <th className="py-1.5 px-2">Últ. act.</th>
                            <th className="py-1.5 pl-2 text-right">Acciones</th>
                          </tr>
                        </thead>
                        <tbody>
                          {editingSuppliersSorted.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-3 text-center text-stone-500 dark:text-stone-400">
                                Sin cotizaciones cargadas. Agregá un preventista abajo.
                              </td>
                            </tr>
                          ) : (
                            editingSuppliersSorted.map((sup) => {
                              const isActive = sup.id === activeSupplierId;
                              const isCheapest = sup.id === cheapestSupplierId;
                              const isEditingRow = editingSupId === sup.id;
                              const costoEval = isEditingRow ? Number(editSupCosto) || 0 : Number(sup.costo || 0);
                              const margenLive =
                                costoEval > 0 && formPrecio > 0
                                  ? Math.round(((formPrecio - costoEval) / costoEval) * 10000) / 100
                                  : 0;
                              const infoFechaSup = evaluarAntiguedadFecha(sup.fecha_actualizacion_costo);

                              return (
                                <tr
                                  key={sup.id}
                                  className={`border-b border-[#E5D9CF]/60 dark:border-[#3A3F48]/60 ${
                                    isActive ? "bg-emerald-500/10" : ""
                                  }`}
                                  data-testid={`supplier-row-${sup.id}`}
                                >
                                  <td className="py-2 pr-2 font-semibold text-[#292522] dark:text-[#F4F0EA]">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span>{sup.proveedor}</span>
                                      {isActive && (
                                        <span
                                          className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white dark:bg-emerald-500 dark:text-stone-950"
                                          data-testid={`badge-active-${sup.id}`}
                                        >
                                          Activo
                                        </span>
                                      )}
                                      {isCheapest && (
                                        <span
                                          className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/35"
                                          title="Cotización con el menor costo mayor a $0 (informativo)"
                                          data-testid={`badge-cheapest-${sup.id}`}
                                        >
                                          Más barato
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td className="py-2 px-2 text-right font-mono font-semibold whitespace-nowrap">
                                    {isEditingRow ? (
                                      <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        className="form-input !py-1 !px-2 !h-7 w-24 text-right text-xs"
                                        value={editSupCosto}
                                        onChange={(e) => setEditSupCosto(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter") {
                                            e.preventDefault();
                                            handleSaveInlineSupplier(sup);
                                          }
                                        }}
                                        data-testid={`input-edit-supplier-costo-${sup.id}`}
                                      />
                                    ) : (
                                      `$${Number(sup.costo || 0).toLocaleString("es-AR")}`
                                    )}
                                  </td>
                                  <td
                                    className="py-2 px-2 text-right font-mono font-bold whitespace-nowrap"
                                    data-testid={`supplier-margin-${sup.id}`}
                                  >
                                    <span className={margenLive >= 30 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}>
                                      {margenLive > 0 ? `+${margenLive}%` : `${margenLive}%`}
                                    </span>
                                  </td>
                                  <td className="py-2 px-2 text-stone-600 dark:text-stone-300">
                                    {isEditingRow ? (
                                      <div className="space-y-1">
                                        <input
                                          type="text"
                                          className="form-input !py-1 !px-2 !h-7 w-full min-w-[110px] text-xs"
                                          placeholder="Nota opcional"
                                          value={editSupNota}
                                          onChange={(e) => setEditSupNota(e.target.value)}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              e.preventDefault();
                                              handleSaveInlineSupplier(sup);
                                            }
                                          }}
                                          data-testid={`input-edit-supplier-nota-${sup.id}`}
                                        />
                                        {!isActive && (
                                          <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-600 dark:text-stone-300 cursor-pointer select-none">
                                            <input
                                              type="checkbox"
                                              checked={editSupActivar}
                                              onChange={(e) => setEditSupActivar(e.target.checked)}
                                              disabled={isSupplierBusy}
                                              data-testid={`checkbox-edit-supplier-activar-${sup.id}`}
                                            />
                                            <span>Activar como actual</span>
                                          </label>
                                        )}
                                      </div>
                                    ) : (
                                      <span>{sup.nota || "—"}</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-2 whitespace-nowrap">
                                    {!infoFechaSup.tieneRegistro ? (
                                      <span
                                        className="text-[11px] text-stone-400 dark:text-stone-500"
                                        title="Sin registro histórico"
                                      >
                                        Sin registro
                                      </span>
                                    ) : infoFechaSup.supera60Dias ? (
                                      <span
                                        className="text-[11px] font-medium text-amber-600 dark:text-amber-400"
                                        title={`Más de 60 días sin actualizar (${infoFechaSup.fechaHoraExacta})`}
                                      >
                                        ⚠ {infoFechaSup.etiqueta}
                                      </span>
                                    ) : (
                                      <span
                                        className="text-[11px] text-stone-500 dark:text-stone-400"
                                        title={`Última actualización: ${infoFechaSup.fechaHoraExacta}`}
                                      >
                                        {infoFechaSup.etiqueta}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2 pl-2 text-right whitespace-nowrap">
                                    {isEditingRow ? (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={isSupplierBusy}
                                          onClick={() => handleSaveInlineSupplier(sup)}
                                          className="px-2 py-1 rounded text-[11px] font-bold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
                                          data-testid={`btn-save-supplier-${sup.id}`}
                                        >
                                          Guardar
                                        </button>
                                        <button
                                          type="button"
                                          disabled={isSupplierBusy}
                                          onClick={() => {
                                            setEditingSupId(null);
                                            setEditSupActivar(false);
                                          }}
                                          className="px-2 py-1 rounded text-[11px] font-semibold bg-stone-200 dark:bg-stone-700 text-stone-700 dark:text-stone-200 cursor-pointer"
                                          data-testid={`btn-cancel-supplier-${sup.id}`}
                                        >
                                          Cancelar
                                        </button>
                                      </div>
                                    ) : (
                                      <div className="inline-flex items-center gap-1">
                                        {!isActive && (
                                          <button
                                            type="button"
                                            disabled={isSupplierBusy}
                                            onClick={() => handleActivateSupplier(sup)}
                                            title="Activar este preventista como proveedor y costo vigente"
                                            className="px-2 py-1 rounded text-[11px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35 hover:bg-emerald-500/25 cursor-pointer"
                                            data-testid={`btn-activate-supplier-${sup.id}`}
                                          >
                                            Usar
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          disabled={isSupplierBusy}
                                          onClick={() => handleStartEditSupplier(sup)}
                                          title="Editar costo/nota"
                                          className="px-2 py-1 rounded text-[11px] font-semibold bg-stone-200/80 dark:bg-stone-700/80 hover:bg-stone-300 dark:hover:bg-stone-600 cursor-pointer"
                                          data-testid={`btn-edit-supplier-${sup.id}`}
                                        >
                                          ✏️
                                        </button>
                                        <button
                                          type="button"
                                          disabled={isSupplierBusy}
                                          onClick={() => handleDeleteSupplier(sup)}
                                          title="Eliminar cotización"
                                          className="px-2 py-1 rounded text-[11px] font-semibold bg-rose-500/15 text-rose-600 dark:text-rose-400 hover:bg-rose-500/25 cursor-pointer"
                                          data-testid={`btn-delete-supplier-${sup.id}`}
                                        >
                                          🗑️
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>

                    {/* Fila rápida al pie para cargar nuevas cotizaciones sin cerrar el modal */}
                    <div
                      className="space-y-2 pt-2 border-t border-[#E5D9CF] dark:border-[#3A3F48]"
                      data-testid="supplier-quick-add-row"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                        <input
                          ref={inputNewSupplierRef}
                          type="text"
                          list="proveedores-list"
                          className="form-input sm:col-span-4 !py-1.5 !px-2.5 !h-9 text-xs"
                          placeholder="Preventista (ej. Yaguar)"
                          value={newSupProveedor}
                          onChange={(e) => setNewSupProveedor(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleAddSupplier();
                            }
                          }}
                          disabled={isSupplierBusy}
                          data-testid="input-new-supplier-name"
                        />
                        <input
                          type="number"
                          min="0"
                          step="1"
                          className="form-input sm:col-span-2 !py-1.5 !px-2.5 !h-9 text-xs"
                          placeholder="Costo $"
                          value={newSupCosto}
                          onChange={(e) => setNewSupCosto(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleAddSupplier();
                            }
                          }}
                          disabled={isSupplierBusy}
                          data-testid="input-new-supplier-costo"
                        />
                        <input
                          type="text"
                          className="form-input sm:col-span-4 !py-1.5 !px-2.5 !h-9 text-xs"
                          placeholder="Nota opcional (ej. Pack x6, Promo)"
                          value={newSupNota}
                          onChange={(e) => setNewSupNota(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleAddSupplier();
                            }
                          }}
                          disabled={isSupplierBusy}
                          data-testid="input-new-supplier-nota"
                        />
                        <button
                          type="button"
                          onClick={handleAddSupplier}
                          disabled={isSupplierBusy}
                          className="sm:col-span-2 h-9 px-3 rounded-lg text-xs font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer transition-opacity whitespace-nowrap"
                          data-testid="btn-add-supplier"
                        >
                          {isSupplierBusy ? "..." : "+ Agregar"}
                        </button>
                      </div>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-600 dark:text-stone-300 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={newSupActivar}
                          onChange={(e) => setNewSupActivar(e.target.checked)}
                          disabled={isSupplierBusy}
                          data-testid="checkbox-new-supplier-activar"
                        />
                        <span>Activar como actual</span>
                      </label>
                    </div>
                  </div>
                )}

                {/* Estado Activo */}
                <div className="form-checkbox-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={formActivo}
                      onChange={(e) => setFormActivo(e.target.checked)}
                      data-testid="input-prod-activo"
                    />
                    <span>Producto activo (disponible para la venta en Caja)</span>
                  </label>
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn-cancel"
                  onClick={() => setIsModalOpen(false)}
                  disabled={isSaving || isSupplierBusy}
                  data-testid="btn-cancel-product"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="btn-confirm-save"
                  disabled={isSaving || isSupplierBusy}
                  onClick={handleSave}
                  data-testid="btn-save-product"
                >
                  {isSaving ? "Guardando..." : editingProduct ? "Actualizar Producto" : "Crear Producto"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
