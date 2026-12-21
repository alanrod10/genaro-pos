import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ProductAdmin } from "../src/components/ProductAdmin";
import { StockAdmin } from "../src/components/StockAdmin";
import { ProductCatalog } from "../src/components/ProductCatalog";
import { MerchandiseReception } from "../src/components/MerchandiseReception";
import { aplicarDescuentoStockProductos } from "../src/services/db";
import { setApiClient, MockApiClient } from "../src/services/api";
import { Producto } from "../src/types/catalog";
import { StockItem, StockMovimiento } from "../src/types/stock";

function makeBaseProductos(): Producto[] {
  return [
    {
      id_producto: 101,
      nombre: "Marlboro Box 20",
      categoria: "Cigarrillos y Tabaquería",
      proveedor: "Massalin",
      unidad: "Unidad",
      costo: 3000,
      costo_normal: 3000,
      costo_promo: null,
      margen_porcentaje: 0.4,
      precio_venta: 4200,
      precio_dia: 4200,
      activo: true,
      fecha_act: "2026-12-20",
      controla_stock: 1,
      stock_actual: 0,
      stock_minimo: 5,
      fecha_stock_actualizado: "2026-12-20T12:00:00.000Z",
    },
    {
      id_producto: 102,
      nombre: "Coca Cola 500ml",
      categoria: "Bebidas e Infusiones",
      proveedor: "Coca Cola",
      unidad: "Unidad",
      costo: 900,
      costo_normal: 900,
      costo_promo: null,
      margen_porcentaje: 0.66,
      precio_venta: 1500,
      precio_dia: 1500,
      activo: true,
      fecha_act: "2026-12-20",
      controla_stock: 1,
      stock_actual: 12,
      stock_minimo: 4,
      fecha_stock_actualizado: "2026-12-20T12:00:00.000Z",
    },
    {
      id_producto: 103,
      nombre: "Caramelo Suelto",
      categoria: "Golosinas y Chocolates",
      proveedor: "Arcor",
      unidad: "Unidad",
      costo: 50,
      costo_normal: 50,
      costo_promo: null,
      margen_porcentaje: 1.0,
      precio_venta: 100,
      precio_dia: 100,
      activo: true,
      fecha_act: "2026-12-20",
      controla_stock: 0,
      stock_actual: 0,
      stock_minimo: 0,
      fecha_stock_actualizado: null,
    },
  ];
}

describe("Sistema de Stock Selectivo (Mig 019) — StockAdmin, Caja POS y Recepción", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    const actWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((a) => typeof a === "string" && a.includes("not wrapped in act"))
    );
    expect(actWarnings).toHaveLength(0);
    consoleErrorSpy.mockRestore();
  });

  it("1. ProductAdmin muestra sub-pestaña 📊 Stock con KPIs, filtro Solo alertas, + Elegir productos, Conteo, Ajuste y Kardex", async () => {
    const productos = makeBaseProductos();

    const stockItems: StockItem[] = [
      {
        id: 101,
        id_producto: 101,
        nombre: "Marlboro Box 20",
        categoria: "Cigarrillos y Tabaquería",
        proveedor: "Massalin",
        unidad: "Unidad",
        costo_vigente: 3000,
        precio_venta: 4200,
        controla_stock: 1,
        stock_actual: 0,
        stock_minimo: 5,
        estado_stock: "sin_stock",
        valorizado: 0,
      },
      {
        id: 102,
        id_producto: 102,
        nombre: "Coca Cola 500ml",
        categoria: "Bebidas e Infusiones",
        proveedor: "Coca Cola",
        unidad: "Unidad",
        costo_vigente: 900,
        precio_venta: 1500,
        controla_stock: 1,
        stock_actual: 12,
        stock_minimo: 4,
        estado_stock: "ok",
        valorizado: 10800,
      },
    ];

    const movsMock: StockMovimiento[] = [
      {
        id: 1,
        producto_id: 101,
        fecha_hora_utc: "2026-12-20T15:00:00.000Z",
        fecha_hora_jujuy: "20/12/2026 12:00:00",
        tipo: "venta",
        cantidad_delta: -2,
        stock_anterior: 2,
        stock_nuevo: 0,
        referencia_tipo: "ticket",
        referencia_id: "T-001",
        motivo: "Venta ticket T-001",
        usuario: "alan",
      },
    ];

    const mockApi = new MockApiClient();
    vi.spyOn(mockApi, "obtenerStock").mockResolvedValue({
      status: 200,
      data: {
        items: stockItems,
        resumen: {
          total_controlados: 2,
          sin_stock_o_negativo: 1,
          bajo_minimo: 0,
          ok: 1,
          valorizado_total: 10800,
        },
      },
    });
    const bulkSpy = vi.spyOn(mockApi, "configurarStockMasivo").mockResolvedValue({
      status: 200,
      data: { actualizados: 1, movimientos_creados: 1, items: [], mensaje: "OK" },
    });
    const conteoSpy = vi.spyOn(mockApi, "registrarConteoFisico").mockResolvedValue({
      status: 200,
      data: {
        item: { ...stockItems[0], stock_actual: 8, estado_stock: "ok", valorizado: 24000 },
        movimiento: {
          ...movsMock[0],
          id: 2,
          tipo: "conteo_fisico",
          cantidad_delta: 8,
          stock_anterior: 0,
          stock_nuevo: 8,
        },
        mensaje: "Conteo OK",
      },
    });
    const ajusteSpy = vi.spyOn(mockApi, "registrarAjusteStock").mockResolvedValue({
      status: 200,
      data: {
        item: { ...stockItems[1], stock_actual: 10 },
        movimiento: {
          ...movsMock[0],
          id: 3,
          producto_id: 102,
          tipo: "merma",
          cantidad_delta: -2,
          stock_anterior: 12,
          stock_nuevo: 10,
          motivo: "Botella rota",
        },
        mensaje: "Merma OK",
      },
    });
    vi.spyOn(mockApi, "obtenerMovimientosStock").mockResolvedValue({
      status: 200,
      data: {
        producto_id: 101,
        producto_nombre: "Marlboro Box 20",
        controla_stock: 1,
        stock_actual: 0,
        stock_minimo: 5,
        total: 1,
        limit: 50,
        offset: 0,
        movimientos: movsMock,
      },
    });
    setApiClient(mockApi);

    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={productos}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={true}
      />
    );

    // Abrir tercera sub-pestaña 📊 Stock
    fireEvent.click(screen.getByTestId("subtab-stock"));

    await waitFor(() => {
      expect(screen.getByTestId("stock-row-101")).toBeInTheDocument();
      expect(screen.getByTestId("stock-row-102")).toBeInTheDocument();
    });

    // Verificar KPIs
    expect(screen.getByTestId("kpi-stock-controlados")).toHaveTextContent("2");
    expect(screen.getByTestId("kpi-stock-sin-stock")).toHaveTextContent("1");
    expect(screen.getByTestId("kpi-stock-valorizado")).toHaveTextContent("$10.800");

    // Toggle Solo alertas -> oculta 102 (OK), mantiene 101 (sin_stock)
    fireEvent.click(screen.getByTestId("stock-toggle-alertas"));
    expect(screen.getByTestId("stock-row-101")).toBeInTheDocument();
    expect(screen.queryByTestId("stock-row-102")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("stock-toggle-alertas"));

    // Modal + Elegir productos -> seleccionar Caramelo Suelto (103) y guardar
    fireEvent.click(screen.getByTestId("btn-stock-elegir-productos"));
    expect(screen.getByTestId("stock-picker-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("picker-chk-103"));
    fireEvent.change(screen.getByTestId("picker-ini-103"), { target: { value: "25" } });
    fireEvent.change(screen.getByTestId("picker-min-103"), { target: { value: "10" } });
    fireEvent.click(screen.getByTestId("btn-picker-guardar"));

    await waitFor(() => {
      expect(bulkSpy).toHaveBeenCalledWith([
        { producto_id: 103, controla_stock: 1, stock_inicial: 25, stock_minimo: 10 },
      ]);
    });

    // Modal Conteo Físico con preview de diferencia en vivo (+8)
    fireEvent.click(screen.getByTestId("btn-stock-conteo-101"));
    expect(screen.getByTestId("stock-conteo-modal")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-conteo-fisico"), { target: { value: "8" } });
    expect(screen.getByTestId("conteo-diff-preview")).toHaveTextContent("+8");
    fireEvent.click(screen.getByTestId("btn-confirm-conteo"));

    await waitFor(() => {
      expect(conteoSpy).toHaveBeenCalledWith(101, { stock_fisico: 8, motivo: undefined });
    });

    // Modal Ajuste / Merma
    fireEvent.click(screen.getByTestId("btn-stock-ajuste-102"));
    expect(screen.getByTestId("stock-ajuste-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("btn-ajuste-modo-merma"));
    fireEvent.change(screen.getByTestId("input-ajuste-cantidad"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("input-ajuste-motivo"), {
      target: { value: "Botella rota" },
    });
    fireEvent.click(screen.getByTestId("btn-confirm-ajuste"));

    await waitFor(() => {
      expect(ajusteSpy).toHaveBeenCalledWith(102, {
        cantidad_delta: -2,
        tipo: "merma",
        motivo: "Botella rota",
      });
    });

    // Modal Kardex / Movimientos
    fireEvent.click(screen.getByTestId("btn-stock-movs-101"));
    await waitFor(() => {
      expect(screen.getByTestId("stock-kardex-modal")).toBeInTheDocument();
      expect(screen.getByTestId("kardex-row-1")).toHaveTextContent("20/12/2026 12:00:00");
    });
  });

  it("2. En Caja POS muestra badge discreto solo en controla_stock=1, jamás bloquea stock 0/negativo y descuenta al instante", () => {
    const productos = makeBaseProductos();
    // Dejar Marlboro en -2 para probar stock negativo
    productos[0].stock_actual = -2;
    const onSelectProduct = vi.fn();

    render(
      <ProductCatalog
        productos={productos}
        onSelectProduct={onSelectProduct}
        isCached={false}
        onRefreshCatalog={vi.fn()}
      />
    );

    // Controlados muestran el numerito discreto
    expect(screen.getByTestId("pos-stock-badge-101")).toHaveTextContent("Stock: -2");
    expect(screen.getByTestId("pos-stock-badge-102")).toHaveTextContent("Stock: 12");
    // No controlado NO muestra badge
    expect(screen.queryByTestId("pos-stock-badge-103")).not.toBeInTheDocument();

    // Producto con stock negativo NO está deshabilitado y permite agregar al carrito
    const cardNeg = screen.getByTestId("prod-card-101") as HTMLButtonElement;
    expect(cardNeg.disabled).toBe(false);
    fireEvent.click(cardNeg);
    expect(onSelectProduct).toHaveBeenCalledWith(productos[0]);

    // Helper de descuento inmediato en memoria actualiza stock al instante (sin tocar no controlados)
    const updated = aplicarDescuentoStockProductos(productos, [
      {
        producto_id: 101,
        producto: "Marlboro Box 20",
        cantidad: 1,
        unidad: "Unidad",
        precio_unit: 4200,
        subtotal: 4200,
      },
      {
        producto_id: 103,
        producto: "Caramelo Suelto",
        cantidad: 5,
        unidad: "Unidad",
        precio_unit: 100,
        subtotal: 500,
      },
    ]);
    expect(updated[0].stock_actual).toBe(-3);
    expect(updated[2].stock_actual).toBe(0);
  });

  it("3. En Recepción de Mercadería muestra 'Sumar stock (+X u.)' únicamente para productos con controla_stock=1", async () => {
    const productos = makeBaseProductos();
    const mockApi = new MockApiClient();
    vi.spyOn(mockApi, "listarRecepciones").mockResolvedValue({
      status: 200,
      data: { total: 0, recepciones: [] },
    });
    setApiClient(mockApi);

    render(
      <MerchandiseReception
        productos={productos}
        proveedoresExistentes={["Coca Cola", "Arcor"]}
        onRefreshCatalog={vi.fn().mockResolvedValue(undefined)}
        onAddToast={vi.fn()}
        isDemo={true}
      />
    );

    // Abrir carga manual (hay 1 renglón inicial)
    fireEvent.click(screen.getByTestId("btn-start-manual-reception"));
    await waitFor(() => {
      expect(screen.getByTestId("input-rec-cant-0")).toBeInTheDocument();
    });

    // Sin producto vinculado no aparece el checkbox
    expect(screen.queryByTestId("chk-rec-sumar-stock-0")).not.toBeInTheDocument();

    // Vincular producto NO controlado (Caramelo Suelto, id 103) -> NO debe aparecer
    const comboInput = screen.getByTestId("combobox-input-prod-0");
    fireEvent.focus(comboInput);
    fireEvent.change(comboInput, { target: { value: "Caramelo Suelto" } });
    fireEvent.mouseDown(screen.getByTestId("combobox-option-0-103"));
    expect(screen.queryByTestId("chk-rec-sumar-stock-0")).not.toBeInTheDocument();

    // Desvincular y vincular producto controlado (Coca Cola 500ml, id 102) con 2 bultos x 6 u. -> SÍ aparece con (+12 u.)
    fireEvent.click(screen.getByTestId("btn-unlink-prod-0"));
    fireEvent.change(screen.getByTestId("input-rec-cant-0"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("input-rec-bulto-0"), { target: { value: "6" } });
    const comboInput2 = screen.getByTestId("combobox-input-prod-0");
    fireEvent.focus(comboInput2);
    fireEvent.change(comboInput2, { target: { value: "Coca Cola 500ml" } });
    fireEvent.mouseDown(screen.getByTestId("combobox-option-0-102"));

    const chkStock = screen.getByTestId("chk-rec-sumar-stock-0") as HTMLInputElement;
    expect(chkStock).toBeInTheDocument();
    expect(chkStock.checked).toBe(true);
    expect(screen.getByTestId("label-rec-sumar-stock-0")).toHaveTextContent("Sumar stock (+12 u.)");
  });

  it("4. Modales en portal (document.body), cierre con Escape/backdrop, chips de categoría bidireccionales y auto-selección al escribir en Stock inicial o mínimo", async () => {
    const productos = makeBaseProductos();
    const stockItems: StockItem[] = [
      {
        id: 101,
        id_producto: 101,
        nombre: "Marlboro Box 20",
        categoria: "Cigarrillos y Tabaquería",
        proveedor: "Massalin",
        unidad: "Unidad",
        costo_vigente: 3000,
        precio_venta: 4200,
        controla_stock: 1,
        stock_actual: 0,
        stock_minimo: 5,
        estado_stock: "sin_stock",
        valorizado: 0,
      },
    ];

    const mockApi = new MockApiClient();
    vi.spyOn(mockApi, "obtenerStock").mockResolvedValue({
      status: 200,
      data: {
        items: stockItems,
        resumen: {
          total_controlados: 1,
          sin_stock_o_negativo: 1,
          bajo_minimo: 0,
          ok: 0,
          valorizado_total: 0,
        },
      },
    });
    const bulkSpy = vi.spyOn(mockApi, "configurarStockMasivo").mockResolvedValue({
      status: 200,
      data: { actualizados: 1, movimientos_creados: 1, items: [], mensaje: "Guardado OK" },
    });
    setApiClient(mockApi);

    const { container } = render(
      <StockAdmin
        productos={productos}
        onRefreshCatalog={vi.fn().mockResolvedValue(undefined)}
        onAddToast={vi.fn()}
        isDemo={true}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("stock-row-101")).toBeInTheDocument();
    });

    // 1. Abrir modal "+ Elegir productos" y verificar portal directo en document.body
    fireEvent.click(screen.getByTestId("btn-stock-elegir-productos"));
    const pickerModal = screen.getByTestId("stock-picker-modal");
    expect(pickerModal.parentElement).toBe(document.body);
    expect(container.contains(pickerModal)).toBe(false);
    expect(pickerModal.className).toContain("z-[9999]");

    // 2. Cerrar con tecla Escape
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("stock-picker-modal")).not.toBeInTheDocument();

    // 3. Verificar también portal + cierre con Escape en modal de Conteo físico
    fireEvent.click(screen.getByTestId("btn-stock-conteo-101"));
    const conteoModal = screen.getByTestId("stock-conteo-modal");
    expect(conteoModal.parentElement).toBe(document.body);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("stock-conteo-modal")).not.toBeInTheDocument();

    // 4. Reabrir "+ Elegir productos": probar chips rápidos de categoría y sincronización con <select>
    fireEvent.click(screen.getByTestId("btn-stock-elegir-productos"));
    expect(screen.getByTestId("picker-item-101")).toBeInTheDocument();
    expect(screen.getByTestId("picker-item-102")).toBeInTheDocument();
    expect(screen.getByTestId("picker-item-103")).toBeInTheDocument();

    const chipGolosinas = screen.getByTestId("picker-chip-categoria-Golosinas y Chocolates");
    fireEvent.click(chipGolosinas);

    // Solo queda visible Caramelo Suelto (103) y el <select> queda sincronizado
    expect(screen.getByTestId("picker-item-103")).toBeInTheDocument();
    expect(screen.queryByTestId("picker-item-101")).not.toBeInTheDocument();
    expect(screen.queryByTestId("picker-item-102")).not.toBeInTheDocument();
    expect((screen.getByTestId("picker-filter-categoria") as HTMLSelectElement).value).toBe(
      "Golosinas y Chocolates"
    );

    // Volver a "Todos" desde el chip
    fireEvent.click(screen.getByTestId("picker-chip-categoria-TODAS"));
    expect(screen.getByTestId("picker-item-101")).toBeInTheDocument();
    expect((screen.getByTestId("picker-filter-categoria") as HTMLSelectElement).value).toBe(
      "TODAS"
    );

    // Búsqueda por preventista ("Arcor") y limpieza rápida con botón interno ×
    fireEvent.change(screen.getByTestId("picker-search-input"), { target: { value: "Arcor" } });
    expect(screen.getByTestId("picker-item-103")).toBeInTheDocument();
    expect(screen.queryByTestId("picker-item-101")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("btn-picker-clear-search"));
    expect(screen.getByTestId("picker-item-101")).toBeInTheDocument();

    // Acción masiva: Seleccionar filtrados (3) <-> Deseleccionar filtrados
    const btnMasivo = screen.getByTestId("btn-picker-seleccionar-filtrados");
    expect(btnMasivo).toHaveTextContent("✓ Seleccionar filtrados (3)");
    fireEvent.click(btnMasivo);
    expect(btnMasivo).toHaveTextContent("Deseleccionar filtrados");
    expect(screen.getByTestId("picker-selected-counter")).toHaveTextContent(
      "3 productos seleccionados"
    );
    fireEvent.click(btnMasivo);
    expect(screen.getByTestId("picker-selected-counter")).toHaveTextContent(
      "0 productos seleccionados"
    );

    // 5. Auto-selección al escribir en Stock inicial de una fila sin tildar
    const chk103 = screen.getByTestId("picker-chk-103") as HTMLInputElement;
    expect(chk103.checked).toBe(false);
    fireEvent.change(screen.getByTestId("picker-ini-103"), { target: { value: "18" } });
    expect(chk103.checked).toBe(true);
    expect(screen.getByTestId("picker-selected-counter")).toHaveTextContent(
      "1 productos seleccionados"
    );

    // Destildar y verificar auto-selección al escribir en Stock mínimo de una fila sin tildar
    fireEvent.click(chk103);
    expect(chk103.checked).toBe(false);
    fireEvent.change(screen.getByTestId("picker-min-103"), { target: { value: "7" } });
    expect(chk103.checked).toBe(true);

    // Guardar selección generada por auto-selección
    fireEvent.click(screen.getByTestId("btn-picker-guardar"));
    await waitFor(() => {
      expect(bulkSpy).toHaveBeenCalledWith([
        { producto_id: 103, controla_stock: 1, stock_inicial: 0, stock_minimo: 7 },
      ]);
    });
  });
});
