// =========================
// public/js/views/movilizador/movilizador.js
// Vista MOVILIZADOR – flujo de 3 etapas
//
// Lista 0: Ingreso              → registrados, aún sin trabajar
// Lista 2: Pendientes de calibración → convertidos y sin calidad
// Lista 3: Listos para salir    → calidad finalizada
// =========================

import { CORE, escapeHtml, fmtShort_, getJSON, getJSON_user, postJSON, createVinSuggest_, renderUserAvatar } from "../../core/core.js";
import { updateHubModuleBadge } from "../../core/ui-shell.js";
import { createScanner } from "../../core/qr-scanner.js";
import { icon } from "../../core/icons.js";
import { initZonasMapa } from "../zonas/zonas-mapa.js";
import { nombreZona_ } from "../../core/zona-nombre.js";
import { startPoll, stopPoll } from "../../core/poll.js";
import { exportCsv_ } from "../../core/csv.js";
import { montarAvisoNotif } from "../../core/push-client.js";
import { getEmail } from "../../core/auth.js";

let _avisoNotif = null;   // push "carro listo para salida" (lib/aviso-listos.js)

// VINs del panel salida que aún no tienen OT según el último render
let _vinsSinOT_ = new Set();
const OFFLINE_KEY = "glp_mov_offline_q";
const LISTA_CACHE_KEY = "glp_mov_lista_cache";
// ¿Pedir el GPS al registrar (entrada/salida)? Una sola preferencia para
// Entrada y Salida: los dos segmentados escriben y leen esta clave, así que
// mover uno mueve el otro.
const REDIR_KEY = "glp_mov_redir";
// Orden de la Lista del día: "pedido" (por día de pedido, el más antiguo
// primero) o "gps" (el escaneo GPS más reciente primero: el que se escaneó
// hace poco es el más fácil de encontrar). Es del celular, como REDIR_KEY.
const ORDEN_LISTA_KEY = "glp_mov_lista_orden";

let _pendientesRows = [];
let _pendientesFiltro = "";
/** Orden de VINs que se pintó por última vez en modo "gps": para no repintar si no cambió. */
let _listaFirma = "";

// Mapa de zonas
let _zonasMapa = null;

// ─── Helpers ──────────────────────────────────────────────────────────

function getMovNombre_() {
  return CORE.state.currentProfile?.nombre || CORE.state.currentProfile?.email || "Movilizador";
}

function fmtDate_(iso) {
  return iso ? fmtShort_(iso) : "—";
}

/**
 * diasDesde_ — días completos transcurridos desde una fecha ISO hasta ahora.
 * null si no hay fecha (VIN sin registro de entrada).
 */
function diasDesde_(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  return ms >= 0 ? Math.floor(ms / 86400000) : 0;
}

/**
 * DIAS_ATRASO — a partir de cuántos días un carro cuenta como atrasado.
 *
 * Lo usan el badge de la tarjeta, el borde rojo de la tarjeta y el corte de
 * los bloques de Calibración, que antes repetían el 2 cada uno por su lado.
 * Si en la práctica resulta muy sensible o muy laxo se cambia solo acá.
 */
const DIAS_ATRASO = 2;

/**
 * badgeDias_ — escala de color según cuánto lleva un carro esperando
 * conversión sin que nadie lo toque: 0 días es normal, de ahí en más es
 * señal de que puede haberse ido a otra área sin que el movilizador se
 * entere.
 */
function badgeDias_(dias) {
  if (dias === null) return "";
  let cls = "movChip--note", label = "Hoy";
  if (dias === 1)                 { cls = "movChip--warn";   label = "1 día"; }
  else if (dias >= DIAS_ATRASO)   { cls = "movChip--danger"; label = `${dias} días`; }
  return `<span class="movChip ${cls}">${icon("timer", 13)}${label}</span>`;
}

/**
 * esHoyPeru_ — ¿la fecha cae en el día de hoy en Lima?
 *
 * Se compara en hora de Perú y no con la del dispositivo: el taller trabaja
 * de madrugada y un teléfono en otra zona horaria contaría el turno de la
 * noche como si fuera de ayer o de mañana.
 */
function esHoyPeru_(iso) {
  if (!iso) return false;
  const fmt = d => d.toLocaleDateString("es-PE", { timeZone: "America/Lima" });
  return fmt(new Date(iso)) === fmt(new Date());
}

/** plDias_ — "hoy" / "1 día" / "N días", para meterlo dentro de una frase. */
function plDias_(dias) {
  if (dias === null) return "";
  if (dias === 0) return "hoy";
  return `${dias} día${dias === 1 ? "" : "s"}`;
}

/**
 * ubicCorta_ — la ubicación en una palabra, como se dice en el patio.
 * "ZONA DE ESPERA DE PINTURA" → "PINTURA", "COLA DE ESPERA REPUESTOS" →
 * "REPUESTOS", "ZONA DE INGRESO" → "INGRESO". Lo que no sigue el patrón
 * ("LISTOS - REVISADO") pasa tal cual.
 */
function ubicCorta_(u) {
  return String(u || "").trim().toUpperCase()
    .replace(/^(ZONA|COLA)\s+DE\s+ESPERA\s+(DE\s+|DEL\s+)?/, "")
    .replace(/^ZONA\s+DE\s+/, "")
    .trim();
}

/**
 * Chip de ubicación ESUM; vacío si no hay.
 *
 * ESUM es la ubicación ADMINISTRATIVA (a qué área o proceso está asignado el
 * carro, la controla la oficina), no dónde está parado. Lleva la etiqueta
 * "ESUM" para que nadie la confunda con el GPS, que es la física (gpsHtml_).
 */
function ubicHtml_(u) {
  const c = ubicCorta_(u);
  return c
    ? `<span class="movUbic" title="ESUM (administrativo): ${escapeHtml(u)}"><span class="movUbicSrc">ESUM</span>${escapeHtml(c)}</span>`
    : "";
}

// ─── ESUM de ahora (carros sin destino) ───────────────────────────────
//
// Un carro trabajado de forma extraordinaria (convertido antes de que
// empezara su proceso en eSUM) llega a Salida sin destino: Apps Script no
// alcanzó a guardar de qué zona venía. Para esos se pregunta a eSUM la zona
// de AHORA (GET /api/movilizador/esum-actual):
//   · ZONA DE INGRESO → se muestra: vuelve a quien lo trajo (VARI)
//   · otra zona, o no está en eSUM → "Consultar ubicación con supervisor"
// Es una consulta aparte del destino: no lo reemplaza ni se guarda.
const ESUM_ACT_TTL_MS = 3 * 60_000;
const ESUM_ACT_ERROR_TTL_MS = 30_000;
const _esumAct = new Map();     // vin → { at, zona, ingreso, encontrado } | { at, error }
let _esumActEnVuelo = null;   // Promise mientras hay una consulta

function esumActualHtml_(vin) {
  const d = _esumAct.get(vin);
  if (!d) return `<span class="movChip">Consultando ESUM…</span>`;
  if (d.error) return `<span class="movChip movChip--warn" title="${escapeHtml(d.error)}">ESUM no respondió · consultar ubicación con supervisor</span>`;
  if (d.ingreso) {
    return `<span class="movUbic" title="ESUM ahora: ${escapeHtml(d.zona)}"><span class="movUbicSrc">ESUM</span>${escapeHtml(ubicCorta_(d.zona))}</span>`;
  }
  const tip = d.encontrado ? `ESUM ahora: ${d.zona || "(sin zona)"}` : "No aparece en eSUM";
  return `<span class="movChip movChip--warn" title="${escapeHtml(tip)}">Consultar ubicación con supervisor</span>`;
}

/** Texto para el resultado del escaneo QR de Salida. */
function esumActualTexto_(vin) {
  const d = _esumAct.get(vin);
  if (!d) return null;
  if (!d.error && d.ingreso) return { tono: "ok", destino: `ESUM: ${ubicCorta_(d.zona)}`, meta: "Sin destino guardado · eSUM lo tiene en ingreso" };
  return { tono: "err", destino: "Consultar ubicación con supervisor", meta: d.error ? "eSUM no respondió" : (d.encontrado ? `Sin destino · eSUM ahora: ${ubicCorta_(d.zona) || "sin zona"}` : "Sin destino · no aparece en eSUM") };
}

/** Pide a eSUM los VINs sin dato (o con dato viejo) y repinta lo que dependa. */
async function cargarEsumActual_(vins, { fresh = false } = {}) {
  const ahora = Date.now();
  const faltan = [...new Set(vins)].filter(v => {
    const d = _esumAct.get(v);
    return fresh || !d || ahora - d.at > (d.error ? ESUM_ACT_ERROR_TTL_MS : ESUM_ACT_TTL_MS);
  });
  if (_esumActEnVuelo) { await _esumActEnVuelo; if (faltan.every(v => _esumAct.has(v))) return; }
  if (!faltan.length) return;
  let listo;
  _esumActEnVuelo = new Promise(r => { listo = r; });
  try {
    const j = await getJSON(`/api/movilizador/esum-actual?vins=${encodeURIComponent(faltan.join(","))}${fresh ? "&fresh=1" : ""}`);
    const at = Date.now();
    for (const v of faltan) {
      const z = j?.zonas?.[v];
      _esumAct.set(v, z ? { at, ...z } : { at, error: "Sin respuesta" });
    }
  } catch (e) {
    const at = Date.now();
    for (const v of faltan) _esumAct.set(v, { at, error: String(e?.message || e) });
  } finally {
    _esumActEnVuelo = null;
    listo();
  }
  renderList3_(_list3Rows);
}

// ─── GPS (ubicación física) ───────────────────────────────────────────
//
// La posición del último escaneo con la app GPS: dónde está el carro de
// verdad, lo que el movilizador usa para encontrarlo. Llega aparte de las
// listas (GET /api/movilizador/gps, que consulta la API del patio con cache):
// las tarjetas se pintan con un hueco [data-gps-vin] y se rellenan cuando
// responde, sin esperar a la API para mostrar la lista.

/** vin → { pos: {zona, fila, maps_url, scanned_at} | null, at } */
const _gps = new Map();
let _gpsCaido = false;
/** Cada cuánto se vuelve a preguntar un VIN mientras su pantalla está abierta. */
const GPS_REFRESCO_MS = 3 * 60_000;
/**
 * Margen para "ya registró el GPS": a veces escanean en la app GPS un momento
 * antes de marcar el ingreso o la salida en GLP, y eso también vale.
 */
const GPS_MARGEN_MS = 15 * 60_000;

/** "hace 5 min", "hace 2 h", "hace 3 d". */
function haceRel_(iso) {
  const ms = Date.now() - Date.parse(iso || "");
  if (!isFinite(ms)) return "";
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} d`;
}

/** "ISLA 20 · F3" / "LAVADO DESPACHO - NV 2 · BAJO TECHO". */
function gpsTexto_(p) {
  const fila = p.fila ? (/^\d+$/.test(p.fila) ? `F${p.fila}` : p.fila) : "";
  return [p.zona || "Sin zona", fila].filter(Boolean).join(" · ");
}

/** Hueco de GPS de una tarjeta. `desde`: ISO del ingreso/salida que el GPS debería ser posterior. */
function gpsHtml_(vin, { desde = "" } = {}) {
  return `<span class="movGpsSlot" data-gps-vin="${escapeHtml(vin)}" data-gps-desde="${escapeHtml(desde || "")}">${gpsInner_(vin, desde)}</span>`;
}

function gpsInner_(vin, desde) {
  const e = _gps.get(vin);
  const registrar = `<button type="button" class="movGpsReg" data-gps-open="${escapeHtml(vin)}">${icon("target", 14)} Registrar GPS</button>`;
  // Lo que está en la cola de guardado manda sobre lo leído.
  const pend = _gpsPend.get(vin);
  if (pend) {
    const dest = pend.datos?.zonaManual || "posición";
    if (pend.estado === "fallo") {
      return `<span class="movChip movChip--danger" title="${escapeHtml(pend.error || "")}">GPS no guardado (${pend.intentos} intentos)</span>${registrar}`;
    }
    const rei = pend.intentos ? ` · intento ${pend.intentos + 1}/${GPS_INTENTOS_MAX}` : "";
    return `<span class="movGps movGps--pend" title="Guardando en la app de GPS${escapeHtml(pend.error ? ` — último error: ${pend.error}` : "")}">⏳ GPS pendiente · ${escapeHtml(dest)}${rei}</span>`;
  }
  // Sin dato todavía: el servidor lo tiene en cola (va en el próximo bloque). Nunca
  // se deja la tarjeta vacía: un hueco en blanco parecía "esto no funciona".
  if (!e) {
    return _gpsCaido
      ? `<span class="movGps movGps--none">${icon("target", 14)}GPS no responde</span>`
      : `<span class="movGps movGps--cargando">${icon("target", 14)}GPS…</span>`;
  }
  const p = e.pos;
  if (!p) {
    return desde
      ? `<span class="movChip movChip--warn">Falta GPS</span>${registrar}`
      : `<span class="movGps movGps--none">${icon("target", 14)}Sin GPS</span>`;
  }
  const viejo = desde && Date.parse(p.scanned_at || "") < Date.parse(desde) - GPS_MARGEN_MS;
  const cuando = haceRel_(p.scanned_at);
  const titulo = `GPS (físico) · escaneado ${p.scanned_at ? new Date(p.scanned_at).toLocaleString("es-PE", { timeZone: "America/Lima" }) : "—"}`;
  // Sin etiqueta "GPS": la zona va de frente. Lo distinguen de ESUM el ícono,
  // el color cian y el tamaño (ESUM es el texto chico con su etiqueta).
  const inner = `${icon("target", 14)}<b>${escapeHtml(gpsTexto_(p))}</b>${cuando ? `<span class="movGpsAt">${cuando}</span>` : ""}${desde && !viejo ? " ✓" : ""}`;
  const cls = `movGps${viejo ? " movGps--viejo" : desde ? " movGps--ok" : ""}`;
  const chip = p.maps_url
    ? `<a class="${cls}" href="${escapeHtml(p.maps_url)}" target="_blank" rel="noopener" title="${escapeHtml(titulo)} — abrir en Maps">${inner}</a>`
    : `<span class="${cls}" title="${escapeHtml(titulo)}">${inner}</span>`;
  return viejo ? `${chip}<span class="movChip movChip--warn">Falta GPS</span>${registrar}` : chip;
}

/** Repinta todos los huecos de GPS a la vista con lo que hay en _gps. */
function pintarGps_() {
  document.querySelectorAll("#viewMOVILIZADOR [data-gps-vin]").forEach(el => {
    el.innerHTML = gpsInner_(el.dataset.gpsVin, el.dataset.gpsDesde);
  });
}

let _gpsEnVuelo = false;
let _gpsRepoll = null;
/** Cada cuánto se vuelve a preguntar por los VINs que el servidor tiene en cola. */
const GPS_REPOLL_MS = 4_000;

/**
 * Pide al servidor la posición de los VINs que no se tienen o están vencidos.
 *
 * El servidor consulta la API GPS en bloques de 50 VINs (~4 s cada uno) y
 * espera unos segundos antes de responder; lo que no alcanzó llega como
 * `pendientes`. Mientras quede algo pendiente se vuelve a preguntar cada
 * GPS_REPOLL_MS y la lista se termina de llenar sola. `fresh` (pocos VINs)
 * salta el cache y espera la respuesta real.
 */
async function cargarGps_(vins, { fresh = false } = {}) {
  const ahora = Date.now();
  const faltan = [...new Set(vins.filter(Boolean))]
    .filter(v => fresh || !_gps.has(v) || ahora - _gps.get(v).at > GPS_REFRESCO_MS);
  if (!faltan.length || (_gpsEnVuelo && !fresh)) return;
  if (!fresh) _gpsEnVuelo = true;
  let quedan = 0;
  try {
    for (let i = 0; i < faltan.length; i += 100) {
      const lote = faltan.slice(i, i + 100);
      const j = await getJSON(`/api/movilizador/gps?vins=${encodeURIComponent(lote.join(","))}${fresh ? "&fresh=1" : ""}`);
      if (!j?.ok) break;
      _gpsCaido = !!j.caido;
      const at = Date.now();
      for (const [vin, pos] of Object.entries(j.gps || {})) _gps.set(vin, { pos, at });
      quedan += (j.pendientes || j.sin_dato || []).length;
      pintarGps_();
    }
  } catch { /* sin GPS no se rompe nada: la lista se ve igual */ }
  finally {
    if (!fresh) _gpsEnVuelo = false;
    pintarGps_();
    // Salidas de hoy se agrupan por "tiene GPS o no": hay que reagrupar.
    renderSalidasHoy_(_salidasHoy);
    // La Lista ordenada por GPS cambia de orden cuando llegan los escaneos.
    reordenarListaPorGps_();
    if (quedan && !fresh && !_gpsRepoll) {
      _gpsRepoll = setTimeout(() => {
        _gpsRepoll = null;
        if (document.visibilityState === "visible") cargarGpsPantalla_().catch(() => {});
      }, GPS_REPOLL_MS);
    }
  }
}

/** VINs con GPS de la pantalla abierta: solo se consulta lo que se está mirando. */
function vinsGpsPantalla_() {
  const abierta = [...document.querySelectorAll("#viewMOVILIZADOR .movScreen")]
    .find(s => s.style.display !== "none")?.id;
  if (abierta === "movScreenLista")   return _pendientesRows.map(r => r.vin);
  if (abierta === "movScreenIngreso") return _list0Rows.filter(r => !r.en_conversion).map(r => r.vin);
  if (abierta === "movScreenSalida")  return [..._list3Rows.map(r => r.vin), ..._salidasHoy.map(r => r.vin)];
  return [];
}

function cargarGpsPantalla_() {
  return cargarGps_(vinsGpsPantalla_());
}

/** "YYYY-MM-DD" del día en Lima. Acepta un ISO o una fecha "YYYY-MM-DD" tal cual. */
function diaLima_(v) {
  if (!v) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  return isNaN(d) ? "" : d.toLocaleDateString("en-CA", { timeZone: "America/Lima" });
}

/**
 * diaInfo_ — de "2026-10-03" a { fecha: "Vie 03 oct", rel: "Hoy", dias: 0 }.
 *
 * Lo comparten la cabecera chica de grupo (dentro de un bloque) y la
 * cabecera grande de bloque de la Lista del día, donde la fecha es el título
 * y el "hace 6 días" es la bajada.
 */
function diaInfo_(ymd) {
  if (!ymd) return { fecha: "Sin fecha", rel: "", dias: null };
  const d = new Date(`${ymd}T12:00:00Z`);
  let fecha = d.toLocaleDateString("es-PE", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "short" })
    .replace(/\./g, "").replace(",", "");
  fecha = fecha.charAt(0).toUpperCase() + fecha.slice(1);
  const dias = Math.round((Date.parse(`${diaLima_(new Date().toISOString())}T12:00:00Z`) - d.getTime()) / 86400000);
  const rel = dias === 0 ? "Hoy" : dias === 1 ? "Ayer" : dias > 1 ? `hace ${dias} días` : "";
  return { fecha, rel, dias };
}

/** Cabecera de un grupo de día: "Hoy · vie 03 oct", "Ayer · …", "Lun 29 sep · hace 6 días". */
function diaHdrHtml_(ymd, n) {
  const { fecha, rel } = diaInfo_(ymd);
  return `
    <div class="movDayHdr">
      <span class="movDayDate">${fecha}</span>
      ${rel ? `<span class="movDayRel">${rel}</span>` : ""}
      <span class="movDayCount">${n}</span>
    </div>`;
}

/**
 * bloque_ — una caja cerrada con cabecera gruesa de color por grupo.
 *
 * Antes los grupos eran una línea de texto entre listas y con la pantalla
 * llena se perdía de vista en qué grupo iba uno. Ahora cada grupo es una
 * caja con su color, su número grande y una frase que dice en palabras qué
 * hay que hacer con esos carros: lo primero que se lee es el grupo, y el VIN
 * viene después.
 *
 * Lo usan las cuatro pantallas (Lista, Ingreso, Calibración y Salida), así
 * que el movilizador aprende el patrón una sola vez. `n` en null deja la
 * cabecera sin la pastilla del número.
 */
function bloque_(mod, ic, titulo, sub, n, cuerpo) {
  return `
    <section class="dataBlock movBlock--${mod}">
      <div class="dataBlock__hdr">
        <span class="dataBlock__icon" aria-hidden="true">${icon(ic, 22)}</span>
        <div class="dataBlock__text">
          <span class="dataBlock__title">${titulo}</span>
          ${sub ? `<span class="dataBlock__sub">${sub}</span>` : ""}
        </div>
        ${n == null ? "" : `<span class="dataBlock__count">${n}</span>`}
      </div>
      <div class="dataBlock__body">${cuerpo}</div>
    </section>`;
}

/** Agrupa filas por día (en el orden en que vienen) → [[ymd, filas], ...]. */
function porDia_(rows, campo) {
  const grupos = new Map();
  for (const r of rows) {
    const k = diaLima_(r[campo]);
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(r);
  }
  return [...grupos];
}

/** "14:20" en hora de Lima. */
function horaLima_(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleTimeString("es-PE", { timeZone: "America/Lima", hour: "2-digit", minute: "2-digit" });
}

function setBadge_(id, count) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = count > 0 ? String(count) : "";
  el.style.display = count > 0 ? "inline-flex" : "none";
}

// ─── Render ───────────────────────────────────────────────────────────

let _list0Rows = [];
let _salidasHoy = [];

function renderList0_(rows) {
  _list0Rows = rows || [];
  const box = document.getElementById("movPanel0Body");
  if (!box) return;

  const countEspera     = rows.filter(r => !r.en_conversion).length;
  const countConversion = rows.filter(r =>  r.en_conversion).length;

  // Badge naranja = en espera, badge azul = en conversión
  setBadge_("movBadge0",      countEspera);
  setBadge_("movBadge0conv",  countConversion);

  // Los tres números de la cabecera de Ingreso. Suman entre sí a propósito:
  // "en espera" y "en conversión" no se solapan, así que el total es el parque
  // que hay ahora mismo en el taller. Los ingresados hoy van aparte en la
  // línea de abajo porque un carro registrado hoy puede estar ya en conversión
  // y sumarlo aquí lo contaría dos veces.
  const setNum_ = (id, n) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(n);
  };
  setNum_("movStatEspera",     countEspera);
  setNum_("movStatConversion", countConversion);
  setNum_("movStatTotal",      rows.length);

  // Tres grupos, en el orden en que se pintan:
  //   · sin zona — registrado y nadie lo ha puesto en ningún sitio: el que
  //     lleva días así es el que otra área pudo haberse llevado
  //   · en zona y sin técnicos — colocado en una plaza, esperando su dupla
  //   · en conversión — con OT abierta, técnicos encima
  const enZona     = rows.filter(r => !r.en_conversion &&  r.zona);
  const sinZona    = rows.filter(r => !r.en_conversion && !r.zona);
  const conversion = rows.filter(r =>  r.en_conversion);

  const hoy = rows.filter(r => esHoyPeru_(r.fecha_entrada)).length;
  const hintEl = document.getElementById("movIngresoStatsHint");
  if (hintEl) {
    hintEl.textContent = rows.length
      ? `${hoy} ingresado${hoy !== 1 ? "s" : ""} hoy` +
        (enZona.length ? ` · ${enZona.length} en zona esperando técnicos` : "")
      : "";
  }

  if (!rows.length) {
    box.innerHTML = `<div class="movEmpty">Sin vehículos en espera de conversión.</div>`;
    return;
  }

  /** Fila "Zona 11 · desde 15:20 · Carlos" del timeline de la tarjeta. */
  const zonaRowHtml = (z) => {
    if (!z) return "";
    const nombre = z.id === "LIBRE" ? "Zona libre" : nombreZona_(z.id);
    const dz = diasDesde_(z.desde);
    const cuando = !z.desde ? ""
      : esHoyPeru_(z.desde) ? `hoy ${horaLima_(z.desde)}`
      : `${fmtDate_(z.desde)} · ${plDias_(dz)}`;
    return `
      <div class="movTimelineRow">
        <span class="movTimelineIcon" aria-hidden="true">${icon("mapPin", 14)}</span>
        <span class="movTimelineLabel">En plaza</span>
        <span class="movZonaTag">${nombre}</span>
        ${cuando || z.por
          ? `<span class="movPor">${[cuando, z.por && escapeHtml(z.por.split(/\s+/)[0])].filter(Boolean).join(" · ")}</span>`
          : ""}
      </div>`;
  };

  const ingresoRowHtml = (r) => {
    const d = diasDesde_(r.fecha_entrada);
    return `
      <div class="movTimelineRow">
        <span class="movTimelineIcon" aria-hidden="true">${icon("trayIn", 14)}</span>
        <span class="movTimelineLabel">Ingreso</span>
        ${r.fecha_entrada
          ? `<span class="movFecha">${fmtDate_(r.fecha_entrada)}</span><span class="movPor">${plDias_(d)}${r.registrado_por ? ` · ${escapeHtml(r.registrado_por)}` : ""}</span>`
          : `<span class="movCardNoReg">Sin registro</span>`}
      </div>`;
  };

  /** Delantero y tanquero; el lado que ya cerró lleva ✓. */
  const tecnicosHtml = (t) => {
    if (!t) return "";
    const lado = (rol, n, fin) => n
      ? `<span class="movTec${fin ? " movTec--fin" : ""}">${rol} ${escapeHtml(n)}${fin ? " ✓" : ""}</span>`
      : `<span class="movTec movTec--falta">${rol} —</span>`;
    return `<div class="movTecs">${lado("Del.", t.delantero, t.delantero_fin)}${lado("Tanq.", t.tanquero, t.tanquero_fin)}</div>`;
  };

  // Sin zona: agrupado por día de ingreso, la fecha va en la cabecera del
  // grupo y la tarjeta dice hora, quién, la ubicación ESUM y la del GPS. El
  // GPS se compara con la hora del ingreso: si el último escaneo es anterior,
  // el movilizador trajo el carro pero no registró dónde lo dejó.
  const sinZonaCard = (r) => {
    const dias = diasDesde_(r.fecha_entrada);
    return `
    <div class="movCard${dias >= DIAS_ATRASO ? " movCard--late" : ""}">
      <div class="movCardTop">
        <span class="movVin">${escapeHtml(r.vin)}</span>
        ${badgeDias_(dias)}
      </div>
      <div class="movCardMeta">
        ${ubicHtml_(r.ubicacion)}
        ${r.fecha_entrada
          ? `<span class="movHora">${horaLima_(r.fecha_entrada)}</span>${r.registrado_por ? `<span class="movPor">${escapeHtml(r.registrado_por)}</span>` : ""}`
          : `<span class="movCardNoReg">Sin registro de entrada</span>`}
      </div>
      <div class="movCardMeta">${gpsHtml_(r.vin, { desde: r.fecha_entrada })}</div>
    </div>`;
  };

  // En zona: el reloj que importa es el de la plaza, no el del ingreso. Un
  // carro que entró hace 3 días y lo pusieron en zona hace una hora no está
  // olvidado — se dicen las dos fechas para que se vea la diferencia.
  const enZonaCard = (r) => `
    <div class="movCard movCard--zona">
      <div class="movCardTop">
        <span class="movVin">${escapeHtml(r.vin)}</span>
        <span class="movChip movChip--warn">${icon("users", 13)}Sin técnicos</span>
      </div>
      <div class="movTimeline">
        ${zonaRowHtml(r.zona)}
        ${ingresoRowHtml(r)}
      </div>
      <div class="movCardMeta">${ubicHtml_(r.ubicacion)}${gpsHtml_(r.vin, { desde: r.fecha_entrada })}</div>
    </div>`;

  const convCard = (r) => `
    <div class="movCard movCard--conv">
      <div class="movCardTop">
        <span class="movVin">${escapeHtml(r.vin)}</span>
        <span class="movChip movChip--note movChip--live">En conversión</span>
      </div>
      ${tecnicosHtml(r.tecnicos)}
      <div class="movTimeline">
        ${zonaRowHtml(r.zona)}
        ${ingresoRowHtml(r)}
      </div>
    </div>`;

  // El orden va de lo que falta hacer a lo que ya está hecho. Los sin zona
  // van primero porque son los únicos que piden una acción ahora mismo:
  // están en el taller y nadie los ha puesto todavía en una plaza.
  let html = "";
  if (sinZona.length) {
    html += bloque_("sinzona", "car", "Sin zona asignada",
      "Falta llevarlos a una plaza", sinZona.length,
      porDia_(sinZona, "fecha_entrada").map(([dia, filas]) => `
        <section class="movDayGroup">
          ${diaHdrHtml_(dia, filas.length)}
          <div class="movCardList">${filas.map(sinZonaCard).join("")}</div>
        </section>`).join(""));
  }
  if (enZona.length) {
    html += bloque_("zona", "mapPin", "Ya en su plaza",
      "Esperando que lleguen los técnicos", enZona.length,
      `<div class="movCardList">${enZona.map(enZonaCard).join("")}</div>`);
  }
  if (conversion.length) {
    html += bloque_("conv", "wrench", "En conversión",
      "Los técnicos ya están trabajando", conversion.length,
      `<div class="movCardList">${conversion.map(convCard).join("")}</div>`);
  }
  box.innerHTML = html;
}

/**
 * renderOlvidados_ — VINs registrados hace más de MOV_VENTANA_TRASLADOS_DIAS
 * que siguen sin cerrarse.
 *
 * Van en un panel aparte y plegado en vez de mezclados en Ingreso: casi
 * siempre son carros que salieron sin que nadie registrara la salida, y
 * ensuciaban la lista del día con meses de historia. Pero tampoco pueden
 * desaparecer solos — el movilizador es el único que puede saber si alguno
 * sigue de verdad en el patio.
 */
function renderOlvidados_(rows) {
  const panel = document.getElementById("movPanelOlvidados");
  const box   = document.getElementById("movPanelOlvidadosBody");
  const hint  = document.getElementById("movOlvidadosHint");
  if (!panel || !box) return;

  if (!rows?.length) {
    panel.style.display = "none";
    box.innerHTML = "";
    return;
  }
  panel.style.display = "";
  if (hint) hint.textContent = `${rows.length} sin cerrar — revisar si ya salieron`;

  box.innerHTML = `
    <div class="movCardList">
      ${rows.map(r => `
        <div class="movCard">
          <div class="movCardTop">
            <span class="movVin">${escapeHtml(r.vin)}</span>
            <span class="movChip movChip--warn">${escapeHtml(String(r.estado || "").replace(/_/g, " "))}</span>
          </div>
          <div class="movCardMeta">
            <span class="movFecha">${r.fecha ? fmtDate_(r.fecha) : "Sin fecha"}</span>
            ${r.registrado_por ? `<span class="movPor">${escapeHtml(r.registrado_por)}</span>` : ""}
          </div>
        </div>
      `).join("")}
    </div>
  `;
}

// ─── Lista cache (localStorage) ─────────────────────────────────────

function saveListaCache_(rows) {
  try {
    localStorage.setItem(LISTA_CACHE_KEY, JSON.stringify({ rows, savedAt: new Date().toISOString() }));
  } catch {}
}

function loadListaCache_() {
  try { return JSON.parse(localStorage.getItem(LISTA_CACHE_KEY) || "null"); } catch { return null; }
}

function showCacheBanner_(savedAt) {
  const banner = document.getElementById("movCacheBanner");
  if (!banner) return;
  const d = savedAt ? new Date(savedAt) : null;
  const label = d ? d.toLocaleString("es-PE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "?";
  banner.style.display = "";
  banner.textContent = `Sin conexión — mostrando lista guardada el ${label}`;
}

function hideCacheBanner_() {
  const banner = document.getElementById("movCacheBanner");
  if (banner) banner.style.display = "none";
}

function updateGuardarBtn_(savedAt) {
  const btn = document.getElementById("btnMovGuardarLista");
  if (!btn) return;
  if (savedAt) {
    const d = new Date(savedAt);
    const t = d.toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" });
    btn.title = `Lista guardada a las ${t}`;
    btn.classList.add("movDownloadBtnSaved");
  } else {
    btn.title = "Guardar lista en el celular";
    btn.classList.remove("movDownloadBtnSaved");
  }
}

// ─── Preferencia de redirección al GPS ─────────────────────────────
//
// Vive en localStorage: es del dispositivo, no de la cuenta. El movilizador
// usa siempre el mismo celular y la elección tiene que sobrevivir al cierre de
// la app — se guarda hasta que él mismo la cambie.

/** Default true: hasta ahora SIEMPRE redirigía, y nadie debe perder el GPS por actualizar. */
function getRedir_() {
  try { return localStorage.getItem(REDIR_KEY) !== "0"; } catch { return true; }
}

function setRedir_(on) {
  try { localStorage.setItem(REDIR_KEY, on ? "1" : "0"); } catch {}
  paintRedir_();
}

/** Deja los DOS segmentados mostrando lo que está guardado. */
function paintRedir_() {
  const on = getRedir_();
  document.querySelectorAll(".movRedirOpt").forEach(b => {
    const activo = (b.dataset.val === "1") === on;
    b.classList.toggle("movRedirOptOn", activo);
    b.setAttribute("aria-pressed", activo ? "true" : "false");
  });
}

// ─── Offline queue ─────────────────────────────────────

function getOfflineQueue_() {
  try { return JSON.parse(localStorage.getItem(OFFLINE_KEY) || "[]"); } catch { return []; }
}
function saveOfflineQueue_(q) {
  try { localStorage.setItem(OFFLINE_KEY, JSON.stringify(q)); } catch {}
}
function addToOfflineQueue_(vin) {
  const q = getOfflineQueue_();
  if (!q.find(i => i.vin === vin))
    q.push({ vin, accion: "REGISTRAR_ENTRADA", usuario: getMovNombre_(), ts: Date.now() });
  saveOfflineQueue_(q);
  updateOfflineBanner_();
}
function removeFromOfflineQueue_(vin) {
  saveOfflineQueue_(getOfflineQueue_().filter(i => i.vin !== vin));
  updateOfflineBanner_();
}
function updateOfflineBanner_() {
  const q = getOfflineQueue_();
  const banner = document.getElementById("movOfflineBanner");
  const countEl = document.getElementById("movOfflineCount");
  if (!banner) return;
  banner.style.display = q.length ? "" : "none";
  if (countEl) countEl.textContent = String(q.length);
}
async function drainOfflineQueue_() {
  const q = getOfflineQueue_();
  if (!q.length || !navigator.onLine) return;
  const synced = [];
  for (const item of q) {
    try {
      const j = await postJSON("/api/movilizador/traslado", { vin: item.vin, accion: item.accion, usuario: item.usuario });
      if (j?.ok) {
        synced.push(item.vin);
        if (item.accion === "REGISTRAR_ENTRADA") marcarGpsGlp_(item.vin);
      }
    } catch { /* keep for next retry */ }
  }
  if (synced.length) {
    saveOfflineQueue_(getOfflineQueue_().filter(i => !synced.includes(i.vin)));
    updateOfflineBanner_();
  }
}

// ─── Pendientes por registrar ────────────────────────────────────────

function renderPendientesRegistrar_(rows) {
  _pendientesRows = rows || [];
  updateOfflineBanner_();

  // Badge en la tab Lista
  setBadge_("movBadgeLista", _pendientesRows.length);
  setBadge_("movBadgePendientes", _pendientesRows.length);

  // Re-aplicar filtro de búsqueda actual
  applyPendientesFiltro_(_pendientesFiltro);
}

function renderPendientesBody_(filtered) {
  const box = document.getElementById("movPendientesBody");
  const subHdr = document.getElementById("movPendientesSubHdr");

  const total = _pendientesRows.length;
  const showing = filtered.length;

  if (subHdr) {
    if (!total) {
      subHdr.textContent = "";
    } else if (_pendientesFiltro && showing !== total) {
      subHdr.textContent = `${showing} resultado${showing !== 1 ? "s" : ""} de ${total} pendiente${total !== 1 ? "s" : ""}`;
    } else {
      subHdr.textContent = `${total} vehículo${total !== 1 ? "s" : ""} por registrar`;
    }
  }

  if (!box) return;

  // Con una observación a medio escribir no se repinta: el poll pasa cada
  // pocos segundos y borraría lo que el movilizador está tecleando. Se repinta
  // al cerrar el editor (closeObsEditor_).
  if (_obsEditVin) { _pendientesDirty = true; return; }
  _pendientesDirty = false;

  if (!filtered.length) {
    box.innerHTML = `<div class="movEmpty">${
      total ? "Ningún VIN coincide con la búsqueda." : "Todos los carros ya están registrados."
    }</div>`;
    return;
  }

  if (getOrdenLista_() === "gps") {
    // Por GPS: el escaneo más reciente primero, porque es el carro que más
    // fácil se encuentra. Sin día de cabecera, así que cada tarjeta dice de
    // qué día es el pedido. Los que no tienen GPS (o aún cargan) van al final
    // en el orden de pedido.
    const g = ordenPorGps_(filtered);
    _listaFirma = firmaGps_(g);
    const lista = filas => `<div class="movCardList">${filas.map(r => pendienteCardHtml_(r, { conPedido: true })).join("")}</div>`;
    box.innerHTML =
      (g.con.length ? bloque_("listo", "target", "Por GPS reciente", "Escaneados hace poco: más fáciles de encontrar", g.con.length, lista(g.con)) : "") +
      (g.cargando.length ? bloque_("dia", "target", "GPS cargando…", "Se acomodan solos cuando llega el GPS", g.cargando.length, lista(g.cargando)) : "") +
      (g.sin.length ? bloque_("dia", "target", "Sin GPS", "Nunca escaneados: hay que buscarlos", g.sin.length, lista(g.sin)) : "");
    return;
  }
  _listaFirma = "";

  // Un bloque por día de lista. El día es el grupo que importa acá: la fecha
  // es el título de la caja y la bajada dice cuánto lleva esperando. Los de
  // días anteriores van en rojo — cualquier carro que no se trajo el día que
  // tocaba es un pendiente, no un dato más de la lista.
  box.innerHTML = porDia_(filtered, "fecha").map(([dia, filas]) => {
    const { fecha, rel, dias } = diaInfo_(dia);
    const hoy = dias === 0;
    const sub = dias === null ? "Sin fecha en la lista"
      : hoy ? "Los de hoy"
      : `${rel} — siguen sin traerse`;
    return bloque_(hoy ? "dia" : "diaatraso", "clipboardList", fecha, sub, filas.length,
      `<div class="movCardList">${filas.map(pendienteCardHtml_).join("")}</div>`);
  }).join("");
}

/**
 * Lista por GPS: { con: más reciente primero, cargando: aún sin respuesta,
 * sin: la API dice que nunca se escanearon }. `cargando` y `sin` conservan el
 * orden de pedido.
 */
function ordenPorGps_(rows) {
  const ms = r => Date.parse(_gps.get(r.vin)?.pos?.scanned_at || "");
  const con = rows.filter(r => isFinite(ms(r))).sort((a, b) => ms(b) - ms(a));
  const cargando = rows.filter(r => !_gps.has(r.vin));
  const sin = rows.filter(r => _gps.has(r.vin) && !isFinite(ms(r)));
  return { con, cargando, sin };
}

function firmaGps_({ con, cargando, sin }) {
  return [con, cargando, sin].map(g => g.map(r => r.vin).join(",")).join("|");
}

/**
 * Tras llegar GPS nuevo: repinta la Lista solo si está ordenada por GPS y el
 * orden cambió. No repinta con un "¿Confirmar ingreso?" abierto, para no
 * cerrárselo al movilizador en la mano; el próximo GPS o poll lo acomoda.
 */
function reordenarListaPorGps_() {
  if (getOrdenLista_() !== "gps" || _obsEditVin) return;
  if ([...document.querySelectorAll("#movPendientesBody .movPendienteConfirmRow")].some(el => el.style.display !== "none")) return;
  if (firmaGps_(ordenPorGps_(filtrarPendientes_())) !== _listaFirma) applyPendientesFiltro_(_pendientesFiltro);
}

/** "Pedido vie 06 nov" / "Pedido mié 04 nov · hace 2 días" (en rojo si no es de hoy). */
function pedidoHtml_(ymdRaw) {
  const ymd = diaLima_(ymdRaw);
  if (!ymd) return "";
  const { fecha, rel, dias } = diaInfo_(ymd);
  const atraso = dias > 0;
  return `<span class="movPedido${atraso ? " movPedido--atraso" : ""}">Pedido ${escapeHtml(fecha)}${atraso && rel ? ` · ${escapeHtml(rel)}` : ""}</span>`;
}

function pendienteCardHtml_(r, { conPedido = false } = {}) {
  const vin = escapeHtml(r.vin);
  return `
    <div class="movCard movPendienteCard${r.observacion ? " movCard--obs" : ""}" id="movPCard_${vin}">
      <div class="movCardTop">
        <span class="movVin">${vin}</span>
        ${ubicHtml_(r.ubicacion)}
      </div>
      <div class="movCardMeta">${gpsHtml_(r.vin)}${conPedido ? pedidoHtml_(r.fecha) : ""}</div>
      <div class="movObsSlot" id="movObsSlot_${vin}">${obsHtml_(r)}</div>
      <div class="movPendienteConfirmRow" id="movPConfirm_${vin}" style="display:none;">
        <span class="movConfirmQ">¿Confirmar ingreso a GLP?</span>
        <div class="movBtnPair">
          <button class="movBtnPrimary movBtnConfirmarIngreso" data-vin="${vin}" type="button">${icon("check", 16)} Sí, confirmar</button>
          <button class="movBtnGhost movBtnCancelarIngreso" data-vin="${vin}" type="button">No</button>
        </div>
      </div>
      <div class="movBtnPair movPendienteActions">
        <button class="movBtnRegistrarPendiente" data-vin="${vin}" type="button">
          ${icon("trayIn", 16)} Registrar ingreso
        </button>
        ${r.observacion ? "" : `<button class="movObsAddBtn" data-obs-vin="${vin}" type="button" title="Anotar por qué no se ha traído">${icon("note", 16)} Nota</button>`}
      </div>
    </div>`;
}

/** La observación guardada: se toca para editarla. */
function obsHtml_(r) {
  const o = r.observacion;
  if (!o?.texto) return "";
  const quien = [o.por, o.at ? `${fmtDate_(o.at)}` : ""].filter(Boolean).join(" · ");
  return `
    <button class="movObs" data-obs-vin="${escapeHtml(r.vin)}" type="button" title="Editar observación">
      <span class="movObsIcon" aria-hidden="true">${icon("note", 16)}</span>
      <span class="movObsBody">
        <span class="movObsText">${escapeHtml(o.texto)}</span>
        ${quien ? `<span class="movObsBy">${escapeHtml(quien)}</span>` : ""}
      </span>
      <span class="movObsEdit" aria-hidden="true">${icon("pencil", 14)}</span>
    </button>`;
}

function filtrarPendientes_() {
  const q = _pendientesFiltro;
  return q
    ? _pendientesRows.filter(r =>
        r.vin.includes(q) ||
        (r.ubicacion || "").toUpperCase().includes(q) ||
        (_gps.get(r.vin)?.pos?.zona || "").toUpperCase().includes(q) ||
        (r.observacion?.texto || "").toUpperCase().includes(q)
      )
    : _pendientesRows;
}

function applyPendientesFiltro_(q) {
  _pendientesFiltro = String(q || "").toUpperCase().trim();
  renderPendientesBody_(filtrarPendientes_());
}

// ─── Orden de la Lista (preferencia del celular) ──────────────────────

function getOrdenLista_() {
  try { return localStorage.getItem(ORDEN_LISTA_KEY) === "gps" ? "gps" : "pedido"; } catch { return "pedido"; }
}

function setOrdenLista_(orden) {
  try { localStorage.setItem(ORDEN_LISTA_KEY, orden === "gps" ? "gps" : "pedido"); } catch {}
  paintOrdenLista_();
  applyPendientesFiltro_(_pendientesFiltro);
}

function paintOrdenLista_() {
  const orden = getOrdenLista_();
  document.querySelectorAll(".movOrdenOpt").forEach(b => {
    const activo = b.dataset.orden === orden;
    b.classList.toggle("movRedirOptOn", activo);
    b.setAttribute("aria-pressed", activo ? "true" : "false");
  });
}

// ─── Observaciones (por qué un carro de la lista no se ha traído) ──────

const OBS_RAPIDAS = ["Desarmado", "En otra zona", "No ubicado", "Lo tiene otra área"];
let _obsEditVin = null;
let _pendientesDirty = false;

function openObsEditor_(vin) {
  if (_obsEditVin && _obsEditVin !== vin) closeObsEditor_();
  const slot = document.getElementById(`movObsSlot_${vin}`);
  if (!slot) return;
  _obsEditVin = vin;
  const actual = _pendientesRows.find(r => r.vin === vin)?.observacion?.texto || "";
  document.querySelector(`#movPCard_${CSS.escape(vin)} .movObsAddBtn`)?.setAttribute("hidden", "");
  slot.innerHTML = `
    <div class="movObsEditor">
      <div class="movObsQuick">
        ${OBS_RAPIDAS.map(t => `<button type="button" class="movObsQuickBtn" data-obs-quick="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join("")}
      </div>
      <input class="movObsInput" type="text" maxlength="200" value="${escapeHtml(actual)}"
        placeholder="¿Por qué no se ha traído?" autocomplete="off" />
      <div class="movObsErr" aria-live="polite"></div>
      <div class="movBtnPair">
        <button type="button" class="movBtnPrimary movObsSave" data-vin="${escapeHtml(vin)}">Guardar</button>
        ${actual ? `<button type="button" class="movBtnGhost movBtnGhost--danger movObsDel" data-vin="${escapeHtml(vin)}" title="Borrar observación">${icon("trash", 16)}</button>` : ""}
        <button type="button" class="movBtnGhost movObsCancel">Cancelar</button>
      </div>
    </div>`;
  const inp = slot.querySelector(".movObsInput");
  inp?.focus();
  inp?.setSelectionRange?.(inp.value.length, inp.value.length);
}

function closeObsEditor_() {
  _obsEditVin = null;
  // Repinta siempre: además de lo que el poll dejó pendiente, devuelve la
  // tarjeta abierta a su estado normal (nota guardada o botón "Nota").
  applyPendientesFiltro_(_pendientesFiltro);
}

async function saveObs_(vin, texto) {
  const slot = document.getElementById(`movObsSlot_${vin}`);
  const errEl = slot?.querySelector(".movObsErr");
  const btn = slot?.querySelector(".movObsSave");
  if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
  try {
    const j = await postJSON("/api/movilizador/observacion", { vin, texto, usuario: getMovNombre_() });
    if (!j?.ok) throw new Error(j?.error || "No se pudo guardar");
    const row = _pendientesRows.find(r => r.vin === vin);
    if (row) row.observacion = j.observacion || null;
    saveListaCache_(_pendientesRows);
    closeObsEditor_();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = "Guardar"; }
    if (errEl) errEl.textContent = navigator.onLine ? (e.message || "Error") : "Sin conexión — no se guardó.";
  }
}

function bindObs_() {
  const screen = document.getElementById("movScreenLista");
  if (!screen || screen.dataset.obsBound) return;
  screen.dataset.obsBound = "1";

  screen.addEventListener("click", e => {
    const abrir = e.target.closest("[data-obs-vin]");
    if (abrir) { openObsEditor_(abrir.dataset.obsVin); return; }
    const quick = e.target.closest("[data-obs-quick]");
    if (quick) {
      const inp = quick.closest(".movObsEditor")?.querySelector(".movObsInput");
      if (inp) { inp.value = quick.dataset.obsQuick; inp.focus(); }
      return;
    }
    const save = e.target.closest(".movObsSave");
    if (save) {
      const inp = save.closest(".movObsEditor")?.querySelector(".movObsInput");
      saveObs_(save.dataset.vin, inp?.value || "").catch(() => {});
      return;
    }
    const del = e.target.closest(".movObsDel");
    if (del) { saveObs_(del.dataset.vin, "").catch(() => {}); return; }
    if (e.target.closest(".movObsCancel")) closeObsEditor_();
  });

  screen.addEventListener("keydown", e => {
    if (!e.target.classList?.contains("movObsInput")) return;
    if (e.key === "Enter") { e.preventDefault(); saveObs_(_obsEditVin, e.target.value).catch(() => {}); }
    else if (e.key === "Escape") closeObsEditor_();
  });
}

function downloadListaPendientes_() {
  if (!_pendientesRows.length) {
    const s = document.getElementById("movStatus");
    if (s) s.textContent = "Sin datos para descargar.";
    return;
  }
  exportCsv_({
    filename: `pendientes_glp_${new Date().toISOString().slice(0, 10)}.csv`,
    headers: ["VIN", "FECHA", "UBICACION_ESUM", "GPS_ZONA", "GPS_FILA", "GPS_ESCANEO"],
    rows: _pendientesRows.map(r => {
      const p = _gps.get(r.vin)?.pos;
      return [r.vin, r.fecha || "", r.ubicacion || "", p?.zona || "", p?.fila || "", p?.scanned_at || ""];
    }),
  });
}

function showPendienteConfirmRow_(vin) {
  const row = document.getElementById(`movPConfirm_${vin}`);
  const btn = document.querySelector(`#movPCard_${vin} .movBtnRegistrarPendiente`);
  if (row) row.style.display = "";
  if (btn) btn.style.display = "none";
  // Auto-cancel after 8 s if user doesn't act
  setTimeout(() => hidePendienteConfirmRow_(vin), 8000);
}

function hidePendienteConfirmRow_(vin) {
  const row = document.getElementById(`movPConfirm_${vin}`);
  const btn = document.querySelector(`#movPCard_${vin} .movBtnRegistrarPendiente`);
  if (row) row.style.display = "none";
  if (btn) btn.style.display = "";
}

async function confirmarIngresoPendiente_(vin) {
  const vinClean = String(vin || "").trim().toUpperCase();
  if (!vinClean) return;

  const btnConfirm = document.querySelector(`.movBtnConfirmarIngreso[data-vin="${CSS.escape(vinClean)}"]`);
  const statusEl = document.getElementById("movStatus");

  if (btnConfirm) { btnConfirm.disabled = true; btnConfirm.textContent = "Guardando…"; }

  if (!navigator.onLine) {
    addToOfflineQueue_(vinClean);
    hidePendienteConfirmRow_(vinClean);
    if (statusEl) statusEl.textContent = `📶 Sin conexión — ${vinClean} guardado localmente.`;
    if (btnConfirm) { btnConfirm.disabled = false; btnConfirm.textContent = "Sí, confirmar"; }
    return;
  }

  try {
    const j = await postJSON("/api/movilizador/traslado", {
      vin: vinClean,
      accion: "REGISTRAR_ENTRADA",
      usuario: getMovNombre_(),
    });
    if (!j?.ok) throw new Error(j?.error || "Error al guardar");
    removeFromOfflineQueue_(vinClean);
    marcarGpsGlp_(vinClean);
    if (statusEl) statusEl.textContent = `✓ ${vinClean} registrado en GLP.`;
    await refreshAll_();
    // Ya no se pregunta la zona al registrar la entrada (2026-11-12). El
    // selector que salía aquí asignaba con un toque, sin confirmar, y casi
    // siempre caía en una plaza ocupada (31 de 37 en dos semanas, sobre todo
    // Z7/Z8): desplazaba al carro que estaba y lo dejaba fantasma. El carro se
    // ubica desde el mapa, tocando la plaza.
  } catch (e) {
    // Network failure → save offline
    if (!navigator.onLine || /fetch|network|failed/i.test(e.message)) {
      addToOfflineQueue_(vinClean);
      hidePendienteConfirmRow_(vinClean);
      if (statusEl) statusEl.textContent = `📶 Sin conexión — ${vinClean} guardado localmente.`;
      if (btnConfirm) { btnConfirm.disabled = false; btnConfirm.textContent = "Sí, confirmar"; }
    } else {
      if (btnConfirm) { btnConfirm.disabled = false; btnConfirm.textContent = "Sí, confirmar"; }
      if (statusEl) statusEl.textContent = `Error: ${e.message}`;
    }
  }
}

// QR for pendientes: show result card
function showPendientesQrCard_(vin) {
  const vinClean = String(vin || "").trim().toUpperCase();
  const card = document.getElementById("movPendientesQrCard");
  const vinEl = document.getElementById("movPendientesQrVin");
  const ubicEl = document.getElementById("movPendientesQrUbic");
  const msgEl = document.getElementById("movPendientesQrMsg");
  const confirmBtns = document.getElementById("movPendientesQrConfirmBtns");
  const confirmBtn = document.getElementById("btnMovPendientesConfirmarQr");
  if (!card) return;

  const found = _pendientesRows.find(r => r.vin === vinClean);

  if (vinEl) vinEl.textContent = vinClean;
  if (ubicEl) ubicEl.innerHTML = ubicCorta_(found?.ubicacion)
    ? `<span class="movUbicSrc">ESUM</span>${escapeHtml(ubicCorta_(found.ubicacion))}` : "";
  const gpsEl = document.getElementById("movPendientesQrGps");
  // Con el día de pedido al lado: al buscar carros en el patio importa saber
  // de qué lista es, no solo dónde dice ESUM que está.
  if (gpsEl) gpsEl.innerHTML = gpsHtml_(vinClean) + (found ? pedidoHtml_(found.fecha) : "");
  cargarGps_([vinClean]).catch(() => {});
  if (msgEl) msgEl.textContent = found
    ? (found.observacion?.texto ? `Nota: ${found.observacion.texto}` : "")
    : "Este VIN no está en la lista de pendientes.";
  if (msgEl) msgEl.classList.toggle("movPendientesQrMsg--err", !found);
  if (confirmBtns) confirmBtns.style.display = found ? "" : "none";
  if (confirmBtn) confirmBtn.dataset.vin = vinClean;

  card.style.display = "";

  // Scroll to card
  setTimeout(() => card.scrollIntoView({ behavior: "smooth", block: "nearest" }), 80);
}

function hidePendientesQrCard_() {
  const card = document.getElementById("movPendientesQrCard");
  if (card) card.style.display = "none";
}

async function confirmarIngresoPendienteQr_() {
  const btn = document.getElementById("btnMovPendientesConfirmarQr");
  const vin = btn?.dataset?.vin;
  if (!vin) return;
  hidePendientesQrCard_();
  // Re-use the same confirm logic; pass a temporary button element
  const tmpBtn = { disabled: false, textContent: "" };
  await confirmarIngresoPendiente_(vin);
}

let _list2Rows = [];
let _calibFiltro = "";
let _list3Rows = [];

/**
 * renderList2_ — Pendientes de calibración: convertidos y sin calidad.
 *
 * Panel de solo lectura. El movilizador dejó de registrar el traslado a zona
 * de espera, así que aquí no hay nada que pulsar: el carro entra cuando su
 * conversión termina y sale cuando calidad le abre su OT.
 *
 * Dos relojes por carro. El de conversión es el que importa para calidad; el
 * de ingreso delata al que lleva semanas en el taller sin que nadie lo cierre.
 */
function renderList2_(rows) {
  _list2Rows = rows || [];
  // Los badges cuentan SIEMPRE el total, no lo que deja ver la búsqueda: son
  // el aviso de cuántos hay pendientes, no de cuántos se están mirando.
  setBadge_("movBadge2", _list2Rows.length);
  updateHubModuleBadge("MOVILIZADOR", _list2Rows.length);

  // Re-aplicar el filtro actual: el poll repinta cada pocos segundos y sin
  // esto la búsqueda del movilizador se borraría sola mientras escribe.
  applyCalibFiltro_(_calibFiltro);
}

function applyCalibFiltro_(q) {
  _calibFiltro = String(q || "").toUpperCase().trim();
  const filtered = _calibFiltro
    ? _list2Rows.filter(r => r.vin.toUpperCase().includes(_calibFiltro))
    : _list2Rows;
  renderList2Body_(filtered);
}

function renderList2Body_(filtered) {
  const box = document.getElementById("movPanel2Body");
  const subHdr = document.getElementById("movCalibSubHdr");

  const total = _list2Rows.length;
  if (subHdr) {
    if (!total) {
      subHdr.textContent = "";
    } else if (_calibFiltro && filtered.length !== total) {
      subHdr.textContent = `${filtered.length} de ${total} pendiente${total !== 1 ? "s" : ""}`;
    } else {
      subHdr.textContent = `${total} pendiente${total !== 1 ? "s" : ""} de calibración`;
    }
  }

  if (!box) return;

  if (!filtered.length) {
    box.innerHTML = `<div class="movEmpty">${
      total ? "Ningún VIN coincide con la búsqueda." : "Ningún vehículo pendiente de calibración."
    }</div>`;
    return;
  }

  // Ya vienen ordenados del backend: el que terminó su conversión hace más
  // tiempo primero — el que lleva más esperando calidad.
  const calibCard = (r) => {
    const diasConv = diasDesde_(r.fecha_conversion);
    const diasEnt  = diasDesde_(r.fecha_entrada);
    return `
      <div class="movCard${diasConv !== null && diasConv >= DIAS_ATRASO ? " movCard--late" : ""}">
        <div class="movCardTop">
          <span class="movVin">${escapeHtml(r.vin)}</span>
          ${diasConv !== null ? badgeDias_(diasConv) : ""}
        </div>
        <div class="movTimeline">
          <div class="movTimelineRow">
            <span class="movTimelineIcon" aria-hidden="true">${icon("trayIn", 14)}</span>
            <span class="movTimelineLabel">Ingreso</span>
            ${diasEnt !== null
              ? `<span class="movFecha">${fmtDate_(r.fecha_entrada)}</span><span class="movPor">${plDias_(diasEnt)} en el taller</span>`
              : `<span class="movCardNoReg">Sin registro</span>`}
          </div>
          ${diasConv !== null ? `
          <div class="movTimelineRow">
            <span class="movTimelineIcon" aria-hidden="true">${icon("wrench", 14)}</span>
            <span class="movTimelineLabel">Conversión</span>
            <span class="movFecha">${fmtDate_(r.fecha_conversion)}</span>
          </div>` : ""}
        </div>
      </div>`;
  };

  // Dos bloques: el que lleva días esperando calidad es el que hay que
  // empujar, y mezclado con los de hoy se perdía aunque estuviera arriba.
  // El VIN sin fecha de conversión cae en los recientes a propósito: sin
  // fecha no se puede afirmar que lleve días esperando.
  const atrasado_ = (r) => {
    const d = diasDesde_(r.fecha_conversion);
    return d !== null && d >= DIAS_ATRASO;
  };
  const atrasados = filtered.filter(atrasado_);
  const recientes = filtered.filter(r => !atrasado_(r));

  let html = "";
  if (atrasados.length) {
    html += bloque_("atraso", "alertTriangle", `Esperando ${DIAS_ATRASO} días o más`,
      "Avisar a calidad: son los más antiguos", atrasados.length,
      `<div class="movCardList">${atrasados.map(calibCard).join("")}</div>`);
  }
  if (recientes.length) {
    html += bloque_("reciente", "timer", "Recién convertidos",
      "Esperando calidad desde hoy o ayer", recientes.length,
      `<div class="movCardList">${recientes.map(calibCard).join("")}</div>`);
  }
  box.innerHTML = html;
}

function renderList3_(rows) {
  _list3Rows = rows || [];
  // Actualizar el set de VINs sin OT para que el re-validador de 8 min los recoja
  _vinsSinOT_ = new Set((rows || []).filter(r => !r.tiene_ot).map(r => r.vin));
  const box = document.getElementById("movPanel3Body");
  if (!box) return;
  setBadge_("movBadge3", rows.length);

  if (!rows.length) {
    box.innerHTML = `<div class="movEmpty">No hay vehículos con revisión técnica finalizada.</div>`;
    return;
  }

  const salidaCard = (r) => `
    <div class="movCard${r.tiene_ot ? "" : " movCard--late"}">
      <div class="movCardTop">
        <span class="movVin">${escapeHtml(r.vin)}</span>
        ${r.destino ? ubicHtml_(r.destino) : esumActualHtml_(r.vin)}
      </div>
      <div class="movCardMeta">
        <span class="movTimelineLabel">Calidad</span>
        <span class="movFecha">${fmtDate_(r.fecha_calidad)}</span>
      </div>
      <div class="movCardMeta">${gpsHtml_(r.vin)}</div>
      ${!r.tiene_ot
        ? `<div class="movOtWarn">${icon("alertTriangle", 15)} Falta #OT — regístrelo en ASIGNACIONES (col E) antes de confirmar</div>`
        : ""}
      <button class="movBtnAction btnConfirmarSalida movBtnPrimary"
        data-vin="${escapeHtml(r.vin)}" type="button"
        ${!r.tiene_ot ? 'disabled title="Registre el #OT en ASIGNACIONES primero"' : ''}>
        ${r.tiene_ot ? `Confirmar salida ${icon("chevronRight", 16)}` : "Sin #OT"}
      </button>
    </div>`;

  // Los que les falta el #OT iban mezclados con un aviso dentro de la
  // tarjeta y el botón apagado: se tocaba el botón, no pasaba nada y había
  // que leer la letra chica para entender por qué. Ahora son su propio
  // bloque, arriba, porque son los que exigen un trámite antes de poder
  // sacar el carro.
  const sinOt  = rows.filter(r => !r.tiene_ot);
  const listos = rows.filter(r =>  r.tiene_ot);

  let html = "";
  if (sinOt.length) {
    html += bloque_("sinot", "alertTriangle", "Falta registrar el #OT",
      "No se pueden confirmar hasta tenerlo en ASIGNACIONES", sinOt.length,
      `<div class="movCardList">${sinOt.map(salidaCard).join("")}</div>`);
  }
  if (listos.length) {
    html += bloque_("listo", "shieldCheck", "Listos para salir",
      "Se confirman y se registra la ubicación en el GPS", listos.length,
      `<div class="movCardList">${listos.map(salidaCard).join("")}</div>`);
  }
  box.innerHTML = html;

  const sinDestino = rows.filter(r => !r.destino).map(r => r.vin);
  if (sinDestino.length) cargarEsumActual_(sinDestino).catch(() => {});
}

/**
 * renderSalidasHoy_ — salidas confirmadas hoy y si ya tienen GPS.
 *
 * La salida la ordena la oficina con ESUM ("a Pintura"); el movilizador lleva
 * el carro y registra en la app GPS dónde lo dejó. Este bloque es el control
 * de lo segundo: un carro cuyo último escaneo es anterior a su salida está en
 * algún lugar que el GPS todavía no conoce. Los que faltan van primero.
 */
function renderSalidasHoy_(rows) {
  _salidasHoy = rows || [];
  const box = document.getElementById("movSalidasHoyBody");
  const hint = document.getElementById("movSalidasHoyHint");
  const panel = document.getElementById("movPanelSalidasHoy");
  if (!box) return;
  if (panel) panel.style.display = _salidasHoy.length ? "" : "none";
  if (!_salidasHoy.length) { box.innerHTML = ""; return; }

  const conGps = (r) => {
    const p = _gps.get(r.vin)?.pos;
    return !!p && Date.parse(p.scanned_at || "") >= Date.parse(r.entregado_at) - GPS_MARGEN_MS;
  };
  const faltan = _salidasHoy.filter(r => _gps.has(r.vin) && !conGps(r));
  const ok = _salidasHoy.filter(conGps);
  const sinDato = _salidasHoy.filter(r => !_gps.has(r.vin));
  if (hint) {
    hint.textContent = _gps.size
      ? `${ok.length} de ${_salidasHoy.length} con GPS registrado${faltan.length ? ` · faltan ${faltan.length}` : ""}`
      : `${_salidasHoy.length} salida${_salidasHoy.length !== 1 ? "s" : ""} hoy`;
  }

  const card = (r) => `
    <div class="movCard">
      <div class="movCardTop">
        <span class="movVin">${escapeHtml(r.vin)}</span>
        ${ubicHtml_(r.destino)}
      </div>
      <div class="movCardMeta">
        <span class="movTimelineLabel">Salida</span>
        <span class="movHora">${horaLima_(r.entregado_at)}</span>
        ${r.entregado_por ? `<span class="movPor">${escapeHtml(r.entregado_por)}</span>` : ""}
      </div>
      <div class="movCardMeta">${gpsHtml_(r.vin, { desde: r.entregado_at })}</div>
    </div>`;

  let html = "";
  if (faltan.length) {
    html += bloque_("sinot", "alertTriangle", "Falta registrar el GPS",
      "Salieron pero el GPS no sabe dónde quedaron", faltan.length,
      `<div class="movCardList">${faltan.map(card).join("")}</div>`);
  }
  if (sinDato.length) {
    html += `<div class="movCardList">${sinDato.map(card).join("")}</div>`;
  }
  if (ok.length) {
    html += bloque_("listo", "target", "GPS registrado",
      "Se sabe dónde quedó cada uno", ok.length,
      `<div class="movCardList">${ok.map(card).join("")}</div>`);
  }
  box.innerHTML = html;
}

// ─── Fetch ────────────────────────────────────────────────────────────

/**
 * refreshAll_ — recarga las cuatro listas.
 *
 * @param {object}  [opts]
 * @param {boolean} [opts.fresh]  saltar el cache del servidor. Lo usa el botón
 *   "↻ Actualizar": el refresco automático se sirve del cache (esta vista es la
 *   más cara del sistema y a 30 s se comía el egress del plan), pero cuando el
 *   movilizador duda de lo que ve tiene que poder exigir la lectura real.
 */
async function refreshAll_({ fresh = false } = {}) {
  const statusEl = document.getElementById("movStatus");
  const refreshBtn = document.getElementById("btnMovRefresh");
  try {
    if (statusEl) statusEl.textContent = "Actualizando…";
    if (refreshBtn) refreshBtn.disabled = true;

    // Drain offline queue first (if online)
    await drainOfflineQueue_();

    const q = fresh ? "?fresh=1" : "";
    const [j, jPend, jSal] = await Promise.all([
      getJSON(`/api/movilizador/status${q}`),
      getJSON(`/api/movilizador/pendientes${q}`),
      getJSON(`/api/movilizador/salidas-hoy${q}`).catch(() => null),
    ]);
    if (!j?.ok) throw new Error(j?.error || "Error cargando estado");

    if (jPend?.ok) setCapturar_(jPend.capturar || []);
    renderPendientesRegistrar_(jPend?.sin_registrar || []);
    saveListaCache_(jPend?.sin_registrar || []);
    drenarEscaneos_().catch(() => {});
    hideCacheBanner_();
    updateGuardarBtn_(new Date().toISOString());
    renderList0_(j.list0 || []);
    renderList2_(j.list2 || []);
    renderList3_(j.list3 || []);
    renderOlvidados_(j.olvidados || []);
    if (jSal?.ok) renderSalidasHoy_(jSal.salidas || []);
    // El GPS no frena la lista: se pide después y rellena los huecos.
    cargarGpsPantalla_().catch(() => {});

    if (statusEl) {
      const t = new Date();
      statusEl.textContent = `Actualizado ${t.toLocaleTimeString("es-PE")}`;
    }
  } catch (e) {
    // Si falla la red, cargar la lista desde caché
    const cache = loadListaCache_();
    if (cache?.rows) {
      renderPendientesRegistrar_(cache.rows);
      showCacheBanner_(cache.savedAt);
    }
    if (statusEl) statusEl.textContent = navigator.onLine ? (e.message || "Error") : "📶 Sin conexión";
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

// ─── Actions ──────────────────────────────────────────────────────────

async function handleAction_(vin, accion, btn, onSuccess) {
  btn.disabled = true;
  const originalHtml = btn.innerHTML;
  btn.textContent = "Guardando…";
  try {
    const j = await postJSON("/api/movilizador/traslado", {
      vin,
      accion,
      usuario: getMovNombre_(),
    });
    if (!j?.ok) throw new Error(j?.error || "Error al guardar");
    if (onSuccess) onSuccess(vin);
    await refreshAll_();
    return true;
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = originalHtml;
    const statusEl = document.getElementById("movStatus");
    if (statusEl) statusEl.textContent = `Error: ${e.message}`;
    return false;
  }
}

// ─── Tab switching ────────────────────────────────────────────

function showMovHub_() {
  if (_obsEditVin) closeObsEditor_();
  document.getElementById("movHub").style.display = "";
  document.querySelectorAll("#viewMOVILIZADOR .movScreen")
    .forEach(s => { s.style.display = "none"; });
}

function showMovPanel_(screenId) {
  document.getElementById("movHub").style.display = "none";
  document.querySelectorAll("#viewMOVILIZADOR .movScreen").forEach(s => {
    s.style.display = s.id === screenId ? "" : "none";
  });
  cargarGpsPantalla_().catch(() => {});
}

function initMovCards_() {
  const grid = document.getElementById("movCardGrid");
  if (!grid || grid.dataset.inited) return;
  grid.dataset.inited = "1";

  // Back buttons (delegated)
  document.addEventListener("click", e => {
    if (e.target.closest(".movBackBtn")) showMovHub_();
  });

  // Update greeting
  const greetEl = document.getElementById("movGreeting");
  if (greetEl) {
    const nombre = getMovNombre_();
    greetEl.textContent = nombre && nombre !== "Movilizador" ? `Hola, ${nombre.split(" ")[0]}` : "Bienvenido";
  }
  renderUserAvatar(document.getElementById("movAvatar"));

  const cards = [
    {
      key: "Lista", icon: "clipboardList", label: "Lista del día",
      desc: "Carros por traer y sus notas",
      tone: "var(--tone-slate)",
      badges: [{ id: "movBadgeLista", type: "Warn" }],
    },
    {
      key: "Ingreso", icon: "trayIn", label: "Ingreso",
      desc: "Registrar entrada de vehículos al taller",
      tone: "var(--tone-amber)",
      badges: [
        { id: "movBadge0",     type: "Warn", title: "En espera de conversión" },
        { id: "movBadge0conv", type: "Note", title: "En conversión" },
      ],
    },
    {
      key: "Espera", icon: "clock", label: "Calibración",
      desc: "Convertidos · falta calidad",
      tone: "var(--tone-blue)",
      badges: [{ id: "movBadge2", type: "Warn" }],
    },
    {
      key: "Salida", icon: "trayOut", label: "Salida",
      desc: "Confirmar salida y registrar en GPS",
      tone: "var(--tone-lime)",
      badges: [{ id: "movBadge3", type: "Ok" }],
    },
    {
      key: "Mapa", icon: "map", label: "Mapa de Zonas",
      desc: "Estado en tiempo real de las 15 zonas",
      tone: "var(--tone-violet)",
      badges: [{ id: "movBadgeMapa", type: "Ok", title: "Listos para sacar" }],
    },
  ];

  cards.forEach(c => {
    const btn = document.createElement("button");
    btn.className = "hubCard";
    btn.dataset.movCard = c.key.toLowerCase();
    btn.style.setProperty("--tone", c.tone);

    // Envueltos en una fila: sueltos, cada uno caía en la misma esquina
    // absoluta y los dos números de Ingreso quedaban uno encima del otro.
    const badgesHTML = c.badges.length
      ? `<span class="hubCardBadges">${c.badges.map(b =>
          `<span id="${b.id}" class="movBadge movBadge${b.type}" title="${escapeHtml(b.title || "")}" style="display:none;"></span>`
        ).join("")}</span>`
      : "";

    btn.innerHTML = `
      <span class="hubCardIcon" aria-hidden="true">${icon(c.icon, 22)}</span>
      <div class="hubCardText">
        <div class="hubCardName">${c.label}</div>
        <div class="hubCardDesc">${c.desc}</div>
      </div>
      ${badgesHTML}
      <span class="hubCardArrow" aria-hidden="true">${icon("chevronRight", 18)}</span>
    `;

    btn.addEventListener("click", () => showMovPanel_(`movScreen${c.key}`));
    grid.appendChild(btn);
  });
}

// ─── Panel toggle ─────────────────────────────────────────────────────

function bindPanelToggles_() {
  document.querySelectorAll(".movPanel").forEach(panel => {
    const hdr = panel.querySelector(".movPanelHeader");
    const body = panel.querySelector(".movPanelBody");
    if (!hdr || !body) return;
    hdr.addEventListener("click", () => {
      const open = panel.classList.toggle("open");
      hdr.setAttribute("aria-expanded", String(open));
    });
  });
}


// ─── QR Scanner ────────────────────────────────────────────────────────

const movScanner_ = createScanner("movQrReader");
let movQrTarget_ = null; // "entrada" | "salida"
let _salidaQrDismiss = null;

function movQrModal_() { return document.getElementById("movQrModal"); }

async function openMovQr_(target) {
  movQrTarget_ = target;
  const modal = movQrModal_();
  if (!modal) return;
  modal.style.display = "flex";
  modal.classList.add("show");
  const msg = document.getElementById("movQrMsg");
  try {
    await movScanner_.start({
      mode: "QR",
      msgEl: msg,
      onDecoded: async (code) => {
        const tgt = movQrTarget_;
        registrarEscaneo_(code, tgt).catch(() => {});
        await closeMovQr_();
        if (tgt === "salida") {
          const salidaInp = document.getElementById("movSalidaVinSearch");
          if (salidaInp) salidaInp.value = String(code || "").toUpperCase();
          showSalidaQrResult_(code);
        } else if (tgt === "pendientes") {
          showPendientesQrCard_(code);
        } else {
          // entrada
          const inp = document.getElementById("movVinEntrada");
          if (inp) {
            inp.value = code;
            inp.dispatchEvent(new Event("input"));
          }
          const btn = document.getElementById("btnMovRegistrarEntrada");
          if (btn) btn.disabled = code.length < 7;
        }
      },
    });
  } catch { /* mensaje ya mostrado en msgEl */ }
}

// ─── Salida QR result ───────────────────────────────────────────────────

// Cada escaneo se numera: si llega la respuesta de un VIN anterior cuando ya
// se escaneó otro, se descarta en vez de pintar encima.
let _salidaQrSeq = 0;

/** Pinta el resultado. `tono`: ok | wait | err | done. */
function paintSalidaQr_({ vin, destino, tono, meta = "", confirmar = false, gps = false, gpsDesde = "" }) {
  const panel = document.getElementById("movSalidaQrResult");
  if (!panel) return;
  panel.dataset.tono = tono;

  const vinEl = document.getElementById("movSalidaQrResultVin");
  if (vinEl) vinEl.textContent = vin;
  const destEl = document.getElementById("movSalidaQrResultDestino");
  if (destEl) {
    destEl.textContent = destino;
    destEl.className = `movSalidaQrResultDestino movSalidaQrDestino--${tono}`;
  }
  const metaEl = document.getElementById("movSalidaQrResultMeta");
  if (metaEl) metaEl.textContent = meta;
  // Dónde está el carro según el GPS. Con `gpsDesde` (ya entregado) dice
  // además si la ubicación se registró después de la salida.
  const gpsEl = document.getElementById("movSalidaQrResultGps");
  if (gpsEl) {
    gpsEl.innerHTML = tono === "wait" && !confirmar ? "" : gpsHtml_(vin, { desde: gpsDesde });
    if (gpsEl.innerHTML) cargarGps_([vin], { fresh: !!gpsDesde }).catch(() => {});
  }

  const confirmBtn = document.getElementById("btnMovConfirmarSalidaQr");
  if (confirmBtn) {
    confirmBtn.dataset.vin = vin;
    confirmBtn.style.display = confirmar ? "" : "none";
    confirmBtn.disabled = false;
  }
  const gpsBtn = document.getElementById("btnMovGpsSalidaQr");
  if (gpsBtn) {
    gpsBtn.dataset.vin = vin;
    gpsBtn.style.display = gps ? "" : "none";
  }

  panel.style.display = "block";
  clearTimeout(_salidaQrDismiss);
  _salidaQrDismiss = setTimeout(() => closeSalidaQrResult_(), 30_000);
}

function showSalidaQrResult_(vin) {
  const vinClean = String(vin || "").trim().toUpperCase();
  if (!vinClean) return;
  const seq = ++_salidaQrSeq;

  const row = _list3Rows.find(r => r.vin === vinClean);
  if (row) {
    if (!row.tiene_ot) {
      paintSalidaQr_({ vin: vinClean, tono: "err", destino: "Falta #OT", meta: "Regístrelo en ASIGNACIONES (col E) antes de confirmar" });
    } else if (row.destino) {
      paintSalidaQr_({ vin: vinClean, tono: "ok", destino: `Sale a ${ubicCorta_(row.destino)} (ESUM)`, confirmar: true });
    } else {
      // Sin destino: lo que diga eSUM ahora (ver cargarEsumActual_).
      const pintarEsum_ = () => {
        const t = esumActualTexto_(vinClean);
        if (t) paintSalidaQr_({ vin: vinClean, ...t, confirmar: true });
        else paintSalidaQr_({ vin: vinClean, tono: "wait", destino: "Consultando ESUM…", confirmar: true });
      };
      pintarEsum_();
      if (!esumActualTexto_(vinClean)) {
        cargarEsumActual_([vinClean]).finally(() => { if (seq === _salidaQrSeq) pintarEsum_(); });
      }
    }
    return;
  }

  // No está en la lista: puede que ya se haya entregado (por ejemplo, porque
  // alguien marcó la salida de este carro creyendo que era otro). Se pregunta
  // al servidor en vez de decir solo "no está".
  paintSalidaQr_({ vin: vinClean, tono: "wait", destino: "Buscando…" });
  getJSON(`/api/movilizador/vin-salida?vin=${encodeURIComponent(vinClean)}`)
    .then(j => {
      if (seq !== _salidaQrSeq) return;
      if (j?.ok && j.entregado) {
        const ubic = ubicCorta_(j.ubicacion);
        const meta = [
          j.entregado_por ? `Salida marcada por ${j.entregado_por}` : "Salida marcada",
          j.entregado_at ? fmtDate_(j.entregado_at) : "",
        ].filter(Boolean).join(" · ");
        paintSalidaQr_({
          vin: vinClean, tono: "done", gps: true, meta, gpsDesde: j.entregado_at || "",
          destino: ubic ? `Vehículo entregado a ${ubic} (ESUM)` : "Vehículo entregado",
        });
      } else {
        paintSalidaQr_({
          vin: vinClean, tono: "err", destino: "No está en la lista de salida",
          meta: j?.ok && j.estado ? `Estado actual: ${String(j.estado).replace(/_/g, " ").toLowerCase()}` : "",
        });
      }
    })
    .catch(() => {
      if (seq !== _salidaQrSeq) return;
      paintSalidaQr_({ vin: vinClean, tono: "err", destino: "No está en la lista de salida", meta: navigator.onLine ? "" : "Sin conexión" });
    });
}

function closeSalidaQrResult_() {
  clearTimeout(_salidaQrDismiss);
  _salidaQrSeq++;
  const panel = document.getElementById("movSalidaQrResult");
  if (panel) panel.style.display = "none";
  const inp = document.getElementById("movSalidaVinSearch");
  if (inp) inp.value = "";
}

async function closeMovQr_() {
  await movScanner_.stop().catch(() => {});
  const modal = movQrModal_();
  if (!modal) return;
  modal.classList.remove("show");
  modal.style.display = "none";
}

// ─── Registro de escaneos (Admin → Movilizador) ─────────────────────────
//
// Cada VIN leído con la cámara se manda a /api/movilizador/escaneo: el ADMIN
// cuenta cuántos carros escanea el movilizador por día. Si el VIN es de una
// fecha que el ADMIN ocultó (carros sin kit), además se manda la posición del
// celular, para saber dónde quedó ese carro cuando se pueda convertir.
//
// Nada de esto se ve en pantalla: ni mensajes, ni pedido de permiso de
// ubicación (solo se lee el GPS si el permiso ya estaba dado). Sin señal se
// guarda en el celular y se sube después.

const ESCANEOS_KEY = "glp_mov_escaneos_q";
const CAPTURAR_KEY = "glp_mov_lista_aux";
const ESCANEOS_MAX = 500;
const TIPO_ESCANEO = { pendientes: "LISTA", entrada: "INGRESO", salida: "SALIDA" };

/** VINs de fechas ocultas aún por traer (los manda /pendientes). */
let _capturar = new Set();
try { _capturar = new Set(JSON.parse(localStorage.getItem(CAPTURAR_KEY) || "[]")); } catch { /* sin storage */ }

function setCapturar_(vins) {
  _capturar = new Set(vins);
  // Guardado aparte de la lista: sin señal el celular tiene que seguir sabiendo.
  try { localStorage.setItem(CAPTURAR_KEY, JSON.stringify([..._capturar])); } catch { /* sin storage */ }
}

function escaneosCola_() {
  try { return JSON.parse(localStorage.getItem(ESCANEOS_KEY) || "[]"); } catch { return []; }
}
function escaneosGuardar_(q) {
  try { localStorage.setItem(ESCANEOS_KEY, JSON.stringify(q.slice(-ESCANEOS_MAX))); } catch { /* sin storage */ }
}

/** Posición del celular solo si el permiso ya está dado; null si no. Nunca pregunta. */
async function posicionSilenciosa_() {
  try {
    if (!navigator.geolocation || !navigator.permissions?.query) return null;
    const p = await navigator.permissions.query({ name: "geolocation" });
    if (p.state !== "granted") return null;
    const pos = await capturarPosicion_(null, 2);
    return { lat: pos.lat, lng: pos.lng, acc: pos.acc };
  } catch {
    return null;
  }
}

async function registrarEscaneo_(code, target) {
  const vin = String(code || "").trim().toUpperCase();
  if (vin.length < 7) return;
  const item = {
    vin, tipo: TIPO_ESCANEO[target] || "LISTA", at: new Date().toISOString(),
    usuario: getMovNombre_(), email: getEmail(),
  };
  if (_capturar.has(vin)) {
    const pos = await posicionSilenciosa_();
    if (pos) Object.assign(item, pos);
  }
  escaneosGuardar_([...escaneosCola_(), item]);
  drenarEscaneos_().catch(() => {});
}

let _drenandoEscaneos = false;
async function drenarEscaneos_() {
  if (_drenandoEscaneos || navigator.onLine === false) return;
  _drenandoEscaneos = true;
  try {
    for (;;) {
      const q = escaneosCola_();
      if (!q.length) return;
      const it = q[0];
      try {
        const j = await postJSON("/api/movilizador/escaneo", it);
        // Error del servidor por un dato malo: se descarta para no trabar la cola.
        if (!j?.ok && !(j?._statusCode >= 400 && j?._statusCode < 500)) return;
      } catch {
        return; // sin red: queda para el próximo intento
      }
      escaneosGuardar_(escaneosCola_().filter(x => !(x.vin === it.vin && x.at === it.at)));
    }
  } finally {
    _drenandoEscaneos = false;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => { drenarEscaneos_().catch(() => {}); });
}

// ─── GPS + Registro (dentro de GLP, sin la app externa) ──────────────────
//
// Antes esto abría la app de escaneos en otra pestaña y el movilizador pegaba
// el VIN a mano. Ahora GLP captura la posición del celular y la manda al
// servidor, que la reenvía a la misma API de la app (POST /api/scans/save vía
// /api/movilizador/gps-registrar). El movilizador no sale de GLP.

/** vin actualmente en captura, para no lanzar dos a la vez. */
let _gpsRegEnCurso = null;

/**
 * capturarPosicion_ — promedia varias lecturas de alta precisión, como hacía
 * la app original. Más lecturas = más preciso pero más lento; bajo techo el
 * GPS casi no mejora, así que si la primera sale muy mala igual se usa.
 */
function capturarPosicion_(onProgreso, lecturas = 4) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Este celular no da ubicación"));
    const puntos = [];
    const paso = () => {
      onProgreso?.(`📍 Ubicando… (${puntos.length + 1}/${lecturas})`);
      navigator.geolocation.getCurrentPosition(
        p => {
          puntos.push(p.coords);
          if (puntos.length >= lecturas) {
            const lat = puntos.reduce((s, c) => s + c.latitude, 0) / puntos.length;
            const lng = puntos.reduce((s, c) => s + c.longitude, 0) / puntos.length;
            const acc = Math.min(...puntos.map(c => c.accuracy));
            resolve({ lat, lng, acc });
          } else {
            setTimeout(paso, 300);
          }
        },
        err => {
          // Si ya hay al menos una lectura, se usa esa en vez de fallar.
          if (puntos.length) {
            const c = puntos[puntos.length - 1];
            resolve({ lat: c.latitude, lng: c.longitude, acc: c.accuracy });
          } else {
            reject(err);
          }
        },
        { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 }
      );
    };
    paso();
  });
}

// ─── Cola de guardado de GPS ────────────────────────────────────────────
//
// La app de GPS (ajena) a veces tarda más de 20 s en guardar. El movilizador
// no la espera: la posición entra a esta cola, la tarjeta muestra
// "⏳ GPS pendiente" y se guarda por detrás. Vive en localStorage, así que
// sobrevive a cerrar la app o recargar.
//
// Reglas (Carlos, 2026-11-13):
//   · Hasta GPS_INTENTOS_MAX intentos.
//   · Antes de cada intento se confirma que hay internet; sin internet el
//     intento NO cuenta: se espera a que vuelva.
//   · Los reintentos mandan `desde` y el servidor mira primero si un intento
//     anterior ya quedó, para no duplicar el escaneo.

const GPS_COLA_KEY = "glp_mov_gps_pend";
const GPS_INTENTOS_MAX = 5;

// Zona de la app de GPS donde quedan los carros que entran a GLP. Va manual,
// sin posición: el polígono "Glp" es chico y está pegado a "Isla 3", y con la
// precisión del celular (±10 m) los ingresos caían en Isla 3 (2026-11-16).
const GPS_ZONA_GLP = "Glp";

/** Marca el carro en la zona GLP de la app de GPS (ingreso). No abre modal. */
function marcarGpsGlp_(vin) {
  const v = String(vin || "").trim().toUpperCase();
  if (v) encolarGps_(v, { zonaManual: GPS_ZONA_GLP });
}
/** Espera antes del intento n+1 (tras fallar el n). */
const GPS_ESPERAS_MS = [5_000, 15_000, 30_000, 60_000];
/** Sin internet: cada cuánto se vuelve a mirar (además del evento "online"). */
const GPS_SIN_RED_MS = 10_000;

/** vin → { datos, usuario, desde, intentos, estado: "pendiente"|"fallo", error, proximo } */
const _gpsPend = new Map();
let _gpsColaTimer = null;
let _gpsColaCorriendo = false;

function gpsColaGuardar_() {
  try { localStorage.setItem(GPS_COLA_KEY, JSON.stringify([..._gpsPend])); } catch { /* sin storage: queda en memoria */ }
}

function gpsColaCargar_() {
  try {
    const arr = JSON.parse(localStorage.getItem(GPS_COLA_KEY) || "[]");
    for (const [vin, it] of arr) if (vin && it && !_gpsPend.has(vin)) _gpsPend.set(vin, it);
  } catch { /* storage vacío o bloqueado */ }
}

/** Hay internet = el servidor de GLP contesta. navigator.onLine solo sirve para el "no". */
async function hayInternet_() {
  if (navigator.onLine === false) return false;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6_000);
  try {
    const r = await fetch(`/api/movilizador/ping?t=${Date.now()}`, { cache: "no-store", signal: ctrl.signal });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function programarColaGps_(ms) {
  clearTimeout(_gpsColaTimer);
  _gpsColaTimer = setTimeout(() => { _gpsColaTimer = null; procesarColaGps_(); }, Math.max(0, ms));
}

/** Mete una posición a la cola y la empieza a mandar. */
function encolarGps_(vin, datos) {
  _gpsPend.set(vin, {
    datos, usuario: getMovNombre_(), desde: Date.now(),
    intentos: 0, estado: "pendiente", error: "", proximo: 0,
  });
  gpsColaGuardar_();
  pintarGps_();
  renderSalidasHoy_(_salidasHoy);
  procesarColaGps_();
}

/** Manda lo pendiente, uno por uno. */
async function procesarColaGps_() {
  if (_gpsColaCorriendo) return;
  _gpsColaCorriendo = true;
  try {
    for (;;) {
      const ahora = Date.now();
      const listos = [..._gpsPend].filter(([, it]) => it.estado === "pendiente");
      if (!listos.length) return;
      const toca = listos.find(([, it]) => (it.proximo || 0) <= ahora);
      if (!toca) {
        programarColaGps_(Math.min(...listos.map(([, it]) => it.proximo)) - ahora);
        return;
      }
      if (!(await hayInternet_())) {
        // No cuenta como intento: se espera a que vuelva la señal.
        programarColaGps_(GPS_SIN_RED_MS);
        return;
      }
      const [vin, it] = toca;
      let j;
      try {
        j = await postJSON("/api/movilizador/gps-registrar", {
          vin, usuario: it.usuario, ...it.datos,
          // En el primer intento no hace falta revisar; en los siguientes sí.
          desde: it.intentos > 0 ? it.desde : undefined,
        });
      } catch {
        // Se cortó la conexión a mitad: tampoco cuenta.
        programarColaGps_(GPS_SIN_RED_MS);
        return;
      }
      if (j?.ok) {
        _gpsPend.delete(vin);
        gpsColaGuardar_();
        marcarGpsGuardado_(vin, it.datos, j);
        continue;
      }
      it.intentos++;
      it.error = j?.error || "No se pudo registrar";
      if (it.intentos >= GPS_INTENTOS_MAX) {
        it.estado = "fallo";
        console.warn(`[GPS] ${vin}: ${it.intentos} intentos fallidos, se deja de intentar`, it.error);
      } else {
        it.proximo = Date.now() + GPS_ESPERAS_MS[Math.min(it.intentos - 1, GPS_ESPERAS_MS.length - 1)];
      }
      gpsColaGuardar_();
      pintarGps_();
      renderSalidasHoy_(_salidasHoy);
    }
  } finally {
    _gpsColaCorriendo = false;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => procesarColaGps_());
}

/** Deja el ✓ en la tarjeta con lo que se acaba de guardar. */
function marcarGpsGuardado_(vin, datos, j) {
  _gps.set(vin, {
    at: Date.now(),
    pos: {
      zona: j.zona || (datos.zonaManual || null),
      fila: null,
      lat: datos.lat ?? null,
      lng: datos.lng ?? null,
      maps_url: datos.lat != null ? `https://maps.google.com/?q=${datos.lat},${datos.lng}` : null,
      scanned_at: new Date().toISOString(),
    },
  });
  pintarGps_();
  renderSalidasHoy_(_salidasHoy);
  // Relectura real a los 20 s: corrige zona/fila con lo que ve la API.
  setTimeout(() => cargarGps_([vin], { fresh: true }).catch(() => {}), 20_000);
  return j;
}

/**
 * registrarGpsEnApp_ — flujo completo de registro desde una tarjeta o botón.
 * Captura GPS; si el celular lo niega o no agarra, ofrece el modo manual
 * (elegir zona + fila), igual que la app original para bajo techo.
 */
async function registrarGpsEnApp_(vin) {
  const vinClean = String(vin || "").trim().toUpperCase();
  if (!vinClean || _gpsRegEnCurso) return;
  _gpsRegEnCurso = vinClean;
  abrirGpsModal_(vinClean);
  setGpsModalEstado_("📍 Ubicando…", "trabajando");
  try {
    const pos = await capturarPosicion_(txt => setGpsModalEstado_(txt, "trabajando"));
    // No se espera a la app de GPS: entra a la cola y se guarda por detrás.
    encolarGps_(vinClean, { lat: pos.lat, lng: pos.lng, acc: pos.acc });
    setGpsModalEstado_(`✓ ${vinClean.slice(-8)} ubicado (±${pos.acc.toFixed(0)} m). Se guarda solo; puedes seguir.`, "ok");
    setTimeout(cerrarGpsModal_, 1400);
  } catch (e) {
    // GPS no disponible → modo manual. Para "bajo techo" es lo normal.
    mostrarGpsManual_(vinClean, e?.message || "No se pudo ubicar por GPS");
  } finally {
    _gpsRegEnCurso = null;
  }
}

// ─── Modal de registro de GPS ────────────────────────────────────────────

function gpsModal_() {
  let m = document.getElementById("movGpsRegModal");
  if (m) return m;
  m = document.createElement("div");
  m.id = "movGpsRegModal";
  m.className = "movGpsRegModal";
  m.style.display = "none";
  m.innerHTML = `
    <div class="movGpsRegCard" role="dialog" aria-modal="true">
      <div class="movGpsRegHdr">
        <span class="movGpsRegTitle">Registrar ubicación GPS</span>
        <button type="button" class="movGpsRegClose" id="btnMovGpsRegClose" title="Cerrar">${icon("x", 18)}</button>
      </div>
      <div class="movGpsRegVin" id="movGpsRegVin"></div>
      <div class="movGpsRegEstado" id="movGpsRegEstado" aria-live="polite"></div>
      <div class="movGpsRegManual" id="movGpsRegManual" style="display:none;">
        <label class="movGpsRegLbl">Zona</label>
        <select class="movGpsRegSelect" id="movGpsRegZona"></select>
        <label class="movGpsRegLbl">Fila / detalle (opcional)</label>
        <input class="movGpsRegInput" id="movGpsRegFila" type="text" placeholder="Ej. 3, BAJO TECHO" autocomplete="off" />
        <div class="movBtnPair">
          <button type="button" class="movBtnPrimary" id="btnMovGpsRegManualSave">Guardar manual</button>
          <button type="button" class="movBtnGhost" id="btnMovGpsRegReintentar">Reintentar GPS</button>
        </div>
      </div>
    </div>`;
  (document.getElementById("viewMOVILIZADOR") || document.body).appendChild(m);

  m.addEventListener("click", e => { if (e.target === m) cerrarGpsModal_(); });
  m.querySelector("#btnMovGpsRegClose")?.addEventListener("click", cerrarGpsModal_);
  m.querySelector("#btnMovGpsRegReintentar")?.addEventListener("click", () => {
    const vin = m.dataset.vin;
    cerrarGpsModal_();
    if (vin) registrarGpsEnApp_(vin).catch(() => {});
  });
  m.querySelector("#btnMovGpsRegManualSave")?.addEventListener("click", () => guardarGpsManual_().catch(() => {}));
  return m;
}

function abrirGpsModal_(vin) {
  const m = gpsModal_();
  m.dataset.vin = vin;
  m.querySelector("#movGpsRegVin").textContent = vin;
  m.querySelector("#movGpsRegManual").style.display = "none";
  m.style.display = "flex";
}

function cerrarGpsModal_() {
  const m = document.getElementById("movGpsRegModal");
  if (m) m.style.display = "none";
}

function setGpsModalEstado_(txt, tono = "") {
  const el = document.getElementById("movGpsRegEstado");
  if (el) { el.textContent = txt; el.dataset.tono = tono; }
}

/** Muestra el bloque manual con la lista de zonas de la app. */
async function mostrarGpsManual_(vin, motivo) {
  const m = gpsModal_();
  m.dataset.vin = vin;
  setGpsModalEstado_(`${motivo}. Elige la zona a mano:`, "warn");
  const box = m.querySelector("#movGpsRegManual");
  box.style.display = "";
  const sel = m.querySelector("#movGpsRegZona");
  if (sel && !sel.dataset.cargado) {
    sel.innerHTML = `<option value="">Cargando zonas…</option>`;
    try {
      const j = await getJSON("/api/movilizador/gps-zonas");
      const zonas = j?.zonas || [];
      sel.innerHTML = zonas.length
        ? zonas.map(z => `<option value="${escapeHtml(z)}">${escapeHtml(z)}</option>`).join("")
        : `<option value="">(sin lista — escríbela en el detalle)</option>`;
      sel.dataset.cargado = "1";
    } catch {
      sel.innerHTML = `<option value="">(no se pudo cargar — usa el detalle)</option>`;
    }
  }
}

async function guardarGpsManual_() {
  const m = gpsModal_();
  const vin = m.dataset.vin;
  if (!vin) return;
  const zona = m.querySelector("#movGpsRegZona")?.value || "";
  const fila = (m.querySelector("#movGpsRegFila")?.value || "").trim();
  const zonaManual = [zona, fila].filter(Boolean).join(" - ");
  if (!zonaManual) { setGpsModalEstado_("Elige una zona o escribe el detalle.", "warn"); return; }
  encolarGps_(vin, { zonaManual });
  setGpsModalEstado_(`✓ ${vin.slice(-8)} → ${zonaManual} (manual). Se guarda solo; puedes seguir.`, "ok");
  setTimeout(cerrarGpsModal_, 1400);
}

async function handleConfirmarSalida_(vin, btn) {
  const vinClean = String(vin || "").trim().toUpperCase();
  if (!vinClean) return;

  // Confirma la salida y, si la preferencia está encendida, arranca el registro
  // de GPS dentro de GLP sin que el movilizador tenga que tocar nada más.
  const autoGps = getRedir_();
  await handleAction_(vinClean, "ENTREGAR_FINAL", btn, () => {
    if (autoGps) registrarGpsEnApp_(vinClean).catch(() => {});
  });
}

async function handleRegistro_(vin, accion, btnId) {
  const btn = document.getElementById(btnId);
  if (!btn) return;

  const inputId = accion === "REGISTRAR_ENTRADA" ? "movVinEntrada" : "movVinSalida";
  const vinClean = String(vin || "").trim().toUpperCase();
  if (!vinClean) return;

  const original = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Guardando…";

  try {
    const j = await postJSON("/api/movilizador/traslado", {
      vin: vinClean,
      accion,
      usuario: getMovNombre_(),
    });
    if (!j?.ok) throw new Error(j?.error || "Error al guardar");

    const statusEl = document.getElementById("movStatus");
    if (statusEl) statusEl.textContent = `✓ ${vinClean} registrado.`;

    // Clear input and disable button
    const inputEl = document.getElementById(inputId);
    if (inputEl) { inputEl.value = ""; inputEl.dispatchEvent(new Event("input")); }
    btn.disabled = true;
    btn.innerHTML = original;

    await refreshAll_();
    // Sin selector de zona tras REGISTRAR_ENTRADA: ver la nota de arriba.
    // Ingreso: el carro queda en la zona GLP de la app de GPS, siempre.
    // Salida: registro por posición (si la preferencia está encendida).
    if (accion === "REGISTRAR_ENTRADA") marcarGpsGlp_(vinClean);
    else if (getRedir_()) registrarGpsEnApp_(vinClean).catch(() => {});
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = original;
    const statusEl = document.getElementById("movStatus");
    if (statusEl) statusEl.textContent = `Error: ${e.message}`;
  }
}

// ─── Poll ─────────────────────────────────────────────────────────────

// Re-valida solo los VINs que siguen con "falta OT" sin hacer un refresh completo.
// Si alguno ya tiene OT en la DB, dispara un refreshAll_ para actualizar el panel.
async function revalidarOTFaltante_() {
  if (!_vinsSinOT_.size) return;
  try {
    const vinsParam = [..._vinsSinOT_].join(",");
    const j = await getJSON(`/api/movilizador/revalidate-ot?vins=${encodeURIComponent(vinsParam)}`);
    if (j?.ok && j.vins_con_ot?.length) {
      // Al menos un VIN ya tiene OT — refrescar para que el panel lo muestre
      await refreshAll_();
    }
  } catch { /* silencioso, el próximo ciclo lo reintentará */ }
}

function startPoll_() {
  // Intervalos gobernados por /api/config; se pausan en background (core/poll.js)
  startPoll("POLL_MOVILIZADOR_MS", () => refreshAll_().catch(() => {}), { immediate: false });
  startPoll("POLL_OT_RECHECK_MS",  () => revalidarOTFaltante_().catch(() => {}), { immediate: false });
}

function stopPoll_() {
  stopPoll("POLL_MOVILIZADOR_MS");
  stopPoll("POLL_OT_RECHECK_MS");
}

// ─── Alerta en pantalla: sonido + vibración cuando hay un verde nuevo ──
// El push (lib/aviso-listos.js) llega con el tono del celular; esto es para
// cuando el movilizador tiene la vista abierta y el aviso podría pasar
// desapercibido. Solo suena si el número SUBE respecto del conteo anterior:
// al entrar a la vista (primer conteo) no suena.
let _listosPrev_ = null;
let _audioCtxMov_ = null;

// El navegador solo deja sonar audio después de un toque en la página: el
// primer toque en cualquier parte deja el AudioContext listo.
function desbloquearAudioMov_() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC && !_audioCtxMov_) _audioCtxMov_ = new AC();
    _audioCtxMov_?.resume?.();
  } catch {}
}
document.addEventListener("pointerdown", desbloquearAudioMov_, { passive: true });

function tonoMov_(ctx, freq, t0, dur) {
  const osc = ctx.createOscillator();
  const gan = ctx.createGain();
  osc.type = "sine";
  osc.frequency.value = freq;
  gan.gain.setValueAtTime(0.0001, t0);
  gan.gain.exponentialRampToValueAtTime(0.9, t0 + 0.02);
  gan.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gan).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

function alertarSiSubenListos_(n) {
  const prev = _listosPrev_;
  _listosPrev_ = n;
  if (prev === null || !(n > prev)) return;
  if (document.visibilityState !== "visible") return;   // en segundo plano avisa el push
  try { navigator.vibrate?.([500, 200, 500, 200, 800]); } catch {}
  const ctx = _audioCtxMov_;
  if (!ctx) return;
  try {
    ctx.resume?.();
    const t = ctx.currentTime + 0.05;
    // ding-dong dos veces, como el llamado de calidad
    tonoMov_(ctx, 880, t, 0.6);
    tonoMov_(ctx, 660, t + 0.45, 0.8);
    tonoMov_(ctx, 880, t + 1.4, 0.6);
    tonoMov_(ctx, 660, t + 1.85, 0.8);
  } catch {}
}

// ─── Public API ───────────────────────────────────────────────────────

export function init() {
  // Push nativo: el movilizador recibe "carro listo para salida" cuando un
  // carro del mapa se pone verde (ver lib/aviso-listos.js).
  // Antes se pedía aquí una sola vez y sin toque del usuario: en el bootstrap
  // el email podía no estar aún y Chrome Android descarta el pedido sin
  // gesto, así que nadie quedaba suscrito. Ahora: al entrar + botón.
  _avisoNotif = montarAvisoNotif({
    box: "movNotifAviso", txt: "movNotifTxt", btn: "movNotifBtn",
    getEmail, que: "carros listos para salida",
  });

  document.getElementById("btnMovRefresh")?.addEventListener("click", () => {
    refreshAll_({ fresh: true }).catch(() => {});
  });

  // VIN Autocomplete for Entrada
  createVinSuggest_({
    input: "movVinEntrada", box: "movVinEntradaSuggest",
    min: 1, debounce: 220, limit: 12,
    onPick: item => {
      const inp = document.getElementById("movVinEntrada");
      if (inp) inp.value = item.vin;
      const btn = document.getElementById("btnMovRegistrarEntrada");
      if (btn) btn.disabled = item.vin.length < 7;
    },
  }).bind();
  document.getElementById("movVinEntrada")?.addEventListener("input", function () {
    const btn = document.getElementById("btnMovRegistrarEntrada");
    if (btn) btn.disabled = this.value.trim().length < 7;
  });

  // VIN Autocomplete for Salida
  createVinSuggest_({
    input: "movSalidaVinSearch", box: "movSalidaVinSuggest",
    min: 1, debounce: 220, limit: 12,
    onPick: item => {
      const inp = document.getElementById("movSalidaVinSearch");
      if (inp) inp.value = item.vin;
      showSalidaQrResult_(item.vin);
    },
  }).bind();
  // Auto-buscar cuando el input alcanza 17 chars (VIN completo) — cubre scanners Bluetooth
  // y Enter al final del código. Sin esto el usuario necesita seleccionar del dropdown.
  document.getElementById("movSalidaVinSearch")?.addEventListener("input", function () {
    const v = this.value.trim().toUpperCase();
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) showSalidaQrResult_(v);
  });
  document.getElementById("movSalidaVinSearch")?.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.defaultPrevented) {
      const v = this.value.trim().toUpperCase();
      if (v.length >= 7) showSalidaQrResult_(v);
    }
  });

  // Sí / No de la app GPS. Delegado en document: el mismo handler sirve a los
  // dos segmentados y setRedir_ repinta ambos, así que tocar el de Entrada
  // deja el de Salida ya movido cuando el movilizador llegue a esa pantalla.
  document.addEventListener("click", e => {
    const opt = e.target.closest?.(".movRedirOpt");
    if (opt) setRedir_(opt.dataset.val === "1");
    const orden = e.target.closest?.(".movOrdenOpt");
    if (orden) setOrdenLista_(orden.dataset.orden);
  });

  // QR scanner buttons
  document.getElementById("btnMovQrEntrada")?.addEventListener("click",    () => openMovQr_("entrada").catch(() => {}));
  document.getElementById("btnMovQrSalida")?.addEventListener("click",     () => openMovQr_("salida").catch(() => {}));
  document.getElementById("btnMovQrPendientes")?.addEventListener("click", () => openMovQr_("pendientes").catch(() => {}));

  // Guardar lista en caché del celular
  document.getElementById("btnMovGuardarLista")?.addEventListener("click", () => {
    if (!_pendientesRows.length) {
      const s = document.getElementById("movStatus");
      if (s) s.textContent = "Sin datos para guardar.";
      return;
    }
    saveListaCache_(_pendientesRows);
    updateGuardarBtn_(new Date().toISOString());
    const s = document.getElementById("movStatus");
    if (s) s.textContent = `💾 Lista guardada (${_pendientesRows.length} VINs) — disponible sin conexión.`;
  });

  // Al abrir: cargar cache si existe
  const initCache = loadListaCache_();
  if (initCache?.rows?.length) {
    renderPendientesRegistrar_(initCache.rows);
    updateGuardarBtn_(initCache.savedAt);
  }
  document.getElementById("movPendientesSearch")?.addEventListener("input", e => {
    applyPendientesFiltro_(e.target.value);
  });

  // Búsqueda en Pendientes de Calibración. El autocompletado consulta todos
  // los VIN, no solo los de la lista: elegir uno que no esté pendiente deja la
  // lista vacía con el aviso, que ya responde la pregunta de si está ahí.
  createVinSuggest_({
    input: "movCalibSearch", box: "movCalibSuggest",
    min: 1, debounce: 220, limit: 12,
    onPick: item => {
      const inp = document.getElementById("movCalibSearch");
      if (inp) inp.value = item.vin;
      applyCalibFiltro_(item.vin);
    },
  }).bind();
  document.getElementById("movCalibSearch")?.addEventListener("input", e => {
    applyCalibFiltro_(e.target.value);
  });


  document.getElementById("btnMovCloseQr")?.addEventListener("click",   () => closeMovQr_().catch(() => {}));
  document.getElementById("movQrModal")?.addEventListener("click", e => {
    if (e.target === document.getElementById("movQrModal")) closeMovQr_().catch(() => {});
  });
  document.getElementById("btnMovCloseSalidaQr")?.addEventListener("click", () => closeSalidaQrResult_());

  // Confirmar salida desde resultado QR (delegado al handler existente)
  document.getElementById("btnMovConfirmarSalidaQr")?.addEventListener("click", function () {
    const vin = this.dataset.vin;
    if (!vin) return;
    closeSalidaQrResult_();
    handleConfirmarSalida_(vin, this).catch(() => {});
  });

  // VIN ya entregado: registrar dónde quedó, dentro de GLP
  document.getElementById("btnMovGpsSalidaQr")?.addEventListener("click", function () {
    const vin = this.dataset.vin;
    if (!vin) return;
    registrarGpsEnApp_(vin).catch(() => {});
  });

  // Pendientes: QR confirm + cancel
  document.getElementById("btnMovPendientesConfirmarQr")?.addEventListener("click", () =>
    confirmarIngresoPendienteQr_().catch(() => {})
  );
  document.getElementById("btnMovPendientesCancelarQr")?.addEventListener("click", hidePendientesQrCard_);

  // Pendientes: delegación para botones en la lista
  document.getElementById("viewMOVILIZADOR")?.addEventListener("click", e => {
    const btn = e.target.closest(".movBtnRegistrarPendiente");
    if (btn) { showPendienteConfirmRow_(btn.dataset.vin); return; }
    const conf = e.target.closest(".movBtnConfirmarIngreso");
    if (conf) { confirmarIngresoPendiente_(conf.dataset.vin).catch(() => {}); return; }
    const canc = e.target.closest(".movBtnCancelarIngreso");
    if (canc) { hidePendienteConfirmRow_(canc.dataset.vin); return; }
  });

  // "Registrar GPS" de las tarjetas a las que les falta (Ingreso, Salidas de hoy).
  document.getElementById("viewMOVILIZADOR")?.addEventListener("click", e => {
    const b = e.target.closest("[data-gps-open]");
    if (!b) return;
    e.preventDefault();
    // En la pantalla Ingreso el carro está en GLP: se marca "Glp" sin GPS.
    if (b.closest("#movScreenIngreso")) {
      marcarGpsGlp_(b.dataset.gpsOpen);
      const st = document.getElementById("movStatus");
      if (st) st.textContent = `✓ ${b.dataset.gpsOpen.slice(-8)} → ${GPS_ZONA_GLP}. Se guarda solo.`;
      return;
    }
    registrarGpsEnApp_(b.dataset.gpsOpen).catch(() => {});
  });

  // Auto-sync cuando recupera conexión
  window.addEventListener("online", () => {
    drainOfflineQueue_().then(() => refreshAll_()).catch(() => {});
  });

  updateOfflineBanner_();

  // Registro de Entrada button
  document.getElementById("btnMovRegistrarEntrada")?.addEventListener("click", () => {
    const vin = document.getElementById("movVinEntrada")?.value?.trim().toUpperCase() || "";
    if (vin.length >= 7) handleRegistro_(vin, "REGISTRAR_ENTRADA", "btnMovRegistrarEntrada").catch(() => {});
  });

  // Close autocomplete dropdown on outside click
  if (!document.body.dataset.movVinDocBound) {
    document.body.dataset.movVinDocBound = "1";
    document.addEventListener("click", e => {
      const wraps = document.querySelectorAll("#viewMOVILIZADOR .vinWrap");
      const inside = [...wraps].some(w => w.contains(e.target));
      if (!inside) {
        ["movVinEntradaSuggest", "movSalidaVinSuggest"].forEach(id => {
          const el = document.getElementById(id);
          if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
        });
      }
    });
  }

  // Delegación de eventos para botones de acción
  document.getElementById("viewMOVILIZADOR")?.addEventListener("click", e => {
    const btn = e.target.closest(".movBtnAction");
    if (!btn) return;
    const vin = btn.dataset.vin;
    if (!vin) return;
    if (btn.classList.contains("btnConfirmarSalida")) {
      // Confirmar salida: registra ENTREGAR_FINAL + pide el GPS en GLP
      handleConfirmarSalida_(vin, btn).catch(() => {});
    }
  });

  initMovCards_();
  bindPanelToggles_();
  bindObs_();

  // Mapa de zonas — se inicializa en enter() para tener nombre correcto del usuario
}

export function enter() {
  // Al entrar y no en init(): init() corre en el bootstrap, cuando la pantalla
  // del movilizador todavía puede no estar en el DOM.
  _avisoNotif?.().catch(() => {});
  paintRedir_();
  paintOrdenLista_();
  // GPS que quedaron por guardar (app cerrada, sin señal): se retoman.
  gpsColaCargar_();
  procesarColaGps_();
  refreshAll_().catch(() => {});
  startPoll_();
  // Inicializar (o re-inicializar) el mapa de zonas con el nombre actualizado del usuario
  if (!_zonasMapa) {
    _zonasMapa = initZonasMapa("movZonasMapaContainer", {
      readOnly: false,
      onZoneAction: () => refreshAll_().catch(() => {}),
      // Los carros en verde de las 15 zonas en la cartilla del hub: es el
      // número que el movilizador busca para saber si hay algo que sacar sin
      // abrir el mapa. La zona libre no cuenta (llega como enZonaLibre).
      onCounts: ({ finalizados }) => {
        setBadge_("movBadgeMapa", finalizados);
        alertarSiSubenListos_(finalizados);
      },
    });
  }
}

export function exit() {
  stopPoll_();
  closeMovQr_().catch(() => {});
  _zonasMapa?.destroy();
  _zonasMapa = null;
  _listosPrev_ = null;   // al volver a entrar, el primer conteo no suena
}
