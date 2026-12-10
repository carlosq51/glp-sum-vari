import { describe, it, expect } from "vitest";
import {
  leerHoras_, horasDelDia_, corteQueToca_, resumenCorte_, textoCorte_, tarjetaHTML_,
} from "../lib/wsp-produccion.js";

const cfg = {
  LIVE_JORNADA_INICIO: "05:00",
  PROYECCION_INICIO_TURNO: "07:00",
  PROYECCION_FIN_TURNO: "16:30",
  SABADO_FIN_TURNO: "11:30",
  WSP_PROD_HORAS: "08:00,09:00,10:00,16:00,16:30",
};

// 2026-12-09 hora Perú (UTC-5) → instante en ms.
const pe = (hhmm, dia = "2026-12-09") => Date.parse(`${dia}T${hhmm}:00-05:00`);

describe("leerHoras_", () => {
  it("acepta separadores y formatos sueltos, ignora basura", () => {
    expect(leerHoras_("8:00, 9.00 16h30;x 25:00")).toEqual(["08:00", "09:00", "16:30"]);
  });
});

describe("horasDelDia_", () => {
  it("día de semana: la lista de siempre", () => {
    expect(horasDelDia_(cfg, "2026-12-09").horas).toEqual(["08:00", "09:00", "10:00", "16:00", "16:30"]);
  });
  it("domingo: nada", () => {
    expect(horasDelDia_(cfg, "2026-12-13").horas).toEqual([]);
  });
  it("sábado: hasta el fin de turno, que siempre sale", () => {
    expect(horasDelDia_(cfg, "2026-12-12").horas).toEqual(["08:00", "09:00", "10:00", "11:30"]);
  });
  it("la lista de 'solo hoy' manda ese día y no otro", () => {
    const c = { ...cfg, WSP_PROD_HOY_FECHA: "2026-12-09", WSP_PROD_HOY_HORAS: "16:30,17:30,19:30,08:00" };
    expect(horasDelDia_(c, "2026-12-09")).toEqual({ horas: ["08:00", "16:30", "17:30", "19:30"], propias: true });
    expect(horasDelDia_(c, "2026-12-10").propias).toBe(false);
  });
  it("las horas de madrugada van al final de la jornada", () => {
    const c = { ...cfg, WSP_PROD_HOY_FECHA: "2026-12-09", WSP_PROD_HOY_HORAS: "00:30,22:00" };
    expect(horasDelDia_(c, "2026-12-09").horas).toEqual(["22:00", "00:30"]);
  });
});

describe("corteQueToca_", () => {
  const horas = ["08:00", "09:00"];
  it("toca dentro del margen y no antes ni después", () => {
    expect(corteQueToca_(horas, 8 * 60 - 1, 300)).toBe(null);
    expect(corteQueToca_(horas, 8 * 60, 300)).toBe("08:00");
    expect(corteQueToca_(horas, 8 * 60 + 19, 300)).toBe("08:00");
    expect(corteQueToca_(horas, 8 * 60 + 20, 300)).toBe(null);
  });
});

describe("resumenCorte_", () => {
  const live = {
    fecha: "2026-12-09",
    cierres: {
      conv: [pe("06:30"), pe("07:50"), pe("08:10"), pe("09:59"), pe("17:00")],
      cal: [pe("08:30"), pe("16:10")],
    },
    vinsSummary: { metaDia: 33 },
    mes: { ym: "2026-12", convDone: 100, metaMes: 825, metaAcum: 99 },
    asistenciaConv: { marcaron: 20, plantilla: 30 },
  };
  const { horas } = horasDelDia_(cfg, "2026-12-09");

  it("cuenta solo lo cerrado antes del corte, por tramo", () => {
    const r = resumenCorte_({ live, cfg, hora: "10:00", horas });
    expect(r.bruta).toBe(4);
    expect(r.final).toBe(1);
    expect(r.tramos.map(t => [t.desde, t.hasta, t.bruta])).toEqual([
      ["07:00", "08:00", 2], ["08:00", "09:00", 1], ["09:00", "10:00", 1],
    ]);
    // 33 repartidos de 07:00 a 16:30: a las 10:00 tocan 3/9,5 de 33.
    expect(r.esperado).toBe(10);
    // El mes no cuenta lo que la jornada cerró después del corte.
    expect(r.mes.conv).toBe(99);
    expect(r.esUltimo).toBe(false);
  });

  it("el último corte de la lista es el cierre", () => {
    const r = resumenCorte_({ live, cfg, hora: "16:30", horas });
    expect(r.esUltimo).toBe(true);
    expect(r.bruta).toBe(4);
    expect(r.final).toBe(2);
    expect(textoCorte_(r)).toContain("corte 16:30* (cierre)");
  });

  it("la tarjeta es una página completa con los números", () => {
    const html = tarjetaHTML_(resumenCorte_({ live, cfg, hora: "10:00", horas }));
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("miércoles 9 dic");
  });
});
