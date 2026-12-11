import { describe, it, expect } from "vitest";
import {
  leerListaSimax_, tablaDesdeTexto_, sugerirColumnas_, filasDesdeTabla_, normalizarFechaSimax_, validarListaSimax_, resumirReporteSimax_, estadoSimax_, capturaSimax_, esCapturaSimax_, SIMAX_CAPTURA_MAX_BYTES,
} from "../lib/simax-lista.js";

// La lista que se pega en Admin → Robot SIMAX llega de Excel, de un CSV o de
// texto suelto. Lo que no se entiende tiene que salir antes de enviar, con su
// línea: si llega mal a la laptop, el robot lo descubre recién en SIMAX.

const V1 = "LVTDB11B4VH519044";
const V2 = "LVTDB11B4VH519045";

describe("normalizarFechaSimax_", () => {
  it("día primero, con y sin hora", () => {
    expect(normalizarFechaSimax_("1/12/2026 8:05").valor).toBe("01/12/2026 08:05");
    expect(normalizarFechaSimax_("01-12-2026 17:30:59").valor).toBe("01/12/2026 17:30");
    expect(normalizarFechaSimax_("01/12/2026")).toEqual({ valor: "01/12/2026 00:00", sinHora: true });
  });
  it("ISO y a. m./p. m.", () => {
    expect(normalizarFechaSimax_("2026-12-01T09:15:00").valor).toBe("01/12/2026 09:15");
    expect(normalizarFechaSimax_("01/12/2026 02:10 p. m.").valor).toBe("01/12/2026 14:10");
    expect(normalizarFechaSimax_("01/12/2026 12:10 a.m.").valor).toBe("01/12/2026 00:10");
  });
  it("número de serie de Excel", () => {
    // 46357 = 01/12/2026; 0.5 = 12:00
    expect(normalizarFechaSimax_("46357.5").valor).toBe("01/12/2026 12:00");
  });
  it("rechaza fechas imposibles o vacías", () => {
    expect(normalizarFechaSimax_("31/02/2026 10:00").valor).toBeNull();
    expect(normalizarFechaSimax_("ayer").valor).toBeNull();
    expect(normalizarFechaSimax_("").valor).toBeNull();
  });
});

describe("leerListaSimax_", () => {
  it("copiado de Excel con títulos en otro orden", () => {
    const t = `FECHA_SALIDA\tVIN\tFECHA_ENTRADA\n02/12/2026 10:00\t${V1}\t01/12/2026 08:00\n`;
    const r = leerListaSimax_(t);
    expect(r.conTitulos).toBe(true);
    expect(r.filas).toEqual([{ vin: V1, fe: "01/12/2026 08:00", fs: "02/12/2026 10:00", linea: 2 }]);
    expect(r.problemas).toEqual([]);
  });
  it("sin títulos, CSV con ; y texto suelto", () => {
    expect(leerListaSimax_(`${V1};01/12/2026 08:00;02/12/2026 10:00`).filas[0].fs).toBe("02/12/2026 10:00");
    const r = leerListaSimax_(`${V1.toLowerCase()}   1/12/2026 8:00   2/12/2026 10:00`);
    expect(r.filas[0]).toMatchObject({ vin: V1, fe: "01/12/2026 08:00", fs: "02/12/2026 10:00" });
  });
  it("sin títulos y con columnas extra entre el VIN y las fechas (lista real)", () => {
    const t = [
      "LVTDB11B6VH518963\t210442\t145264080\t\tGACSA\t2026-11-18 17:15\t2026-11-19 8:39",
      "LVTDB11B4VH519044\t210489\t145263897\t\tAUTOSHOP\t2026-11-19 7:36\t2026-11-19 16:07",
      "9BWBL6DF2VT305819\t210500\t145260000\t\tVW\t\t",
    ].join("\n");
    const r = leerListaSimax_(t);
    expect(r.problemas).toEqual([]);
    expect(r.filas.slice(0, 2)).toEqual([
      { vin: "LVTDB11B6VH518963", fe: "18/11/2026 17:15", fs: "19/11/2026 08:39", linea: 1 },
      { vin: V1, fe: "19/11/2026 07:36", fs: "19/11/2026 16:07", linea: 2 },
    ]);
    expect(r.filas[2]).toMatchObject({ vin: "9BWBL6DF2VT305819", fe: "", fs: "" });
    expect(r.avisos.map(a => a.linea)).toEqual([3]);
  });
  it("columnas por columna, no por fila: una entrada vacía no se confunde con la salida", () => {
    // Filas reales del Sheets de GLP (2026-12-01): VIN, OT, pedido, zona, cliente, entrada, salida.
    const t = [
      "LVTDB11B4VH519044\t210489\t145263897\t\tAUTOSHOP\t2026-11-19 7:36\t2026-11-19 16:07",
      "LVTDB11B1VH520023\t198425\t160265143\tZONA DE INGRESO\tSATELITAL\t2026-12-01 9:15\t2026-12-01 14:30",
      "LVTDB11B1VH520037\t198316\t161267527\tZONA DE INGRESO\tSATELITAL\t2026-12-01 0:11\t2026-12-01 14:29",
      "LVTDB11B2VH519995\t198386\t161267293\tZONA DE INGRESO\tINTER NORTE\t\t2026-11-30 14:09",
      "9BWBL6DF2VT305819\t\t\tREPUESTOS\tMANNUCCI DIESEL SAC - EURO\t2026-11-30 12:37\t2026-12-01 16:27",
    ].join("\n");
    const tabla = tablaDesdeTexto_(t);
    expect(sugerirColumnas_(tabla)).toEqual({ titulos: -1, vin: 0, fe: 5, fs: 6 });

    const r = filasDesdeTabla_(tabla, sugerirColumnas_(tabla));
    // duraciones: 8:31, 5:15, 14:18, 27:50 → mediana (la de abajo) 8 h 31 min
    expect(r.duracionMin).toBe(8 * 60 + 31);
    const sinEntrada = r.filas.find(f => f.vin === "LVTDB11B2VH519995");
    expect(sinEntrada).toMatchObject({ fe: "30/11/2026 05:38", fs: "30/11/2026 14:09", calc: ["fe"] });
    expect(r.lineas[3]).toMatchObject({ estado: "calc", calc: { fe: "30/11/2026 05:38" } });
    expect(r.filas.find(f => f.vin === "9BWBL6DF2VT305819")).toMatchObject({ fe: "30/11/2026 12:37", fs: "01/12/2026 16:27" });

    // sin completar: queda vacía y avisa ERROR FECHA
    const sin = filasDesdeTabla_(tabla, sugerirColumnas_(tabla), { completar: false });
    expect(sin.filas.find(f => f.vin === "LVTDB11B2VH519995")).toMatchObject({ fe: "", fs: "30/11/2026 14:09" });
    expect(sin.lineas[3].estado).toBe("warn");
  });
  it("las columnas elegidas a mano mandan", () => {
    const tabla = tablaDesdeTexto_(`${V1}\t01/12/2026 08:00\t02/12/2026 10:00\t03/12/2026 09:00`);
    const r = filasDesdeTabla_(tabla, { titulos: -1, vin: 0, fe: 2, fs: 3 });
    expect(r.filas[0]).toMatchObject({ fe: "02/12/2026 10:00", fs: "03/12/2026 09:00" });
  });
  it("sin títulos, fechas como número de Excel", () => {
    const r = leerListaSimax_(`${V1}\t12345\t46357.5\t46358.25`);
    expect(r.filas[0]).toMatchObject({ fe: "01/12/2026 12:00", fs: "02/12/2026 06:00" });
  });
  it("repetidos, VIN inválido, fecha que no se entiende y fecha vacía", () => {
    const t = [
      "VIN\tFECHA_ENTRADA\tFECHA_SALIDA",
      `${V1}\t01/12/2026 08:00\t02/12/2026 10:00`,
      `${V1}\t01/12/2026 08:00\t02/12/2026 10:00`,
      "ABC123\t01/12/2026 08:00\t02/12/2026 10:00",
      `${V2}\tmañana\t02/12/2026 10:00`,
      `LVTDB11B4VH519046\t\t02/12/2026 10:00`,
      "\t\t",
    ].join("\n");
    const r = leerListaSimax_(t);
    expect(r.filas.map(f => f.vin)).toEqual([V1, "LVTDB11B4VH519046"]);
    expect(r.problemas.map(p => p.linea)).toEqual([4, 5]);
    expect(r.avisos.map(a => a.linea)).toEqual([3, 6]);
  });
});

describe("validarListaSimax_", () => {
  it("acepta lo normalizado y quita repetidos", () => {
    const r = validarListaSimax_([{ vin: V1, fe: "01/12/2026 08:00", fs: "" }, { vin: V1, fe: "", fs: "" }]);
    expect(r).toEqual({ ok: true, lista: [{ vin: V1, fe: "01/12/2026 08:00", fs: "" }] });
  });
  it("rechaza VIN o fecha con otro formato", () => {
    expect(validarListaSimax_([{ vin: "X", fe: "", fs: "" }]).ok).toBe(false);
    expect(validarListaSimax_([{ vin: V1, fe: "2026-12-01", fs: "" }]).ok).toBe(false);
    expect(validarListaSimax_([]).ok).toBe(false);
  });
});

describe("resumirReporteSimax_", () => {
  it("cuenta por estado y solo los movimientos guardados", () => {
    const reporte = {
      hojas: [
        { nombre: "Esta ejecucion", headers: ["Hora", "Origen", "Paso", "Desde", "Hacia", "Fecha", "VIN", "Resultado", "Detalle"],
          rows: [["", "", "0", "", "", "", V1, "EN GRUPO", ""], ["", "", "1", "", "", "", V1, "OK", ""], ["", "", "1", "", "", "", V2, "FALTA", "x"]] },
        { nombre: "Reporte", headers: ["VIN", "Estado"],
          rows: [[V1, "REGISTRADO"], [V2, "INCOMPLETO"], ["X", "NO ENCONTRADO"], ["Y", "ERROR FECHA"]] },
      ],
    };
    expect(resumirReporteSimax_(reporte)).toMatchObject({
      total: 4, registrados: 1, incompletos: 1, noRegistrados: 2, escritos: 1,
    });
    expect(estadoSimax_("OK (verificado)").grupo).toBe("ok");
  });
});

// La captura del error viaja de la laptop al servidor en base64. Lo que no es
// una imagen chica y bien formada se descarta: no se guarda en R2.
describe("capturaSimax_ / esCapturaSimax_", () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
  const b64 = jpg.toString("base64");

  it("acepta un JPG en base64 y cuenta sus bytes", () => {
    const c = capturaSimax_({ nombre: "20261207_191456_grupo paso0.png", tipo: "image/jpeg", base64: b64 });
    expect(c).toMatchObject({ tipo: "image/jpeg", bytes: jpg.length, nombre: "20261207_191456_grupo_paso0.png" });
    expect(esCapturaSimax_(Buffer.from(c.base64, "base64"), c.tipo)).toBe(true);
  });

  it("rechaza tipo raro, base64 roto, vacía o demasiado grande", () => {
    expect(capturaSimax_(null)).toBeNull();
    expect(capturaSimax_({ tipo: "text/html", base64: b64 })).toBeNull();
    expect(capturaSimax_({ tipo: "image/jpeg", base64: "no es base64!!" })).toBeNull();
    expect(capturaSimax_({ tipo: "image/jpeg", base64: "" })).toBeNull();
    const grande = Buffer.alloc(SIMAX_CAPTURA_MAX_BYTES + 3).toString("base64");
    expect(capturaSimax_({ tipo: "image/jpeg", base64: grande })).toBeNull();
  });

  it("los primeros bytes tienen que ser de la imagen que dice ser", () => {
    expect(esCapturaSimax_(Buffer.from("<html>"), "image/jpeg")).toBe(false);
    expect(esCapturaSimax_(jpg, "image/png")).toBe(false);
    expect(esCapturaSimax_(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]), "image/png")).toBe(true);
  });
});
