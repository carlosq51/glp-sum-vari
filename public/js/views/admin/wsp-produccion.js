// =========================
// public/js/views/admin/wsp-produccion.js
// Admin → Configuración → Mensaje de producción por WhatsApp.
//
// A cada hora de la lista el servidor manda al grupo la tarjeta del corte
// (routes/whatsapp-produccion.js). Aquí se elige el grupo, las horas de
// siempre y, el día que hay horas extra, otra lista SOLO PARA HOY (al día
// siguiente vuelve sola la de siempre). Con vista previa de cualquier corte y
// un botón para mandar el de ahora.
// =========================

import { getEmail } from "../../core/core.js";
import { escapeHtml as esc } from "../../core/format.js";

const $ = (id) => document.getElementById(id);
const api_ = (url, opts = {}) => fetch(url, {
  ...opts,
  headers: { ...(opts.headers || {}), "x-user-email": getEmail() || "" },
}).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || `Error ${r.status}`);
  return j;
});

/** La jornada de ahora en Lima (cambia a las LIVE_JORNADA_INICIO, no a medianoche). */
function jornadaHoy_(cfg) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(cfg.LIVE_JORNADA_INICIO || "05:00"));
  const min = m ? Number(m[1]) * 60 + Number(m[2]) : 300;
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Lima" }).format(new Date(Date.now() - min * 60_000));
}

function ayer_(ymd) {
  const [a, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * Donde termina cada corte del LIVE, en el orden del día: "10:30", "13:00",
 * "16:30", "19:30", "23:00", "01:00". Manda la etiqueta ("23:00–01:00" se
 * anuncia hasta la 01:00 aunque recoja hasta las 02:00).
 */
function finesDeCorte_(cfg) {
  return String(cfg.WSP_PROD_TRAMOS || cfg.LIVE_CORTES || "").split(",").map((item) => {
    const [rango, etiqueta] = item.split("|").map(x => String(x || "").trim());
    const fin = (etiqueta && /[-–]s*(d{1,2}:d{2})$/.exec(etiqueta)) || /[-–]s*(d{1,2}:d{2})$/.exec(rango || "");
    return fin ? fin[1].padStart(5, "0") : null;
  }).filter(Boolean);
}

export function wspProduccionHTML_(cfg) {
  const hoy = jornadaHoy_(cfg);
  const base = horas_(cfg.WSP_PROD_HORAS);
  const extra = finesDeCorte_(cfg).filter(h => !base.includes(h) && base.length && aLin_(h) > aLin_(base[base.length - 1]));
  const mostrarMeta = String(cfg.WSP_PROD_MOSTRAR_META ?? "0") === "1";
  const hoyPropias = String(cfg.WSP_PROD_HOY_FECHA || "") === hoy ? String(cfg.WSP_PROD_HOY_HORAS || "") : "";
  return `
  <div class="adminConfigSection">
    <h4 class="adminConfigTitle">Mensaje de producción por WhatsApp</h4>
    <p class="small muted">
      Al cerrar cada corte sale al grupo una <strong>imagen con la producción</strong>: la tabla de
      mitades por técnico y corte (como en el LIVE), ramales, aprobados QC y una lectura automática.
      La manda el agente de WhatsApp de la laptop de la oficina. Sin grupo no se manda nada.
      El domingo no sale; el sábado, solo hasta el fin de turno del sábado.
    </p>

    <label class="adminLabel" style="margin-top:8px;">
      Grupo de WhatsApp (el nombre tal cual sale en WhatsApp)
      <input id="cfgWspProdGrupo" type="text" value="${esc(cfg.WSP_PROD_GRUPO || "")}" placeholder="Ej. SUM GLP PRODUCCIÓN">
    </label>

    <label class="adminLabel" style="margin-top:10px;">
      Cortes de siempre: hora de envío (separadas por coma)
      <input id="cfgWspProdHoras" type="text" value="${esc(cfg.WSP_PROD_HORAS || "")}" placeholder="10:30, 13:00, 16:30">
    </label>

    <label class="adminLabel" style="margin-top:10px;">
      Solo hoy (${esc(hoy)}) — horas extra: la lista completa del día; vacío = la de siempre
      <input id="cfgWspProdHoy" type="text" value="${esc(hoyPropias)}" placeholder="10:30, 13:00, 16:30, 19:30">
    </label>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
      <button id="btnWspProdHoyExtra" type="button" class="adminBtnGhost" title="Copia los cortes de siempre y agrega los de la noche hasta el que elijas">
        + Horas extra hasta el corte de…
      </button>
      <select id="cfgWspProdHasta">${extra.map(h => `<option value="${esc(h)}">${esc(h)}</option>`).join("")}</select>
    </div>

    <label class="adminCheckLabel" style="margin-top:12px;">
      <input id="cfgWspProdMeta" type="checkbox" ${mostrarMeta ? "checked" : ""}>
      Mostrar en el grupo la meta, lo esperado a esa hora, la proyección y el mes contra la meta
    </label>

    <div style="margin-top:14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
      <button id="btnSaveWspProd" type="button" class="adminBtnOk">Guardar</button>
      <button id="btnWspProdEnviar" type="button" class="adminBtnGhost">📤 Mandar el corte de ahora</button>
      <span id="cfgWspProdMsg" class="small muted"></span>
    </div>

    <div style="margin-top:16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <span class="small"><strong>Vista previa</strong></span>
      <input id="cfgWspProdVerFecha" type="date" value="${esc(ayer_(hoy))}" max="${esc(hoy)}">
      <input id="cfgWspProdVerHora" type="time" value="16:30" style="width:120px;">
      <button id="btnWspProdVer" type="button" class="adminBtnGhost">👁 Ver</button>
    </div>
    <div id="cfgWspProdVista" style="margin-top:10px;"></div>
  </div>`;
}

const aLin_ = (h) => { const [a, b] = h.split(":").map(Number); const m = a * 60 + b; return m < 300 ? m + 1440 : m; };
const horas_ = (txt) => String(txt || "").split(/[\s,;]+/).map(s => s.trim()).filter(s => /^\d{1,2}:\d{2}$/.test(s))
  .map(s => s.padStart(5, "0"));
export function bindWspProduccion_(cfg) {
  const hoy = jornadaHoy_(cfg);
  const msg_ = (t, err = false) => {
    const el = $("cfgWspProdMsg");
    if (el) { el.textContent = t; el.style.color = err ? "var(--danger)" : t.startsWith("✔") ? "var(--ok)" : ""; }
  };

  // "Horas extra hasta el corte de 23:00": los cortes de siempre + los de la
  // noche hasta ese (19:30, 23:00).
  $("btnWspProdHoyExtra")?.addEventListener("click", () => {
    const base = horas_($("cfgWspProdHoras")?.value);
    const hasta = $("cfgWspProdHasta")?.value || "";
    if (!base.length || !hasta) return;
    const ult = aLin_(base[base.length - 1]);
    const extra = finesDeCorte_(cfg).filter(h => aLin_(h) > ult && aLin_(h) <= aLin_(hasta));
    $("cfgWspProdHoy").value = [...base, ...extra].join(", ");
    msg_("Revisa la lista y pulsa Guardar.");
  });

  $("btnSaveWspProd")?.addEventListener("click", async () => {
    const btn = $("btnSaveWspProd");
    const grupo = ($("cfgWspProdGrupo")?.value || "").trim();
    const horas = horas_($("cfgWspProdHoras")?.value);
    const hoyHoras = horas_($("cfgWspProdHoy")?.value);
    if (!horas.length) return msg_("Pon al menos una hora en la lista de siempre.", true);
    btn.disabled = true;
    msg_("Guardando…");
    try {
      await api_("/api/admin/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configs: [
            { key: "WSP_PROD_GRUPO", value: grupo },
            { key: "WSP_PROD_HORAS", value: horas.join(",") },
            { key: "WSP_PROD_HOY_FECHA", value: hoyHoras.length ? hoy : "" },
            { key: "WSP_PROD_HOY_HORAS", value: hoyHoras.join(",") },
            { key: "WSP_PROD_MOSTRAR_META", value: $("cfgWspProdMeta")?.checked ? "1" : "0" },
          ],
        }),
      });
      $("cfgWspProdHoras").value = horas.join(", ");
      $("cfgWspProdHoy").value = hoyHoras.join(", ");
      msg_(grupo ? "✔ Guardado" : "✔ Guardado · sin grupo no se manda nada");
    } catch (e) {
      msg_(`Error: ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  $("btnWspProdEnviar")?.addEventListener("click", async () => {
    if (!confirm("¿Mandar ahora al grupo la producción de este momento?")) return;
    const btn = $("btnWspProdEnviar");
    btn.disabled = true;
    msg_("Encolando…");
    try {
      await api_("/api/whatsapp/produccion/enviar", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      msg_("✔ En cola: sale en cuanto la laptop la tome");
    } catch (e) {
      msg_(`Error: ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // La tarjeta va en un iframe con srcdoc: el service worker se come las
  // navegaciones a rutas de la API (ver memoria hoja-cc-calidad).
  $("btnWspProdVer")?.addEventListener("click", async () => {
    const box = $("cfgWspProdVista");
    const btn = $("btnWspProdVer");
    const fecha = $("cfgWspProdVerFecha")?.value || "";
    const hora = $("cfgWspProdVerHora")?.value || "";
    btn.disabled = true;
    box.innerHTML = `<div class="small muted">Armando la tarjeta…</div>`;
    try {
      const j = await api_(`/api/whatsapp/produccion/vista?fecha=${encodeURIComponent(fecha)}&hora=${encodeURIComponent(hora)}`);
      const escala = Math.min(1, (box.clientWidth || 360) / j.ancho);
      box.innerHTML = `
        <div class="small muted" style="margin-bottom:6px;">Cortes de ese día: ${esc(j.horas.join(", ") || "ninguno")}${j.propias ? " (lista de solo hoy)" : ""}</div>
        <div style="width:${Math.round(j.ancho * escala)}px;height:${Math.round(j.alto * escala)}px;overflow:hidden;border-radius:12px;border:1px solid var(--line, #ddd);">
          <iframe title="Tarjeta de producción" style="width:${j.ancho}px;height:${j.alto}px;border:0;transform:scale(${escala});transform-origin:0 0;"></iframe>
        </div>
        <pre class="small" style="white-space:pre-wrap;margin-top:8px;">${esc(j.texto)}</pre>`;
      box.querySelector("iframe").srcdoc = j.html;
    } catch (e) {
      box.innerHTML = `<div class="small" style="color:var(--danger);">Error: ${esc(e.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });
}
