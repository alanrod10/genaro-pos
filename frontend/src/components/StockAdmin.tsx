import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
    className: "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300",
  },
  venta: {
    label: "Venta",
    className: "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300",
  },
  anulacion_venta: {
    label: "Anulación venta",
    className: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  },
  recepcion: {
    label: "Recepción",
    className: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  },
  eliminacion_recepcion: {
    label: "Baja recepción",
    className: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  },
  conteo_fisico: {
    label: "Conteo físico",
    className: "bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300",
  },
  ajuste_manual: {
    label: "Ajuste manual",
    className: "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300",
  },
  merma: {
    label: "Merma",
    className: "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300",
  },
};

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
      if (q && !it.nombre.toLowerCase().includes(q) && !it.categoria.toLowerCase().includes(q)) {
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
      if (q && !p.nombre.toLowerCase().includes(q) && !p.categoria.toLowerCase().includes(q)) {
        return false;
      }
      if (pickerCategoria !== "TODAS" && p.categoria !== pickerCategoria) return false;
      if (pickerProveedor !== "TODOS" && p.proveedor !== pickerProveedor) return false;
      return true;
    });
  }, [catalogoActivo, pickerSearch, pickerCategoria, pickerProveedor]);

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
        next[prod.id_producto] = {
          stock_inicial: String(prod.stock_actual ?? 0),
          stock_minimo: String(prod.stock_minimo ?? 0),
        };
      }
      return next;
    });
  };

  const handleSeleccionarFiltrados = () => {
    setPickerSelected((prev) => {
      const next = { ...prev };
      for (const p of pickerFiltrados) {
        if (!next[p.id_producto]) {
          next[p.id_producto] = {
            stock_inicial: String(p.stock_actual ?? 0),
            stock_minimo: String(p.stock_minimo ?? 0),
          };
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
          className="rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] p-3.5 shadow-sm"
          data-testid="kpi-stock-controlados"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Productos Controlados
          </div>
          <div className="mt-1 text-2xl font-extrabold tabular-nums text-[#292522] dark:text-[#F4F0EA]">
            {resumen.total_controlados}
          </div>
        </div>

        <div
          className={`rounded-2xl border p-3.5 shadow-sm ${
            resumen.sin_stock_o_negativo > 0
              ? "border-rose-300 dark:border-rose-700/70 bg-rose-50/70 dark:bg-rose-950/30"
              : "border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F]"
          }`}
          data-testid="kpi-stock-sin-stock"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Sin Stock / Negativo
          </div>
          <div
            className={`mt-1 text-2xl font-extrabold tabular-nums ${
              resumen.sin_stock_o_negativo > 0
                ? "text-rose-600 dark:text-rose-400"
                : "text-[#292522] dark:text-[#F4F0EA]"
            }`}
          >
            {resumen.sin_stock_o_negativo}
          </div>
        </div>

        <div
          className={`rounded-2xl border p-3.5 shadow-sm ${
            resumen.bajo_minimo > 0
              ? "border-amber-300 dark:border-amber-700/70 bg-amber-50/70 dark:bg-amber-950/30"
              : "border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F]"
          }`}
          data-testid="kpi-stock-bajo-minimo"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Bajo Mínimo
          </div>
          <div
            className={`mt-1 text-2xl font-extrabold tabular-nums ${
              resumen.bajo_minimo > 0
                ? "text-amber-600 dark:text-amber-400"
                : "text-[#292522] dark:text-[#F4F0EA]"
            }`}
          >
            {resumen.bajo_minimo}
          </div>
        </div>

        <div
          className="rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] p-3.5 shadow-sm"
          data-testid="kpi-stock-valorizado"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Capital Valorizado
          </div>
          <div className="mt-1 text-2xl font-extrabold tabular-nums text-emerald-700 dark:text-emerald-400">
            ${formatMoney(resumen.valorizado_total)}
          </div>
        </div>
      </div>

      {/* Barra de herramientas y filtros */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 p-3 rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026]">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <input
            type="text"
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            placeholder="Buscar producto controlado..."
            className="px-3 py-1.5 rounded-xl text-xs border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#23272F] text-[#292522] dark:text-[#F4F0EA] min-w-[190px] flex-1 max-w-[280px]"
            data-testid="stock-search-input"
          />

          <select
            value={categoriaFiltro}
            onChange={(e) => setCategoriaFiltro(e.target.value)}
            className="px-2.5 py-1.5 rounded-xl text-xs border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#23272F] text-[#292522] dark:text-[#F4F0EA]"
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
            className="px-2.5 py-1.5 rounded-xl text-xs border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#23272F] text-[#292522] dark:text-[#F4F0EA]"
            data-testid="stock-filter-proveedor"
          >
            <option value="TODOS">Todos los preventistas</option>
            {proveedoresControlados.map((prov) => (
              <option key={prov} value={prov}>
                {prov}
              </option>
            ))}
          </select>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#23272F] text-xs font-medium cursor-pointer select-none text-[#292522] dark:text-[#F4F0EA]">
            <input
              type="checkbox"
              checked={soloAlertas}
              onChange={(e) => setSoloAlertas(e.target.checked)}
              data-testid="stock-toggle-alertas"
            />
            <span>Solo alertas (Sin stock / Bajo mínimo)</span>
          </label>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleOpenPicker}
            className="px-3.5 py-2 rounded-xl text-xs font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white hover:opacity-95 cursor-pointer shadow-sm"
            data-testid="btn-stock-elegir-productos"
          >
            + Elegir productos
          </button>
          <button
            type="button"
            onClick={() => cargarStock()}
            disabled={isLoading}
            className="px-3 py-2 rounded-xl text-xs font-semibold border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#23272F] text-[#292522] dark:text-[#F4F0EA] hover:border-[#C64F32] cursor-pointer"
            data-testid="btn-stock-refrescar"
          >
            🔄 Refrescar
          </button>
        </div>
      </div>

      {loadError && (
        <div
          className="p-3 rounded-xl border border-rose-300 bg-rose-50 dark:bg-rose-950/30 text-xs text-rose-700 dark:text-rose-300"
          data-testid="stock-error-banner"
        >
          ⚠️ {loadError}
        </div>
      )}

      {/* Tabla operativa de productos controlados */}
      <div className="rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] overflow-x-auto shadow-sm">
        {isLoading && items.length === 0 ? (
          <div className="p-8 text-center text-xs text-stone-500 dark:text-stone-400">
            Cargando stock controlado...
          </div>
        ) : itemsFiltrados.length === 0 ? (
          <div
            className="p-8 text-center space-y-2"
            data-testid="stock-empty-state"
          >
            <div className="text-sm font-semibold text-[#292522] dark:text-[#F4F0EA]">
              {items.length === 0
                ? "Todavía no elegiste productos para controlar stock."
                : "No hay productos controlados que coincidan con los filtros."}
            </div>
            <div className="text-xs text-stone-500 dark:text-stone-400">
              {items.length === 0
                ? "Usá '+ Elegir productos' para activar el control selectivo solo en los artículos que quieras seguir."
                : "Probá limpiando la búsqueda o desactivando el filtro de alertas."}
            </div>
          </div>
        ) : (
          <table className="w-full text-left border-collapse text-xs" data-testid="stock-table">
            <thead>
              <tr className="border-b border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026] text-[11px] uppercase tracking-wide text-stone-500 dark:text-stone-400">
                <th className="py-2.5 px-3 font-semibold">Producto</th>
                <th className="py-2.5 px-3 font-semibold">Preventista</th>
                <th className="py-2.5 px-3 font-semibold text-right">Stock Actual</th>
                <th className="py-2.5 px-3 font-semibold text-right">Stock Mínimo</th>
                <th className="py-2.5 px-3 font-semibold text-right">Valorizado ($)</th>
                <th className="py-2.5 px-3 font-semibold text-right">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EFE6DC] dark:divide-[#2E333C]">
              {itemsFiltrados.map((item) => {
                const badgeClass =
                  item.estado_stock === "sin_stock"
                    ? "bg-rose-100 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800"
                    : item.estado_stock === "bajo"
                    ? "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800"
                    : "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800";

                const isEditingMin = editingMinId === item.id_producto;

                return (
                  <tr
                    key={item.id_producto}
                    className="hover:bg-[#FAF6F0]/60 dark:hover:bg-[#1D2026]/50 transition-colors"
                    data-testid={`stock-row-${item.id_producto}`}
                  >
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-[#292522] dark:text-[#F4F0EA]">
                        {item.nombre}
                      </div>
                      <div className="text-[11px] text-stone-500 dark:text-stone-400">
                        {item.categoria}
                      </div>
                    </td>

                    <td className="py-2.5 px-3 text-stone-600 dark:text-stone-300">
                      {item.proveedor}
                    </td>

                    <td className="py-2.5 px-3 text-right tabular-nums">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full font-bold border ${badgeClass}`}
                        data-testid={`stock-actual-badge-${item.id_producto}`}
                      >
                        {formatNum(item.stock_actual)}
                      </span>
                    </td>

                    <td className="py-2.5 px-3 text-right tabular-nums">
                      {isEditingMin ? (
                        <div className="inline-flex items-center gap-1 justify-end">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={editingMinVal}
                            onChange={(e) => setEditingMinVal(e.target.value)}
                            className="w-16 px-1.5 py-0.5 text-right rounded border border-[#C64F32] bg-white dark:bg-[#1D2026] text-xs"
                            data-testid={`input-minimo-${item.id_producto}`}
                          />
                          <button
                            type="button"
                            disabled={savingMinId === item.id_producto}
                            onClick={() => handleSaveMinimo(item)}
                            className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[11px] font-bold cursor-pointer"
                            data-testid={`btn-save-minimo-${item.id_producto}`}
                          >
                            ✓
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingMinId(null)}
                            className="px-1.5 py-0.5 rounded border border-stone-300 dark:border-stone-600 text-[11px] cursor-pointer"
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
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded hover:bg-stone-200/70 dark:hover:bg-stone-700/60 cursor-pointer text-stone-700 dark:text-stone-200"
                          data-testid={`btn-edit-minimo-${item.id_producto}`}
                        >
                          <span>{formatNum(item.stock_minimo)}</span>
                          <span className="text-[10px] opacity-60">✎</span>
                        </button>
                      )}
                    </td>

                    <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-[#292522] dark:text-[#F4F0EA]">
                      ${formatMoney(item.valorizado)}
                    </td>

                    <td className="py-2.5 px-3 text-right">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenConteo(item)}
                          className="px-2 py-1 rounded-lg border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] hover:border-indigo-500 text-[11px] font-semibold cursor-pointer"
                          data-testid={`btn-stock-conteo-${item.id_producto}`}
                        >
                          📋 Conteo
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenAjuste(item)}
                          className="px-2 py-1 rounded-lg border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] hover:border-violet-500 text-[11px] font-semibold cursor-pointer"
                          data-testid={`btn-stock-ajuste-${item.id_producto}`}
                        >
                          ± Ajuste
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenKardex(item)}
                          className="px-2 py-1 rounded-lg border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] hover:border-sky-500 text-[11px] font-semibold cursor-pointer"
                          data-testid={`btn-stock-movs-${item.id_producto}`}
                        >
                          📜 Movimientos
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeactivateTarget(item)}
                          title="Dejar de controlar este producto (mantiene el historial)"
                          className="px-2 py-1 rounded-lg border border-transparent text-stone-400 hover:text-rose-600 hover:border-rose-300 dark:hover:text-rose-400 text-[11px] cursor-pointer"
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
      {/* MODAL: + ELEGIR PRODUCTOS (Activación masiva desde Catálogo)     */}
      {/* ================================================================ */}
      {isPickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3"
          data-testid="stock-picker-modal"
        >
          <div className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026]">
              <div>
                <h3 className="text-sm font-bold text-[#292522] dark:text-[#F4F0EA]">
                  Elegir productos para controlar stock
                </h3>
                <p className="text-[11px] text-stone-500 dark:text-stone-400">
                  Tildá productos individuales o filtrá una categoría completa y cargá stock inicial / mínimo.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsPickerOpen(false)}
                className="px-2 py-1 rounded-lg text-stone-500 hover:text-stone-800 dark:hover:text-white cursor-pointer"
                aria-label="Cerrar selector de productos"
              >
                ✕
              </button>
            </div>

            {/* Filtros del selector */}
            <div className="p-3 border-b border-[#E5D9CF] dark:border-[#3A3F48] flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={pickerSearch}
                onChange={(e) => setPickerSearch(e.target.value)}
                placeholder="Filtrar por nombre..."
                className="px-3 py-1.5 rounded-xl text-xs border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] flex-1 min-w-[160px]"
                data-testid="picker-search-input"
              />
              <select
                value={pickerCategoria}
                onChange={(e) => setPickerCategoria(e.target.value)}
                className="px-2.5 py-1.5 rounded-xl text-xs border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026]"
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
                className="px-2.5 py-1.5 rounded-xl text-xs border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026]"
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
                onClick={handleSeleccionarFiltrados}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-[#C64F32] text-[#C64F32] dark:text-[#E66F50] dark:border-[#E66F50] hover:bg-[#C64F32]/10 cursor-pointer"
                data-testid="btn-picker-seleccionar-filtrados"
              >
                Seleccionar filtrados ({pickerFiltrados.length})
              </button>
            </div>

            {/* Lista de productos */}
            <div className="flex-1 overflow-y-auto divide-y divide-[#EFE6DC] dark:divide-[#2E333C] px-3">
              {pickerFiltrados.map((prod) => {
                const isChecked = Boolean(pickerSelected[prod.id_producto]);
                const yaControlado = controladosSet.has(prod.id_producto);
                const selData = pickerSelected[prod.id_producto];
                return (
                  <div
                    key={prod.id_producto}
                    className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                    data-testid={`picker-item-${prod.id_producto}`}
                  >
                    <label className="flex items-center gap-2.5 flex-1 min-w-[200px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => togglePickerItem(prod)}
                        data-testid={`picker-chk-${prod.id_producto}`}
                      />
                      <div>
                        <div className="font-semibold text-[#292522] dark:text-[#F4F0EA] flex items-center gap-1.5">
                          <span>{prod.nombre}</span>
                          {yaControlado && (
                            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
                              Controlado
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-stone-500 dark:text-stone-400">
                          {prod.categoria} · {prod.proveedor}
                        </div>
                      </div>
                    </label>

                    {isChecked && selData && (
                      <div className="flex items-center gap-2 shrink-0">
                        <label className="flex items-center gap-1 text-[11px]">
                          <span className="text-stone-500 dark:text-stone-400">Inicial:</span>
                          <input
                            type="number"
                            step="any"
                            value={selData.stock_inicial}
                            onChange={(e) =>
                              setPickerSelected((prev) => ({
                                ...prev,
                                [prod.id_producto]: {
                                  ...prev[prod.id_producto],
                                  stock_inicial: e.target.value,
                                },
                              }))
                            }
                            className="w-20 px-2 py-1 rounded-lg border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] text-right tabular-nums"
                            data-testid={`picker-ini-${prod.id_producto}`}
                          />
                        </label>
                        <label className="flex items-center gap-1 text-[11px]">
                          <span className="text-stone-500 dark:text-stone-400">Mín:</span>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={selData.stock_minimo}
                            onChange={(e) =>
                              setPickerSelected((prev) => ({
                                ...prev,
                                [prod.id_producto]: {
                                  ...prev[prod.id_producto],
                                  stock_minimo: e.target.value,
                                },
                              }))
                            }
                            className="w-16 px-2 py-1 rounded-lg border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] text-right tabular-nums"
                            data-testid={`picker-min-${prod.id_producto}`}
                          />
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="px-4 py-3 border-t border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026] flex items-center justify-between gap-2">
              <span className="text-xs text-stone-600 dark:text-stone-300">
                Seleccionados: <strong>{selectedCount}</strong>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsPickerOpen(false)}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-[#E5D9CF] dark:border-[#3A3F48] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={isSavingPicker || selectedCount === 0}
                  onClick={handleGuardarPicker}
                  className="px-4 py-2 rounded-xl text-xs font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white disabled:opacity-50 cursor-pointer"
                  data-testid="btn-picker-guardar"
                >
                  {isSavingPicker ? "Guardando..." : "Guardar selección"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================ */}
      {/* MODAL: CONTEO FÍSICO                                             */}
      {/* ================================================================ */}
      {conteoTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3"
          data-testid="stock-conteo-modal"
        >
          <form
            onSubmit={handleConfirmConteo}
            className="w-full max-w-md rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] shadow-xl overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026] flex items-center justify-between">
              <h3 className="text-sm font-bold text-[#292522] dark:text-[#F4F0EA]">
                📋 Conteo Físico — {conteoTarget.nombre}
              </h3>
              <button
                type="button"
                onClick={() => setConteoTarget(null)}
                className="text-stone-500 hover:text-stone-800 dark:hover:text-white cursor-pointer"
              >
                ✕
              </button>
            </div>
            <div className="p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between p-2.5 rounded-xl bg-[#FAF6F0] dark:bg-[#1D2026]">
                <span className="text-stone-600 dark:text-stone-300">Stock en sistema:</span>
                <strong className="text-sm tabular-nums">{formatNum(conteoTarget.stock_actual)}</strong>
              </div>

              <label className="block space-y-1">
                <span className="font-semibold text-[#292522] dark:text-[#F4F0EA]">
                  Stock real contado
                </span>
                <input
                  type="number"
                  step="any"
                  required
                  value={conteoValor}
                  onChange={(e) => setConteoValor(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] text-sm font-bold tabular-nums"
                  data-testid="input-conteo-fisico"
                />
              </label>

              {conteoDiffPreview !== null && (
                <div
                  className={`p-2.5 rounded-xl text-xs font-semibold flex items-center justify-between ${
                    conteoDiffPreview === 0
                      ? "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-200"
                      : conteoDiffPreview > 0
                      ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                      : "bg-rose-50 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300"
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
                <span className="font-semibold text-[#292522] dark:text-[#F4F0EA]">
                  Motivo (opcional)
                </span>
                <input
                  type="text"
                  value={conteoMotivo}
                  onChange={(e) => setConteoMotivo(e.target.value)}
                  placeholder="Ej. Conteo cierre de semana"
                  className="w-full px-3 py-2 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026]"
                  data-testid="input-conteo-motivo"
                />
              </label>
            </div>
            <div className="px-4 py-3 border-t border-[#E5D9CF] dark:border-[#3A3F48] flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConteoTarget(null)}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-[#E5D9CF] dark:border-[#3A3F48] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSavingConteo}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white cursor-pointer"
                data-testid="btn-confirm-conteo"
              >
                {isSavingConteo ? "Guardando..." : "Confirmar conteo"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ================================================================ */}
      {/* MODAL: AJUSTE MANUAL / MERMA                                     */}
      {/* ================================================================ */}
      {ajusteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3"
          data-testid="stock-ajuste-modal"
        >
          <form
            onSubmit={handleConfirmAjuste}
            className="w-full max-w-md rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] shadow-xl overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026] flex items-center justify-between">
              <h3 className="text-sm font-bold text-[#292522] dark:text-[#F4F0EA]">
                ± Ajuste / Merma — {ajusteTarget.nombre}
              </h3>
              <button
                type="button"
                onClick={() => setAjusteTarget(null)}
                className="text-stone-500 hover:text-stone-800 dark:hover:text-white cursor-pointer"
              >
                ✕
              </button>
            </div>
            <div className="p-4 space-y-3 text-xs">
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() => setAjusteModo("ingreso")}
                  className={`py-2 px-2 rounded-xl font-bold border cursor-pointer ${
                    ajusteModo === "ingreso"
                      ? "bg-emerald-600 text-white border-emerald-600"
                      : "bg-white dark:bg-[#1D2026] border-[#E5D9CF] dark:border-[#3A3F48]"
                  }`}
                  data-testid="btn-ajuste-modo-ingreso"
                >
                  Ingreso (+)
                </button>
                <button
                  type="button"
                  onClick={() => setAjusteModo("egreso")}
                  className={`py-2 px-2 rounded-xl font-bold border cursor-pointer ${
                    ajusteModo === "egreso"
                      ? "bg-amber-600 text-white border-amber-600"
                      : "bg-white dark:bg-[#1D2026] border-[#E5D9CF] dark:border-[#3A3F48]"
                  }`}
                  data-testid="btn-ajuste-modo-egreso"
                >
                  Egreso (-)
                </button>
                <button
                  type="button"
                  onClick={() => setAjusteModo("merma")}
                  className={`py-2 px-2 rounded-xl font-bold border cursor-pointer ${
                    ajusteModo === "merma"
                      ? "bg-rose-600 text-white border-rose-600"
                      : "bg-white dark:bg-[#1D2026] border-[#E5D9CF] dark:border-[#3A3F48]"
                  }`}
                  data-testid="btn-ajuste-modo-merma"
                >
                  Merma / Rotura (-)
                </button>
              </div>

              <label className="block space-y-1">
                <span className="font-semibold text-[#292522] dark:text-[#F4F0EA]">
                  Cantidad
                </span>
                <input
                  type="number"
                  min={0.001}
                  step="any"
                  required
                  value={ajusteCantidad}
                  onChange={(e) => setAjusteCantidad(e.target.value)}
                  placeholder="Ej. 3"
                  className="w-full px-3 py-2 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026] text-sm font-bold tabular-nums"
                  data-testid="input-ajuste-cantidad"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#292522] dark:text-[#F4F0EA]">
                  Motivo (obligatorio)
                </span>
                <input
                  type="text"
                  required
                  value={ajusteMotivo}
                  onChange={(e) => setAjusteMotivo(e.target.value)}
                  placeholder="Ej. Botella rota en heladera"
                  className="w-full px-3 py-2 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#1D2026]"
                  data-testid="input-ajuste-motivo"
                />
              </label>
            </div>
            <div className="px-4 py-3 border-t border-[#E5D9CF] dark:border-[#3A3F48] flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAjusteTarget(null)}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-[#E5D9CF] dark:border-[#3A3F48] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSavingAjuste}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white cursor-pointer"
                data-testid="btn-confirm-ajuste"
              >
                {isSavingAjuste ? "Guardando..." : "Guardar movimiento"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ================================================================ */}
      {/* MODAL: KARDEX / MOVIMIENTOS                                      */}
      {/* ================================================================ */}
      {kardexTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3"
          data-testid="stock-kardex-modal"
        >
          <div className="w-full max-w-3xl max-h-[86vh] flex flex-col rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] shadow-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026] flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-[#292522] dark:text-[#F4F0EA]">
                  📜 Movimientos (Kardex) — {kardexTarget.nombre}
                </h3>
                <p className="text-[11px] text-stone-500 dark:text-stone-400">
                  Stock actual: <strong>{formatNum(kardexTarget.stock_actual)}</strong> · Total movimientos:{" "}
                  <strong>{kardexTotal}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setKardexTarget(null)}
                className="px-2 py-1 text-stone-500 hover:text-stone-800 dark:hover:text-white cursor-pointer"
                aria-label="Cerrar kardex"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto">
              {isLoadingKardex ? (
                <div className="p-8 text-center text-xs text-stone-500">Cargando movimientos...</div>
              ) : kardexMovs.length === 0 ? (
                <div className="p-8 text-center text-xs text-stone-500">
                  Aún no hay movimientos registrados para este producto.
                </div>
              ) : (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF6F0] dark:bg-[#1D2026] text-[11px] text-stone-500 dark:text-stone-400">
                      <th className="py-2 px-3">Fecha / Hora (Jujuy)</th>
                      <th className="py-2 px-3">Tipo</th>
                      <th className="py-2 px-3 text-right">Delta</th>
                      <th className="py-2 px-3 text-right">Resultante</th>
                      <th className="py-2 px-3">Referencia / Motivo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFE6DC] dark:divide-[#2E333C]">
                    {kardexMovs.map((m) => {
                      const badge = TIPO_MOV_BADGE[m.tipo] || {
                        label: m.tipo,
                        className: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-200",
                      };
                      const deltaPositive = m.cantidad_delta > 0;
                      return (
                        <tr key={m.id} data-testid={`kardex-row-${m.id}`}>
                          <td className="py-2 px-3 whitespace-nowrap tabular-nums text-stone-600 dark:text-stone-300">
                            {m.fecha_hora_jujuy || m.fecha_hora_utc}
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span
                              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                          </td>
                          <td
                            className={`py-2 px-3 text-right tabular-nums font-bold ${
                              deltaPositive
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-rose-600 dark:text-rose-400"
                            }`}
                          >
                            {deltaPositive ? `+${formatNum(m.cantidad_delta)}` : formatNum(m.cantidad_delta)}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums font-semibold">
                            {formatNum(m.stock_nuevo)}
                          </td>
                          <td className="py-2 px-3 text-stone-600 dark:text-stone-300">
                            {m.motivo || "—"}
                            {m.referencia_id ? (
                              <span className="ml-1.5 text-[10px] text-stone-400">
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
      {/* MODAL CONFIRMACIÓN: DEJAR DE CONTROLAR                           */}
      {/* ================================================================ */}
      {deactivateTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3"
          data-testid="stock-deactivate-modal"
        >
          <div className="w-full max-w-sm rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FFFDF9] dark:bg-[#23272F] shadow-xl p-4 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-[#292522] dark:text-[#F4F0EA]">
              ¿Dejar de controlar "{deactivateTarget.nombre}"?
            </h3>
            <p className="text-stone-600 dark:text-stone-300">
              El producto dejará de descontar stock en Caja y desaparecerá del panel de alertas. Su historial de movimientos se conservará intacto.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeactivateTarget(null)}
                className="px-3 py-1.5 rounded-xl font-semibold border border-[#E5D9CF] dark:border-[#3A3F48] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isDeactivating}
                onClick={handleConfirmDeactivate}
                className="px-3.5 py-1.5 rounded-xl font-bold bg-rose-600 text-white cursor-pointer"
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
