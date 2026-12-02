import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProductAdmin, evaluarAntiguedadFecha } from "../src/components/ProductAdmin";
import { Producto } from "../src/types/catalog";
import {
  RealApiClient,
  activarModoDemo,
  setApiClient,
  IApiClient,
} from "../src/services/api";
import { resetDBInstance } from "../src/services/db";

const MS_DAY = 86_400_000;

describe("ProductAdmin — Comparador Multi-Preventista (Opción A), Badges Activo/Más barato, Botón Usar y Alerta 60 días", () => {
  beforeEach(() => {
    resetDBInstance();
    activarModoDemo();
  });

  it("1. Renderiza badge +N, filtra por proveedor alternativo, valida alerta > 60d y diferencia badges Activo vs Más barato", async () => {
    const now = Date.now();
    const hace61Dias = new Date(now - 61 * MS_DAY).toISOString();
    const hace59Dias = new Date(now - 59 * MS_DAY).toISOString();

    // Unit check exacto del boundary 59d / 60d / 61d / null
    expect(evaluarAntiguedadFecha(hace61Dias, now).supera60Dias).toBe(true);
    expect(evaluarAntiguedadFecha(hace59Dias, now).supera60Dias).toBe(false);
    expect(evaluarAntiguedadFecha(new Date(now - 60 * MS_DAY).toISOString(), now).supera60Dias).toBe(false);
    expect(evaluarAntiguedadFecha(null, now).supera60Dias).toBe(false);
    expect(evaluarAntiguedadFecha(null, now).etiqueta).toBe("Sin registro");

    // En Opción A: Vinería Tonel ($1200) es el Activo (es_principal=true), mientras Yaguar ($1050) es Más barato (informativo)
    const productosMock: Producto[] = [
      {
        id_producto: 101,
        nombre: "Speed 473cc",
        categoria: "Bebidas e Infusiones",
        proveedor: "Vinería Tonel",
        unidad: "Unidad",
        costo: 1200,
        margen_porcentaje: 0.5,
        precio_venta: 1800,
        precio_dia: 1800,
        activo: true,
        fecha_act: "2026-11-30",
        fecha_costo_actualizado: hace61Dias, // > 60 días -> alerta ámbar
        fecha_precio_actualizado: hace59Dias, // 59 días -> SIN alerta ámbar
        proveedores: [
          {
            id: 1,
            proveedor: "Yaguar",
            costo: 1050,
            nota: "Pack x6",
            fecha_actualizacion_costo: hace59Dias,
            es_principal: false,
          },
          {
            id: 2,
            proveedor: "Vinería Tonel",
            costo: 1200,
            nota: "Promo",
            fecha_actualizacion_costo: hace61Dias,
            es_principal: true,
          },
        ],
      },
      {
        id_producto: 102,
        nombre: "Agua Villavicencio 500ml",
        categoria: "Bebidas e Infusiones",
        proveedor: "Coca-Cola",
        unidad: "Unidad",
        costo: 500,
        margen_porcentaje: 0.8,
        precio_venta: 900,
        precio_dia: 900,
        activo: true,
        fecha_act: "2026-11-01",
        fecha_costo_actualizado: null, // null -> Sin registro en gris neutro
        fecha_precio_actualizado: null,
        proveedores: [
          {
            id: 3,
            proveedor: "Coca-Cola",
            costo: 500,
            nota: null,
            fecha_actualizacion_costo: null,
            es_principal: true,
          },
        ],
      },
    ];

    render(
      <ProductAdmin
        productos={productosMock}
        onRefresh={async () => {}}
        onAddToast={() => {}}
        isDemo={false}
      />
    );

    // Badge +1 visible en producto con 2 preventistas y ausente en el de 1 preventista
    const badgeExtra = screen.getByTestId("badge-extra-suppliers-101");
    expect(badgeExtra).toHaveTextContent("+1");
    expect(screen.queryByTestId("badge-extra-suppliers-102")).not.toBeInTheDocument();

    // Alerta ámbar > 60 días en costo de 101
    const costoDate101 = screen.getByTestId("costo-date-101");
    expect(costoDate101.className).toContain("text-amber-600");
    expect(costoDate101).toHaveTextContent("⚠");
    expect(costoDate101.getAttribute("title")).toContain("Más de 60 días sin actualizar");

    // 59 días en precio de 101 -> SIN alerta ámbar ni ⚠
    const precioDate101 = screen.getByTestId("precio-date-101");
    expect(precioDate101.className).not.toContain("text-amber-600");
    expect(precioDate101.textContent).not.toContain("⚠");

    // NULL en costo y precio de 102 -> "Sin registro" sin alerta falsa
    const costoDate102 = screen.getByTestId("costo-date-102");
    expect(costoDate102).toHaveTextContent("Sin registro");
    expect(costoDate102.className).not.toContain("text-amber-600");
    expect(costoDate102.textContent).not.toContain("⚠");

    // Búsqueda por proveedor ALTERNATIVO ("Yaguar") encuentra Speed 473cc (cuyo activo es Vinería Tonel)
    const searchInput = screen.getByTestId("admin-search-input");
    await userEvent.type(searchInput, "Yaguar");
    expect(screen.getByTestId("admin-row-101")).toBeInTheDocument();
    expect(screen.queryByTestId("admin-row-102")).not.toBeInTheDocument();

    // Clic en el badge +1 abre el modal directo en el Comparador de Preventistas
    await userEvent.click(badgeExtra);
    expect(screen.getByTestId("product-modal")).toBeInTheDocument();
    expect(screen.getByTestId("supplier-comparator-section")).toBeInTheDocument();
    expect(screen.getByTestId("supplier-comparator-subtitle")).toHaveTextContent(
      "Ordenado de menor a mayor costo. Elegí manualmente el proveedor activo; si no elegís ninguno, se usa el más reciente."
    );
    expect(screen.getByTestId("multi-supplier-sync-notice")).toBeInTheDocument();

    // Badges separados: id=1 (Yaguar $1050) es "Más barato" (NO activo) y tiene botón "Usar";
    // id=2 (Vinería Tonel $1200) es "Activo" (NO más barato) y NO muestra botón "Usar"
    expect(screen.getByTestId("badge-cheapest-1")).toHaveTextContent("Más barato");
    expect(screen.queryByTestId("badge-active-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("btn-activate-supplier-1")).toHaveTextContent("Usar");

    expect(screen.getByTestId("badge-active-2")).toHaveTextContent("Activo");
    expect(screen.queryByTestId("badge-cheapest-2")).not.toBeInTheDocument();
    expect(screen.queryByTestId("btn-activate-supplier-2")).not.toBeInTheDocument();
  });

  it("2. Opción A en modal: checkbox destildado por defecto, botón Usar en 1 clic, ambos badges si coinciden y 0 warnings act", async () => {
    let estadoProducto: Producto = {
      id_producto: 201,
      nombre: "Cerveza Quilmes 473cc",
      categoria: "Bebidas con Alcohol",
      proveedor: "Vinería Tonel",
      unidad: "Unidad",
      costo: 1500,
      margen_porcentaje: 0.4,
      precio_venta: 2100,
      precio_dia: 2100,
      activo: true,
      fecha_act: "2026-11-30",
      fecha_costo_actualizado: "2026-11-30T10:00:00.000Z",
      fecha_precio_actualizado: "2026-11-30T10:00:00.000Z",
      proveedores: [
        {
          id: 10,
          proveedor: "Vinería Tonel",
          costo: 1500,
          nota: null,
          fecha_actualizacion_costo: "2026-11-30T10:00:00.000Z",
          es_principal: true,
        },
      ],
    };

    const mockApi = {
      isDemo: () => false,
      agregarProveedorProducto: vi.fn(async (_id, datos) => {
        const activar = Boolean(datos.activar);
        const base = estadoProducto.proveedores!.map((s) => ({
          ...s,
          es_principal: activar ? false : s.es_principal,
        }));
        const nueva = {
          id: 11,
          proveedor: datos.proveedor,
          costo: datos.costo,
          nota: datos.nota ?? null,
          fecha_actualizacion_costo: "2026-11-30T12:00:00.000Z",
          es_principal: activar,
        };
        const lista = [...base, nueva].sort((a, b) => a.costo - b.costo);
        const activo = lista.find((s) => s.es_principal) || lista[0];
        estadoProducto = {
          ...estadoProducto,
          proveedor: activo.proveedor,
          costo: activo.costo,
          proveedores: lista,
        };
        return { status: 200, data: estadoProducto };
      }),
      activarProveedorProducto: vi.fn(async (_id, supId) => {
        const lista = estadoProducto.proveedores!.map((s) => ({
          ...s,
          es_principal: s.id === supId,
        }));
        const activo = lista.find((s) => s.es_principal)!;
        estadoProducto = {
          ...estadoProducto,
          proveedor: activo.proveedor,
          costo: activo.costo,
          proveedores: lista,
        };
        return { status: 200, data: estadoProducto };
      }),
      actualizarProveedorProducto: vi.fn(async (_id, supId, cambios) => {
        const activar = Boolean(cambios.activar);
        const nuevos = estadoProducto.proveedores!.map((s) => {
          if (s.id === supId) {
            return {
              ...s,
              costo: cambios.costo ?? s.costo,
              nota: cambios.nota ?? null,
              es_principal: activar ? true : s.es_principal,
            };
          }
          return { ...s, es_principal: activar ? false : s.es_principal };
        });
        nuevos.sort((a, b) => a.costo - b.costo);
        const activo = nuevos.find((s) => s.es_principal) || nuevos[0];
        estadoProducto = {
          ...estadoProducto,
          proveedor: activo.proveedor,
          costo: activo.costo,
          proveedores: nuevos,
        };
        return { status: 200, data: estadoProducto };
      }),
      eliminarProveedorProducto: vi.fn(async (_id, supId) => {
        const restantes = estadoProducto.proveedores!
          .filter((s) => s.id !== supId)
          .map((s, idx) => ({ ...s, es_principal: idx === 0 }));
        estadoProducto = {
          ...estadoProducto,
          proveedor: restantes[0].proveedor,
          costo: restantes[0].costo,
          proveedores: restantes,
        };
        return { status: 200, data: estadoProducto };
      }),
    } as unknown as IApiClient;

    setApiClient(mockApi);
    const onRefresh = vi.fn(async () => {});
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={[estadoProducto]}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    // Abrir edición
    await userEvent.click(screen.getByTestId("btn-edit-201"));
    expect(screen.getByTestId("supplier-comparator-section")).toBeInTheDocument();

    // Checkbox "Activar como actual" en la fila rápida DEBE estar destildado por defecto
    const chkNewActivar = screen.getByTestId("checkbox-new-supplier-activar") as HTMLInputElement;
    expect(chkNewActivar.checked).toBe(false);

    // 1. Alta rápida de proveedor más barato (Yaguar $1200) SIN tildar "Activar como actual"
    await userEvent.type(screen.getByTestId("input-new-supplier-name"), "Yaguar");
    await userEvent.type(screen.getByTestId("input-new-supplier-costo"), "1200");
    await userEvent.type(screen.getByTestId("input-new-supplier-nota"), "Solo efectivo");
    await userEvent.click(screen.getByTestId("btn-add-supplier"));

    await waitFor(() => {
      expect(screen.getByTestId("supplier-row-11")).toBeInTheDocument();
    });
    expect(mockApi.agregarProveedorProducto).toHaveBeenCalledWith(201, {
      proveedor: "Yaguar",
      costo: 1200,
      costo_normal: 1200,
      costo_promo: null,
      nota: "Solo efectivo",
      activar: false,
    });
    // Tonel (#10) sigue siendo Activo; Yaguar (#11) es Más barato pero NO Activo
    expect(screen.getByTestId("badge-active-10")).toHaveTextContent("Activo");
    expect(screen.getByTestId("badge-cheapest-11")).toHaveTextContent("Más barato");
    expect(screen.queryByTestId("badge-active-11")).not.toBeInTheDocument();
    expect((screen.getByTestId("input-prod-proveedor") as HTMLInputElement).value).toBe("Vinería Tonel");

    // Margen en vivo de Yaguar al cambiar precio en el formulario
    expect(screen.getByTestId("supplier-margin-11")).toHaveTextContent("+75%");
    fireEvent.change(screen.getByTestId("input-prod-precio"), { target: { value: "2400" } });
    expect(screen.getByTestId("supplier-margin-11")).toHaveTextContent("+100%");

    // 2. Activación en 1 clic con el botón "Usar" sobre Yaguar (#11) -> ahora #11 tiene AMBOS badges (Activo y Más barato)
    await userEvent.click(screen.getByTestId("btn-activate-supplier-11"));
    await waitFor(() => {
      expect(screen.getByTestId("badge-active-11")).toHaveTextContent("Activo");
    });
    expect(mockApi.activarProveedorProducto).toHaveBeenCalledWith(201, 11);
    expect(screen.getByTestId("badge-cheapest-11")).toHaveTextContent("Más barato");
    expect(screen.queryByTestId("badge-active-10")).not.toBeInTheDocument();
    expect((screen.getByTestId("input-prod-proveedor") as HTMLInputElement).value).toBe("Yaguar");
    expect((screen.getByTestId("input-prod-costo") as HTMLInputElement).value).toBe("1200");

    // 3. Edición inline de fila NO activa (Tonel #10): checkbox "Activar como actual" destildado por defecto
    await userEvent.click(screen.getByTestId("btn-edit-supplier-10"));
    const chkEditActivar = screen.getByTestId("checkbox-edit-supplier-activar-10") as HTMLInputElement;
    expect(chkEditActivar.checked).toBe(false);
    await userEvent.click(chkEditActivar);
    expect(chkEditActivar.checked).toBe(true);
    await userEvent.click(screen.getByTestId("btn-save-supplier-10"));

    await waitFor(() => {
      expect(screen.getByTestId("badge-active-10")).toHaveTextContent("Activo");
    });
    expect(mockApi.actualizarProveedorProducto).toHaveBeenCalledWith(201, 10, {
      costo: 1500,
      costo_normal: 1500,
      costo_promo: null,
      nota: null,
      activar: true,
    });

    // 4. Eliminar cotización #11 -> queda solo Tonel
    await userEvent.click(screen.getByTestId("btn-delete-supplier-11"));
    await waitFor(() => {
      expect(screen.queryByTestId("supplier-row-11")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("supplier-row-10")).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalledTimes(4);
  });

  it("3. RealApiClient normaliza URLs sin barras sobrantes en agregar/actualizar/activar/eliminar proveedor", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id_producto: 5,
          nombre: "Speed 473cc",
          categoria: "Bebidas e Infusiones",
          proveedor: "Yaguar",
          unidad: "Unidad",
          costo: 1000,
          precio_venta: 1500,
          activo: true,
          fecha_act: "2026-11-30",
          proveedores: [
            {
              id: 9,
              proveedor: "Yaguar",
              costo: 1000,
              nota: "Promo",
              fecha_actualizacion_costo: "2026-11-30T10:00:00Z",
              es_principal: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const client = new RealApiClient("https://api.genaropos.test///");
      client.setAuthToken("fake-token");

      await client.agregarProveedorProducto(5, {
        proveedor: "Yaguar",
        costo: 1000,
        nota: "Promo",
        activar: false,
      });
      await client.actualizarProveedorProducto(5, 9, { costo: 950, activar: true });
      const actRes = await client.activarProveedorProducto(5, 9);
      await client.eliminarProveedorProducto(5, 9);

      expect(actRes.data?.proveedores?.[0]?.es_principal).toBe(true);

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "https://api.genaropos.test/api/catalog/5/suppliers",
        expect.objectContaining({ method: "POST" })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "https://api.genaropos.test/api/catalog/5/suppliers/9",
        expect.objectContaining({ method: "PATCH" })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        "https://api.genaropos.test/api/catalog/5/suppliers/9/activate",
        expect.objectContaining({ method: "POST" })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        4,
        "https://api.genaropos.test/api/catalog/5/suppliers/9",
        expect.objectContaining({ method: "DELETE" })
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("4. Costo Normal vs Costo Promo: tabla con badge Promo -25% y margen s/ normal + Real, modal con doble proyección y botón × en 1 clic", async () => {
    const prodPromo: Producto = {
      id_producto: 301,
      nombre: "Coca Cola 1.5L",
      categoria: "Bebidas e Infusiones",
      proveedor: "Coca-Cola",
      unidad: "Unidad",
      costo: 1103.46,
      costo_normal: 1471.28,
      costo_promo: 1103.46,
      margen_porcentaje: 0.8125,
      precio_venta: 2000,
      precio_dia: 2000,
      activo: true,
      fecha_act: "2026-12-01",
      fecha_costo_actualizado: "2026-12-01T12:00:00.000Z",
      fecha_precio_actualizado: "2026-12-01T12:00:00.000Z",
      proveedores: [
        {
          id: 31,
          proveedor: "Coca-Cola",
          costo: 1103.46,
          costo_normal: 1471.28,
          costo_promo: 1103.46,
          nota: "Promo mes",
          fecha_actualizacion_costo: "2026-12-01T12:00:00.000Z",
          es_principal: true,
        },
      ],
    };

    const mockApi = {
      isDemo: () => false,
      editarProducto: vi.fn(async (_id, payload) => ({
        status: 200,
        data: {
          ...prodPromo,
          ...payload,
        },
      })),
    } as unknown as IApiClient;

    setApiClient(mockApi);
    const onRefresh = vi.fn(async () => {});
    const onAddToast = vi.fn();

    render(
      <ProductAdmin
        productos={[prodPromo]}
        onRefresh={onRefresh}
        onAddToast={onAddToast}
        isDemo={false}
      />
    );

    // 1. Tabla principal: badge Promo -25%, Normal: $1.471,28, margen principal s/ normal (+35.94%) y etiqueta Real (+81.25%)
    expect(screen.getByTestId("badge-promo-301")).toHaveTextContent("Promo -25%");
    expect(screen.getByTestId("costo-normal-ref-301")).toHaveTextContent("Normal: $1.471,28");
    expect(screen.getByTestId("margin-pill-301")).toHaveTextContent("+35.94%");
    expect(screen.getByTestId("margin-real-301")).toHaveTextContent("Real: +81.25%");

    // 2. Abrir modal de edición
    await userEvent.click(screen.getByTestId("btn-edit-301"));
    expect(screen.getByTestId("product-modal")).toBeInTheDocument();

    // Inputs de costo normal y promo poblados con decimales
    expect((screen.getByTestId("input-prod-costo") as HTMLInputElement).value).toBe("1471.28");
    expect((screen.getByTestId("input-prod-costo-promo") as HTMLInputElement).value).toBe("1103.46");

    // Recuadro Margen Proyectado: línea principal sobre costo normal y línea secundaria con % OFF y ganancia real lote
    const normalLine = screen.getByTestId("margin-preview-normal");
    expect(normalLine).toHaveTextContent("Margen s/ costo normal:");
    expect(normalLine).toHaveTextContent("+35.94%");
    expect(normalLine).toHaveTextContent("Ganancia reposición: $529");

    const promoLine = screen.getByTestId("margin-preview-promo");
    expect(promoLine).toHaveTextContent("Con promo (-25% · $1.103,46):");
    expect(promoLine).toHaveTextContent("+81.25%");
    expect(promoLine).toHaveTextContent("Ganancia real lote: $897");

    // Comparador de preventistas dentro del modal muestra badge Promo -25% y Normal
    expect(screen.getByTestId("supplier-promo-badge-31")).toHaveTextContent("Promo -25%");
    expect(screen.getByTestId("supplier-normal-cost-31")).toHaveTextContent("Normal: $1.471,28");

    // 3. Validación inline si costo_promo >= costo_normal
    fireEvent.change(screen.getByTestId("input-prod-costo-promo"), { target: { value: "1500" } });
    expect(screen.getByTestId("promo-inline-error")).toHaveTextContent(
      "El costo con descuento (promo) debe ser estrictamente menor al costo normal."
    );
    expect(screen.queryByTestId("margin-preview-promo")).not.toBeInTheDocument();

    // 4. Botón × quita la promo en 1 clic
    const clearBtn = screen.getByTestId("btn-clear-costo-promo");
    await userEvent.click(clearBtn);
    expect((screen.getByTestId("input-prod-costo-promo") as HTMLInputElement).value).toBe("");
    expect(screen.queryByTestId("btn-clear-costo-promo")).not.toBeInTheDocument();
    expect(screen.queryByTestId("promo-inline-error")).not.toBeInTheDocument();
    expect(screen.queryByTestId("margin-preview-promo")).not.toBeInTheDocument();

    // 5. Guardar tras quitar la promo envía costo_promo: null y costo = costo_normal (1471.28)
    await userEvent.click(screen.getByTestId("btn-save-product"));
    await waitFor(() => {
      expect(mockApi.editarProducto).toHaveBeenCalledWith(
        301,
        expect.objectContaining({
          costo: 1471.28,
          costo_normal: 1471.28,
          costo_promo: null,
          precio_venta: 2000,
        })
      );
    });
  });
});
