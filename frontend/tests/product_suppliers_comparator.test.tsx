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

describe("ProductAdmin — Comparador Multi-Preventista, Badge +N, Búsqueda Alternativa y Alerta 60 días", () => {
  beforeEach(() => {
    resetDBInstance();
    activarModoDemo();
  });

  it("1. Renderiza badge +N cuando hay múltiples preventistas, filtra por proveedor alternativo y valida alerta > 60d (no 59d ni null)", async () => {
    const now = Date.now();
    const hace61Dias = new Date(now - 61 * MS_DAY).toISOString();
    const hace59Dias = new Date(now - 59 * MS_DAY).toISOString();

    // Unit check exacto del boundary 59d / 60d / 61d / null
    expect(evaluarAntiguedadFecha(hace61Dias, now).supera60Dias).toBe(true);
    expect(evaluarAntiguedadFecha(hace59Dias, now).supera60Dias).toBe(false);
    expect(evaluarAntiguedadFecha(new Date(now - 60 * MS_DAY).toISOString(), now).supera60Dias).toBe(false);
    expect(evaluarAntiguedadFecha(null, now).supera60Dias).toBe(false);
    expect(evaluarAntiguedadFecha(null, now).etiqueta).toBe("Sin registro");

    const productosMock: Producto[] = [
      {
        id_producto: 101,
        nombre: "Speed 473cc",
        categoria: "Bebidas e Infusiones",
        proveedor: "Yaguar",
        unidad: "Unidad",
        costo: 1050,
        margen_porcentaje: 0.7143,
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
            fecha_actualizacion_costo: hace61Dias,
          },
          {
            id: 2,
            proveedor: "Vinería Tonel",
            costo: 1200,
            nota: "Promo",
            fecha_actualizacion_costo: hace59Dias,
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

    // Búsqueda por proveedor ALTERNATIVO ("Tonel") encuentra Speed 473cc (cuyo principal es Yaguar)
    const searchInput = screen.getByTestId("admin-search-input");
    await userEvent.type(searchInput, "Tonel");
    expect(screen.getByTestId("admin-row-101")).toBeInTheDocument();
    expect(screen.queryByTestId("admin-row-102")).not.toBeInTheDocument();

    // Clic en el badge +1 abre el modal directo en el Comparador de Preventistas
    await userEvent.click(badgeExtra);
    expect(screen.getByTestId("product-modal")).toBeInTheDocument();
    expect(screen.getByTestId("supplier-comparator-section")).toBeInTheDocument();
    expect(screen.getByTestId("multi-supplier-sync-notice")).toBeInTheDocument();
    expect(screen.getByTestId("badge-cheapest-1")).toHaveTextContent("Más barato (Activo)");
    expect(screen.queryByTestId("badge-cheapest-2")).not.toBeInTheDocument();
  });

  it("2. Permite alta, edición inline y eliminación en el Comparador de Preventistas dentro del modal con margen en vivo y 0 warnings act", async () => {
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
        },
      ],
    };

    const mockApi = {
      isDemo: () => false,
      agregarProveedorProducto: vi.fn(async (_id, datos) => {
        estadoProducto = {
          ...estadoProducto,
          proveedor: datos.proveedor,
          costo: datos.costo,
          proveedores: [
            {
              id: 11,
              proveedor: datos.proveedor,
              costo: datos.costo,
              nota: datos.nota ?? null,
              fecha_actualizacion_costo: "2026-11-30T12:00:00.000Z",
            },
            ...estadoProducto.proveedores!,
          ],
        };
        return { status: 200, data: estadoProducto };
      }),
      actualizarProveedorProducto: vi.fn(async (_id, supId, cambios) => {
        const nuevos = estadoProducto.proveedores!.map((s) =>
          s.id === supId
            ? { ...s, costo: cambios.costo ?? s.costo, nota: cambios.nota ?? null }
            : s
        );
        nuevos.sort((a, b) => a.costo - b.costo);
        estadoProducto = {
          ...estadoProducto,
          proveedor: nuevos[0].proveedor,
          costo: nuevos[0].costo,
          proveedores: nuevos,
        };
        return { status: 200, data: estadoProducto };
      }),
      eliminarProveedorProducto: vi.fn(async (_id, supId) => {
        const restantes = estadoProducto.proveedores!.filter((s) => s.id !== supId);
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

    // Verificar margen inicial de Tonel: (2100 - 1500) / 1500 = +40%
    expect(screen.getByTestId("supplier-margin-10")).toHaveTextContent("+40%");

    // 1. Alta rápida de segundo preventista más barato (Yaguar $1200, nota "Solo efectivo")
    await userEvent.type(screen.getByTestId("input-new-supplier-name"), "Yaguar");
    await userEvent.type(screen.getByTestId("input-new-supplier-costo"), "1200");
    await userEvent.type(screen.getByTestId("input-new-supplier-nota"), "Solo efectivo");
    await userEvent.click(screen.getByTestId("btn-add-supplier"));

    await waitFor(() => {
      expect(screen.getByTestId("badge-cheapest-11")).toHaveTextContent("Más barato (Activo)");
    });
    expect(screen.getByTestId("multi-supplier-sync-notice")).toBeInTheDocument();
    // Margen en vivo de Yaguar: (2100 - 1200) / 1200 = +75%
    expect(screen.getByTestId("supplier-margin-11")).toHaveTextContent("+75%");
    // Al cambiar precio en el formulario a 2400, el margen se recalcula en vivo: (2400 - 1200)/1200 = +100%
    fireEvent.change(screen.getByTestId("input-prod-precio"), { target: { value: "2400" } });
    expect(screen.getByTestId("supplier-margin-11")).toHaveTextContent("+100%");

    // 2. Edición inline de Yaguar (subir costo a 1600 y cambiar nota) -> Tonel ($1500) vuelve a ser el más barato
    await userEvent.click(screen.getByTestId("btn-edit-supplier-11"));
    const editCosto = screen.getByTestId("input-edit-supplier-costo-11");
    const editNota = screen.getByTestId("input-edit-supplier-nota-11");
    await userEvent.clear(editCosto);
    await userEvent.type(editCosto, "1600");
    await userEvent.clear(editNota);
    await userEvent.type(editNota, "Promo fin de mes");
    await userEvent.click(screen.getByTestId("btn-save-supplier-11"));

    await waitFor(() => {
      expect(screen.getByTestId("badge-cheapest-10")).toHaveTextContent("Más barato (Activo)");
    });
    expect(screen.getByTestId("supplier-row-11")).toHaveTextContent("Promo fin de mes");

    // 3. Eliminar cotización #11 -> queda solo Tonel
    await userEvent.click(screen.getByTestId("btn-delete-supplier-11"));
    await waitFor(() => {
      expect(screen.queryByTestId("supplier-row-11")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("supplier-row-10")).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalledTimes(3);
  });

  it("3. RealApiClient normaliza URLs sin barras sobrantes en agregar/actualizar/eliminar proveedor", async () => {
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
          proveedores: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const client = new RealApiClient("https://api.genaropos.test///");
      client.setAuthToken("fake-token");

      await client.agregarProveedorProducto(5, { proveedor: "Yaguar", costo: 1000, nota: "Promo" });
      await client.actualizarProveedorProducto(5, 9, { costo: 950 });
      await client.eliminarProveedorProducto(5, 9);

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
        "https://api.genaropos.test/api/catalog/5/suppliers/9",
        expect.objectContaining({ method: "DELETE" })
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
