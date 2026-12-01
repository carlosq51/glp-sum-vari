// =========================
// public/js/views/admin/simax.js
// Admin → Robot SIMAX: mandar la lista de VIN al robot de la laptop, ver
// cómo va la ejecución y leer el reporte (qué se registró en SIMAX, en qué
// ubicación y con qué fecha, y qué no y por qué).
//
// El robot es carlosq51/simax-robot (PowerShell + OCR sobre SIMAX por
// Escritorio Remoto). Habla con el servidor por Agente-App.ps1; el servidor
// es routes/simax.js. La lista se lee con lib/simax-lista.js, el mismo
// código que la valida en el servidor.
// =========================

import { getEmail } from "../../core/auth.js";
import { escapeHtml as esc } from "../../core/format.js";
import { icon } from "../../core/icons.js";
import { exportXls_ } from "../../core/xls.js";
import { leerXlsx_ } from "../../core/xlsx-leer.js";
import {
  leerListaSimax_, normalizarFechaSimax_, estadoSimax_, colSimax_, resumirReporteSimax_, SIMAX_MAX_VIN,
} from "../../../../lib/simax-lista.js";

const TIPO_TXT = { GRUPOS: "Por grupos", UNO: "Uno por uno" };
const MODO_TXT = { PRUEBA: "Prueba", REAL: "Real" };
const ESTADO_EJ = {
  PENDIENTE: { txt: "Esperando a la laptop", tono: "info" },
  EN_CURSO:  { txt: "Corriendo", tono: "info" },
  TERMINADA: { txt: "Terminada", tono: "ok" },
  DETENIDA:  { txt: "Detenida", tono: "warn" },
  CANCELADA: { txt: "Cancelada", tono: "muted" },
  ERROR:     { txt: "Error", tono: "bad" },
};
const AYUDA = {
  GRUPOS: "Una pasada por ubicación de origen (Arribo, AASA, Revoshop, PDI): marca todos los VIN de esa ubicación y los mueve juntos. Es lo más rápido.",
  UNO: "Consulta y mueve cada VIN por separado. Más lento (~5 s por VIN), útil para pocos carros o para repasar los que quedaron.",
  PRUEBA: "No guarda nada en SIMAX: llena la ventana Mantenimiento de Ubicaciones y la deja abierta en la laptop para revisarla. Hay que cerrarla allí SIN guardar.",
  REAL: "Registra los movimientos en SIMAX. Si se detiene, al mandar la misma lista otra vez continúa donde quedó.",
};
const MAX_FILAS_TABLA = 400;

const st = {
  datos: null,          // /api/simax/estado
  tipo: "GRUPOS",
  modo: "PRUEBA",
  leida: null,          // resultado de leerListaSimax_
  vinPrueba: "",
  max: "",
  enviando: false,
  vistaAbiertaId: null, // para avisar cuando termina la que se estaba mirando
  recienTerminada: null,
  detalle: null,        // ejecución abierta en el reporte
  hoja: "Reporte",
  filtro: "",
  busca: "",
  timer: null,
  seq: 0,
};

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

const fmtHora_ = (iso) => iso ? new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso)).replace(",", "") : "";
const soloHora_ = (iso) => iso ? new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(iso)) : "";
function dur_(seg) {
  if (seg == null || !Number.isFinite(seg)) return "";
  seg = Math.max(0, Math.round(seg));
  if (seg < 60) return `${seg} s`;
  const m = Math.floor(seg / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}
const durEntre_ = (a, b) => (a ? dur_(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000) : "");
const pill_ = (txt, tono) => `<span class="smxPill" data-tono="${tono}">${esc(txt)}</span>`;
const pillEstadoEj_ = (e) => { const x = ESTADO_EJ[e] || { txt: e, tono: "muted" }; return pill_(x.txt, x.tono); };
const tipoModo_ = (e) => `${TIPO_TXT[e.tipo] || e.tipo} · ${MODO_TXT[e.modo] || e.modo}`;

// ── Laptop ──────────────────────────────────────────────────────────────
function laptop_(a) {
  if (!a) return "";
  const txt = a.enLinea
    ? `Laptop en línea${a.equipo ? ` · ${esc(a.equipo)}` : ""}${a.ocupado ? " · robot corriendo" : ""}`
    : a.vistoHaceS != null ? `Laptop sin señal hace ${dur_(a.vistoHaceS)}` : "La laptop nunca se conectó";
  const ver = a.commit ? ` <code title="versión del robot en la laptop">${esc(a.commit)}</code>` : "";
  return `<span class="smxLaptop" data-tono="${a.enLinea ? "ok" : "muted"}"><i></i>${txt}${ver}</span>`;
}

function avisoLaptop_(d) {
  const a = d?.agente;
  const partes = [];
  if (d?.tablaFalta) partes.push(`<b>Falta la tabla en la base.</b> ${esc(d.tablaFalta)}`);
  if (a?.rechazo) partes.push(`<b>La app rechazó a la laptop</b> hace ${dur_(a.rechazo.haceS)} (${esc(a.rechazo.email || "sin correo")}): ${esc(a.rechazo.error)}. Revisa el correo en config.local.json de la laptop: debe ser de un ADMIN o SUPERVISOR.`);
  else if (a && !a.enLinea && a.vistoHaceS == null) {
    partes.push(`<b>Para conectar la laptop:</b> en la carpeta del robot, agrega a <code>config.local.json</code> <code>"app": { "email": "tu-correo-admin" }</code> y ejecuta <code>INSTALAR-AGENTE.bat</code>. El agente queda corriendo oculto y arranca solo con Windows.`);
  }
  return partes.map(p => `<div class="smxAviso">${p}</div>`).join("");
}

// ── Ejecución en curso ──────────────────────────────────────────────────
function vivo_(e, agente) {
  const p = e.progreso || {};
  let estado = ESTADO_EJ[e.estado]?.txt || e.estado, tono = "info";
  if (e.estado === "PENDIENTE") estado = agente?.enLinea ? "Esperando a la laptop (unos segundos)" : "Esperando a la laptop (sin señal)";
  else if (e.deteniendo) { estado = "Deteniendo…"; tono = "warn"; }
  else if (p.estado === "pausado") { estado = "En pausa: alguien movió el mouse en la laptop"; tono = "warn"; }
  else if (p.estado === "error") { estado = "Error"; tono = "bad"; }
  else if (p.estado === "terminado") { estado = "Terminando (escribiendo el reporte)"; tono = "ok"; }

  const pct = p.de ? Math.min(100, Math.round((p.actual || 0) / p.de * 100)) : null;
  const barra = pct != null ? `
    <div class="smxBarraAv" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></div>
    <div class="smxBarraTxt"><span>${esc(p.fase || "")}${p.fase ? " · " : ""}VIN ${p.actual || 0} de ${p.de}${p.encontrados != null ? ` · encontrados ${p.encontrados}` : ""}</span><b>${pct}%</b></div>` : "";

  const origenes = Array.isArray(p.origenes) && p.origenes.length ? `
    <ol class="smxOrigenes">${p.origenes.map((o, i) => {
      const iAct = p.origenes.indexOf(p.origen);
      const k = iAct < 0 ? "" : i < iAct ? "hecho" : i === iAct ? "actual" : "";
      return `<li data-k="${k}">${esc(o)}${k === "actual" && p.pasos ? ` <small>paso ${p.paso || 0} de ${p.pasos}</small>` : ""}</li>`;
    }).join("")}</ol>` : "";

  const datos = [
    e.total_vin ? ["Lista", `${e.total_vin} VIN`] : null,
    p.vin ? ["VIN ahora", `<code>${esc(p.vin)}</code>`] : null,
    !origenes && p.pasos ? ["Paso", `${p.paso || 0} de ${p.pasos}`] : null,
    e.iniciada_at ? ["Lleva", durEntre_(e.iniciada_at)] : ["Enviada", fmtHora_(e.created_at)],
    e.progresoHaceS != null ? ["Último aviso", `hace ${dur_(e.progresoHaceS)}`] : null,
  ].filter(Boolean).map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");

  const evs = (e.eventos || []).slice(-8).reverse()
    .map(x => `<li><time>${soloHora_(x.at)}</time><span>${esc(x.mensaje || x.fase || x.estado)}</span></li>`).join("");

  const btn = e.estado === "PENDIENTE"
    ? `<button type="button" class="adminBtnGhost smxDetener" data-id="${e.id}">Cancelar</button>`
    : `<button type="button" class="smxBtnPeligro smxDetener" data-id="${e.id}" ${e.deteniendo ? "disabled" : ""}>${icon("x", 15)} Detener</button>`;

  return `
    <section class="smxSec smxVivo" data-tono="${tono}">
      <div class="smxVivoHead">
        <span class="smxLatido" data-tono="${tono}"></span>
        <div class="smxVivoTit">
          <h4>${esc(estado)}</h4>
          <div class="small muted">${tipoModo_(e)}${e.origen === "LAPTOP" ? " · arrancado a mano en la laptop" : ""}</div>
        </div>
        ${btn}
      </div>
      ${p.mensaje ? `<p class="smxMensaje">${esc(p.mensaje)}</p>` : ""}
      ${barra}
      ${origenes}
      <dl class="smxDatos">${datos}</dl>
      ${e.modo === "PRUEBA" ? `<p class="smxNota">${esc(AYUDA.PRUEBA)}</p>` : ""}
      ${evs ? `<details class="smxEventos" open><summary>Lo que pasó</summary><ol>${evs}</ol></details>` : ""}
    </section>`;
}

function recien_(e) {
  const r = e.resumen || {};
  const cuentas = r.total ? `${r.registrados || 0} de ${r.total} registrados${r.noRegistrados ? ` · ${r.noRegistrados} sin registrar` : ""}${r.incompletos ? ` · ${r.incompletos} incompletos` : ""}` : "";
  const tono = ESTADO_EJ[e.estado]?.tono || "muted";
  return `
    <section class="smxSec smxRecien" data-tono="${tono}">
      <div>
        <h4>${e.estado === "TERMINADA" ? "Terminó" : ESTADO_EJ[e.estado]?.txt || e.estado} · ${tipoModo_(e)}</h4>
        <div class="small muted">${esc(cuentas || e.error || "")}</div>
      </div>
      <button type="button" class="adminBtnOk smxVer" data-id="${e.id}">Ver reporte ${icon("chevronRight", 15)}</button>
      <button type="button" class="smxCerrarRecien" title="Cerrar" aria-label="Cerrar">${icon("x", 15)}</button>
    </section>`;
}

// ── Nueva ejecución ─────────────────────────────────────────────────────
function seg_(k, opciones, valor) {
  return `<div class="smxSeg" role="radiogroup" data-k="${k}">${opciones.map(([v, t]) =>
    `<button type="button" role="radio" aria-checked="${v === valor}" data-v="${v}" class="${v === valor ? "is-on" : ""}">${t}</button>`).join("")}</div>`;
}

function formulario_() {
  return `
    <section class="smxSec smxNueva">
      <h4>Mandar una lista al robot</h4>
      <div class="smxOpciones">
        <div><span class="smxEtq">Cómo</span>${seg_("tipo", [["GRUPOS", "Por grupos"], ["UNO", "Uno por uno"]], st.tipo)}</div>
        <div><span class="smxEtq">Modo</span>${seg_("modo", [["PRUEBA", "Prueba"], ["REAL", "Real"]], st.modo)}</div>
      </div>
      <p class="smxAyuda"></p>
      <label class="smxEtq" for="smxTexto">Lista: pega desde Excel las columnas VIN, FECHA_ENTRADA y FECHA_SALIDA (con o sin títulos)</label>
      <textarea id="smxTexto" class="smxTexto" rows="7" wrap="off" spellcheck="false" autocomplete="off"
        placeholder="VIN&#9;FECHA_ENTRADA&#9;FECHA_SALIDA&#10;LVTDB11B4VH519044&#9;01/12/2026 08:30&#9;02/12/2026 17:10"></textarea>
      <div class="smxFilaBtns">
        <label class="adminBtnGhost smxArchivo">${icon("download", 15)} Abrir lista.xlsx o CSV<input type="file" accept=".xlsx,.csv,.txt,.tsv" hidden></label>
        <button type="button" class="adminBtnGhost smxLimpiar">Limpiar</button>
      </div>
      <div class="smxPrevia"></div>
      <div class="smxExtra"></div>
      <div class="smxEnviarFila">
        <span class="smxEnviarMsg small"></span>
        <button type="button" class="adminBtnOk smxEnviar">Enviar a la laptop</button>
      </div>
    </section>`;
}

function previa_() {
  const l = st.leida;
  if (!l) return "";
  const n = l.filas.length;
  const sinFecha = l.filas.filter(f => !f.fe || !f.fs).length;
  const lista = (arr, clase) => arr.length ? `<ul class="smxProblemas ${clase}">${arr.slice(0, 12).map(p =>
    `<li><b>Línea ${p.linea}</b>${p.vin ? ` · <code>${esc(p.vin)}</code>` : ""}: ${esc(p.msg)}</li>`).join("")}${arr.length > 12 ? `<li>… y ${arr.length - 12} más</li>` : ""}</ul>` : "";
  const filas = l.filas.slice(0, 8).map(f => `<tr><td class="smxVin">${esc(f.vin)}</td><td>${esc(f.fe || "—")}</td><td>${esc(f.fs || "—")}</td></tr>`).join("");
  return `
    <div class="smxResumenLista">
      ${pill_(`${n} VIN`, n ? "ok" : "muted")}
      ${l.problemas.length ? pill_(`${l.problemas.length} con problema`, "bad") : ""}
      ${sinFecha ? pill_(`${sinFecha} sin fecha`, "warn") : ""}
      ${n > SIMAX_MAX_VIN ? pill_(`máximo ${SIMAX_MAX_VIN}`, "bad") : ""}
    </div>
    ${lista(l.problemas, "is-bad")}
    ${lista(l.avisos, "is-warn")}
    ${n ? `<div class="dataTableScroll"><table class="dataTable smxTabla"><thead><tr><th>VIN</th><th>Entrada a GLP</th><th>Salida de GLP</th></tr></thead>
      <tbody>${filas}</tbody></table></div>${n > 8 ? `<div class="small muted">… y ${n - 8} más</div>` : ""}` : ""}`;
}

function extra_() {
  if (st.tipo !== "UNO") return "";
  if (st.modo === "PRUEBA") {
    const vins = st.leida?.filas.map(f => f.vin) || [];
    if (!vins.includes(st.vinPrueba)) st.vinPrueba = vins[0] || "";
    return `<label class="smxEtq">VIN para la prueba
      <select class="adminInput smxVinPrueba">${vins.map(v => `<option${v === st.vinPrueba ? " selected" : ""}>${esc(v)}</option>`).join("")}</select></label>`;
  }
  return `<label class="smxEtq">Cuántos VIN procesar <small class="muted">(vacío = todos)</small>
    <input type="number" min="1" class="adminInput smxMax" value="${esc(st.max)}" placeholder="todos"></label>`;
}

function motivoNoEnviar_() {
  const a = st.datos?.agente;
  const n = st.leida?.filas.length || 0;
  if (st.datos?.abierta) return "Ya hay una ejecución en curso.";
  if (!n) return "Pega o abre la lista.";
  if (st.leida.problemas.length) return "Corrige las líneas con problema (o bórralas) antes de enviar.";
  if (n > SIMAX_MAX_VIN) return `Como máximo ${SIMAX_MAX_VIN} VIN por envío.`;
  if (!a?.enLinea) return "La laptop no está conectada.";
  if (a.ocupado) return "El robot está corriendo en la laptop.";
  return "";
}

function pintarFormulario_(host) {
  const f = host.querySelector(".smxNueva");
  if (!f) return;
  f.querySelectorAll(".smxSeg").forEach(s => {
    const v = st[s.dataset.k];
    s.querySelectorAll("button").forEach(b => { b.classList.toggle("is-on", b.dataset.v === v); b.setAttribute("aria-checked", String(b.dataset.v === v)); });
  });
  f.querySelector(".smxAyuda").textContent = `${AYUDA[st.tipo]} ${AYUDA[st.modo]}`;
  f.querySelector(".smxPrevia").innerHTML = previa_();
  f.querySelector(".smxExtra").innerHTML = extra_();
  const motivo = motivoNoEnviar_();
  const btn = f.querySelector(".smxEnviar");
  btn.disabled = !!motivo || st.enviando;
  btn.textContent = st.enviando ? "Enviando…" : `Enviar a la laptop${st.modo === "REAL" ? " (Real)" : " (Prueba)"}`;
  btn.classList.toggle("smxBtnReal", st.modo === "REAL");
  const msg = f.querySelector(".smxEnviarMsg");
  msg.textContent = motivo;
}

// ── Historial ───────────────────────────────────────────────────────────
function historial_(lista) {
  if (!lista?.length) return `<p class="small muted">Todavía no hay ejecuciones registradas.</p>`;
  return `<ul class="smxHist">${lista.map(e => {
    const r = e.resumen || {};
    const res = r.total
      ? `${r.registrados || 0} de ${r.total} registrados${r.noRegistrados ? ` · ${r.noRegistrados} sin registrar` : ""}${r.incompletos ? ` · ${r.incompletos} incompletos` : ""}`
      : e.error ? e.error : e.total_vin ? `${e.total_vin} VIN` : "";
    return `<li><button type="button" class="smxHistFila" data-id="${e.id}">
      <span class="smxHistFecha">${fmtHora_(e.iniciada_at || e.created_at)}</span>
      <span class="smxHistTipo">${tipoModo_(e)}${e.origen === "LAPTOP" ? ' <small class="muted">a mano</small>' : ""}</span>
      ${pillEstadoEj_(e.estado)}
      <span class="smxHistRes">${esc(res)}</span>
      ${icon("chevronRight", 16)}
    </button></li>`;
  }).join("")}</ul>`;
}

// ── Reporte ─────────────────────────────────────────────────────────────
const NOMBRE_HOJA = { "Reporte": "Por VIN", "Esta ejecucion": "Qué se escribió", "Movimientos": "Movimientos", "Grupos": "Grupos", "Lista enviada": "Lista enviada" };
const AYUDA_HOJA = {
  "Reporte": "Cómo quedó cada VIN de la lista. Registrado = todos sus movimientos guardados en SIMAX. La observación dice por qué no se registró.",
  "Esta ejecucion": "Lo que el robot hizo en esta corrida, en orden: cada movimiento guardado en SIMAX (OK), desde y hacia qué ubicación y con qué fecha, y lo que falló.",
  "Movimientos": "Todos los movimientos calculados para cada VIN y si ya están guardados.",
  "Grupos": "Cada grupo de origen, sus pasos (desde → hacia, con fecha) y si se guardaron.",
  "Lista enviada": "La lista tal como se mandó a la laptop.",
};

function hojasDe_(e) {
  const hojas = [...(e.reporte?.hojas || [])];
  // Primero "Por VIN", luego "Qué se escribió", luego el resto.
  const orden = (h) => ({ reporte: 0, estaejecucion: 1 }[h.nombre.toLowerCase().replace(/[^a-z]/g, "")] ?? 2);
  hojas.sort((a, b) => orden(a) - orden(b));
  if (e.lista?.length) hojas.push({ nombre: "Lista enviada", headers: ["VIN", "FECHA_ENTRADA", "FECHA_SALIDA"], rows: e.lista.map(f => [f.vin, f.fe, f.fs]) });
  return hojas;
}

function tablaHoja_(h) {
  const ie = colSimax_(h, "Estado", "Resultado");
  const iv = colSimax_(h, "VIN");
  const q = st.busca.trim().toUpperCase();
  let rows = h.rows || [];
  if (st.filtro && ie >= 0) rows = rows.filter(r => estadoSimax_(r[ie]).k === st.filtro);
  if (q) rows = rows.filter(r => r.some(c => String(c).toUpperCase().includes(q)));
  const total = rows.length;
  rows = rows.slice(0, MAX_FILAS_TABLA);
  // Lo que se lee primero va primero: VIN, estado, a dónde y con qué fecha, y el porqué
  // (en el Excel del robot el porqué va al final).
  const io = colSimax_(h, "Observacion", "Detalle", "Nota");
  const orden = [iv, ie, colSimax_(h, "Hacia"), colSimax_(h, "Fecha"), io].filter(i => i >= 0);
  h.headers.forEach((_, i) => { if (!orden.includes(i)) orden.push(i); });
  const cuerpo = rows.map(r => {
    const g = ie >= 0 ? estadoSimax_(r[ie]) : null;
    return `<tr${g ? ` data-tono="${g.grupo}"` : ""}>${orden.map(i => {
      const v = r[i] ?? "";
      if (i === ie) return `<td>${pill_(g.txt, g.grupo)}</td>`;
      if (i === iv) return `<td class="smxVin">${esc(v)}</td>`;
      if (i === io) return `<td class="smxObs">${esc(v)}</td>`;
      return `<td>${esc(v)}</td>`;
    }).join("")}</tr>`;
  }).join("");
  return `
    <div class="dataTableScroll smxTablaWrap"><table class="dataTable smxTabla smxTablaRep">
      <thead><tr>${orden.map(i => `<th>${esc(h.headers[i])}</th>`).join("")}</tr></thead>
      <tbody>${cuerpo || `<tr><td colspan="${h.headers.length}" class="muted">Nada que mostrar con ese filtro.</td></tr>`}</tbody>
    </table></div>
    ${total > MAX_FILAS_TABLA ? `<p class="small muted">Se muestran ${MAX_FILAS_TABLA} de ${total}. Usa el buscador o descarga el Excel.</p>` : ""}`;
}

function filtros_(h) {
  const ie = colSimax_(h, "Estado", "Resultado");
  if (ie < 0) return "";
  const cuenta = new Map();
  for (const r of h.rows || []) { const g = estadoSimax_(r[ie]); cuenta.set(g.k, { g, n: (cuenta.get(g.k)?.n || 0) + 1 }); }
  const rank = { ok: 0, info: 1, warn: 2, bad: 3, muted: 4 };
  const chips = [...cuenta.values()].sort((a, b) => rank[a.g.grupo] - rank[b.g.grupo] || b.n - a.n);
  return `<div class="smxFiltros" role="group" aria-label="Filtrar por estado">
    <button type="button" class="smxChip${!st.filtro ? " is-on" : ""}" data-f="">Todos <b>${(h.rows || []).length}</b></button>
    ${chips.map(({ g, n }) => `<button type="button" class="smxChip${st.filtro === g.k ? " is-on" : ""}" data-f="${esc(g.k)}" data-tono="${g.grupo}">${esc(g.txt)} <b>${n}</b></button>`).join("")}
  </div>`;
}

function tile_(label, valor, foot, tono = "") {
  return `<div class="statTile smxTile" ${tono ? `data-tono="${tono}"` : ""}>
    <div class="statTile__label">${label}</div>
    <div class="statTile__value">${valor}</div>
    ${foot ? `<div class="statTile__foot">${foot}</div>` : ""}
  </div>`;
}

function detalle_(e) {
  const r = e.reporte ? resumirReporteSimax_(e.reporte) : (e.resumen || {});
  const hojas = hojasDe_(e);
  if (!hojas.some(h => h.nombre === st.hoja)) st.hoja = hojas[0]?.nombre || "";
  const h = hojas.find(x => x.nombre === st.hoja);
  const p = e.progreso || {};
  const meta = [
    e.origen === "LAPTOP" ? "Arrancado a mano en la laptop" : `Pedido por ${esc(String(e.solicitado_por || "").split("@")[0])}`,
    `${fmtHora_(e.iniciada_at || e.created_at)}${e.terminada_at ? ` → ${fmtHora_(e.terminada_at).split(" ").pop()}` : ""}`,
    e.iniciada_at ? `duró ${durEntre_(e.iniciada_at, e.terminada_at)}` : "",
    e.equipo ? `equipo ${esc(e.equipo)}` : "",
  ].filter(Boolean).join(" · ");

  const sinReporte = !e.reporte
    ? `<div class="smxAviso">${e.modo === "PRUEBA"
        ? "En modo Prueba el robot no escribe reporte: solo deja la ventana Mantenimiento lista en la laptop para revisarla."
        : ABIERTAS_.has(e.estado) ? "El reporte llega cuando el robot termina."
          : "El robot no mandó reporte: se detuvo antes de escribirlo. Lo hecho quedó guardado en la laptop; al mandar la misma lista otra vez continúa y al final llega el reporte completo."}</div>`
    : "";

  const kpis = e.reporte ? `
    <div class="dashGrid smxKpis">
      ${tile_("VIN en la lista", r.total ?? "—", e.reporte.generado ? `reporte de las ${soloHora_(e.reporte.generado + "-05:00").slice(0, 5)}` : "")}
      ${tile_("Registrados", r.registrados ?? 0, "todos sus movimientos guardados en SIMAX", "ok")}
      ${tile_("Sin registrar", r.noRegistrados ?? 0, "no encontrados, no coinciden o fecha mala", r.noRegistrados ? "bad" : "")}
      ${tile_("Incompletos / pendientes", (r.incompletos || 0) + (r.pendientes || 0), "les falta algún paso: vuelve a mandar la lista", (r.incompletos || r.pendientes) ? "warn" : "")}
      ${tile_("Movimientos escritos", r.escritos ?? 0, "guardados en SIMAX en esta corrida")}
    </div>` : "";

  const evs = (e.eventos || []).map(x => `<li><time>${soloHora_(x.at)}</time><span>${esc(x.mensaje || x.fase || x.estado)}</span></li>`).join("");
  const reenviar = e.lista?.length && !st.datos?.abierta
    ? `<button type="button" class="adminBtnGhost smxReenviar">${icon("refresh", 15)} Volver a enviar esta lista</button>` : "";

  return `
    <div class="smxDet">
      <div class="smxDetHead">
        <button type="button" class="adminBackBtn smxVolver">${icon("chevronLeft", 16)} Volver</button>
        <div class="smxDetTit">
          <h4>${tipoModo_(e)} ${pillEstadoEj_(e.estado)}</h4>
          <div class="small muted">${meta}</div>
        </div>
        <div class="smxDetBtns">
          ${reenviar}
          ${e.reporte || e.lista ? `<button type="button" class="adminBtnGhost smxExcel">${icon("download", 15)} Excel</button>` : ""}
        </div>
      </div>
      ${e.error ? `<div class="smxAviso" data-tono="${e.estado === "ERROR" ? "bad" : ""}"><b>${e.estado === "DETENIDA" ? "Detenido" : "Error"}:</b> ${esc(e.error)}${p.captura ? `<br><small>Captura de pantalla en la laptop: <code>capturas\\${esc(p.captura)}</code></small>` : ""}</div>` : ""}
      ${sinReporte}
      ${kpis}
      ${hojas.length ? `
        <section class="smxSec">
          <div class="smxTabs" role="tablist">${hojas.map(x => `<button type="button" role="tab" aria-selected="${x.nombre === st.hoja}" class="smxTab${x.nombre === st.hoja ? " is-on" : ""}" data-hoja="${esc(x.nombre)}">${esc(NOMBRE_HOJA[x.nombre] || x.nombre)} <small>${(x.rows || []).length}</small></button>`).join("")}</div>
          <p class="small muted smxHojaAyuda">${esc(AYUDA_HOJA[h.nombre] || "")}</p>
          <div class="smxHerr">
            ${filtros_(h)}
            <input type="search" class="adminInput smxBusca" placeholder="Buscar VIN, ubicación, observación…" value="${esc(st.busca)}">
          </div>
          <div class="smxHojaCuerpo">${tablaHoja_(h)}</div>
        </section>` : ""}
      ${evs ? `<details class="smxSec smxEventos"><summary>Registro de la corrida (${(e.eventos || []).length})</summary><ol>${evs}</ol></details>` : ""}
    </div>`;
}
const ABIERTAS_ = new Set(["PENDIENTE", "EN_CURSO"]);

function excel_(e) {
  const hojas = hojasDe_(e);
  const fecha = (e.iniciada_at || e.created_at || "").slice(0, 16).replace(/[-:T]/g, "");
  exportXls_({
    filename: `Robot_SIMAX_${e.tipo === "GRUPOS" ? "Grupos" : "1x1"}_${fecha}.xls`,
    sheets: hojas.map(h => ({ nombre: NOMBRE_HOJA[h.nombre] || h.nombre, headers: h.headers, rows: h.rows })),
  });
}

// ── Carga y refresco ────────────────────────────────────────────────────
async function refrescar_(host) {
  const mio = ++st.seq;
  try {
    const d = await api_("/api/simax/estado");
    if (mio !== st.seq || !host.isConnected) return;
    // La que se estaba mirando terminó: se ofrece el reporte.
    if (st.vistaAbiertaId && d.abierta?.id !== st.vistaAbiertaId) {
      const fin = d.historial?.find(x => x.id === st.vistaAbiertaId);
      if (fin && !ABIERTAS_.has(fin.estado)) st.recienTerminada = fin;
    }
    st.vistaAbiertaId = d.abierta?.id || null;
    st.datos = d;
    pintarPanel_(host);
  } catch (err) {
    if (mio !== st.seq || !host.isConnected) return;
    host.querySelector(".smxAvisos").innerHTML = `<div class="smxAviso" data-tono="bad">No se pudo cargar: ${esc(err.message || err)}</div>`;
  }
}

function programar_(host) {
  clearTimeout(st.timer);
  const ms = st.datos?.abierta ? 2500 : 10_000;
  st.timer = setTimeout(async () => {
    if (!host.isConnected) return;
    if (!document.hidden && !st.detalle) await refrescar_(host);
    programar_(host);
  }, ms);
}

function pintarPanel_(host) {
  const d = st.datos;
  host.querySelector(".smxLaptopSlot").innerHTML = laptop_(d?.agente);
  host.querySelector(".smxAvisos").innerHTML = avisoLaptop_(d);
  const ab = d?.abierta;
  host.querySelector(".smxVivoSlot").innerHTML = ab ? vivo_(ab, d.agente) : st.recienTerminada ? recien_(st.recienTerminada) : "";
  host.querySelector(".smxNuevaSlot").hidden = !!ab;
  host.querySelector(".smxHistSlot").innerHTML = historial_(d?.historial);
  pintarFormulario_(host);
}

async function abrirDetalle_(host, id) {
  const cuerpo = host.querySelector(".smxDetalleSlot");
  host.querySelector(".smxPanel").hidden = true;
  cuerpo.hidden = false;
  cuerpo.innerHTML = `<div class="small muted" style="padding:16px">Cargando reporte…</div>`;
  try {
    const j = await api_(`/api/simax/ejecuciones/${encodeURIComponent(id)}`);
    st.detalle = j.ejecucion;
    st.hoja = "Reporte"; st.filtro = ""; st.busca = "";
    cuerpo.innerHTML = detalle_(st.detalle);
    cuerpo.scrollIntoView?.({ block: "start", behavior: "smooth" });
  } catch (err) {
    cuerpo.innerHTML = `<div class="smxAviso" data-tono="bad">No se pudo abrir: ${esc(err.message || err)}</div>
      <button type="button" class="adminBackBtn smxVolver">${icon("chevronLeft", 16)} Volver</button>`;
  }
}

function cerrarDetalle_(host) {
  st.detalle = null;
  host.querySelector(".smxDetalleSlot").hidden = true;
  host.querySelector(".smxDetalleSlot").innerHTML = "";
  host.querySelector(".smxPanel").hidden = false;
  refrescar_(host);
}

function leerTexto_(host, texto) {
  st.leida = texto.trim() ? leerListaSimax_(texto) : null;
  pintarFormulario_(host);
}

async function enviar_(host) {
  const filas = st.leida?.filas || [];
  if (motivoNoEnviar_() || !filas.length) return;
  if (st.modo === "REAL" && !window.confirm(
    `Se van a registrar en SIMAX los movimientos de ${filas.length} VIN (${TIPO_TXT[st.tipo].toLowerCase()}).\n\n` +
    "La laptop no se debe usar mientras corre: mover el mouse lo pausa y un clic lo detiene. ¿Enviar?")) return;
  st.enviando = true;
  pintarFormulario_(host);
  try {
    const body = { tipo: st.tipo, modo: st.modo, lista: filas.map(({ vin, fe, fs }) => ({ vin, fe, fs })) };
    if (st.tipo === "UNO" && st.modo === "PRUEBA") body.vin = st.vinPrueba;
    if (st.tipo === "UNO" && st.modo === "REAL" && st.max) body.max = Number(st.max);
    await api_("/api/simax/ejecuciones", { method: "POST", body: JSON.stringify(body) });
    st.recienTerminada = null;
    await refrescar_(host);
    host.querySelector(".smxVivoSlot")?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  } catch (err) {
    st.enviando = false;
    pintarFormulario_(host);
    host.querySelector(".smxEnviarMsg").textContent = err.message || String(err);
    return;
  }
  st.enviando = false;
  pintarFormulario_(host);
  programar_(host);
}

async function archivo_(host, f) {
  const ta = host.querySelector(".smxTexto");
  try {
    let texto;
    if (/\.xlsx$/i.test(f.name)) {
      const filas = await leerXlsx_(f);
      // Las fechas de Excel llegan como número de serie (46357.35…): se muestran como fecha.
      const legible = (c) => (/^\d{5}(\.\d+)?$/.test(c) && normalizarFechaSimax_(c).valor) || c;
      texto = filas.map(r => r.map(legible).join("\t")).join("\n");
    } else {
      texto = await f.text();
    }
    ta.value = texto;
    leerTexto_(host, texto);
  } catch (err) {
    host.querySelector(".smxEnviarMsg").textContent = `No pude leer ${f.name}: ${err.message || err}`;
  }
}

// ── Montaje ─────────────────────────────────────────────────────────────
export async function renderSimaxTab(wrap) {
  clearTimeout(st.timer);
  st.detalle = null;
  wrap.innerHTML = `
    <div class="smx">
      <div class="smxPanel">
        <div class="smxBarra">
          <div class="smxLaptopSlot"></div>
          <button type="button" class="adminBtnGhost smxRefrescar" title="Actualizar">${icon("refresh", 15)}</button>
        </div>
        <div class="smxAvisos"></div>
        <div class="smxVivoSlot"></div>
        <div class="smxNuevaSlot">${formulario_()}</div>
        <section class="smxSec">
          <h4>Ejecuciones <span class="small muted">las últimas 30 · toca una para ver su reporte</span></h4>
          <div class="smxHistSlot"><div class="small muted">Cargando…</div></div>
        </section>
      </div>
      <div class="smxDetalleSlot" hidden></div>
    </div>`;
  const host = wrap.querySelector(".smx");
  const ta = host.querySelector(".smxTexto");
  if (st.leida && st.textoGuardado) ta.value = st.textoGuardado;

  let tLeer = null;
  ta.addEventListener("input", () => {
    st.textoGuardado = ta.value;
    clearTimeout(tLeer);
    tLeer = setTimeout(() => leerTexto_(host, ta.value), 250);
  });

  host.addEventListener("click", (ev) => {
    const t = ev.target;
    const seg = t.closest(".smxSeg button");
    if (seg) { st[seg.closest(".smxSeg").dataset.k] = seg.dataset.v; pintarFormulario_(host); return; }
    if (t.closest(".smxLimpiar")) { ta.value = ""; st.textoGuardado = ""; leerTexto_(host, ""); ta.focus(); return; }
    if (t.closest(".smxEnviar")) { enviar_(host); return; }
    if (t.closest(".smxRefrescar")) { refrescar_(host); return; }
    const det = t.closest(".smxDetener");
    if (det) {
      const pend = st.datos?.abierta?.estado === "PENDIENTE";
      if (!pend && !window.confirm("¿Detener el robot ahora? Lo que ya guardó en SIMAX queda guardado; al mandar la misma lista otra vez continúa donde quedó.")) return;
      det.disabled = true;
      api_(`/api/simax/ejecuciones/${encodeURIComponent(det.dataset.id)}/detener`, { method: "POST", body: "{}" })
        .then(() => refrescar_(host))
        .catch(err => { det.disabled = false; window.alert(err.message || err); });
      return;
    }
    const ver = t.closest(".smxVer, .smxHistFila");
    if (ver) {
      if (ver.dataset.id === st.datos?.abierta?.id) { host.querySelector(".smxVivoSlot").scrollIntoView?.({ behavior: "smooth" }); return; }
      abrirDetalle_(host, ver.dataset.id);
      return;
    }
    if (t.closest(".smxCerrarRecien")) { st.recienTerminada = null; pintarPanel_(host); return; }
    if (t.closest(".smxVolver")) { cerrarDetalle_(host); return; }
    if (t.closest(".smxExcel") && st.detalle) { excel_(st.detalle); return; }
    if (t.closest(".smxReenviar") && st.detalle?.lista) {
      const texto = ["VIN\tFECHA_ENTRADA\tFECHA_SALIDA", ...st.detalle.lista.map(f => `${f.vin}\t${f.fe}\t${f.fs}`)].join("\n");
      st.tipo = st.detalle.tipo; st.modo = st.detalle.modo;
      if (st.detalle.vin_prueba) st.vinPrueba = st.detalle.vin_prueba;
      ta.value = texto; st.textoGuardado = texto;
      cerrarDetalle_(host);
      leerTexto_(host, texto);
      host.querySelector(".smxNuevaSlot").scrollIntoView?.({ behavior: "smooth" });
      return;
    }
    const tab = t.closest(".smxTab");
    if (tab && st.detalle) {
      st.hoja = tab.dataset.hoja; st.filtro = ""; st.busca = "";
      host.querySelector(".smxDetalleSlot").innerHTML = detalle_(st.detalle);
      return;
    }
    const chip = t.closest(".smxChip");
    if (chip && st.detalle) {
      st.filtro = chip.dataset.f;
      host.querySelectorAll(".smxChip").forEach(c => c.classList.toggle("is-on", c === chip));
      const h = hojasDe_(st.detalle).find(x => x.nombre === st.hoja);
      host.querySelector(".smxHojaCuerpo").innerHTML = tablaHoja_(h);
    }
  });

  host.addEventListener("input", (ev) => {
    if (ev.target.matches(".smxBusca") && st.detalle) {
      st.busca = ev.target.value;
      const h = hojasDe_(st.detalle).find(x => x.nombre === st.hoja);
      host.querySelector(".smxHojaCuerpo").innerHTML = tablaHoja_(h);
    }
    if (ev.target.matches(".smxMax")) st.max = ev.target.value;
  });
  host.addEventListener("change", (ev) => {
    if (ev.target.matches(".smxVinPrueba")) st.vinPrueba = ev.target.value;
    if (ev.target.matches(".smxArchivo input[type=file]") && ev.target.files?.[0]) {
      archivo_(host, ev.target.files[0]);
      ev.target.value = "";
    }
  });

  pintarFormulario_(host);
  await refrescar_(host);
  programar_(host);
}
