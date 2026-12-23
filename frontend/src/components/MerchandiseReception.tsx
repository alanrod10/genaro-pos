import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CATEGORIAS_CANONICAS, esStockControlado, Producto } from "../types/catalog";
import {
  CANONICAL_PREVENTISTAS,
  CONDICIONES_PAGO_OPCIONES,
  CondicionPagoSelectValue,
  PROVEEDOR_SIN_BOLETA,
  ReceptionCreateInput,
  ReceptionDetail,
  ReceptionExtractResponse,
  ReceptionItemInput,
  ReceptionListResumen,
  ReceptionPresentacionInput,
  ReceptionSummary,
  calcularProrrateoLive,
  calcularResumenRecepciones,
  clasificarCondicionPagoResumen,
  fechaHoyArgentina,
  formatearCondicionPagoGuardar,
  normalizarCondicionPagoSelect,
} from "../types/receptions";
import { getApiClient } from "../services/api";
import { CatalogProductCombobox } from "./CatalogProductCombobox";

interface MerchandiseReceptionProps {
  productos: Producto[];
  proveedoresExistentes: string[];
  onRefreshCatalog: () => Promise<void>;
  onAddToast: (mensaje: string, tipo?: "info" | "success" | "warning" | "error") => void;
  isDemo: boolean;
}

interface PendingFilePage {
  id: string;
  filename: string;
  mime_type: string;
  data_base64: string;
  previewUrl: string | null;
  sizeBytes: number;
}

interface DraftPresentacion {
  uid: string;
  producto_id: number | null;
  unidades_por_bulto: string;
  tipo_costo: "normal" | "promo";
  costo_normal_override: string;
  precio_venta: string;
  precio_venta_original: number | null;
  actualizar_catalogo: boolean;
  activar_preventista: boolean;
  sumar_stock: boolean;
  crear_nuevo: boolean;
  nuevo_nombre: string;
  nuevo_categoria: string;
  nuevo_unidad: string;
  nuevo_precio_venta: string;
}

interface DraftRow {
  uid: string;
  incluido: boolean;
  codigo_proveedor: string;
  descripcion_comprobante: string;
  producto_id: number | null;
  productSearch: string;
  vinculo_memorizado: boolean;
  es_informativo_cero: boolean;
  es_desglose: boolean;
  grupo_desglose: string | null;
  cantidad_linea_original: number | null;
  cantidad: string;
  unidades_por_bulto: string;
  importe_linea_raw: string;
  tipo_costo: "normal" | "promo";
  costo_normal_override: string;
  precio_venta: string;
  precio_venta_original: number | null;
  actualizar_catalogo: boolean;
  activar_como_actual: boolean;
  sumar_stock: boolean;
  presentaciones: DraftPresentacion[];
  // Alta inline de producto nuevo
  crear_nuevo: boolean;
  nuevo_nombre: string;
  nuevo_categoria: string;
  nuevo_unidad: string;
  nuevo_precio_venta: string;
}

interface DesgloseDraftSub {
  uid: string;
  producto_id: number | null;
  productSearch: string;
  cantidad: string;
  unidades_por_bulto: string;
  porcentaje_importe: string;
}

interface LiveMarginInfo {
  hasValidData: boolean;
  margenPct: number | null;
  ganancia: number | null;
  isLossOrEqual: boolean;
  baseNormalRef: number | null;
  realLotePct: number | null;
  isRealLossOrEqual: boolean;
}

const UNIDADES_VENTA = ["Unidad", "Kg", "100g", "Litro", "Hoja", "Paquete"];
const MAX_UPLOAD_FILES = 6;

function formatAr(val: number): string {
  const num = Number(val || 0);
  return num.toLocaleString("es-AR", {
    minimumFractionDigits: Number.isInteger(num) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function formatSignedPctAr(pct: number): string {
  const rounded = Number(pct.toFixed(2));
  const formatted = formatAr(Math.abs(rounded));
  if (rounded > 0) return `+${formatted}%`;
  if (rounded < 0) return `-${formatted}%`;
  return `0%`;
}

function formatRecepcionesCount(count: number): string {
  return `${count} ${count === 1 ? "recepción" : "recepciones"}`;
}

function getPagoBadgeMeta(condicionPago?: string | null): {
  label: string;
  className: string;
  tooltip: string;
} {
  const raw = (condicionPago || "").trim();
  if (!raw) {
    return {
      label: "—",
      className:
        "bg-stone-200/70 dark:bg-stone-800 text-stone-500 dark:text-stone-400 border-stone-300/60 dark:border-stone-700",
      tooltip: "Sin condición de pago especificada",
    };
  }
  const { categoria } = clasificarCondicionPagoResumen(raw);
  if (categoria === "efectivo") {
    return {
      label: "Efectivo",
      className:
        "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/35",
      tooltip: raw,
    };
  }
  if (categoria === "transferencia") {
    return {
      label: "Transferencia",
      className:
        "bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/35",
      tooltip: raw,
    };
  }
  if (categoria === "mixto") {
    return {
      label: "Mixto",
      className:
        "bg-purple-500/15 text-purple-800 dark:text-purple-300 border-purple-500/35",
      tooltip: raw,
    };
  }
  return {
    label: raw,
    className:
      "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35",
    tooltip: raw,
  };
}

function computeLiveMargin(
  pvpStr: string,
  costoUnit: number,
  tipoCosto: "normal" | "promo",
  costoNormalRef: number | null
): LiveMarginInfo {
  const trimmed = pvpStr.trim();
  const pvp = trimmed !== "" ? Number(trimmed) : NaN;
  const pvpOk = Number.isFinite(pvp) && pvp > 0;
  const costoUnitOk = Number.isFinite(costoUnit) && costoUnit > 0;

  if (tipoCosto === "promo") {
    const baseOk = costoNormalRef !== null && Number.isFinite(costoNormalRef) && costoNormalRef > 0;
    const realLotePct =
      pvpOk && costoUnitOk ? Number((((pvp - costoUnit) / costoUnit) * 100).toFixed(2)) : null;
    const isRealLossOrEqual = pvpOk && costoUnitOk ? pvp <= costoUnit : false;

    if (!pvpOk || !baseOk) {
      return {
        hasValidData: false,
        margenPct: null,
        ganancia: null,
        isLossOrEqual: isRealLossOrEqual,
        baseNormalRef: baseOk ? costoNormalRef : null,
        realLotePct,
        isRealLossOrEqual,
      };
    }

    const margenPct = Number((((pvp - costoNormalRef!) / costoNormalRef!) * 100).toFixed(2));
    const ganancia = Number((pvp - costoNormalRef!).toFixed(2));
    return {
      hasValidData: true,
      margenPct,
      ganancia,
      isLossOrEqual: pvp <= costoNormalRef! || isRealLossOrEqual,
      baseNormalRef: costoNormalRef,
      realLotePct,
      isRealLossOrEqual,
    };
  }

  if (!pvpOk || !costoUnitOk) {
    return {
      hasValidData: false,
      margenPct: null,
      ganancia: null,
      isLossOrEqual: false,
      baseNormalRef: null,
      realLotePct: null,
      isRealLossOrEqual: false,
    };
  }

  const margenPct = Number((((pvp - costoUnit) / costoUnit) * 100).toFixed(2));
  const ganancia = Number((pvp - costoUnit).toFixed(2));
  return {
    hasValidData: true,
    margenPct,
    ganancia,
    isLossOrEqual: pvp <= costoUnit,
    baseNormalRef: null,
    realLotePct: null,
    isRealLossOrEqual: pvp <= costoUnit,
  };
}

function makeUid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function readFileAsBase64Raw(file: File): Promise<string> {
  if (typeof file.arrayBuffer === "function") {
    const buf = await file.arrayBuffer();
    return arrayBufferToBase64(buf);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error("No se pudo leer el archivo seleccionado."));
    reader.readAsDataURL(file);
  });
}

async function prepareFileForUpload(file: File): Promise<PendingFilePage> {
  const isImage = file.type.startsWith("image/");
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const mime = isPdf ? "application/pdf" : file.type || "image/jpeg";
  const isJsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent || "");

  // Comprimir imágenes pesadas (>350KB) en canvas cliente (max 1600px JPEG 0.82) en navegador real
  if (isImage && !isJsdom && file.size > 350_000 && typeof document !== "undefined") {
    try {
      const compressed = await new Promise<{ base64: string; mime: string; dataUrl: string } | null>(
        (resolve) => {
          const url = URL.createObjectURL(file);
          const img = new Image();
          const timer = setTimeout(() => {
            URL.revokeObjectURL(url);
            resolve(null);
          }, 2500);
          img.onload = () => {
            clearTimeout(timer);
            try {
              const maxDim = 1600;
              let { width, height } = img;
              if (width > maxDim || height > maxDim) {
                const ratio = Math.min(maxDim / width, maxDim / height);
                width = Math.max(1, Math.round(width * ratio));
                height = Math.max(1, Math.round(height * ratio));
              }
              const canvas = document.createElement("canvas");
              canvas.width = width;
              canvas.height = height;
              const ctx = canvas.getContext("2d");
              if (!ctx) {
                URL.revokeObjectURL(url);
                resolve(null);
                return;
              }
              ctx.drawImage(img, 0, 0, width, height);
              const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
              const b64 = dataUrl.split(",")[1] || "";
              URL.revokeObjectURL(url);
              resolve(b64 ? { base64: b64, mime: "image/jpeg", dataUrl } : null);
            } catch {
              URL.revokeObjectURL(url);
              resolve(null);
            }
          };
          img.onerror = () => {
            clearTimeout(timer);
            URL.revokeObjectURL(url);
            resolve(null);
          };
          img.src = url;
        }
      );

      if (compressed) {
        return {
          id: makeUid("page"),
          filename: file.name,
          mime_type: compressed.mime,
          data_base64: compressed.base64,
          previewUrl: compressed.dataUrl,
          sizeBytes: Math.floor((compressed.base64.length * 3) / 4),
        };
      }
    } catch {
      // Fallback al contenido original
    }
  }

  const rawB64 = await readFileAsBase64Raw(file);
  const previewUrl = isImage ? `data:${mime};base64,${rawB64}` : null;
  return {
    id: makeUid("page"),
    filename: file.name,
    mime_type: mime,
    data_base64: rawB64,
    previewUrl,
    sizeBytes: file.size || Math.floor((rawB64.length * 3) / 4),
  };
}

function createEmptyPresentacion(defaultTipoCosto: "normal" | "promo" = "normal"): DraftPresentacion {
  return {
    uid: makeUid("pres"),
    producto_id: null,
    unidades_por_bulto: "1",
    tipo_costo: defaultTipoCosto,
    costo_normal_override: "",
    precio_venta: "",
    precio_venta_original: null,
    actualizar_catalogo: false,
    activar_preventista: true,
    sumar_stock: true,
    crear_nuevo: false,
    nuevo_nombre: "",
    nuevo_categoria: "Otros",
    nuevo_unidad: "Unidad",
    nuevo_precio_venta: "",
  };
}

function createEmptyManualRow(): DraftRow {
  return {
    uid: makeUid("row"),
    incluido: true,
    codigo_proveedor: "",
    descripcion_comprobante: "",
    producto_id: null,
    productSearch: "",
    vinculo_memorizado: false,
    es_informativo_cero: false,
    es_desglose: false,
    grupo_desglose: null,
    cantidad_linea_original: null,
    cantidad: "1",
    unidades_por_bulto: "1",
    importe_linea_raw: "",
    tipo_costo: "normal",
    costo_normal_override: "",
    precio_venta: "",
    precio_venta_original: null,
    actualizar_catalogo: false,
    activar_como_actual: true,
    sumar_stock: true,
    presentaciones: [],
    crear_nuevo: false,
    nuevo_nombre: "",
    nuevo_categoria: "Otros",
    nuevo_unidad: "Unidad",
    nuevo_precio_venta: "",
  };
}

export const MerchandiseReception: React.FC<MerchandiseReceptionProps> = ({
  productos,
  proveedoresExistentes,
  onRefreshCatalog,
  onAddToast,
  isDemo,
}) => {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Modo superior: Nuevo Ingreso vs Historial
  const [viewMode, setViewMode] = useState<"nuevo" | "historial">("nuevo");

  // Estado de subida multiparte
  const [pendingFiles, setPendingFiles] = useState<PendingFilePage[]>([]);
  const [isExtracting, setIsExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);

  // Estado de borrador activo (null => muestra tarjetas de entrada)
  const [hasActiveDraft, setHasActiveDraft] = useState(false);
  const [esSinBoleta, setEsSinBoleta] = useState(false);
  const [fechaRecepcion, setFechaRecepcion] = useState<string>(() => fechaHoyArgentina());
  const [preventista, setPreventista] = useState<string>("");
  const [emisorRazonSocial, setEmisorRazonSocial] = useState<string | null>(null);
  const [emisorCuit, setEmisorCuit] = useState<string | null>(null);
  const [aliasEncontrado, setAliasEncontrado] = useState<boolean>(false);
  const [recordarAlias, setRecordarAlias] = useState<boolean>(true);
  const [recordarAliasManualTouched, setRecordarAliasManualTouched] = useState<boolean>(false);
  const [isSavingAlias, setIsSavingAlias] = useState<boolean>(false);
  const [preventistaDropdownOpen, setPreventistaDropdownOpen] = useState<boolean>(false);
  const [extraSavedPreventistas, setExtraSavedPreventistas] = useState<string[]>([]);
  const preventistaBoxRef = useRef<HTMLDivElement | null>(null);
  const aliasesFetchedRef = useRef<boolean>(false);

  const [tipoComprobante, setTipoComprobante] = useState<string>("");
  const [numeroComprobante, setNumeroComprobante] = useState<string>("");
  const [condicionPagoSelect, setCondicionPagoSelect] =
    useState<CondicionPagoSelectValue>("Efectivo");
  const [mixtoEfectivoStr, setMixtoEfectivoStr] = useState<string>("");
  const [mixtoTransferenciaStr, setMixtoTransferenciaStr] = useState<string>("");
  const [totalFinalStr, setTotalFinalStr] = useState<string>("");
  const [totalFinalManualOverride, setTotalFinalManualOverride] = useState<boolean>(false);
  const [observaciones, setObservaciones] = useState<string>("");
  const [posibleDuplicado, setPosibleDuplicado] = useState<boolean>(false);
  const [diferenciaMatematica, setDiferenciaMatematica] = useState<number>(0);
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState<boolean>(false);

  // Estado del editor de Desglose de combo
  const [desgloseRowUid, setDesgloseRowUid] = useState<string | null>(null);
  const [desgloseSubs, setDesgloseSubs] = useState<DesgloseDraftSub[]>([]);
  const [desgloseError, setDesgloseError] = useState<string | null>(null);

  // Estado de Historial de Recepciones
  const [historyList, setHistoryList] = useState<ReceptionSummary[]>([]);
  const [historyResumenBackend, setHistoryResumenBackend] =
    useState<ReceptionListResumen | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyFilterProv, setHistoryFilterProv] = useState("TODOS");
  const [historySearch, setHistorySearch] = useState("");
  const [historyDesde, setHistoryDesde] = useState("");
  const [historyHasta, setHistoryHasta] = useState("");
  const [expandedDetailId, setExpandedDetailId] = useState<number | null>(null);
  const [expandedDetail, setExpandedDetail] = useState<ReceptionDetail | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<number | null>(null);

  // Lista combinada de preventistas para selector en vivo y filtro historial
  const preventistasDatalist = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of CANONICAL_PREVENTISTAS) {
      map.set(p.toLowerCase(), p);
    }
    for (const p of proveedoresExistentes) {
      if (p && p.trim()) map.set(p.trim().toLowerCase(), p.trim());
    }
    for (const prod of productos) {
      if (prod.proveedor && prod.proveedor.trim()) {
        map.set(prod.proveedor.trim().toLowerCase(), prod.proveedor.trim());
      }
      for (const sup of prod.proveedores || []) {
        if (sup.proveedor && sup.proveedor.trim()) {
          map.set(sup.proveedor.trim().toLowerCase(), sup.proveedor.trim());
        }
      }
    }
    for (const extra of extraSavedPreventistas) {
      if (extra && extra.trim()) map.set(extra.trim().toLowerCase(), extra.trim());
    }
    map.set(PROVEEDOR_SIN_BOLETA.toLowerCase(), PROVEEDOR_SIN_BOLETA);
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, "es"));
  }, [proveedoresExistentes, productos, extraSavedPreventistas]);

  const filteredPreventistas = useMemo(() => {
    const q = preventista
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .toLowerCase();
    if (!q) return preventistasDatalist;
    return preventistasDatalist.filter((p) =>
      p
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .includes(q)
    );
  }, [preventista, preventistasDatalist]);

  useEffect(() => {
    if (!preventistaDropdownOpen) return;
    const onDocDown = (ev: MouseEvent) => {
      if (preventistaBoxRef.current && !preventistaBoxRef.current.contains(ev.target as Node)) {
        setPreventistaDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, [preventistaDropdownOpen]);

  const handleFocusPreventistaInput = async () => {
    setPreventistaDropdownOpen(true);
    if (aliasesFetchedRef.current) return;
    aliasesFetchedRef.current = true;
    const api = getApiClient();
    if (typeof api.listarAliasesPreventistas === "function") {
      try {
        const res = await api.listarAliasesPreventistas();
        if (mountedRef.current && res.status === 200 && res.data?.aliases) {
          const names = res.data.aliases
            .map((a) => (a.preventista_real || "").trim())
            .filter(Boolean);
          if (names.length > 0) {
            setExtraSavedPreventistas((prev) => Array.from(new Set([...prev, ...names])));
          }
        }
      } catch {
        // Silencioso: no bloquea edición manual
      }
    }
  };

  const productosPorId = useMemo(() => {
    const map = new Map<number, Producto>();
    for (const p of productos) {
      map.set(p.id_producto, p);
    }
    return map;
  }, [productos]);

  const productosOrdenados = useMemo(() => {
    return [...productos].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  }, [productos]);

  const getProductPvpOrNull = useCallback(
    (pid: number | null | undefined, fallbackPvp?: number | null): number | null => {
      if (fallbackPvp !== undefined && fallbackPvp !== null && Number(fallbackPvp) > 0) {
        return Number(fallbackPvp);
      }
      if (pid === null || pid === undefined) return null;
      const prod = productosPorId.get(pid);
      if (!prod) return null;
      const pv = Number(prod.precio_venta ?? prod.precio_dia ?? 0);
      return Number.isFinite(pv) && pv > 0 ? pv : null;
    },
    [productosPorId]
  );

  // Cálculo reactivo de prorrateo en tiempo real (presentaciones NO suman al subtotal ni alteran prorrateo)
  const prorationInputRows = useMemo(() => {
    return rows.map((r) => ({
      incluido: r.incluido,
      cantidad: Number(r.cantidad) > 0 ? Number(r.cantidad) : 1,
      unidades_por_bulto: Number(r.unidades_por_bulto) > 0 ? Number(r.unidades_por_bulto) : 1,
      importe_linea_raw: Number(r.importe_linea_raw) > 0 ? Number(r.importe_linea_raw) : 0,
    }));
  }, [rows]);

  const parsedTotalFinalInput = useMemo(() => {
    if (esSinBoleta && !totalFinalManualOverride) return null;
    const trimmed = totalFinalStr.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [esSinBoleta, totalFinalManualOverride, totalFinalStr]);

  const liveProration = useMemo(() => {
    return calcularProrrateoLive(prorationInputRows, parsedTotalFinalInput);
  }, [prorationInputRows, parsedTotalFinalInput]);

  // Resumen reactivo para barra inferior sticky y validación en vivo de PVP vacío/<=0
  const stickySummary = useMemo(() => {
    let presentacionesCount = 0;
    let costosCount = 0;
    let pvpsCount = 0;
    let hasInvalidPvp = false;

    for (const row of rows) {
      if (!row.incluido) continue;

      if (row.crear_nuevo) {
        costosCount++;
      } else if (row.producto_id !== null && row.actualizar_catalogo) {
        costosCount++;
        const trimmed = row.precio_venta.trim();
        const pv = trimmed !== "" ? Number(trimmed) : NaN;
        if (!Number.isFinite(pv) || pv <= 0) {
          hasInvalidPvp = true;
        } else if (
          row.precio_venta_original === null ||
          Math.abs(pv - row.precio_venta_original) > 0.005
        ) {
          pvpsCount++;
        }
      }

      for (const pres of row.presentaciones) {
        presentacionesCount++;
        if (pres.crear_nuevo) {
          costosCount++;
        } else if (pres.producto_id !== null && pres.actualizar_catalogo) {
          costosCount++;
          const pTrim = pres.precio_venta.trim();
          const pVal = pTrim !== "" ? Number(pTrim) : NaN;
          if (!Number.isFinite(pVal) || pVal <= 0) {
            hasInvalidPvp = true;
          } else if (
            pres.precio_venta_original === null ||
            Math.abs(pVal - pres.precio_venta_original) > 0.005
          ) {
            pvpsCount++;
          }
        }
      }
    }

    return {
      presentacionesCount,
      costosCount,
      pvpsCount,
      hasInvalidPvp,
    };
  }, [rows]);

  // Carga del historial
  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    const api = getApiClient();
    try {
      const res = await api.listarRecepciones({
        preventista: historyFilterProv !== "TODOS" ? historyFilterProv : undefined,
        busqueda: historySearch.trim() || undefined,
        desde: historyDesde || undefined,
        hasta: historyHasta || undefined,
      });
      if (!mountedRef.current) return;
      if (res.status === 200 && res.data) {
        setHistoryList(res.data.recepciones);
        setHistoryResumenBackend(res.data.resumen ?? null);
      } else if (res.error) {
        onAddToast(res.error, "error");
      }
    } finally {
      if (mountedRef.current) setHistoryLoading(false);
    }
  }, [historyFilterProv, historySearch, historyDesde, historyHasta, onAddToast]);

  const historyResumen = useMemo<ReceptionListResumen>(() => {
    if (historyResumenBackend) return historyResumenBackend;
    return calcularResumenRecepciones(historyList);
  }, [historyResumenBackend, historyList]);

  useEffect(() => {
    if (viewMode === "historial") {
      loadHistory();
    }
  }, [viewMode, loadHistory]);

  // Manejo de archivos multiparte (PC + cámara móvil)
  const handleAddFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setExtractError(null);
    const remainingSlots = MAX_UPLOAD_FILES - pendingFiles.length;
    if (remainingSlots <= 0) {
      setExtractError(`Máximo ${MAX_UPLOAD_FILES} hojas/archivos por comprobante.`);
      return;
    }
    const toProcess = Array.from(fileList).slice(0, remainingSlots);
    const prepared: PendingFilePage[] = [];
    for (const file of toProcess) {
      try {
        const page = await prepareFileForUpload(file);
        prepared.push(page);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Error al procesar archivo.";
        setExtractError(msg);
      }
    }
    if (!mountedRef.current) return;
    if (prepared.length > 0) {
      setPendingFiles((prev) => [...prev, ...prepared].slice(0, MAX_UPLOAD_FILES));
    }
  };

  const handleRemovePendingFile = (idx: number) => {
    setPendingFiles((prev) => prev.filter((_, i) => i !== idx));
    setExtractError(null);
  };

  // Hidratar pantalla de revisión desde respuesta de Gemini
  const hydrateDraftFromExtraction = (data: ReceptionExtractResponse) => {
    const newRows: DraftRow[] = [];

    for (const item of data.items || []) {
      // Si tiene desglose memorizado multi-producto, expandir automáticamente en sub-renglones
      if (
        item.es_desglose &&
        Array.isArray(item.desglose_sugerido) &&
        item.desglose_sugerido.length > 0
      ) {
        const grupoId = makeUid("grp");
        const totalPct = item.desglose_sugerido.reduce(
          (acc, s) => acc + (Number(s.porcentaje_importe) || 0),
          0
        );
        const rawCentsTotal = Math.round((item.importe_linea_raw || 0) * 100);
        let allocatedCents = 0;

        item.desglose_sugerido.forEach((sub, sIdx) => {
          const isLast = sIdx === item.desglose_sugerido!.length - 1;
          const pct =
            totalPct > 0
              ? (Number(sub.porcentaje_importe) || 0) / totalPct
              : 1 / item.desglose_sugerido!.length;
          const subRawCents = isLast
            ? rawCentsTotal - allocatedCents
            : Math.round(rawCentsTotal * pct);
          allocatedCents += subRawCents;

          const subCant = Number(
            ((item.cantidad || 1) * (sub.multiplicador_cantidad || 1)).toFixed(4)
          );
          const subPid = sub.producto_id ?? null;
          const subPvOrig = getProductPvpOrNull(subPid, sub.precio_venta_actual);

          newRows.push({
            uid: makeUid("row"),
            incluido: item.incluido,
            codigo_proveedor: item.codigo_proveedor || "",
            descripcion_comprobante: item.descripcion,
            producto_id: subPid,
            productSearch: "",
            vinculo_memorizado: true,
            es_informativo_cero: item.es_informativo_cero,
            es_desglose: true,
            grupo_desglose: grupoId,
            cantidad_linea_original: item.cantidad || 1,
            cantidad: String(subCant > 0 ? subCant : 1),
            unidades_por_bulto: String(sub.unidades_por_bulto || 1),
            importe_linea_raw: String(Number((subRawCents / 100).toFixed(2))),
            tipo_costo: "normal",
            costo_normal_override: "",
            precio_venta: subPvOrig !== null ? String(subPvOrig) : "",
            precio_venta_original: subPvOrig,
            actualizar_catalogo: subPid != null,
            activar_como_actual: true,
            sumar_stock: true,
            presentaciones: [],
            crear_nuevo: false,
            nuevo_nombre: item.descripcion,
            nuevo_categoria: "Otros",
            nuevo_unidad: "Unidad",
            nuevo_precio_venta: "",
          });
        });
      } else {
        const mainPid = item.producto_id ?? null;
        const mainPvOrig = getProductPvpOrNull(mainPid, item.precio_venta_actual);

        const hidratadasPres: DraftPresentacion[] = [];
        const seenCardPids = new Set<number>();
        if (mainPid !== null) seenCardPids.add(mainPid);

        if (Array.isArray(item.presentaciones_sugeridas)) {
          for (const ps of item.presentaciones_sugeridas) {
            const pPid = ps.producto_id;
            if (!Number.isFinite(pPid) || seenCardPids.has(pPid)) continue;
            // Verificar que exista en el catálogo (o venga con snapshot válido del servidor)
            if (!productosPorId.has(pPid) && !ps.producto_nombre) continue;
            seenCardPids.add(pPid);
            const presPvOrig = getProductPvpOrNull(pPid, ps.precio_venta_actual);
            hidratadasPres.push({
              uid: makeUid("pres"),
              producto_id: pPid,
              unidades_por_bulto: String(ps.unidades_por_bulto || 1),
              tipo_costo: ps.tipo_costo === "promo" ? "promo" : "normal",
              costo_normal_override: "",
              precio_venta: presPvOrig !== null ? String(presPvOrig) : "",
              precio_venta_original: presPvOrig,
              actualizar_catalogo: true,
              activar_preventista: true,
              sumar_stock: true,
              crear_nuevo: false,
              nuevo_nombre: "",
              nuevo_categoria: "Otros",
              nuevo_unidad: "Unidad",
              nuevo_precio_venta: "",
            });
          }
        }

        newRows.push({
          uid: makeUid("row"),
          incluido: item.incluido,
          codigo_proveedor: item.codigo_proveedor || "",
          descripcion_comprobante: item.descripcion,
          producto_id: mainPid,
          productSearch: "",
          vinculo_memorizado: Boolean(item.vinculo_memorizado) || hidratadasPres.length > 0,
          es_informativo_cero: Boolean(item.es_informativo_cero),
          es_desglose: false,
          grupo_desglose: null,
          cantidad_linea_original: null,
          cantidad: String(item.cantidad || 1),
          unidades_por_bulto: String(item.unidades_por_bulto || 1),
          importe_linea_raw: String(item.importe_linea_raw ?? 0),
          tipo_costo: "normal",
          costo_normal_override: "",
          precio_venta: mainPvOrig !== null ? String(mainPvOrig) : "",
          precio_venta_original: mainPvOrig,
          actualizar_catalogo: mainPid != null,
          activar_como_actual: true,
          sumar_stock: true,
          presentaciones: hidratadasPres,
          crear_nuevo: false,
          nuevo_nombre: item.descripcion,
          nuevo_categoria: "Otros",
          nuevo_unidad: "Unidad",
          nuevo_precio_venta: "",
        });
      }
    }

    const hasIssuer = Boolean(data.emisor_razon_social || data.emisor_cuit);
    const foundAlias =
      data.alias_encontrado !== undefined
        ? Boolean(data.alias_encontrado)
        : Boolean(data.alias_criterio);

    setEsSinBoleta(false);
    setFechaRecepcion(data.fecha_recepcion || fechaHoyArgentina());
    setPreventista(data.preventista_sugerido || "");
    setEmisorRazonSocial(data.emisor_razon_social ?? null);
    setEmisorCuit(data.emisor_cuit ?? null);
    setAliasEncontrado(foundAlias);
    setRecordarAlias(hasIssuer);
    setRecordarAliasManualTouched(false);
    setPreventistaDropdownOpen(false);
    setTipoComprobante(data.tipo_comprobante || "");
    setNumeroComprobante(data.numero_comprobante || "");
    setCondicionPagoSelect(normalizarCondicionPagoSelect(data.condicion_pago));
    setMixtoEfectivoStr("");
    setMixtoTransferenciaStr("");
    setTotalFinalStr(data.total_final ? String(data.total_final) : "");
    setTotalFinalManualOverride(true);
    setObservaciones(data.observaciones_extraccion || "");
    setPosibleDuplicado(Boolean(data.posible_duplicado));
    setDiferenciaMatematica(Number(data.diferencia_matematica || 0));
    setRows(newRows.length > 0 ? newRows : [createEmptyManualRow()]);
    setSaveError(null);
    setDesgloseRowUid(null);
    setHasActiveDraft(true);
  };

  // Invocar Gemini API en backend (solo en memoria)
  const handleAnalyzeWithGemini = async () => {
    if (pendingFiles.length === 0 || isExtracting) return;
    setExtractError(null);
    setIsExtracting(true);
    const api = getApiClient();
    try {
      const res = await api.extraerRecepcion({
        files: pendingFiles.map((f) => ({
          mime_type: f.mime_type,
          data_base64: f.data_base64,
          filename: f.filename,
        })),
      });
      if (!mountedRef.current) return;
      if (res.status === 200 && res.data) {
        hydrateDraftFromExtraction(res.data);
        // Descartar inmediatamente archivos de la memoria del navegador
        setPendingFiles([]);
        onAddToast(
          `Comprobante analizado (${res.data.items.length} renglones detectados). Revisá antes de confirmar.`,
          "info"
        );
      } else {
        setExtractError(res.error || "No se pudo analizar el comprobante con Gemini.");
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setExtractError(err instanceof Error ? err.message : "Error de conexión al analizar.");
      }
    } finally {
      if (mountedRef.current) setIsExtracting(false);
    }
  };

  // Abrir modo Carga Manual (Sin boleta -> preventista elegible, 100% offline/local)
  const handleStartManual = () => {
    setExtractError(null);
    setSaveError(null);
    setPendingFiles([]);
    setEsSinBoleta(true);
    setFechaRecepcion(fechaHoyArgentina());
    setPreventista("");
    setEmisorRazonSocial(null);
    setEmisorCuit(null);
    setAliasEncontrado(false);
    setRecordarAlias(false);
    setRecordarAliasManualTouched(false);
    setPreventistaDropdownOpen(false);
    setTipoComprobante("SIN BOLETA");
    setNumeroComprobante("");
    setCondicionPagoSelect("Efectivo");
    setMixtoEfectivoStr("");
    setMixtoTransferenciaStr("");
    setTotalFinalStr("");
    setTotalFinalManualOverride(false);
    setObservaciones("");
    setPosibleDuplicado(false);
    setDiferenciaMatematica(0);
    setRows([createEmptyManualRow()]);
    setDesgloseRowUid(null);
    setHasActiveDraft(true);
  };

  const handleResetDraft = () => {
    setHasActiveDraft(false);
    setRows([]);
    setSaveError(null);
    setDesgloseRowUid(null);
    setPosibleDuplicado(false);
  };

  const updateRow = (uid: string, patch: Partial<DraftRow>) => {
    setRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  };

  const handleSelectProductIdForRow = (uid: string, pid: number | null) => {
    const pvOrig = getProductPvpOrNull(pid, null);
    updateRow(uid, {
      producto_id: pid,
      crear_nuevo: false,
      precio_venta: pvOrig !== null ? String(pvOrig) : "",
      precio_venta_original: pvOrig,
      actualizar_catalogo: pid !== null,
      activar_como_actual: true,
    });
  };

  // Manejo de Presentaciones Adicionales (+ Presentación)
  const handleAddPresentacion = (row: DraftRow) => {
    if (row.es_desglose) return;
    if (desgloseRowUid === row.uid) {
      setDesgloseRowUid(null);
      setDesgloseSubs([]);
    }
    const nuevaPres = createEmptyPresentacion(row.tipo_costo);
    updateRow(row.uid, {
      presentaciones: [...row.presentaciones, nuevaPres],
    });
  };

  const updatePresentacion = (
    rowUid: string,
    presUid: string,
    patch: Partial<DraftPresentacion>
  ) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.uid !== rowUid) return r;
        return {
          ...r,
          presentaciones: r.presentaciones.map((p) =>
            p.uid === presUid ? { ...p, ...patch } : p
          ),
        };
      })
    );
  };

  const handleSelectProductForPres = (rowUid: string, presUid: string, pid: number | null) => {
    const pvOrig = getProductPvpOrNull(pid, null);
    updatePresentacion(rowUid, presUid, {
      producto_id: pid,
      crear_nuevo: false,
      precio_venta: pvOrig !== null ? String(pvOrig) : "",
      precio_venta_original: pvOrig,
      actualizar_catalogo: pid !== null,
      activar_preventista: true,
    });
  };

  const handleToggleCreateNewPres = (row: DraftRow, pres: DraftPresentacion) => {
    const next = !pres.crear_nuevo;
    updatePresentacion(row.uid, pres.uid, {
      crear_nuevo: next,
      producto_id: next ? null : pres.producto_id,
      nuevo_nombre: next
        ? pres.nuevo_nombre || `${row.descripcion_comprobante} (Fracción)`.trim()
        : pres.nuevo_nombre,
      actualizar_catalogo: next ? true : pres.producto_id !== null,
      activar_preventista: true,
    });
  };

  const handleRemovePresentacion = (rowUid: string, presUid: string) => {
    setRows((prev) =>
      prev.map((r) =>
        r.uid === rowUid
          ? { ...r, presentaciones: r.presentaciones.filter((p) => p.uid !== presUid) }
          : r
      )
    );
  };

  const handlePreventistaChange = (nextVal: string) => {
    setPreventista(nextVal);
    if ((emisorRazonSocial || emisorCuit) && !recordarAliasManualTouched) {
      setRecordarAlias(true);
    }
  };

  const handleSaveAliasNow = async () => {
    const prevClean = preventista.trim();
    if (!prevClean || (!emisorRazonSocial && !emisorCuit) || isSavingAlias) return;
    const api = getApiClient();
    if (typeof api.guardarAliasPreventista !== "function") {
      onAddToast(`Asociación lista para recordar al guardar: ${prevClean}`, "info");
      return;
    }
    setIsSavingAlias(true);
    try {
      const res = await api.guardarAliasPreventista({
        preventista_real: prevClean,
        cuit: emisorCuit,
        razon_social_patron: emisorRazonSocial,
      });
      if (!mountedRef.current) return;
      if ((res.status === 200 || res.status === 201) && res.data) {
        setAliasEncontrado(true);
        setExtraSavedPreventistas((prev) => Array.from(new Set([...prev, prevClean])));
        onAddToast(
          `Alias guardado: ${emisorRazonSocial || emisorCuit} → ${prevClean}`,
          "success"
        );
      } else {
        onAddToast(res.error || "No se pudo guardar el alias.", "error");
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        onAddToast(err instanceof Error ? err.message : "Error al guardar alias.", "error");
      }
    } finally {
      if (mountedRef.current) setIsSavingAlias(false);
    }
  };

  const handleChangeMixtoEfectivo = (val: string) => {
    setMixtoEfectivoStr(val);
    const trimmed = val.trim();
    if (trimmed === "") return;
    const num = Number(trimmed);
    const totalRef = liveProration.totalFinalEfectivo;
    if (Number.isFinite(num) && num >= 0 && totalRef > 0) {
      const rest = Math.max(0, Number((totalRef - num).toFixed(2)));
      setMixtoTransferenciaStr(String(rest));
    }
  };

  const handleChangeMixtoTransferencia = (val: string) => {
    setMixtoTransferenciaStr(val);
    const trimmed = val.trim();
    if (trimmed === "") return;
    const num = Number(trimmed);
    const totalRef = liveProration.totalFinalEfectivo;
    if (Number.isFinite(num) && num >= 0 && totalRef > 0) {
      const rest = Math.max(0, Number((totalRef - num).toFixed(2)));
      setMixtoEfectivoStr(String(rest));
    }
  };

  const handleToggleCreateNew = (row: DraftRow) => {
    const next = !row.crear_nuevo;
    updateRow(row.uid, {
      crear_nuevo: next,
      producto_id: next ? null : row.producto_id,
      precio_venta: next ? "" : row.precio_venta,
      precio_venta_original: next ? null : row.precio_venta_original,
      nuevo_nombre: next ? (row.nuevo_nombre || row.descripcion_comprobante) : row.nuevo_nombre,
      actualizar_catalogo: next ? true : row.producto_id !== null,
      activar_como_actual: true,
    });
  };

  const handleRemoveRow = (uid: string) => {
    setRows((prev) => (prev.length > 1 ? prev.filter((r) => r.uid !== uid) : prev));
    if (desgloseRowUid === uid) setDesgloseRowUid(null);
  };

  // Abrir editor de Desglose de combo para un renglón (mutuamente excluyente con + Presentación)
  const handleOpenDesglose = (row: DraftRow) => {
    if (row.presentaciones.length > 0) return;
    setDesgloseError(null);
    setDesgloseRowUid(row.uid);
    setDesgloseSubs([
      {
        uid: makeUid("sub"),
        producto_id: row.producto_id,
        productSearch: "",
        cantidad: row.cantidad || "1",
        unidades_por_bulto: row.unidades_por_bulto || "1",
        porcentaje_importe: "100",
      },
    ]);
  };

  const handleAddDesgloseSub = () => {
    setDesgloseSubs((prev) => {
      const nextCount = prev.length + 1;
      const evenPct = Number((100 / nextCount).toFixed(2));
      const updated = prev.map((s) => ({ ...s, porcentaje_importe: String(evenPct) }));
      const sumSoFar = evenPct * prev.length;
      const lastPct = Number((100 - sumSoFar).toFixed(2));
      return [
        ...updated,
        {
          uid: makeUid("sub"),
          producto_id: null,
          productSearch: "",
          cantidad: "1",
          unidades_por_bulto: "1",
          porcentaje_importe: String(lastPct > 0 ? lastPct : evenPct),
        },
      ];
    });
  };

  const handleApplyDesglose = (parentUid: string) => {
    setDesgloseError(null);
    const parentRow = rows.find((r) => r.uid === parentUid);
    if (!parentRow) return;

    if (desgloseSubs.length === 0) {
      setDesgloseError("Agregá al menos un producto al desglose.");
      return;
    }

    let sumPct = 0;
    for (const s of desgloseSubs) {
      if (s.producto_id === null) {
        setDesgloseError("Seleccioná el producto del catálogo para cada componente del desglose.");
        return;
      }
      const c = Number(s.cantidad);
      const b = Number(s.unidades_por_bulto);
      const p = Number(s.porcentaje_importe);
      if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(b) || b <= 0) {
        setDesgloseError("Cantidad y Unid./Bulto deben ser mayores a 0.");
        return;
      }
      if (!Number.isFinite(p) || p <= 0) {
        setDesgloseError("El porcentaje de reparto debe ser mayor a 0.");
        return;
      }
      sumPct += p;
    }

    if (Math.abs(sumPct - 100) > 0.5) {
      setDesgloseError(`La suma de porcentajes debe ser 100% (actual: ${sumPct.toFixed(2)}%).`);
      return;
    }

    const grupoId = parentRow.grupo_desglose || makeUid("grp");
    const parentRawCents = Math.round((Number(parentRow.importe_linea_raw) || 0) * 100);
    const parentCant = Number(parentRow.cantidad) > 0 ? Number(parentRow.cantidad) : 1;
    let allocated = 0;

    const expandedRows: DraftRow[] = desgloseSubs.map((sub, idx) => {
      const isLast = idx === desgloseSubs.length - 1;
      const pctNorm = Number(sub.porcentaje_importe) / sumPct;
      const subCents = isLast ? parentRawCents - allocated : Math.round(parentRawCents * pctNorm);
      allocated += subCents;
      const pvOrig = getProductPvpOrNull(sub.producto_id, null);

      return {
        uid: makeUid("row"),
        incluido: true,
        codigo_proveedor: parentRow.codigo_proveedor,
        descripcion_comprobante: parentRow.descripcion_comprobante,
        producto_id: sub.producto_id,
        productSearch: "",
        vinculo_memorizado: parentRow.vinculo_memorizado,
        es_informativo_cero: false,
        es_desglose: true,
        grupo_desglose: grupoId,
        cantidad_linea_original: parentCant,
        cantidad: sub.cantidad,
        unidades_por_bulto: sub.unidades_por_bulto,
        importe_linea_raw: String(Number((subCents / 100).toFixed(2))),
        tipo_costo: parentRow.tipo_costo,
        costo_normal_override: "",
        precio_venta: pvOrig !== null ? String(pvOrig) : "",
        precio_venta_original: pvOrig,
        actualizar_catalogo: true,
        activar_como_actual: true,
        sumar_stock: true,
        presentaciones: [],
        crear_nuevo: false,
        nuevo_nombre: "",
        nuevo_categoria: "Otros",
        nuevo_unidad: "Unidad",
        nuevo_precio_venta: "",
      };
    });

    setRows((prev) => {
      const idx = prev.findIndex((r) => r.uid === parentUid);
      if (idx === -1) return prev;
      return [...prev.slice(0, idx), ...expandedRows, ...prev.slice(idx + 1)];
    });
    setDesgloseRowUid(null);
    setDesgloseSubs([]);
  };

  // Costo normal vigente de un producto según el preventista seleccionado
  const getExistingNormalCostForProduct = (pid: number | null): number | null => {
    if (pid === null) return null;
    const prod = productosPorId.get(pid);
    if (!prod) return null;
    const provTarget = preventista.trim().toLowerCase();
    const supMatch = (prod.proveedores || []).find(
      (s) => s.proveedor.trim().toLowerCase() === provTarget
    );
    if (supMatch) {
      return Number(supMatch.costo_normal ?? supMatch.costo ?? 0);
    }
    return Number(prod.costo_normal ?? prod.costo ?? 0);
  };

  const resolveNormalCostRef = (
    pid: number | null,
    overrideStr: string
  ): number | null => {
    const trimmed = overrideStr.trim();
    if (trimmed !== "") {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const existing = getExistingNormalCostForProduct(pid);
    return existing !== null && existing > 0 ? existing : null;
  };

  // Renderizado reutilizable del pill de margen proyectado (100% coherente con ProductAdmin.tsx)
  const renderMarginBlock = (
    marginInfo: LiveMarginInfo,
    tipoCosto: "normal" | "promo",
    testId: string
  ) => {
    if (!marginInfo.hasValidData || marginInfo.margenPct === null) {
      return (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={testId}>
          <span className="px-2.5 py-0.5 rounded-full font-mono font-bold bg-stone-200/70 dark:bg-stone-800 text-stone-500 dark:text-stone-400">
            —
          </span>
          {tipoCosto === "promo" && (
            <span className="text-[11px] text-stone-500 dark:text-stone-400 tabular-nums">
              Base normal:{" "}
              {marginInfo.baseNormalRef !== null
                ? `$${formatAr(marginInfo.baseNormalRef)}`
                : "—"}
            </span>
          )}
        </div>
      );
    }

    const isLoss = marginInfo.isLossOrEqual;
    const pillClass = isLoss
      ? "px-2.5 py-0.5 rounded-full text-xs font-extrabold tabular-nums bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/45"
      : `badge-margin ${marginInfo.margenPct >= 30 ? "margin-high" : "margin-low"}`;

    return (
      <div className="space-y-0.5" data-testid={testId}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={pillClass}>
            {formatSignedPctAr(marginInfo.margenPct)}
            {isLoss ? " · ≤ costo" : ""}
          </span>
          {marginInfo.ganancia !== null && (
            <span
              className={`text-xs font-semibold tabular-nums ${
                marginInfo.ganancia <= 0
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-stone-600 dark:text-stone-300"
              }`}
            >
              Ganancia: {marginInfo.ganancia < 0 ? "-" : ""}$
              {formatAr(Math.abs(marginInfo.ganancia))}
            </span>
          )}
        </div>

        {tipoCosto === "promo" && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] tabular-nums">
            <span className="text-stone-500 dark:text-stone-400">
              Base normal:{" "}
              <strong>
                {marginInfo.baseNormalRef !== null
                  ? `$${formatAr(marginInfo.baseNormalRef)}`
                  : "—"}
              </strong>
            </span>
            {marginInfo.realLotePct !== null && (
              <span
                className={`font-semibold ${
                  marginInfo.isRealLossOrEqual
                    ? "text-rose-600 dark:text-rose-400"
                    : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                Real lote: {formatSignedPctAr(marginInfo.realLotePct)}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  // Confirmar y Guardar Recepción
  const handleSaveReception = async () => {
    if (isSaving) return;
    setSaveError(null);

    const provFinal = preventista.trim();
    if (!provFinal) {
      setSaveError("Ingresá o seleccioná el preventista antes de guardar.");
      return;
    }

    const activePairs = rows
      .map((r, idx) => ({ row: r, computed: liveProration.items[idx] }))
      .filter(({ row }) => row.incluido);

    if (activePairs.length === 0) {
      setSaveError("Debe haber al menos un ítem incluido para guardar la recepción.");
      return;
    }

    const itemsPayload: ReceptionItemInput[] = [];
    for (let i = 0; i < activePairs.length; i++) {
      const { row, computed } = activePairs[i];
      const desc = row.descripcion_comprobante.trim();
      if (!desc) {
        setSaveError(`Renglón #${i + 1}: la descripción no puede estar vacía.`);
        return;
      }
      const cant = Number(row.cantidad);
      const bulto = Number(row.unidades_por_bulto);
      if (!Number.isFinite(cant) || cant <= 0 || !Number.isFinite(bulto) || bulto <= 0) {
        setSaveError(`Renglón #${i + 1}: cantidad y unidades/bulto deben ser mayores a 0.`);
        return;
      }

      const seenPidsInCard = new Set<number>();
      const costoFinal = computed.costo_unitario_final;
      let crearNuevoPayload = null;
      let cnOverride: number | null = null;
      let pvPayload: number | null = null;

      if (row.crear_nuevo) {
        const nom = row.nuevo_nombre.trim();
        const pv = Number(row.nuevo_precio_venta);
        if (!nom) {
          setSaveError(`Renglón #${i + 1}: ingresá el nombre del producto nuevo.`);
          return;
        }
        if (row.nuevo_precio_venta.trim() === "" || !Number.isFinite(pv) || pv <= 0) {
          setSaveError(`Renglón #${i + 1}: ingresá un precio de venta válido mayor a 0.`);
          return;
        }
        if (row.tipo_costo === "promo") {
          const cn = Number(row.costo_normal_override);
          if (!Number.isFinite(cn) || cn <= costoFinal) {
            setSaveError(
              `Renglón #${i + 1}: en Promo, el Costo Normal ($${row.costo_normal_override || 0}) debe ser estrictamente mayor al costo promocional ($${formatAr(costoFinal)}).`
            );
            return;
          }
          cnOverride = Number(cn.toFixed(2));
        }
        crearNuevoPayload = {
          nombre: nom,
          categoria: row.nuevo_categoria || "Otros",
          unidad: row.nuevo_unidad || "Unidad",
          precio_venta: Number(pv.toFixed(2)),
          costo_normal_opcional: cnOverride,
        };
      } else if (row.producto_id !== null) {
        seenPidsInCard.add(row.producto_id);
        if (row.actualizar_catalogo) {
          const pvTrim = row.precio_venta.trim();
          const pvNum = pvTrim !== "" ? Number(pvTrim) : NaN;
          if (!Number.isFinite(pvNum) || pvNum <= 0) {
            setSaveError(
              `Renglón #${i + 1}: el Precio de Venta (PVP) debe ser mayor a $0 para actualizar el catálogo.`
            );
            return;
          }
          pvPayload = Number(pvNum.toFixed(2));

          if (row.tipo_costo === "promo") {
            const overrideStr = row.costo_normal_override.trim();
            if (overrideStr !== "") {
              const cn = Number(overrideStr);
              if (!Number.isFinite(cn) || cn <= costoFinal) {
                setSaveError(
                  `Renglón #${i + 1}: el Costo Normal debe ser estrictamente mayor al costo promocional ($${formatAr(costoFinal)}).`
                );
                return;
              }
              cnOverride = Number(cn.toFixed(2));
            } else {
              const existingCn = getExistingNormalCostForProduct(row.producto_id);
              if (existingCn === null || existingCn <= costoFinal) {
                setSaveError(
                  `Renglón #${i + 1}: el producto no tiene un Costo Normal mayor a $${formatAr(costoFinal)}. Ingresá el Costo Normal (sin desc.).`
                );
                return;
              }
            }
          }
        }
      }

      // Validar y construir presentaciones adicionales del renglón
      const presentacionesPayload: ReceptionPresentacionInput[] = [];
      for (let pIdx = 0; pIdx < row.presentaciones.length; pIdx++) {
        const pres = row.presentaciones[pIdx];
        const bultoPres = Number(pres.unidades_por_bulto);
        if (!Number.isFinite(bultoPres) || bultoPres <= 0) {
          setSaveError(
            `Renglón #${i + 1} (Presentación #${pIdx + 1}): Unid./Bulto debe ser mayor a 0.`
          );
          return;
        }
        const costoPres =
          computed.importe_prorrateado > 0
            ? Number((computed.importe_prorrateado / (cant * bultoPres)).toFixed(2))
            : 0;

        let crearNuevoPresPayload = null;
        let cnPresOverride: number | null = null;
        let pvPresPayload: number | null = null;

        if (pres.crear_nuevo) {
          const nomP = pres.nuevo_nombre.trim();
          const pvP = Number(pres.nuevo_precio_venta);
          if (!nomP) {
            setSaveError(
              `Renglón #${i + 1} (Presentación #${pIdx + 1}): ingresá el nombre del producto nuevo.`
            );
            return;
          }
          if (pres.nuevo_precio_venta.trim() === "" || !Number.isFinite(pvP) || pvP <= 0) {
            setSaveError(
              `Renglón #${i + 1} (Presentación #${pIdx + 1}): ingresá un precio de venta válido mayor a 0.`
            );
            return;
          }
          if (pres.tipo_costo === "promo") {
            const cnP = Number(pres.costo_normal_override);
            if (!Number.isFinite(cnP) || cnP <= costoPres) {
              setSaveError(
                `Renglón #${i + 1} (Presentación #${pIdx + 1}): el Costo Normal debe ser mayor a $${formatAr(costoPres)}.`
              );
              return;
            }
            cnPresOverride = Number(cnP.toFixed(2));
          }
          crearNuevoPresPayload = {
            nombre: nomP,
            categoria: pres.nuevo_categoria || "Otros",
            unidad: pres.nuevo_unidad || "Unidad",
            precio_venta: Number(pvP.toFixed(2)),
            costo_normal_opcional: cnPresOverride,
          };
        } else if (pres.producto_id !== null) {
          if (seenPidsInCard.has(pres.producto_id)) {
            setSaveError(
              `Renglón #${i + 1} (Presentación #${pIdx + 1}): el producto ya está vinculado en esta misma tarjeta.`
            );
            return;
          }
          seenPidsInCard.add(pres.producto_id);

          if (pres.actualizar_catalogo) {
            const pvPTrim = pres.precio_venta.trim();
            const pvPNum = pvPTrim !== "" ? Number(pvPTrim) : NaN;
            if (!Number.isFinite(pvPNum) || pvPNum <= 0) {
              setSaveError(
                `Renglón #${i + 1} (Presentación #${pIdx + 1}): el Precio de Venta (PVP) debe ser mayor a $0.`
              );
              return;
            }
            pvPresPayload = Number(pvPNum.toFixed(2));

            if (pres.tipo_costo === "promo") {
              const ovStr = pres.costo_normal_override.trim();
              if (ovStr !== "") {
                const cnP = Number(ovStr);
                if (!Number.isFinite(cnP) || cnP <= costoPres) {
                  setSaveError(
                    `Renglón #${i + 1} (Presentación #${pIdx + 1}): el Costo Normal debe ser mayor a $${formatAr(costoPres)}.`
                  );
                  return;
                }
                cnPresOverride = Number(cnP.toFixed(2));
              } else {
                const exCnP = getExistingNormalCostForProduct(pres.producto_id);
                if (exCnP === null || exCnP <= costoPres) {
                  setSaveError(
                    `Renglón #${i + 1} (Presentación #${pIdx + 1}): ingresá un Costo Normal mayor a $${formatAr(costoPres)}.`
                  );
                  return;
                }
              }
            }
          }
        } else {
          setSaveError(
            `Renglón #${i + 1} (Presentación #${pIdx + 1}): vinculá un producto del catálogo o creá uno con + Nuevo.`
          );
          return;
        }

        const prodPresObj =
          pres.producto_id !== null ? productosPorId.get(pres.producto_id) : undefined;
        presentacionesPayload.push({
          producto_id: pres.crear_nuevo ? null : pres.producto_id,
          producto_nombre: pres.crear_nuevo
            ? pres.nuevo_nombre.trim()
            : prodPresObj?.nombre ?? null,
          crear_producto_nuevo: crearNuevoPresPayload,
          unidades_por_bulto: bultoPres,
          costo_unitario_final: costoPres,
          tipo_costo: pres.tipo_costo,
          costo_normal_override: cnPresOverride,
          precio_venta: pvPresPayload,
          actualizar_catalogo: pres.crear_nuevo ? true : pres.actualizar_catalogo,
          activar_preventista: pres.activar_preventista,
          sumar_stock: pres.sumar_stock,
        });
      }

      const prodObj = row.producto_id !== null ? productosPorId.get(row.producto_id) : undefined;
      itemsPayload.push({
        incluido: true,
        codigo_proveedor: row.codigo_proveedor.trim() || null,
        descripcion_comprobante: desc,
        producto_id: row.crear_nuevo ? null : row.producto_id,
        producto_nombre: row.crear_nuevo ? row.nuevo_nombre.trim() : prodObj?.nombre ?? null,
        crear_producto_nuevo: crearNuevoPayload,
        es_desglose: row.es_desglose,
        grupo_desglose: row.grupo_desglose,
        cantidad_linea_original: row.cantidad_linea_original,
        cantidad: cant,
        unidades_por_bulto: bulto,
        importe_linea_raw: Number((Number(row.importe_linea_raw) || 0).toFixed(2)),
        importe_prorrateado: computed.importe_prorrateado,
        costo_unitario_final: costoFinal,
        tipo_costo: row.tipo_costo,
        costo_normal_override: cnOverride,
        precio_venta: pvPayload,
        actualizar_catalogo: row.crear_nuevo ? true : row.actualizar_catalogo,
        activar_como_actual: row.activar_como_actual,
        activar_preventista: row.activar_como_actual,
        sumar_stock: row.sumar_stock,
        presentaciones: presentacionesPayload.length > 0 ? presentacionesPayload : undefined,
      });
    }

    const condicionPagoFinal = formatearCondicionPagoGuardar(
      condicionPagoSelect,
      mixtoEfectivoStr,
      mixtoTransferenciaStr
    );

    const payload: ReceptionCreateInput = {
      fecha_recepcion: fechaRecepcion || fechaHoyArgentina(),
      preventista: provFinal,
      es_sin_boleta: esSinBoleta,
      emisor_razon_social: esSinBoleta ? null : emisorRazonSocial,
      emisor_cuit: esSinBoleta ? null : emisorCuit,
      tipo_comprobante: tipoComprobante.trim() || (esSinBoleta ? "SIN BOLETA" : null),
      numero_comprobante: esSinBoleta ? null : numeroComprobante.trim() || null,
      condicion_pago: condicionPagoFinal || null,
      subtotal_raw: liveProration.sumaSubtotalesActivos,
      impuestos_percepciones: liveProration.diferenciaProrrateo,
      total_final: liveProration.totalFinalEfectivo,
      observaciones: observaciones.trim() || null,
      recordar_alias: esSinBoleta ? false : recordarAlias,
      items: itemsPayload,
    };

    setIsSaving(true);
    const api = getApiClient();
    try {
      const res = await api.guardarRecepcion(payload);
      if (!mountedRef.current) return;
      if ((res.status === 200 || res.status === 201) && res.data) {
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        const {
          costos_actualizados,
          productos_creados,
          precios_venta_actualizados = 0,
          productos_stock_actualizados = 0,
        } = res.data;
        const partes = ["Recepción guardada"];
        if (costos_actualizados > 0) {
          partes.push(
            `${costos_actualizados} ${
              costos_actualizados === 1 ? "costo actualizado" : "costos actualizados"
            }`
          );
        }
        if (precios_venta_actualizados > 0) {
          partes.push(
            `${precios_venta_actualizados} ${
              precios_venta_actualizados === 1
                ? "precio de venta actualizado"
                : "precios de venta actualizados"
            }`
          );
        }
        if (productos_stock_actualizados > 0) {
          partes.push(
            `${productos_stock_actualizados} ${
              productos_stock_actualizados === 1 ? "stock sumado" : "stocks sumados"
            }`
          );
        }
        if (productos_creados > 0) {
          partes.push(
            `${productos_creados} ${
              productos_creados === 1 ? "producto creado" : "productos creados"
            }`
          );
        }
        onAddToast(partes.join(" · "), "success");
        handleResetDraft();
        setViewMode("historial");
      } else {
        setSaveError(res.error || "No se pudo guardar la recepción.");
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setSaveError(err instanceof Error ? err.message : "Error inesperado al guardar.");
      }
    } finally {
      if (mountedRef.current) setIsSaving(false);
    }
  };

  // Historial: ver detalle expandible y eliminar
  const handleToggleDetail = async (id: number) => {
    if (expandedDetailId === id) {
      setExpandedDetailId(null);
      setExpandedDetail(null);
      return;
    }
    setLoadingDetailId(id);
    const api = getApiClient();
    try {
      const res = await api.obtenerRecepcionDetalle(id);
      if (!mountedRef.current) return;
      if (res.status === 200 && res.data) {
        setExpandedDetailId(id);
        setExpandedDetail(res.data);
      } else {
        onAddToast(res.error || "No se pudo cargar el detalle.", "error");
      }
    } finally {
      if (mountedRef.current) setLoadingDetailId(null);
    }
  };

  const handleDeleteReception = async (rec: ReceptionSummary) => {
    const ok =
      typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(
            `¿Eliminar la recepción #${rec.id} de "${rec.preventista}" ($${formatAr(rec.total_final)})?\n\nEsto borra el registro de recepción sin modificar productos ni ventas históricas.`
          )
        : true;
    if (!ok) return;

    const api = getApiClient();
    const res = await api.eliminarRecepcion(rec.id);
    if (!mountedRef.current) return;
    if (res.status === 200) {
      onAddToast(`Recepción #${rec.id} eliminada.`, "info");
      if (expandedDetailId === rec.id) {
        setExpandedDetailId(null);
        setExpandedDetail(null);
      }
      await loadHistory();
    } else {
      onAddToast(res.error || "No se pudo eliminar la recepción.", "error");
    }
  };

  const showLiveProrationBadge =
    liveProration.activosCount > 0 && Math.abs(liveProration.diferenciaProrrateo) >= 0.01;

  return (
    <div className="space-y-4" data-testid="merchandise-reception-container">
      {/* Selector de modo: Nuevo Ingreso vs Historial */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E5D9CF] dark:border-[#3A3F48]">
        <div className="inline-flex rounded-xl p-1 bg-[#F5EFE7] dark:bg-[#1D2026] border border-[#E5D9CF] dark:border-[#3A3F48]">
          <button
            type="button"
            onClick={() => setViewMode("nuevo")}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
              viewMode === "nuevo"
                ? "bg-[#C64F32] dark:bg-[#E66F50] text-white shadow-sm"
                : "text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white"
            }`}
            data-testid="reception-mode-new"
          >
            ➕ Nuevo Ingreso
          </button>
          <button
            type="button"
            onClick={() => setViewMode("historial")}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
              viewMode === "historial"
                ? "bg-[#C64F32] dark:bg-[#E66F50] text-white shadow-sm"
                : "text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white"
            }`}
            data-testid="reception-mode-history"
          >
            📋 Historial de Recepciones
          </button>
        </div>

        <span className="text-[11px] text-stone-500 dark:text-stone-400">
          {isDemo
            ? "🧪 Modo Demo: recepciones locales simuladas"
            : "🔒 Procesamiento en memoria: nunca se almacenan PDFs ni fotos"}
        </span>
      </div>

      {/* ================================================================== */}
      {/* MODO 1: NUEVO INGRESO                                              */}
      {/* ================================================================== */}
      {viewMode === "nuevo" && !hasActiveDraft && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 w-full min-w-0" data-testid="reception-entry-cards">
          {/* Tarjeta 1: Escanear / Subir Comprobante */}
          <div
            className="min-w-0 overflow-hidden box-border p-5 rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#25282E] shadow-sm space-y-4"
            data-testid="card-upload-invoice"
          >
            <div>
              <h3 className="text-base font-bold text-[#292522] dark:text-[#F4F0EA]">
                📄 Escanear / Subir Comprobante (Gemini)
              </h3>
              <p className="text-xs text-stone-500 dark:text-stone-400 mt-1">
                Subí 1 o varias hojas (PDF o fotos de celular, hasta {MAX_UPLOAD_FILES} páginas). Se leen en memoria y se descartan al instante.
              </p>
            </div>

            {extractError && (
              <div className="alert-box-error text-xs py-2 px-3" data-testid="extract-error-banner">
                ⚠️ {extractError}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <label className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-[#F5EFE7] dark:bg-[#1D2026] text-[#292522] dark:text-[#F4F0EA] border border-[#E5D9CF] dark:border-[#3A3F48] hover:border-[#C64F32] cursor-pointer transition-colors">
                📁 Seleccionar PDF / Fotos
                <input
                  type="file"
                  accept="application/pdf,image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    handleAddFiles(e.target.files);
                    e.target.value = "";
                  }}
                  data-testid="input-reception-files"
                />
              </label>

              <label className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35 hover:bg-amber-500/25 cursor-pointer transition-colors">
                📷 Tomar Foto
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    handleAddFiles(e.target.files);
                    e.target.value = "";
                  }}
                  data-testid="input-reception-camera"
                />
              </label>
            </div>

            {/* Vista previa de hojas cargadas */}
            {pendingFiles.length > 0 && (
              <div className="space-y-2" data-testid="pending-files-list">
                <div className="text-[11px] font-semibold text-stone-500 dark:text-stone-400">
                  Páginas listas ({pendingFiles.length}/{MAX_UPLOAD_FILES}):
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {pendingFiles.map((page, idx) => (
                    <div
                      key={page.id}
                      className="relative p-2 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FAF7F2] dark:bg-[#1D2026] flex flex-col items-center gap-1"
                      data-testid={`pending-file-item-${idx}`}
                    >
                      <button
                        type="button"
                        onClick={() => handleRemovePendingFile(idx)}
                        aria-label={`Quitar hoja ${idx + 1}`}
                        className="absolute -top-2 -right-2 h-6 w-6 rounded-full bg-rose-600 text-white text-xs font-bold flex items-center justify-center shadow cursor-pointer hover:bg-rose-700"
                        data-testid={`btn-remove-file-${idx}`}
                      >
                        ×
                      </button>
                      {page.previewUrl ? (
                        <img
                          src={page.previewUrl}
                          alt={`Hoja ${idx + 1}`}
                          className="h-14 w-full object-cover rounded-lg"
                        />
                      ) : (
                        <div className="h-14 w-full flex items-center justify-center rounded-lg bg-stone-200/70 dark:bg-stone-800 text-lg">
                          📑 PDF
                        </div>
                      )}
                      <span className="text-[11px] font-semibold text-stone-700 dark:text-stone-200 truncate w-full text-center">
                        Hoja {idx + 1} · {page.filename}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={handleAnalyzeWithGemini}
              disabled={pendingFiles.length === 0 || isExtracting}
              className="w-full py-2.5 px-4 rounded-xl text-sm font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer transition-opacity"
              data-testid="btn-analyze-gemini"
            >
              {isExtracting ? "⏳ Analizando con Gemini..." : "✨ Analizar con Gemini"}
            </button>
          </div>

          {/* Tarjeta 2: Carga Manual (Sin boleta) */}
          <div
            className="min-w-0 overflow-hidden box-border p-5 rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#25282E] shadow-sm flex flex-col justify-between gap-4"
            data-testid="card-manual-reception"
          >
            <div className="min-w-0">
              <h3 className="text-base font-bold text-[#292522] dark:text-[#F4F0EA]">
                📝 Carga Manual (Sin boleta)
              </h3>
              <p className="text-xs text-stone-500 dark:text-stone-400 mt-1 break-words">
                Para compras diarias o rápidas sin comprobante impreso. Funciona 100% local sin depender de Gemini API.
              </p>
              <ul className="mt-3 m-0 pl-5 list-disc space-y-1 text-xs text-stone-600 dark:text-stone-300 break-words">
                <li>Permite elegir cualquier preventista (ej. Panadería, Vendedor Ambulante, etc.)</li>
                <li>Permite anotar detalle u observación en <em>Observaciones</em></li>
                <li>Actualiza costos del catálogo y permite crear productos inline</li>
              </ul>
            </div>

            <button
              type="button"
              onClick={handleStartManual}
              className="w-full py-2.5 px-4 rounded-xl text-sm font-bold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer transition-colors"
              data-testid="btn-start-manual-reception"
            >
              📝 Carga Manual (Sin boleta)
            </button>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* PANTALLA DE REVISIÓN Y PRORRATEO                                   */}
      {/* ================================================================== */}
      {viewMode === "nuevo" && hasActiveDraft && (
        <div
          className="space-y-4 p-4 rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#25282E] shadow-sm"
          data-testid="reception-review-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E5D9CF] dark:border-[#3A3F48]">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-bold text-[#292522] dark:text-[#F4F0EA]">
                {esSinBoleta
                  ? preventista.trim()
                    ? `📝 Recepción Manual — ${preventista.trim()}`
                    : "📝 Recepción Manual"
                  : "🧾 Revisión y Prorrateo de Comprobante"}
              </h3>
              {esSinBoleta && (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35">
                  Sin boleta · Local
                </span>
              )}
              {posibleDuplicado && (
                <span
                  className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/40"
                  data-testid="badge-duplicate-warning"
                >
                  ⚠️ Posible comprobante duplicado para este preventista
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={handleResetDraft}
              className="px-3 py-1 rounded-lg text-xs font-semibold bg-stone-200/80 dark:bg-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-300 dark:hover:bg-stone-600 cursor-pointer"
              data-testid="btn-cancel-reception-draft"
            >
              ← Volver / Nueva carga
            </button>
          </div>

          {saveError && (
            <div className="alert-box-error text-xs py-2 px-3" data-testid="reception-save-error">
              ⚠️ {saveError}
            </div>
          )}

          {/* Cabecera cómoda en 2 filas (3 columnas en escritorio, 0 recortes) */}
          <div className="space-y-4">
            {/* Fila 1: Fecha de recepción | Preventista + Alias | Condición de pago + Mixto */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
              {/* Col 1: Fecha de recepción */}
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-stone-600 dark:text-stone-300 mb-1">
                  Fecha de recepción *
                </label>
                <input
                  type="date"
                  className="form-input !h-10 !py-1.5 text-sm w-full"
                  value={fechaRecepcion}
                  onChange={(e) => setFechaRecepcion(e.target.value)}
                  data-testid="input-rec-fecha"
                />
              </div>

              {/* Col 2: Preventista + Pista de Emisor y Alias Inteligente */}
              <div className="min-w-0 space-y-1.5" ref={preventistaBoxRef}>
                <label className="block text-xs font-semibold text-stone-600 dark:text-stone-300 mb-1">
                  Preventista *
                </label>
                <div className="relative">
                  <input
                    type="text"
                    className="form-input !h-10 !py-1.5 !px-3 text-sm w-full font-semibold"
                    value={preventista}
                    placeholder={
                      esSinBoleta
                        ? "Elegir preventista (ej. Panadería, Vendedor Ambulante)..."
                        : "Elegí o escribí preventista (ej: Secco, Coca Cola...)"
                    }
                    onFocus={handleFocusPreventistaInput}
                    onChange={(e) => {
                      handlePreventistaChange(e.target.value);
                      setPreventistaDropdownOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setPreventistaDropdownOpen(false);
                    }}
                    data-testid="input-rec-preventista"
                  />

                  {preventistaDropdownOpen && (
                    <div
                      className="absolute left-0 right-0 top-full mt-1 z-50 max-h-56 overflow-y-auto rounded-xl border border-[#E5D9CF] dark:border-[#4C5360] bg-white dark:bg-[#1D2026] shadow-2xl divide-y divide-[#E5D9CF]/60 dark:divide-[#3A3F48]/60"
                      data-testid="preventista-suggestions-list"
                    >
                      {preventista.trim() &&
                        !preventistasDatalist.some(
                          (p) => p.toLowerCase() === preventista.trim().toLowerCase()
                        ) && (
                          <div
                            onMouseDown={(e) => {
                              e.preventDefault();
                              handlePreventistaChange(preventista.trim());
                              setPreventistaDropdownOpen(false);
                            }}
                            className="px-3 py-2 text-xs font-bold text-[#C64F32] dark:text-[#FF8A73] bg-[#C64F32]/10 cursor-pointer"
                            data-testid="preventista-option-new"
                          >
                            ✨ Usar nuevo preventista: "{preventista.trim()}"
                          </div>
                        )}
                      {filteredPreventistas.map((p) => (
                        <div
                          key={p}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handlePreventistaChange(p);
                            setPreventistaDropdownOpen(false);
                          }}
                          className="px-3 py-2 text-xs sm:text-sm font-medium text-[#292522] dark:text-[#F4F0EA] hover:bg-[#FAF7F2] dark:hover:bg-[#25282E] cursor-pointer"
                          data-testid={`preventista-option-${p}`}
                        >
                          {p}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {!esSinBoleta && (emisorRazonSocial || emisorCuit) && (
                  <div
                    className={`p-2.5 rounded-xl border text-xs space-y-1.5 ${
                      !aliasEncontrado ||
                      (emisorRazonSocial &&
                        preventista.trim().toLowerCase() ===
                          emisorRazonSocial.trim().toLowerCase())
                        ? "bg-amber-500/10 border-amber-500/35 text-amber-900 dark:text-amber-200"
                        : "bg-emerald-500/10 border-emerald-500/30 text-stone-700 dark:text-stone-200"
                    }`}
                    data-testid="detected-issuer-hint"
                  >
                    <div className="leading-snug break-words">
                      <span className="font-semibold">Detectado en boleta:</span>{" "}
                      <span>{emisorRazonSocial || "Sin razón social"}</span>
                      {emisorCuit && (
                        <span className="font-mono"> (CUIT {emisorCuit})</span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <label className="inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={recordarAlias}
                          onChange={(e) => {
                            setRecordarAliasManualTouched(true);
                            setRecordarAlias(e.target.checked);
                          }}
                          data-testid="chk-rec-recordar-alias"
                        />
                        <span>Recordar esta asociación para futuras boletas</span>
                      </label>

                      {preventista.trim() && (
                        <button
                          type="button"
                          onClick={handleSaveAliasNow}
                          disabled={isSavingAlias}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[#F5EFE7] dark:bg-[#2B3038] text-[#292522] dark:text-[#F4F0EA] border border-[#E5D9CF] dark:border-[#4C5360] hover:border-[#C64F32] cursor-pointer disabled:opacity-50"
                          data-testid="btn-save-alias-now"
                        >
                          {isSavingAlias ? "Guardando..." : "Guardar alias ahora"}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Col 3: Condición de pago + Split opcional Mixto */}
              <div className="min-w-0 space-y-2">
                <label className="block text-xs font-semibold text-stone-600 dark:text-stone-300 mb-1">
                  Condición de pago
                </label>
                <select
                  className="form-input !h-10 !py-1.5 text-sm w-full"
                  value={condicionPagoSelect}
                  onChange={(e) =>
                    setCondicionPagoSelect(e.target.value as CondicionPagoSelectValue)
                  }
                  data-testid="select-rec-condicion"
                >
                  {CONDICIONES_PAGO_OPCIONES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                {condicionPagoSelect === "Mixto" && (
                  <div
                    className="grid grid-cols-2 gap-2 p-2.5 rounded-xl bg-[#FAF7F2] dark:bg-[#1D2026] border border-[#E5D9CF] dark:border-[#3A3F48]"
                    data-testid="mixto-split-box"
                  >
                    <div className="min-w-0">
                      <label className="block text-[11px] font-semibold text-stone-600 dark:text-stone-300 mb-1">
                        Efectivo ($)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className="form-input !h-9 !py-1 !px-2.5 text-xs w-full font-mono"
                        placeholder="Opcional"
                        value={mixtoEfectivoStr}
                        onChange={(e) => handleChangeMixtoEfectivo(e.target.value)}
                        data-testid="input-rec-mixto-efectivo"
                      />
                    </div>
                    <div className="min-w-0">
                      <label className="block text-[11px] font-semibold text-stone-600 dark:text-stone-300 mb-1">
                        Transferencia ($)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className="form-input !h-9 !py-1 !px-2.5 text-xs w-full font-mono"
                        placeholder="Opcional"
                        value={mixtoTransferenciaStr}
                        onChange={(e) => handleChangeMixtoTransferencia(e.target.value)}
                        data-testid="input-rec-mixto-transferencia"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Fila 2: N° Comprobante | Total Final ($) | Observaciones */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-stone-600 dark:text-stone-300 mb-1">
                  N° Comprobante
                </label>
                <input
                  type="text"
                  className="form-input !h-10 !py-1.5 !px-3 text-sm w-full font-mono"
                  placeholder={esSinBoleta ? "Sin boleta" : "Ej: 0001-00045812"}
                  disabled={esSinBoleta}
                  value={numeroComprobante}
                  onChange={(e) => setNumeroComprobante(e.target.value)}
                  data-testid="input-rec-comprobante"
                />
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-stone-600 dark:text-stone-300 mb-1">
                  Total Final ($) *
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  className="form-input !h-10 !py-1.5 !px-3 text-sm w-full font-bold font-mono"
                  placeholder={String(liveProration.sumaSubtotalesActivos || 0)}
                  value={
                    esSinBoleta && !totalFinalManualOverride
                      ? liveProration.sumaSubtotalesActivos > 0
                        ? String(liveProration.sumaSubtotalesActivos)
                        : ""
                      : totalFinalStr
                  }
                  onChange={(e) => {
                    setTotalFinalManualOverride(true);
                    setTotalFinalStr(e.target.value);
                  }}
                  data-testid="input-rec-total-final"
                />
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-stone-600 dark:text-stone-300 mb-1">
                  Observaciones
                </label>
                <input
                  type="text"
                  className="form-input !h-10 !py-1.5 !px-3 text-sm w-full"
                  placeholder={esSinBoleta ? "Detalle u observación (opcional)" : "Notas opcionales"}
                  value={observaciones}
                  onChange={(e) => setObservaciones(e.target.value)}
                  data-testid="input-rec-observaciones"
                />
              </div>
            </div>
          </div>

          {/* Indicador de prorrateo en vivo */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs px-3.5 py-2.5 rounded-xl bg-[#FAF7F2] dark:bg-[#1D2026] border border-[#E5D9CF] dark:border-[#3A3F48]">
            <div className="flex flex-wrap items-center gap-3">
              <span>
                Suma renglones activos: <strong>${formatAr(liveProration.sumaSubtotalesActivos)}</strong>
              </span>
              <span>
                Total Final a prorratear: <strong>${formatAr(liveProration.totalFinalEfectivo)}</strong>
              </span>
              {showLiveProrationBadge && (
                <span
                  className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-sky-500/15 text-sky-800 dark:text-sky-300 border border-sky-500/35"
                  data-testid="proration-live-badge"
                >
                  ⚖️ Prorrateo activo: {liveProration.diferenciaProrrateo >= 0 ? "+" : "-"}$
                  {formatAr(Math.abs(liveProration.diferenciaProrrateo))} (
                  {liveProration.porcentajeProrrateo >= 0 ? "+" : ""}
                  {liveProration.porcentajeProrrateo}%) distribuidos entre {liveProration.activosCount}{" "}
                  {liveProration.activosCount === 1 ? "ítem" : "ítems"}
                </span>
              )}
              {Math.abs(diferenciaMatematica) > 0.05 && (
                <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                  ℹ️ Dif. lectura original: ${formatAr(diferenciaMatematica)}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setRows((prev) => [...prev, createEmptyManualRow()])}
              className="px-3 py-1.5 rounded-lg text-xs font-bold bg-[#F5EFE7] dark:bg-[#2E333C] text-[#292522] dark:text-[#F4F0EA] border border-[#E5D9CF] dark:border-[#3A3F48] hover:border-[#C64F32] cursor-pointer"
              data-testid="btn-add-reception-row"
            >
              + Agregar renglón
            </button>
          </div>

          {/* Lista vertical de tarjetas en 3 franjas jerárquicas (SIN overflow-hidden para no recortar dropdowns) */}
          <div className="space-y-3" data-testid="reception-items-list">
            {rows.map((row, idx) => {
              const computed = liveProration.items[idx] || {
                importe_prorrateado: 0,
                costo_unitario_final: 0,
              };
              const linkedProd =
                row.producto_id !== null ? productosPorId.get(row.producto_id) : undefined;
              const existingNormalCost = getExistingNormalCostForProduct(row.producto_id);
              const needsNormalCostInput =
                row.tipo_costo === "promo" &&
                (row.crear_nuevo ||
                  existingNormalCost === null ||
                  existingNormalCost <= computed.costo_unitario_final);
              const showNormalCostInput =
                row.tipo_costo === "promo" &&
                (needsNormalCostInput || row.costo_normal_override.trim() !== "");

              const cantNum = Number(row.cantidad);
              const bultoNum = Number(row.unidades_por_bulto);
              const totalUnidades =
                Number.isFinite(cantNum) &&
                cantNum > 0 &&
                Number.isFinite(bultoNum) &&
                bultoNum > 0
                  ? Number((cantNum * bultoNum).toFixed(4))
                  : null;

              const showCostDelta =
                row.incluido &&
                linkedProd &&
                Number(linkedProd.costo || 0) > 0 &&
                computed.costo_unitario_final > 0;
              const costDiffAbs = showCostDelta
                ? computed.costo_unitario_final - Number(linkedProd!.costo)
                : 0;
              const deltaPct = showCostDelta
                ? Number(((costDiffAbs / Number(linkedProd!.costo)) * 100).toFixed(1))
                : 0;

              // Productos excluidos para el combobox principal (los ya elegidos en presentaciones)
              const mainExcludedIds = row.presentaciones
                .map((p) => p.producto_id)
                .filter((id): id is number => id !== null);

              // PVP y Margen en vivo del renglón principal
              const mainNormalRef = resolveNormalCostRef(
                row.producto_id,
                row.costo_normal_override
              );
              const mainMarginInfo = computeLiveMargin(
                row.crear_nuevo ? row.nuevo_precio_venta : row.precio_venta,
                computed.costo_unitario_final,
                row.tipo_costo,
                mainNormalRef
              );

              const pvpMainTrim = row.precio_venta.trim();
              const pvpMainNum = pvpMainTrim !== "" ? Number(pvpMainTrim) : NaN;
              const isMainPvpInvalid =
                row.incluido &&
                !row.crear_nuevo &&
                row.producto_id !== null &&
                row.actualizar_catalogo &&
                (!Number.isFinite(pvpMainNum) || pvpMainNum <= 0);
              const showMainAntes =
                !row.crear_nuevo &&
                row.producto_id !== null &&
                row.precio_venta_original !== null &&
                Number.isFinite(pvpMainNum) &&
                pvpMainNum > 0 &&
                Math.abs(pvpMainNum - row.precio_venta_original) > 0.005;

              const isDesgloseOpen = desgloseRowUid === row.uid;

              return (
                <div
                  key={row.uid}
                  className={`rounded-2xl border p-3.5 sm:p-4 space-y-3 transition-colors ${
                    row.incluido
                      ? "border-[#E5D9CF] dark:border-[#3A3F48] bg-[#FDFBF8] dark:bg-[#1F232A] shadow-sm"
                      : "border-dashed border-stone-300 dark:border-stone-700 bg-stone-100/70 dark:bg-stone-900/40 opacity-60"
                  }`}
                  data-testid={`reception-row-${idx}`}
                >
                  {/* ========================================================== */}
                  {/* FRANJA 1: Identificación y Vínculo (Header de la tarjeta)   */}
                  {/* ========================================================== */}
                  <div
                    className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start"
                    data-testid={`row-franja-1-${idx}`}
                  >
                    {/* Izquierda: Checkbox Incluir + Descripción completa + Fila compacta de badges */}
                    <div className="lg:col-span-5 min-w-0 space-y-1.5">
                      <div className="flex items-center gap-2.5">
                        <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-stone-600 dark:text-stone-300 shrink-0 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={row.incluido}
                            onChange={(e) => updateRow(row.uid, { incluido: e.target.checked })}
                            data-testid={`chk-rec-include-${idx}`}
                          />
                          <span>Incluir</span>
                        </label>
                        <input
                          type="text"
                          className="form-input !h-9 !py-1.5 !px-3 text-xs sm:text-sm font-semibold w-full min-w-0"
                          placeholder="Descripción completa del renglón en boleta"
                          value={row.descripcion_comprobante}
                          onChange={(e) =>
                            updateRow(row.uid, { descripcion_comprobante: e.target.value })
                          }
                          data-testid={`input-rec-desc-${idx}`}
                        />
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap pl-1">
                        {row.codigo_proveedor && (
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-stone-200/80 dark:bg-stone-700 text-stone-700 dark:text-stone-200">
                            Cód: {row.codigo_proveedor}
                          </span>
                        )}
                        {row.vinculo_memorizado && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                            🧠 Aprendido
                          </span>
                        )}
                        {showCostDelta && (
                          <span
                            className={`text-[11px] font-bold tabular-nums px-2 py-0.5 rounded-md ${
                              costDiffAbs > 0.005
                                ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30"
                                : costDiffAbs < -0.005
                                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30"
                                : "bg-stone-200/75 dark:bg-stone-700/75 text-stone-600 dark:text-stone-300"
                            }`}
                            data-testid={`badge-variacion-costo-${idx}`}
                          >
                            {costDiffAbs > 0.005
                              ? `▲ +${formatAr(Math.abs(deltaPct))}%`
                              : costDiffAbs < -0.005
                              ? `▼ -${formatAr(Math.abs(deltaPct))}%`
                              : "= Sin cambio"}
                          </span>
                        )}
                        {row.es_desglose && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-purple-500/15 text-purple-700 dark:text-purple-300">
                            ✂ Desglose
                          </span>
                        )}
                        {row.es_informativo_cero && (
                          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-stone-200 dark:bg-stone-700 text-stone-500">
                            Informativo $0
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Derecha: CatalogProductCombobox amplio + acciones (+ Nuevo, + Presentación, ✂ Desglosar, ×) */}
                    <div className="lg:col-span-7 min-w-0 flex flex-wrap sm:flex-nowrap items-start gap-2">
                      <div className="flex-1 min-w-[220px]">
                        {!row.crear_nuevo ? (
                          <CatalogProductCombobox
                            productos={productosOrdenados}
                            selectedProductId={row.producto_id}
                            onSelectProduct={(pid) => handleSelectProductIdForRow(row.uid, pid)}
                            rowIndex={idx}
                            excludedProductIds={mainExcludedIds}
                          />
                        ) : (
                          <div
                            className="p-3 rounded-xl border border-emerald-500/45 bg-emerald-500/10 space-y-2"
                            data-testid={`inline-new-prod-box-${idx}`}
                          >
                            <div className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                              ✨ Crear producto nuevo en catálogo
                            </div>
                            <input
                              type="text"
                              className="form-input !h-9 !py-1 !px-2.5 text-xs sm:text-sm w-full"
                              placeholder="Nombre completo del producto *"
                              value={row.nuevo_nombre}
                              onChange={(e) =>
                                updateRow(row.uid, { nuevo_nombre: e.target.value })
                              }
                              data-testid={`input-new-prod-nombre-${idx}`}
                            />
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <select
                                className="form-input !h-9 !py-1 !px-2 text-xs"
                                value={row.nuevo_categoria}
                                onChange={(e) =>
                                  updateRow(row.uid, { nuevo_categoria: e.target.value })
                                }
                                data-testid={`select-new-prod-cat-${idx}`}
                              >
                                {CATEGORIAS_CANONICAS.map((cat) => (
                                  <option key={cat} value={cat}>
                                    {cat}
                                  </option>
                                ))}
                              </select>
                              <select
                                className="form-input !h-9 !py-1 !px-2 text-xs"
                                value={row.nuevo_unidad}
                                onChange={(e) =>
                                  updateRow(row.uid, { nuevo_unidad: e.target.value })
                                }
                                data-testid={`select-new-prod-unidad-${idx}`}
                              >
                                {UNIDADES_VENTA.map((u) => (
                                  <option key={u} value={u}>
                                    {u}
                                  </option>
                                ))}
                              </select>
                              <input
                                type="number"
                                min="0.01"
                                step="any"
                                className="form-input !h-9 !py-1 !px-2.5 text-xs w-full font-mono tabular-nums"
                                placeholder="Precio Venta ($) *"
                                value={row.nuevo_precio_venta}
                                onChange={(e) =>
                                  updateRow(row.uid, { nuevo_precio_venta: e.target.value })
                                }
                                data-testid={`input-new-prod-precio-${idx}`}
                              />
                            </div>
                            <div className="pt-0.5">
                              {renderMarginBlock(
                                mainMarginInfo,
                                row.tipo_costo,
                                `margin-pill-new-${idx}`
                              )}
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap shrink-0">
                        <button
                          type="button"
                          onClick={() => handleToggleCreateNew(row)}
                          className={`h-9 px-2.5 rounded-xl text-xs font-bold cursor-pointer border transition-colors ${
                            row.crear_nuevo
                              ? "bg-stone-200 dark:bg-stone-700 text-stone-700 dark:text-stone-200 border-stone-300 dark:border-stone-600"
                              : "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25"
                          }`}
                          data-testid={`btn-inline-new-prod-${idx}`}
                        >
                          {row.crear_nuevo ? "✕ Cancelar" : "+ Nuevo"}
                        </button>

                        <button
                          type="button"
                          onClick={() => handleAddPresentacion(row)}
                          disabled={row.es_desglose}
                          title={
                            row.es_desglose
                              ? "No disponible en sub-renglones creados con Desglosar"
                              : "Agregar presentación adicional (ej. unidad suelta) usando el 100% del importe sin duplicar el gasto"
                          }
                          className="h-9 px-2.5 rounded-xl text-xs font-bold bg-[#C64F32]/15 dark:bg-[#E66F50]/20 text-[#C64F32] dark:text-[#FF9E87] border border-[#C64F32]/35 hover:bg-[#C64F32]/25 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer transition-colors"
                          data-testid={`btn-add-presentacion-${idx}`}
                        >
                          + Presentación
                        </button>

                        <button
                          type="button"
                          onClick={() => handleOpenDesglose(row)}
                          disabled={row.presentaciones.length > 0}
                          title={
                            row.presentaciones.length > 0
                              ? "Quitá las presentaciones adicionales para desglosar este renglón"
                              : "Desglosar combo en 1 o varios productos reales"
                          }
                          className="h-9 px-2.5 rounded-xl text-xs font-bold bg-purple-500/15 text-purple-800 dark:text-purple-300 border border-purple-500/35 hover:bg-purple-500/25 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer transition-colors"
                          data-testid={`btn-desglosar-${idx}`}
                        >
                          ✂ Desglosar
                        </button>

                        {rows.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveRow(row.uid)}
                            title="Quitar renglón"
                            aria-label="Quitar renglón"
                            className="h-9 w-9 rounded-xl text-sm font-bold bg-rose-500/15 text-rose-600 dark:text-rose-400 hover:bg-rose-500/25 flex items-center justify-center cursor-pointer"
                            data-testid={`btn-remove-row-${idx}`}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* ========================================================== */}
                  {/* FRANJA 2: Cálculo de Costo de Compra                       */}
                  {/* ========================================================== */}
                  <div
                    className="flex flex-wrap items-start gap-3 pt-2.5 border-t border-[#E5D9CF]/70 dark:border-[#3A3F48]/70"
                    data-testid={`row-franja-2-${idx}`}
                  >
                    {/* Cant. */}
                    <div className="w-20 sm:w-24">
                      <label className="block text-[11px] font-semibold text-stone-500 dark:text-stone-400 mb-1">
                        Cant.
                      </label>
                      <input
                        type="number"
                        min="0.01"
                        step="any"
                        className="form-input !h-9 !py-1 !px-2.5 text-xs sm:text-sm text-right font-mono tabular-nums w-full"
                        value={row.cantidad}
                        onChange={(e) => updateRow(row.uid, { cantidad: e.target.value })}
                        data-testid={`input-rec-cant-${idx}`}
                      />
                    </div>

                    {/* Unid./Bulto (÷) */}
                    <div className="w-24 sm:w-28">
                      <label className="block text-[11px] font-semibold text-stone-500 dark:text-stone-400 mb-1">
                        Unid./Bulto (÷)
                      </label>
                      <input
                        type="number"
                        min="0.01"
                        step="any"
                        className="form-input !h-9 !py-1 !px-2.5 text-xs sm:text-sm text-right font-mono tabular-nums w-full"
                        value={row.unidades_por_bulto}
                        onChange={(e) =>
                          updateRow(row.uid, { unidades_por_bulto: e.target.value })
                        }
                        data-testid={`input-rec-bulto-${idx}`}
                      />
                      {totalUnidades !== null && (
                        <div className="text-[10px] text-stone-500 dark:text-stone-400 font-mono tabular-nums text-right mt-0.5">
                          = {formatAr(totalUnidades)} u.
                        </div>
                      )}
                    </div>

                    {/* Importe ($) */}
                    <div className="w-28 sm:w-32">
                      <label className="block text-[11px] font-semibold text-stone-500 dark:text-stone-400 mb-1">
                        Importe ($)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        className="form-input !h-9 !py-1 !px-2.5 text-xs sm:text-sm text-right font-mono tabular-nums w-full"
                        placeholder="0.00"
                        value={row.importe_linea_raw}
                        onChange={(e) =>
                          updateRow(row.uid, { importe_linea_raw: e.target.value })
                        }
                        data-testid={`input-rec-importe-${idx}`}
                      />
                    </div>

                    {/* Tipo de costo + Costo Normal condicional */}
                    <div className="min-w-[130px]">
                      <label className="block text-[11px] font-semibold text-stone-500 dark:text-stone-400 mb-1">
                        Tipo de costo
                      </label>
                      <div className="flex items-center gap-2">
                        <select
                          className="form-input !h-9 !py-1 !px-2.5 text-xs w-28"
                          value={row.tipo_costo}
                          onChange={(e) =>
                            updateRow(row.uid, {
                              tipo_costo: e.target.value as "normal" | "promo",
                            })
                          }
                          data-testid={`select-rec-tipo-costo-${idx}`}
                        >
                          <option value="normal">Normal</option>
                          <option value="promo">Promo</option>
                        </select>

                        {showNormalCostInput && (
                          <input
                            type="number"
                            min="0"
                            step="any"
                            className="form-input !h-9 !py-1 !px-2.5 text-xs w-32 font-mono tabular-nums"
                            placeholder="Costo Normal ($) *"
                            value={row.costo_normal_override}
                            onChange={(e) =>
                              updateRow(row.uid, { costo_normal_override: e.target.value })
                            }
                            data-testid={`input-rec-costo-normal-${idx}`}
                          />
                        )}
                      </div>
                    </div>

                    {/* Bloque destacado: Costo Unit. Final */}
                    <div className="flex-1 min-w-[200px]">
                      <div className="px-3 py-2 rounded-xl bg-[#F5EFE7]/80 dark:bg-[#17191D] border border-[#E5D9CF] dark:border-[#3A3F48]">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-[11px] font-semibold text-stone-500 dark:text-stone-400">
                            Costo Unit. Final
                          </span>
                          <span
                            className="text-sm sm:text-base font-extrabold font-mono tabular-nums text-[#292522] dark:text-[#F4F0EA]"
                            data-testid={`cell-costo-final-${idx}`}
                          >
                            ${formatAr(computed.costo_unitario_final)}
                          </span>
                        </div>

                        {showCostDelta && linkedProd ? (
                          <div
                            className={`text-[11px] font-semibold font-mono tabular-nums mt-0.5 ${
                              deltaPct > 0
                                ? "text-rose-600 dark:text-rose-400"
                                : deltaPct < 0
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-stone-500 dark:text-stone-400"
                            }`}
                            data-testid={`cost-delta-${idx}`}
                          >
                            ${formatAr(linkedProd.costo)} → ${formatAr(computed.costo_unitario_final)} (
                            {deltaPct > 0 ? `+${deltaPct}%` : `${deltaPct}%`})
                          </div>
                        ) : row.crear_nuevo && computed.costo_unitario_final > 0 ? (
                          <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 mt-0.5">
                            Nuevo en catálogo
                          </div>
                        ) : null}

                        {row.incluido &&
                          Math.abs(
                            computed.importe_prorrateado - (Number(row.importe_linea_raw) || 0)
                          ) >= 0.01 && (
                            <div className="text-[11px] text-sky-700 dark:text-sky-300 font-mono tabular-nums mt-0.5">
                              Prorrateado: ${formatAr(computed.importe_prorrateado)}
                            </div>
                          )}
                      </div>
                    </div>
                  </div>

                  {/* ========================================================== */}
                  {/* FRANJA 3: Decisión Comercial (PVP Manual, Margen, Catálogo) */}
                  {/* ========================================================== */}
                  <div
                    className="pt-2.5 border-t border-[#E5D9CF]/80 dark:border-[#3A3F48]/80 px-2.5 py-2 rounded-xl bg-[#FAF7F2]/80 dark:bg-[#191C22]/80 flex flex-col md:flex-row md:items-center justify-between gap-3"
                    data-testid={`row-franja-3-${idx}`}
                  >
                    {!row.crear_nuevo && row.producto_id !== null ? (
                      <>
                        {/* Izquierda: Precio Venta ($) manual puro */}
                        <div className="flex flex-wrap items-center gap-2">
                          <label
                            htmlFor={`input-rec-pvp-${idx}`}
                            className="text-xs font-semibold text-stone-600 dark:text-stone-300 shrink-0"
                          >
                            Precio Venta ($):
                          </label>
                          <input
                            id={`input-rec-pvp-${idx}`}
                            type="number"
                            min="0.01"
                            step="any"
                            disabled={!row.actualizar_catalogo}
                            className={`form-input !h-9 !py-1 !px-2.5 text-xs sm:text-sm w-32 font-semibold font-mono tabular-nums text-right disabled:opacity-50 ${
                              isMainPvpInvalid ? "!border-rose-500 ring-1 ring-rose-500/40" : ""
                            }`}
                            placeholder="PVP ($)"
                            value={row.precio_venta}
                            onChange={(e) =>
                              updateRow(row.uid, { precio_venta: e.target.value })
                            }
                            data-testid={`input-rec-pvp-${idx}`}
                          />
                          {showMainAntes && row.precio_venta_original !== null && (
                            <span
                              className="text-[11px] text-stone-500 dark:text-stone-400 tabular-nums"
                              data-testid={`pvp-antes-${idx}`}
                            >
                              Antes: ${formatAr(row.precio_venta_original)}
                            </span>
                          )}
                          {isMainPvpInvalid && (
                            <span
                              className="text-[11px] font-semibold text-rose-600 dark:text-rose-400"
                              data-testid={`pvp-error-${idx}`}
                            >
                              ⚠️ Ingresá un PVP mayor a $0
                            </span>
                          )}
                        </div>

                        {/* Centro: Margen proyectado */}
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-semibold text-stone-500 dark:text-stone-400">
                            Margen proyectado:
                          </span>
                          {renderMarginBlock(
                            mainMarginInfo,
                            row.tipo_costo,
                            `margin-pill-rec-${idx}`
                          )}
                        </div>
                      </>
                    ) : row.crear_nuevo ? (
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-semibold text-stone-500 dark:text-stone-400">
                          Margen proyectado (nuevo):
                        </span>
                        {renderMarginBlock(
                          mainMarginInfo,
                          row.tipo_costo,
                          `margin-pill-rec-${idx}`
                        )}
                      </div>
                    ) : (
                      <div className="text-[11px] text-stone-500 dark:text-stone-400">
                        Vinculá un producto para editar su Precio de Venta y sincronizar costos.
                      </div>
                    )}

                    {/* Derecha: Checkboxes de sincronización con Catálogo */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 shrink-0">
                      <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={row.crear_nuevo ? true : row.actualizar_catalogo}
                          disabled={row.crear_nuevo || row.producto_id === null}
                          onChange={(e) =>
                            updateRow(row.uid, { actualizar_catalogo: e.target.checked })
                          }
                          data-testid={`chk-rec-update-cat-${idx}`}
                        />
                        <span>Actualizar catálogo</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={row.activar_como_actual}
                          onChange={(e) =>
                            updateRow(row.uid, { activar_como_actual: e.target.checked })
                          }
                          data-testid={`chk-rec-activar-${idx}`}
                        />
                        <span>Activar preventista</span>
                      </label>
                      {!row.crear_nuevo &&
                        row.producto_id !== null &&
                        esStockControlado(productosPorId.get(row.producto_id)) && (
                          <label
                            className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 cursor-pointer select-none"
                            data-testid={`label-rec-sumar-stock-${idx}`}
                          >
                            <input
                              type="checkbox"
                              checked={row.sumar_stock}
                              onChange={(e) =>
                                updateRow(row.uid, { sumar_stock: e.target.checked })
                              }
                              data-testid={`chk-rec-sumar-stock-${idx}`}
                            />
                            <span>
                              Sumar stock (+
                              {Math.round(
                                (Number(row.cantidad) || 0) *
                                  (Number(row.unidades_por_bulto) || 1) *
                                  1000
                              ) / 1000}{" "}
                              u.)
                            </span>
                          </label>
                        )}
                    </div>
                  </div>

                  {/* ========================================================== */}
                  {/* SUB-BLOQUE DE PRESENTACIONES ADICIONALES (+ Presentación)   */}
                  {/* ========================================================== */}
                  {row.presentaciones.length > 0 && (
                    <div
                      className="ml-1 sm:ml-3 pl-3 sm:pl-4 border-l-2 border-[#C64F32]/65 dark:border-[#E66F50]/65 space-y-2.5 pt-1"
                      data-testid={`presentaciones-block-${idx}`}
                    >
                      <div className="text-[11px] font-semibold text-stone-600 dark:text-stone-300">
                        📦 Presentación adicional · usa el 100% del importe ($
                        {formatAr(computed.importe_prorrateado)}) sin sumar al total
                      </div>

                      {row.presentaciones.map((pres, pIdx) => {
                        const bultoPresNum = Number(pres.unidades_por_bulto);
                        const divPres =
                          Number.isFinite(cantNum) &&
                          cantNum > 0 &&
                          Number.isFinite(bultoPresNum) &&
                          bultoPresNum > 0
                            ? Number((cantNum * bultoPresNum).toFixed(4))
                            : null;
                        const costoPres =
                          divPres !== null && computed.importe_prorrateado > 0
                            ? Number((computed.importe_prorrateado / divPres).toFixed(2))
                            : 0;

                        const linkedPresProd =
                          pres.producto_id !== null
                            ? productosPorId.get(pres.producto_id)
                            : undefined;
                        const exNormalPres = getExistingNormalCostForProduct(pres.producto_id);
                        const needsNormalPres =
                          pres.tipo_costo === "promo" &&
                          (pres.crear_nuevo ||
                            exNormalPres === null ||
                            exNormalPres <= costoPres);
                        const showNormalPresInput =
                          pres.tipo_costo === "promo" &&
                          (needsNormalPres || pres.costo_normal_override.trim() !== "");

                        const presNormalRef = resolveNormalCostRef(
                          pres.producto_id,
                          pres.costo_normal_override
                        );
                        const presMarginInfo = computeLiveMargin(
                          pres.crear_nuevo ? pres.nuevo_precio_venta : pres.precio_venta,
                          costoPres,
                          pres.tipo_costo,
                          presNormalRef
                        );

                        const pvpPresTrim = pres.precio_venta.trim();
                        const pvpPresNum = pvpPresTrim !== "" ? Number(pvpPresTrim) : NaN;
                        const isPresPvpInvalid =
                          row.incluido &&
                          !pres.crear_nuevo &&
                          pres.producto_id !== null &&
                          pres.actualizar_catalogo &&
                          (!Number.isFinite(pvpPresNum) || pvpPresNum <= 0);
                        const showPresAntes =
                          !pres.crear_nuevo &&
                          pres.producto_id !== null &&
                          pres.precio_venta_original !== null &&
                          Number.isFinite(pvpPresNum) &&
                          pvpPresNum > 0 &&
                          Math.abs(pvpPresNum - pres.precio_venta_original) > 0.005;

                        const presExcludedIds: number[] = [];
                        if (row.producto_id !== null) presExcludedIds.push(row.producto_id);
                        row.presentaciones.forEach((other, oIdx) => {
                          if (oIdx !== pIdx && other.producto_id !== null) {
                            presExcludedIds.push(other.producto_id);
                          }
                        });

                        const showPresCostDelta =
                          row.incluido &&
                          linkedPresProd &&
                          Number(linkedPresProd.costo || 0) > 0 &&
                          costoPres > 0;

                        return (
                          <div
                            key={pres.uid}
                            className="p-3 rounded-xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white/90 dark:bg-[#25282E]/90 space-y-2.5"
                            data-testid={`presentacion-row-${idx}-${pIdx}`}
                          >
                            {/* Fila A: Combobox (o + Nuevo inline) + botones + Nuevo y × */}
                            <div className="flex flex-wrap sm:flex-nowrap items-start gap-2">
                              <div className="flex-1 min-w-[210px]">
                                {!pres.crear_nuevo ? (
                                  <CatalogProductCombobox
                                    productos={productosOrdenados}
                                    selectedProductId={pres.producto_id}
                                    onSelectProduct={(pid) =>
                                      handleSelectProductForPres(row.uid, pres.uid, pid)
                                    }
                                    rowIndex={`${idx}-pres-${pIdx}`}
                                    excludedProductIds={presExcludedIds}
                                  />
                                ) : (
                                  <div
                                    className="p-2.5 rounded-xl border border-emerald-500/45 bg-emerald-500/10 space-y-2"
                                    data-testid={`inline-new-prod-box-${idx}-pres-${pIdx}`}
                                  >
                                    <div className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                                      ✨ Nueva presentación en catálogo
                                    </div>
                                    <input
                                      type="text"
                                      className="form-input !h-8 !py-1 !px-2.5 text-xs w-full"
                                      placeholder="Nombre de la presentación *"
                                      value={pres.nuevo_nombre}
                                      onChange={(e) =>
                                        updatePresentacion(row.uid, pres.uid, {
                                          nuevo_nombre: e.target.value,
                                        })
                                      }
                                      data-testid={`input-new-prod-nombre-${idx}-pres-${pIdx}`}
                                    />
                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                      <select
                                        className="form-input !h-8 !py-1 !px-2 text-xs"
                                        value={pres.nuevo_categoria}
                                        onChange={(e) =>
                                          updatePresentacion(row.uid, pres.uid, {
                                            nuevo_categoria: e.target.value,
                                          })
                                        }
                                        data-testid={`select-new-prod-cat-${idx}-pres-${pIdx}`}
                                      >
                                        {CATEGORIAS_CANONICAS.map((cat) => (
                                          <option key={cat} value={cat}>
                                            {cat}
                                          </option>
                                        ))}
                                      </select>
                                      <select
                                        className="form-input !h-8 !py-1 !px-2 text-xs"
                                        value={pres.nuevo_unidad}
                                        onChange={(e) =>
                                          updatePresentacion(row.uid, pres.uid, {
                                            nuevo_unidad: e.target.value,
                                          })
                                        }
                                        data-testid={`select-new-prod-unidad-${idx}-pres-${pIdx}`}
                                      >
                                        {UNIDADES_VENTA.map((u) => (
                                          <option key={u} value={u}>
                                            {u}
                                          </option>
                                        ))}
                                      </select>
                                      <input
                                        type="number"
                                        min="0.01"
                                        step="any"
                                        className="form-input !h-8 !py-1 !px-2.5 text-xs w-full font-mono tabular-nums"
                                        placeholder="Precio Venta ($) *"
                                        value={pres.nuevo_precio_venta}
                                        onChange={(e) =>
                                          updatePresentacion(row.uid, pres.uid, {
                                            nuevo_precio_venta: e.target.value,
                                          })
                                        }
                                        data-testid={`input-new-prod-precio-${idx}-pres-${pIdx}`}
                                      />
                                    </div>
                                  </div>
                                )}
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => handleToggleCreateNewPres(row, pres)}
                                  className={`h-8 px-2.5 rounded-lg text-xs font-bold cursor-pointer border transition-colors ${
                                    pres.crear_nuevo
                                      ? "bg-stone-200 dark:bg-stone-700 text-stone-700 dark:text-stone-200 border-stone-300 dark:border-stone-600"
                                      : "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25"
                                  }`}
                                  data-testid={`btn-inline-new-prod-${idx}-pres-${pIdx}`}
                                >
                                  {pres.crear_nuevo ? "✕ Cancelar" : "+ Nuevo"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRemovePresentacion(row.uid, pres.uid)}
                                  title="Quitar presentación"
                                  aria-label="Quitar presentación"
                                  className="h-8 w-8 rounded-lg text-sm font-bold bg-rose-500/15 text-rose-600 dark:text-rose-400 hover:bg-rose-500/25 flex items-center justify-center cursor-pointer"
                                  data-testid={`btn-remove-pres-${idx}-${pIdx}`}
                                >
                                  ×
                                </button>
                              </div>
                            </div>

                            {/* Fila B: Unid./Bulto | Costo Unit. Final | Tipo | Precio Venta ($) | Margen | Checkboxes */}
                            <div className="flex flex-wrap items-start justify-between gap-3 pt-2 border-t border-[#E5D9CF]/60 dark:border-[#3A3F48]/60">
                              <div className="flex flex-wrap items-start gap-2.5">
                                {/* Unid./Bulto (÷) */}
                                <div className="w-24">
                                  <label className="block text-[10px] font-semibold text-stone-500 dark:text-stone-400 mb-0.5">
                                    Unid./Bulto (÷)
                                  </label>
                                  <input
                                    type="number"
                                    min="0.01"
                                    step="any"
                                    className="form-input !h-8 !py-1 !px-2 text-xs text-right font-mono tabular-nums w-full"
                                    value={pres.unidades_por_bulto}
                                    onChange={(e) =>
                                      updatePresentacion(row.uid, pres.uid, {
                                        unidades_por_bulto: e.target.value,
                                      })
                                    }
                                    data-testid={`input-pres-bulto-${idx}-${pIdx}`}
                                  />
                                  {divPres !== null && (
                                    <div className="text-[10px] text-stone-500 dark:text-stone-400 font-mono tabular-nums text-right mt-0.5">
                                      = {formatAr(divPres)} u.
                                    </div>
                                  )}
                                </div>

                                {/* Costo Unit. Final */}
                                <div className="px-2.5 py-1.5 rounded-lg bg-[#F5EFE7]/80 dark:bg-[#17191D] border border-[#E5D9CF] dark:border-[#3A3F48] min-w-[135px]">
                                  <div className="text-[10px] font-semibold text-stone-500 dark:text-stone-400">
                                    Costo Unit. Final
                                  </div>
                                  <div
                                    className="text-sm font-extrabold font-mono tabular-nums text-[#292522] dark:text-[#F4F0EA]"
                                    data-testid={`cell-pres-costo-final-${idx}-${pIdx}`}
                                  >
                                    ${formatAr(costoPres)}
                                  </div>
                                  {showPresCostDelta && linkedPresProd && (
                                    <div className="text-[10px] font-mono tabular-nums text-stone-500 dark:text-stone-400">
                                      ${formatAr(linkedPresProd.costo)} → ${formatAr(costoPres)}
                                    </div>
                                  )}
                                </div>

                                {/* Tipo */}
                                <div>
                                  <label className="block text-[10px] font-semibold text-stone-500 dark:text-stone-400 mb-0.5">
                                    Tipo
                                  </label>
                                  <div className="flex items-center gap-1.5">
                                    <select
                                      className="form-input !h-8 !py-1 !px-2 text-xs w-24"
                                      value={pres.tipo_costo}
                                      onChange={(e) =>
                                        updatePresentacion(row.uid, pres.uid, {
                                          tipo_costo: e.target.value as "normal" | "promo",
                                        })
                                      }
                                      data-testid={`select-pres-tipo-costo-${idx}-${pIdx}`}
                                    >
                                      <option value="normal">Normal</option>
                                      <option value="promo">Promo</option>
                                    </select>
                                    {showNormalPresInput && (
                                      <input
                                        type="number"
                                        min="0"
                                        step="any"
                                        className="form-input !h-8 !py-1 !px-2 text-xs w-28 font-mono tabular-nums"
                                        placeholder="Costo Normal *"
                                        value={pres.costo_normal_override}
                                        onChange={(e) =>
                                          updatePresentacion(row.uid, pres.uid, {
                                            costo_normal_override: e.target.value,
                                          })
                                        }
                                        data-testid={`input-pres-costo-normal-${idx}-${pIdx}`}
                                      />
                                    )}
                                  </div>
                                </div>

                                {/* Precio Venta ($) manual */}
                                {!pres.crear_nuevo && pres.producto_id !== null && (
                                  <div>
                                    <label className="block text-[10px] font-semibold text-stone-500 dark:text-stone-400 mb-0.5">
                                      Precio Venta ($)
                                    </label>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <input
                                        type="number"
                                        min="0.01"
                                        step="any"
                                        disabled={!pres.actualizar_catalogo}
                                        className={`form-input !h-8 !py-1 !px-2 text-xs w-28 font-semibold font-mono tabular-nums text-right disabled:opacity-50 ${
                                          isPresPvpInvalid
                                            ? "!border-rose-500 ring-1 ring-rose-500/40"
                                            : ""
                                        }`}
                                        placeholder="PVP ($)"
                                        value={pres.precio_venta}
                                        onChange={(e) =>
                                          updatePresentacion(row.uid, pres.uid, {
                                            precio_venta: e.target.value,
                                          })
                                        }
                                        data-testid={`input-pres-pvp-${idx}-${pIdx}`}
                                      />
                                      {showPresAntes && pres.precio_venta_original !== null && (
                                        <span
                                          className="text-[10px] text-stone-500 dark:text-stone-400 tabular-nums"
                                          data-testid={`pvp-pres-antes-${idx}-${pIdx}`}
                                        >
                                          Antes: ${formatAr(pres.precio_venta_original)}
                                        </span>
                                      )}
                                    </div>
                                    {isPresPvpInvalid && (
                                      <div
                                        className="text-[10px] font-semibold text-rose-600 dark:text-rose-400 mt-0.5"
                                        data-testid={`pvp-pres-error-${idx}-${pIdx}`}
                                      >
                                        ⚠️ PVP requerido (&gt; $0)
                                      </div>
                                    )}
                                  </div>
                                )}

                                {/* Pill de Margen + Ganancia */}
                                {(pres.producto_id !== null || pres.crear_nuevo) && (
                                  <div className="pt-3.5">
                                    {renderMarginBlock(
                                      presMarginInfo,
                                      pres.tipo_costo,
                                      `margin-pill-pres-${idx}-${pIdx}`
                                    )}
                                  </div>
                                )}
                              </div>

                              {/* Checkboxes */}
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 sm:pt-3.5 shrink-0">
                                <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer select-none">
                                  <input
                                    type="checkbox"
                                    checked={pres.crear_nuevo ? true : pres.actualizar_catalogo}
                                    disabled={pres.crear_nuevo || pres.producto_id === null}
                                    onChange={(e) =>
                                      updatePresentacion(row.uid, pres.uid, {
                                        actualizar_catalogo: e.target.checked,
                                      })
                                    }
                                    data-testid={`chk-pres-update-cat-${idx}-${pIdx}`}
                                  />
                                  <span>Actualizar catálogo</span>
                                </label>
                                <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer select-none">
                                  <input
                                    type="checkbox"
                                    checked={pres.activar_preventista}
                                    onChange={(e) =>
                                      updatePresentacion(row.uid, pres.uid, {
                                        activar_preventista: e.target.checked,
                                      })
                                    }
                                    data-testid={`chk-pres-activar-${idx}-${pIdx}`}
                                  />
                                  <span>Activar preventista</span>
                                </label>
                                {!pres.crear_nuevo &&
                                  pres.producto_id !== null &&
                                  esStockControlado(linkedPresProd) && (
                                    <label
                                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 cursor-pointer select-none"
                                      data-testid={`label-pres-sumar-stock-${idx}-${pIdx}`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={pres.sumar_stock}
                                        onChange={(e) =>
                                          updatePresentacion(row.uid, pres.uid, {
                                            sumar_stock: e.target.checked,
                                          })
                                        }
                                        data-testid={`chk-pres-sumar-stock-${idx}-${pIdx}`}
                                      />
                                      <span>
                                        Sumar stock (+
                                        {Math.round((divPres ?? 0) * 1000) / 1000} u.)
                                      </span>
                                    </label>
                                  )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Panel inline de Desglose de Combo */}
                  {isDesgloseOpen && (
                    <div
                      className="p-3.5 rounded-xl bg-purple-500/10 border border-purple-400/50 space-y-2.5"
                      data-testid={`desglose-panel-${idx}`}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                          <strong className="text-xs text-purple-900 dark:text-purple-200">
                            ✂ Desglosar renglón: "{row.descripcion_comprobante}"
                          </strong>
                          <span className="ml-2 text-[11px] text-stone-600 dark:text-stone-300">
                            Importe prorrateado a repartir:{" "}
                            <strong>${formatAr(computed.importe_prorrateado)}</strong>
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={handleAddDesgloseSub}
                            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-purple-600 text-white hover:bg-purple-700 cursor-pointer"
                            data-testid={`btn-add-desglose-sub-${idx}`}
                          >
                            + Agregar componente
                          </button>
                          <button
                            type="button"
                            onClick={() => setDesgloseRowUid(null)}
                            className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-stone-200 dark:bg-stone-700 text-stone-700 dark:text-stone-200 cursor-pointer"
                          >
                            Cancelar
                          </button>
                        </div>
                      </div>

                      {desgloseError && (
                        <div className="alert-box-error text-xs py-1 px-2.5">
                          ⚠️ {desgloseError}
                        </div>
                      )}

                      <div className="space-y-2">
                        {desgloseSubs.map((sub, sIdx) => (
                          <div
                            key={sub.uid}
                            className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center"
                          >
                            <select
                              className="form-input sm:col-span-5 !h-9 !py-1 text-xs"
                              value={sub.producto_id ?? ""}
                              onChange={(e) => {
                                const val = e.target.value ? Number(e.target.value) : null;
                                setDesgloseSubs((prev) =>
                                  prev.map((x) =>
                                    x.uid === sub.uid ? { ...x, producto_id: val } : x
                                  )
                                );
                              }}
                              data-testid={`desglose-select-prod-${sIdx}`}
                            >
                              <option value="">Seleccionar producto real...</option>
                              {productosOrdenados.map((p) => (
                                <option key={p.id_producto} value={p.id_producto}>
                                  {p.nombre} (${formatAr(p.costo)})
                                </option>
                              ))}
                            </select>
                            <div className="sm:col-span-2 flex items-center gap-1">
                              <span className="text-[11px] text-stone-500 shrink-0">Cant:</span>
                              <input
                                type="number"
                                min="0.01"
                                step="any"
                                className="form-input !h-9 !py-1 text-xs w-full text-right font-mono"
                                value={sub.cantidad}
                                onChange={(e) =>
                                  setDesgloseSubs((prev) =>
                                    prev.map((x) =>
                                      x.uid === sub.uid ? { ...x, cantidad: e.target.value } : x
                                    )
                                  )
                                }
                                data-testid={`desglose-input-cant-${sIdx}`}
                              />
                            </div>
                            <div className="sm:col-span-2 flex items-center gap-1">
                              <span className="text-[11px] text-stone-500 shrink-0">Bulto(÷):</span>
                              <input
                                type="number"
                                min="0.01"
                                step="any"
                                className="form-input !h-9 !py-1 text-xs w-full text-right font-mono"
                                value={sub.unidades_por_bulto}
                                onChange={(e) =>
                                  setDesgloseSubs((prev) =>
                                    prev.map((x) =>
                                      x.uid === sub.uid
                                        ? { ...x, unidades_por_bulto: e.target.value }
                                        : x
                                    )
                                  )
                                }
                                data-testid={`desglose-input-bulto-${sIdx}`}
                              />
                            </div>
                            <div className="sm:col-span-2 flex items-center gap-1">
                              <span className="text-[11px] text-stone-500 shrink-0">% Imp:</span>
                              <input
                                type="number"
                                min="1"
                                max="100"
                                step="0.01"
                                className="form-input !h-9 !py-1 text-xs w-full text-right font-mono"
                                value={sub.porcentaje_importe}
                                onChange={(e) =>
                                  setDesgloseSubs((prev) =>
                                    prev.map((x) =>
                                      x.uid === sub.uid
                                        ? { ...x, porcentaje_importe: e.target.value }
                                        : x
                                    )
                                  )
                                }
                                data-testid={`desglose-input-pct-${sIdx}`}
                              />
                            </div>
                            <div className="sm:col-span-1 text-right">
                              {desgloseSubs.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setDesgloseSubs((prev) =>
                                      prev.filter((x) => x.uid !== sub.uid)
                                    )
                                  }
                                  className="px-2 py-1 rounded bg-rose-500/15 text-rose-600 text-xs font-bold cursor-pointer"
                                >
                                  ×
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleApplyDesglose(row.uid)}
                          className="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
                          data-testid={`btn-apply-desglose-${idx}`}
                        >
                          ✓ Aplicar Desglose
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Barra de Resumen Inferior Fija (sticky bottom-0) */}
          <div
            className="sticky bottom-0 z-30 -mx-4 -mb-4 px-4 py-3 rounded-b-2xl bg-white/95 dark:bg-[#25282E]/95 backdrop-blur-sm border-t border-[#E5D9CF] dark:border-[#3A3F48] shadow-[0_-4px_16px_rgba(0,0,0,0.06)] flex flex-wrap items-center justify-between gap-3"
            data-testid="reception-sticky-summary-bar"
          >
            <div className="text-xs text-stone-600 dark:text-stone-300 flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
              <span>
                Ítems activos: <strong>{liveProration.activosCount}</strong>
              </span>
              {stickySummary.presentacionesCount > 0 && (
                <>
                  <span>·</span>
                  <span>
                    Presentaciones: <strong>{stickySummary.presentacionesCount}</strong>
                  </span>
                </>
              )}
              <span>·</span>
              <span>
                Total Final:{" "}
                <strong className="text-sm text-[#292522] dark:text-[#F4F0EA]">
                  ${formatAr(liveProration.totalFinalEfectivo)}
                </strong>
              </span>
              <span>·</span>
              <span>
                A actualizar: <strong>{stickySummary.costosCount}</strong>{" "}
                {stickySummary.costosCount === 1 ? "costo" : "costos"} ·{" "}
                <strong>{stickySummary.pvpsCount}</strong>{" "}
                {stickySummary.pvpsCount === 1 ? "precio de venta" : "precios de venta"}
              </span>
            </div>
            <button
              type="button"
              onClick={handleSaveReception}
              disabled={isSaving || stickySummary.hasInvalidPvp}
              className="px-5 py-2.5 rounded-xl text-sm font-bold bg-[#C64F32] dark:bg-[#E66F50] text-white hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shadow-sm transition-opacity"
              data-testid="btn-save-reception"
            >
              {isSaving ? "Guardando..." : "✅ Confirmar y Guardar Recepción"}
            </button>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODO 2: HISTORIAL DE RECEPCIONES                                   */}
      {/* ================================================================== */}
      {viewMode === "historial" && (
        <div
          className="space-y-3 p-4 rounded-2xl border border-[#E5D9CF] dark:border-[#3A3F48] bg-white dark:bg-[#25282E] shadow-sm"
          data-testid="reception-history-panel"
        >
          {/* Barra compacta de filtros */}
          <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)]">
            <select
              className="form-input !h-8 !py-1 !px-2.5 text-xs w-full sm:w-44 shrink-0"
              value={historyFilterProv}
              onChange={(e) => setHistoryFilterProv(e.target.value)}
              data-testid="filter-rec-preventista"
            >
              <option value="TODOS">Todos los Preventistas</option>
              {preventistasDatalist.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>

            <input
              type="search"
              className="form-input !h-8 !py-1 !px-2.5 text-xs flex-1 min-w-[190px]"
              placeholder="🔍 Buscar comprobante, producto u obs..."
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              data-testid="filter-rec-search"
            />

            <div className="flex items-center gap-1.5 shrink-0">
              <input
                type="date"
                className="form-input !h-8 !py-1 !px-2 text-xs w-36"
                value={historyDesde}
                onChange={(e) => setHistoryDesde(e.target.value)}
                aria-label="Desde"
                title="Fecha desde"
                data-testid="filter-rec-desde"
              />
              <span className="text-xs text-stone-400">–</span>
              <input
                type="date"
                className="form-input !h-8 !py-1 !px-2 text-xs w-36"
                value={historyHasta}
                onChange={(e) => setHistoryHasta(e.target.value)}
                aria-label="Hasta"
                title="Fecha hasta"
                data-testid="filter-rec-hasta"
              />
            </div>

            <button
              type="button"
              onClick={loadHistory}
              className="h-8 px-3 rounded-lg text-xs font-bold bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-color)] hover:border-[#C64F32] cursor-pointer shrink-0 transition-colors"
              data-testid="btn-refresh-rec-history"
            >
              🔄 Actualizar
            </button>
          </div>

          {/* 4 Tarjetas KPI simples de gastos según filtros activos */}
          <div
            className="grid grid-cols-2 lg:grid-cols-4 gap-3"
            data-testid="reception-history-kpi-grid"
          >
            <div
              className="rounded-xl border border-[var(--terracotta-border)] bg-[var(--terracotta-soft)] p-3 shadow-sm flex flex-col justify-between"
              data-testid="kpi-rec-total"
            >
              <span className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">
                Total Gastado
              </span>
              <span className="mt-1 text-xl font-extrabold font-mono tabular-nums text-[var(--text-primary)]">
                ${formatAr(historyResumen.total_general)}
              </span>
              <span className="mt-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                {formatRecepcionesCount(historyResumen.cantidad_total)}
              </span>
            </div>

            <div
              className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3 shadow-sm flex flex-col justify-between"
              data-testid="kpi-rec-efectivo"
            >
              <span className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">
                En Efectivo
              </span>
              <span className="mt-1 text-xl font-extrabold font-mono tabular-nums text-[var(--accent-green-text)]">
                ${formatAr(historyResumen.efectivo_total)}
              </span>
              <span className="mt-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                {formatRecepcionesCount(historyResumen.efectivo_cantidad)}
              </span>
            </div>

            <div
              className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3 shadow-sm flex flex-col justify-between"
              data-testid="kpi-rec-transferencia"
            >
              <span className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">
                En Transferencia
              </span>
              <span className="mt-1 text-xl font-extrabold font-mono tabular-nums text-[var(--accent-blue-text)]">
                ${formatAr(historyResumen.transferencia_total)}
              </span>
              <span className="mt-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                {formatRecepcionesCount(historyResumen.transferencia_cantidad)}
              </span>
            </div>

            <div
              className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3 shadow-sm flex flex-col justify-between"
              data-testid="kpi-rec-mixto"
            >
              <span className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">
                Mixto
              </span>
              <span className="mt-1 text-xl font-extrabold font-mono tabular-nums text-[var(--text-primary)]">
                ${formatAr(historyResumen.mixto_total)}
              </span>
              <div className="mt-0.5 space-y-0.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                  {formatRecepcionesCount(historyResumen.mixto_cantidad)}
                </div>
                {(historyResumen.mixto_efectivo > 0 ||
                  historyResumen.mixto_transferencia > 0) && (
                  <div
                    className="text-[10px] font-mono font-semibold text-purple-700 dark:text-purple-300 tabular-nums"
                    data-testid="kpi-rec-mixto-desglose"
                  >
                    Efvo: ${formatAr(historyResumen.mixto_efectivo)} · Transf: $
                    {formatAr(historyResumen.mixto_transferencia)}
                  </div>
                )}
              </div>
            </div>
          </div>

          {historyResumen.otros_total > 0 && (
            <div
              className="inline-flex flex-wrap items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-900 dark:text-amber-200 border border-amber-500/30 tabular-nums"
              data-testid="kpi-rec-otros-pill"
            >
              <span>Otras condiciones (Cta. Cte. / Cuotas / Otro):</span>
              <strong className="font-mono">${formatAr(historyResumen.otros_total)}</strong>
              <span>({formatRecepcionesCount(historyResumen.otros_cantidad)})</span>
            </div>
          )}

          {historyLoading ? (
            <div className="py-8 text-center text-xs text-stone-500">Cargando historial...</div>
          ) : historyList.length === 0 ? (
            <div className="py-8 text-center text-xs text-stone-500" data-testid="history-empty-state">
              No hay recepciones registradas con los filtros seleccionados.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table
                className="w-full text-left text-xs border-collapse"
                data-testid="reception-history-table"
              >
                <thead>
                  <tr className="border-b border-[#E5D9CF] dark:border-[#3A3F48] text-[11px] uppercase text-stone-500 dark:text-stone-400 bg-[#FAF7F2] dark:bg-[#1D2026]">
                    <th className="py-2 px-2">Fecha recepción</th>
                    <th className="py-2 px-2">Preventista</th>
                    <th className="py-2 px-2">Comprobante / Tipo</th>
                    <th className="py-2 px-2 text-right">Ítems</th>
                    <th className="py-2 px-2 text-center">Pago</th>
                    <th className="py-2 px-2 text-right">Total Final</th>
                    <th className="py-2 px-2 text-right">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {historyList.map((rec) => {
                    const isExpanded = expandedDetailId === rec.id && expandedDetail?.id === rec.id;
                    const pagoBadge = getPagoBadgeMeta(rec.condicion_pago);
                    return (
                      <React.Fragment key={rec.id}>
                        <tr
                          className="border-b border-[#E5D9CF]/70 dark:border-[#3A3F48]/70 hover:bg-[#FAF7F2]/60 dark:hover:bg-[#1D2026]/50"
                          data-testid={`history-row-${rec.id}`}
                        >
                          <td className="py-2 px-2 font-mono">{rec.fecha_recepcion}</td>
                          <td className="py-2 px-2 font-semibold">
                            <span>{rec.preventista}</span>
                            {rec.es_sin_boleta && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                                Sin boleta
                              </span>
                            )}
                            {rec.observaciones && (
                              <div className="text-[11px] font-normal text-stone-500 dark:text-stone-400">
                                {rec.observaciones}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-2">
                            {rec.tipo_comprobante || "Comprobante"}{" "}
                            {rec.numero_comprobante ? `· ${rec.numero_comprobante}` : ""}
                          </td>
                          <td className="py-2 px-2 text-right tabular-nums">{rec.cantidad_items}</td>
                          <td className="py-2 px-2 text-center">
                            <span
                              title={pagoBadge.tooltip}
                              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${pagoBadge.className}`}
                              data-testid={`history-pago-badge-${rec.id}`}
                            >
                              {pagoBadge.label}
                            </span>
                          </td>
                          <td className="py-2 px-2 text-right font-mono font-bold tabular-nums">
                            ${formatAr(rec.total_final)}
                          </td>
                          <td className="py-2 px-2 text-right whitespace-nowrap space-x-1">
                            <button
                              type="button"
                              onClick={() => handleToggleDetail(rec.id)}
                              disabled={loadingDetailId === rec.id}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-stone-200/80 dark:bg-stone-700 hover:bg-stone-300 dark:hover:bg-stone-600 cursor-pointer"
                              data-testid={`btn-view-rec-${rec.id}`}
                            >
                              {isExpanded ? "▲ Ocultar" : "▼ Detalle"}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteReception(rec)}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-400 hover:bg-rose-500/25 cursor-pointer"
                              data-testid={`btn-delete-rec-${rec.id}`}
                            >
                              🗑️ Eliminar
                            </button>
                          </td>
                        </tr>
                        {isExpanded && expandedDetail && (
                          <tr
                            className="bg-[#FAF7F2]/80 dark:bg-[#1D2026]/80 border-b border-[#E5D9CF] dark:border-[#3A3F48]"
                            data-testid={`history-detail-${rec.id}`}
                          >
                            <td colSpan={7} className="p-3">
                              <div className="space-y-2">
                                <div className="flex flex-wrap gap-3 text-[11px] text-stone-600 dark:text-stone-300">
                                  <span>Subtotal raw: <strong>${formatAr(expandedDetail.subtotal_raw)}</strong></span>
                                  <span>Impuestos/Perc.: <strong>${formatAr(expandedDetail.impuestos_percepciones)}</strong></span>
                                  <span>Total Final: <strong>${formatAr(expandedDetail.total_final)}</strong></span>
                                  {expandedDetail.condicion_pago && (
                                    <span>Condición: <strong>{expandedDetail.condicion_pago}</strong></span>
                                  )}
                                </div>
                                <table className="w-full text-[11px] border-collapse">
                                  <thead>
                                    <tr className="border-b border-stone-300 dark:border-stone-700 text-stone-500">
                                      <th className="py-1 text-left">Comprobante</th>
                                      <th className="py-1 text-left">Producto Catálogo</th>
                                      <th className="py-1 text-right">Cant × Bulto</th>
                                      <th className="py-1 text-right">Prorrateado</th>
                                      <th className="py-1 text-right">Costo Unit.</th>
                                      <th className="py-1 text-center">Tipo</th>
                                      <th className="py-1 text-center">Catálogo</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {expandedDetail.items.map((it) => {
                                      const isPresentacion =
                                        Number(it.es_desglose) === 2 &&
                                        Number(it.importe_prorrateado || 0) === 0;
                                      return (
                                        <tr
                                          key={it.id}
                                          className="border-b border-stone-200/60 dark:border-stone-800/60"
                                        >
                                          <td className="py-1">
                                            {it.codigo_proveedor ? `[${it.codigo_proveedor}] ` : ""}
                                            {it.descripcion_comprobante}
                                            {isPresentacion && (
                                              <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#C64F32]/15 text-[#C64F32] dark:text-[#FF9E87]">
                                                Presentación
                                              </span>
                                            )}
                                          </td>
                                          <td className="py-1 font-semibold">
                                            {it.producto_nombre || "—"}
                                          </td>
                                          <td className="py-1 text-right font-mono tabular-nums">
                                            {it.cantidad} × {it.unidades_por_bulto}
                                          </td>
                                          <td className="py-1 text-right font-mono tabular-nums">
                                            {isPresentacion ? (
                                              <span className="text-stone-500 dark:text-stone-400 font-sans">
                                                — (incluido en ítem)
                                              </span>
                                            ) : (
                                              `$${formatAr(it.importe_prorrateado)}`
                                            )}
                                          </td>
                                          <td className="py-1 text-right font-mono tabular-nums font-bold">
                                            ${formatAr(it.costo_unitario_final)}
                                          </td>
                                          <td className="py-1 text-center uppercase">{it.tipo_costo}</td>
                                          <td className="py-1 text-center">
                                            {it.actualizo_catalogo ? "✅ Sí" : "—"}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
