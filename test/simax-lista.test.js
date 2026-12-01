import { describe, it, expect } from "vitest";
import {
  leerListaSimax_, normalizarFechaSimax_, validarListaSimax_, resumirReporteSimax_, estadoSimax_,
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
