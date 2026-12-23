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

  it("2. Flujo Carga Manual (Sin boleta) arranca con Preventista vacío, permite elegir Panadería del selector y guarda sin depender de Gemini", async () => {
    const productosConPanaderia: Producto[] = [
      ...PRODUCTOS_BASE,
      {
        id_producto: 45,
        nombre: "Tortilla Jujeña",
        categoria: "Panadería",
        proveedor: "Panadería",
        unidad: "Unidad",
        costo: 180,
        costo_normal: 180,
        costo_promo: null,
        margen_porcentaje: 0.6,
        precio_venta: 300,
        precio_dia: 300,
        activo: true,
        fecha_act: "2026-12-01",
        proveedores: [],
      },
    ];

    const mockApi = {
      isDemo: () => false,
      listarAliasesPreventistas: vi.fn(async () => ({
        status: 200,
        data: { aliases: [] },
      })),
      guardarRecepcion: vi.fn(async (payload) => ({
        status: 201,
        data: {
          recepcion: {
            id: 99,
            fecha_recepcion: payload.fecha_recepcion,
            preventista: payload.preventista,
            es_sin_boleta: true,
            condicion_pago: payload.condicion_pago,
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
        productos={productosConPanaderia}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    await userEvent.click(screen.getByTestId("subtab-recepcion"));
    expect(screen.getByTestId("card-manual-reception")).toHaveTextContent(
      "Permite elegir cualquier preventista (ej. Panadería, Vendedor Ambulante, etc.)"
    );

    await userEvent.click(screen.getByTestId("btn-start-manual-reception"));

    const provInput = screen.getByTestId("input-rec-preventista") as HTMLInputElement;
    expect(provInput.value).toBe("");
    expect(provInput.disabled).toBe(false);
    expect(provInput.placeholder).toBe(
      "Elegir preventista (ej. Panadería, Vendedor Ambulante)..."
    );
    expect(screen.getByTestId("reception-review-panel")).toHaveTextContent("Recepción Manual");

    const obsInput = screen.getByTestId("input-rec-observaciones") as HTMLInputElement;
    expect(obsInput.placeholder).toBe("Detalle u observación (opcional)");

    fireEvent.change(obsInput, {
      target: { value: "Reparto mañana sin boleta" },
    });
    fireEvent.change(screen.getByTestId("input-rec-desc-0"), {
      target: { value: "Facturas surtidas x docena" },
    });
    fireEvent.change(screen.getByTestId("input-rec-cant-0"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("input-rec-importe-0"), { target: { value: "6000" } });

    expect(screen.getByTestId("cell-costo-final-0")).toHaveTextContent("$3.000");
    expect((screen.getByTestId("chk-rec-activar-0") as HTMLInputElement).checked).toBe(true);

    // Si intenta guardar con preventista vacío, bloquea y muestra aviso claro
    await userEvent.click(screen.getByTestId("btn-save-reception"));
    expect(screen.getByTestId("reception-save-error")).toHaveTextContent(
      "Ingresá o seleccioná el preventista antes de guardar."
    );
    expect(mockApi.guardarRecepcion).not.toHaveBeenCalled();

    // Abrir selector de preventista: muestra tanto "Panadería" como "Vendedor Ambulante"
    await userEvent.click(provInput);
    const suggestions = await screen.findByTestId("preventista-suggestions-list");
    expect(suggestions).toHaveTextContent("Panadería");
    expect(suggestions).toHaveTextContent("Vendedor Ambulante");

    fireEvent.mouseDown(screen.getByTestId("preventista-option-Panadería"));
    expect(provInput.value).toBe("Panadería");
    expect(screen.getByTestId("reception-review-panel")).toHaveTextContent(
      "Recepción Manual — Panadería"
    );

    await userEvent.click(screen.getByTestId("btn-save-reception"));
    await waitFor(() => {
      expect(mockApi.guardarRecepcion).toHaveBeenCalledTimes(1);
    });
    const sent = (mockApi.guardarRecepcion as any).mock.calls[0][0];
    expect(sent.es_sin_boleta).toBe(true);
    expect(sent.preventista).toBe("Panadería");
    expect(sent.observaciones).toBe("Reparto mañana sin boleta");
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

  it("4. PVP manual precargado al vincular, margen en vivo (Normal, Promo y alerta <= costo), Antes: $, validación de PVP vacío y envío de precio_venta", async () => {
    const productosV4: Producto[] = [
      ...PRODUCTOS_BASE,
      {
        id_producto: 121,
        nombre: "Caja X 18 Saquitos Bonafide Sensaciones",
        categoria: "Bebidas e Infusiones",
        proveedor: "Condar",
        unidad: "Unidad",
        costo: 3500,
        costo_normal: 4000,
        costo_promo: null,
        margen_porcentaje: 0.43,
        precio_venta: 5000,
        precio_dia: 5000,
        activo: true,
        fecha_act: "2026-12-01",
        proveedores: [
          {
            id: 1,
            proveedor: "Condar",
            costo: 3500,
            costo_normal: 4000,
            costo_promo: null,
            es_principal: true,
          },
        ],
      },
    ];

    const mockApi = {
      isDemo: () => false,
      guardarRecepcion: vi.fn(async (payload) => ({
        status: 201,
        data: {
          recepcion: {
            id: 201,
            fecha_recepcion: payload.fecha_recepcion,
            preventista: payload.preventista,
            es_sin_boleta: payload.es_sin_boleta,
            subtotal_raw: 3900,
            impuestos_percepciones: 0,
            total_final: payload.total_final,
            cantidad_items: 1,
            items: [],
          },
          productos_creados: 0,
          productos_actualizados: 1,
          costos_actualizados: 1,
          precios_venta_actualizados: 1,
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
        productos={productosV4}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    await userEvent.click(screen.getByTestId("subtab-recepcion"));
    await userEvent.click(screen.getByTestId("btn-start-manual-reception"));

    fireEvent.change(screen.getByTestId("input-rec-preventista"), {
      target: { value: "Condar" },
    });
    fireEvent.change(screen.getByTestId("input-rec-desc-0"), {
      target: { value: "CAFE BONAFIDE CAJA X18" },
    });
    fireEvent.change(screen.getByTestId("input-rec-cant-0"), { target: { value: "1" } });
    fireEvent.change(screen.getByTestId("input-rec-importe-0"), { target: { value: "3900" } });

    // Vincular producto #121 desde combobox (muestra Costo + PVP)
    const comboInput = screen.getByTestId("combobox-input-prod-0");
    await userEvent.click(comboInput);
    fireEvent.change(comboInput, { target: { value: "bonafide" } });
    const opt121 = screen.getByTestId("combobox-option-0-121");
    expect(opt121).toHaveTextContent("Costo: $3.500 · PVP: $5.000");
    fireEvent.mouseDown(opt121);

    // Chip seleccionado muestra Costo y PVP, y el input PVP se precarga en 5000
    expect(screen.getByTestId("linked-prod-chip-0")).toHaveTextContent("PVP:");
    expect(screen.getByTestId("linked-prod-chip-0")).toHaveTextContent("$5.000");
    const pvpInput = screen.getByTestId("input-rec-pvp-0") as HTMLInputElement;
    expect(pvpInput.value).toBe("5000");

    // Modo Normal: costo = 3900, PVP = 5000 -> margen = ((5000-3900)/3900)*100 = +28,21% y Ganancia: $1.100
    const marginPill = screen.getByTestId("margin-pill-rec-0");
    expect(marginPill).toHaveTextContent("+28,21%");
    expect(marginPill).toHaveTextContent("Ganancia: $1.100");
    expect(screen.queryByTestId("pvp-antes-0")).not.toBeInTheDocument();

    // Alerta roja <= costo cuando PVP <= 3900
    fireEvent.change(pvpInput, { target: { value: "3800" } });
    expect(screen.getByTestId("margin-pill-rec-0")).toHaveTextContent("≤ costo");
    expect(screen.getByTestId("pvp-antes-0")).toHaveTextContent("Antes: $5.000");

    // Validación de PVP vacío: muestra error inline y bloquea el botón Guardar
    fireEvent.change(pvpInput, { target: { value: "" } });
    expect(screen.getByTestId("pvp-error-0")).toBeInTheDocument();
    expect((screen.getByTestId("btn-save-reception") as HTMLButtonElement).disabled).toBe(true);

    // Modo Promo: costo promo = 3500 (bajando importe a 3500), Base normal = $4.000, PVP = 5200
    fireEvent.change(screen.getByTestId("input-rec-importe-0"), { target: { value: "3500" } });
    fireEvent.change(screen.getByTestId("select-rec-tipo-costo-0"), {
      target: { value: "promo" },
    });
    fireEvent.change(pvpInput, { target: { value: "5200" } });

    const promoMargin = screen.getByTestId("margin-pill-rec-0");
    // (5200 - 4000) / 4000 = +30% sobre base normal; (5200 - 3500) / 3500 = +48,57% real lote
    expect(promoMargin).toHaveTextContent("+30%");
    expect(promoMargin).toHaveTextContent("Base normal: $4.000");
    expect(promoMargin).toHaveTextContent("Real lote: +48,57%");
    expect((screen.getByTestId("btn-save-reception") as HTMLButtonElement).disabled).toBe(false);

    // Volver a Normal ($3.900, PVP $5.200) y guardar -> envía precio_venta: 5200 y muestra toast con PVP actualizado
    fireEvent.change(screen.getByTestId("select-rec-tipo-costo-0"), {
      target: { value: "normal" },
    });
    fireEvent.change(screen.getByTestId("input-rec-importe-0"), { target: { value: "3900" } });

    await userEvent.click(screen.getByTestId("btn-save-reception"));
    await waitFor(() => {
      expect(mockApi.guardarRecepcion).toHaveBeenCalledTimes(1);
    });
    const sent = (mockApi.guardarRecepcion as any).mock.calls[0][0];
    expect(sent.items[0].precio_venta).toBe(5200);
    expect(onAddToast).toHaveBeenCalledWith(
      expect.stringContaining("1 precio de venta actualizado"),
      "success"
    );
  });

  it("5. + Presentación calcula $3.900 / 18 = $216,67 sin alterar Total Final, deshabilita Desglosar, excluye producto_id duplicado, muestra historial y precarga presentaciones_sugeridas", async () => {
    const productosBonafide: Producto[] = [
      {
        id_producto: 121,
        nombre: "Caja X 18 Saquitos Bonafide Sensaciones",
        categoria: "Bebidas e Infusiones",
        proveedor: "Condar",
        unidad: "Unidad",
        costo: 3500,
        costo_normal: 3500,
        costo_promo: null,
        margen_porcentaje: 0.43,
        precio_venta: 5000,
        precio_dia: 5000,
        activo: true,
        fecha_act: "2026-12-01",
        proveedores: [],
      },
      {
        id_producto: 122,
        nombre: "Saquito Café Bonafide Unidad",
        categoria: "Bebidas e Infusiones",
        proveedor: "Condar",
        unidad: "Unidad",
        costo: 200,
        costo_normal: 200,
        costo_promo: null,
        margen_porcentaje: 0.5,
        precio_venta: 300,
        precio_dia: 300,
        activo: true,
        fecha_act: "2026-12-01",
        proveedores: [],
      },
    ];

    let extractCallCount = 0;
    const mockApi = {
      isDemo: () => false,
      extraerRecepcion: vi.fn(async () => {
        extractCallCount++;
        if (extractCallCount === 1) {
          return {
            status: 200,
            data: {
              fecha_recepcion: "2026-12-06",
              preventista_sugerido: "Condar",
              alias_criterio: "cuit",
              alias_encontrado: true,
              emisor_razon_social: "CONDAR DISTRIBUCIONES S.A.",
              emisor_cuit: "30711223345",
              tipo_comprobante: "FACTURA B",
              numero_comprobante: "0003-00088100",
              condicion_pago: "CONTADO",
              subtotal_items: 3900,
              impuestos_percepciones: 0,
              total_final: 3900,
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
                  codigo_proveedor: "4001",
                  descripcion: "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
                  cantidad: 1,
                  unidades_por_bulto: 1,
                  importe_linea_raw: 3900,
                  importe_prorrateado: 3900,
                  costo_unitario_final: 3900,
                  es_informativo_cero: false,
                  producto_id: 121,
                  producto_nombre: "Caja X 18 Saquitos Bonafide Sensaciones",
                  vinculo_memorizado: true,
                  es_desglose: false,
                  desglose_sugerido: null,
                  presentaciones_sugeridas: [],
                  costo_actual: 3500,
                  costo_normal_actual: 3500,
                  precio_venta_actual: 5000,
                },
              ],
            },
          };
        }
        // Segunda extracción: llega con presentaciones_sugeridas precargadas desde memoria
        return {
          status: 200,
          data: {
            fecha_recepcion: "2026-12-06",
            preventista_sugerido: "Condar",
            alias_criterio: "cuit",
            alias_encontrado: true,
            emisor_razon_social: "CONDAR DISTRIBUCIONES S.A.",
            emisor_cuit: "30711223345",
            tipo_comprobante: "FACTURA B",
            numero_comprobante: "0003-00088101",
            condicion_pago: "CONTADO",
            subtotal_items: 3900,
            impuestos_percepciones: 0,
            total_final: 3900,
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
                codigo_proveedor: "4001",
                descripcion: "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
                cantidad: 1,
                unidades_por_bulto: 1,
                importe_linea_raw: 3900,
                importe_prorrateado: 3900,
                costo_unitario_final: 3900,
                es_informativo_cero: false,
                producto_id: 121,
                producto_nombre: "Caja X 18 Saquitos Bonafide Sensaciones",
                vinculo_memorizado: true,
                es_desglose: false,
                desglose_sugerido: null,
                presentaciones_sugeridas: [
                  {
                    producto_id: 122,
                    producto_nombre: "Saquito Café Bonafide Unidad",
                    unidades_por_bulto: 18,
                    tipo_costo: "normal",
                    costo_unitario_final: 216.67,
                    costo_actual: 216.67,
                    costo_normal_actual: 216.67,
                    precio_venta_actual: 300,
                  },
                ],
                costo_actual: 3900,
                costo_normal_actual: 3900,
                precio_venta_actual: 5200,
              },
            ],
          },
        };
      }),
      guardarRecepcion: vi.fn(async (payload) => ({
        status: 201,
        data: {
          recepcion: {
            id: 301,
            fecha_recepcion: payload.fecha_recepcion,
            preventista: payload.preventista,
            es_sin_boleta: false,
            subtotal_raw: 3900,
            impuestos_percepciones: 0,
            total_final: payload.total_final,
            cantidad_items: 2,
            items: [],
          },
          productos_creados: 0,
          productos_actualizados: 2,
          costos_actualizados: 2,
          precios_venta_actualizados: 1,
          items_guardados: 2,
          posible_duplicado: false,
          mensaje: "Recepción guardada",
        },
      })),
      listarRecepciones: vi.fn(async () => ({
        status: 200,
        data: {
          total: 1,
          recepciones: [
            {
              id: 301,
              fecha_recepcion: "2026-12-06",
              preventista: "Condar",
              es_sin_boleta: false,
              tipo_comprobante: "FACTURA B",
              numero_comprobante: "0003-00088100",
              subtotal_raw: 3900,
              impuestos_percepciones: 0,
              total_final: 3900,
              cantidad_items: 2,
            },
          ],
        },
      })),
      obtenerRecepcionDetalle: vi.fn(async () => ({
        status: 200,
        data: {
          id: 301,
          fecha_recepcion: "2026-12-06",
          preventista: "Condar",
          es_sin_boleta: false,
          subtotal_raw: 3900,
          impuestos_percepciones: 0,
          total_final: 3900,
          cantidad_items: 2,
          items: [
            {
              id: 1,
              recepcion_id: 301,
              codigo_proveedor: "4001",
              descripcion_comprobante: "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
              producto_id: 121,
              producto_nombre: "Caja X 18 Saquitos Bonafide Sensaciones",
              es_desglose: false,
              cantidad: 1,
              unidades_por_bulto: 1,
              importe_linea_raw: 3900,
              importe_prorrateado: 3900,
              costo_unitario_final: 3900,
              tipo_costo: "normal",
              actualizo_catalogo: true,
            },
            {
              id: 2,
              recepcion_id: 301,
              codigo_proveedor: "4001",
              descripcion_comprobante: "CAFE EN SAQUITOS BONAFIDE SENSACIONES 18 UNID",
              producto_id: 122,
              producto_nombre: "Saquito Café Bonafide Unidad",
              es_desglose: 2,
              cantidad: 1,
              unidades_por_bulto: 18,
              importe_linea_raw: 0,
              importe_prorrateado: 0,
              costo_unitario_final: 216.67,
              tipo_costo: "normal",
              actualizo_catalogo: true,
            },
          ],
        },
      })),
    } as unknown as IApiClient;

    setApiClient(mockApi);
    const onRefresh = vi.fn(async () => {});
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={productosBonafide}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    await userEvent.click(screen.getByTestId("subtab-recepcion"));
    const fileInput = screen.getByTestId("input-reception-files") as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File(["pdf"], "condar1.pdf", { type: "application/pdf" })] },
    });
    await waitFor(() => {
      expect(screen.getByTestId("pending-file-item-0")).toBeInTheDocument();
    });
    await userEvent.click(screen.getByTestId("btn-analyze-gemini"));
    await waitFor(() => {
      expect(screen.getByTestId("reception-review-panel")).toBeInTheDocument();
    });

    // Antes de agregar presentación, ✂ Desglosar está habilitado
    expect((screen.getByTestId("btn-desglosar-0") as HTMLButtonElement).disabled).toBe(false);

    // Editar PVP del principal #121 a 5200 y agregar + Presentación
    fireEvent.change(screen.getByTestId("input-rec-pvp-0"), { target: { value: "5200" } });
    await userEvent.click(screen.getByTestId("btn-add-presentacion-0"));

    // ✂ Desglosar queda deshabilitado por exclusión mutua
    expect((screen.getByTestId("btn-desglosar-0") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("presentaciones-block-0")).toHaveTextContent("$3.900");

    // En el combobox de la presentación, #121 está excluido para impedir duplicados
    const presCombo = screen.getByTestId("combobox-input-prod-0-pres-0");
    await userEvent.click(presCombo);
    const presList = screen.getByTestId("combobox-list-prod-0-pres-0");
    expect(presList).not.toHaveTextContent("Caja X 18 Saquitos Bonafide Sensaciones");
    expect(presList).toHaveTextContent("Saquito Café Bonafide Unidad");
    fireEvent.mouseDown(screen.getByTestId("combobox-option-0-pres-0-122"));

    // Configurar divisor ÷18 -> Costo Unit. Final = $3.900 / 18 = $216,67 sin alterar Total Final ($3.900)
    fireEvent.change(screen.getByTestId("input-pres-bulto-0-pres-0".replace("-pres-0", "-0")), {
      target: { value: "18" },
    });
    expect(screen.getByTestId("cell-pres-costo-final-0-0")).toHaveTextContent("$216,67");
    expect((screen.getByTestId("input-pres-pvp-0-0") as HTMLInputElement).value).toBe("300");
    expect(screen.getByTestId("margin-pill-pres-0-0")).toHaveTextContent("+38,46%");
    expect(screen.getByTestId("reception-sticky-summary-bar")).toHaveTextContent(
      "Presentaciones: 1"
    );
    expect(screen.getByTestId("reception-sticky-summary-bar")).toHaveTextContent(
      "Total Final: $3.900"
    );

    // Guardar y verificar payload con presentaciones y Total Final intacto
    await userEvent.click(screen.getByTestId("btn-save-reception"));
    await waitFor(() => {
      expect(mockApi.guardarRecepcion).toHaveBeenCalledTimes(1);
    });
    const sentPayload = (mockApi.guardarRecepcion as any).mock.calls[0][0];
    expect(sentPayload.total_final).toBe(3900);
    expect(sentPayload.items[0].producto_id).toBe(121);
    expect(sentPayload.items[0].precio_venta).toBe(5200);
    expect(sentPayload.items[0].presentaciones).toHaveLength(1);
    expect(sentPayload.items[0].presentaciones[0]).toMatchObject({
      producto_id: 122,
      unidades_por_bulto: 18,
      costo_unitario_final: 216.67,
      precio_venta: 300,
      actualizar_catalogo: true,
      activar_preventista: true,
    });

    // En Historial expandible muestra badge "Presentación" y "— (incluido en ítem)"
    await waitFor(() => {
      expect(screen.getByTestId("history-row-301")).toBeInTheDocument();
    });
    await userEvent.click(screen.getByTestId("btn-view-rec-301"));
    await waitFor(() => {
      expect(screen.getByTestId("history-detail-301")).toBeInTheDocument();
    });
    const detail301 = screen.getByTestId("history-detail-301");
    expect(detail301).toHaveTextContent("Presentación");
    expect(detail301).toHaveTextContent("— (incluido en ítem)");
    expect(detail301).toHaveTextContent("$216,67");

    // Segunda extracción: precarga automáticamente presentaciones_sugeridas (#122 ÷18 -> $216,67, PVP $300)
    await userEvent.click(screen.getByTestId("reception-mode-new"));
    const fileInput2 = screen.getByTestId("input-reception-files") as HTMLInputElement;
    fireEvent.change(fileInput2, {
      target: { files: [new File(["pdf2"], "condar2.pdf", { type: "application/pdf" })] },
    });
    await waitFor(() => {
      expect(screen.getByTestId("pending-file-item-0")).toBeInTheDocument();
    });
    await userEvent.click(screen.getByTestId("btn-analyze-gemini"));
    await waitFor(() => {
      expect(screen.getByTestId("reception-review-panel")).toBeInTheDocument();
    });

    expect(screen.getByTestId("linked-prod-chip-0")).toHaveTextContent(
      "Caja X 18 Saquitos Bonafide Sensaciones"
    );
    expect(screen.getByTestId("linked-prod-chip-0-pres-0")).toHaveTextContent(
      "Saquito Café Bonafide Unidad"
    );
    expect((screen.getByTestId("input-pres-bulto-0-0") as HTMLInputElement).value).toBe("18");
    expect(screen.getByTestId("cell-pres-costo-final-0-0")).toHaveTextContent("$216,67");
    expect((screen.getByTestId("input-pres-pvp-0-0") as HTMLInputElement).value).toBe("300");
  });

  it("6. Historial de Recepciones: renderiza las 4 tarjetas KPI de resumen (Total Gastado, En Efectivo, En Transferencia, Mixto con desglose), línea de Otras condiciones y badge de pago por fila", async () => {
    const mockApi = {
      isDemo: () => false,
      listarRecepciones: vi.fn(async () => ({
        status: 200,
        data: {
          total: 5,
          resumen: {
            cantidad_total: 6,
            total_general: 238494.85,
            efectivo_total: 80000,
            efectivo_cantidad: 2,
            transferencia_total: 103494.85,
            transferencia_cantidad: 2,
            mixto_total: 30000,
            mixto_cantidad: 1,
            mixto_efectivo: 20000,
            mixto_transferencia: 10000,
            otros_total: 25000,
            otros_cantidad: 1,
          },
          recepciones: [
            {
              id: 501,
              fecha_recepcion: "2026-12-14",
              preventista: "Panadería",
              es_sin_boleta: true,
              tipo_comprobante: "SIN BOLETA",
              numero_comprobante: null,
              condicion_pago: "Efectivo",
              subtotal_raw: 50000,
              impuestos_percepciones: 0,
              total_final: 50000,
              cantidad_items: 3,
            },
            {
              id: 502,
              fecha_recepcion: "2026-12-14",
              preventista: "Arcor",
              es_sin_boleta: false,
              tipo_comprobante: "FACTURA A",
              numero_comprobante: "0003-00012345",
              condicion_pago: "Transferencia",
              subtotal_raw: 63494.85,
              impuestos_percepciones: 0,
              total_final: 63494.85,
              cantidad_items: 5,
            },
            {
              id: 503,
              fecha_recepcion: "2026-12-14",
              preventista: "Secco",
              es_sin_boleta: false,
              tipo_comprobante: "FACTURA B",
              numero_comprobante: "0002-00019999",
              condicion_pago: "Mixto (Efectivo $20.000 + Transf. $10.000)",
              subtotal_raw: 30000,
              impuestos_percepciones: 0,
              total_final: 30000,
              cantidad_items: 2,
            },
            {
              id: 504,
              fecha_recepcion: "2026-12-13",
              preventista: "Norte",
              es_sin_boleta: false,
              tipo_comprobante: "FACTURA B",
              numero_comprobante: "0001-00055511",
              condicion_pago: "Cuenta Corriente",
              subtotal_raw: 25000,
              impuestos_percepciones: 0,
              total_final: 25000,
              cantidad_items: 1,
            },
          ],
        },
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
    await userEvent.click(screen.getByTestId("reception-mode-history"));

    await waitFor(() => {
      expect(screen.getByTestId("history-row-501")).toBeInTheDocument();
    });

    // 4 tarjetas KPI
    const kpiTotal = screen.getByTestId("kpi-rec-total");
    expect(kpiTotal).toHaveTextContent("Total Gastado");
    expect(kpiTotal).toHaveTextContent("$238.494,85");
    expect(kpiTotal).toHaveTextContent("6 recepciones");

    const kpiEfvo = screen.getByTestId("kpi-rec-efectivo");
    expect(kpiEfvo).toHaveTextContent("En Efectivo");
    expect(kpiEfvo).toHaveTextContent("$80.000");
    expect(kpiEfvo).toHaveTextContent("2 recepciones");

    const kpiTransf = screen.getByTestId("kpi-rec-transferencia");
    expect(kpiTransf).toHaveTextContent("En Transferencia");
    expect(kpiTransf).toHaveTextContent("$103.494,85");
    expect(kpiTransf).toHaveTextContent("2 recepciones");

    const kpiMixto = screen.getByTestId("kpi-rec-mixto");
    expect(kpiMixto).toHaveTextContent("Mixto");
    expect(kpiMixto).toHaveTextContent("$30.000");
    expect(kpiMixto).toHaveTextContent("1 recepción");
    expect(screen.getByTestId("kpi-rec-mixto-desglose")).toHaveTextContent(
      "Efvo: $20.000 · Transf: $10.000"
    );

    // Pill discreto de otras condiciones para que la suma cierre visualmente
    expect(screen.getByTestId("kpi-rec-otros-pill")).toHaveTextContent(
      "Otras condiciones (Cta. Cte. / Cuotas / Otro):$25.000(1 recepción)"
    );

    // Badges de pago por fila en la tabla
    expect(screen.getByTestId("history-pago-badge-501")).toHaveTextContent("Efectivo");
    expect(screen.getByTestId("history-pago-badge-502")).toHaveTextContent("Transferencia");
    expect(screen.getByTestId("history-pago-badge-503")).toHaveTextContent("Mixto");
    expect(screen.getByTestId("history-pago-badge-504")).toHaveTextContent("Cuenta Corriente");
  });
});
