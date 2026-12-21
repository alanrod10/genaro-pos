import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { esStockControlado, Producto } from "../types/catalog";
import {
  StockBulkConfigItemInput,
  StockItem,
  StockMovimiento,
  StockResumen,
} from "../types/stock";
import { getApiClient } from "../services/api";

interface StockAdminProps {
  productos: Producto[];
  onRefreshCatalog: () => Promise<void>;
  onAddToast: (mensaje: string, tipo?: "info" | "success" | "warning" | "error") => void;
  isDemo: boolean;
}

function formatNum(val: number): string {
  const n = Math.round(Number(val || 0) * 1000) / 1000;
  const clean = Object.is(n, -0) ? 0 : n;
  return clean.toLocaleString("es-AR", {
    minimumFractionDigits: Number.isInteger(clean) ? 0 : 1,
    maximumFractionDigits: 3,
  });
}

function formatMoney(val: number): string {
  const n = Math.round(Number(val || 0) * 100) / 100;
  return n.toLocaleString("es-AR", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

const TIPO_MOV_BADGE: Record<
  string,
  { label: string; className: string }
> = {
  stock_inicial: {
    label: "Stock inicial",
    className:
      "bg-[var(--accent-blue-soft)] text-[var(--accent-blue-text)] border border-solid border-[var(--accent-blue-border)]",
  },
  venta: {
    label: "Venta",
    className:
      "bg-[var(--accent-rose-soft)] text-[var(--accent-rose-text)] border border-solid border-[var(--accent-rose-border)]",
  },
  anulacion_venta: {
    label: "Anulación venta",
    className:
      "bg-[var(--accent-green-soft)] text-[var(--accent-green-text)] border border-solid border-[var(--accent-green-border)]",
  },
  recepcion: {
    label: "Recepción",
    className:
      "bg-[var(--accent-green-soft)] text-[var(--accent-green-text)] border border-solid border-[var(--accent-green-border)]",
  },
  eliminacion_recepcion: {
    label: "Baja recepción",
    className:
      "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border border-solid border-[var(--accent-amber-border)]",
  },
  conteo_fisico: {
    label: "Conteo físico",
    className:
      "bg-[var(--accent-blue-soft)] text-[var(--accent-blue-text)] border border-solid border-[var(--accent-blue-border)]",
  },
  ajuste_manual: {
    label: "Ajuste manual",
    className:
      "bg-[var(--accent-purple-soft)] text-[var(--accent-purple)] border border-solid border-[var(--accent-purple-border)]",
  },
  merma: {
    label: "Merma",
    className:
      "bg-[var(--accent-rose-soft)] text-[var(--accent-rose-text)] border border-solid border-[var(--accent-rose-border)]",
  },
};

function renderInBodyPortal(node: React.ReactNode): React.ReactPortal | null {
  if (typeof document === "undefined" || !document.body) return null;
  return createPortal(node, document.body);
}

export const StockAdmin: React.FC<StockAdminProps> = ({
  productos,
  onRefreshCatalog,
  onAddToast,
  isDemo,
}) => {
  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Datos principales
  const [items, setItems] = useState<StockItem[]>([]);
  const [resumen, setResumen] = useState<StockResumen>({
    total_controlados: 0,
    sin_stock_o_negativo: 0,
    bajo_minimo: 0,
    ok: 0,
    valorizado_total: 0,
  });
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Filtros de la vista principal
  const [busqueda, setBusqueda] = useState<string>("");
  const [categoriaFiltro, setCategoriaFiltro] = useState<string>("TODAS");
  const [proveedorFiltro, setProveedorFiltro] = useState<string>("TODOS");
  const [soloAlertas, setSoloAlertas] = useState<boolean>(false);

  // Edición rápida de stock mínimo inline
  const [editingMinId, setEditingMinId] = useState<number | null>(null);
  const [editingMinVal, setEditingMinVal] = useState<string>("");
  const [savingMinId, setSavingMinId] = useState<number | null>(null);

  // Modal + Elegir productos
  const [isPickerOpen, setIsPickerOpen] = useState<boolean>(false);
  const [pickerSearch, setPickerSearch] = useState<string>("");
  const [pickerCategoria, setPickerCategoria] = useState<string>("TODAS");
  const [pickerProveedor, setPickerProveedor] = useState<string>("TODOS");
  const [pickerSelected, setPickerSelected] = useState<
    Record<number, { stock_inicial: string; stock_minimo: string }>
  >({});
  const [isSavingPicker, setIsSavingPicker] = useState<boolean>(false);

  // Modal Conteo Físico
  const [conteoTarget, setConteoTarget] = useState<StockItem | null>(null);
  const [conteoValor, setConteoValor] = useState<string>("");
  const [conteoMotivo, setConteoMotivo] = useState<string>("");
  const [isSavingConteo, setIsSavingConteo] = useState<boolean>(false);

  // Modal Ajuste / Merma
  const [ajusteTarget, setAjusteTarget] = useState<StockItem | null>(null);
  const [ajusteModo, setAjusteModo] = useState<"ingreso" | "egreso" | "merma">("ingreso");
  const [ajusteCantidad, setAjusteCantidad] = useState<string>("");
  const [ajusteMotivo, setAjusteMotivo] = useState<string>("");
  const [isSavingAjuste, setIsSavingAjuste] = useState<boolean>(false);

  // Modal Kardex / Movimientos
  const [kardexTarget, setKardexTarget] = useState<StockItem | null>(null);
  const [kardexMovs, setKardexMovs] = useState<StockMovimiento[]>([]);
  const [kardexTotal, setKardexTotal] = useState<number>(0);
  const [isLoadingKardex, setIsLoadingKardex] = useState<boolean>(false);

  // Confirmación Dejar de controlar
  const [deactivateTarget, setDeactivateTarget] = useState<StockItem | null>(null);
  const [isDeactivating, setIsDeactivating] = useState<boolean>(false);

  const cargarStock = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const api = getApiClient();
      const res = await api.obtenerStock();
      if (!mountedRef.current) return;
      if (res.status === 200 && res.data) {
        setItems(res.data.items || []);
        setResumen(res.data.resumen);
      } else {
        setLoadError(res.error || "No se pudo consultar el listado de stock.");
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setLoadError(err instanceof Error ? err.message : "Error de red al consultar stock.");
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    cargarStock();
  }, [cargarStock, isDemo]);

  // Cierre universal con tecla Escape para cualquier modal abierto
  const hasOpenModal =
    isPickerOpen ||
    conteoTarget !== null ||
    ajusteTarget !== null ||
    kardexTarget !== null ||
    deactivateTarget !== null;

  useEffect(() => {
    if (!hasOpenModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (deactivateTarget && !isDeactivating) {
        setDeactivateTarget(null);
      } else if (kardexTarget) {
        setKardexTarget(null);
      } else if (ajusteTarget && !isSavingAjuste) {
        setAjusteTarget(null);
      } else if (conteoTarget && !isSavingConteo) {
        setConteoTarget(null);
      } else if (isPickerOpen && !isSavingPicker) {
        setIsPickerOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    hasOpenModal,
    isPickerOpen,
    isSavingPicker,
    conteoTarget,
    isSavingConteo,
    ajusteTarget,
    isSavingAjuste,
    kardexTarget,
    deactivateTarget,
    isDeactivating,
  ]);

  // Opciones dinámicas de filtros (desde controlados)
  const categoriasControladas = useMemo(() => {
    const s = new Set<string>();
    for (const it of items) if (it.categoria) s.add(it.categoria);
    return Array.from(s).sort((a, b) => a.localeCompare(b, "es"));
  }, [items]);

  const proveedoresControlados = useMemo(() => {
    const s = new Set<string>();
    for (const it of items) if (it.proveedor) s.add(it.proveedor);
    return Array.from(s).sort((a, b) => a.localeCompare(b, "es"));
  }, [items]);

  // Filtrado síncrono de la tabla operativa
  const itemsFiltrados = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    return items.filter((it) => {
      if (
        q &&
        !it.nombre.toLowerCase().includes(q) &&
        !it.categoria.toLowerCase().includes(q) &&
        !(it.proveedor || "").toLowerCase().includes(q)
      ) {
        return false;
      }
      if (categoriaFiltro !== "TODAS" && it.categoria !== categoriaFiltro) return false;
      if (proveedorFiltro !== "TODOS" && it.proveedor !== proveedorFiltro) return false;
      if (soloAlertas && it.estado_stock === "ok") return false;
      return true;
    });
  }, [items, busqueda, categoriaFiltro, proveedorFiltro, soloAlertas]);

  // Catálogo activo para el selector "+ Elegir productos"
  const catalogoActivo = useMemo(
    () =>
      productos
        .filter((p) => p.activo !== false)
        .sort((a, b) => a.nombre.localeCompare(b.nombre, "es")),
    [productos]
  );

  const pickerCategorias = useMemo(() => {
    const s = new Set<string>();
    for (const p of catalogoActivo) if (p.categoria) s.add(p.categoria);
    return Array.from(s).sort((a, b) => a.localeCompare(b, "es"));
  }, [catalogoActivo]);

  const pickerProveedores = useMemo(() => {
    const s = new Set<string>();
    for (const p of catalogoActivo) if (p.proveedor) s.add(p.proveedor);
    return Array.from(s).sort((a, b) => a.localeCompare(b, "es"));
  }, [catalogoActivo]);

  const itemsById = useMemo(() => {
    const m = new Map<number, StockItem>();
    for (const it of items) m.set(it.id_producto, it);
    return m;
  }, [items]);

  const controladosSet = useMemo(() => {
    const s = new Set<number>();
    for (const it of items) s.add(it.id_producto);
    for (const p of catalogoActivo) {
      if (esStockControlado(p)) s.add(p.id_producto);
    }
    return s;
  }, [items, catalogoActivo]);

  const pickerFiltrados = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return catalogoActivo.filter((p) => {
      if (
        q &&
        !p.nombre.toLowerCase().includes(q) &&
        !(p.proveedor || "").toLowerCase().includes(q) &&
        !(p.categoria || "").toLowerCase().includes(q) &&
        !String(p.id_producto).includes(q)
      ) {
        return false;
      }
      if (pickerCategoria !== "TODAS" && p.categoria !== pickerCategoria) return false;
      if (pickerProveedor !== "TODOS" && p.proveedor !== pickerProveedor) return false;
      return true;
    });
  }, [catalogoActivo, pickerSearch, pickerCategoria, pickerProveedor]);

  const getInitialDefaultsForProduct = useCallback(
    (prod: Producto) => {
      const liveItem = itemsById.get(prod.id_producto);
      return {
        stock_inicial: String(liveItem ? liveItem.stock_actual : prod.stock_actual ?? 0),
        stock_minimo: String(liveItem ? liveItem.stock_minimo : prod.stock_minimo ?? 0),
      };
    },
    [itemsById]
  );

  const handleOpenPicker = () => {
    setPickerSearch("");
    setPickerCategoria("TODAS");
    setPickerProveedor("TODOS");
    setPickerSelected({});
    setIsPickerOpen(true);
  };

  const togglePickerItem = (prod: Producto) => {
    setPickerSelected((prev) => {
      const next = { ...prev };
      if (next[prod.id_producto]) {
        delete next[prod.id_producto];
      } else {
        next[prod.id_producto] = getInitialDefaultsForProduct(prod);
      }
      return next;
    });
  };

  // Al editar directamente Stock inicial o Stock mínimo de una fila no marcada, se auto-selecciona
  const handlePickerFieldChange = (
    prod: Producto,
    field: "stock_inicial" | "stock_minimo",
    val: string
  ) => {
    setPickerSelected((prev) => {
      const base = prev[prod.id_producto] ?? getInitialDefaultsForProduct(prod);
      return {
        ...prev,
        [prod.id_producto]: {
          ...base,
          [field]: val,
        },
      };
    });
  };

  const allFilteredSelected = useMemo(
    () =>
      pickerFiltrados.length > 0 &&
      pickerFiltrados.every((p) => Boolean(pickerSelected[p.id_producto])),
    [pickerFiltrados, pickerSelected]
  );

  const handleToggleSeleccionarFiltrados = () => {
    if (pickerFiltrados.length === 0) return;
    setPickerSelected((prev) => {
      const next = { ...prev };
      if (allFilteredSelected) {
        for (const p of pickerFiltrados) {
          delete next[p.id_producto];
        }
      } else {
        for (const p of pickerFiltrados) {
          if (!next[p.id_producto]) {
            next[p.id_producto] = getInitialDefaultsForProduct(p);
          }
        }
      }
      return next;
    });
  };

  const handleGuardarPicker = async () => {
    const entries = Object.entries(pickerSelected);
    if (entries.length === 0) {
      onAddToast("Seleccioná al menos un producto para activar el control de stock.", "warning");
      return;
    }

    const bulkItems: StockBulkConfigItemInput[] = [];
    for (const [idStr, vals] of entries) {
      const pid = Number(idStr);
      const iniTrim = vals.stock_inicial.trim();
      const minTrim = vals.stock_minimo.trim();
      const iniNum = iniTrim === "" ? 0 : Number(iniTrim);
      const minNum = minTrim === "" ? 0 : Number(minTrim);
      if (!Number.isFinite(iniNum)) {
        onAddToast("El stock inicial debe ser un número válido.", "error");
        return;
      }
      if (!Number.isFinite(minNum) || minNum < 0) {
        onAddToast("El stock mínimo debe ser mayor o igual a cero.", "error");
        return;
      }
      bulkItems.push({
        producto_id: pid,
        controla_stock: 1,
        stock_inicial: iniNum,
        stock_minimo: minNum,
      });
    }

    setIsSavingPicker(true);
    try {
      const api = getApiClient();
      const res = await api.configurarStockMasivo(bulkItems);
      if (!mountedRef.current) return;
      if ((res.status === 200 || res.status === 201) && res.data) {
        setIsPickerOpen(false);
        await cargarStock();
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        onAddToast(
          res.data.mensaje || `Se configuraron ${res.data.actualizados} producto(s).`,
          "success"
        );
      } else {
        onAddToast(res.error || "No se pudo guardar la selección de stock.", "error");
      }
    } finally {
      if (mountedRef.current) setIsSavingPicker(false);
    }
  };

  // Guardar stock mínimo inline
  const handleSaveMinimo = async (item: StockItem) => {
    const val = Number(editingMinVal.trim() === "" ? 0 : editingMinVal);
    if (!Number.isFinite(val) || val < 0) {
      onAddToast("El stock mínimo debe ser un número >= 0.", "warning");
      return;
    }
    setSavingMinId(item.id_producto);
    try {
      const api = getApiClient();
      const res = await api.actualizarStockMinimo(item.id_producto, val);
      if (!mountedRef.current) return;
      if (res.status === 200 && res.data) {
        setEditingMinId(null);
        await cargarStock();
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        onAddToast(`Mínimo actualizado para ${item.nombre}.`, "success");
      } else {
        onAddToast(res.error || "Error al actualizar stock mínimo.", "error");
      }
    } finally {
      if (mountedRef.current) setSavingMinId(null);
    }
  };

  // Abrir y confirmar Conteo Físico
  const handleOpenConteo = (item: StockItem) => {
    setConteoTarget(item);
    setConteoValor(String(item.stock_actual));
    setConteoMotivo("");
  };

  const conteoDiffPreview = useMemo(() => {
    if (!conteoTarget) return null;
    const raw = conteoValor.trim();
    if (raw === "") return null;
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    const diff = Math.round((num - conteoTarget.stock_actual) * 1000) / 1000;
    return Object.is(diff, -0) ? 0 : diff;
  }, [conteoTarget, conteoValor]);

  const handleConfirmConteo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conteoTarget) return;
    const num = Number(conteoValor);
    if (conteoValor.trim() === "" || !Number.isFinite(num)) {
      onAddToast("Ingresá un stock físico válido.", "warning");
      return;
    }
    setIsSavingConteo(true);
    try {
      const api = getApiClient();
      const res = await api.registrarConteoFisico(conteoTarget.id_producto, {
        stock_fisico: num,
        motivo: conteoMotivo.trim() || undefined,
      });
      if (!mountedRef.current) return;
      if ((res.status === 200 || res.status === 201) && res.data) {
        const nombre = conteoTarget.nombre;
        setConteoTarget(null);
        await cargarStock();
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        onAddToast(`Conteo físico registrado para ${nombre}.`, "success");
      } else {
        onAddToast(res.error || "No se pudo registrar el conteo físico.", "error");
      }
    } finally {
      if (mountedRef.current) setIsSavingConteo(false);
    }
  };

  // Abrir y confirmar Ajuste / Merma
  const handleOpenAjuste = (item: StockItem) => {
    setAjusteTarget(item);
    setAjusteModo("ingreso");
    setAjusteCantidad("");
    setAjusteMotivo("");
  };

  const handleConfirmAjuste = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ajusteTarget) return;
    const qty = Math.abs(Number(ajusteCantidad));
    if (!Number.isFinite(qty) || qty <= 0) {
      onAddToast("La cantidad debe ser mayor a cero.", "warning");
      return;
    }
    const motivo = ajusteMotivo.trim();
    if (!motivo) {
      onAddToast("El motivo es obligatorio para registrar un ajuste o merma.", "warning");
      return;
    }
    const tipo: "ajuste_manual" | "merma" = ajusteModo === "merma" ? "merma" : "ajuste_manual";
    const cantidad_delta = ajusteModo === "ingreso" ? qty : -qty;

    setIsSavingAjuste(true);
    try {
      const api = getApiClient();
      const res = await api.registrarAjusteStock(ajusteTarget.id_producto, {
        cantidad_delta,
        tipo,
        motivo,
      });
      if (!mountedRef.current) return;
      if ((res.status === 200 || res.status === 201) && res.data) {
        const nombre = ajusteTarget.nombre;
        setAjusteTarget(null);
        await cargarStock();
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        onAddToast(`Movimiento de stock registrado para ${nombre}.`, "success");
      } else {
        onAddToast(res.error || "No se pudo registrar el ajuste.", "error");
      }
    } finally {
      if (mountedRef.current) setIsSavingAjuste(false);
    }
  };

  // Abrir Kardex / Movimientos
  const handleOpenKardex = async (item: StockItem) => {
    setKardexTarget(item);
    setKardexMovs([]);
    setKardexTotal(0);
    setIsLoadingKardex(true);
    try {
      const api = getApiClient();
      const res = await api.obtenerMovimientosStock(item.id_producto, 50, 0);
      if (!mountedRef.current) return;
      if (res.status === 200 && res.data) {
        setKardexMovs(res.data.movimientos || []);
        setKardexTotal(res.data.total || 0);
      } else {
        onAddToast(res.error || "No se pudo cargar el historial de movimientos.", "error");
      }
    } finally {
      if (mountedRef.current) setIsLoadingKardex(false);
    }
  };

  // Confirmar Dejar de controlar
  const handleConfirmDeactivate = async () => {
    if (!deactivateTarget) return;
    setIsDeactivating(true);
    try {
      const api = getApiClient();
      const res = await api.configurarStockMasivo([
        { producto_id: deactivateTarget.id_producto, controla_stock: 0 },
      ]);
      if (!mountedRef.current) return;
      if ((res.status === 200 || res.status === 201) && res.data) {
        const nom = deactivateTarget.nombre;
        setDeactivateTarget(null);
        await cargarStock();
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        onAddToast(
          `'${nom}' dejó de controlarse (se conservó su historial de movimientos).`,
          "info"
        );
      } else {
        onAddToast(res.error || "No se pudo desactivar el control de stock.", "error");
      }
    } finally {
      if (mountedRef.current) setIsDeactivating(false);
    }
  };

  const selectedCount = Object.keys(pickerSelected).length;

  return (
    <div className="space-y-4" data-testid="stock-admin-container">
      {/* 4 Tarjetas KPI */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3" data-testid="stock-kpi-grid">
        <div
          className="rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] p-3.5 shadow-sm"
          data-testid="kpi-stock-controlados"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
            Productos Controlados
          </div>
          <div className="mt-1 text-2xl font-extrabold tabular-nums text-[var(--text-primary)]">
            {resumen.total_controlados}
          </div>
        </div>

        <div
          className={`rounded-2xl border border-solid p-3.5 shadow-sm ${
            resumen.sin_stock_o_negativo > 0
              ? "border-[var(--accent-rose-border)] bg-[var(--accent-rose-soft)]"
              : "border-[var(--border-color)] bg-[var(--bg-card)]"
          }`}
          data-testid="kpi-stock-sin-stock"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
            Sin Stock / Negativo
          </div>
          <div
            className={`mt-1 text-2xl font-extrabold tabular-nums ${
              resumen.sin_stock_o_negativo > 0
                ? "text-[var(--accent-rose-text)]"
                : "text-[var(--text-primary)]"
            }`}
          >
            {resumen.sin_stock_o_negativo}
          </div>
        </div>

        <div
          className={`rounded-2xl border border-solid p-3.5 shadow-sm ${
            resumen.bajo_minimo > 0
              ? "border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)]"
              : "border-[var(--border-color)] bg-[var(--bg-card)]"
          }`}
          data-testid="kpi-stock-bajo-minimo"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
            Bajo Mínimo
          </div>
          <div
            className={`mt-1 text-2xl font-extrabold tabular-nums ${
              resumen.bajo_minimo > 0
                ? "text-[var(--accent-amber-text)]"
                : "text-[var(--text-primary)]"
            }`}
          >
            {resumen.bajo_minimo}
          </div>
        </div>

        <div
          className="rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] p-3.5 shadow-sm"
          data-testid="kpi-stock-valorizado"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
            Capital Valorizado
          </div>
          <div className="mt-1 text-2xl font-extrabold tabular-nums text-[var(--accent-green-text)]">
            ${formatMoney(resumen.valorizado_total)}
          </div>
        </div>
      </div>

      {/* Barra de herramientas y filtros */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 p-3 rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-secondary)]">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <div className="relative min-w-[200px] flex-1 max-w-[300px]">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs opacity-70">
              🔍
            </span>
            <input
              type="text"
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Buscar producto controlado..."
              className="w-full pl-8 pr-7 py-1.5 rounded-xl text-xs border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              data-testid="stock-search-input"
            />
            {busqueda && (
              <button
                type="button"
                onClick={() => setBusqueda("")}
                aria-label="Limpiar búsqueda de stock"
                className="absolute right-2 top-1/2 -translate-y-1/2 px-1 rounded bg-transparent border-0 text-xs font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                ×
              </button>
            )}
          </div>

          <select
            value={categoriaFiltro}
            onChange={(e) => setCategoriaFiltro(e.target.value)}
            className="px-2.5 py-1.5 rounded-xl text-xs border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] cursor-pointer"
            data-testid="stock-filter-categoria"
          >
            <option value="TODAS">Todas las categorías</option>
            {categoriasControladas.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>

          <select
            value={proveedorFiltro}
            onChange={(e) => setProveedorFiltro(e.target.value)}
            className="px-2.5 py-1.5 rounded-xl text-xs border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] cursor-pointer"
            data-testid="stock-filter-proveedor"
          >
            <option value="TODOS">Todos los preventistas</option>
            {proveedoresControlados.map((prov) => (
              <option key={prov} value={prov}>
                {prov}
              </option>
            ))}
          </select>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-xs font-medium cursor-pointer select-none text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={soloAlertas}
              onChange={(e) => setSoloAlertas(e.target.checked)}
              className="accent-[var(--terracotta)] cursor-pointer"
              data-testid="stock-toggle-alertas"
            />
            <span>Solo alertas (Sin stock / Bajo mínimo)</span>
          </label>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleOpenPicker}
            className="px-3.5 py-2 rounded-xl text-xs font-bold border border-solid border-transparent bg-[var(--terracotta)] text-white hover:opacity-95 transition-opacity cursor-pointer shadow-sm"
            data-testid="btn-stock-elegir-productos"
          >
            + Elegir productos
          </button>
          <button
            type="button"
            onClick={() => cargarStock()}
            disabled={isLoading}
            className="px-3 py-2 rounded-xl text-xs font-semibold border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--terracotta-border)] transition-colors cursor-pointer disabled:opacity-60"
            data-testid="btn-stock-refrescar"
          >
            🔄 Refrescar
          </button>
        </div>
      </div>

      {loadError && (
        <div
          className="p-3 rounded-xl border border-solid border-[var(--accent-rose-border)] bg-[var(--accent-rose-soft)] text-xs text-[var(--accent-rose-text)]"
          data-testid="stock-error-banner"
        >
          ⚠️ {loadError}
        </div>
      )}

      {/* Tabla operativa de productos controlados */}
      <div className="rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] overflow-x-auto shadow-sm">
        {isLoading && items.length === 0 ? (
          <div className="p-8 text-center text-xs text-[var(--text-secondary)]">
            Cargando stock controlado...
          </div>
        ) : itemsFiltrados.length === 0 ? (
          <div className="p-8 text-center space-y-2" data-testid="stock-empty-state">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              {items.length === 0
                ? "Todavía no elegiste productos para controlar stock."
                : "No hay productos controlados que coincidan con los filtros."}
            </div>
            <div className="text-xs text-[var(--text-secondary)]">
              {items.length === 0
                ? "Usá '+ Elegir productos' para activar el control selectivo solo en los artículos que quieras seguir."
                : "Probá limpiando la búsqueda o desactivando el filtro de alertas."}
            </div>
          </div>
        ) : (
          <table className="w-full text-left border-collapse text-xs" data-testid="stock-table">
            <thead>
              <tr className="border-b border-solid border-[var(--border-color)] bg-[var(--bg-table-head)] text-[11px] uppercase tracking-wider text-[var(--text-secondary)]">
                <th className="py-3 px-3.5 font-bold text-left">Producto</th>
                <th className="py-3 px-3 font-bold text-left">Preventista</th>
                <th className="py-3 px-3 font-bold text-center">Stock Actual</th>
                <th className="py-3 px-3 font-bold text-center">Stock Mínimo</th>
                <th className="py-3 px-3 font-bold text-right">Valorizado ($)</th>
                <th className="py-3 px-3.5 font-bold text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {itemsFiltrados.map((item) => {
                const isZeroOrNegative =
                  item.stock_actual <= 0 || item.estado_stock === "sin_stock";
                const isLow =
                  !isZeroOrNegative &&
                  (item.stock_actual <= item.stock_minimo || item.estado_stock === "bajo");

                const badgeClass = isZeroOrNegative
                  ? "bg-[var(--accent-rose-soft)] text-[var(--accent-rose-text)] border-[var(--accent-rose-border)]"
                  : isLow
                  ? "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border-[var(--accent-amber-border)]"
                  : "bg-[var(--accent-green-soft)] text-[var(--accent-green-text)] border-[var(--accent-green-border)]";

                const isEditingMin = editingMinId === item.id_producto;

                return (
                  <tr
                    key={item.id_producto}
                    className="border-b border-solid border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-row-hover)] transition-colors"
                    data-testid={`stock-row-${item.id_producto}`}
                  >
                    {/* PRODUCTO + CATEGORÍA */}
                    <td className="py-3 px-3.5 align-middle">
                      <div className="font-bold text-[13px] text-[var(--text-primary)] leading-snug">
                        {item.nombre}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium tabular-nums text-[var(--text-muted)]">
                          #{item.id_producto}
                        </span>
                        {item.categoria && (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border border-solid border-[var(--accent-blue-border)] bg-[var(--accent-blue-soft)] text-[var(--accent-blue-text)]">
                            {item.categoria}
                          </span>
                        )}
                      </div>
                    </td>

                    {/* PREVENTISTA */}
                    <td className="py-3 px-3 align-middle">
                      {item.proveedor ? (
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border border-solid border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]">
                          {item.proveedor}
                        </span>
                      ) : (
                        <span className="text-[11px] text-[var(--text-muted)]">—</span>
                      )}
                    </td>

                    {/* STOCK ACTUAL */}
                    <td className="py-3 px-3 align-middle text-center tabular-nums">
                      <span
                        className={`inline-flex items-center justify-center min-w-[2.5rem] px-3 py-1 rounded-full text-xs font-extrabold text-center tabular-nums border border-solid ${badgeClass}`}
                        data-testid={`stock-actual-badge-${item.id_producto}`}
                      >
                        {formatNum(item.stock_actual)}
                      </span>
                    </td>

                    {/* STOCK MÍNIMO */}
                    <td className="py-3 px-3 align-middle text-center tabular-nums">
                      {isEditingMin ? (
                        <div className="inline-flex items-center justify-center gap-1">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={editingMinVal}
                            onChange={(e) => setEditingMinVal(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleSaveMinimo(item);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                setEditingMinId(null);
                              }
                            }}
                            className="w-16 px-2 py-1 text-center tabular-nums rounded-lg border border-solid border-[var(--terracotta)] bg-[var(--bg-input)] text-[var(--text-primary)] text-xs font-semibold"
                            data-testid={`input-minimo-${item.id_producto}`}
                          />
                          <button
                            type="button"
                            disabled={savingMinId === item.id_producto}
                            onClick={() => handleSaveMinimo(item)}
                            title="Guardar mínimo"
                            className="px-2 py-1 rounded-lg border border-solid border-transparent bg-[var(--accent-green)] text-white text-[11px] font-bold cursor-pointer disabled:opacity-60"
                            data-testid={`btn-save-minimo-${item.id_producto}`}
                          >
                            ✓
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingMinId(null)}
                            title="Cancelar edición"
                            className="px-2 py-1 rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] text-[11px] font-semibold cursor-pointer"
                          >
                            ✕
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMinId(item.id_producto);
                            setEditingMinVal(String(item.stock_minimo));
                          }}
                          title="Editar stock mínimo"
                          className="inline-flex items-center justify-center gap-1.5 min-w-[3.25rem] px-2.5 py-1 rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--terracotta-border)] hover:bg-[var(--bg-interactive)] transition-colors cursor-pointer text-xs font-semibold tabular-nums"
                          data-testid={`btn-edit-minimo-${item.id_producto}`}
                        >
                          <span>{formatNum(item.stock_minimo)}</span>
                          <span className="text-[10px] text-[var(--text-muted)]">✎</span>
                        </button>
                      )}
                    </td>

                    {/* VALORIZADO ($) */}
                    <td className="py-3 px-3 align-middle text-right tabular-nums font-bold text-[13px] text-[var(--text-primary)]">
                      ${formatMoney(item.valorizado)}
                    </td>

                    {/* ACCIONES */}
                    <td className="py-3 px-3.5 align-middle text-right">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenConteo(item)}
                          className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--accent-blue)] hover:bg-[var(--accent-blue-soft)] text-[11px] font-semibold transition-colors cursor-pointer"
                          data-testid={`btn-stock-conteo-${item.id_producto}`}
                        >
                          📋 Conteo
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenAjuste(item)}
                          className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--accent-purple)] hover:bg-[var(--accent-purple-soft)] text-[11px] font-semibold transition-colors cursor-pointer"
                          data-testid={`btn-stock-ajuste-${item.id_producto}`}
                        >
                          ± Ajuste
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenKardex(item)}
                          className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--terracotta-border)] hover:bg-[var(--terracotta-soft)] text-[11px] font-semibold transition-colors cursor-pointer"
                          data-testid={`btn-stock-movs-${item.id_producto}`}
                        >
                          📜 Movimientos
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeactivateTarget(item)}
                          title="Dejar de controlar este producto (mantiene el historial)"
                          className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-color)] bg-transparent text-[var(--text-secondary)] hover:text-[var(--accent-rose-text)] hover:border-[var(--accent-rose-border)] hover:bg-[var(--accent-rose-soft)] text-[11px] font-medium transition-colors cursor-pointer"
                          data-testid={`btn-stock-desactivar-${item.id_producto}`}
                        >
                          Dejar de controlar
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* ================================================================ */}
      {/* MODAL EN PORTAL: + ELEGIR PRODUCTOS                              */}
      {/* ================================================================ */}
      {isPickerOpen &&
        renderInBodyPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isSavingPicker) {
                setIsPickerOpen(false);
              }
            }}
            data-testid="stock-picker-modal"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="stock-picker-modal-title"
              className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden"
            >
              {/* 1. Cabecera fija */}
              <div className="shrink-0 flex items-start justify-between gap-3 px-5 py-3.5 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)]">
                <div>
                  <h3
                    id="stock-picker-modal-title"
                    className="text-base font-extrabold text-[var(--text-primary)]"
                  >
                    📦 Elegir Productos para Control de Stock
                  </h3>
                  <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                    Seleccioná los productos del catálogo que deseás controlar. Podés definir su stock inicial y mínimo.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => !isSavingPicker && setIsPickerOpen(false)}
                  aria-label="Cerrar selector de productos"
                  className="shrink-0 w-8 h-8 inline-flex items-center justify-center rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-base font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--terracotta-border)] transition-colors cursor-pointer"
                  data-testid="btn-picker-close"
                >
                  ×
                </button>
              </div>

              {/* 2. Barra de filtros y selección masiva */}
              <div className="shrink-0 px-5 pt-3 pb-2.5 bg-[var(--bg-card)] flex flex-wrap items-center gap-2.5">
                <div className="relative flex-1 min-w-[200px]">
                  <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs opacity-75">
                    🔍
                  </span>
                  <input
                    type="text"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    placeholder="Buscar por nombre o preventista..."
                    className="w-full pl-8 pr-8 py-2 rounded-xl text-xs border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                    data-testid="picker-search-input"
                  />
                  {pickerSearch && (
                    <button
                      type="button"
                      onClick={() => setPickerSearch("")}
                      aria-label="Limpiar búsqueda del selector"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 w-5 h-5 inline-flex items-center justify-center rounded-full border-0 bg-[var(--bg-interactive)] text-xs font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      data-testid="btn-picker-clear-search"
                    >
                      ×
                    </button>
                  )}
                </div>

                <select
                  value={pickerCategoria}
                  onChange={(e) => setPickerCategoria(e.target.value)}
                  className="px-3 py-2 rounded-xl text-xs font-medium border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] cursor-pointer"
                  data-testid="picker-filter-categoria"
                >
                  <option value="TODAS">Todas las categorías</option>
                  {pickerCategorias.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>

                <select
                  value={pickerProveedor}
                  onChange={(e) => setPickerProveedor(e.target.value)}
                  className="px-3 py-2 rounded-xl text-xs font-medium border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] cursor-pointer"
                  data-testid="picker-filter-proveedor"
                >
                  <option value="TODOS">Todos los preventistas</option>
                  {pickerProveedores.map((prov) => (
                    <option key={prov} value={prov}>
                      {prov}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  disabled={pickerFiltrados.length === 0}
                  onClick={handleToggleSeleccionarFiltrados}
                  className={`px-3.5 py-2 rounded-xl text-xs font-bold border border-solid transition-colors cursor-pointer disabled:opacity-50 ${
                    allFilteredSelected
                      ? "border-[var(--border-strong)] bg-[var(--bg-interactive)] text-[var(--text-primary)] hover:border-[var(--terracotta-border)]"
                      : "border-[var(--terracotta)] bg-[var(--terracotta-soft)] text-[var(--terracotta)] hover:bg-[var(--terracotta)] hover:text-white"
                  }`}
                  data-testid="btn-picker-seleccionar-filtrados"
                >
                  {allFilteredSelected
                    ? "Deseleccionar filtrados"
                    : `✓ Seleccionar filtrados (${pickerFiltrados.length})`}
                </button>
              </div>

              {/* 3. Fila de chips rápidos de categoría sincronizados bidireccionalmente */}
              <div
                className="shrink-0 px-5 pb-3 border-b border-solid border-[var(--border-color)] flex items-center gap-1.5 overflow-x-auto"
                data-testid="picker-category-chips"
              >
                <button
                  type="button"
                  onClick={() => setPickerCategoria("TODAS")}
                  className={`shrink-0 px-3 py-1 rounded-full text-[11px] font-bold border border-solid transition-colors cursor-pointer ${
                    pickerCategoria === "TODAS"
                      ? "bg-[var(--terracotta)] text-white border-[var(--terracotta)] shadow-xs"
                      : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-color)] hover:border-[var(--terracotta-border)] hover:text-[var(--text-primary)]"
                  }`}
                  data-testid="picker-chip-categoria-TODAS"
                >
                  Todos
                </button>
                {pickerCategorias.map((cat) => {
                  const active = pickerCategoria === cat;
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setPickerCategoria(cat)}
                      className={`shrink-0 px-3 py-1 rounded-full text-[11px] font-semibold border border-solid transition-colors cursor-pointer ${
                        active
                          ? "bg-[var(--terracotta)] text-white border-[var(--terracotta)] shadow-xs"
                          : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-color)] hover:border-[var(--terracotta-border)] hover:text-[var(--text-primary)]"
                      }`}
                      data-testid={`picker-chip-categoria-${cat}`}
                    >
                      {cat}
                    </button>
                  );
                })}
              </div>

              {/* 4. Lista tabular con encabezado sticky */}
              <div className="flex-1 min-h-0 overflow-y-auto overflow-x-auto">
                <table
                  className="w-full text-left border-collapse text-xs"
                  data-testid="picker-table"
                >
                  <thead className="sticky top-0 z-10 bg-[var(--bg-table-head)] shadow-xs">
                    <tr className="border-b border-solid border-[var(--border-color)] text-[11px] uppercase tracking-wider text-[var(--text-secondary)]">
                      <th className="py-2.5 px-4 font-bold text-left">Producto</th>
                      <th className="py-2.5 px-3 font-bold text-left">Categoría / Preventista</th>
                      <th className="py-2.5 px-3 font-bold text-right w-32">Stock Inicial</th>
                      <th className="py-2.5 px-4 font-bold text-right w-32">Stock Mínimo</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pickerFiltrados.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className="py-10 px-4 text-center text-xs text-[var(--text-secondary)]"
                        >
                          No se encontraron productos para los filtros seleccionados.
                        </td>
                      </tr>
                    ) : (
                      pickerFiltrados.map((prod) => {
                        const selData = pickerSelected[prod.id_producto];
                        const isChecked = Boolean(selData);
                        const yaControlado = controladosSet.has(prod.id_producto);
                        const defaults = getInitialDefaultsForProduct(prod);

                        return (
                          <tr
                            key={prod.id_producto}
                            className={`border-b border-solid border-[var(--border-subtle)] last:border-b-0 transition-colors ${
                              isChecked
                                ? "bg-[var(--terracotta-soft)]"
                                : "hover:bg-[var(--bg-row-hover)]"
                            }`}
                            data-testid={`picker-item-${prod.id_producto}`}
                          >
                            {/* Col 1: PRODUCTO */}
                            <td className="py-2.5 px-4 align-middle">
                              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => togglePickerItem(prod)}
                                  className="mt-0.5 w-4 h-4 accent-[var(--terracotta)] cursor-pointer shrink-0"
                                  data-testid={`picker-chk-${prod.id_producto}`}
                                />
                                <div className="min-w-0">
                                  <div className="font-bold text-[13px] text-[var(--text-primary)] flex flex-wrap items-center gap-1.5 leading-snug">
                                    <span>{prod.nombre}</span>
                                    {yaControlado && (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold border border-solid border-[var(--accent-green-border)] bg-[var(--accent-green-soft)] text-[var(--accent-green-text)]">
                                        Ya controlado
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 text-[11px] font-medium tabular-nums text-[var(--text-muted)]">
                                    #{prod.id_producto}
                                  </div>
                                </div>
                              </label>
                            </td>

                            {/* Col 2: CATEGORÍA / PREVENTISTA */}
                            <td className="py-2.5 px-3 align-middle">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {prod.categoria && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border border-solid border-[var(--accent-blue-border)] bg-[var(--accent-blue-soft)] text-[var(--accent-blue-text)]">
                                    {prod.categoria}
                                  </span>
                                )}
                                {prod.proveedor && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border border-solid border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]">
                                    {prod.proveedor}
                                  </span>
                                )}
                              </div>
                            </td>

                            {/* Col 3: STOCK INICIAL */}
                            <td className="py-2.5 px-3 align-middle text-right">
                              <input
                                type="number"
                                step="any"
                                aria-label={`Stock inicial de ${prod.nombre}`}
                                value={isChecked ? selData.stock_inicial : ""}
                                placeholder={defaults.stock_inicial}
                                onChange={(e) =>
                                  handlePickerFieldChange(prod, "stock_inicial", e.target.value)
                                }
                                className={`w-24 px-2.5 py-1.5 rounded-lg text-xs text-right tabular-nums border border-solid bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] ${
                                  isChecked
                                    ? "border-[var(--terracotta-border)] font-semibold"
                                    : "border-[var(--border-color)]"
                                }`}
                                data-testid={`picker-ini-${prod.id_producto}`}
                              />
                            </td>

                            {/* Col 4: STOCK MÍNIMO */}
                            <td className="py-2.5 px-4 align-middle text-right">
                              <input
                                type="number"
                                min={0}
                                step="any"
                                aria-label={`Stock mínimo de ${prod.nombre}`}
                                value={isChecked ? selData.stock_minimo : ""}
                                placeholder={defaults.stock_minimo}
                                onChange={(e) =>
                                  handlePickerFieldChange(prod, "stock_minimo", e.target.value)
                                }
                                className={`w-24 px-2.5 py-1.5 rounded-lg text-xs text-right tabular-nums border border-solid bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] ${
                                  isChecked
                                    ? "border-[var(--terracotta-border)] font-semibold"
                                    : "border-[var(--border-color)]"
                                }`}
                                data-testid={`picker-min-${prod.id_producto}`}
                              />
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* 5. Pie fijo del modal */}
              <div className="shrink-0 px-5 py-3.5 border-t border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex flex-wrap items-center justify-between gap-3">
                <span
                  className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-bold tabular-nums border border-solid ${
                    selectedCount > 0
                      ? "border-[var(--accent-green-border)] bg-[var(--accent-green-soft)] text-[var(--accent-green-text)]"
                      : "border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                  }`}
                  data-testid="picker-selected-counter"
                >
                  {selectedCount} productos seleccionados
                </span>

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={isSavingPicker}
                    onClick={() => setIsPickerOpen(false)}
                    className="px-4 py-2 rounded-xl text-xs font-semibold border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer disabled:opacity-60"
                    data-testid="btn-picker-cancelar"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={isSavingPicker || selectedCount === 0}
                    onClick={handleGuardarPicker}
                    className="px-4 py-2 rounded-xl text-xs font-bold border border-solid border-transparent bg-[var(--terracotta)] text-white hover:opacity-95 transition-opacity disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer shadow-sm"
                    data-testid="btn-picker-guardar"
                  >
                    {isSavingPicker ? "Guardando..." : "✓ Guardar selección"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

      {/* ================================================================ */}
      {/* MODAL EN PORTAL: CONTEO FÍSICO                                   */}
      {/* ================================================================ */}
      {conteoTarget &&
        renderInBodyPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isSavingConteo) {
                setConteoTarget(null);
              }
            }}
            data-testid="stock-conteo-modal"
          >
            <form
              onSubmit={handleConfirmConteo}
              role="dialog"
              aria-modal="true"
              className="w-full max-w-md max-h-[90vh] flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden"
            >
              <div className="shrink-0 px-4 py-3 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  📋 Conteo Físico — {conteoTarget.nombre}
                </h3>
                <button
                  type="button"
                  onClick={() => !isSavingConteo && setConteoTarget(null)}
                  aria-label="Cerrar conteo físico"
                  className="w-7 h-7 inline-flex items-center justify-center rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-sm font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  ×
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3 text-xs">
                <div className="flex items-center justify-between p-2.5 rounded-xl border border-solid border-[var(--border-subtle)] bg-[var(--bg-secondary)]">
                  <span className="text-[var(--text-secondary)]">Stock en sistema:</span>
                  <strong className="text-sm tabular-nums text-[var(--text-primary)]">
                    {formatNum(conteoTarget.stock_actual)}
                  </strong>
                </div>

                <label className="block space-y-1">
                  <span className="font-semibold text-[var(--text-primary)]">
                    Stock real contado
                  </span>
                  <input
                    type="number"
                    step="any"
                    required
                    value={conteoValor}
                    onChange={(e) => setConteoValor(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-sm font-bold tabular-nums"
                    data-testid="input-conteo-fisico"
                  />
                </label>

                {conteoDiffPreview !== null && (
                  <div
                    className={`p-2.5 rounded-xl text-xs font-semibold flex items-center justify-between border border-solid ${
                      conteoDiffPreview === 0
                        ? "border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                        : conteoDiffPreview > 0
                        ? "border-[var(--accent-green-border)] bg-[var(--accent-green-soft)] text-[var(--accent-green-text)]"
                        : "border-[var(--accent-rose-border)] bg-[var(--accent-rose-soft)] text-[var(--accent-rose-text)]"
                    }`}
                    data-testid="conteo-diff-preview"
                  >
                    <span>Diferencia a registrar:</span>
                    <span className="tabular-nums font-bold">
                      {conteoDiffPreview > 0
                        ? `+${formatNum(conteoDiffPreview)}`
                        : formatNum(conteoDiffPreview)}
                    </span>
                  </div>
                )}

                <label className="block space-y-1">
                  <span className="font-semibold text-[var(--text-primary)]">
                    Motivo (opcional)
                  </span>
                  <input
                    type="text"
                    value={conteoMotivo}
                    onChange={(e) => setConteoMotivo(e.target.value)}
                    placeholder="Ej. Conteo cierre de semana"
                    className="w-full px-3 py-2 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                    data-testid="input-conteo-motivo"
                  />
                </label>
              </div>
              <div className="shrink-0 px-4 py-3 border-t border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex justify-end gap-2">
                <button
                  type="button"
                  disabled={isSavingConteo}
                  onClick={() => setConteoTarget(null)}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingConteo}
                  className="px-4 py-2 rounded-xl text-xs font-bold border border-solid border-transparent bg-[var(--terracotta)] text-white cursor-pointer disabled:opacity-50"
                  data-testid="btn-confirm-conteo"
                >
                  {isSavingConteo ? "Guardando..." : "Confirmar conteo"}
                </button>
              </div>
            </form>
          </div>
        )}

      {/* ================================================================ */}
      {/* MODAL EN PORTAL: AJUSTE MANUAL / MERMA                           */}
      {/* ================================================================ */}
      {ajusteTarget &&
        renderInBodyPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isSavingAjuste) {
                setAjusteTarget(null);
              }
            }}
            data-testid="stock-ajuste-modal"
          >
            <form
              onSubmit={handleConfirmAjuste}
              role="dialog"
              aria-modal="true"
              className="w-full max-w-md max-h-[90vh] flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden"
            >
              <div className="shrink-0 px-4 py-3 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  ± Ajuste / Merma — {ajusteTarget.nombre}
                </h3>
                <button
                  type="button"
                  onClick={() => !isSavingAjuste && setAjusteTarget(null)}
                  aria-label="Cerrar ajuste de stock"
                  className="w-7 h-7 inline-flex items-center justify-center rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-sm font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  ×
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3 text-xs">
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAjusteModo("ingreso")}
                    className={`py-2 px-2 rounded-xl font-bold border border-solid cursor-pointer transition-colors ${
                      ajusteModo === "ingreso"
                        ? "bg-[var(--accent-green)] text-white border-[var(--accent-green)]"
                        : "bg-[var(--bg-elevated)] text-[var(--text-primary)] border-[var(--border-color)]"
                    }`}
                    data-testid="btn-ajuste-modo-ingreso"
                  >
                    Ingreso (+)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAjusteModo("egreso")}
                    className={`py-2 px-2 rounded-xl font-bold border border-solid cursor-pointer transition-colors ${
                      ajusteModo === "egreso"
                        ? "bg-[var(--accent-amber)] text-[#1D2026] border-[var(--accent-amber)]"
                        : "bg-[var(--bg-elevated)] text-[var(--text-primary)] border-[var(--border-color)]"
                    }`}
                    data-testid="btn-ajuste-modo-egreso"
                  >
                    Egreso (-)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAjusteModo("merma")}
                    className={`py-2 px-2 rounded-xl font-bold border border-solid cursor-pointer transition-colors ${
                      ajusteModo === "merma"
                        ? "bg-[var(--accent-rose)] text-white border-[var(--accent-rose)]"
                        : "bg-[var(--bg-elevated)] text-[var(--text-primary)] border-[var(--border-color)]"
                    }`}
                    data-testid="btn-ajuste-modo-merma"
                  >
                    Merma / Rotura (-)
                  </button>
                </div>

                <label className="block space-y-1">
                  <span className="font-semibold text-[var(--text-primary)]">Cantidad</span>
                  <input
                    type="number"
                    min={0.001}
                    step="any"
                    required
                    value={ajusteCantidad}
                    onChange={(e) => setAjusteCantidad(e.target.value)}
                    placeholder="Ej. 3"
                    className="w-full px-3 py-2 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] text-sm font-bold tabular-nums"
                    data-testid="input-ajuste-cantidad"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="font-semibold text-[var(--text-primary)]">
                    Motivo (obligatorio)
                  </span>
                  <input
                    type="text"
                    required
                    value={ajusteMotivo}
                    onChange={(e) => setAjusteMotivo(e.target.value)}
                    placeholder="Ej. Botella rota en heladera"
                    className="w-full px-3 py-2 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                    data-testid="input-ajuste-motivo"
                  />
                </label>
              </div>
              <div className="shrink-0 px-4 py-3 border-t border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex justify-end gap-2">
                <button
                  type="button"
                  disabled={isSavingAjuste}
                  onClick={() => setAjusteTarget(null)}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingAjuste}
                  className="px-4 py-2 rounded-xl text-xs font-bold border border-solid border-transparent bg-[var(--terracotta)] text-white cursor-pointer disabled:opacity-50"
                  data-testid="btn-confirm-ajuste"
                >
                  {isSavingAjuste ? "Guardando..." : "Guardar movimiento"}
                </button>
              </div>
            </form>
          </div>
        )}

      {/* ================================================================ */}
      {/* MODAL EN PORTAL: KARDEX / MOVIMIENTOS                            */}
      {/* ================================================================ */}
      {kardexTarget &&
        renderInBodyPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setKardexTarget(null);
              }
            }}
            data-testid="stock-kardex-modal"
          >
            <div
              role="dialog"
              aria-modal="true"
              className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden"
            >
              <div className="shrink-0 px-4 py-3 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-[var(--text-primary)]">
                    📜 Movimientos (Kardex) — {kardexTarget.nombre}
                  </h3>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Stock actual: <strong>{formatNum(kardexTarget.stock_actual)}</strong> · Total
                    movimientos: <strong>{kardexTotal}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setKardexTarget(null)}
                  aria-label="Cerrar kardex"
                  className="w-7 h-7 inline-flex items-center justify-center rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-sm font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  ×
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto overflow-x-auto">
                {isLoadingKardex ? (
                  <div className="p-8 text-center text-xs text-[var(--text-secondary)]">
                    Cargando movimientos...
                  </div>
                ) : kardexMovs.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[var(--text-secondary)]">
                    Aún no hay movimientos registrados para este producto.
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 z-10 bg-[var(--bg-table-head)]">
                      <tr className="border-b border-solid border-[var(--border-color)] text-[11px] uppercase tracking-wider text-[var(--text-secondary)]">
                        <th className="py-2.5 px-3 font-bold">Fecha / Hora (Jujuy)</th>
                        <th className="py-2.5 px-3 font-bold">Tipo</th>
                        <th className="py-2.5 px-3 font-bold text-right">Delta</th>
                        <th className="py-2.5 px-3 font-bold text-right">Resultante</th>
                        <th className="py-2.5 px-3 font-bold">Referencia / Motivo</th>
                      </tr>
                    </thead>
                    <tbody>
                      {kardexMovs.map((m) => {
                        const badge = TIPO_MOV_BADGE[m.tipo] || {
                          label: m.tipo,
                          className:
                            "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-solid border-[var(--border-color)]",
                        };
                        const deltaPositive = m.cantidad_delta > 0;
                        return (
                          <tr
                            key={m.id}
                            className="border-b border-solid border-[var(--border-subtle)] last:border-b-0"
                            data-testid={`kardex-row-${m.id}`}
                          >
                            <td className="py-2.5 px-3 whitespace-nowrap tabular-nums text-[var(--text-secondary)]">
                              {m.fecha_hora_jujuy || m.fecha_hora_utc}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${badge.className}`}
                              >
                                {badge.label}
                              </span>
                            </td>
                            <td
                              className={`py-2.5 px-3 text-right tabular-nums font-bold ${
                                deltaPositive
                                  ? "text-[var(--accent-green-text)]"
                                  : "text-[var(--accent-rose-text)]"
                              }`}
                            >
                              {deltaPositive
                                ? `+${formatNum(m.cantidad_delta)}`
                                : formatNum(m.cantidad_delta)}
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-[var(--text-primary)]">
                              {formatNum(m.stock_nuevo)}
                            </td>
                            <td className="py-2.5 px-3 text-[var(--text-secondary)]">
                              {m.motivo || "—"}
                              {m.referencia_id ? (
                                <span className="ml-1.5 text-[10px] text-[var(--text-muted)]">
                                  ({m.referencia_tipo}: {m.referencia_id})
                                </span>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        )}

      {/* ================================================================ */}
      {/* MODAL EN PORTAL: CONFIRMACIÓN DEJAR DE CONTROLAR                 */}
      {/* ================================================================ */}
      {deactivateTarget &&
        renderInBodyPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isDeactivating) {
                setDeactivateTarget(null);
              }
            }}
            data-testid="stock-deactivate-modal"
          >
            <div
              role="dialog"
              aria-modal="true"
              className="w-full max-w-sm max-h-[90vh] flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl p-4 space-y-3 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  ¿Dejar de controlar "{deactivateTarget.nombre}"?
                </h3>
                <button
                  type="button"
                  onClick={() => !isDeactivating && setDeactivateTarget(null)}
                  aria-label="Cerrar confirmación"
                  className="w-7 h-7 shrink-0 inline-flex items-center justify-center rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-sm font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  ×
                </button>
              </div>
              <p className="text-[var(--text-secondary)] leading-relaxed">
                El producto dejará de descontar stock en Caja y desaparecerá del panel de alertas. Su
                historial de movimientos se conservará intacto.
              </p>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={isDeactivating}
                  onClick={() => setDeactivateTarget(null)}
                  className="px-3.5 py-1.5 rounded-xl font-semibold border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={isDeactivating}
                  onClick={handleConfirmDeactivate}
                  className="px-3.5 py-1.5 rounded-xl font-bold border border-solid border-transparent bg-[var(--accent-rose)] text-white cursor-pointer disabled:opacity-50"
                  data-testid="btn-confirm-desactivar-stock"
                >
                  {isDeactivating ? "Guardando..." : "Sí, dejar de controlar"}
                </button>
              </div>
            </div>
          </div>
        )}
    </div>
  );
};
