// =========================
// lib/wsp-produccion.js
// El mensaje de producción de cada corte, para el grupo de WhatsApp.
//
// El taller lee el día en cortes (07:00–10:30, 10:30–13:00, 13:00–16:30…) y
// alguien escribía la producción a mano en el grupo. Ahora, a cada hora de la lista (Admin → Configuración →
// Mensaje de producción), el servidor arma una tarjeta con lo que dice el LIVE
// y la deja en cola; el agente de WhatsApp de la laptop la convierte en
// imagen y la manda (whatsapp/produccion.mjs).
//
// Aquí solo lo puro: qué horas tocan hoy, qué números lleva un corte, el HTML
// de la tarjeta y el texto que va debajo. Los datos y el horario están en
// routes/whatsapp-produccion.js.
//
// Las horas:
//   WSP_PROD_HORAS       la lista de siempre: el fin de cada corte ("10:30,13:00,16:30")
//   WSP_PROD_TRAMOS      las columnas de la tabla (vacío = LIVE_CORTES)
//   WSP_PROD_HOY_FECHA   + WSP_PROD_HOY_HORAS: otra lista, SOLO para esa
//                        jornada (el día que hay horas extra). Al día
//                        siguiente vuelve sola la de siempre.
// El domingo no sale nada; el sábado el último corte es WSP_PROD_SABADO_CIERRE
// (11:20, diez minutos antes del fin de turno de las 11:30) y siempre sale.
// =========================

import { minutoJornada_ } from "./proyeccion.js";
import { minutosPE_, minAHhmm_, hhmmAMin_ } from "../public/js/core/format.js";

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "set", "oct", "nov", "dic"];

/** "8:00, 9:00 16:30" → ["08:00","09:00","16:30"]. Lo que no es una hora se ignora. */
export function leerHoras_(txt) {
  const out = new Set();
  for (const pieza of String(txt || "").split(/[\s,;]+/)) {
    const m = /^(\d{1,2})[:.h](\d{2})$/.exec(pieza.trim());
    if (!m) continue;
    const h = Number(m[1]), mm = Number(m[2]);
    if (h > 23 || mm > 59) continue;
    out.add(`${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`);
  }
  return [...out];
}

function dowDe_(ymd) {
  const [a, m, d] = String(ymd).split("-").map(Number);
  return new Date(Date.UTC(a, m - 1, d)).getUTCDay();
}

function inicioMin_(cfg) {
  return hhmmAMin_(String(cfg.LIVE_JORNADA_INICIO || "05:00")) ?? 300;
}

/**
 * Las horas de corte de una jornada, en orden de jornada (las de madrugada van
 * al final). `{ horas, propias }`: propias = es la lista "solo hoy".
 */
export function horasDelDia_(cfg, jornada) {
  const ini = inicioMin_(cfg);
  const propias = !!jornada && String(cfg.WSP_PROD_HOY_FECHA || "") === jornada
    && leerHoras_(cfg.WSP_PROD_HOY_HORAS).length > 0;
  let horas = leerHoras_(propias ? cfg.WSP_PROD_HOY_HORAS : cfg.WSP_PROD_HORAS);

  const dow = dowDe_(jornada);
  // Con lista propia manda el admin: si anotó horas un domingo, es que se trabaja.
  if (!propias && dow === 0) horas = [];
  if (!propias && dow === 6) {
    const fin = leerHoras_(cfg.WSP_PROD_SABADO_CIERRE)[0] || leerHoras_(cfg.SABADO_FIN_TURNO)[0];
    if (fin) {
      const finMin = minutoJornada_(fin, ini);
      horas = [...horas.filter(h => minutoJornada_(h, ini) < finMin), fin];
    }
  }
  horas.sort((a, b) => minutoJornada_(a, ini) - minutoJornada_(b, ini));
  return { horas, propias };
}

/**
 * Si AHORA toca mandar un corte: la última hora de la lista que ya pasó, si
 * pasó hace menos de `margenMin` (un reinicio del servidor a las 10:03 no se
 * come el corte de las 10:00, pero uno de las 13:00 no manda el de las 10:00).
 */
export function corteQueToca_(horas, ahoraLin, inicio, margenMin = 20) {
  let toca = null;
  for (const h of horas) {
    const m = minutoJornada_(h, inicio);
    if (m <= ahoraLin && ahoraLin < m + margenMin) toca = h;
  }
  return toca;
}


// ── Los números de un corte ──────────────────────────────────────────────

const ROLES_CONV = ["MOTOR", "TANQUE"];

// Modelo canónico → lo que cabe en una celda de la tabla.
const MODELO_CORTO = {
  "Jetour X70": "X70",
  "KYC V3": "V3", "KYC V5": "V5", "KYC V7": "V7", "KYC X5": "X5", "KYC T3": "T3",
  "VW Tera": "VW T", "VW Polo": "VW P", "VW Saveiro": "VW S", "VW Gol": "VW G",
  "VW Virtus": "VW V", "VW Taos": "VW TA", "VW T-Cross": "VW TC",
  "Seat Arona": "ARONA", "Seat Ibiza": "IBIZA",
};
export function modeloCorto_(m) {
  const s = String(m || "").trim();
  if (!s) return "?";
  return MODELO_CORTO[s] || s.replace(/^(JETOUR|KYC|VW|VOLKSWAGEN|SEAT)\s+/i, "").slice(0, 6).toUpperCase();
}

/**
 * Los tramos grandes del día (07–10, 10–13, 13–16:30, …), en minutos de
 * jornada. Salen de WSP_PROD_TRAMOS, con el mismo formato que LIVE_CORTES:
 * `desde-hasta|etiqueta`. El primero arranca a las 05:00 para que lo cerrado
 * de madrugada cuente, pero se rotula 07:00.
 */
export function tramosDelDia_(cfg) {
  const ini = inicioMin_(cfg);
  const out = [];
  for (const item of String(cfg.WSP_PROD_TRAMOS || cfg.LIVE_CORTES || "").split(",")) {
    const [rango, etiqueta] = item.split("|").map(s => String(s || "").trim());
    const m = /^(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})$/.exec(rango || "");
    if (!m) continue;
    const a = minutoJornada_(m[1], ini);
    let b = minutoJornada_(m[2], ini);
    if (a == null || b == null) continue;
    if (b <= a) b += 1440;
    out.push({ ini: a, fin: b, label: etiqueta || `${m[1]}–${m[2]}` });
  }
  return out.sort((x, y) => x.ini - y.ini);
}

/**
 * Los números de un corte, a partir del payload del LIVE de esa jornada.
 * Solo cuenta lo cerrado ANTES de la hora del corte, así que sirve igual para
 * el corte de ahora que para rehacer uno de ayer.
 *
 * `ahoraMs` decide si el corte es "en vivo" (lo de ahora): solo entonces se
 * puede hablar de lo que está abierto (carros a medias, quién no ha cerrado).
 */
export function resumenCorte_({ live, cfg, hora, horas, modelos = {}, ahoraMs = Date.now() }) {
  const ini = inicioMin_(cfg);
  const lin_ = (ms) => { const m = minutosPE_(new Date(ms)); return m < ini ? m + 1440 : m; };
  const corteMin = minutoJornada_(hora, ini);

  const conv = (live?.cierres?.conv || []).map(lin_);
  const cal  = (live?.cierres?.cal  || []).map(lin_);
  const hasta_ = (arr, m) => arr.filter(x => x < m).length;
  const entre_ = (arr, a, b) => arr.filter(x => x >= a && x < b).length;

  // La meta: la misma ventana que el KPI del LIVE (07:00 → 16:30, o hasta la
  // hora extra más tardía anotada, con la meta crecida en proporción).
  const v  = live?.vinsSummary || {};
  const mv = live?.proyeccion?.metaVentana;
  const meta = mv ? Number(mv.meta) || 0 : Number(v.metaDia) || 0;
  const desdeMeta = minutoJornada_(mv?.desde || cfg.PROYECCION_INICIO_TURNO || "07:00", ini) ?? 420;
  const hastaMeta = minutoJornada_(mv?.hasta || cfg.PROYECCION_FIN_TURNO || "16:30", ini) ?? 990;
  const esperadoEn_ = (m) => hastaMeta > desdeMeta
    ? meta * Math.max(0, Math.min(1, (m - desdeMeta) / (hastaMeta - desdeMeta)))
    : meta;

  // Lo de la última hora (de un corte de la lista al siguiente), para el texto.
  const lista = (horas || []).filter(h => minutoJornada_(h, ini) <= corteMin);
  if (!lista.includes(hora)) lista.push(hora);
  const previo = lista.length > 1 ? minutoJornada_(lista[lista.length - 2], ini) : ini;
  const ultimo = {
    desde: minAHhmm_(Math.max(previo, Math.min(desdeMeta, corteMin - 60))),
    hasta: hora,
    bruta: entre_(conv, previo, corteMin),
  };

  // Columnas: los tramos grandes que ya empezaron. El que contiene el corte
  // va "en curso" y solo cuenta hasta la hora del corte.
  // En el cierre del día no hay tramo "en curso": ahí se acabó.
  const cierreDia = hora === (horas || [])[(horas || []).length - 1];
  const tramos = tramosDelDia_(cfg).filter(t => t.ini < corteMin).map(t => ({
    ...t,
    enCurso: !cierreDia && t.fin > corteMin,
    horas: Math.max(0.25, (Math.min(t.fin, corteMin) - Math.max(t.ini, desdeMeta)) / 60),
  }));
  const nt = tramos.length;
  const idx_ = (m) => tramos.findIndex(t => m >= t.ini && m < t.fin);
  const porTramo_ = (arr) => {
    const out = new Array(nt).fill(0);
    for (const m of arr) { if (m >= corteMin) continue; const i = idx_(m); if (i >= 0) out[i]++; }
    return out;
  };

  // Una fila por persona y puesto, con lo que cerró en cada tramo — la misma
  // cuenta que la tabla del LIVE (sup-live.js · construirModelo_).
  const estuvo_ = (t) => {
    if (t.estadoActivo === "DESCONECTADO") return false;
    const ms = [t.asistenciaAt, ...(t.asignacionesHoy || []).map(a => a.fecha_asignacion)]
      .map(x => Date.parse(x || "")).filter(Number.isFinite);
    return !ms.length || ms.some(x => lin_(x) < corteMin);
  };
  // VIN → modelo: lo que trae el LIVE de sus cierres + lo que pasó la ruta.
  const modeloVin = {};
  for (const c of [...(live?.cierresDet?.conv || []), ...(live?.cierresDet?.cal || [])]) {
    if (c?.vin && c.modelo) modeloVin[c.vin] = c.modelo;
  }
  Object.assign(modeloVin, Object.fromEntries(Object.entries(modelos || {}).filter(([, v]) => v)));
  const modeloDe_ = (vin) => modeloVin[vin] || "";

  const filas = [];
  for (const t of live?.techs || []) {
    const rol = String(t.rol || "").toUpperCase();
    // Los ramaleros salen siempre, aunque no hayan registrado nada: un cero a
    // la vista es lo que delata el día en que armaron ramales sin anotarlos
    // en la app (pasó el 2026-12-09: cero registros con 4 solicitudes).
    if (!["MOTOR", "TANQUE", "RAMALERO", "CALIDAD"].includes(rol)) continue;
    if (rol !== "RAMALERO" && !estuvo_(t)) continue;
    const celdas = new Array(nt).fill(0);
    // Qué modelo cerró en cada tramo, en orden de cierre (los ramaleros no
    // trabajan carros: su celda sigue siendo la cuenta).
    const det = rol === "RAMALERO" ? null : Array.from({ length: nt }, () => []);
    const fins = (t.asignacionesHoy || [])
      .filter(a => a.estado === "FINALIZADO" && !a.cerradoDespues && a.updated_at)
      .map(a => ({ a, m: lin_(Date.parse(a.updated_at)) }))
      .sort((x, y) => x.m - y.m);
    for (const { a, m } of fins) {
      if (m >= corteMin) continue;
      const i = idx_(m);
      if (i < 0) continue;
      celdas[i]++;
      if (det) det[i].push(modeloCorto_(modeloDe_(a.vin)));
    }
    filas.push({
      nombre: t.nombre || t.email || "—", rol, celdas, det,
      total: celdas.reduce((s, n) => s + n, 0),
      presente: t.asistencia === "PRESENTE" || t.asistencia === "PAUSA",
    });
  }
  const orden_ = (a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre);
  const filasConv = filas.filter(f => ROLES_CONV.includes(f.rol)).sort(orden_);
  const filasRamal = filas.filter(f => f.rol === "RAMALERO").sort(orden_);
  const filasCal = filas.filter(f => f.rol === "CALIDAD").sort(orden_);
  const suma_ = (lista) => {
    const out = new Array(nt).fill(0);
    for (const f of lista) f.celdas.forEach((n, i) => { out[i] += n; });
    return out;
  };

  const bruta = hasta_(conv, corteMin);
  const final = hasta_(cal, corteMin);
  const esperado = Math.round(esperadoEn_(corteMin));

  // El mes: el acumulado del LIVE es al momento de leerlo; se le quita lo que
  // la jornada cerró después del corte (al rehacer un corte de ayer).
  const m = live?.mes;
  const mes = m?.metaMes ? {
    ym: m.ym,
    conv: Math.max(0, (Number(m.convDone) || 0) - (conv.length - bruta)),
    meta: Number(m.metaMes) || 0,
    esperado: Number(m.metaAcum) || 0,
    parcial: !!m.parcial,
    jornadas: Number(m.jornadas) || 0,
    jornadasMes: Number(m.jornadasMes) || 0,
  } : null;

  const esUltimo = hora === (horas || [])[(horas || []).length - 1];
  const p = live?.proyeccion;
  const proy = p?.total?.esperado;

  // En vivo = el corte es el de ahora (no uno rehecho de otro día u hora).
  const hoyLin = lin_(ahoraMs);
  const enVivo = !!live?.esHoy && hoyLin >= corteMin && hoyLin - corteMin < 45;

  const r = {
    fecha: live?.fecha || "",
    hora,
    meta,
    metaHasta: mv?.hasta || cfg.PROYECCION_FIN_TURNO || "16:30",
    metaExtendida: !!mv?.extendida,
    bruta, final, esperado,
    ultimo,
    mes,
    presentes: live?.asistenciaConv?.marcaron ?? null,
    plantilla: live?.asistenciaConv?.plantilla ?? null,
    // La proyección habla del cierre del día: en el último corte ya no hay
    // nada que proyectar, está el dato.
    proyeccion: !esUltimo && Number.isFinite(proy) ? {
      esperado: Math.round(proy),
      min: Math.round(p.total.min ?? proy), max: Math.round(p.total.max ?? proy),
      paraMeta: p.paraMeta || null,
    } : null,
    esUltimo: !!esUltimo,
    enVivo,
    // Meta, esperado, proyección y mes contra la meta: el grupo lo leen los
    // técnicos y el admin decide si eso se enseña (WSP_PROD_MOSTRAR_META).
    mostrarMeta: String(cfg.WSP_PROD_MOSTRAR_META ?? "0") === "1",
    tabla: {
      tramos: tramos.map(t => ({ label: t.label, enCurso: t.enCurso, horas: t.horas })),
      conv: filasConv,
      mitades: suma_(filasConv),
      motor: suma_(filasConv.filter(f => f.rol === "MOTOR")),
      tanque: suma_(filasConv.filter(f => f.rol === "TANQUE")),
      carros: porTramo_(conv),
      ramales: filasRamal,
      ramalesTot: suma_(filasRamal),
      calidad: filasCal,
      aprobados: porTramo_(cal),
    },
    medios: enVivo ? (live?.carrosMedios || []).filter(c => !c.faltaEnCurso) : [],
    ahoraMs,
  };
  r.conclusiones = conclusiones_(r, { corteMin, desdeMeta, hastaMeta });
  return r;
}

// ── La lectura del corte ─────────────────────────────────────────────────

const dec_ = (n) => String(Math.round(n * 10) / 10).replace(".", ",");
const nombreCorto_ = (s) => String(s || "").split(/\s+/).slice(0, 2).join(" ");

/**
 * Lo que un supervisor diría mirando la tabla, en frases. Cada regla mira un
 * dato y solo habla si tiene algo que decir; van por importancia y se cortan
 * en 5 para que el mensaje se lea de un vistazo.
 */
export function conclusiones_(r, { corteMin, desdeMeta, hastaMeta }) {
  const out = [];
  const T = r.tabla;
  const transcurridas = Math.max(0, (Math.min(corteMin, hastaMeta) - desdeMeta) / 60);
  const restantes = Math.max(0, (hastaMeta - corteMin) / 60);

  // 1. ¿Llegamos a la meta? Lo que falta, en carros por hora.
  if (r.mostrarMeta && r.meta > 0) {
    const faltan = r.meta - r.bruta;
    const ritmo = transcurridas >= 0.5 ? r.bruta / transcurridas : null;
    if (faltan <= 0) {
      out.push({ ico: "🏆", txt: `Meta del día cumplida: ${r.bruta} de ${r.meta}.`, tono: "ok" });
    } else if (r.esUltimo || restantes <= 0) {
      out.push({ ico: "📌", txt: `El turno cerró con ${r.bruta} de ${r.meta} (${Math.round(r.bruta / r.meta * 100)} %): faltaron ${faltan}.`, tono: "mal" });
    } else if (ritmo != null) {
      const necesario = faltan / restantes;
      const veces = ritmo > 0 ? necesario / ritmo : null;
      out.push({
        ico: "🎯",
        txt: `Para llegar a ${r.meta} a las ${r.metaHasta} faltan ${faltan} carros en ${dec_(restantes)} h: ${dec_(necesario)} por hora`
          + (veces != null && veces > 1.15 ? `, ${veces >= 1.9 ? `${dec_(veces)} veces` : "más que"} el ritmo de hoy (${dec_(ritmo)}/h).`
            : ritmo > 0 ? `, y hoy vamos a ${dec_(ritmo)}/h: se llega.` : "."),
        tono: veces != null && veces > 1.15 ? "mal" : "ok",
      });
    }
  }

  // 2. Proyección y horas extra.
  if (r.mostrarMeta && r.proyeccion) {
    const pm = r.proyeccion.paraMeta;
    out.push({
      ico: "🔮",
      txt: `${r.presentes != null ? `Con los ${r.presentes} que marcaron` : "Con la gente que vino"}, el día cierra en ~${r.proyeccion.esperado}`
        + (r.proyeccion.max > r.proyeccion.min ? ` (${r.proyeccion.min}–${r.proyeccion.max})` : "")
        + (pm?.parejas ? `. Para la meta harían falta ${pm.parejas} pareja${pm.parejas === 1 ? "" : "s"} en horas extra hasta las ${pm.hasta}${pm.alcanza === false ? " (no alcanza la gente que vino)" : ""}.` : "."),
      tono: pm?.parejas ? "mal" : "ok",
    });
  }

  // 3. Cuello de botella: el puesto que va detrás.
  const mot = T.motor.reduce((s, n) => s + n, 0);
  const tan = T.tanque.reduce((s, n) => s + n, 0);
  if (Math.abs(mot - tan) >= 3) {
    const atras = mot > tan ? "Tanque" : "Motor";
    const esperan = r.medios.filter(c => String(c.falta).toUpperCase() === (mot > tan ? "TANQUE" : "MOTOR")).length;
    out.push({
      ico: "⚖️",
      txt: `${atras} va ${Math.abs(mot - tan)} mitades detrás (${mot} motores · ${tan} tanques)`
        + (esperan ? `: ${esperan} carro${esperan === 1 ? " espera" : "s esperan"} su ${atras.toLowerCase()} sin que nadie lo haya empezado.` : "."),
      tono: "mal",
    });
  }

  // 4. Carros parados con una mitad hecha.
  const parados = r.medios.filter(c => c.cerroMs && r.ahoraMs - c.cerroMs > 2 * 3600_000);
  if (parados.length) {
    out.push({
      ico: "⏳",
      txt: `${parados.length} carro${parados.length === 1 ? " lleva" : "s llevan"} más de 2 h con una mitad cerrada y la otra sin empezar`
        + ` (${parados.slice(0, 3).map(c => `…${String(c.vin).slice(-6)}`).join(", ")}${parados.length > 3 ? "…" : ""}).`,
      tono: "mal",
    });
  }

  // 5. Calidad contra conversión.
  if (r.bruta >= 3 && r.bruta - r.final >= 4) {
    out.push({ ico: "🔍", txt: `Calidad va ${r.bruta - r.final} carros detrás de conversión: hoy ${r.final} aprobados de ${r.bruta} convertidos.`, tono: "mal" });
  } else if (r.bruta >= 3 && r.final >= r.bruta) {
    out.push({ ico: "✅", txt: `Calidad al día: ${r.final} aprobados para ${r.bruta} convertidos.`, tono: "ok" });
  }

  // 6. El tramo en curso contra el mejor del día (mitades por hora).
  const tasas = T.tramos.map((t, i) => ({ label: t.label, enCurso: t.enCurso, tasa: T.mitades[i] / t.horas, n: T.mitades[i] }));
  const cerrados = tasas.filter(t => !t.enCurso && t.n > 0);
  const actual = tasas.find(t => t.enCurso);
  if (cerrados.length) {
    const mejor = cerrados.reduce((a, b) => (b.tasa > a.tasa ? b : a));
    if (actual && actual.tasa < mejor.tasa * 0.7 && r.enVivo) {
      out.push({ ico: "📉", txt: `El tramo ${actual.label} va a ${dec_(actual.tasa)} mitades/h, por debajo del mejor del día (${mejor.label}: ${dec_(mejor.tasa)}/h).`, tono: "mal" });
    } else if (actual && actual.tasa >= mejor.tasa && actual.n > 0) {
      out.push({ ico: "📈", txt: `El tramo ${actual.label} es el más rápido del día: ${dec_(actual.tasa)} mitades/h.`, tono: "ok" });
    } else if (cerrados.length >= 2) {
      out.push({ ico: "📊", txt: `El mejor tramo fue ${mejor.label}: ${mejor.n} mitades (${dec_(mejor.tasa)}/h).`, tono: "ok" });
    }
  }

  // 7. Quién empuja.
  const top = T.conv.filter(f => f.total >= 2).slice(0, 3);
  if (top.length) {
    out.push({ ico: "👏", txt: `Destacan: ${top.map(f => `${nombreCorto_(f.nombre)} (${f.total})`).join(", ")}.`, tono: "ok" });
  }

  // 8. Presentes que aún no cierran (solo en vivo y ya entrada la mañana).
  if (r.enVivo && corteMin - desdeMeta >= 180) {
    const sin = T.conv.filter(f => f.presente && f.total === 0).length;
    if (sin >= 2) out.push({ ico: "🔧", txt: `${sin} técnicos presentes todavía sin cerrar ninguna mitad.`, tono: "mal" });
  }

  // 9. Ramales: si a media mañana no hay ni uno anotado, es que se están
  // armando sin registrar (o no se están armando).
  if (corteMin - desdeMeta >= 180 && T.ramales.length && !T.ramalesTot.some(n => n > 0)) {
    out.push({ ico: "🔗", txt: `Ningún ramal registrado en la app ${r.esUltimo ? "en todo el turno" : "todavía"} (${T.ramales.map(f => nombreCorto_(f.nombre)).join(", ")}).`, tono: "mal" });
  }

  // 10. El mes al ritmo de los días anteriores.
  if (r.mostrarMeta && r.mes && r.mes.jornadas > 3 && r.mes.jornadasMes) {
    const previos = r.mes.conv - r.bruta;
    const porDia = previos / Math.max(1, r.mes.jornadas - 1);
    const cierre = Math.round(porDia * r.mes.jornadasMes);
    out.push({
      ico: "🗓",
      txt: `Al ritmo del mes (${dec_(porDia)} carros/día) cerramos con ~${cierre} de ${r.mes.meta}`
        + (cierre < r.mes.meta ? `: faltarían ${r.mes.meta - cierre}.` : ": la meta del mes se cumple."),
      tono: cierre >= r.mes.meta ? "ok" : "mal",
    });
  }

  return out.slice(0, 5);
}

/** "2026-12-09" → "martes 9 dic". */
export function fechaLarga_(ymd) {
  const [a, m, d] = String(ymd).split("-").map(Number);
  if (!a) return "";
  return `${DIAS[dowDe_(ymd)]} ${d} ${MESES[m - 1]}`;
}

const signo_ = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : "0");

/** El texto que va debajo de la imagen. */
export function textoCorte_(r) {
  const delta = r.bruta - r.esperado;
  const lineas = [
    `📊 *Producción · corte ${r.hora}*${r.esUltimo ? " (cierre)" : ""}`,
    `🗓 ${fechaLarga_(r.fecha)}`,
  ];
  if (r.mostrarMeta) {
    lineas.push(
      "",
      `🚗 Bruta: *${r.bruta}*${r.meta ? ` de ${r.meta} · esperado ${r.esperado} (${signo_(delta)})` : ""}`,
      `✅ Con calidad: *${r.final}*`,
    );
  }
  if (r.mostrarMeta && r.ultimo && !r.esUltimo) lineas.push(`⏱ ${r.ultimo.desde}–${r.ultimo.hasta}: ${r.ultimo.bruta} carro${r.ultimo.bruta === 1 ? "" : "s"}`);
  if (r.conclusiones?.length) {
    lineas.push("", "*Lectura del corte*");
    for (const c of r.conclusiones) lineas.push(`${c.ico} ${c.txt}`);
  }
  return lineas.join("\n");
}

const esc_ = (s) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export const TARJETA_ANCHO = 1080;

// Alturas fijas (px) de cada pieza: con ellas se calcula el alto exacto de la
// imagen, que Chrome necesita saber antes de sacar la captura.
const FILA = 38, CAB_TABLA = 46, TIT_TABLA = 54, PAD = 48, GAP = 22;
const CHARS_LINEA = 66, LINEA_CONC = 34;
// Ancho útil de la tabla (tarjeta − padding del body − padding de la card) y
// de sus columnas fijas; lo que sobra se reparte entre los tramos.
const ANCHO_TABLA = TARJETA_ANCHO - 104 - 60, ANCHO_NOM = 300, ANCHO_TOT = 72;
// Chips de modelo: ancho aproximado por letra (15 px negrita) y alto de línea.
const CHIP_LETRA = 9.5, CHIP_EXTRA = 16, CHIP_LINEA = 24;

/** En cuántas líneas caben los chips de una celda de `ancho` px. */
function lineasChips_(lista, ancho) {
  if (!lista?.length) return 1;
  let lineas = 1, usado = 0;
  for (const t of lista) {
    const w = t.length * CHIP_LETRA + CHIP_EXTRA;
    if (usado && usado + w > ancho) { lineas++; usado = 0; }
    usado += w;
  }
  return lineas;
}

/** Alto de la fila de una persona: crece si algún tramo tiene muchos modelos. */
function altoFila_(f, nt) {
  if (!f.det || !nt) return FILA;
  const ancho = (ANCHO_TABLA - ANCHO_NOM - ANCHO_TOT) / nt - 8;
  const lineas = Math.max(1, ...f.det.map(l => lineasChips_(l, ancho)));
  return Math.max(FILA, lineas * CHIP_LINEA + 10);
}

/** Alto de la tarjeta para este corte. */
export function altoTarjeta_(r) {
  const T = r.tabla;
  const nt = T.tramos.length;
  const filasAlto_ = (lista) => lista.reduce((s, f) => s + altoFila_(f, nt), 0);
  const tabla_ = (lista, pies) => (lista.length ? TIT_TABLA + CAB_TABLA + filasAlto_(lista) + pies * FILA + 44 : 0);
  const lineas = (r.conclusiones || []).reduce((s, c) => s + Math.max(1, Math.ceil((c.txt.length + 3) / CHARS_LINEA)), 0);
  const conc = r.conclusiones?.length ? 80 + lineas * LINEA_CONC + (r.conclusiones.length - 1) * 10 : 0;
  const apoyo = T.ramales.length + T.calidad.length;
  const partes = [
    120,                                            // cabecera
    r.mostrarMeta ? 230 : 0,                         // KPIs
    conc,
    tabla_(T.conv, 2),
    apoyo ? tabla_([...T.ramales, ...T.calidad], (T.ramales.length ? 1 : 0) + (T.calidad.length ? 1 : 0)) : 0,
    (r.mostrarMeta && r.mes) || r.presentes != null ? 118 : 0,   // pie
  ].filter(Boolean);
  return PAD * 2 + partes.reduce((s, n) => s + n, 0) + GAP * (partes.length - 1);
}

const ROL_TAG = {
  MOTOR:    { t: "M", c: "#d97706" },
  TANQUE:   { t: "T", c: "#db2777" },
  RAMALERO: { t: "R", c: "#0891b2" },
  CALIDAD:  { t: "Q", c: "#16a34a" },
};

/**
 * La tarjeta, como página HTML de 1080 de ancho y el alto que pida el corte
 * (altoTarjeta_). Sin nada externo: la laptop la abre desde un archivo local
 * con Chrome sin ventana y saca la captura.
 */
export function tarjetaHTML_(r) {
  const alto = altoTarjeta_(r);
  const T = r.tabla;
  const delta = r.bruta - r.esperado;
  const tono = !r.meta ? "#64748b" : delta >= 0 ? "#15803d" : delta >= -Math.max(1, r.meta * 0.1) ? "#b45309" : "#b91c1c";
  const pct = r.meta > 0 ? Math.min(100, (r.bruta / r.meta) * 100) : 0;
  const pctEsp = r.meta > 0 ? Math.min(100, (r.esperado / r.meta) * 100) : 0;
  const pctCal = r.bruta > 0 ? Math.round((r.final / r.bruta) * 100) : 0;

  const celda_ = (n, i) => `<td class="${T.tramos[i]?.enCurso ? "cur" : ""}">${n > 0 ? n : "·"}</td>`;
  const chip_ = (m) => {
    const c = /^VW/.test(m) ? "vw" : /^X70$/.test(m) ? "jt" : /^[VXT]\d$/.test(m) ? "kyc" : "otro";
    return `<b class="chip ${c}">${esc_(m)}</b>`;
  };
  const celdaDet_ = (lista, i) => `<td class="det ${T.tramos[i]?.enCurso ? "cur" : ""}">${lista.length ? lista.map(chip_).join("") : "·"}</td>`;
  const tot_ = (arr) => arr.reduce((s, n) => s + n, 0);
  const cab = `<tr><th class="nom">Técnico</th>${T.tramos.map(t =>
    `<th class="${t.enCurso ? "cur" : ""}">${esc_(t.label)}${t.enCurso ? "<small>en curso</small>" : ""}</th>`).join("")}<th class="tot">TOT</th></tr>`;
  const filas_ = (lista) => lista.map(f => {
    const tag = ROL_TAG[f.rol] || { t: "?", c: "#71717a" };
    const alto = altoFila_(f, T.tramos.length);
    return `<tr class="${f.total ? "" : "cero"}"${alto !== FILA ? ` style="height:${alto}px"` : ""}><th class="nom"><i style="background:${tag.c}">${tag.t}</i>${esc_(f.nombre)}</th>`
      + `${f.det ? f.det.map(celdaDet_).join("") : f.celdas.map(celda_).join("")}<td class="tot">${f.total || "·"}</td></tr>`;
  }).join("");
  const pie_ = (label, arr, cls = "") => `<tr class="sub ${cls}"><th class="nom">${label}</th>${arr.map(celda_).join("")}<td class="tot">${tot_(arr)}</td></tr>`;
  const tabla_ = (titulo, unidad, cuerpo) => `
    <div class="card tabla">
      <div class="lbl">${titulo} <em>${unidad}</em></div>
      <table><thead>${cab}</thead><tbody>${cuerpo}</tbody></table>
    </div>`;

  const tablaConv = T.conv.length ? tabla_("Técnicos de conversión", "mitades de carro cerradas",
    filas_(T.conv) + pie_("Mitades cerradas", T.mitades) + pie_("🚗 Carros completos", T.carros, "fuerte")) : "";
  const tablaApoyo = T.ramales.length + T.calidad.length ? tabla_("Apoyo", "ramales armados e inspecciones",
    filas_(T.ramales) + (T.ramales.length ? pie_("🔗 Ramales armados", T.ramalesTot) : "")
    + filas_(T.calidad) + (T.calidad.length ? pie_("✅ Aprobados QC", T.aprobados, "fuerte") : "")) : "";

  const conc = r.conclusiones?.length ? `
    <div class="card conc">
      <div class="lbl">Lectura del corte</div>
      ${r.conclusiones.map(c => `<div class="frase ${c.tono}"><span>${c.ico}</span><p>${esc_(c.txt)}</p></div>`).join("")}
    </div>` : "";

  const mes = r.mostrarMeta && r.mes ? (() => {
    const d = r.mes.conv - r.mes.esperado;
    return `<div class="dato"><b>${r.mes.parcial ? "≥" : ""}${r.mes.conv}<i>/${r.mes.meta}</i></b><span>en el mes · ${signo_(d)} vs. lo esperado</span></div>`;
  })() : "";
  const pres = r.presentes != null
    ? `<div class="dato"><b>${r.presentes}${r.plantilla ? `<i>/${r.plantilla}</i>` : ""}</b><span>técnicos marcaron</span></div>` : "";

  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:${TARJETA_ANCHO}px;height:${alto}px;overflow:hidden}
  body{font-family:"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;background:#f4f4f5;color:#18181b;
       padding:${PAD}px 52px;display:flex;flex-direction:column;gap:${GAP}px}
  .top{height:120px;display:flex;justify-content:space-between;align-items:center}
  .marca{font-size:30px;font-weight:800;letter-spacing:.5px;color:#27272a}
  .marca i{display:inline-block;width:14px;height:14px;border-radius:50%;background:#f59e0b;margin-left:4px}
  .marca small{display:block;font-size:22px;font-weight:600;color:#71717a;letter-spacing:0;margin-top:4px}
  .corte{text-align:right}
  .corte b{display:block;font-size:64px;line-height:1;font-weight:800}
  .corte span{font-size:22px;color:#71717a;font-weight:600}
  .card{background:#fff;border-radius:24px;padding:24px 30px}
  .kpis{height:230px;display:grid;grid-template-columns:1.35fr 1fr;gap:20px}
  .kpis .card{height:230px}
  .lbl{font-size:20px;font-weight:800;color:#52525b;text-transform:uppercase;letter-spacing:1px}
  .lbl em{font-style:normal;text-transform:none;letter-spacing:0;font-weight:600;color:#a1a1aa;margin-left:6px}
  .big{font-size:96px;font-weight:800;line-height:1;margin-top:8px}
  .big i{font-style:normal;font-size:42px;color:#a1a1aa;font-weight:700;margin-left:6px}
  .ver{font-size:23px;font-weight:700;margin-top:8px;color:${tono}}
  .ver span{color:#71717a;font-weight:600}
  .track{position:relative;height:14px;border-radius:7px;background:#e4e4e7;margin-top:14px}
  .track>i{position:absolute;left:0;top:0;bottom:0;border-radius:7px;background:${tono}}
  .track>u{position:absolute;top:-6px;bottom:-6px;width:4px;border-radius:2px;background:#18181b}
  .cal .big,.cal .ver{color:#0f766e}
  .conc .lbl{margin-bottom:14px}
  .frase{display:flex;gap:14px;align-items:flex-start;font-size:24px;line-height:${LINEA_CONC}px;font-weight:600;color:#27272a;margin-top:10px}
  .frase:first-of-type{margin-top:0}
  .frase span{width:34px;flex:none;text-align:center}
  .frase.mal p{color:#7f1d1d}
  .frase.ok p{color:#14532d}
  .tabla .lbl{height:${TIT_TABLA - 24}px}
  table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:21px}
  th,td{height:${FILA}px;text-align:center;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  thead th{height:${CAB_TABLA}px;font-size:17px;color:#71717a;border-bottom:2px solid #e4e4e7;line-height:1.1}
  thead th small{display:block;font-size:13px;color:#ea580c;font-weight:700}
  th.nom{width:${ANCHO_NOM}px;text-align:left;padding-left:4px}
  td.det{white-space:normal;padding:4px 4px;line-height:0}
  .chip{display:inline-block;height:20px;line-height:20px;margin:2px;padding:0 6px;border-radius:5px;
        font-size:15px;font-weight:800;letter-spacing:.2px;vertical-align:middle}
  .chip.jt{background:#fef3c7;color:#92400e}
  .chip.kyc{background:#dbeafe;color:#1e40af}
  .chip.vw{background:#ede9fe;color:#5b21b6}
  .chip.otro{background:#e4e4e7;color:#3f3f46}
  th.nom i{display:inline-block;width:24px;height:24px;line-height:24px;border-radius:6px;color:#fff;font-style:normal;
           font-size:14px;text-align:center;margin-right:10px;vertical-align:2px}
  th.tot,td.tot{width:${ANCHO_TOT}px;background:#fafafa;border-left:2px solid #e4e4e7}
  td.cur,th.cur{background:#fff7ed}
  thead th.cur{color:#ea580c}
  tbody tr{border-bottom:1px solid #f4f4f5}
  tr.cero th,tr.cero td{color:#c4c4c8;font-weight:600}
  tr.cero th.nom i{opacity:.45}
  tr.sub th,tr.sub td{background:#f4f4f5;color:#18181b;font-weight:800}
  tr.sub.fuerte th,tr.sub.fuerte td{background:#fef3c7}
  .pie{height:118px;display:flex;gap:18px}
  .dato{flex:1;background:#fff;border-radius:22px;padding:20px 26px}
  .dato b{display:block;font-size:44px;font-weight:800;line-height:1}
  .dato b i{font-style:normal;font-size:25px;color:#a1a1aa}
  .dato span{display:block;font-size:20px;color:#71717a;font-weight:600;margin-top:8px}
</style></head>
<body>
  <div class="top">
    <div class="marca">SUM GLP<i></i><small>Producción · ${esc_(fechaLarga_(r.fecha))}</small></div>
    <div class="corte"><span>${r.esUltimo ? "Cierre" : "Corte"}</span><b>${esc_(r.hora)}</b></div>
  </div>

  ${r.mostrarMeta ? `<div class="kpis">
    <div class="card">
      <div class="lbl">Conversión bruta</div>
      <div class="big">${r.bruta}${r.meta ? `<i>/ ${r.meta}</i>` : ""}</div>
      <div class="ver">${r.meta
        ? `${signo_(delta)} <span>vs. ${r.esperado} esperados a esta hora</span>`
        : `<span>sin meta este día</span>`}</div>
      ${r.meta ? `<div class="track"><i style="width:${pct.toFixed(1)}%"></i>${pctEsp < 100 ? `<u style="left:${pctEsp.toFixed(1)}%"></u>` : ""}</div>` : ""}
    </div>
    <div class="card cal">
      <div class="lbl">Con control de calidad</div>
      <div class="big">${r.final}</div>
      <div class="ver">${r.bruta && r.final <= r.bruta
        ? `${pctCal}% <span>de la bruta</span>`
        // Calidad también cierra carros convertidos ayer: puede pasar a la bruta.
        : `<span>carros que pasaron calidad</span>`}</div>
    </div>
  </div>` : ""}

  ${conc}
  ${tablaConv}
  ${tablaApoyo}
  ${mes || pres ? `<div class="pie">${mes}${pres}</div>` : ""}
</body></html>`;
}
