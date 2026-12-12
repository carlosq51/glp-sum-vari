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
  tablaDesdeTexto_, sugerirColumnas_, filasDesdeTabla_, fmtMinSimax_, normalizarFechaSimax_, estadoSimax_, colSimax_, resumirReporteSimax_, SIMAX_MAX_VIN,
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
  GRUPOS: "Una pasada por ubicación de origen (Arribo, EMSA, Euroshop, PDI): marca todos los VIN de esa ubicación y los mueve juntos. Es lo más rápido.",
  UNO: "Consulta y mueve cada VIN por separado. Más lento (~5 s por VIN), útil para pocos carros o para repasar los que quedaron.",
  PRUEBA: "No guarda nada en SIMAX: llena la ventana Mantenimiento de Ubicaciones y la deja abierta en la laptop para revisarla. Hay que cerrarla allí SIN guardar.",
  REAL: "Registra los movimientos en SIMAX. Si se detiene, al mandar la misma lista otra vez continúa donde quedó.",
};
const MAX_FILAS_TABLA = 400;

const st = {
  datos: null,          // /api/simax/estado
  tipo: "GRUPOS",
  modo: "PRUEBA",
  tabla: null,          // celdas tal como se pegaron (string[][])
  cols: null,           // { titulos, vin, fe, fs }: qué columna es qué (-1 = ninguna)
  completar: true,      // calcular la fecha que falta con la duración típica de la lista
  leida: null,          // resultado de filasDesdeTabla_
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

// ── Captura de pantalla del error ───────────────────────────────────────
// La laptop la manda al terminar con error; el servidor la guarda en R2 sin
// URL pública. Se pide con el correo (x-user-email) y se muestra encima.
function botonCaptura_(e) {
  return `<button type="button" class="adminBtnGhost smxCaptura" data-id="${esc(e.id)}">${icon("camera", 15)} Ver captura del error</button>`;
}

async function verCaptura_(btn) {
  const txt = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Cargando captura…";
  try {
    const r = await fetch(`/api/simax/ejecuciones/${encodeURIComponent(btn.dataset.id)}/captura`, {
      headers: { "x-user-email": getEmail() || "" },
    });
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).error || msg; } catch { /* sin cuerpo */ }
      throw new Error(msg);
    }
    const url = URL.createObjectURL(await r.blob());
    const ov = document.createElement("div");
    ov.className = "smxCapVer";
    ov.setAttribute("role", "dialog");
    ov.setAttribute("aria-label", "Captura de pantalla del error");
    ov.innerHTML = `
      <div class="smxCapBarra">
        <span class="small">Toca la imagen para verla en tamaño real</span>
        <a class="adminBtnGhost" href="${url}" download="captura-simax.jpg">${icon("download", 15)} Descargar</a>
        <button type="button" class="adminBtnGhost smxCapCerrar">${icon("x", 15)} Cerrar</button>
      </div>
      <div class="smxCapCuerpo"><img src="${url}" alt="Pantalla de SIMAX cuando el robot se detuvo"></div>`;
    const cerrar = () => { ov.remove(); URL.revokeObjectURL(url); document.removeEventListener("keydown", tecla); };
    const tecla = (ev) => { if (ev.key === "Escape") cerrar(); };
    ov.addEventListener("click", (ev) => {
      if (ev.target.closest(".smxCapCerrar") || ev.target === ov) { cerrar(); return; }
      const img = ev.target.closest(".smxCapCuerpo img");
      if (img) img.classList.toggle("is-real");
    });
    document.addEventListener("keydown", tecla);
    document.body.appendChild(ov);
    btn.innerHTML = txt;
  } catch (err) {
    btn.textContent = `No se pudo abrir la captura: ${err.message || err}`;
  } finally {
    btn.disabled = false;
  }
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
      ${e.resumen?.captura ? botonCaptura_(e) : ""}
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
      <span class="smxEtq">Lista: copia las filas en Excel o Google Sheets y pégalas aquí. Después elige arriba de cada columna qué es (VIN, entrada, salida).</span>
      <div class="smxPegarFila">
        <textarea class="smxPegar" rows="1" wrap="off" spellcheck="false" autocomplete="off" aria-label="Pegar lista"
          placeholder="Haz clic aquí y pega (Ctrl+V)"></textarea>
        <label class="adminBtnGhost smxArchivo">${icon("download", 15)} Abrir .xlsx o CSV<input type="file" accept=".xlsx,.csv,.txt,.tsv" hidden></label>
        <button type="button" class="adminBtnGhost smxLimpiar">Limpiar</button>
      </div>
      <div class="smxResumen"></div>
      <div class="smxGridSlot"></div>
      <div class="smxExtra"></div>
      <div class="smxEnviarFila">
        <span class="smxEnviarMsg small"></span>
        <button type="button" class="adminBtnOk smxEnviar">Enviar a la laptop</button>
      </div>
    </section>`;
}

// ── La tabla (cuadros tipo Excel) ───────────────────────────────────────
// st.tabla son las celdas tal como se pegaron; st.cols dice qué columna es
// qué (lo elige quien pega, arriba de cada columna). De ahí sale st.leida
// con lib/simax-lista.js → filasDesdeTabla_. Nada se adivina por fila.
const ROLES_COL = [["", "—"], ["vin", "VIN"], ["fe", "Entrada GLP"], ["fs", "Salida GLP"]];
const rolDe_ = (i) => (st.cols?.vin === i ? "vin" : st.cols?.fe === i ? "fe" : st.cols?.fs === i ? "fs" : "");

function recalcular_() {
  st.leida = st.tabla?.length ? filasDesdeTabla_(st.tabla, st.cols, { completar: st.completar }) : null;
}

function cargarTabla_(host, tabla) {
  // sin columnas ni filas vacías al final
  const t = tabla.map(r => r.map(c => String(c ?? "").trim()));
  while (t.length && !t[t.length - 1].some(Boolean)) t.pop();
  st.tabla = t.length ? t : null;
  st.cols = st.tabla ? sugerirColumnas_(st.tabla) : null;
  recalcular_();
  pintarGrid_(host);
  pintarFormulario_(host);
}

function resumen_() {
  const l = st.leida;
  if (!l) return "";
  const n = l.filas.length;
  const calc = l.filas.filter(f => f.calc).length;
  const sinFecha = l.filas.filter(f => !f.fe || !f.fs).length;
  const repetidos = l.avisos.filter(a => /^Repetido/.test(a.msg)).length;
  const faltaCol = st.cols.vin < 0 ? "Elige qué columna es el VIN." : st.cols.fe < 0 || st.cols.fs < 0 ? "Elige qué columnas son la entrada y la salida de GLP." : "";
  return `
    <div class="smxResumenLista">
      ${pill_(`${n} VIN`, n ? "ok" : "muted")}
      ${l.problemas.length ? pill_(`${l.problemas.length} con problema`, "bad") : ""}
      ${calc ? pill_(`${calc} fecha${calc > 1 ? "s" : ""} calculada${calc > 1 ? "s" : ""}`, "info") : ""}
      ${sinFecha ? pill_(`${sinFecha} sin fecha`, "warn") : ""}
      ${repetidos ? pill_(`${repetidos} repetido${repetidos > 1 ? "s" : ""}`, "warn") : ""}
      ${n > SIMAX_MAX_VIN ? pill_(`máximo ${SIMAX_MAX_VIN}`, "bad") : ""}
    </div>
    ${faltaCol ? `<div class="smxAviso">${faltaCol}</div>` : ""}
    ${l.duracionMin != null ? `<label class="smxCompletar"><input type="checkbox" class="smxCompletarChk"${st.completar ? " checked" : ""}>
      <span>Si falta la entrada o la salida, calcularla con lo que dura un carro en GLP en esta lista
      (<b>${fmtMinSimax_(l.duracionMin)}</b>, la mediana). Las calculadas salen en azul y se pueden corregir.</span></label>` : ""}`;
}

function estadoFila_(ln) {
  if (!ln || ln.estado === "vacia") return "";
  if (ln.estado === "ok") return `<span class="smxEst" data-tono="ok" title="Lista">✓</span>`;
  if (ln.estado === "titulos") return `<span class="smxEst" data-tono="muted">títulos</span>`;
  const tono = { calc: "info", warn: "warn", bad: "bad" }[ln.estado] || "muted";
  return `<span class="smxEst" data-tono="${tono}">${esc(ln.msg)}</span>`;
}

function pintarGrid_(host) {
  const slot = host.querySelector(".smxGridSlot");
  if (!slot) return;
  if (!st.tabla) { slot.innerHTML = ""; return; }
  const ancho = Math.max(1, ...st.tabla.map(r => r.length));
  const lineas = st.leida?.lineas || [];
  const cab = Array.from({ length: ancho }, (_, i) => {
    const rol = rolDe_(i);
    return `<th data-rol="${rol}"><select class="smxColRol" data-col="${i}" aria-label="Columna ${i + 1}">
      ${ROLES_COL.map(([v, t]) => `<option value="${v}"${v === rol ? " selected" : ""}>${t}</option>`).join("")}</select></th>`;
  }).join("");
  const filas = st.tabla.map((r, ri) => {
    const ln = lineas[ri] || { estado: "vacia" };
    const celdas = Array.from({ length: ancho }, (_, i) => {
      const rol = rolDe_(i);
      const calc = ln.calc?.[rol];
      return `<td contenteditable="plaintext-only" spellcheck="false" data-c="${i}" data-rol="${rol}"${calc ? ` data-calc="${esc(calc)}" title="Calculada: ${esc(calc)}"` : ""}>${esc(r[i] ?? "")}</td>`;
    }).join("");
    return `<tr data-r="${ri}" data-estado="${ln.estado}"><th class="smxGridN">${ri + 1}</th>${celdas}
      <td class="smxGridEst">${estadoFila_(ln)}</td>
      <td class="smxGridX"><button type="button" class="smxBorrarFila" data-r="${ri}" title="Quitar fila" aria-label="Quitar fila ${ri + 1}">${icon("x", 13)}</button></td></tr>`;
  }).join("");
  slot.innerHTML = `
    <div class="smxGridWrap"><table class="smxGrid">
      <thead><tr><th class="smxGridN"></th>${cab}<th class="smxGridEstH">Estado</th><th></th></tr></thead>
      <tbody>${filas}</tbody>
    </table></div>
    <p class="small muted smxGridAyuda">Puedes escribir en los cuadros, pegar encima de una celda o quitar filas con ✕. Las columnas en gris no se envían.</p>`;
}

/** Después de editar una celda: estados y resumen, sin redibujar la tabla (no se pierde el cursor). */
function refrescarGrid_(host) {
  recalcular_();
  const lineas = st.leida?.lineas || [];
  host.querySelectorAll(".smxGrid tbody tr").forEach(tr => {
    const ri = Number(tr.dataset.r);
    const ln = lineas[ri] || { estado: "vacia" };
    tr.dataset.estado = ln.estado;
    tr.querySelector(".smxGridEst").innerHTML = estadoFila_(ln);
    tr.querySelectorAll("td[data-c]").forEach(td => {
      const calc = ln.calc?.[td.dataset.rol];
      if (calc) { td.dataset.calc = calc; td.title = `Calculada: ${calc}`; } else { delete td.dataset.calc; td.removeAttribute("title"); }
    });
  });
  pintarFormulario_(host);
}

/** Pegar varias celdas encima de una: se escriben desde ahí hacia la derecha y abajo, como en Excel. */
function pegarEn_(host, r0, c0, texto) {
  const bloque = tablaDesdeTexto_(texto);
  bloque.forEach((fila, dr) => {
    const r = r0 + dr;
    while (st.tabla.length <= r) st.tabla.push([]);
    fila.forEach((v, dc) => { st.tabla[r][c0 + dc] = v; });
  });
  for (const r of st.tabla) for (let i = 0; i < r.length; i++) if (r[i] == null) r[i] = "";
  recalcular_();
  pintarGrid_(host);
  pintarFormulario_(host);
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
  if (!st.tabla) return "Pega o abre la lista.";
  if (st.cols.vin < 0) return "Elige qué columna es el VIN.";
  if (st.cols.fe < 0 || st.cols.fs < 0) return "Elige qué columnas son la entrada y la salida de GLP.";
  if (!n) return "No hay ningún VIN válido en la columna elegida.";
  if (st.leida.problemas.length) return "Corrige los cuadros en rojo (o quita esas filas) antes de enviar.";
  if (n > SIMAX_MAX_VIN) return `Como máximo ${SIMAX_MAX_VIN} VIN por envío.`;
  if (!a?.enLinea) return "La laptop no está conectada.";
  if (a.ocupado) return "El robot está corriendo en la laptop.";
  return "";
}

/** Opciones, resumen y botón. La tabla no se toca aquí (la redibuja pintarGrid_). */
function pintarFormulario_(host) {
  const f = host.querySelector(".smxNueva");
  if (!f) return;
  f.querySelectorAll(".smxSeg").forEach(s => {
    const v = st[s.dataset.k];
    s.querySelectorAll("button").forEach(b => { b.classList.toggle("is-on", b.dataset.v === v); b.setAttribute("aria-checked", String(b.dataset.v === v)); });
  });
  f.querySelector(".smxAyuda").textContent = `${AYUDA[st.tipo]} ${AYUDA[st.modo]}`;
  f.querySelector(".smxResumen").innerHTML = resumen_();
  const extra = f.querySelector(".smxExtra");
  if (!extra.contains(document.activeElement)) extra.innerHTML = extra_();
  const motivo = motivoNoEnviar_();
  const btn = f.querySelector(".smxEnviar");
  btn.disabled = !!motivo || st.enviando;
  btn.textContent = st.enviando ? "Enviando…" : `Enviar a la laptop${st.modo === "REAL" ? " (Real)" : " (Prueba)"}`;
  btn.classList.toggle("smxBtnReal", st.modo === "REAL");
  f.querySelector(".smxEnviarMsg").textContent = motivo;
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
  if (e.lista?.length) {
    const nota = (f) => (f.calc?.includes("fe") ? "Entrada calculada en la app" : f.calc?.includes("fs") ? "Salida calculada en la app" : "");
    hojas.push({ nombre: "Lista enviada", headers: ["VIN", "FECHA_ENTRADA", "FECHA_SALIDA", "Nota"], rows: e.lista.map(f => [f.vin, f.fe, f.fs, nota(f)]) });
  }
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
      ${e.error ? `<div class="smxAviso" data-tono="${e.estado === "ERROR" ? "bad" : ""}"><b>${e.estado === "DETENIDA" ? "Detenido" : "Error"}:</b> ${esc(e.error)}${
        e.resumen?.captura
          ? `<div class="smxCapFila">${botonCaptura_(e)}</div>`
          : p.captura ? `<br><small>Captura de pantalla en la laptop: <code>capturas\\${esc(p.captura)}</code></small>` : ""}</div>` : ""}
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

async function enviar_(host) {
  const filas = st.leida?.filas || [];
  if (motivoNoEnviar_() || !filas.length) return;
  const calc = filas.filter(f => f.calc).length;
  if (st.modo === "REAL" && !window.confirm(
    `Se van a registrar en SIMAX los movimientos de ${filas.length} VIN (${TIPO_TXT[st.tipo].toLowerCase()}).` +
    `${calc ? `\n${calc} con una fecha calculada (en azul en la tabla).` : ""}\n\n` +
    "La laptop no se debe usar mientras corre: mover el mouse lo pausa y un clic lo detiene. ¿Enviar?")) return;
  st.enviando = true;
  pintarFormulario_(host);
  try {
    const body = { tipo: st.tipo, modo: st.modo, lista: filas.map(({ vin, fe, fs, calc: c }) => (c ? { vin, fe, fs, calc: c } : { vin, fe, fs })) };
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
  try {
    if (/\.xlsx$/i.test(f.name)) {
      const filas = await leerXlsx_(f);
      // Las fechas de Excel llegan como número de serie (46357.35…): se muestran como fecha.
      const legible = (c) => (/^\d{5}(\.\d+)?$/.test(c) && normalizarFechaSimax_(c).valor) || c;
      cargarTabla_(host, filas.map(r => r.map(legible)));
    } else {
      cargarTabla_(host, tablaDesdeTexto_(await f.text()));
    }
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
  const ta = host.querySelector(".smxPegar");

  // Pegar en el cuadro de arriba: reemplaza la tabla. En el celular (donde no
  // siempre llega el evento paste) se toma lo escrito/pegado al rato.
  ta.addEventListener("paste", (ev) => {
    const texto = ev.clipboardData?.getData("text/plain");
    if (texto == null) return;
    ev.preventDefault();
    if (texto.trim()) cargarTabla_(host, tablaDesdeTexto_(texto));
  });
  let tPegar = null;
  ta.addEventListener("input", () => {
    clearTimeout(tPegar);
    tPegar = setTimeout(() => {
      if (ta.value.trim()) { cargarTabla_(host, tablaDesdeTexto_(ta.value)); ta.value = ""; }
    }, 700);
  });

  // Celdas: escribir actualiza el estado sin redibujar; pegar varias celdas las reparte.
  let tCelda = null;
  host.addEventListener("input", (ev) => {
    const td = ev.target.closest?.(".smxGrid td[data-c]");
    if (td && st.tabla) {
      const r = Number(td.closest("tr").dataset.r), c = Number(td.dataset.c);
      while (st.tabla[r].length <= c) st.tabla[r].push("");
      st.tabla[r][c] = td.textContent.replace(/\s+/g, " ").trim();
      clearTimeout(tCelda);
      tCelda = setTimeout(() => refrescarGrid_(host), 250);
      return;
    }
    if (ev.target.matches(".smxBusca") && st.detalle) {
      st.busca = ev.target.value;
      const h = hojasDe_(st.detalle).find(x => x.nombre === st.hoja);
      host.querySelector(".smxHojaCuerpo").innerHTML = tablaHoja_(h);
    }
    if (ev.target.matches(".smxMax")) st.max = ev.target.value;
  });
  host.addEventListener("paste", (ev) => {
    const td = ev.target.closest?.(".smxGrid td[data-c]");
    if (!td || !st.tabla) return;
    const texto = ev.clipboardData?.getData("text/plain") || "";
    if (!/[\t\n]/.test(texto.trim())) return;   // un solo valor: pegado normal en la celda
    ev.preventDefault();
    pegarEn_(host, Number(td.closest("tr").dataset.r), Number(td.dataset.c), texto);
  });
  host.addEventListener("keydown", (ev) => {
    // Enter baja a la celda de abajo, como en Excel (no mete saltos de línea).
    const td = ev.target.closest?.(".smxGrid td[data-c]");
    if (!td || ev.key !== "Enter") return;
    ev.preventDefault();
    const abajo = td.closest("tr").nextElementSibling?.querySelector(`td[data-c="${td.dataset.c}"]`);
    (abajo || td).focus();
  });

  host.addEventListener("click", (ev) => {
    const t = ev.target;
    const seg = t.closest(".smxSeg button");
    if (seg) { st[seg.closest(".smxSeg").dataset.k] = seg.dataset.v; pintarFormulario_(host); return; }
    if (t.closest(".smxLimpiar")) { cargarTabla_(host, []); ta.value = ""; ta.focus(); return; }
    const borrar = t.closest(".smxBorrarFila");
    if (borrar && st.tabla) {
      const r = Number(borrar.dataset.r);
      st.tabla.splice(r, 1);
      if (st.cols.titulos === r) st.cols.titulos = -1;
      else if (st.cols.titulos > r) st.cols.titulos--;
      if (!st.tabla.length) st.tabla = null;
      recalcular_(); pintarGrid_(host); pintarFormulario_(host);
      return;
    }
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
    const cap = t.closest(".smxCaptura");
    if (cap) { verCaptura_(cap); return; }
    if (t.closest(".smxReenviar") && st.detalle?.lista) {
      const tabla = [["VIN", "FECHA_ENTRADA", "FECHA_SALIDA"], ...st.detalle.lista.map(f => [f.vin, f.fe, f.fs])];
      st.tipo = st.detalle.tipo; st.modo = st.detalle.modo;
      if (st.detalle.vin_prueba) st.vinPrueba = st.detalle.vin_prueba;
      cerrarDetalle_(host);
      cargarTabla_(host, tabla);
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

  host.addEventListener("change", (ev) => {
    const sel = ev.target.closest?.(".smxColRol");
    if (sel && st.tabla) {
      const i = Number(sel.dataset.col), rol = sel.value;
      for (const k of ["vin", "fe", "fs"]) if (st.cols[k] === i) st.cols[k] = -1;   // la columna deja su rol anterior
      if (rol) st.cols[rol] = i;                                                   // y el rol deja su columna anterior
      recalcular_(); pintarGrid_(host); pintarFormulario_(host);
      return;
    }
    if (ev.target.matches(".smxCompletarChk")) {
      st.completar = ev.target.checked;
      recalcular_(); pintarGrid_(host); pintarFormulario_(host);
      return;
    }
    if (ev.target.matches(".smxVinPrueba")) st.vinPrueba = ev.target.value;
    if (ev.target.matches(".smxArchivo input[type=file]") && ev.target.files?.[0]) {
      archivo_(host, ev.target.files[0]);
      ev.target.value = "";
    }
  });

  recalcular_();
  pintarGrid_(host);
  pintarFormulario_(host);
  await refrescar_(host);
  programar_(host);
}
