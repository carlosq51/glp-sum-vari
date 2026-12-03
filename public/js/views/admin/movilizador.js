// =========================
// public/js/views/admin/movilizador.js
// Admin → Movilizador (solo ADMIN):
//   · Días de la Lista del día: ocultar / mostrar un día entero al
//     movilizador (p. ej. carros que llegaron sin kit de conversión).
//   · Carros de días ocultos que el movilizador escaneó: dónde y cuándo
//     (el celular manda el GPS por detrás, sin avisarle).
//   · Escaneos por día y por persona, para ver la productividad.
// Servidor: routes/movilizador.js (/api/admin/movilizador*). Tablas: 018.
// =========================

import { getEmail } from "../../core/auth.js";
import { escapeHtml as esc } from "../../core/format.js";
import { icon } from "../../core/icons.js";

const RANGOS = [7, 14, 30];
let dias_ = 14;
let datos_ = null;

const api_ = async (url, opts = {}) => {
  const r = await fetch(url, {
    ...opts,
    headers: { "Content-Type": "application/json", "x-user-email": getEmail() || "", ...(opts.headers || {}) },
  });
  let j = null;
  try { j = await r.json(); } catch { /* sin cuerpo */ }
  if (!r.ok || !j?.ok) throw new Error(j?.error || `HTTP ${r.status}`);
  return j;
};

const DIAS_SEM = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
/** "2026-12-03" → "jue 03/12" */
function diaTxt_(ymd) {
  const [y, m, d] = String(ymd || "").split("-").map(Number);
  if (!y) return ymd || "—";
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${DIAS_SEM[dow]} ${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}`;
}
const fmtHora_ = iso => iso ? new Intl.DateTimeFormat("es-PE", {
  timeZone: "America/Lima", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
}).format(new Date(iso)).replace(",", "") : "";
const soloHora_ = iso => iso ? new Intl.DateTimeFormat("es-PE", {
  timeZone: "America/Lima", hour: "2-digit", minute: "2-digit", hour12: false,
}).format(new Date(iso)) : "";

// ── Días de la lista ─────────────────────────────────────────────────────
function diasHtml_(d) {
  if (!d.listaDias.length) return `<div class="adminEmpty">La lista del día está vacía.</div>`;
  return `
    <div class="adminTableScroll"><table class="adminTable amvTabla">
      <thead><tr><th>Día de pedido</th><th>En lista</th><th>Por traer</th><th>Estado</th><th></th></tr></thead>
      <tbody>${d.listaDias.map(x => `
        <tr class="${x.oculta ? "amvFilaOculta" : ""}">
          <td><b>${esc(diaTxt_(x.fecha))}</b> <span class="amvMuted">${esc(x.fecha)}</span></td>
          <td>${x.total}</td>
          <td>${x.por_traer}</td>
          <td>${x.oculta
            ? `<span class="adminBadge adminBadgeWarn">Oculto</span>
               ${x.motivo ? `<div class="amvMuted">${esc(x.motivo)}</div>` : ""}
               <div class="amvMuted">${esc([x.ocultado_por, fmtHora_(x.ocultado_at)].filter(Boolean).join(" · "))}</div>`
            : `<span class="adminBadge adminBadgeOk">Visible</span>`}</td>
          <td class="adminActionsCell">${x.oculta
            ? `<button type="button" class="adminRowBtn adminRowBtn--wide" data-mostrar="${esc(x.fecha)}">${icon("eye", 14)} Mostrar</button>`
            : `<button type="button" class="adminRowBtn adminRowBtn--wide" data-ocultar="${esc(x.fecha)}">Ocultar</button>`}</td>
        </tr>`).join("")}
      </tbody>
    </table></div>`;
}

// ── Carros ocultos escaneados ────────────────────────────────────────────
function ocultosHtml_(d) {
  const filas = d.ocultosEscaneados;
  if (!filas.length) {
    return `<div class="adminEmpty">Todavía no se escaneó ningún carro de un día oculto.</div>`;
  }
  return `
    <div class="adminTableScroll"><table class="adminTable amvTabla">
      <thead><tr><th>VIN</th><th>Pedido</th><th>Último escaneo</th><th>Dónde</th><th></th></tr></thead>
      <tbody>${filas.map(x => {
        const mapa = x.latitud != null && x.longitud != null
          ? `<a href="https://maps.google.com/?q=${x.latitud},${x.longitud}" target="_blank" rel="noopener">${icon("mapPin", 14)} Ver en mapa</a>
             ${x.precision_metros != null ? `<span class="amvMuted">±${Math.round(x.precision_metros)} m</span>` : ""}`
          : `<span class="amvMuted" title="El celular no tenía permiso de ubicación o no agarró señal">Sin GPS</span>`;
        const estado = x.ingresado ? `<span class="adminBadge adminBadgeOk">Ya ingresó</span>`
          : !x.sigue_oculto ? `<span class="adminBadge adminBadgeMuted">Ya visible</span>` : "";
        return `
        <tr>
          <td><code>${esc(x.vin)}</code></td>
          <td>${esc(diaTxt_(x.fecha_lista))}</td>
          <td>${esc(fmtHora_(x.escaneado_at))}<div class="amvMuted">${esc(x.escaneado_por || "—")}${x.veces > 1 ? ` · ${x.veces} veces` : ""}</div></td>
          <td>${mapa}</td>
          <td>${estado}</td>
        </tr>`;
      }).join("")}
      </tbody>
    </table></div>`;
}

// ── Productividad ────────────────────────────────────────────────────────
function prodHtml_(d) {
  const filas = d.productividad;
  if (!filas.length) return `<div class="adminEmpty">Sin escaneos en los últimos ${d.dias} días.</div>`;
  const TIPO = { LISTA: "Lista", INGRESO: "Ingreso", SALIDA: "Salida" };
  return `
    <div class="adminTableScroll"><table class="adminTable amvTabla">
      <thead><tr><th>Día</th><th>Movilizador</th><th title="Carros distintos">Carros</th><th title="Lecturas totales, contando repetidas">Escaneos</th><th>Desde qué pantalla</th><th>Horario</th></tr></thead>
      <tbody>${filas.map(p => `
        <tr>
          <td><b>${esc(diaTxt_(p.dia))}</b></td>
          <td>${esc(p.por)}</td>
          <td><b class="amvNum">${p.vins}</b></td>
          <td>${p.escaneos}${p.ocultos ? ` <span class="amvMuted">(${p.ocultos} ocultos)</span>` : ""}</td>
          <td class="amvMuted">${Object.entries(p.tipos).map(([t, n]) => `${esc(TIPO[t] || t)} ${n}`).join(" · ")}</td>
          <td class="amvMuted">${esc(soloHora_(p.primero))}–${esc(soloHora_(p.ultimo))}</td>
        </tr>`).join("")}
      </tbody>
    </table></div>`;
}

function seccion_(titulo, sub, cuerpo) {
  return `
    <section class="amvSec">
      <h4 class="amvSecTit">${esc(titulo)}</h4>
      <p class="amvSecSub">${esc(sub)}</p>
      ${cuerpo}
    </section>`;
}

function pintar_(host) {
  const d = datos_;
  const cuerpo = host.querySelector(".amvCuerpo");
  if (!d) return;
  cuerpo.innerHTML = `
    ${d.tablaFalta ? `<div class="amvAviso"><b>Falta la tabla en la base.</b> ${esc(d.tablaFalta)}</div>` : ""}
    ${seccion_("Lista del día", "Ocultar un día lo saca de la Lista del movilizador. No se borra nada: al mostrarlo vuelve.", diasHtml_(d))}
    ${seccion_("Carros ocultos escaneados", "Si el movilizador escanea un carro de un día oculto, su celular guarda dónde estaba. Él no ve nada.", ocultosHtml_(d))}
    ${seccion_("Escaneos por día", "Cada VIN leído con la cámara en la vista Movilizador. Solo lo ves tú (ADMIN).", prodHtml_(d))}`;
}

async function cargar_(host) {
  const cuerpo = host.querySelector(".amvCuerpo");
  if (!datos_) cuerpo.innerHTML = `<div class="adminEmpty">Cargando…</div>`;
  try {
    datos_ = await api_(`/api/admin/movilizador?dias=${dias_}`);
    pintar_(host);
  } catch (e) {
    cuerpo.innerHTML = `<div class="amvAviso">${esc(e.message || e)}</div>`;
  }
}

async function cambiarOculta_(host, fecha, ocultar, btn) {
  let motivo = "";
  if (ocultar) {
    const r = window.prompt(`¿Ocultar al movilizador los carros pedidos el ${diaTxt_(fecha)}?\n\nMotivo (opcional):`, "Sin kit de conversión");
    if (r === null) return;
    motivo = r;
  }
  if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
  try {
    await api_("/api/admin/movilizador/ocultar", { method: "POST", body: JSON.stringify({ fecha, ocultar, motivo }) });
    await cargar_(host);
  } catch (e) {
    window.alert(e.message || e);
    if (btn) btn.disabled = false;
    await cargar_(host);
  }
}

export async function renderMovilizadorTab(wrap) {
  wrap.innerHTML = `
    <div class="amv">
      <div class="calStBarra">
        <div class="calStRangos" role="tablist">
          ${RANGOS.map(n => `<button type="button" class="calStRango${n === dias_ ? " is-on" : ""}" data-dias="${n}">${n} días</button>`).join("")}
        </div>
        <button type="button" class="adminBtnGhost amvRecargar">${icon("refresh", 14)} Actualizar</button>
      </div>
      <div class="amvCuerpo"></div>
    </div>`;
  const host = wrap.querySelector(".amv");
  host.addEventListener("click", e => {
    const r = e.target.closest("[data-dias]");
    if (r) {
      dias_ = Number(r.dataset.dias);
      host.querySelectorAll("[data-dias]").forEach(b => b.classList.toggle("is-on", b === r));
      cargar_(host);
      return;
    }
    if (e.target.closest(".amvRecargar")) { cargar_(host); return; }
    const o = e.target.closest("[data-ocultar]");
    if (o) { cambiarOculta_(host, o.dataset.ocultar, true, o); return; }
    const m = e.target.closest("[data-mostrar]");
    if (m) cambiarOculta_(host, m.dataset.mostrar, false, m);
  });
  await cargar_(host);
}
