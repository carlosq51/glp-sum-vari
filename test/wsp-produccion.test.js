import { describe, it, expect } from "vitest";
import {
  leerHoras_, horasDelDia_, corteQueToca_, resumenCorte_, textoCorte_, tarjetaHTML_, modeloCorto_,
} from "../lib/wsp-produccion.js";

const cfg = {
  LIVE_JORNADA_INICIO: "05:00",
  PROYECCION_INICIO_TURNO: "07:00",
  PROYECCION_FIN_TURNO: "16:30",
  SABADO_FIN_TURNO: "11:30",
  WSP_PROD_HORAS: "08:00,09:00,10:00,16:00,16:30",
  WSP_PROD_TRAMOS: "05:00-10:00|07–10,10:00-13:00|10–13,13:00-16:30|13–16:30,16:30-19:30|16:30–19:30",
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
  it("sábado: el último corte es WSP_PROD_SABADO_CIERRE, que siempre sale", () => {
    expect(horasDelDia_({ ...cfg, WSP_PROD_SABADO_CIERRE: "11:20" }, "2026-12-12").horas).toEqual(["08:00", "09:00", "10:00", "11:20"]);
    // Sin él, el fin de turno.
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
    techs: [
      { nombre: "ANA", rol: "MOTOR", estadoActivo: "TRABAJANDO", asignacionesHoy: [
        { vin: "V1", estado: "FINALIZADO", updated_at: new Date(pe("08:00")).toISOString(), fecha_asignacion: new Date(pe("07:00")).toISOString() },
        { vin: "V2", estado: "FINALIZADO", updated_at: new Date(pe("11:00")).toISOString(), fecha_asignacion: new Date(pe("08:10")).toISOString() },
        { estado: "FINALIZADO", updated_at: new Date(pe("12:00")).toISOString(), cerradoDespues: true },
      ] },
      { nombre: "BETO", rol: "TANQUE", estadoActivo: "PAUSADO", asignacionesHoy: [
        { estado: "TRABAJANDO", updated_at: new Date(pe("09:00")).toISOString(), fecha_asignacion: new Date(pe("07:30")).toISOString() },
      ] },
      { nombre: "CIRO", rol: "MOTOR", estadoActivo: "DESCONECTADO", asignacionesHoy: [] },
      { nombre: "DORA", rol: "CALIDAD", estadoActivo: "FINALIZADO", asignacionesHoy: [
        { estado: "FINALIZADO", updated_at: new Date(pe("08:30")).toISOString(), fecha_asignacion: new Date(pe("08:00")).toISOString() },
      ] },
    ],
  };
  const { horas } = horasDelDia_(cfg, "2026-12-09");

  it("cuenta solo lo cerrado antes del corte, por tramo", () => {
    const r = resumenCorte_({ live, cfg, hora: "10:00", horas });
    expect(r.bruta).toBe(4);
    expect(r.final).toBe(1);
    // Lo de la última hora: de las 09:00 a las 10:00.
    expect(r.ultimo).toEqual({ desde: "09:00", hasta: "10:00", bruta: 1 });
    // 33 repartidos de 07:00 a 16:30: a las 10:00 tocan 3/9,5 de 33.
    expect(r.esperado).toBe(10);
    // El mes no cuenta lo que la jornada cerró después del corte.
    expect(r.mes.conv).toBe(99);
    expect(r.esUltimo).toBe(false);
  });

  it("la tabla por técnico: tramos empezados, sin desconectados ni cierres de otro día", () => {
    const r = resumenCorte_({ live, cfg, hora: "11:30", horas });
    const T = r.tabla;
    expect(T.tramos.map(t => [t.label, t.enCurso])).toEqual([["07–10", false], ["10–13", true]]);
    expect(T.conv.map(f => [f.nombre, f.celdas, f.total])).toEqual([["ANA", [1, 1], 2], ["BETO", [0, 0], 0]]);
    expect(T.mitades).toEqual([1, 1]);
    expect(T.carros).toEqual([4, 0]);
    expect(T.calidad.map(f => f.celdas)).toEqual([[1, 0]]);
    expect(T.aprobados).toEqual([1, 0]);
  });

  it("cada celda dice qué modelos cerró, en orden", () => {
    const l = { ...live, cierresDet: { conv: [{ vin: "V1", modelo: "Jetour X70" }], cal: [] } };
    const r = resumenCorte_({ live: l, cfg, hora: "11:30", horas, modelos: { V2: "VW Tera" } });
    expect(r.tabla.conv[0].det).toEqual([["X70"], ["VW T"]]);
    expect(r.tabla.conv[1].det).toEqual([[], []]);
    const html = tarjetaHTML_(r);
    expect(html).toContain('<b class="chip jt">X70</b>');
    expect(html).toContain('<b class="chip vw">VW T</b>');
  });

  it("modelo abreviado", () => {
    expect(["KYC X5", "VW Polo", "", "Jetour X70"].map(modeloCorto_)).toEqual(["X5", "VW P", "?", "X70"]);
  });

  it("sin permiso, el grupo no ve meta ni esperado", () => {
    const r = resumenCorte_({ live, cfg, hora: "10:00", horas });
    expect(r.conclusiones.some(c => /meta|Para llegar/.test(c.txt))).toBe(false);
    expect(textoCorte_(r)).not.toMatch(/esperado|Bruta/);
    expect(tarjetaHTML_(r)).not.toContain("esperados a esta hora");
  });

  it("los ramaleros salen aunque no hayan registrado nada", () => {
    const l = { ...live, techs: [...live.techs, { nombre: "RAMON RAMOS", rol: "RAMALERO", estadoActivo: "DESCONECTADO", asignacionesHoy: [] }] };
    const r = resumenCorte_({ live: l, cfg, hora: "11:30", horas });
    expect(r.tabla.ramales.map(f => f.nombre)).toEqual(["RAMON RAMOS"]);
    expect(r.conclusiones.some(c => c.txt.startsWith("Ningún ramal registrado"))).toBe(true);
  });

  it("con WSP_PROD_MOSTRAR_META, las conclusiones dicen lo que falta para la meta", () => {
    const r = resumenCorte_({ live, cfg: { ...cfg, WSP_PROD_MOSTRAR_META: "1" }, hora: "10:00", horas });
    expect(r.conclusiones[0].txt).toMatch(/^Para llegar a 33 a las 16:30 faltan 29 carros en 6,5 h/);
    expect(r.conclusiones.length).toBeLessThanOrEqual(5);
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
