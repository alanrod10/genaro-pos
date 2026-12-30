import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "../src/App";
import {
  openDB,
  resetDBInstance,
  listarGastosDemo,
  guardarGastoDemo,
  calcularArqueoDemo,
  guardarCierreDemo,
  listarCierresDemo,
  guardarVentaDemo,
  guardarCargaDemo,
  fechaArgentinaTexto,
} from "../src/services/db";
import { activarModoDemo, getApiClient } from "../src/services/api";

describe("GenaroPOS — Módulo de Gastos, Arqueo y Cierre Diario (Frontend / IndexedDB)", () => {
  beforeEach(async () => {
    resetDBInstance();
    activarModoDemo();
  });

  // 1. Navegación hacia Gastos y Cierre desde el Header
  it("1. Permite alternar la navegación hacia el módulo de Gastos y Cierre mediante el Header", async () => {
    render(<App />);

    // Inicia en la vista de Caja
    expect(screen.getByTestId("search-input")).toBeInTheDocument();
    expect(screen.queryByTestId("expenses-container")).not.toBeInTheDocument();

    // Clic en pestaña '💰 Gastos y Cierre'
    const btnNavGastos = screen.getByTestId("nav-btn-gastos");
    fireEvent.click(btnNavGastos);

    // Muestra la vista de Gastos y Cierre
    expect(screen.getByTestId("expenses-container")).toBeInTheDocument();
    expect(screen.getByTestId("subnav-tabs")).toBeInTheDocument();
    expect(screen.getByTestId("expense-form")).toBeInTheDocument();
    expect(screen.queryByTestId("search-input")).not.toBeInTheDocument();

    // Regresar a Caja
    fireEvent.click(screen.getByTestId("nav-btn-caja"));
    expect(screen.getByTestId("search-input")).toBeInTheDocument();
  });

  // 2. Validación de monto inválido (<= 0 o texto vacío)
  it("2. Valida y rechaza el registro si el concepto está vacío o el monto es menor o igual a cero", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId("btn-register-expense")).toBeInTheDocument();
    });

    const inputConcepto = screen.getByTestId("input-expense-detail");
    const inputMonto = screen.getByTestId("input-expense-amount");

    // Caso A: Concepto vacío
    await userEvent.clear(inputConcepto);
    fireEvent.change(inputMonto, { target: { value: "500" } });
    fireEvent.click(screen.getByTestId("btn-register-expense"));

    await waitFor(() => {
      expect(screen.getByTestId("expense-form-error")).toHaveTextContent(
        "El concepto o detalle del gasto es obligatorio."
      );
    });

    // Caso B: Monto menor o igual a 0
    await userEvent.type(inputConcepto, "Artículos de limpieza");
    fireEvent.change(inputMonto, { target: { value: "0" } });
    fireEvent.click(screen.getByTestId("btn-register-expense"));

    await waitFor(() => {
      expect(screen.getByTestId("expense-form-error")).toHaveTextContent(
        "El importe del gasto debe ser mayor a $0."
      );
    });
  });

  // 3. Registro de gasto en efectivo e impacto en estado local
  it("3. Registra un gasto en efectivo y actualiza el listado y los totales", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId("btn-register-expense")).toBeInTheDocument();
    });

    const inputConcepto = screen.getByTestId("input-expense-detail");
    await userEvent.clear(inputConcepto);
    await userEvent.type(inputConcepto, "Bolsas de consorcio");

    const inputMonto = screen.getByTestId("input-expense-amount");
    fireEvent.change(inputMonto, { target: { value: "1500" } });

    // Seleccionar categoría Limpieza
    const selectCat = screen.getByTestId("select-expense-category");
    fireEvent.change(selectCat, { target: { value: "Limpieza" } });

    // Registrar gasto
    fireEvent.click(screen.getByTestId("btn-register-expense"));

    // Verificar en IndexedDB
    await waitFor(async () => {
      const lista = await listarGastosDemo(false);
      const creado = lista.find((g) => g.detalle === "Bolsas de consorcio");
      expect(creado).toBeDefined();
      expect(creado?.monto_salida).toBe(1500);
      expect(creado?.tipo).toBe("Limpieza");
      expect(creado?.metodo_pago).toBe("EFECTIVO");
    });
  });

  // 4. Edición de gasto individual
  it("4. Permite editar el detalle, importe y medio de pago de un gasto puntual sin alterar otros", async () => {
    // Insertar gasto base
    const base = await guardarGastoDemo({
      tipo: "Proveedores",
      detalle: "Factura Gaseosas Original",
      monto_salida: 5000,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });

    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    // Esperar a que la tabla cargue y hacer clic en Editar
    await waitFor(() => {
      expect(screen.getByTestId(`btn-edit-expense-${base.id}`)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId(`btn-edit-expense-${base.id}`));

    // Modal de edición
    expect(screen.getByTestId("modal-edit-expense")).toBeInTheDocument();
    const editDetalle = screen.getByTestId("input-edit-expense-detail");
    const editMonto = screen.getByTestId("input-edit-expense-amount");
    const editRadioTransf = screen.getByTestId("radio-edit-expense-transferencia");

    await userEvent.clear(editDetalle);
    await userEvent.type(editDetalle, "Factura Gaseosas Corregida");
    fireEvent.change(editMonto, { target: { value: "6200" } });
    fireEvent.click(editRadioTransf);

    fireEvent.click(screen.getByTestId("btn-save-expense-edit"));

    // Verificar actualización en IndexedDB
    await waitFor(async () => {
      const lista = await listarGastosDemo(false);
      const mod = lista.find((g) => g.id === base.id);
      expect(mod?.detalle).toBe("Factura Gaseosas Corregida");
      expect(mod?.monto_salida).toBe(6200);
      expect(mod?.metodo_pago).toBe("TRANSFERENCIA");
    });
  });

  // 5. Anulación lógica de gasto con preservación del registro
  it("5. Anula lógicamente un gasto con motivo, conservando el registro en la base", async () => {
    const base = await guardarGastoDemo({
      tipo: "Comida",
      detalle: "Almuerzo de prueba",
      monto_salida: 2500,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });

    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId(`btn-cancel-expense-${base.id}`)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId(`btn-cancel-expense-${base.id}`));

    // Modal anulación
    expect(screen.getByTestId("modal-confirm-cancel-expense")).toBeInTheDocument();
    const inputMotivo = screen.getByTestId("input-cancel-expense-reason");
    await userEvent.type(inputMotivo, "Gasto duplicado por error");

    fireEvent.click(screen.getByTestId("btn-confirm-cancel-expense"));

    await waitFor(async () => {
      const activos = await listarGastosDemo(false);
      expect(activos.some((g) => g.id === base.id)).toBe(false);

      const todos = await listarGastosDemo(true);
      const anulado = todos.find((g) => g.id === base.id);
      expect(anulado).toBeDefined();
      expect(anulado?.anulado).toBe(true);
    });
  });

  // 6. Filtros por texto, categoría y mostrar anulados
  it("6. Filtra los gastos por texto de búsqueda, categoría y estado anulado", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId("input-search-expenses")).toBeInTheDocument();
    });

    // Búsqueda por texto (Panadería existe en GASTOS_DEMO_INICIALES)
    const inputSearch = screen.getByTestId("input-search-expenses");
    await userEvent.type(inputSearch, "Panadería");

    await waitFor(() => {
      expect(screen.getAllByText("Panadería y medialunas").length).toBeGreaterThan(0);
      expect(screen.queryByText("Artículos de limpieza y bolsas")).not.toBeInTheDocument();
    });

    // Limpiar búsqueda
    await userEvent.clear(inputSearch);

    // Filtrar por categoría 'Limpieza'
    const selectCat = screen.getByTestId("filter-expense-category");
    fireEvent.change(selectCat, { target: { value: "Limpieza" } });

    await waitFor(() => {
      expect(screen.getAllByText("Artículos de limpieza y bolsas").length).toBeGreaterThan(0);
      expect(screen.queryByText("Panadería y medialunas")).not.toBeInTheDocument();
    });
  });

  // 7. Cálculo de arqueo 100% Drugstore (ignora servicios/comisiones, separa Caja diaria vs Caja general)
  it("7. Calcula el efectivo esperado en cajón 100% Drugstore ignorando recargas de servicios", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo", "cierres_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    tx.objectStore("cierres_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    await guardarVentaDemo({
      ticket_id: "T-TEST-ARQUEO-1",
      creado_en: "2026-10-24T13:00:00Z",
      payload: {
        ticket: {
          ticket_id: "T-TEST-ARQUEO-1",
          fecha: "24/10/2026 10:00:00",
          total_venta: 10000,
          monto_efectivo: 10000,
          monto_transf: 0,
          metodo_pago: "EFECTIVO",
        },
        items: [
          {
            producto: "Alfajor",
            cantidad: 10,
            unidad: "Unidad",
            precio_unit: 1000,
            subtotal: 10000,
          },
        ],
      },
      estado: "pendiente",
      intentos: 0,
    });

    // Servicio en efectivo -> NO debe contaminar el Arqueo 100% Drugstore
    await guardarCargaDemo({
      fecha: "24/10/2026 10:30:00",
      servicio: "Personal",
      monto_carga: 2000,
      monto_adicional: 100,
      total_cobrado: 2100,
      pago_efvo: 2100,
      pago_transf: 0,
    });

    await guardarGastoDemo({
      fecha: "24/10/2026 11:00:00",
      tipo: "Limpieza",
      detalle: "Lavandina",
      monto_salida: 1500,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });

    const arqueo = await calcularArqueoDemo("2026-10-24");

    expect(arqueo.ventas_efectivo_drugstore).toBe(10000);
    expect(arqueo.gastos_caja_diaria).toBe(1500);
    expect(arqueo.efectivo_esperado_cajon).toBe(8500); // 10000 - 1500 (sin los $2.100 de Personal)
  });

  // 8. Conciliación de efectivo contado vs esperado en vivo: cuadrada ($0), sobrante y faltante
  it("8. Muestra correctamente las 3 diferencias en vivo y Pase a Caja General en el Arqueo 100% Drugstore", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo", "cierres_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    tx.objectStore("cierres_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    const hoyTxt = fechaArgentinaTexto();
    await guardarVentaDemo({
      ticket_id: "T-TEST-ARQUEO-DIF",
      creado_en: new Date().toISOString(),
      payload: {
        ticket: {
          ticket_id: "T-TEST-ARQUEO-DIF",
          fecha: hoyTxt,
          total_venta: 15000,
          monto_efectivo: 10000,
          monto_transf: 5000,
          metodo_pago: "MIXTO",
        },
        items: [],
      },
      estado: "pendiente",
      intentos: 0,
    });

    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId("tab-btn-arqueo")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("tab-btn-arqueo"));

    await waitFor(() => {
      expect(screen.getByTestId("input-pase-caja-general")).toBeInTheDocument();
      expect(screen.getByTestId("btn-refresh-arqueo")).not.toBeDisabled();
    });

    // Verificar ausencia total de Prepay, Claro, Adicionales y Ganancia Estimada (10%)
    const layoutText = screen.getByTestId("arqueo-layout").textContent || "";
    expect(layoutText).not.toMatch(/PREPAY/i);
    expect(layoutText).not.toMatch(/CLARO/i);
    expect(layoutText).not.toMatch(/Adicionales/i);
    expect(layoutText).not.toMatch(/Ganancia Estimada/i);

    const valText = screen.getByTestId("val-efectivo-esperado-cajon").textContent || "";
    const esperado = Number(valText.replace(/[^0-9-]/g, "")) || 0;

    const inputPase = screen.getByTestId("input-pase-caja-general");
    const inputCambio = screen.getByTestId("input-cambio-dejado-cajon");
    const inputCajaGral = screen.getByTestId("input-caja-general-real");
    const inputTransf = screen.getByTestId("input-transferencias-reales");

    // Caso A: Billetes grandes (esperado - 2000) + cambio $2.000 -> Total Cajón = esperado, Dif. Cajón = $0 (OK)
    const paseBase = Math.max(0, esperado - 2000);
    fireEvent.change(inputPase, { target: { value: String(paseBase) } });
    fireEvent.change(inputCambio, { target: { value: "2000" } });
    await waitFor(() => {
      expect(screen.getByTestId("badge-total-cajon")).toHaveTextContent(
        `Total Cajón: $${esperado.toLocaleString("es-AR")}`
      );
      expect(screen.getByTestId("badge-dif-cajon")).toHaveTextContent("Dif. Cajón: $0 (OK)");
      expect(screen.getByTestId("badge-pase-caja-general")).toHaveTextContent(
        `Pase a Caja General: $${paseBase.toLocaleString("es-AR")}`
      );
    });

    // Caja General Real y Saldo Real en Cuenta en vivo
    fireEvent.change(inputCajaGral, { target: { value: String(paseBase) } });
    fireEvent.change(inputTransf, { target: { value: "5000" } });
    await waitFor(() => {
      expect(screen.getByTestId("badge-dif-caja-general")).toHaveTextContent(
        "Dif. Caja Gral: $0 (OK)"
      );
      expect(screen.getByTestId("badge-dif-transferencias")).toHaveTextContent(
        "Dif. Cuenta: $0 (OK)"
      );
    });

    // Caso B: Sobrante (+1000) en Cajón al sumar $1.000 más en billetes grandes
    fireEvent.change(inputPase, { target: { value: String(paseBase + 1000) } });
    await waitFor(() => {
      expect(screen.getByTestId("badge-dif-cajon")).toHaveTextContent("Sobrante");
      expect(screen.getByTestId("badge-dif-cajon")).toHaveTextContent("+$1.000");
    });

    // Caso C: Faltante (-500) en Cajón
    fireEvent.change(inputPase, { target: { value: String(Math.max(0, paseBase - 500)) } });
    await waitFor(() => {
      expect(screen.getByTestId("badge-dif-cajon")).toHaveTextContent("Faltante");
    });
  });

  // 9. Segregación de medios de pago (Efectivo vs Transferencia) en Neto Digital Drugstore
  it("9. Segrega correctamente las ventas y gastos por transferencia afectando Neto Digital del Día", async () => {
    await guardarVentaDemo({
      ticket_id: "T-TEST-TRANSF-1",
      creado_en: "2026-10-24T14:00:00Z",
      payload: {
        ticket: {
          ticket_id: "T-TEST-TRANSF-1",
          fecha: "24/10/2026 11:00:00",
          total_venta: 8000,
          monto_efectivo: 0,
          monto_transf: 8000,
          metodo_pago: "TRANSFERENCIA",
        },
        items: [],
      },
      estado: "pendiente",
      intentos: 0,
    });

    await guardarGastoDemo({
      fecha: "24/10/2026 12:00:00",
      tipo: "Proveedores",
      detalle: "Pago proveedor lácteos por MP",
      monto_salida: 3000,
      metodo_pago: "TRANSFERENCIA",
      origen_fondos: "Banco / Transferencia",
    });

    const arqueo = await calcularArqueoDemo("2026-10-24");

    expect(arqueo.ventas_transferencia_drugstore).toBeGreaterThanOrEqual(8000);
    expect(arqueo.gastos_transferencia).toBeGreaterThanOrEqual(3000);
    expect(arqueo.neto_digital_dia).toBe(
      arqueo.ventas_transferencia_drugstore -
        arqueo.compras_transferencia -
        arqueo.gastos_transferencia
    );
  });

  // 10. Aislamiento total de servicios: cargas de Claro y SUBE MP NO contaminan el arqueo Drugstore
  it("10. Ignora completamente cargas de servicios (Claro, SUBE MP, Prepay) en el Arqueo 100% Drugstore", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo", "cierres_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    tx.objectStore("cierres_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    await guardarCargaDemo({
      fecha: "24/10/2026 10:00:00",
      servicio: "Claro",
      monto_carga: 1500,
      monto_adicional: 100,
      total_cobrado: 1600,
      pago_efvo: 1600,
      pago_transf: 0,
    });

    await guardarCargaDemo({
      fecha: "24/10/2026 11:00:00",
      servicio: "SUBE (MP)",
      monto_carga: 2000,
      monto_adicional: 100,
      total_cobrado: 2100,
      pago_efvo: 0,
      pago_transf: 2100,
    });

    const arqueo = await calcularArqueoDemo("2026-10-24");
    expect(arqueo.efectivo_esperado_cajon).toBe(0);
    expect(arqueo.neto_digital_dia).toBe(0);
  });

  // 11. Registro de cierre diario y listado de cierres
  it("11. Permite registrar un cierre diario con responsable y observaciones y consultarlo", async () => {
    const api = getApiClient();
    const arqueo = await calcularArqueoDemo();

    const cierreRes = await api.registrarCierreDiario({
      fecha: "2026-10-24",
      efectivo_contado_cajon: arqueo.efectivo_esperado_cajon,
      cambio_dejado_cajon: 0,
      caja_general_real: arqueo.efectivo_esperado_cajon,
      transferencias_reales: arqueo.ventas_transferencia_drugstore,
      observaciones: "Cierre de prueba Alan OK",
      responsable: "Alan",
      cerrado_por: "Alan",
    });

    expect(cierreRes.status).toBe(201);
    expect(cierreRes.data?.fecha).toBe("2026-10-24");
    expect(cierreRes.data?.diferencia).toBe(0);
    expect(cierreRes.data?.cerrado_por).toBe("Alan");

    // Consultar cierres mediante api.listarCierres()
    const listaRes = await api.listarCierres();
    expect(listaRes.status).toBe(200);
    expect(listaRes.data?.some((c) => c.fecha === "2026-10-24")).toBe(true);
  });

  // 12. Actualización de cierre existente para la misma fecha (idempotente sin duplicar)
  it("12. Si se registra nuevamente el cierre para una fecha ya cerrada, actualiza el registro sin duplicar", async () => {
    await guardarCierreDemo({
      fecha: "2026-10-23",
      efectivo_esperado: 5000,
      efectivo_contado: 5000,
      diferencia: 0,
      total_ventas_efvo: 5000,
      total_ventas_transf: 0,
      total_servicios_efvo: 0,
      total_servicios_transf: 0,
      total_gastos_efvo: 0,
      total_gastos_transf: 0,
      total_banco: 0,
      observaciones: "Cierre inicial",
      cerrado_por: "Alan",
    });

    // Guardar actualización de cierre en la misma fecha
    await guardarCierreDemo({
      fecha: "2026-10-23",
      efectivo_esperado: 5000,
      efectivo_contado: 5200,
      diferencia: 200,
      total_ventas_efvo: 5000,
      total_ventas_transf: 0,
      total_servicios_efvo: 0,
      total_servicios_transf: 0,
      total_gastos_efvo: 0,
      total_gastos_transf: 0,
      total_banco: 0,
      observaciones: "Cierre corregido con sobrante",
      cerrado_por: "Yilda",
    });

    const lista = await listarCierresDemo();
    const cierresFecha = lista.filter((c) => c.fecha === "2026-10-23");
    expect(cierresFecha.length).toBe(1);
    expect(cierresFecha[0].cerrado_por).toBe("Yilda");
    expect(cierresFecha[0].diferencia).toBe(200);
  });

  // 13. Persistencia de datos en IndexedDB tras reiniciar sesión
  it("13. Los gastos y cierres persisten íntegramente en IndexedDB al reiniciar la instancia", async () => {
    const nuevoGasto = await guardarGastoDemo({
      tipo: "General",
      detalle: "Flete de mercadería persistente",
      monto_salida: 4500,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });

    // Resetear instancia simulando refresco de página
    resetDBInstance();

    const lista = await listarGastosDemo(false);
    expect(lista.some((g) => g.id === nuevoGasto.id && g.detalle === "Flete de mercadería persistente")).toBe(true);
  });

  // 14. Migración limpia a IndexedDB v4 sin pérdida de stores previas
  it("14. IndexedDB versión 4 contiene todas las tiendas operativas previas y agrega gastos_demo y cierres_demo", async () => {
    const db = await openDB();
    expect(db.version).toBeGreaterThanOrEqual(4);
    expect(db.objectStoreNames.contains("ventas_queue")).toBe(true);
    expect(db.objectStoreNames.contains("catalogo_cache")).toBe(true);
    expect(db.objectStoreNames.contains("catalogo_demo")).toBe(true);
    expect(db.objectStoreNames.contains("meta")).toBe(true);
    expect(db.objectStoreNames.contains("servicios_demo")).toBe(true);
    expect(db.objectStoreNames.contains("gastos_demo")).toBe(true);
    expect(db.objectStoreNames.contains("cierres_demo")).toBe(true);
  });

  // 15. Aislamiento en modo demo (0 llamadas fetch HTTP)
  it("15. Las operaciones de gastos y cierres en modo Demo son 100% locales y no realizan fetch de red", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await guardarGastoDemo({
      tipo: "Proveedores",
      detalle: "Gasto de prueba sin red",
      monto_salida: 1200,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });

    await guardarCierreDemo({
      fecha: "2026-10-22",
      efectivo_esperado: 1000,
      efectivo_contado: 1000,
      diferencia: 0,
      total_ventas_efvo: 1000,
      total_ventas_transf: 0,
      total_servicios_efvo: 0,
      total_servicios_transf: 0,
      total_gastos_efvo: 0,
      total_gastos_transf: 0,
      total_banco: 0,
      observaciones: "Prueba sin fetch",
      cerrado_por: "Alan",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  // 16. Manejo seguro de errores ante entradas inválidas en la API
  it("16. Retorna error controlado y no lanza excepciones ante IDs inexistentes en edición o anulación", async () => {
    const api = getApiClient();

    // Editar gasto que no existe
    const editRes = await api.editarGasto(999999, {
      tipo: "General",
      detalle: "No existe",
      monto_salida: 100,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja",
    });
    expect(editRes.status).toBe(400);
    expect(editRes.error).toBeDefined();

    // Anular gasto que no existe
    const anularRes = await api.anularGasto(999999, "Error");
    expect(anularRes.status).toBe(400);
    expect(anularRes.error).toBeDefined();
  });

  // 17. Regresión contable: valores específicos Turso DEV en arqueo de caja
  it("17. Valida el arqueo con los valores exactos observados en Turso DEV y la no mezcla de medios de pago", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo", "cierres_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    tx.objectStore("cierres_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });
    const hoyTxt = fechaArgentinaTexto();

    // Venta: $1.000 efvo, $2.000 transf
    await guardarVentaDemo({
      ticket_id: "TICK-DEV-EXP",
      estado: "sincronizada",
      intentos: 0,
      creado_en: new Date().toISOString(),
      payload: {
        ticket: {
          ticket_id: "TICK-DEV-EXP",
          fecha: hoyTxt,
          total_venta: 3000,
          monto_efectivo: 1000,
          monto_transf: 2000,
          metodo_pago: "MIXTO",
          anulado: false,
        },
        items: [
          {
            producto: "Alfajor DEV",
            unidad: "Unidad",
            cantidad: 1,
            precio_unit: 3000,
            subtotal: 3000,
          },
        ],
      },
    });

    // Cargas de servicios:
    // - Prepay efvo: $116.100
    await guardarCargaDemo({
      fecha: hoyTxt,
      servicio: "PREPAY",
      monto_carga: 116100,
      monto_adicional: 0,
      total_cobrado: 116100,
      pago_efvo: 116100,
      pago_transf: 0,
    });
    // - Prepay transf: $10.000 capital + $500 adicional = $10.500
    await guardarCargaDemo({
      fecha: hoyTxt,
      servicio: "PREPAY",
      monto_carga: 10000,
      monto_adicional: 500,
      total_cobrado: 10500,
      pago_efvo: 0,
      pago_transf: 10500,
    });
    // - Claro efvo: $1.000
    await guardarCargaDemo({
      fecha: hoyTxt,
      servicio: "CLARO",
      monto_carga: 1000,
      monto_adicional: 0,
      total_cobrado: 1000,
      pago_efvo: 1000,
      pago_transf: 0,
    });
    // - Recargos efvo: $6.500
    await guardarCargaDemo({
      fecha: hoyTxt,
      servicio: "MOVISTAR",
      monto_carga: 1,
      monto_adicional: 6500,
      total_cobrado: 6501,
      pago_efvo: 6501,
      pago_transf: 0,
    });

    const a = await calcularArqueoDemo();
    expect(a.ventas_efvo).toBe(1000);
    expect(a.ventas_transf).toBe(2000);
    expect(a.efectivo_disponible_drugstore).toBe(1000);
    expect(a.neto_digital_dia).toBe(2000); // 100% Drugstore: ignora recargas
    expect(a.efectivo_esperado_cajon).toBe(1000); // 100% Drugstore: ignora Prepay/Claro

    // Agregar gasto efvo $4.600 desde Caja diaria
    await guardarGastoDemo({
      fecha: hoyTxt,
      detalle: "Bolsas",
      tipo: "Limpieza",
      monto_salida: 4600,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });
    const aEfvo = await calcularArqueoDemo();
    expect(aEfvo.gastos_caja_diaria).toBe(4600);
    expect(aEfvo.ventas_efvo).toBe(1000);
    expect(aEfvo.efectivo_disponible_drugstore).toBe(1000);
    expect(aEfvo.efectivo_esperado_cajon).toBe(-3600);
    expect(aEfvo.neto_digital_dia).toBe(2000);

    // Agregar gasto transf $2.500
    await guardarGastoDemo({
      fecha: hoyTxt,
      detalle: "Luz",
      tipo: "Servicios",
      monto_salida: 2500,
      metodo_pago: "TRANSFERENCIA",
      origen_fondos: "Banco / Transferencia",
    });
    const aTransf = await calcularArqueoDemo();
    expect(aTransf.gastos_transferencia).toBe(2500);
    expect(aTransf.neto_digital_dia).toBe(-500);
    expect(aTransf.efectivo_esperado_cajon).toBe(-3600);
  });

  // 18. Regresión P2-04: calcularArqueoDemo filtra ventas por fechaFiltro y excluye ventas de otros días
  it("18. calcularArqueoDemo filtra las ventas por fechaFiltro y no acumula ventas históricas de otros días", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    // Venta del 24/10/2026
    await guardarVentaDemo({
      ticket_id: "TICK-DIA-24",
      estado: "sincronizada",
      intentos: 0,
      creado_en: "2026-10-24T12:00:00Z",
      payload: {
        ticket: {
          ticket_id: "TICK-DIA-24",
          fecha: "24/10/2026 12:00:00",
          total_venta: 5000,
          monto_efectivo: 5000,
          monto_transf: 0,
          metodo_pago: "EFECTIVO",
          anulado: false,
        },
        items: [],
      },
    });

    // Venta del 25/10/2026
    await guardarVentaDemo({
      ticket_id: "TICK-DIA-25",
      estado: "sincronizada",
      intentos: 0,
      creado_en: "2026-10-25T12:00:00Z",
      payload: {
        ticket: {
          ticket_id: "TICK-DIA-25",
          fecha: "25/10/2026 12:00:00",
          total_venta: 9000,
          monto_efectivo: 9000,
          monto_transf: 0,
          metodo_pago: "EFECTIVO",
          anulado: false,
        },
        items: [],
      },
    });

    const arqueo24 = await calcularArqueoDemo("2026-10-24");
    expect(arqueo24.ventas_efvo).toBe(5000);
    expect(arqueo24.efectivo_esperado).toBe(5000);

    const arqueo25 = await calcularArqueoDemo("2026-10-25");
    expect(arqueo25.ventas_efvo).toBe(9000);
    expect(arqueo25.efectivo_esperado).toBe(9000);
  });

  // 19. Cola offline para servicios y gastos con sincronización idempotente
  it("19. Encola servicios y gastos localmente ante caída de red y los sincroniza idempotentemente al reconectar", async () => {
    const {
      guardarServicioColaLocal,
      listarServiciosColaLocal,
      guardarGastoColaLocal,
      listarGastosColaLocal,
    } = await import("../src/services/db");
    const { sincronizarColaServicios, sincronizarColaGastos } = await import("../src/services/sync");
    const { RealApiClient } = await import("../src/services/api");

    await guardarServicioColaLocal({
      servicio: "Claro",
      monto_carga: 2000,
      monto_adicional: 100,
      total_cobrado: 2100,
      pago_efvo: 2100,
      pago_transf: 0,
      idempotency_key: "srv-offline-test-1",
    });

    await guardarGastoColaLocal({
      detalle: "Flete offline",
      monto_salida: 3500,
      tipo: "Proveedores",
      origen_fondos: "Caja diaria",
      metodo_pago: "EFECTIVO",
      idempotency_key: "gst-offline-test-1",
    });

    const mockFetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers || {});
      if (url.endsWith("/api/services")) {
        expect(headers.get("Idempotency-Key")).toBe("srv-offline-test-1");
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            id: 101,
            fecha: "25/10/2026 10:00:00",
            servicio: "Claro",
            monto_carga: 2000,
            monto_adicional: 100,
            total_cobrado: 2100,
            pago_efvo: 2100,
            pago_transf: 0,
            anulado: false,
          }),
        });
      }
      if (url.endsWith("/api/expenses")) {
        expect(headers.get("Idempotency-Key")).toBe("gst-offline-test-1");
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            id: 202,
            fecha: "25/10/2026 10:01:00",
            detalle: "Flete offline",
            monto_salida: 3500,
            tipo: "Proveedores",
            origen_fondos: "Caja diaria",
            metodo_pago: "EFECTIVO",
            anulado: false,
          }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", mockFetch);

    const client = new RealApiClient("http://127.0.0.1:8000", false);
    client.setAuthToken("jwt_test");

    const resSrv = await sincronizarColaServicios(client);
    expect(resSrv.procesados).toBe(1);
    expect(resSrv.exitosos).toBe(1);

    const resGst = await sincronizarColaGastos(client);
    expect(resGst.procesados).toBe(1);
    expect(resGst.exitosos).toBe(1);

    const srvList = await listarServiciosColaLocal();
    expect(srvList.find((s) => s.idempotency_key === "srv-offline-test-1")?.estado).toBe("sincronizada");

    const gstList = await listarGastosColaLocal();
    expect(gstList.find((g) => g.idempotency_key === "gst-offline-test-1")?.estado).toBe("sincronizada");

    vi.unstubAllGlobals();
  });

  // 20. Invariante Caja A ($4.600) vs Efectivo Esperado del Cajón ($7.400)
  it("20. Mantiene ventas_efvo y efectivo_disponible_drugstore en $4.600 (sin restar gastos_efvo de $1.500) y calcula efectivo_esperado en $7.400", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    // Ventas activas en efectivo = $4.600 ($2.600 efvo + $2.000 parte efvo de mixto)
    await guardarVentaDemo({
      ticket_id: "TICK-4600-A",
      estado: "sincronizada",
      intentos: 0,
      creado_en: "2026-10-25T12:00:00Z",
      payload: {
        ticket: {
          ticket_id: "TICK-4600-A",
          fecha: "25/10/2026 09:00:00",
          total_venta: 2600,
          monto_efectivo: 2600,
          monto_transf: 0,
          metodo_pago: "EFECTIVO",
          anulado: false,
        },
        items: [],
      },
    });
    await guardarVentaDemo({
      ticket_id: "TICK-4600-B",
      estado: "sincronizada",
      intentos: 0,
      creado_en: "2026-10-25T15:00:00Z",
      payload: {
        ticket: {
          ticket_id: "TICK-4600-B",
          fecha: "25/10/2026 12:00:00",
          total_venta: 3400,
          monto_efectivo: 2000,
          monto_transf: 1400,
          metodo_pago: "MIXTO",
          anulado: false,
        },
        items: [],
      },
    });
    // Venta anulada en efectivo ($5.000) -> excluida
    await guardarVentaDemo({
      ticket_id: "TICK-4600-ANUL",
      estado: "sincronizada",
      intentos: 0,
      creado_en: "2026-10-25T16:00:00Z",
      payload: {
        ticket: {
          ticket_id: "TICK-4600-ANUL",
          fecha: "25/10/2026 13:00:00",
          total_venta: 5000,
          monto_efectivo: 5000,
          monto_transf: 0,
          metodo_pago: "EFECTIVO",
          anulado: true,
        },
        items: [],
      },
    });

    // Servicios cobrados en efectivo = $4.300 ($2.100 Claro + $2.200 Personal)
    await guardarCargaDemo({
      fecha: "25/10/2026 10:00:00",
      servicio: "Claro",
      monto_carga: 2000,
      monto_adicional: 100,
      total_cobrado: 2100,
      pago_efvo: 2100,
      pago_transf: 0,
    });
    await guardarCargaDemo({
      fecha: "25/10/2026 11:00:00",
      servicio: "Personal",
      monto_carga: 4000,
      monto_adicional: 200,
      total_cobrado: 4200,
      pago_efvo: 2200,
      pago_transf: 2000,
    });

    // Gasto en efectivo = $1.500
    await guardarGastoDemo({
      fecha: "25/10/2026 14:00:00",
      detalle: "Bolsas consorcio",
      tipo: "Limpieza",
      monto_salida: 1500,
      metodo_pago: "EFECTIVO",
      origen_fondos: "Caja diaria",
    });

    const arqueo = await calcularArqueoDemo("2026-10-25");
    expect(arqueo.ventas_efvo).toBe(4600);
    expect(arqueo.efectivo_disponible_drugstore).toBe(4600);
    expect(arqueo.gastos_caja_diaria).toBe(1500);
    expect(arqueo.efectivo_esperado_cajon).toBe(3100); // 4600 - 1500 (100% Drugstore, ignora servicios)
  });

  // 21. Selector Caja general (default) / Caja diaria en Gastos y Retiros + cambio a Banco / Transferencia
  it("21. Muestra selector Caja general (por defecto) / Caja diaria en Efectivo y fija Banco / Transferencia al cambiar método", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId("select-expense-origin")).toBeInTheDocument();
    });

    const selectOrigin = screen.getByTestId("select-expense-origin") as HTMLSelectElement;
    expect(selectOrigin.value).toBe("Caja general");

    // Cambiar a Caja diaria y registrar gasto
    fireEvent.change(selectOrigin, { target: { value: "Caja diaria" } });
    expect(selectOrigin.value).toBe("Caja diaria");

    // Cambiar a Transferencia -> muestra campo fijo Banco / Transferencia
    fireEvent.click(screen.getByTestId("radio-expense-payment-transferencia"));
    await waitFor(() => {
      expect(screen.getByTestId("input-expense-origin-fixed")).toHaveValue("Banco / Transferencia");
    });

    // Volver a Efectivo -> regresa al selector con Caja general por defecto
    fireEvent.click(screen.getByTestId("radio-expense-payment-efectivo"));
    await waitFor(() => {
      expect(screen.getByTestId("select-expense-origin")).toHaveValue("Caja general");
    });
  });

  // 22. Guardado completo de cierre v2, tabla de Historial de Cierres y modal en portal Ver detalle
  it("22. Guarda un cierre diario 100% Drugstore, renderiza la tabla de Historial y abre el modal Ver detalle en portal", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo", "cierres_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    tx.objectStore("cierres_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    const hoyTxt = fechaArgentinaTexto();
    await guardarVentaDemo({
      ticket_id: "T-HIST-UI-1",
      creado_en: new Date().toISOString(),
      payload: {
        ticket: {
          ticket_id: "T-HIST-UI-1",
          fecha: hoyTxt,
          total_venta: 22000,
          monto_efectivo: 14000,
          monto_transf: 8000,
          metodo_pago: "MIXTO",
        },
        items: [],
      },
      estado: "pendiente",
      intentos: 0,
    });

    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));

    await waitFor(() => {
      expect(screen.getByTestId("tab-btn-arqueo")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("tab-btn-arqueo"));

    await waitFor(() => {
      expect(screen.getByTestId("card-caja-diaria")).toBeInTheDocument();
      expect(screen.getByTestId("card-caja-general")).toBeInTheDocument();
      expect(screen.getByTestId("card-transferencias-drugstore")).toBeInTheDocument();
      expect(screen.getByTestId("btn-refresh-arqueo")).not.toBeDisabled();
    });

    // Completar saldos iniciales (1° cierre) y declaración real con Billetes Grandes + Cambio Chico
    fireEvent.change(screen.getByTestId("input-cambio-inicial-manual"), {
      target: { value: "5000" },
    });
    fireEvent.change(screen.getByTestId("input-caja-general-anterior-manual"), {
      target: { value: "50000" },
    });
    fireEvent.change(screen.getByTestId("input-saldo-digital-anterior-manual"), {
      target: { value: "61607" },
    });
    // Esperado cajón = 5000 + 14000 = 19000; Billetes Grandes (Pase) = 13000; Cambio dejado = 6000 -> Total Cajón = 19000
    // Esperado Caja Gral = 50000 + 13000 = 63000; Real = 63000
    // Saldo Esperado en Cuenta = 61607 + 8000 = 69607; Saldo Real en Cuenta = 69607
    fireEvent.change(screen.getByTestId("input-pase-caja-general"), {
      target: { value: "13000" },
    });
    fireEvent.change(screen.getByTestId("input-cambio-dejado-cajon"), {
      target: { value: "6000" },
    });
    fireEvent.change(screen.getByTestId("input-caja-general-real"), {
      target: { value: "63000" },
    });
    fireEvent.change(screen.getByTestId("input-transferencias-reales"), {
      target: { value: "69607" },
    });
    fireEvent.change(screen.getByTestId("input-close-notes"), {
      target: { value: "Cierre completo UI OK" },
    });

    const api = getApiClient();
    const spyRegistrar = vi.spyOn(api, "registrarCierreDiario");

    fireEvent.click(screen.getByTestId("btn-confirm-day-close"));

    // Verificar payload exacto enviado al guardar
    await waitFor(() => {
      expect(spyRegistrar).toHaveBeenCalledTimes(1);
    });
    const sentPayload = spyRegistrar.mock.calls[0][0];
    expect(sentPayload.pase_caja_general).toBe(13000);
    expect(sentPayload.cambio_dejado_cajon).toBe(6000);
    expect(sentPayload.efectivo_contado_cajon).toBe(19000);
    expect(sentPayload.caja_general_real).toBe(63000);
    expect(sentPayload.transferencias_reales).toBe(69607);
    expect(sentPayload.saldo_digital_anterior_manual).toBe(61607);
    spyRegistrar.mockRestore();

    // Verificar badge de día cerrado y fila en la tabla de historial
    await waitFor(() => {
      expect(screen.getByTestId("badge-closed-notice")).toHaveTextContent("✓ Día cerrado");
      expect(screen.getByTestId("table-cierres")).toBeInTheDocument();
      expect(screen.getByTestId("table-cierres")).toHaveTextContent("Billetes Grandes (Pase)");
      expect(screen.getByTestId("table-cierres")).toHaveTextContent("Saldo Real en Cuenta");
    });

    const fechaInput = (screen.getByTestId("input-arqueo-date") as HTMLInputElement).value;
    const btnVerDetalle = screen.getByTestId(`btn-ver-detalle-cierre-${fechaInput}`);
    fireEvent.click(btnVerDetalle);

    await waitFor(() => {
      const modal = screen.getByTestId("modal-detalle-cierre");
      expect(modal).toBeInTheDocument();
      expect(modal.parentElement).toBe(document.body);
      expect(modal).toHaveTextContent("Cierre completo UI OK");
      expect(modal).toHaveTextContent("Billetes Grandes (Pase):");
      expect(modal).toHaveTextContent("Total Contado en Cajón:");
      expect(modal).toHaveTextContent("Saldo Esperado en Cuenta:");
      expect(modal).toHaveTextContent("Saldo Real en Cuenta:");
      expect(modal).toHaveTextContent("Dif. Cuenta:");
    });

    fireEvent.click(screen.getByTestId("btn-close-detalle-cierre"));
    await waitFor(() => {
      expect(screen.queryByTestId("modal-detalle-cierre")).not.toBeInTheDocument();
    });
  });

  // 23. Arrastre automático de Saldo Digital ($61.607 del 29/12 al 30/12), 4 rótulos nuevos y Tooltips ?
  it("23. Renderiza Saldo anterior y Saldo Esperado en Cuenta en Tarjeta 3, arrastra $61.607 del cierre previo y abre/cierra los 4 tooltips ?", async () => {
    const db = await openDB();
    const tx = db.transaction(["ventas_demo", "ventas_queue", "servicios_demo", "gastos_demo", "cierres_demo"], "readwrite");
    tx.objectStore("ventas_demo").clear();
    tx.objectStore("ventas_queue").clear();
    tx.objectStore("servicios_demo").clear();
    tx.objectStore("gastos_demo").clear();
    tx.objectStore("cierres_demo").clear();
    await new Promise((resolve) => { tx.oncomplete = resolve; });

    // Sembrar cierre previo del 2026-12-29 con saldo digital real $61.607, cambio dejado $9.000 y Caja General real $80.000
    await guardarCierreDemo({
      fecha: "2026-12-29",
      cambio_inicial_manual: 8000,
      caja_general_anterior_manual: 50000,
      saldo_digital_anterior_manual: 41607,
      pase_caja_general: 30000,
      cambio_dejado_cajon: 9000,
      caja_general_real: 80000,
      transferencias_reales: 61607,
      responsable: "Alan",
    });

    // Sembrar operaciones del 2026-12-30: Venta Mixta ($25.000 efvo + $18.000 transf) y Gasto Transf ($3.000)
    await guardarVentaDemo({
      ticket_id: "T-3012-DRUG",
      creado_en: "2026-12-30T14:00:00Z",
      payload: {
        ticket: {
          ticket_id: "T-3012-DRUG",
          fecha: "30/12/2026 11:00:00",
          total_venta: 43000,
          monto_efectivo: 25000,
          monto_transf: 18000,
          metodo_pago: "MIXTO",
        },
        items: [],
      },
      estado: "sincronizada",
      intentos: 0,
    });

    await guardarGastoDemo({
      fecha: "30/12/2026 12:30:00",
      tipo: "Servicios del local",
      detalle: "Pago transferencia internet",
      monto_salida: 3000,
      metodo_pago: "TRANSFERENCIA",
      origen_fondos: "Banco / Transferencia",
    });

    render(<App />);
    fireEvent.click(screen.getByTestId("nav-btn-gastos"));
    await waitFor(() => {
      expect(screen.getByTestId("tab-btn-arqueo")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("tab-btn-arqueo"));

    await waitFor(() => {
      expect(screen.getByTestId("input-arqueo-date")).toBeInTheDocument();
      expect(screen.getByTestId("btn-refresh-arqueo")).not.toBeDisabled();
    });

    // Seleccionar fecha 2026-12-30 si no es esa por defecto
    const dateInput = screen.getByTestId("input-arqueo-date") as HTMLInputElement;
    if (dateInput.value !== "2026-12-30") {
      fireEvent.change(dateInput, { target: { value: "2026-12-30" } });
    }

    // Verificar Tarjeta 3: Saldo anterior = $61.607 (del cierre 2026-12-29), Neto del día = +$15.000, Saldo Esperado en Cuenta = $76.607
    await waitFor(() => {
      const cardTransf = screen.getByTestId("card-transferencias-drugstore");
      expect(cardTransf).toHaveTextContent("Transferencias (Banco / MP)");
      expect(cardTransf).toHaveTextContent("Saldo anterior");
      expect(cardTransf).toHaveTextContent("Del cierre 2026-12-29");
      expect(cardTransf).toHaveTextContent("Saldo Esperado en Cuenta");
      expect(screen.getByTestId("val-saldo-digital-anterior")).toHaveTextContent("$61.607");
      expect(screen.getByTestId("val-neto-digital-dia")).toHaveTextContent("+$15.000");
      expect(screen.getByTestId("val-saldo-digital-esperado")).toHaveTextContent("$76.607");
    });

    // Verificar los 4 rótulos nuevos y subtítulo general del bloque de Declaración Real
    const bloqueDecl = screen.getByTestId("bloque-declaracion-cierre");
    expect(bloqueDecl).toHaveTextContent(
      "Cargá los importes reales al cierre. El cambio dejado, la Caja General real y el saldo real en cuenta pasan automáticamente al día siguiente."
    );
    expect(bloqueDecl).toHaveTextContent("Billetes Grandes del Cajón ($)");
    expect(bloqueDecl).toHaveTextContent("Solo $500 o más (sin contar $200, $100 ni $50)");
    expect(bloqueDecl).toHaveTextContent("Cambio que queda en Cajón ($)");
    expect(bloqueDecl).toHaveTextContent("Solo billetes chicos ($200, $100, $50) y monedas");
    expect(bloqueDecl).toHaveTextContent("Efectivo Total en Caja General ($)");
    expect(bloqueDecl).toHaveTextContent("Lo que ya había en reserva + billetes grandes de hoy");
    expect(bloqueDecl).toHaveTextContent("Saldo Real en Cuenta (Banco / MP) ($)");
    expect(bloqueDecl).toHaveTextContent("Saldo total actual en tu app bancaria / MP");

    // Verificar apertura/visualización interactiva de los 4 tooltips ? (clic y hover)
    const tooltips: Array<{ prefix: string; snippet: string }> = [
      {
        prefix: "pase-caja-general",
        snippet: "Ingresá únicamente los billetes grandes que retirás del cajón",
      },
      {
        prefix: "cambio-dejado",
        snippet: "El sistema suma Billetes Grandes + Cambio para calcular el Total del Cajón",
      },
      {
        prefix: "caja-general-real",
        snippet: "Contá todo el efectivo físico que queda guardado en la Caja General",
      },
      {
        prefix: "transferencias-reales",
        snippet: "Se compara contra el Saldo Esperado en Cuenta (saldo de ayer + ventas transf. − pagos transf.)",
      },
    ];

    for (const t of tooltips) {
      const btn = screen.getByTestId(`tooltip-btn-${t.prefix}`);
      expect(screen.queryByTestId(`tooltip-content-${t.prefix}`)).not.toBeInTheDocument();

      // Abrir por clic (móvil/escritorio)
      fireEvent.click(btn);
      await waitFor(() => {
        const content = screen.getByTestId(`tooltip-content-${t.prefix}`);
        expect(content).toBeInTheDocument();
        expect(content).toHaveTextContent(t.snippet);
      });

      // Cerrar con segundo clic
      fireEvent.click(btn);
      await waitFor(() => {
        expect(screen.queryByTestId(`tooltip-content-${t.prefix}`)).not.toBeInTheDocument();
      });

      // Abrir por hover y cerrar al salir
      fireEvent.mouseEnter(btn);
      await waitFor(() => {
        expect(screen.getByTestId(`tooltip-content-${t.prefix}`)).toBeInTheDocument();
      });
      fireEvent.mouseLeave(btn);
      await waitFor(() => {
        expect(screen.queryByTestId(`tooltip-content-${t.prefix}`)).not.toBeInTheDocument();
      });
    }

    // Verificar cálculo en vivo: Esperado cajón = 9000 + 25000 = 34000
    // Billetes Grandes = 26000 + Cambio = 8000 -> Total Cajón = $34.000 -> Dif. Cajón: $0 (OK)
    // Caja General Esperada = 80000 + 26000 = 106000 -> Real = 106000 -> Dif. Caja Gral: $0 (OK)
    // Saldo Esperado en Cuenta = 76607 -> Real = 76507 -> Dif. Cuenta: -$100 (Faltante)
    fireEvent.change(screen.getByTestId("input-pase-caja-general"), {
      target: { value: "26000" },
    });
    fireEvent.change(screen.getByTestId("input-cambio-dejado-cajon"), {
      target: { value: "8000" },
    });
    fireEvent.change(screen.getByTestId("input-caja-general-real"), {
      target: { value: "106000" },
    });
    fireEvent.change(screen.getByTestId("input-transferencias-reales"), {
      target: { value: "76507" },
    });

    await waitFor(() => {
      expect(screen.getByTestId("badge-total-cajon")).toHaveTextContent("Total Cajón: $34.000");
      expect(screen.getByTestId("badge-dif-cajon")).toHaveTextContent("Dif. Cajón: $0 (OK)");
      expect(screen.getByTestId("badge-esperado-caja-general")).toHaveTextContent(
        "Esperado: $106.000"
      );
      expect(screen.getByTestId("badge-dif-caja-general")).toHaveTextContent(
        "Dif. Caja Gral: $0 (OK)"
      );
      expect(screen.getByTestId("badge-esperado-cuenta")).toHaveTextContent("Esperado: $76.607");
      expect(screen.getByTestId("badge-dif-transferencias")).toHaveTextContent(
        "Dif. Cuenta: -$100 (Faltante)"
      );
    });
  });
});
