import React, { useEffect, useMemo, useRef, useState } from "react";
import { Producto } from "../types/catalog";

interface CatalogProductComboboxProps {
  productos: Producto[];
  selectedProductId: number | null;
  onSelectProduct: (productoId: number | null) => void;
  rowIndex: number | string;
  disabled?: boolean;
  excludedProductIds?: number[];
}

const MAX_COMBOBOX_RESULTS = 12;

function normalizeSearch(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function formatArPrice(val: number): string {
  const num = Number(val || 0);
  return num.toLocaleString("es-AR", {
    minimumFractionDigits: Number.isInteger(num) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export const CatalogProductCombobox: React.FC<CatalogProductComboboxProps> = ({
  productos,
  selectedProductId,
  onSelectProduct,
  rowIndex,
  disabled = false,
  excludedProductIds,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [query, setQuery] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const excludedSet = useMemo(() => {
    return new Set<number>((excludedProductIds || []).filter((id) => Number.isFinite(id)));
  }, [excludedProductIds]);

  const selectedProduct = useMemo(() => {
    if (selectedProductId === null) return undefined;
    return productos.find((p) => p.id_producto === selectedProductId);
  }, [productos, selectedProductId]);

  const availableProducts = useMemo(() => {
    if (excludedSet.size === 0) return productos;
    return productos.filter(
      (p) => p.id_producto === selectedProductId || !excludedSet.has(p.id_producto)
    );
  }, [productos, excludedSet, selectedProductId]);

  const matches = useMemo(() => {
    const q = normalizeSearch(query);
    if (!q) {
      return availableProducts.slice(0, MAX_COMBOBOX_RESULTS);
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const filtered = availableProducts.filter((p) => {
      const supExtras = (p.proveedores || []).map((s) => s.proveedor).join(" ");
      const haystack = normalizeSearch(
        `${p.nombre} ${p.categoria || ""} ${p.proveedor || ""} ${supExtras}`
      );
      return tokens.every((tok) => haystack.includes(tok));
    });
    return filtered.slice(0, MAX_COMBOBOX_RESULTS);
  }, [availableProducts, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, matches.length]);

  useEffect(() => {
    if (!isOpen) return;
    const handleDocMouseDown = (ev: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleDocMouseDown);
    return () => document.removeEventListener("mousedown", handleDocMouseDown);
  }, [isOpen]);

  const handleChoose = (pid: number) => {
    onSelectProduct(pid);
    setQuery("");
    setIsOpen(false);
  };

  const handleClearSelection = () => {
    onSelectProduct(null);
    setQuery("");
    setIsOpen(true);
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(0);
      } else if (matches.length > 0) {
        setActiveIndex((prev) => (prev + 1) % matches.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(Math.max(0, matches.length - 1));
      } else if (matches.length > 0) {
        setActiveIndex((prev) => (prev - 1 + matches.length) % matches.length);
      }
    } else if (e.key === "Enter") {
      if (isOpen && matches.length > 0) {
        e.preventDefault();
        const chosen = matches[activeIndex] || matches[0];
        if (chosen) handleChoose(chosen.id_producto);
      }
    } else if (e.key === "Escape") {
      if (isOpen) {
        e.preventDefault();
        setIsOpen(false);
      }
    }
  };

  if (selectedProduct) {
    const pvpSelected = selectedProduct.precio_venta ?? selectedProduct.precio_dia ?? 0;
    return (
      <div
        ref={containerRef}
        className="w-full min-w-0 flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border border-emerald-500/45 bg-emerald-500/10 dark:bg-emerald-500/15"
        data-testid={`linked-prod-chip-${rowIndex}`}
      >
        <div className="min-w-0 flex-1">
          <div className="text-xs sm:text-sm font-bold text-[#292522] dark:text-[#F4F0EA] break-words leading-snug">
            🔗 {selectedProduct.nombre}
          </div>
          <div className="text-[11px] text-stone-600 dark:text-stone-300 mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
            <span>
              Preventista: <strong>{selectedProduct.proveedor || "General"}</strong>
            </span>
            <span>·</span>
            <span>
              Costo: <strong>${formatArPrice(selectedProduct.costo)}</strong>
            </span>
            <span>·</span>
            <span>
              PVP: <strong>${formatArPrice(pvpSelected)}</strong>
            </span>
          </div>
        </div>
        {!disabled && (
          <button
            type="button"
            onClick={handleClearSelection}
            title="Cambiar o desvincular producto del catálogo"
            aria-label="Desvincular producto"
            className="shrink-0 h-7 w-7 rounded-lg bg-stone-200/80 dark:bg-stone-700/80 hover:bg-rose-500/20 hover:text-rose-600 dark:hover:text-rose-300 text-stone-700 dark:text-stone-200 text-sm font-bold flex items-center justify-center cursor-pointer transition-colors"
            data-testid={`btn-unlink-prod-${rowIndex}`}
          >
            ×
          </button>
        )}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative w-full min-w-0">
      <div className="relative flex items-center">
        <span
          className="pointer-events-none absolute left-3 text-xs text-stone-400"
          aria-hidden="true"
        >
          🔍
        </span>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={isOpen}
          aria-autocomplete="list"
          aria-controls={`catalog-combobox-listbox-${rowIndex}`}
          disabled={disabled}
          className="form-input !h-9 !py-1.5 !pl-8 !pr-3 text-xs sm:text-sm w-full"
          placeholder="Buscar producto del catálogo..."
          value={query}
          onFocus={() => setIsOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setIsOpen(true);
          }}
          onKeyDown={handleKeyDown}
          data-testid={`combobox-input-prod-${rowIndex}`}
        />
      </div>

      {isOpen && !disabled && (
        <div
          id={`catalog-combobox-listbox-${rowIndex}`}
          role="listbox"
          className="absolute left-0 right-0 top-full mt-1 z-50 max-h-72 overflow-y-auto rounded-xl border border-[#E5D9CF] dark:border-[#4C5360] bg-white dark:bg-[#1D2026] shadow-2xl divide-y divide-[#E5D9CF]/60 dark:divide-[#3A3F48]/60"
          data-testid={`combobox-list-prod-${rowIndex}`}
        >
          {matches.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-stone-500 dark:text-stone-400">
              Sin coincidencias para "{query}". Podés crearlo con <strong>+ Nuevo</strong>.
            </div>
          ) : (
            matches.map((prod, idx) => {
              const isActive = idx === activeIndex;
              const pvpProd = prod.precio_venta ?? prod.precio_dia ?? 0;
              return (
                <div
                  key={prod.id_producto}
                  role="option"
                  aria-selected={isActive}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleChoose(prod.id_producto);
                  }}
                  className={`px-3 py-2 cursor-pointer transition-colors flex items-center justify-between gap-3 ${
                    isActive
                      ? "bg-[#C64F32]/12 dark:bg-[#E66F50]/20"
                      : "hover:bg-[#FAF7F2] dark:hover:bg-[#25282E]"
                  }`}
                  data-testid={`combobox-option-${rowIndex}-${prod.id_producto}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-xs sm:text-sm font-semibold text-[#292522] dark:text-[#F4F0EA] break-words leading-snug">
                      {prod.nombre}
                    </div>
                    <div className="text-[11px] text-stone-500 dark:text-stone-400 mt-0.5">
                      {prod.proveedor || "Sin preventista"} · {prod.categoria}
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono tabular-nums">
                    <div className="text-[11px] sm:text-xs font-bold text-[#292522] dark:text-[#F4F0EA]">
                      Costo: ${formatArPrice(prod.costo)} · PVP: ${formatArPrice(pvpProd)}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
