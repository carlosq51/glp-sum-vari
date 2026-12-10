// =========================
// lib/wsp-produccion.js
// El mensaje de producción de cada corte, para el grupo de WhatsApp.
//
// En el taller se hace un corte cada hora y alguien escribía la producción a
// mano en el grupo. Ahora, a cada hora de la lista (Admin → Configuración →
// Mensaje de producción), el servidor arma una tarjeta con lo que dice el LIVE
// y la deja en cola; el agente de WhatsApp de la laptop la convierte en
// imagen y la manda (whatsapp/produccion.mjs).
//
// Aquí solo lo puro: qué horas tocan hoy, qué números lleva un corte, el HTML
// de la tarjeta y el texto que va debajo. Los datos y el horario están en
// routes/whatsapp-produccion.js.
//
// Las horas:
//   WSP_PROD_HORAS       la lista de siempre ("08:00,09:00,…,16:00,16:30")
//   WSP_PROD_HOY_FECHA   + WSP_PROD_HOY_HORAS: otra lista, SOLO para esa
//                        jornada (el día que hay horas extra). Al día
//                        siguiente vuelve sola la de siempre.
// El domingo no sale nada; el sábado, nada después de SABADO_FIN_TURNO (y esa
// hora siempre sale, que es el cierre del sábado).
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
    const fin = leerHoras_(cfg.SABADO_FIN_TURNO)[0];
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

/**
 * Los números de un corte, a partir del payload del LIVE de esa jornada.
 * Solo cuenta lo cerrado ANTES de la hora del corte, así que sirve igual para
 * el corte de ahora que para rehacer uno de ayer.
 */
export function resumenCorte_({ live, cfg, hora, horas }) {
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

  // Cada tramo va de un corte al siguiente. El primero arranca con la jornada
  // (lo cerrado de madrugada cuenta en él), pero se rotula desde el turno.
  const lista = (horas || []).filter(h => minutoJornada_(h, ini) <= corteMin);
  if (!lista.includes(hora)) lista.push(hora);
  const tramos = [];
  let prev = ini;
  for (const h of lista) {
    const fin = minutoJornada_(h, ini);
    if (fin <= prev) continue;
    const rotulo = Math.max(prev, Math.min(desdeMeta, fin - 60));
    tramos.push({
      desde: minAHhmm_(rotulo), hasta: h,
      bruta: entre_(conv, prev, fin),
      final: entre_(cal, prev, fin),
      acum: hasta_(conv, fin),
      esperado: Math.round(esperadoEn_(fin)),
    });
    prev = fin;
  }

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
  } : null;

  const ultimo = tramos[tramos.length - 1] || null;
  const esUltimo = lista.length && hora === (horas || [])[horas.length - 1];
  const proy = live?.proyeccion?.total?.esperado;

  return {
    fecha: live?.fecha || "",
    hora,
    meta,
    metaHasta: mv?.hasta || cfg.PROYECCION_FIN_TURNO || "16:30",
    metaExtendida: !!mv?.extendida,
    bruta, final, esperado,
    tramos,
    ultimo,
    mes,
    presentes: live?.asistenciaConv?.marcaron ?? null,
    plantilla: live?.asistenciaConv?.plantilla ?? null,
    // La proyección habla del cierre del día: en el último corte ya no hay
    // nada que proyectar, está el dato.
    proyeccion: !esUltimo && Number.isFinite(proy) ? Math.round(proy) : null,
    esUltimo: !!esUltimo,
  };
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
    "",
    `🚗 Bruta: *${r.bruta}*${r.meta ? ` de ${r.meta}` : ""}${r.meta ? ` · esperado ${r.esperado} (${signo_(delta)})` : ""}`,
    `✅ Con calidad: *${r.final}*`,
  ];
  if (r.ultimo) lineas.push(`⏱ ${r.ultimo.desde}–${r.ultimo.hasta}: ${r.ultimo.bruta} carro${r.ultimo.bruta === 1 ? "" : "s"}`);
  if (r.proyeccion != null) lineas.push(`🔮 Proyección del día: ~${r.proyeccion}`);
  return lineas.join("\n");
}

const esc_ = (s) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export const TARJETA_ANCHO = 1080;
export const TARJETA_ALTO = 1350;

/**
 * La tarjeta, como página HTML de 1080×1350 (4:5, lo que WhatsApp muestra sin
 * recortar). Sin nada externo: la laptop la abre desde un archivo local con
 * Chrome sin ventana y saca la captura.
 */
export function tarjetaHTML_(r) {
  const delta = r.bruta - r.esperado;
  const tono = !r.meta ? "#64748b" : delta >= 0 ? "#15803d" : delta >= -Math.max(1, r.meta * 0.1) ? "#b45309" : "#b91c1c";
  const pct = r.meta > 0 ? Math.min(100, (r.bruta / r.meta) * 100) : 0;
  const pctEsp = r.meta > 0 ? Math.min(100, (r.esperado / r.meta) * 100) : 0;
  const pctCal = r.bruta > 0 ? Math.round((r.final / r.bruta) * 100) : 0;

  // Barras por tramo, lado a lado: carros brutos y carros con calidad, cada
  // una con su número encima (superpuestas, la de calidad tapaba a la otra).
  const n = r.tramos.length || 1;
  const maxBar = Math.max(1, ...r.tramos.map(t => Math.max(t.bruta, t.final)));
  const ALTO_BARRAS = 330;
  const barra_ = (cls, v) => `
    <div class="barra ${cls}">
      <div class="num">${v > 0 ? v : "·"}</div>
      <div class="rel" style="height:${v > 0 ? Math.max(6, Math.round((v / maxBar) * ALTO_BARRAS)) : 0}px"></div>
    </div>`;
  const barras = r.tramos.map((t, i) => {
    const ult = i === r.tramos.length - 1;
    return `
      <div class="col${ult ? " ult" : ""}">
        <div class="pila" style="height:${ALTO_BARRAS + 40}px">${barra_("b", t.bruta)}${barra_("f", t.final)}</div>
        <div class="eje">${esc_(t.hasta)}</div>
        <div class="acum">${t.acum}<span>/${t.esperado}</span></div>
      </div>`;
  }).join("");

  const mes = r.mes ? (() => {
    const d = r.mes.conv - r.mes.esperado;
    return `<div class="dato"><b>${r.mes.parcial ? "≥" : ""}${r.mes.conv}<i>/${r.mes.meta}</i></b><span>en el mes · ${signo_(d)} vs. lo esperado</span></div>`;
  })() : "";
  const pres = r.presentes != null
    ? `<div class="dato"><b>${r.presentes}${r.plantilla ? `<i>/${r.plantilla}</i>` : ""}</b><span>técnicos marcaron</span></div>` : "";
  const proy = r.proyeccion != null
    ? `<div class="dato"><b>~${r.proyeccion}</b><span>proyección del día</span></div>` : "";

  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:${TARJETA_ANCHO}px;height:${TARJETA_ALTO}px;overflow:hidden}
  body{font-family:"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;background:#f4f4f5;color:#18181b;
       padding:56px 60px;display:flex;flex-direction:column;gap:30px}
  .top{display:flex;justify-content:space-between;align-items:flex-end}
  .marca{font-size:30px;font-weight:800;letter-spacing:.5px;color:#27272a}
  .marca i{display:inline-block;width:14px;height:14px;border-radius:50%;background:#f59e0b;margin-left:4px}
  .marca small{display:block;font-size:22px;font-weight:600;color:#71717a;letter-spacing:0;margin-top:4px}
  .corte{text-align:right}
  .corte b{display:block;font-size:64px;line-height:1;font-weight:800}
  .corte span{font-size:22px;color:#71717a;font-weight:600}
  .card{background:#fff;border-radius:28px;padding:34px 40px;box-shadow:0 1px 0 #e4e4e7}
  .kpis{display:grid;grid-template-columns:1.35fr 1fr;gap:24px}
  .lbl{font-size:22px;font-weight:700;color:#52525b;text-transform:uppercase;letter-spacing:1px}
  .big{font-size:132px;font-weight:800;line-height:1;margin-top:12px}
  .big i{font-style:normal;font-size:52px;color:#a1a1aa;font-weight:700;margin-left:6px}
  .ver{font-size:26px;font-weight:700;margin-top:14px;color:${tono}}
  .ver span{color:#71717a;font-weight:600}
  .track{position:relative;height:18px;border-radius:9px;background:#e4e4e7;margin-top:22px;overflow:visible}
  .track>i{position:absolute;left:0;top:0;bottom:0;border-radius:9px;background:${tono}}
  .track>u{position:absolute;top:-8px;bottom:-8px;width:4px;border-radius:2px;background:#18181b}
  .cal .big{color:#0f766e}
  .cal .ver{color:#0f766e}
  .graf{flex:1;display:flex;flex-direction:column}
  .graf .lbl{display:flex;justify-content:space-between}
  .graf .lbl em{font-style:normal;text-transform:none;letter-spacing:0;font-weight:600;color:#71717a;font-size:20px}
  .ley{display:flex;gap:22px}
  .ley span{display:inline-flex;align-items:center;gap:8px}
  .ley span::before{content:"";width:16px;height:16px;border-radius:4px;background:var(--c)}
  .barras{flex:1;display:flex;align-items:flex-end;gap:${n > 12 ? 8 : 14}px;margin-top:20px}
  .col{flex:1;display:flex;flex-direction:column;align-items:center;min-width:0}
  .pila{width:100%;display:flex;align-items:flex-end;justify-content:center;gap:4px}
  .barra{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;min-width:0}
  .barra .num{font-size:${n > 12 ? 19 : 25}px;font-weight:800;margin-bottom:6px;line-height:1}
  .barra.f .num{color:#0f766e}
  .barra .rel{width:100%;border-radius:8px 8px 3px 3px}
  .barra.b .rel{background:#fbbf24}
  .barra.f .rel{background:#0f766e}
  .ult .barra.b .rel{background:#f59e0b}
  .ult .eje{color:#18181b}
  .eje{font-size:${n > 12 ? 17 : 21}px;font-weight:700;color:#52525b;margin-top:12px;white-space:nowrap}
  .acum{font-size:${n > 12 ? 17 : 20}px;font-weight:700;color:#18181b;margin-top:4px}
  .acum span{color:#a1a1aa;font-weight:600}
  .pie{display:flex;gap:18px}
  .dato{flex:1;background:#fff;border-radius:22px;padding:22px 26px}
  .dato b{display:block;font-size:46px;font-weight:800;line-height:1}
  .dato b i{font-style:normal;font-size:26px;color:#a1a1aa}
  .dato span{display:block;font-size:20px;color:#71717a;font-weight:600;margin-top:8px}
</style></head>
<body>
  <div class="top">
    <div class="marca">SUM GLP<i></i><small>Producción · ${esc_(fechaLarga_(r.fecha))}</small></div>
    <div class="corte"><span>${r.esUltimo ? "Cierre" : "Corte"}</span><b>${esc_(r.hora)}</b></div>
  </div>

  <div class="kpis">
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
  </div>

  <div class="card graf">
    <div class="lbl"><span>Carros por corte</span>
      <em class="ley"><span style="--c:#fbbf24">bruta</span><span style="--c:#0f766e">con calidad</span><span style="--c:transparent">acum./esperado</span></em></div>
    <div class="barras">${barras || `<div class="lbl" style="margin:auto">Sin cortes todavía</div>`}</div>
  </div>

  ${mes || pres || proy ? `<div class="pie">${mes}${pres}${proy}</div>` : ""}
</body></html>`;
}
