import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProductAdmin } from "../src/components/ProductAdmin";
import { Producto } from "../src/types/catalog";
import { IApiClient, setApiClient, activarModoDemo } from "../src/services/api";
import { resetDBInstance } from "../src/services/db";

const PRODUCTOS_BASE: Producto[] = [
  {
    id_producto: 10,
    nombre: "Cerveza Norte 1L",
    categoria: "Bebidas con Alcohol",
    proveedor: "Vinería Tonel",
    unidad: "Unidad",
    costo: 1450,
    costo_normal: 1450,
    costo_promo: null,
    margen_porcentaje: 0.52,
    precio_venta: 2200,
    precio_dia: 2200,
    activo: true,
    fecha_act: "2026-12-01",
    proveedores: [],
  },
  {
    id_producto: 11,
    nombre: "Coca Cola 2.25L",
    categoria: "Bebidas e Infusiones",
    proveedor: "Coca Cola",
    unidad: "Unidad",
    costo: 1800,
    costo_normal: 1800,
    costo_promo: null,
    margen_porcentaje: 0.4,
    precio_venta: 2500,
    precio_dia: 2500,
    activo: true,
    fecha_act: "2026-12-01",
    proveedores: [],
  },
];

describe("ProductAdmin + MerchandiseReception — Sub-pestañas, Gemini multiparte, prorrateo, desglose, inline y Vendedor Ambulante", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetDBInstance();
    activarModoDemo();
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    const actWarnings = consoleErrorSpy.mock.calls.filter((call) =>
      call.some((arg) => typeof arg === "string" && arg.includes("not wrapped in act"))
    );
    expect(actWarnings).toHaveLength(0);
    consoleErrorSpy.mockRestore();
  });

  it("1. Sub-pestañas en ProductAdmin, subida multiparte mockeada, línea $0 destildada, Activar preventista tildado por defecto, prorrateo en vivo, desglose y creación inline", async () => {
    const mockApi = {
      isDemo: () => false,
      extraerRecepcion: vi.fn(async () => ({
        status: 200,
        data: {
          fecha_recepcion: "2026-12-03",
          preventista_sugerido: "Norte",
          alias_criterio: "cuit",
          emisor_razon_social: "ZACARIAS PEJINAKIS",
          emisor_cuit: "30652910234",
          tipo_comprobante: "FACTURA B",
          numero_comprobante: "0001-00055511",
          condicion_pago: "CONTADO",
          subtotal_items: 20000,
          impuestos_percepciones: 1000,
          total_final: 21000,
          factor_prorrateo: 1.05,
          diferencia_prorrateo: 1000,
          porcentaje_prorrateo: 5,
          diferencia_matematica: 0,
          posible_duplicado: true,
          recepcion_duplicada_id: 7,
          observaciones_extraccion: null,
          items: [
            {
              incluido: false,
              codigo_proveedor: "999",
              descripcion: "PEDIDO AC DIGITAL",
              cantidad: 1,
              unidades_por_bulto: 1,
              importe_linea_raw: 0,
              importe_prorrateado: 0,
              costo_unitario_final: 0,
              es_informativo_cero: true,
              producto_id: null,
              producto_nombre: null,
              vinculo_memorizado: false,
              es_desglose: false,
              desglose_sugerido: null,
            },
            {
              incluido: true,
              codigo_proveedor: "004999",
              descripcion: "PROMO ULEV",
              cantidad: 1,
              unidades_por_bulto: 1,
              importe_linea_raw: 18000,
              importe_prorrateado: 18900,
              costo_unitario_final: 18900,
              es_informativo_cero: false,
              producto_id: null,
              producto_nombre: null,
              vinculo_memorizado: false,
              es_desglose: false,
              desglose_sugerido: null,
            },
            {
              incluido: true,
              codigo_proveedor: "005000",
              descripcion: "HIELO ROLITO 2KG",
              cantidad: 2,
              unidades_por_bulto: 1,
              importe_linea_raw: 2000,
              importe_prorrateado: 2100,
              costo_unitario_final: 1050,
              es_informativo_cero: false,
              producto_id: null,
              producto_nombre: null,
              vinculo_memorizado: false,
              es_desglose: false,
              desglose_sugerido: null,
            },
          ],
        },
      })),
      guardarRecepcion: vi.fn(async (payload) => ({
        status: 201,
        data: {
          recepcion: {
            id: 42,
            fecha_recepcion: payload.fecha_recepcion,
            preventista: payload.preventista,
            es_sin_boleta: payload.es_sin_boleta,
            subtotal_raw: 20000,
            impuestos_percepciones: 1000,
            total_final: payload.total_final,
            cantidad_items: payload.items.length,
            items: [],
          },
          productos_creados: 1,
          costos_actualizados: 1,
          items_guardados: payload.items.length,
          posible_duplicado: true,
          mensaje: "Recepción guardada",
        },
      })),
      listarRecepciones: vi.fn(async () => ({
        status: 200,
        data: {
          total: 1,
          recepciones: [
            {
              id: 42,
              fecha_recepcion: "2026-12-03",
              preventista: "Norte",
              es_sin_boleta: false,
              tipo_comprobante: "FACTURA B",
              numero_comprobante: "0001-00055511",
              subtotal_raw: 20000,
              impuestos_percepciones: 1000,
              total_final: 21000,
              cantidad_items: 2,
            },
          ],
        },
      })),
      obtenerRecepcionDetalle: vi.fn(async () => ({
        status: 200,
        data: {
          id: 42,
          fecha_recepcion: "2026-12-03",
          preventista: "Norte",
          es_sin_boleta: false,
          subtotal_raw: 20000,
          impuestos_percepciones: 1000,
          total_final: 21000,
          cantidad_items: 1,
          items: [
            {
              id: 1,
              recepcion_id: 42,
              codigo_proveedor: "004999",
              descripcion_comprobante: "PROMO ULEV",
              producto_id: 10,
              producto_nombre: "Cerveza Norte 1L",
              es_desglose: true,
              cantidad: 1,
              unidades_por_bulto: 12,
              importe_linea_raw: 18000,
              importe_prorrateado: 18900,
              costo_unitario_final: 1575,
              tipo_costo: "normal",
              actualizo_catalogo: true,
            },
          ],
        },
      })),
      eliminarRecepcion: vi.fn(async () => ({
        status: 200,
        data: { status: "eliminada", id: 42, mensaje: "Eliminada" },
      })),
    } as unknown as IApiClient;

    setApiClient(mockApi);
    const onRefresh = vi.fn(async () => {});
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={PRODUCTOS_BASE}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    // 1. Por defecto abre Catálogo (cero regresión)
    expect(screen.getByTestId("productos-subtabs")).toBeInTheDocument();
    expect(screen.getByTestId("admin-table")).toBeInTheDocument();

    // 2. Cambiar a sub-pestaña Recepción de Mercadería
    await userEvent.click(screen.getByTestId("subtab-recepcion"));
    expect(screen.getByTestId("merchandise-reception-container")).toBeInTheDocument();
    const entryGrid = screen.getByTestId("reception-entry-cards");
    const uploadCard = screen.getByTestId("card-upload-invoice");
    const manualCard = screen.getByTestId("card-manual-reception");
    expect(entryGrid.className).toContain("lg:grid-cols-2");
    expect(uploadCard.className).toContain("min-w-0");
    expect(manualCard.className).toContain("min-w-0");
    const manualBullets = manualCard.querySelectorAll("li");
    expect(manualBullets.length).toBe(3);
    manualBullets.forEach((li) => {
      expect(li.textContent || "").not.toContain("•");
    });

    // 3. Subir 2 hojas multiparte y quitar 1 antes de agregar otra
    const fileInput = screen.getByTestId("input-reception-files") as HTMLInputElement;
    const f1 = new File(["img1"], "hoja1.jpg", { type: "image/jpeg" });
    const f2 = new File(["img2"], "hoja2.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [f1, f2] } });

    await waitFor(() => {
      expect(screen.getByTestId("pending-file-item-0")).toBeInTheDocument();
      expect(screen.getByTestId("pending-file-item-1")).toBeInTheDocument();
    });

    // Analizar con Gemini
    await userEvent.click(screen.getByTestId("btn-analyze-gemini"));

    await waitFor(() => {
      expect(screen.getByTestId("reception-review-panel")).toBeInTheDocument();
    });
    expect(mockApi.extraerRecepcion).toHaveBeenCalledTimes(1);

    // Advertencia de posible duplicado y prorrateo activo visibles
    expect(screen.getByTestId("badge-duplicate-warning")).toBeInTheDocument();
    expect(screen.getByTestId("proration-live-badge")).toHaveTextContent("+$1.000 (+5%)");

    // Línea 0 ($0 PEDIDO AC DIGITAL) llega destildada; Activar preventista viene TILDADO por defecto
    expect((screen.getByTestId("chk-rec-include-0") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("chk-rec-include-1") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("chk-rec-activar-1") as HTMLInputElement).checked).toBe(true);

    // Desglosar renglón 1 (PROMO ULEV -> 1 cajón x 12 Cerveza Norte 1L)
    await userEvent.click(screen.getByTestId("btn-desglosar-1"));
    expect(screen.getByTestId("desglose-panel-1")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("desglose-select-prod-0"), { target: { value: "10" } });
    fireEvent.change(screen.getByTestId("desglose-input-bulto-0"), { target: { value: "12" } });
    await userEvent.click(screen.getByTestId("btn-apply-desglose-1"));

    // Costo unitario final calculado = 18900 / 12 = $1.575 y comparativa vs $1.450 (+8.6%)
    expect(screen.getByTestId("cell-costo-final-1")).toHaveTextContent("$1.575");
    expect(screen.getByTestId("cost-delta-1")).toHaveTextContent("$1.450 → $1.575 (+8.6%)");

    // Prorrateo en vivo al editar Total Final de 21000 a 22000 (+10%)
    fireEvent.change(screen.getByTestId("input-rec-total-final"), { target: { value: "22000" } });
    expect(screen.getByTestId("proration-live-badge")).toHaveTextContent("+$2.000 (+10%)");
    // 18000 * 1.1 = 19800 / 12 = $1.650
    expect(screen.getByTestId("cell-costo-final-1")).toHaveTextContent("$1.650");

    // Creación inline de producto nuevo en renglón 2 (HIELO ROLITO 2KG)
    await userEvent.click(screen.getByTestId("btn-inline-new-prod-2"));
    expect(screen.getByTestId("inline-new-prod-box-2")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-new-prod-nombre-2"), {
      target: { value: "Hielo Rolito 2kg" },
    });
    fireEvent.change(screen.getByTestId("input-new-prod-precio-2"), { target: { value: "1800" } });

    // Confirmar y guardar recepción
    await userEvent.click(screen.getByTestId("btn-save-reception"));
    await waitFor(() => {
      expect(mockApi.guardarRecepcion).toHaveBeenCalledTimes(1);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    const savedArg = (mockApi.guardarRecepcion as any).mock.calls[0][0];
    expect(savedArg.preventista).toBe("Norte");
    expect(savedArg.items).toHaveLength(2);
    expect(savedArg.items[0].activar_como_actual).toBe(true);
    expect(savedArg.items[0].es_desglose).toBe(true);
    expect(savedArg.items[0].unidades_por_bulto).toBe(12);
    expect(savedArg.items[1].crear_producto_nuevo.nombre).toBe("Hielo Rolito 2kg");
    expect(savedArg.items[1].crear_producto_nuevo.precio_venta).toBe(1800);

    // Tras guardar navega a Historial de Recepciones y permite ver detalle y eliminar
    await waitFor(() => {
      expect(screen.getByTestId("history-row-42")).toBeInTheDocument();
    });
    await userEvent.click(screen.getByTestId("btn-view-rec-42"));
    await waitFor(() => {
      expect(screen.getByTestId("history-detail-42")).toBeInTheDocument();
    });
  });

  it("2. Flujo Carga Manual (Sin boleta) fija Vendedor Ambulante y guarda sin depender de Gemini", async () => {
    const mockApi = {
      isDemo: () => false,
      guardarRecepcion: vi.fn(async (payload) => ({
        status: 201,
        data: {
          recepcion: {
            id: 99,
            fecha_recepcion: payload.fecha_recepcion,
            preventista: payload.preventista,
            es_sin_boleta: true,
            subtotal_raw: 6000,
            impuestos_percepciones: 0,
            total_final: 6000,
            cantidad_items: 1,
            items: [],
          },
          productos_creados: 0,
          costos_actualizados: 0,
          items_guardados: 1,
          posible_duplicado: false,
          mensaje: "Guardada",
        },
      })),
      listarRecepciones: vi.fn(async () => ({
        status: 200,
        data: { total: 0, recepciones: [] },
      })),
    } as unknown as IApiClient;

    setApiClient(mockApi);
    const onRefresh = vi.fn(async () => {});
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={PRODUCTOS_BASE}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    await userEvent.click(screen.getByTestId("subtab-recepcion"));
    await userEvent.click(screen.getByTestId("btn-start-manual-reception"));

    const provInput = screen.getByTestId("input-rec-preventista") as HTMLInputElement;
    expect(provInput.value).toBe("Vendedor Ambulante");
    expect(provInput.disabled).toBe(true);

    fireEvent.change(screen.getByTestId("input-rec-observaciones"), {
      target: { value: "Pedro - Panadería artesanal" },
    });
    fireEvent.change(screen.getByTestId("input-rec-desc-0"), {
      target: { value: "Facturas surtidas x docena" },
    });
    fireEvent.change(screen.getByTestId("input-rec-cant-0"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("input-rec-importe-0"), { target: { value: "6000" } });

    expect(screen.getByTestId("cell-costo-final-0")).toHaveTextContent("$3.000");
    expect((screen.getByTestId("chk-rec-activar-0") as HTMLInputElement).checked).toBe(true);

    await userEvent.click(screen.getByTestId("btn-save-reception"));
    await waitFor(() => {
      expect(mockApi.guardarRecepcion).toHaveBeenCalledTimes(1);
    });
    const sent = (mockApi.guardarRecepcion as any).mock.calls[0][0];
    expect(sent.es_sin_boleta).toBe(true);
    expect(sent.preventista).toBe("Vendedor Ambulante");
    expect(sent.observaciones).toBe("Pedro - Panadería artesanal");
    expect(sent.total_final).toBe(6000);
  });

  it("3. Combobox buscador en vivo, asociación de alias de preventista (DISTRIBUIDORA DON PEDRO -> Secco) y pago Mixto", async () => {
    const mockApi = {
      isDemo: () => false,
      extraerRecepcion: vi.fn(async () => ({
        status: 200,
        data: {
          fecha_recepcion: "2026-12-03",
          preventista_sugerido: "DISTRIBUIDORA DON PEDRO S.R.L.",
          alias_criterio: null,
          alias_encontrado: false,
          emisor_razon_social: "DISTRIBUIDORA DON PEDRO S.R.L.",
          emisor_cuit: "30709654183",
          tipo_comprobante: "FACTURA B",
          numero_comprobante: "0002-00019999",
          condicion_pago: "CONTADO",
          subtotal_items: 30000,
          impuestos_percepciones: 0,
          total_final: 30000,
          factor_prorrateo: 1,
          diferencia_prorrateo: 0,
          porcentaje_prorrateo: 0,
          diferencia_matematica: 0,
          posible_duplicado: false,
          recepcion_duplicada_id: null,
          observaciones_extraccion: null,
          items: [
            {
              incluido: true,
              codigo_proveedor: "200090",
              descripcion: "SECCO POMELO 1500X6",
              cantidad: 4,
              unidades_por_bulto: 6,
              importe_linea_raw: 30000,
              importe_prorrateado: 30000,
              costo_unitario_final: 1250,
              es_informativo_cero: false,
              producto_id: null,
              producto_nombre: null,
              vinculo_memorizado: false,
              es_desglose: false,
              desglose_sugerido: null,
            },
          ],
        },
      })),
      listarAliasesPreventistas: vi.fn(async () => ({
        status: 200,
        data: { aliases: [] },
      })),
      guardarAliasPreventista: vi.fn(async (payload) => ({
        status: 200,
        data: {
          alias: {
            id: 15,
            preventista_real: payload.preventista_real,
            cuit: payload.cuit ?? null,
            razon_social_patron: payload.razon_social_patron ?? null,
          },
          mensaje: "Alias guardado",
        },
      })),
      guardarRecepcion: vi.fn(async (payload) => ({
        status: 201,
        data: {
          recepcion: {
            id: 105,
            fecha_recepcion: payload.fecha_recepcion,
            preventista: payload.preventista,
            es_sin_boleta: false,
            condicion_pago: payload.condicion_pago,
            subtotal_raw: 30000,
            impuestos_percepciones: 0,
            total_final: payload.total_final,
            cantidad_items: payload.items.length,
            items: [],
          },
          productos_creados: 0,
          costos_actualizados: 1,
          items_guardados: 1,
          posible_duplicado: false,
          mensaje: "Recepción guardada",
        },
      })),
      listarRecepciones: vi.fn(async () => ({
        status: 200,
        data: { total: 0, recepciones: [] },
      })),
    } as unknown as IApiClient;

    setApiClient(mockApi);
    const onRefresh = vi.fn(async () => {});
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={PRODUCTOS_BASE}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    await userEvent.click(screen.getByTestId("subtab-recepcion"));
    const fileInput = screen.getByTestId("input-reception-files") as HTMLInputElement;
    const pdfFile = new File(["pdf"], "secco.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("pending-file-item-0")).toBeInTheDocument();
    });
    await userEvent.click(screen.getByTestId("btn-analyze-gemini"));

    await waitFor(() => {
      expect(screen.getByTestId("reception-review-panel")).toBeInTheDocument();
    });

    // 1. Pista clara del emisor detectado + checkbox Recordar alias tildado por defecto
    const issuerHint = screen.getByTestId("detected-issuer-hint");
    expect(issuerHint).toHaveTextContent("Detectado en boleta:");
    expect(issuerHint).toHaveTextContent("DISTRIBUIDORA DON PEDRO S.R.L.");
    expect(issuerHint).toHaveTextContent("CUIT 30709654183");
    expect((screen.getByTestId("chk-rec-recordar-alias") as HTMLInputElement).checked).toBe(true);

    // Asociar preventista "Secco" y guardar alias ahora
    const prevInput = screen.getByTestId("input-rec-preventista") as HTMLInputElement;
    fireEvent.change(prevInput, { target: { value: "Secco" } });
    await userEvent.click(screen.getByTestId("btn-save-alias-now"));
    await waitFor(() => {
      expect(mockApi.guardarAliasPreventista).toHaveBeenCalledWith({
        preventista_real: "Secco",
        cuit: "30709654183",
        razon_social_patron: "DISTRIBUIDORA DON PEDRO S.R.L.",
      });
    });

    // 2. Condición de pago normalizada a Efectivo ("CONTADO") -> cambiar a Mixto y autocompletar split
    const condSelect = screen.getByTestId("select-rec-condicion") as HTMLSelectElement;
    expect(condSelect.value).toBe("Efectivo");
    fireEvent.change(condSelect, { target: { value: "Mixto" } });

    const mixtoEf = screen.getByTestId("input-rec-mixto-efectivo") as HTMLInputElement;
    const mixtoTr = screen.getByTestId("input-rec-mixto-transferencia") as HTMLInputElement;
    fireEvent.change(mixtoEf, { target: { value: "20000" } });
    expect(mixtoTr.value).toBe("10000");

    // 3. CatalogProductCombobox filtra en vivo y al elegir vincula + tilda Actualizar catálogo
    expect((screen.getByTestId("chk-rec-update-cat-0") as HTMLInputElement).checked).toBe(false);
    const comboInput = screen.getByTestId("combobox-input-prod-0") as HTMLInputElement;
    await userEvent.click(comboInput);
    fireEvent.change(comboInput, { target: { value: "coca" } });

    const listBox = screen.getByTestId("combobox-list-prod-0");
    expect(listBox).toHaveTextContent("Coca Cola 2.25L");
    expect(listBox).not.toHaveTextContent("Cerveza Norte 1L");

    fireEvent.mouseDown(screen.getByTestId("combobox-option-0-11"));
    expect(screen.getByTestId("linked-prod-chip-0")).toHaveTextContent("Coca Cola 2.25L");
    expect((screen.getByTestId("chk-rec-update-cat-0") as HTMLInputElement).checked).toBe(true);

    // 4. Confirmar y guardar recepción envía preventista Secco, condicion_pago Mixto formateado y recordar_alias=true
    await userEvent.click(screen.getByTestId("btn-save-reception"));
    await waitFor(() => {
      expect(mockApi.guardarRecepcion).toHaveBeenCalledTimes(1);
    });
    const savedPayload = (mockApi.guardarRecepcion as any).mock.calls[0][0];
    expect(savedPayload.preventista).toBe("Secco");
    expect(savedPayload.recordar_alias).toBe(true);
    expect(savedPayload.condicion_pago).toBe("Mixto (Efectivo $20.000 + Transf. $10.000)");
    expect(savedPayload.items[0].producto_id).toBe(11);
    expect(savedPayload.items[0].actualizar_catalogo).toBe(true);
  });
});
