import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import {
  ArqueoDiario,
  CierreDiario,
  CierreDiarioInput,
  Gasto,
  GastoInput,
  MetodoPagoGasto,
  ResumenGastos,
} from "../types/expenses";
import { getApiClient, isReadOnlySmokeActive, obtenerSesionGuardada } from "../services/api";
import { guardarGastoColaLocal } from "../services/db";
import { fechaHoyJujuy } from "../utils/date";

const CATEGORIAS_GASTOS = [
  "Proveedores",
  "Limpieza",
  "Servicios del local",
  "Comida",
  "Mantenimiento",
  "Retiro personal",
  "General",
];

function formatMoney(val: number): string {
  const n = Math.round(Number(val || 0) * 100) / 100;
  const clean = Math.abs(n) < 1e-9 ? 0 : n;
  return clean.toLocaleString("es-AR", {
    minimumFractionDigits: Number.isInteger(clean) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function round2(val: number): number {
  const n = Math.round(Number(val || 0) * 100) / 100;
  return Math.abs(n) < 1e-9 ? 0 : n;
}

function parseOptionalInputNum(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  return round2(n);
}

function renderInBodyPortal(node: React.ReactNode): React.ReactPortal | null {
  if (typeof document === "undefined" || !document.body) return null;
  return createPortal(node, document.body);
}

interface FieldHelpTooltipProps {
  id: string;
  fieldTitle: string;
  text: string;
  testIdPrefix: string;
}

const FieldHelpTooltip: React.FC<FieldHelpTooltipProps> = ({
  id,
  fieldTitle,
  text,
  testIdPrefix,
}) => {
  const [pinnedByClick, setPinnedByClick] = useState<boolean>(false);
  const [isHovered, setIsHovered] = useState<boolean>(false);
  const [isKeyboardFocused, setIsKeyboardFocused] = useState<boolean>(false);
  const pointerDownRef = useRef<boolean>(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const isOpen = pinnedByClick || isHovered || isKeyboardFocused;

  useEffect(() => {
    if (!pinnedByClick && !isKeyboardFocused) return;
    const handlePointerDownOutside = (ev: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setPinnedByClick(false);
        setIsKeyboardFocused(false);
      }
    };
    const handleEscape = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setPinnedByClick(false);
        setIsKeyboardFocused(false);
        setIsHovered(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDownOutside);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handlePointerDownOutside);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [pinnedByClick, isKeyboardFocused]);

  return (
    <div
      ref={containerRef}
      className="inline-flex items-center shrink-0"
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <button
        type="button"
        aria-label={`Ayuda sobre ${fieldTitle}`}
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onMouseDown={() => {
          pointerDownRef.current = true;
        }}
        onFocus={() => {
          if (!pointerDownRef.current) {
            setIsKeyboardFocused(true);
          }
        }}
        onBlur={() => {
          pointerDownRef.current = false;
          setIsKeyboardFocused(false);
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          pointerDownRef.current = false;
          setPinnedByClick((prev) => {
            const next = !prev;
            if (!next) {
              setIsHovered(false);
              setIsKeyboardFocused(false);
            }
            return next;
          });
        }}
        className={`w-5 h-5 rounded-full border border-solid inline-flex items-center justify-center text-[11px] font-extrabold leading-none transition-colors cursor-pointer select-none ${
          isOpen
            ? "border-[var(--terracotta)] bg-[var(--terracotta)] text-white"
            : "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--terracotta)] hover:text-[var(--text-primary)]"
        }`}
        data-testid={`tooltip-btn-${testIdPrefix}`}
      >
        ?
      </button>
      {isOpen && (
        <div
          id={id}
          role="tooltip"
          className="absolute left-0 right-0 bottom-full mb-2 z-30 rounded-xl border border-solid border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2.5 text-xs font-medium leading-relaxed text-[var(--text-primary)] shadow-xl"
          data-testid={`tooltip-content-${testIdPrefix}`}
        >
          {text}
        </div>
      )}
    </div>
  );
};

interface DiffBadgeInfo {
  text: string;
  className: string;
}

function buildDiffBadge(prefix: string, diff: number): DiffBadgeInfo {
  const clean = round2(diff);
  if (clean === 0) {
    return {
      text: `${prefix}: $0 (OK)`,
      className:
        "border-[var(--accent-green-border)] bg-[var(--accent-green-soft)] text-[var(--accent-green-text)]",
    };
  }
  if (clean > 0) {
    return {
      text: `${prefix}: +$${formatMoney(clean)} (Sobrante)`,
      className:
        "border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]",
    };
  }
  return {
    text: `${prefix}: -$${formatMoney(Math.abs(clean))} (Faltante)`,
    className:
      "border-[var(--accent-rose-border)] bg-[var(--accent-rose-soft)] text-[var(--accent-rose-text)]",
  };
}

interface ExpensesCashAdminProps {
  onAddToast: (mensaje: string, tipo?: "info" | "success" | "warning" | "error") => void;
  isDemo: boolean;
  onQueueChange?: () => void;
}

export const ExpensesCashAdmin: React.FC<ExpensesCashAdminProps> = ({
  onAddToast,
  isDemo,
  onQueueChange,
}) => {
  // Pestaña activa dentro del módulo
  const [activeTab, setActiveTab] = useState<"gastos" | "arqueo">("gastos");

  // ============================================================================
  // ESTADO DE GASTOS Y RETIROS
  // ============================================================================
  const [gastos, setGastos] = useState<Gasto[]>([]);
  const [resumenGastos, setResumenGastos] = useState<ResumenGastos | null>(null);
  const [isLoadingGastos, setIsLoadingGastos] = useState<boolean>(false);

  // Filtros
  const [busqueda, setBusqueda] = useState<string>("");
  const [filtroFecha, setFiltroFecha] = useState<string>("");
  const [filtroCategoria, setFiltroCategoria] = useState<string>("TODAS");
  const [mostrarAnulados, setMostrarAnulados] = useState<boolean>(false);

  // Formulario alta de gasto
  const [nuevoDetalle, setNuevoDetalle] = useState<string>("");
  const [nuevoMonto, setNuevoMonto] = useState<number>(0);
  const [nuevaCategoria, setNuevaCategoria] = useState<string>("General");
  const [nuevoMetodoPago, setNuevoMetodoPago] = useState<MetodoPagoGasto>("EFECTIVO");
  const [nuevoOrigen, setNuevoOrigen] = useState<string>("Caja general");
  const [isRegisteringGasto, setIsRegisteringGasto] = useState<boolean>(false);
  const [formGastoError, setFormGastoError] = useState<string | null>(null);

  // Modal edición de gasto
  const [editingGasto, setEditingGasto] = useState<Gasto | null>(null);
  const [editDetalle, setEditDetalle] = useState<string>("");
  const [editMonto, setEditMonto] = useState<number>(0);
  const [editCategoria, setEditCategoria] = useState<string>("General");
  const [editMetodoPago, setEditMetodoPago] = useState<MetodoPagoGasto>("EFECTIVO");
  const [editOrigen, setEditOrigen] = useState<string>("Caja general");
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Modal anulación de gasto
  const [cancellingGasto, setCancellingGasto] = useState<Gasto | null>(null);
  const [cancelMotivo, setCancelMotivo] = useState<string>("");
  const [isCancelling, setIsCancelling] = useState<boolean>(false);

  // ============================================================================
  // ESTADO DE ARQUEO Y CIERRE DIARIO (100% DRUGSTORE)
  // ============================================================================
  const [fechaArqueo, setFechaArqueo] = useState<string>(() => fechaHoyJujuy());
  const [arqueo, setArqueo] = useState<ArqueoDiario | null>(null);
  const [isLoadingArqueo, setIsLoadingArqueo] = useState<boolean>(false);

  // Saldos iniciales manuales (solo editables si !tiene_cierre_anterior)
  const [cambioInicialManualStr, setCambioInicialManualStr] = useState<string>("0");
  const [cajaGeneralAnteriorManualStr, setCajaGeneralAnteriorManualStr] = useState<string>("0");
  const [saldoDigitalAnteriorManualStr, setSaldoDigitalAnteriorManualStr] = useState<string>("0");

  // Declaración real del día (4 cuadros)
  const [paseCajaGeneralInput, setPaseCajaGeneralInput] = useState<string>("");
  const [cambioDejadoInput, setCambioDejadoInput] = useState<string>("");
  const [cajaGeneralRealStr, setCajaGeneralRealStr] = useState<string>("");
  const [transferenciasRealesStr, setTransferenciasRealesStr] = useState<string>("");

  // Notas, responsable e historial
  const [observacionesCierre, setObservacionesCierre] = useState<string>("");
  const [cerradoPor, setCerradoPor] = useState<string>(() => {
    const sesion = obtenerSesionGuardada();
    const display = sesion?.user?.display_name;
    if (display === "Alan" || display === "Yilda") return display;
    const uname = sesion?.user?.username?.toLowerCase();
    if (uname === "yilda") return "Yilda";
    return "Alan";
  });
  const [isSavingCierre, setIsSavingCierre] = useState<boolean>(false);
  const [cierrePrevio, setCierrePrevio] = useState<CierreDiario | null>(null);
  const [historialCierres, setHistorialCierres] = useState<CierreDiario[]>([]);
  const [detalleCierreModal, setDetalleCierreModal] = useState<CierreDiario | null>(null);

  const isMountedRef = useRef(true);
  const submittingGastoRef = useRef<boolean>(false);
  const submittingCierreRef = useRef<boolean>(false);
  const pendingIdempotencyKeyRef = useRef<string | null>(null);
  const lastGastoSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Cerrar modal de detalle de cierre con Escape
  useEffect(() => {
    if (!detalleCierreModal) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setDetalleCierreModal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detalleCierreModal]);

  // ============================================================================
  // CARGA DE DATOS DE GASTOS
  // ============================================================================
  const cargarGastos = useCallback(async () => {
    setIsLoadingGastos(true);
    const api = getApiClient();
    try {
      const [res, resResumen] = await Promise.all([
        api.obtenerGastos(
          filtroFecha || undefined,
          filtroCategoria !== "TODAS" ? filtroCategoria : undefined,
          mostrarAnulados
        ),
        api.obtenerResumenGastos(filtroFecha || undefined),
      ]);
      if (!isMountedRef.current) return;
      if (res.status === 200 && res.data) {
        setGastos(res.data.gastos);
      } else {
        onAddToast(res.error || "Error al cargar gastos.", "error");
      }
      if (resResumen.status === 200 && resResumen.data) {
        setResumenGastos(resResumen.data);
      }
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const msg = err instanceof Error ? err.message : "Error inesperado al cargar gastos.";
      onAddToast(msg, "error");
    } finally {
      if (isMountedRef.current) {
        setIsLoadingGastos(false);
      }
    }
  }, [filtroFecha, filtroCategoria, mostrarAnulados, onAddToast]);

  useEffect(() => {
    if (activeTab === "gastos") {
      cargarGastos();
    }
  }, [activeTab, cargarGastos]);

  // ============================================================================
  // CARGA DE ARQUEO E HISTORIAL DE CIERRES
  // ============================================================================
  const cargarArqueoYCierres = useCallback(async () => {
    setIsLoadingArqueo(true);
    const api = getApiClient();
    try {
      const [resArqueo, resListaCierres] = await Promise.all([
        api.obtenerArqueoDiario(fechaArqueo),
        api.listarCierres(30, 0),
      ]);
      if (!isMountedRef.current) return;

      if (resArqueo.status === 200 && resArqueo.data) {
        const arq = resArqueo.data;
        setArqueo(arq);

        const existente = arq.cierre_existente || null;
        setCierrePrevio(existente);

        if (!arq.tiene_cierre_anterior) {
          setCambioInicialManualStr(String(arq.cambio_inicial ?? 0));
          setCajaGeneralAnteriorManualStr(String(arq.caja_general_anterior ?? 0));
          setSaldoDigitalAnteriorManualStr(String(arq.saldo_digital_anterior ?? 0));
        }

        if (existente && existente.es_cierre_v2 === 1) {
          setPaseCajaGeneralInput(String(existente.pase_caja_general ?? 0));
          setCambioDejadoInput(String(existente.cambio_dejado_cajon ?? 0));
          setCajaGeneralRealStr(String(existente.caja_general_real ?? 0));
          setTransferenciasRealesStr(String(existente.transferencias_reales ?? 0));
          setObservacionesCierre(existente.observaciones || "");
          if (existente.responsable || existente.cerrado_por) {
            const resp = existente.responsable || existente.cerrado_por || "";
            if (resp === "Alan" || resp === "Yilda" || resp === "sistema") {
              setCerradoPor(resp);
            }
          }
        } else if (existente) {
          setPaseCajaGeneralInput(String(existente.efectivo_contado ?? 0));
          setCambioDejadoInput("0");
          setCajaGeneralRealStr("");
          setTransferenciasRealesStr("");
          setObservacionesCierre(existente.observaciones || "");
        } else {
          setPaseCajaGeneralInput("");
          setCambioDejadoInput("");
          setCajaGeneralRealStr("");
          setTransferenciasRealesStr("");
          setObservacionesCierre("");
        }
      } else {
        onAddToast(resArqueo.error || "Error al calcular arqueo diario.", "error");
      }

      if (resListaCierres.status === 200 && resListaCierres.data) {
        setHistorialCierres(resListaCierres.data);
      }
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const msg = err instanceof Error ? err.message : "Error al consultar arqueo.";
      onAddToast(msg, "error");
    } finally {
      if (isMountedRef.current) {
        setIsLoadingArqueo(false);
      }
    }
  }, [fechaArqueo, onAddToast]);

  useEffect(() => {
    if (activeTab === "arqueo") {
      cargarArqueoYCierres();
    }
  }, [activeTab, cargarArqueoYCierres]);

  // ============================================================================
  // REGISTRAR GASTO
  // ============================================================================
  const handleRegistrarGasto = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (submittingGastoRef.current || isRegisteringGasto) return;
    setFormGastoError(null);

    const det = nuevoDetalle.trim();
    if (!det) {
      setFormGastoError("El concepto o detalle del gasto es obligatorio.");
      return;
    }
    if (nuevoMonto <= 0) {
      setFormGastoError("El importe del gasto debe ser mayor a $0.");
      return;
    }

    submittingGastoRef.current = true;
    setIsRegisteringGasto(true);
    const api = getApiClient();
    const montoRedondeado = Math.round(nuevoMonto);
    const origenFinal =
      nuevoMetodoPago === "TRANSFERENCIA"
        ? "Banco / Transferencia"
        : nuevoOrigen === "Caja diaria"
        ? "Caja diaria"
        : "Caja general";

    const currentSignature = `${det}|${montoRedondeado}|${nuevaCategoria}|${origenFinal}|${nuevoMetodoPago}`;
    if (!pendingIdempotencyKeyRef.current || lastGastoSignatureRef.current !== currentSignature) {
      pendingIdempotencyKeyRef.current =
        "gst-" + Date.now().toString(36) + "-" + Math.random().toString(36).substring(2, 9);
      lastGastoSignatureRef.current = currentSignature;
    }
    try {
      const payload: GastoInput = {
        detalle: det,
        monto_salida: montoRedondeado,
        tipo: nuevaCategoria,
        origen_fondos: origenFinal,
        metodo_pago: nuevoMetodoPago,
        idempotency_key: pendingIdempotencyKeyRef.current,
      };

      const res = await api.registrarGasto(payload);
      if ((res.status === 201 || res.status === 200) && res.data) {
        pendingIdempotencyKeyRef.current = null;
        lastGastoSignatureRef.current = null;
        const msgExito =
          res.status === 200
            ? `Gasto confirmado (reintento idempotente): ${res.data.detalle} ($${res.data.monto_salida.toLocaleString("es-AR")})`
            : `Gasto registrado: ${res.data.detalle} ($${res.data.monto_salida.toLocaleString("es-AR")})`;
        onAddToast(msgExito, "success");
        setNuevoDetalle("");
        setNuevoMonto(0);
        setNuevaCategoria("General");
        await cargarGastos();
      } else if (
        !isDemo &&
        !isReadOnlySmokeActive(api) &&
        !(res.error && res.error.includes("READ_ONLY_SMOKE_MODE")) &&
        (res.status === 0 || res.status === 502 || res.status === 503 || res.status === 504)
      ) {
        await guardarGastoColaLocal(payload);
        pendingIdempotencyKeyRef.current = null;
        lastGastoSignatureRef.current = null;
        if (onQueueChange) {
          onQueueChange();
        }
        onAddToast(
          `Sin conexión con el servidor: Gasto "${payload.detalle}" ($${payload.monto_salida.toLocaleString("es-AR")}) guardado en cola local para sincronización automática.`,
          "warning"
        );
        setNuevoDetalle("");
        setNuevoMonto(0);
        setNuevaCategoria("General");
      } else {
        setFormGastoError(res.error || "Error al registrar el gasto.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error inesperado.";
      setFormGastoError(msg);
    } finally {
      submittingGastoRef.current = false;
      if (isMountedRef.current) {
        setIsRegisteringGasto(false);
      }
    }
  };

  // ============================================================================
  // EDITAR GASTO
  // ============================================================================
  const handleOpenEditGasto = (gasto: Gasto) => {
    setEditingGasto(gasto);
    setEditDetalle(gasto.detalle);
    setEditMonto(gasto.monto_salida);
    setEditCategoria(gasto.tipo);
    setEditMetodoPago(gasto.metodo_pago);
    if (gasto.metodo_pago === "TRANSFERENCIA") {
      setEditOrigen("Banco / Transferencia");
    } else if (String(gasto.origen_fondos || "").trim().toLowerCase() === "caja general") {
      setEditOrigen("Caja general");
    } else {
      setEditOrigen("Caja diaria");
    }
    setEditError(null);
  };

  const handleSaveEditGasto = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!editingGasto) return;
    setEditError(null);

    const det = editDetalle.trim();
    if (!det) {
      setEditError("El concepto del gasto no puede estar vacío.");
      return;
    }
    if (editMonto <= 0) {
      setEditError("El importe del gasto debe ser mayor a cero.");
      return;
    }

    setIsSavingEdit(true);
    const api = getApiClient();
    try {
      const payload: GastoInput = {
        detalle: det,
        monto_salida: Math.round(editMonto),
        tipo: editCategoria,
        metodo_pago: editMetodoPago,
        origen_fondos:
          editMetodoPago === "TRANSFERENCIA"
            ? "Banco / Transferencia"
            : editOrigen === "Caja diaria"
            ? "Caja diaria"
            : "Caja general",
      };

      const res = await api.editarGasto(editingGasto.id, payload);
      if (res.status === 200 && res.data) {
        onAddToast(`Gasto #${editingGasto.id} actualizado con éxito.`, "success");
        setEditingGasto(null);
        await cargarGastos();
      } else {
        setEditError(res.error || "Error al editar gasto.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error inesperado al editar.";
      setEditError(msg);
    } finally {
      if (isMountedRef.current) {
        setIsSavingEdit(false);
      }
    }
  };

  // ============================================================================
  // ANULAR GASTO
  // ============================================================================
  const handleConfirmCancelGasto = async () => {
    if (!cancellingGasto) return;
    setIsCancelling(true);
    const api = getApiClient();
    try {
      const res = await api.anularGasto(cancellingGasto.id, cancelMotivo);
      if (res.status === 200) {
        onAddToast(`Gasto #${cancellingGasto.id} anulado lógicamente.`, "warning");
        setCancellingGasto(null);
        setCancelMotivo("");
        await cargarGastos();
      } else {
        onAddToast(res.error || "Error al anular gasto.", "error");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error inesperado al anular.";
      onAddToast(msg, "error");
    } finally {
      if (isMountedRef.current) {
        setIsCancelling(false);
      }
    }
  };

  // ============================================================================
  // CÁLCULOS EN VIVO DEL ARQUEO 100% DRUGSTORE
  // ============================================================================
  const cambioInicialEfectivo = useMemo(() => {
    if (!arqueo) return 0;
    if (arqueo.tiene_cierre_anterior) return round2(arqueo.cambio_inicial);
    return Math.max(0, parseOptionalInputNum(cambioInicialManualStr) ?? 0);
  }, [arqueo, cambioInicialManualStr]);

  const cajaGeneralAnteriorEfectiva = useMemo(() => {
    if (!arqueo) return 0;
    if (arqueo.tiene_cierre_anterior) return round2(arqueo.caja_general_anterior);
    return Math.max(0, parseOptionalInputNum(cajaGeneralAnteriorManualStr) ?? 0);
  }, [arqueo, cajaGeneralAnteriorManualStr]);

  const saldoDigitalAnteriorEfectivo = useMemo(() => {
    if (!arqueo) return 0;
    if (arqueo.tiene_cierre_anterior) return round2(arqueo.saldo_digital_anterior ?? 0);
    return parseOptionalInputNum(saldoDigitalAnteriorManualStr) ?? 0;
  }, [arqueo, saldoDigitalAnteriorManualStr]);

  const efectivoEsperadoCajonLive = useMemo(() => {
    if (!arqueo) return 0;
    return round2(
      cambioInicialEfectivo + arqueo.ventas_efectivo_drugstore - arqueo.gastos_caja_diaria
    );
  }, [arqueo, cambioInicialEfectivo]);

  const paseCajaGeneralNum = useMemo(
    () => parseOptionalInputNum(paseCajaGeneralInput),
    [paseCajaGeneralInput]
  );
  const cambioDejadoNum = useMemo(
    () => parseOptionalInputNum(cambioDejadoInput),
    [cambioDejadoInput]
  );
  const cajaGeneralRealNum = useMemo(
    () => parseOptionalInputNum(cajaGeneralRealStr),
    [cajaGeneralRealStr]
  );
  const transferenciasRealesNum = useMemo(
    () => parseOptionalInputNum(transferenciasRealesStr),
    [transferenciasRealesStr]
  );

  const paseCajaGeneralLive = useMemo(
    () => round2(paseCajaGeneralNum ?? 0),
    [paseCajaGeneralNum]
  );

  const efectivoContadoCajonLive = useMemo(
    () => round2((paseCajaGeneralNum ?? 0) + (cambioDejadoNum ?? 0)),
    [paseCajaGeneralNum, cambioDejadoNum]
  );

  const diferenciaCajonLive = useMemo(() => {
    if (paseCajaGeneralNum === null && cambioDejadoNum === null) return null;
    return round2(efectivoContadoCajonLive - efectivoEsperadoCajonLive);
  }, [paseCajaGeneralNum, cambioDejadoNum, efectivoContadoCajonLive, efectivoEsperadoCajonLive]);

  const cajaGeneralEsperadaLive = useMemo(() => {
    if (!arqueo) return 0;
    return round2(
      cajaGeneralAnteriorEfectiva +
        paseCajaGeneralLive -
        arqueo.compras_efectivo -
        arqueo.gastos_caja_general
    );
  }, [arqueo, cajaGeneralAnteriorEfectiva, paseCajaGeneralLive]);

  const diferenciaCajaGeneralLive = useMemo(() => {
    if (cajaGeneralRealNum === null) return null;
    return round2(cajaGeneralRealNum - cajaGeneralEsperadaLive);
  }, [cajaGeneralRealNum, cajaGeneralEsperadaLive]);

  const netoDigitalDiaLive = useMemo(() => {
    if (!arqueo) return 0;
    return round2(
      arqueo.ventas_transferencia_drugstore -
        arqueo.compras_transferencia -
        arqueo.gastos_transferencia
    );
  }, [arqueo]);

  const saldoDigitalEsperadoLive = useMemo(
    () => round2(saldoDigitalAnteriorEfectivo + netoDigitalDiaLive),
    [saldoDigitalAnteriorEfectivo, netoDigitalDiaLive]
  );

  const diferenciaTransferenciasLive = useMemo(() => {
    if (!arqueo || transferenciasRealesNum === null) return null;
    return round2(transferenciasRealesNum - saldoDigitalEsperadoLive);
  }, [arqueo, transferenciasRealesNum, saldoDigitalEsperadoLive]);

  // ============================================================================
  // GUARDAR CIERRE DIARIO 100% DRUGSTORE
  // ============================================================================
  const handleConfirmCierre = async () => {
    if (!arqueo || submittingCierreRef.current || isSavingCierre) return;

    if (paseCajaGeneralNum === null || paseCajaGeneralNum < 0) {
      onAddToast("Ingresá los Billetes Grandes del Cajón ($).", "warning");
      return;
    }
    const cambioDejadoVal = cambioDejadoNum ?? 0;
    if (cambioDejadoVal < 0) {
      onAddToast("El cambio que queda en cajón no puede ser negativo.", "warning");
      return;
    }
    if (cajaGeneralRealNum === null || cajaGeneralRealNum < 0) {
      onAddToast("Ingresá el Efectivo Total en Caja General ($).", "warning");
      return;
    }
    if (transferenciasRealesNum === null || transferenciasRealesNum < 0) {
      onAddToast("Ingresá el Saldo Real en Cuenta (Banco / MP) ($).", "warning");
      return;
    }

    submittingCierreRef.current = true;
    setIsSavingCierre(true);
    const api = getApiClient();
    try {
      const efectivoContadoCalculado = round2(paseCajaGeneralNum + cambioDejadoVal);
      const payload: CierreDiarioInput = {
        fecha: fechaArqueo,
        pase_caja_general: paseCajaGeneralNum,
        cambio_dejado_cajon: cambioDejadoVal,
        efectivo_contado_cajon: efectivoContadoCalculado,
        caja_general_real: cajaGeneralRealNum,
        transferencias_reales: transferenciasRealesNum,
        responsable: cerradoPor,
        cerrado_por: cerradoPor,
        observaciones: observacionesCierre.trim(),
      };

      if (!arqueo.tiene_cierre_anterior) {
        payload.cambio_inicial_manual = cambioInicialEfectivo;
        payload.caja_general_anterior_manual = cajaGeneralAnteriorEfectiva;
        payload.saldo_digital_anterior_manual = saldoDigitalAnteriorEfectivo;
      }

      const res = await api.registrarCierreDiario(payload);
      if ((res.status === 201 || res.status === 200) && res.data) {
        onAddToast(
          `Cierre del día ${fechaArqueo} guardado exitosamente (${cerradoPor}).`,
          "success"
        );
        setCierrePrevio(res.data);
        await cargarArqueoYCierres();
      } else {
        onAddToast(res.error || "Error al guardar cierre.", "error");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error al registrar cierre.";
      onAddToast(msg, "error");
    } finally {
      submittingCierreRef.current = false;
      if (isMountedRef.current) {
        setIsSavingCierre(false);
      }
    }
  };

  // Gastos filtrados por texto
  const gastosFiltrados = useMemo(() => {
    return gastos.filter((g) => {
      if (busqueda.trim()) {
        const q = busqueda.trim().toLowerCase();
        const coincideDetalle = g.detalle.toLowerCase().includes(q);
        const coincideId = String(g.id).includes(q);
        const coincideTipo = g.tipo.toLowerCase().includes(q);
        if (!coincideDetalle && !coincideId && !coincideTipo) return false;
      }
      return true;
    });
  }, [gastos, busqueda]);

  const difCajonBadge =
    diferenciaCajonLive !== null ? buildDiffBadge("Dif. Cajón", diferenciaCajonLive) : null;
  const difCajaGralBadge =
    diferenciaCajaGeneralLive !== null
      ? buildDiffBadge("Dif. Caja Gral", diferenciaCajaGeneralLive)
      : null;
  const difCuentaBadge =
    diferenciaTransferenciasLive !== null
      ? buildDiffBadge("Dif. Cuenta", diferenciaTransferenciasLive)
      : null;

  return (
    <div className="expenses-container" data-testid="expenses-container">
      {/* Banner de Modo Demo */}
      {isDemo && (
        <div className="admin-demo-banner" data-testid="expenses-demo-banner">
          🧪 <strong>MODO DEMO:</strong> Registros de gastos, arqueos y cierres de prueba
          almacenados localmente en tu navegador. Totalmente aislados de bases operativas.
        </div>
      )}

      {/* Subnavegación del Módulo: Gastos vs Arqueo */}
      <div className="subnav-tabs" data-testid="subnav-tabs">
        <button
          type="button"
          className={`subnav-btn ${activeTab === "gastos" ? "subnav-active" : ""}`}
          onClick={() => setActiveTab("gastos")}
          data-testid="tab-btn-gastos"
        >
          💸 Gastos y Retiros
        </button>
        <button
          type="button"
          className={`subnav-btn ${activeTab === "arqueo" ? "subnav-active" : ""}`}
          onClick={() => setActiveTab("arqueo")}
          data-testid="tab-btn-arqueo"
        >
          📊 Arqueo y Cierre Diario
        </button>
      </div>

      {/* ================================================================== */}
      {/* VISTA 1: GASTOS Y RETIROS                                          */}
      {/* ================================================================== */}
      {activeTab === "gastos" && (
        <div className="gastos-layout">
          {/* Formulario y Resumen Superior */}
          <div className="services-top-layout">
            <section className="services-form-card" data-testid="expense-form-card">
              <div className="card-header">
                <h3>💸 Registrar Gasto o Retiro</h3>
                <span className="card-badge-info">Gastos Aparte / Retiros</span>
              </div>

              <form
                onSubmit={handleRegistrarGasto}
                className="services-form"
                data-testid="expense-form"
                noValidate
              >
                {formGastoError && (
                  <div className="alert-box-error" data-testid="expense-form-error">
                    ⚠️ {formGastoError}
                  </div>
                )}

                <div className="form-group">
                  <label htmlFor="input-expense-detail">Concepto / Detalle del Gasto:</label>
                  <input
                    id="input-expense-detail"
                    type="text"
                    className="form-input"
                    placeholder="Ej. Uber, compras sueltas, artículos de limpieza, retiro..."
                    value={nuevoDetalle}
                    onChange={(e) => setNuevoDetalle(e.target.value)}
                    data-testid="input-expense-detail"
                  />
                </div>

                <div className="form-row">
                  <div className="form-group flex-1">
                    <label htmlFor="input-expense-amount">Importe ($):</label>
                    <input
                      id="input-expense-amount"
                      type="number"
                      inputMode="numeric"
                      min="1"
                      step="any"
                      className="form-input highlight-input tabular-nums"
                      placeholder="0"
                      value={nuevoMonto || ""}
                      onChange={(e) => setNuevoMonto(Number(e.target.value))}
                      data-testid="input-expense-amount"
                    />
                  </div>

                  <div className="form-group flex-1">
                    <label htmlFor="select-expense-cat">Categoría:</label>
                    <select
                      id="select-expense-cat"
                      className="form-input"
                      value={nuevaCategoria}
                      onChange={(e) => setNuevaCategoria(e.target.value)}
                      data-testid="select-expense-category"
                    >
                      {CATEGORIAS_GASTOS.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="form-row">
                  <div className="form-group flex-1">
                    <label>Método de Pago:</label>
                    <div className="payment-options-row">
                      <label
                        className={`payment-pill ${
                          nuevoMetodoPago === "EFECTIVO" ? "pill-active" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="nuevoMetodoPagoGasto"
                          value="EFECTIVO"
                          checked={nuevoMetodoPago === "EFECTIVO"}
                          onChange={() => {
                            setNuevoMetodoPago("EFECTIVO");
                            if (nuevoOrigen !== "Caja general" && nuevoOrigen !== "Caja diaria") {
                              setNuevoOrigen("Caja general");
                            }
                          }}
                          data-testid="radio-expense-payment-efectivo"
                        />
                        <span>💵 Efectivo</span>
                      </label>
                      <label
                        className={`payment-pill ${
                          nuevoMetodoPago === "TRANSFERENCIA" ? "pill-active" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="nuevoMetodoPagoGasto"
                          value="TRANSFERENCIA"
                          checked={nuevoMetodoPago === "TRANSFERENCIA"}
                          onChange={() => {
                            setNuevoMetodoPago("TRANSFERENCIA");
                            setNuevoOrigen("Banco / Transferencia");
                          }}
                          data-testid="radio-expense-payment-transferencia"
                        />
                        <span>📱 Transferencia</span>
                      </label>
                    </div>
                  </div>

                  <div className="form-group flex-1">
                    <label
                      htmlFor={
                        nuevoMetodoPago === "EFECTIVO"
                          ? "select-expense-origin"
                          : "input-expense-origin-fixed"
                      }
                    >
                      Origen de Fondos:
                    </label>
                    {nuevoMetodoPago === "EFECTIVO" ? (
                      <select
                        id="select-expense-origin"
                        className="form-input"
                        value={nuevoOrigen === "Caja diaria" ? "Caja diaria" : "Caja general"}
                        onChange={(e) => setNuevoOrigen(e.target.value)}
                        data-testid="select-expense-origin"
                      >
                        <option value="Caja general">Caja general</option>
                        <option value="Caja diaria">Caja diaria</option>
                      </select>
                    ) : (
                      <input
                        id="input-expense-origin-fixed"
                        type="text"
                        readOnly
                        className="form-input opacity-85 cursor-not-allowed"
                        value="Banco / Transferencia"
                        data-testid="input-expense-origin-fixed"
                      />
                    )}
                  </div>
                </div>

                <button
                  type="submit"
                  className="btn-register-charge"
                  disabled={isRegisteringGasto}
                  data-testid="btn-register-expense"
                >
                  {isRegisteringGasto ? "Guardando..." : "➕ Registrar Gasto"}
                </button>
              </form>
            </section>

            {/* KPIs de Gastos */}
            <section className="services-kpi-card" data-testid="expense-kpi-summary">
              <div className="card-header">
                <h3>📊 Resumen de Egresos</h3>
                <span className="card-badge-kpi">Caja y Banco</span>
              </div>

              <div className="kpi-grid">
                <div className="kpi-tile highlight-kpi">
                  <span className="kpi-label">Total Gastos</span>
                  <span className="kpi-val text-red tabular-nums" data-testid="kpi-gastos-total">
                    ${(resumenGastos?.gastos_total || 0).toLocaleString("es-AR")}
                  </span>
                  <span className="kpi-sub">
                    {resumenGastos?.total_operaciones || 0} egreso(s)
                  </span>
                </div>

                <div className="kpi-tile">
                  <span className="kpi-label">Salidas Efectivo</span>
                  <span className="kpi-val tabular-nums" data-testid="kpi-gastos-efvo">
                    ${(resumenGastos?.gastos_efvo || 0).toLocaleString("es-AR")}
                  </span>
                  <span className="kpi-sub">Caja general / Caja diaria</span>
                </div>

                <div className="kpi-tile">
                  <span className="kpi-label">Salidas Transf</span>
                  <span className="kpi-val tabular-nums" data-testid="kpi-gastos-transf">
                    ${(resumenGastos?.gastos_transf || 0).toLocaleString("es-AR")}
                  </span>
                  <span className="kpi-sub">Banco / Transferencia</span>
                </div>
              </div>

              {(resumenGastos?.operaciones_anuladas || 0) > 0 && (
                <div className="cancelled-summary-notice" data-testid="kpi-expenses-cancelled-notice">
                  ℹ️ <strong>{resumenGastos?.operaciones_anuladas}</strong> gasto(s) anulado(s) en
                  este período.
                </div>
              )}
            </section>
          </div>

          {/* Historial de Gastos */}
          <section className="services-history-section">
            <div className="history-toolbar flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 flex-1 min-w-0">
                <input
                  type="search"
                  className="admin-search-input min-w-[200px] flex-1 max-w-xs"
                  placeholder="🔍 Buscar gasto o concepto..."
                  value={busqueda}
                  onChange={(e) => setBusqueda(e.target.value)}
                  data-testid="input-search-expenses"
                />

                <input
                  type="date"
                  className="services-date-input shrink-0"
                  value={filtroFecha}
                  onChange={(e) => setFiltroFecha(e.target.value)}
                  data-testid="filter-expense-date"
                />

                {filtroFecha && (
                  <button
                    type="button"
                    className="btn-clear-date whitespace-nowrap shrink-0"
                    onClick={() => setFiltroFecha("")}
                    data-testid="btn-clear-expense-date"
                  >
                    ✕ Todas
                  </button>
                )}

                <select
                  className="admin-filter-select shrink-0"
                  value={filtroCategoria}
                  onChange={(e) => setFiltroCategoria(e.target.value)}
                  data-testid="filter-expense-category"
                >
                  <option value="TODAS">Todas las Categorías</option>
                  {CATEGORIAS_GASTOS.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>

                <label className="checkbox-show-cancelled whitespace-nowrap shrink-0">
                  <input
                    type="checkbox"
                    checked={mostrarAnulados}
                    onChange={(e) => setMostrarAnulados(e.target.checked)}
                    data-testid="checkbox-show-cancelled-expenses"
                  />
                  <span>Mostrar Anulados</span>
                </label>
              </div>

              <div className="flex items-center shrink-0">
                <button
                  type="button"
                  className="inline-flex items-center justify-center gap-2 px-4 h-12 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] text-sm font-semibold whitespace-nowrap shrink-0 hover:border-[var(--border-strong)] transition-colors cursor-pointer disabled:opacity-60"
                  onClick={cargarGastos}
                  disabled={isLoadingGastos}
                  data-testid="btn-refresh-expenses"
                >
                  🔄 Refrescar
                </button>
              </div>
            </div>

            {/* Tabla de Escritorio */}
            <div className="admin-table-wrapper">
              <table className="admin-table" data-testid="expenses-table">
                <thead>
                  <tr>
                    <th>#ID</th>
                    <th>Fecha/Hora</th>
                    <th>Categoría</th>
                    <th>Concepto / Detalle</th>
                    <th className="th-number">Importe</th>
                    <th>Medio de Pago</th>
                    <th>Origen</th>
                    <th>Estado</th>
                    <th className="th-actions">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {gastosFiltrados.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="td-empty">
                        {isLoadingGastos ? "Cargando gastos..." : "No hay gastos registrados."}
                      </td>
                    </tr>
                  ) : (
                    gastosFiltrados.map((g) => (
                      <tr key={g.id} className={g.anulado ? "row-cancelled" : ""}>
                        <td className="td-id tabular-nums">#{g.id}</td>
                        <td className="td-date tabular-nums">{g.fecha}</td>
                        <td>
                          <span className="badge-cat">{g.tipo}</span>
                        </td>
                        <td>
                          <strong>{g.detalle}</strong>
                        </td>
                        <td className="td-number text-red tabular-nums">
                          -${g.monto_salida.toLocaleString("es-AR")}
                        </td>
                        <td>
                          {g.metodo_pago === "EFECTIVO" ? "💵 Efectivo" : "📱 Transferencia"}
                        </td>
                        <td>{g.origen_fondos}</td>
                        <td>
                          <span
                            className={`badge-status ${
                              g.anulado ? "status-inactive" : "status-active"
                            }`}
                          >
                            {g.anulado ? "Anulado" : "Activo"}
                          </span>
                        </td>
                        <td className="td-actions">
                          {!g.anulado && (
                            <>
                              <button
                                type="button"
                                className="btn-action-edit"
                                onClick={() => handleOpenEditGasto(g)}
                                data-testid={`btn-edit-expense-${g.id}`}
                              >
                                ✏️ Editar
                              </button>
                              <button
                                type="button"
                                className="btn-action-cancel"
                                onClick={() => setCancellingGasto(g)}
                                data-testid={`btn-cancel-expense-${g.id}`}
                              >
                                🚫 Anular
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Tarjetas Móviles */}
            <div className="services-cards-grid" data-testid="expenses-cards-grid">
              {gastosFiltrados.map((g) => (
                <div
                  key={g.id}
                  className={`service-card ${g.anulado ? "card-cancelled" : ""}`}
                  data-testid={`expense-card-${g.id}`}
                >
                  <div className="card-top-row">
                    <div className="card-title-group">
                      <span className="card-id">#{g.id}</span>
                      <h4 className="card-service-name">{g.detalle}</h4>
                    </div>
                    <span
                      className={`badge-status ${
                        g.anulado ? "status-inactive" : "status-active"
                      }`}
                    >
                      {g.anulado ? "Anulado" : "Activo"}
                    </span>
                  </div>

                  <div className="card-date-row">
                    <span>📅 {g.fecha}</span>
                    <span className="badge-cat">{g.tipo}</span>
                  </div>

                  <div className="card-financial-row">
                    <div className="financial-box">
                      <span className="box-label">Origen</span>
                      <span className="box-val">{g.origen_fondos}</span>
                    </div>
                    <div className="financial-box highlight-price">
                      <span className="box-label">Importe</span>
                      <span className="box-val text-red tabular-nums">
                        -${g.monto_salida.toLocaleString("es-AR")}
                      </span>
                    </div>
                  </div>

                  {!g.anulado && (
                    <div className="card-actions-row">
                      <button
                        type="button"
                        className="btn-card-edit"
                        onClick={() => handleOpenEditGasto(g)}
                        data-testid={`btn-card-edit-expense-${g.id}`}
                      >
                        ✏️ Editar
                      </button>
                      <button
                        type="button"
                        className="btn-card-cancel"
                        onClick={() => setCancellingGasto(g)}
                        data-testid={`btn-card-cancel-expense-${g.id}`}
                      >
                        🚫 Anular
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* ================================================================== */}
      {/* VISTA 2: ARQUEO Y CIERRE DIARIO (100% DRUGSTORE)                   */}
      {/* ================================================================== */}
      {activeTab === "arqueo" && (
        <div className="flex flex-col gap-5" data-testid="arqueo-layout">
          {/* Barra superior de fecha */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] px-4 py-3.5 shadow-sm">
            <div className="flex flex-wrap items-center gap-3">
              <label
                htmlFor="input-fecha-arqueo"
                className="text-sm font-bold text-[var(--text-primary)] whitespace-nowrap"
              >
                📅 Fecha de Conciliación:
              </label>
              <input
                id="input-fecha-arqueo"
                type="date"
                className="services-date-input shrink-0"
                value={fechaArqueo}
                onChange={(e) => setFechaArqueo(e.target.value)}
                data-testid="input-arqueo-date"
              />
              <button
                type="button"
                className="px-4 h-11 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] text-sm font-semibold whitespace-nowrap shrink-0 hover:border-[var(--border-strong)] transition-colors cursor-pointer"
                onClick={() => setFechaArqueo(fechaHoyJujuy())}
                data-testid="btn-arqueo-today"
              >
                Hoy
              </button>
              <button
                type="button"
                className="inline-flex items-center justify-center gap-2 px-4 h-11 rounded-xl border border-solid border-[var(--terracotta-border)] bg-[var(--terracotta-soft)] text-[var(--terracotta)] text-sm font-bold whitespace-nowrap shrink-0 hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-60"
                onClick={cargarArqueoYCierres}
                disabled={isLoadingArqueo}
                data-testid="btn-refresh-arqueo"
              >
                🔄 {isLoadingArqueo ? "Recalculando..." : "Recalcular Arqueo"}
              </button>
            </div>

            <div className="flex items-center gap-2">
              {arqueo && (
                <span className="inline-flex items-center px-3 py-1.5 rounded-full text-xs font-semibold border border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] text-[var(--text-secondary)] tabular-nums whitespace-nowrap">
                  Drugstore · {arqueo.cant_tickets} ticket(s) · Total $
                  {formatMoney(arqueo.total_ventas_drugstore)}
                </span>
              )}
              {cierrePrevio && (
                <span
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold border border-solid border-[var(--accent-green-border)] bg-[var(--accent-green-soft)] text-[var(--accent-green-text)] whitespace-nowrap"
                  data-testid="badge-closed-notice"
                >
                  ✓ Día cerrado ({cierrePrevio.responsable || cierrePrevio.cerrado_por})
                </span>
              )}
            </div>
          </div>

          {/* ============================================================== */}
          {/* BLOQUE 1 — RESUMEN DEL DÍA (3 TARJETAS 100% DRUGSTORE)          */}
          {/* ============================================================== */}
          <div
            className="grid grid-cols-1 md:grid-cols-3 gap-4"
            data-testid="arqueo-resumen-grid"
          >
            {/* TARJETA 1: CAJA DIARIA (MOSTRADOR) */}
            <section
              className="flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] shadow-sm overflow-hidden"
              data-testid="card-caja-diaria"
            >
              <div className="px-4 py-3 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-2">
                <h4 className="m-0 text-sm font-extrabold tracking-wide text-[var(--text-primary)]">
                  💵 Caja Diaria (Mostrador)
                </h4>
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border border-solid border-[var(--accent-blue-border)] bg-[var(--accent-blue-soft)] text-[var(--accent-blue-text)] whitespace-nowrap">
                  Cajón
                </span>
              </div>

              <div className="p-4 flex-1 flex flex-col justify-between gap-3 text-sm">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-col">
                      <span className="text-[var(--text-secondary)]">(+) Cambio inicial</span>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {arqueo?.tiene_cierre_anterior
                          ? `Del cierre ${arqueo.fecha_cierre_anterior || "anterior"}`
                          : "1° cierre (editable)"}
                      </span>
                    </div>
                    {arqueo && !arqueo.tiene_cierre_anterior ? (
                      <input
                        type="number"
                        min="0"
                        step="any"
                        aria-label="Cambio inicial manual"
                        className="w-28 px-2.5 py-1.5 rounded-lg border border-solid border-[var(--terracotta-border)] bg-[var(--bg-input)] text-[var(--text-primary)] text-right font-bold tabular-nums text-sm"
                        value={cambioInicialManualStr}
                        onChange={(e) => setCambioInicialManualStr(e.target.value)}
                        data-testid="input-cambio-inicial-manual"
                      />
                    ) : (
                      <strong
                        className="tabular-nums text-[var(--text-primary)]"
                        data-testid="val-cambio-inicial"
                      >
                        ${formatMoney(cambioInicialEfectivo)}
                      </strong>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (+) Ventas Efectivo Drugstore
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-green-text)]"
                      data-testid="val-ventas-efvo-drugstore"
                    >
                      ${formatMoney(arqueo?.ventas_efectivo_drugstore || 0)}
                    </strong>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (-) Gastos Efvo (Caja Diaria)
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-rose-text)]"
                      data-testid="val-gastos-caja-diaria"
                    >
                      -${formatMoney(arqueo?.gastos_caja_diaria || 0)}
                    </strong>
                  </div>
                </div>

                <div className="pt-3 border-t border-solid border-[var(--border-subtle)] flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 bg-[var(--accent-blue-soft)] border border-[var(--accent-blue-border)]">
                  <span className="font-bold text-xs uppercase tracking-wide text-[var(--accent-blue-text)]">
                    Efectivo Esperado en Cajón
                  </span>
                  <strong
                    className="text-lg font-black tabular-nums text-[var(--text-primary)]"
                    data-testid="val-efectivo-esperado-cajon"
                  >
                    ${formatMoney(efectivoEsperadoCajonLive)}
                  </strong>
                </div>
              </div>
            </section>

            {/* TARJETA 2: CAJA GENERAL (RESERVA) */}
            <section
              className="flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] shadow-sm overflow-hidden"
              data-testid="card-caja-general"
            >
              <div className="px-4 py-3 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-2">
                <h4 className="m-0 text-sm font-extrabold tracking-wide text-[var(--text-primary)]">
                  🏦 Caja General (Reserva)
                </h4>
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border border-solid border-[var(--terracotta-border)] bg-[var(--terracotta-soft)] text-[var(--terracotta)] whitespace-nowrap">
                  Reserva
                </span>
              </div>

              <div className="p-4 flex-1 flex flex-col justify-between gap-3 text-sm">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-col">
                      <span className="text-[var(--text-secondary)]">Saldo anterior</span>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {arqueo?.tiene_cierre_anterior
                          ? `Del cierre ${arqueo.fecha_cierre_anterior || "anterior"}`
                          : "1° cierre (editable)"}
                      </span>
                    </div>
                    {arqueo && !arqueo.tiene_cierre_anterior ? (
                      <input
                        type="number"
                        min="0"
                        step="any"
                        aria-label="Saldo anterior Caja General manual"
                        className="w-28 px-2.5 py-1.5 rounded-lg border border-solid border-[var(--terracotta-border)] bg-[var(--bg-input)] text-[var(--text-primary)] text-right font-bold tabular-nums text-sm"
                        value={cajaGeneralAnteriorManualStr}
                        onChange={(e) => setCajaGeneralAnteriorManualStr(e.target.value)}
                        data-testid="input-caja-general-anterior-manual"
                      />
                    ) : (
                      <strong
                        className="tabular-nums text-[var(--text-primary)]"
                        data-testid="val-caja-general-anterior"
                      >
                        ${formatMoney(cajaGeneralAnteriorEfectiva)}
                      </strong>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">(+) Pase desde Caja Diaria</span>
                    <strong
                      className="tabular-nums text-[var(--accent-green-text)]"
                      data-testid="val-pase-caja-general-card"
                    >
                      ${formatMoney(paseCajaGeneralLive)}
                    </strong>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (-) Compras Preventistas (Efvo)
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-rose-text)]"
                      data-testid="val-compras-efectivo"
                    >
                      -${formatMoney(arqueo?.compras_efectivo || 0)}
                    </strong>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (-) Gastos Efvo (Caja General)
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-rose-text)]"
                      data-testid="val-gastos-caja-general"
                    >
                      -${formatMoney(arqueo?.gastos_caja_general || 0)}
                    </strong>
                  </div>
                </div>

                <div className="pt-3 border-t border-solid border-[var(--border-subtle)] flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 bg-[var(--terracotta-soft)] border border-[var(--terracotta-border)]">
                  <span className="font-bold text-xs uppercase tracking-wide text-[var(--terracotta)]">
                    Saldo Esperado Caja General
                  </span>
                  <strong
                    className="text-lg font-black tabular-nums text-[var(--text-primary)]"
                    data-testid="val-caja-general-esperada"
                  >
                    ${formatMoney(cajaGeneralEsperadaLive)}
                  </strong>
                </div>
              </div>
            </section>

            {/* TARJETA 3: TRANSFERENCIAS (BANCO / MP) */}
            <section
              className="flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] shadow-sm overflow-hidden"
              data-testid="card-transferencias-drugstore"
            >
              <div className="px-4 py-3 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-2">
                <h4 className="m-0 text-sm font-extrabold tracking-wide text-[var(--text-primary)]">
                  📱 Transferencias (Banco / MP)
                </h4>
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border border-solid border-[var(--accent-purple-border)] bg-[var(--accent-purple-soft)] text-[var(--accent-purple)] whitespace-nowrap">
                  Banco / MP
                </span>
              </div>

              <div className="p-4 flex-1 flex flex-col justify-between gap-3 text-sm">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-col">
                      <span className="text-[var(--text-secondary)]">Saldo anterior</span>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {arqueo?.tiene_cierre_anterior
                          ? `Del cierre ${arqueo.fecha_cierre_anterior || "anterior"}`
                          : "1° cierre (editable)"}
                      </span>
                    </div>
                    {arqueo && !arqueo.tiene_cierre_anterior ? (
                      <input
                        type="number"
                        step="any"
                        aria-label="Saldo anterior Transferencias manual"
                        className="w-28 px-2.5 py-1.5 rounded-lg border border-solid border-[var(--terracotta-border)] bg-[var(--bg-input)] text-[var(--text-primary)] text-right font-bold tabular-nums text-sm"
                        value={saldoDigitalAnteriorManualStr}
                        onChange={(e) => setSaldoDigitalAnteriorManualStr(e.target.value)}
                        data-testid="input-saldo-digital-anterior-manual"
                      />
                    ) : (
                      <strong
                        className="tabular-nums text-[var(--text-primary)]"
                        data-testid="val-saldo-digital-anterior"
                      >
                        ${formatMoney(saldoDigitalAnteriorEfectivo)}
                      </strong>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (+) Ventas por Transferencia
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-green-text)]"
                      data-testid="val-ventas-transf-drugstore"
                    >
                      ${formatMoney(arqueo?.ventas_transferencia_drugstore || 0)}
                    </strong>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (-) Compras Preventistas (Transf.)
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-rose-text)]"
                      data-testid="val-compras-transferencia"
                    >
                      -${formatMoney(arqueo?.compras_transferencia || 0)}
                    </strong>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      (-) Gastos por Transferencia
                    </span>
                    <strong
                      className="tabular-nums text-[var(--accent-rose-text)]"
                      data-testid="val-gastos-transferencia"
                    >
                      -${formatMoney(arqueo?.gastos_transferencia || 0)}
                    </strong>
                  </div>
                </div>

                <div className="pt-2.5 border-t border-solid border-[var(--border-subtle)] flex flex-col gap-1 rounded-xl px-3 py-2.5 bg-[var(--accent-purple-soft)] border border-[var(--accent-purple-border)]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-xs uppercase tracking-wide text-[var(--accent-purple)]">
                      Saldo Esperado en Cuenta
                    </span>
                    <strong
                      className="text-lg font-black tabular-nums text-[var(--text-primary)]"
                      data-testid="val-saldo-digital-esperado"
                    >
                      ${formatMoney(saldoDigitalEsperadoLive)}
                    </strong>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                    <span>Movimiento neto del día:</span>
                    <span
                      className="font-semibold tabular-nums"
                      data-testid="val-neto-digital-dia"
                    >
                      {netoDigitalDiaLive >= 0
                        ? `+$${formatMoney(netoDigitalDiaLive)}`
                        : `-$${formatMoney(Math.abs(netoDigitalDiaLive))}`}
                    </span>
                  </div>
                </div>
              </div>
            </section>
          </div>

          {/* ============================================================== */}
          {/* BLOQUE 2 — DECLARACIÓN REAL Y CIERRE DEL DÍA                   */}
          {/* ============================================================== */}
          <section
            className="rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] p-5 shadow-sm flex flex-col gap-5"
            data-testid="bloque-declaracion-cierre"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-solid border-[var(--border-color)]">
              <div>
                <h3 className="m-0 text-base font-extrabold text-[var(--text-primary)]">
                  🔒 Declaración Real y Cierre del Día
                </h3>
                <p className="m-0 mt-0.5 text-xs text-[var(--text-secondary)]">
                  Cargá los importes reales al cierre. El cambio dejado, la Caja General real y el
                  saldo real en cuenta pasan automáticamente al día siguiente.
                </p>
              </div>
            </div>

            {/* Grid de 4 cuadros claros + Tooltip ? en cada uno */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {/* Cuadro 1: Billetes Grandes del Cajón ($) */}
              <div className="flex flex-col gap-1.5 rounded-xl border border-solid border-[var(--border-subtle)] bg-[var(--bg-secondary)] p-3.5">
                <div className="relative flex items-center justify-between gap-2">
                  <label
                    htmlFor="input-pase-caja-general"
                    className="text-xs font-bold text-[var(--text-primary)]"
                  >
                    Billetes Grandes del Cajón ($)
                  </label>
                  <FieldHelpTooltip
                    id="tooltip-pase-caja-general"
                    fieldTitle="Billetes Grandes del Cajón ($)"
                    text="Ingresá únicamente los billetes grandes que retirás del cajón para pasar a la Caja General. No incluyas billetes chicos de cambio."
                    testIdPrefix="pase-caja-general"
                  />
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Solo $500 o más (sin contar $200, $100 ni $50)
                </span>
                <input
                  id="input-pase-caja-general"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  className="w-full px-3 py-2.5 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-base font-extrabold tabular-nums focus:outline-none focus:border-[var(--terracotta)]"
                  placeholder="0"
                  value={paseCajaGeneralInput}
                  onChange={(e) => setPaseCajaGeneralInput(e.target.value)}
                  data-testid="input-pase-caja-general"
                />
                <div
                  className="mt-1 px-2.5 py-1.5 rounded-lg border border-solid border-[var(--accent-blue-border)] bg-[var(--accent-blue-soft)] text-[var(--accent-blue-text)] text-xs font-bold tabular-nums"
                  data-testid="badge-pase-caja-general"
                >
                  Pase a Caja General: ${formatMoney(paseCajaGeneralLive)}
                </div>
              </div>

              {/* Cuadro 2: Cambio que queda en Cajón ($) */}
              <div className="flex flex-col gap-1.5 rounded-xl border border-solid border-[var(--border-subtle)] bg-[var(--bg-secondary)] p-3.5">
                <div className="relative flex items-center justify-between gap-2">
                  <label
                    htmlFor="input-cambio-dejado-cajon"
                    className="text-xs font-bold text-[var(--text-primary)]"
                  >
                    Cambio que queda en Cajón ($)
                  </label>
                  <FieldHelpTooltip
                    id="tooltip-cambio-dejado"
                    fieldTitle="Cambio que queda en Cajón ($)"
                    text="Es el cambio chico que dejás en el cajón para arrancar mañana. El sistema suma Billetes Grandes + Cambio para calcular el Total del Cajón y verificar si sobró o faltó."
                    testIdPrefix="cambio-dejado"
                  />
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Solo billetes chicos ($200, $100, $50) y monedas
                </span>
                <input
                  id="input-cambio-dejado-cajon"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  className="w-full px-3 py-2.5 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-base font-extrabold tabular-nums focus:outline-none focus:border-[var(--terracotta)]"
                  placeholder="0"
                  value={cambioDejadoInput}
                  onChange={(e) => setCambioDejadoInput(e.target.value)}
                  data-testid="input-cambio-dejado-cajon"
                />
                <div className="mt-1 flex flex-col gap-1">
                  <div
                    className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-subtle)] bg-[var(--bg-card)] text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums"
                    data-testid="badge-total-cajon"
                  >
                    Total Cajón: ${formatMoney(efectivoContadoCajonLive)}
                  </div>
                  {difCajonBadge ? (
                    <div
                      className={`px-2.5 py-1.5 rounded-lg border border-solid text-xs font-bold tabular-nums ${difCajonBadge.className}`}
                      data-testid="badge-dif-cajon"
                    >
                      {difCajonBadge.text}
                    </div>
                  ) : (
                    <div
                      className="px-2.5 py-1.5 rounded-lg border border-solid border-[var(--border-subtle)] bg-[var(--bg-card)] text-xs text-[var(--text-muted)] tabular-nums"
                      data-testid="badge-dif-cajon"
                    >
                      Esperado: ${formatMoney(efectivoEsperadoCajonLive)}
                    </div>
                  )}
                </div>
              </div>

              {/* Cuadro 3: Efectivo Total en Caja General ($) */}
              <div className="flex flex-col gap-1.5 rounded-xl border border-solid border-[var(--border-subtle)] bg-[var(--bg-secondary)] p-3.5">
                <div className="relative flex items-center justify-between gap-2">
                  <label
                    htmlFor="input-caja-general-real"
                    className="text-xs font-bold text-[var(--text-primary)]"
                  >
                    Efectivo Total en Caja General ($)
                  </label>
                  <FieldHelpTooltip
                    id="tooltip-caja-general-real"
                    fieldTitle="Efectivo Total en Caja General ($)"
                    text="Contá todo el efectivo físico que queda guardado en la Caja General después de sumar los billetes grandes de hoy y descontar los pagos del día. Este importe pasa como Saldo anterior mañana."
                    testIdPrefix="caja-general-real"
                  />
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Lo que ya había en reserva + billetes grandes de hoy
                </span>
                <input
                  id="input-caja-general-real"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  className="w-full px-3 py-2.5 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-base font-extrabold tabular-nums focus:outline-none focus:border-[var(--terracotta)]"
                  placeholder="0"
                  value={cajaGeneralRealStr}
                  onChange={(e) => setCajaGeneralRealStr(e.target.value)}
                  data-testid="input-caja-general-real"
                />
                <div className="mt-1 flex flex-col gap-1">
                  <div
                    className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-subtle)] bg-[var(--bg-card)] text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums"
                    data-testid="badge-esperado-caja-general"
                  >
                    Esperado: ${formatMoney(cajaGeneralEsperadaLive)}
                  </div>
                  {difCajaGralBadge && (
                    <div
                      className={`px-2.5 py-1.5 rounded-lg border border-solid text-xs font-bold tabular-nums ${difCajaGralBadge.className}`}
                      data-testid="badge-dif-caja-general"
                    >
                      {difCajaGralBadge.text}
                    </div>
                  )}
                </div>
              </div>

              {/* Cuadro 4: Saldo Real en Cuenta (Banco / MP) ($) */}
              <div className="flex flex-col gap-1.5 rounded-xl border border-solid border-[var(--border-subtle)] bg-[var(--bg-secondary)] p-3.5">
                <div className="relative flex items-center justify-between gap-2">
                  <label
                    htmlFor="input-transferencias-reales"
                    className="text-xs font-bold text-[var(--text-primary)]"
                  >
                    Saldo Real en Cuenta (Banco / MP) ($)
                  </label>
                  <FieldHelpTooltip
                    id="tooltip-transferencias-reales"
                    fieldTitle="Saldo Real en Cuenta (Banco / MP) ($)"
                    text="Ingresá el saldo real que figura hoy en la cuenta bancaria o Mercado Pago del drugstore. Se compara contra el Saldo Esperado en Cuenta (saldo de ayer + ventas transf. − pagos transf.) y pasa como Saldo anterior mañana."
                    testIdPrefix="transferencias-reales"
                  />
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Saldo total actual en tu app bancaria / MP
                </span>
                <input
                  id="input-transferencias-reales"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  className="w-full px-3 py-2.5 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-base font-extrabold tabular-nums focus:outline-none focus:border-[var(--terracotta)]"
                  placeholder="0"
                  value={transferenciasRealesStr}
                  onChange={(e) => setTransferenciasRealesStr(e.target.value)}
                  data-testid="input-transferencias-reales"
                />
                <div className="mt-1 flex flex-col gap-1">
                  <div
                    className="px-2.5 py-1 rounded-lg border border-solid border-[var(--border-subtle)] bg-[var(--bg-card)] text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums"
                    data-testid="badge-esperado-cuenta"
                  >
                    Esperado: ${formatMoney(saldoDigitalEsperadoLive)}
                  </div>
                  {difCuentaBadge && (
                    <div
                      className={`px-2.5 py-1.5 rounded-lg border border-solid text-xs font-bold tabular-nums ${difCuentaBadge.className}`}
                      data-testid="badge-dif-transferencias"
                    >
                      {difCuentaBadge.text}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Fila inferior cómoda: Observaciones, Responsable y Guardar */}
            <div className="grid grid-cols-1 md:grid-cols-[1fr_180px_auto] gap-3 items-end pt-1">
              <div className="flex flex-col gap-1.5 min-w-0">
                <label
                  htmlFor="input-close-notes"
                  className="text-xs font-bold text-[var(--text-secondary)]"
                >
                  Observaciones del Cierre (Opcional):
                </label>
                <input
                  id="input-close-notes"
                  type="text"
                  className="w-full px-3.5 h-11 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-sm placeholder:text-[var(--text-muted)]"
                  placeholder="Ej. Retiro, diferencia por cambio o aclaración del día..."
                  value={observacionesCierre}
                  onChange={(e) => setObservacionesCierre(e.target.value)}
                  data-testid="input-close-notes"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="select-close-actor"
                  className="text-xs font-bold text-[var(--text-secondary)]"
                >
                  Responsable:
                </label>
                <select
                  id="select-close-actor"
                  className="w-full px-3 h-11 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-input)] text-[var(--text-primary)] text-sm font-semibold"
                  value={cerradoPor}
                  onChange={(e) => setCerradoPor(e.target.value)}
                  data-testid="select-close-actor"
                >
                  <option value="Alan">Alan</option>
                  <option value="Yilda">Yilda</option>
                  <option value="sistema">Sistema</option>
                </select>
              </div>

              <button
                type="button"
                className="px-5 h-11 rounded-xl border border-solid border-transparent bg-[var(--terracotta)] text-white text-sm font-extrabold whitespace-nowrap shrink-0 hover:opacity-95 transition-opacity cursor-pointer disabled:opacity-50 shadow-sm"
                disabled={isSavingCierre}
                onClick={handleConfirmCierre}
                data-testid="btn-confirm-day-close"
              >
                {isSavingCierre
                  ? "Guardando Cierre..."
                  : "🔒 Confirmar y Guardar Cierre"}
              </button>
            </div>
          </section>

          {/* ============================================================== */}
          {/* BLOQUE 3 — HISTORIAL DE CIERRES DIARIOS                        */}
          {/* ============================================================== */}
          <section
            className="rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] p-5 shadow-sm flex flex-col gap-3"
            data-testid="bloque-historial-cierres"
          >
            <div className="flex items-center justify-between gap-2">
              <h4 className="m-0 text-base font-extrabold text-[var(--text-primary)]">
                📜 Historial de Cierres Diarios
              </h4>
              <span className="text-xs font-semibold text-[var(--text-secondary)] tabular-nums">
                {historialCierres.length} registro(s)
              </span>
            </div>

            {historialCierres.length === 0 ? (
              <div className="py-8 text-center text-sm text-[var(--text-muted)] rounded-xl border border-dashed border-[var(--border-color)] bg-[var(--bg-secondary)]">
                Todavía no hay cierres diarios registrados. Guardá el primer cierre arriba para
                iniciar el historial y el arrastre automático entre días.
              </div>
            ) : (
              <div className="admin-table-wrapper overflow-x-auto">
                <table className="admin-table w-full" data-testid="table-cierres">
                  <thead>
                    <tr>
                      <th>Fecha</th>
                      <th className="th-number">Ventas Drugstore</th>
                      <th className="th-number">Billetes Grandes (Pase)</th>
                      <th className="th-number">Cambio Dejado</th>
                      <th className="th-number">Caja General Real</th>
                      <th className="th-number">Saldo Real en Cuenta</th>
                      <th className="th-number">Diferencia Total</th>
                      <th>Responsable</th>
                      <th className="th-actions">Detalle</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historialCierres.map((c) => {
                      const ventasDr =
                        c.total_ventas_drugstore !== undefined
                          ? c.total_ventas_drugstore
                          : round2(
                              (c.ventas_efectivo_drugstore || c.total_ventas_efvo || 0) +
                                (c.ventas_transferencia_drugstore || c.total_ventas_transf || 0)
                            );
                      const difTot =
                        c.diferencia_total !== undefined
                          ? c.diferencia_total
                          : round2(
                              (c.diferencia_cajon ?? c.diferencia ?? 0) +
                                (c.diferencia_caja_general ?? 0) +
                                (c.diferencia_transferencias ?? 0)
                            );
                      const pillClass =
                        difTot === 0
                          ? "border-[var(--accent-green-border)] bg-[var(--accent-green-soft)] text-[var(--accent-green-text)]"
                          : difTot > 0
                          ? "border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"
                          : "border-[var(--accent-rose-border)] bg-[var(--accent-rose-soft)] text-[var(--accent-rose-text)]";

                      return (
                        <tr key={`${c.fecha}-${c.id ?? 0}`}>
                          <td className="tabular-nums">
                            <strong>{c.fecha}</strong>
                          </td>
                          <td className="td-number tabular-nums">${formatMoney(ventasDr)}</td>
                          <td className="td-number tabular-nums">
                            ${formatMoney(c.pase_caja_general || 0)}
                          </td>
                          <td className="td-number tabular-nums">
                            ${formatMoney(c.cambio_dejado_cajon || 0)}
                          </td>
                          <td className="td-number tabular-nums font-bold">
                            ${formatMoney(c.caja_general_real || 0)}
                          </td>
                          <td className="td-number tabular-nums">
                            ${formatMoney(c.transferencias_reales || 0)}
                          </td>
                          <td className="td-number tabular-nums">
                            <span
                              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold border border-solid whitespace-nowrap ${pillClass}`}
                            >
                              {difTot === 0
                                ? "$0 (OK)"
                                : `${difTot > 0 ? "+" : "-"}$${formatMoney(Math.abs(difTot))}`}
                            </span>
                          </td>
                          <td>{c.responsable || c.cerrado_por || "—"}</td>
                          <td className="td-actions">
                            <button
                              type="button"
                              className="px-3 py-1.5 rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] text-xs font-semibold whitespace-nowrap hover:border-[var(--terracotta-border)] cursor-pointer"
                              onClick={() => setDetalleCierreModal(c)}
                              data-testid={`btn-ver-detalle-cierre-${c.fecha}`}
                            >
                              Ver detalle
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL EN PORTAL: DETALLE DE CIERRE DIARIO                          */}
      {/* ================================================================== */}
      {detalleCierreModal &&
        renderInBodyPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setDetalleCierreModal(null);
              }
            }}
            data-testid="modal-detalle-cierre"
          >
            <div
              role="dialog"
              aria-modal="true"
              className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl border border-solid border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden"
            >
              <div className="shrink-0 px-5 py-3.5 border-b border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-between gap-3">
                <div>
                  <h3 className="m-0 text-base font-extrabold text-[var(--text-primary)]">
                    📋 Detalle de Cierre Diario — {detalleCierreModal.fecha}
                  </h3>
                  <p className="m-0 mt-0.5 text-xs text-[var(--text-secondary)]">
                    Responsable:{" "}
                    <strong>
                      {detalleCierreModal.responsable || detalleCierreModal.cerrado_por || "—"}
                    </strong>
                    {detalleCierreModal.cerrado_en_utc
                      ? ` · Registrado: ${detalleCierreModal.cerrado_en_utc}`
                      : ""}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDetalleCierreModal(null)}
                  aria-label="Cerrar detalle de cierre"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-sm font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  data-testid="btn-close-detalle-cierre"
                >
                  ✕
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-4 text-sm">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {/* Desglose Caja Diaria */}
                  <div className="rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] p-3.5 space-y-2">
                    <h4 className="m-0 text-xs font-extrabold uppercase tracking-wide text-[var(--accent-blue-text)]">
                      💵 Caja Diaria
                    </h4>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Cambio inicial:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.cambio_inicial || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Ventas Efvo:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.ventas_efectivo_drugstore || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Gastos Caja Diaria:</span>
                      <strong className="tabular-nums text-[var(--accent-rose-text)]">
                        -${formatMoney(detalleCierreModal.gastos_caja_diaria || 0)}
                      </strong>
                    </div>
                    <div className="pt-2 border-t border-solid border-[var(--border-subtle)] flex justify-between">
                      <span className="text-[var(--text-secondary)]">Esperado en Cajón:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.efectivo_esperado_cajon || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Billetes Grandes (Pase):</span>
                      <strong className="tabular-nums text-[var(--accent-green-text)]">
                        ${formatMoney(detalleCierreModal.pase_caja_general || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Cambio Dejado:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.cambio_dejado_cajon || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Total Contado en Cajón:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.efectivo_contado_cajon || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Dif. Cajón:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.diferencia_cajon || 0)}
                      </strong>
                    </div>
                  </div>

                  {/* Desglose Caja General */}
                  <div className="rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] p-3.5 space-y-2">
                    <h4 className="m-0 text-xs font-extrabold uppercase tracking-wide text-[var(--terracotta)]">
                      🏦 Caja General
                    </h4>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Saldo Anterior:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.caja_general_anterior || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">(+) Billetes Grandes (Pase):</span>
                      <strong className="tabular-nums text-[var(--accent-green-text)]">
                        ${formatMoney(detalleCierreModal.pase_caja_general || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">(-) Compras Efvo:</span>
                      <strong className="tabular-nums text-[var(--accent-rose-text)]">
                        -${formatMoney(detalleCierreModal.compras_efectivo || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">(-) Gastos Caja Gral:</span>
                      <strong className="tabular-nums text-[var(--accent-rose-text)]">
                        -${formatMoney(detalleCierreModal.gastos_caja_general || 0)}
                      </strong>
                    </div>
                    <div className="pt-2 border-t border-solid border-[var(--border-subtle)] flex justify-between">
                      <span className="text-[var(--text-secondary)]">Esperado Reserva:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.caja_general_esperada || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Efectivo Total Caja Gral:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.caja_general_real || 0)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Dif. Caja Gral:</span>
                      <strong className="tabular-nums">
                        ${formatMoney(detalleCierreModal.diferencia_caja_general || 0)}
                      </strong>
                    </div>
                  </div>

                  {/* Desglose Transferencias / Cuenta */}
                  {(() => {
                    const modalSaldoEsperado =
                      detalleCierreModal.saldo_digital_esperado !== undefined
                        ? detalleCierreModal.saldo_digital_esperado
                        : round2(
                            (detalleCierreModal.transferencias_reales || 0) -
                              (detalleCierreModal.diferencia_transferencias || 0)
                          );
                    const modalSaldoAnterior =
                      detalleCierreModal.saldo_digital_anterior !== undefined
                        ? detalleCierreModal.saldo_digital_anterior
                        : round2(
                            modalSaldoEsperado - (detalleCierreModal.neto_digital_dia || 0)
                          );
                    const netoDia = round2(detalleCierreModal.neto_digital_dia || 0);

                    return (
                      <div className="rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] p-3.5 space-y-2">
                        <h4 className="m-0 text-xs font-extrabold uppercase tracking-wide text-[var(--accent-purple)]">
                          📱 Transferencias (Banco / MP)
                        </h4>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">Saldo Anterior:</span>
                          <strong className="tabular-nums">
                            ${formatMoney(modalSaldoAnterior)}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">(+) Ventas Transf.:</span>
                          <strong className="tabular-nums text-[var(--accent-green-text)]">
                            ${formatMoney(detalleCierreModal.ventas_transferencia_drugstore || 0)}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">(-) Compras Transf.:</span>
                          <strong className="tabular-nums text-[var(--accent-rose-text)]">
                            -${formatMoney(detalleCierreModal.compras_transferencia || 0)}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">(-) Gastos Transf.:</span>
                          <strong className="tabular-nums text-[var(--accent-rose-text)]">
                            -${formatMoney(detalleCierreModal.gastos_transferencia || 0)}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">
                            Movimiento Neto del Día:
                          </span>
                          <strong className="tabular-nums">
                            {netoDia >= 0
                              ? `+$${formatMoney(netoDia)}`
                              : `-$${formatMoney(Math.abs(netoDia))}`}
                          </strong>
                        </div>
                        <div className="pt-2 border-t border-solid border-[var(--border-subtle)] flex justify-between">
                          <span className="text-[var(--text-secondary)]">
                            Saldo Esperado en Cuenta:
                          </span>
                          <strong className="tabular-nums">
                            ${formatMoney(modalSaldoEsperado)}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">
                            Saldo Real en Cuenta:
                          </span>
                          <strong className="tabular-nums">
                            ${formatMoney(detalleCierreModal.transferencias_reales || 0)}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[var(--text-secondary)]">Dif. Cuenta:</span>
                          <strong className="tabular-nums">
                            ${formatMoney(detalleCierreModal.diferencia_transferencias || 0)}
                          </strong>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {detalleCierreModal.observaciones && (
                  <div className="rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] p-3 text-xs">
                    <span className="font-bold text-[var(--text-secondary)]">Observaciones: </span>
                    <span className="text-[var(--text-primary)]">
                      {detalleCierreModal.observaciones}
                    </span>
                  </div>
                )}
              </div>

              <div className="shrink-0 px-5 py-3 border-t border-solid border-[var(--border-color)] bg-[var(--bg-secondary)] flex items-center justify-end">
                <button
                  type="button"
                  onClick={() => setDetalleCierreModal(null)}
                  className="px-4 py-2 rounded-xl border border-solid border-[var(--border-color)] bg-[var(--bg-elevated)] text-[var(--text-primary)] text-xs font-bold cursor-pointer hover:border-[var(--border-strong)]"
                >
                  Cerrar
                </button>
              </div>
            </div>
          </div>
        )}

      {/* ================================================================== */}
      {/* MODAL EDICIÓN DE GASTO                                             */}
      {/* ================================================================== */}
      {editingGasto && (
        <div className="modal-backdrop" data-testid="modal-edit-expense">
          <div className="modal-card">
            <div className="modal-header">
              <h3>✏️ Editar Gasto #{editingGasto.id}</h3>
              <button
                type="button"
                className="btn-close-modal"
                onClick={() => setEditingGasto(null)}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveEditGasto} className="admin-product-form" noValidate>
              <div className="modal-body">
                {editError && <div className="alert-box-error">⚠️ {editError}</div>}

                <div className="form-group">
                  <label htmlFor="edit-exp-detail">Concepto / Detalle:</label>
                  <input
                    id="edit-exp-detail"
                    type="text"
                    className="form-input"
                    value={editDetalle}
                    onChange={(e) => setEditDetalle(e.target.value)}
                    data-testid="input-edit-expense-detail"
                  />
                </div>

                <div className="form-row">
                  <div className="form-group flex-1">
                    <label htmlFor="edit-exp-amount">Importe ($):</label>
                    <input
                      id="edit-exp-amount"
                      type="number"
                      min="1"
                      className="form-input tabular-nums"
                      value={editMonto || ""}
                      onChange={(e) => setEditMonto(Number(e.target.value))}
                      data-testid="input-edit-expense-amount"
                    />
                  </div>

                  <div className="form-group flex-1">
                    <label htmlFor="edit-exp-cat">Categoría:</label>
                    <select
                      id="edit-exp-cat"
                      className="form-input"
                      value={editCategoria}
                      onChange={(e) => setEditCategoria(e.target.value)}
                      data-testid="select-edit-expense-category"
                    >
                      {CATEGORIAS_GASTOS.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="form-row">
                  <div className="form-group flex-1">
                    <label>Método de Pago:</label>
                    <div className="payment-options-row">
                      <label
                        className={`payment-pill ${
                          editMetodoPago === "EFECTIVO" ? "pill-active" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="editMetodoPagoGasto"
                          value="EFECTIVO"
                          checked={editMetodoPago === "EFECTIVO"}
                          onChange={() => {
                            setEditMetodoPago("EFECTIVO");
                            if (editOrigen !== "Caja general" && editOrigen !== "Caja diaria") {
                              setEditOrigen("Caja general");
                            }
                          }}
                          data-testid="radio-edit-expense-efectivo"
                        />
                        <span>💵 Efectivo</span>
                      </label>
                      <label
                        className={`payment-pill ${
                          editMetodoPago === "TRANSFERENCIA" ? "pill-active" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="editMetodoPagoGasto"
                          value="TRANSFERENCIA"
                          checked={editMetodoPago === "TRANSFERENCIA"}
                          onChange={() => {
                            setEditMetodoPago("TRANSFERENCIA");
                            setEditOrigen("Banco / Transferencia");
                          }}
                          data-testid="radio-edit-expense-transferencia"
                        />
                        <span>📱 Transferencia</span>
                      </label>
                    </div>
                  </div>

                  <div className="form-group flex-1">
                    <label htmlFor="select-edit-expense-origin">Origen de Fondos:</label>
                    {editMetodoPago === "EFECTIVO" ? (
                      <select
                        id="select-edit-expense-origin"
                        className="form-input"
                        value={editOrigen === "Caja diaria" ? "Caja diaria" : "Caja general"}
                        onChange={(e) => setEditOrigen(e.target.value)}
                        data-testid="select-edit-expense-origin"
                      >
                        <option value="Caja general">Caja general</option>
                        <option value="Caja diaria">Caja diaria</option>
                      </select>
                    ) : (
                      <input
                        id="select-edit-expense-origin"
                        type="text"
                        readOnly
                        className="form-input opacity-85 cursor-not-allowed"
                        value="Banco / Transferencia"
                      />
                    )}
                  </div>
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn-cancel"
                  onClick={() => setEditingGasto(null)}
                  disabled={isSavingEdit}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="btn-confirm-save"
                  disabled={isSavingEdit}
                  data-testid="btn-save-expense-edit"
                >
                  {isSavingEdit ? "Guardando..." : "Actualizar Gasto"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL CONFIRMACIÓN DE ANULACIÓN DE GASTO                           */}
      {/* ================================================================== */}
      {cancellingGasto && (
        <div className="modal-backdrop" data-testid="modal-confirm-cancel-expense">
          <div className="modal-card">
            <div className="modal-header">
              <h3>⚠️ Confirmar Anulación de Gasto</h3>
              <button
                type="button"
                className="btn-close-modal"
                onClick={() => setCancellingGasto(null)}
              >
                ✕
              </button>
            </div>

            <div className="modal-body">
              <div className="alert-box-warning">
                <strong>
                  ¿Anular el gasto #{cancellingGasto.id} ({cancellingGasto.detalle})?
                </strong>
                <p>
                  Esta anulación es <strong>lógica y auditable</strong>. El egreso no se borrará
                  físicamente, pero se excluirá de los cálculos contables del arqueo y se reintegrará
                  al efectivo/saldo disponible.
                </p>
                <div className="cancel-details-summary">
                  <div>
                    <strong>Monto:</strong> ${cancellingGasto.monto_salida.toLocaleString("es-AR")}
                  </div>
                  <div>
                    <strong>Medio:</strong> {cancellingGasto.metodo_pago}
                  </div>
                  <div>
                    <strong>Origen:</strong> {cancellingGasto.origen_fondos}
                  </div>
                  <div>
                    <strong>Fecha:</strong> {cancellingGasto.fecha}
                  </div>
                </div>
              </div>

              <div className="form-group mt-1">
                <label htmlFor="cancel-motivo">Motivo de Anulación (Opcional):</label>
                <input
                  id="cancel-motivo"
                  type="text"
                  className="form-input"
                  placeholder="Ej. Factura duplicada, error en el monto..."
                  value={cancelMotivo}
                  onChange={(e) => setCancelMotivo(e.target.value)}
                  data-testid="input-cancel-expense-reason"
                />
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn-cancel"
                onClick={() => setCancellingGasto(null)}
                disabled={isCancelling}
              >
                Volver Atrás
              </button>
              <button
                type="button"
                className="btn-danger-confirm"
                onClick={handleConfirmCancelGasto}
                disabled={isCancelling}
                data-testid="btn-confirm-cancel-expense"
              >
                {isCancelling ? "Anulando..." : "Sí, Anular Gasto"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
