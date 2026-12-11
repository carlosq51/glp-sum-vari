// =========================
// routes/simax.js
// Robot SIMAX desde Admin → Robot SIMAX.
//
// Requiere `supabase/migrations/017_simax-ejecuciones.sql`.
//
// QUIÉN HABLA CON QUIÉN
// ─────────────────────
// El robot (repo carlosq51/simax-robot, PowerShell) maneja SIMAX por
// Escritorio Remoto en una laptop. El servidor está en Render y no llega a
// esa laptop, así que es Agente-App.ps1 el que pregunta cada 2 s (latido),
// igual que stag-auto en routes/calibracion.js:
//
//   Admin ──POST /api/simax/ejecuciones──▶ servidor ◀──latido── laptop
//         (lista + Grupos/1x1 + Prueba/Real)          (+ progreso.json)
//   Admin ◀──GET /api/simax/estado──────── servidor ◀──fin────── laptop
//                                                     (+ Reporte_*.json)
//
//   · GET  /api/simax/estado               laptop en línea, la ejecución abierta
//                                           con su avance, últimas ejecuciones
//   · GET  /api/simax/ejecuciones/:id       una ejecución con lista y reporte
//   · POST /api/simax/ejecuciones           mandar una lista
//   · POST /api/simax/ejecuciones/:id/detener  cancelar (pendiente) o detener (corriendo)
//   · POST /api/simax/agente/latido         laptop: "estoy viva, así va el robot"
//                                            → le toca la lista pendiente y los comandos
//   · POST /api/simax/agente/empezo/:id     laptop: arrancó el robot con esa lista
//   · POST /api/simax/agente/local          laptop: alguien lo arrancó a mano (INICIAR.bat)
//   · POST /api/simax/agente/fin/:id        laptop: terminó, con el reporte
//
// POR QUÉ EN MEMORIA
// El avance cambia cada 2 s durante una hora. A la base van solo el pedido,
// el arranque y el final (con el reporte): tres escrituras por corrida. Si el
// servidor reinicia en medio, lo abierto se recarga de la base y el siguiente
// latido trae el avance de nuevo.
// =========================

import { Router } from "express";
import { supabaseServiceHeaders_ } from "../lib/supabase.js";
import { requireRol_ } from "../lib/authz.js";
import { emitEvent_ } from "../lib/events.js";
import { sendPushToEmails_ } from "../lib/push.js";
import { validarListaSimax_, resumirReporteSimax_, capturaSimax_, esCapturaSimax_ } from "../lib/simax-lista.js";
import { r2GuardarBinario_, r2LeerBinario_ } from "../r2-uploads.js";
import { randomUUID } from "node:crypto";

const router = Router();
const TABLA = "simax_ejecuciones";
const ROLES = ["ADMIN", "SUPERVISOR"];

// Sin latido en este tiempo, la laptop se da por apagada o sin internet.
const AGENTE_VIVO_MS = 15_000;
// Una lista que la laptop no tomó en este tiempo se cancela sola: si no, el
// robot arrancaría horas después, quizá con alguien usando la laptop.
const PENDIENTE_MAX_MS = 30 * 60_000;
// EN_CURSO sin ningún latido en este tiempo = la laptop se apagó a mitad.
const EN_CURSO_MUDA_MS = 10 * 60_000;
// La laptop dice que no corre nada (o corre otra cosa): pasado este margen,
// lo EN_CURSO se da por cortado (el robot tarda unos segundos en arrancar).
const INTERRUMPIDA_MARGEN_MS = 45_000;
// Lo terminado se queda en memoria un rato (con su registro de eventos).
const TERMINADA_EN_MEMORIA_MS = 2 * 60 * 60_000;
const MAX_EVENTOS = 120;

const ABIERTAS = new Set(["PENDIENTE", "EN_CURSO"]);
const FINALES = new Set(["TERMINADA", "DETENIDA", "CANCELADA", "ERROR"]);

const s_ = (v) => String(v ?? "").trim();
const emailDe_ = (req) => s_(req.body?.email || req.query?.email || req.get("x-user-email")).toLowerCase();

async function sb_(path, { method = "GET", body } = {}) {
  const h = supabaseServiceHeaders_();
  if (!h) throw new Error("Supabase no configurado (.env)");
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: body ? { ...h, Prefer: "return=representation" } : h,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`Supabase ${method} ${path.split("?")[0]}: ${r.status} ${t.slice(0, 200)}`);
  }
  return r.json();
}

function mensajeUtil_(err) {
  const m = String(err?.message || err || "");
  if (/simax_ejecuciones|42P01|PGRST205/i.test(m) && /does not exist|42P01|PGRST205|Could not find/i.test(m)) {
    return "Falta correr supabase/migrations/017_simax-ejecuciones.sql en Supabase.";
  }
  return m || "Error inesperado";
}

// ── Estado en memoria ────────────────────────────────────────────────────
const agente_ = { visto: 0, equipo: "", email: "", commit: "", ocupado: false, actual: "" };
const rechazo_ = { at: 0, email: "", error: "" };
// id → { fila, vivo: {at, progreso} | null, eventos: [], comandos: [], entregadaAt }
const trabajos_ = new Map();
let cargado_ = false;

const agenteEnLinea_ = () => Date.now() - agente_.visto < AGENTE_VIVO_MS;

function agenteDiag_() {
  const ahora = Date.now();
  return {
    enLinea: agenteEnLinea_(),
    equipo: agente_.equipo,
    commit: agente_.commit,
    ocupado: agente_.ocupado,
    vistoHaceS: agente_.visto ? Math.round((ahora - agente_.visto) / 1000) : null,
    rechazo: rechazo_.at > agente_.visto && ahora - rechazo_.at < 10 * 60_000
      ? { haceS: Math.round((ahora - rechazo_.at) / 1000), email: rechazo_.email, error: rechazo_.error }
      : null,
  };
}

async function cargar_() {
  if (cargado_) return;
  cargado_ = true;
  try {
    const filas = await sb_(`${TABLA}?select=*&estado=in.(PENDIENTE,EN_CURSO)&order=created_at.asc`);
    for (const f of filas || []) {
      if (!trabajos_.has(f.id)) trabajos_.set(f.id, { fila: f, vivo: null, eventos: Array.isArray(f.eventos) ? f.eventos : [], comandos: [] });
    }
  } catch (err) {
    cargado_ = false;
    console.warn("[simax] cargar:", err.message);
  }
}

const ultimoAvance_ = (t) => t.vivo?.at || Date.parse(t.fila.iniciada_at || t.fila.created_at) || 0;

async function limpiar_() {
  const ahora = Date.now();
  for (const [id, t] of trabajos_) {
    const est = t.fila.estado;
    if (est === "PENDIENTE" && ahora - Date.parse(t.fila.created_at) > PENDIENTE_MAX_MS) {
      await cerrar_(t, "CANCELADA", { error: "La laptop no la tomó en 30 min (apagada, sin internet o con el robot ocupado)." });
    } else if (est === "EN_CURSO" && ahora - Math.max(ultimoAvance_(t), agente_.visto) > EN_CURSO_MUDA_MS) {
      await cerrar_(t, "ERROR", { error: "La laptop dejó de responder a mitad (se apagó o perdió internet). Lo hecho quedó guardado en la laptop: vuelve a mandar la misma lista para continuar." });
    } else if (FINALES.has(est) && ahora - Date.parse(t.fila.terminada_at || t.fila.updated_at || t.fila.created_at) > TERMINADA_EN_MEMORIA_MS) {
      trabajos_.delete(id);
    }
  }
}

function abierta_() {
  let mejor = null;
  for (const t of trabajos_.values()) {
    if (!ABIERTAS.has(t.fila.estado)) continue;
    // la que está corriendo antes que la que espera
    if (!mejor || (t.fila.estado === "EN_CURSO" && mejor.fila.estado !== "EN_CURSO")) mejor = t;
  }
  return mejor;
}

async function patch_(t, patch) {
  Object.assign(t.fila, patch, { updated_at: new Date().toISOString() });
  try {
    await sb_(`${TABLA}?id=eq.${t.fila.id}`, { method: "PATCH", body: patch });
  } catch (err) {
    console.warn("[simax] PATCH:", err.message);
  }
}

function evento_(t, ev) {
  t.eventos.push({ at: new Date().toISOString(), ...ev });
  if (t.eventos.length > MAX_EVENTOS) t.eventos.splice(0, t.eventos.length - MAX_EVENTOS);
}

async function empezar_(t) {
  if (t.fila.estado !== "PENDIENTE") return;
  evento_(t, { estado: "corriendo", mensaje: "La laptop arrancó el robot" });
  await patch_(t, { estado: "EN_CURSO", iniciada_at: new Date().toISOString(), equipo: agente_.equipo || t.fila.equipo });
  emitEvent_("simax", { id: t.fila.id, estado: "EN_CURSO" });
}

async function cerrar_(t, estado, extra = {}) {
  if (FINALES.has(t.fila.estado)) return;
  if (extra.error) evento_(t, { estado: estado.toLowerCase(), mensaje: extra.error });
  await patch_(t, { estado, terminada_at: new Date().toISOString(), eventos: t.eventos, ...extra });
  emitEvent_("simax", { id: t.fila.id, estado });
  avisarFin_(t).catch(() => {});
}

/**
 * El resumen tal como lo ve la app: de la captura del error solo va que existe
 * (nombre, hora, tamaño), no su clave de R2. La imagen se pide aparte, con rol,
 * a GET /api/simax/ejecuciones/:id/captura.
 */
function resumenPublico_(r) {
  if (!r || typeof r !== "object" || !r.captura) return r || {};
  const { key, ...cap } = r.captura;
  return { ...r, captura: key ? cap : undefined };
}

/** Lo que ve la app de una ejecución. `completa` agrega lista y reporte. */
function vista_(t, { completa = false } = {}) {
  const f = t.fila;
  const v = {
    id: f.id, tipo: f.tipo, modo: f.modo, estado: f.estado, origen: f.origen,
    vin_prueba: f.vin_prueba, max_vin: f.max_vin, total_vin: f.total_vin,
    solicitado_por: f.solicitado_por, equipo: f.equipo,
    created_at: f.created_at, iniciada_at: f.iniciada_at, terminada_at: f.terminada_at,
    resumen: resumenPublico_(f.resumen), error: f.error || null,
    progreso: t.vivo?.progreso || f.progreso || null,
    progresoHaceS: t.vivo?.at ? Math.round((Date.now() - t.vivo.at) / 1000) : null,
    eventos: t.eventos || f.eventos || [],
    deteniendo: !!t.deteniendo,
  };
  if (completa) {
    v.lista = f.lista || null;
    v.reporte = f.reporte || null;
  }
  return v;
}

async function trabajo_(id) {
  await cargar_();
  if (trabajos_.has(id)) return trabajos_.get(id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const filas = await sb_(`${TABLA}?select=*&id=eq.${id}&limit=1`);
  if (!filas?.[0]) return null;
  return { fila: filas[0], vivo: null, eventos: Array.isArray(filas[0].eventos) ? filas[0].eventos : [], comandos: [], soloLectura: true };
}

// Lo que se guarda del progreso.json del robot: solo campos conocidos y cortos.
function progresoLimpio_(p) {
  if (!p || typeof p !== "object") return null;
  const txt = (k, n = 300) => (p[k] == null ? undefined : s_(p[k]).slice(0, n));
  const num = (k) => (Number.isFinite(+p[k]) && p[k] !== "" && p[k] != null ? +p[k] : undefined);
  const out = {
    estado: txt("estado", 20), modo: txt("modo", 30), fase: txt("fase", 80), origen: txt("origen", 80),
    paso: num("paso"), pasos: num("pasos"), actual: num("actual"), de: num("de"),
    encontrados: num("encontrados"), totalVin: num("totalVin"), vin: txt("vin", 30),
    mensaje: txt("mensaje", 400), captura: txt("captura", 200),
    inicio: txt("inicio", 30), actualizado: txt("actualizado", 30),
    origenes: Array.isArray(p.origenes) ? p.origenes.slice(0, 20).map(x => s_(x).slice(0, 80)) : undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined || out[k] === "") delete out[k];
  return out;
}

// Un evento cuando cambia lo importante (estado, fase, grupo, paso), no con
// cada VIN: "buscando 5 de 88" no es un evento, "paso 2 GUARDADO" sí.
function anotarCambio_(t, p) {
  const prev = t.vivo?.progreso;
  const clave = (x) => x ? [x.estado, x.fase, x.origen, x.paso].join("|") : "";
  if (clave(prev) === clave(p)) return;
  evento_(t, { estado: p.estado || "", fase: p.fase || "", origen: p.origen || "", mensaje: p.mensaje || "" });
}

// ─────────────────────────────────────────────────────────────────────────
//  App (Admin)
// ─────────────────────────────────────────────────────────────────────────

router.get("/api/simax/estado", requireRol_(...ROLES), async (req, res) => {
  try {
    await cargar_();
    await limpiar_();
    const ab = abierta_();
    let historial = [], tablaFalta = null;
    try {
      historial = await sb_(`${TABLA}?select=id,tipo,modo,estado,origen,total_vin,solicitado_por,equipo,created_at,iniciada_at,terminada_at,resumen,error` +
        `&order=created_at.desc&limit=30`);
    } catch (err) {
      tablaFalta = mensajeUtil_(err);
    }
    // Lo que está en memoria manda (el estado de la base puede ir 2 s atrás).
    historial = (historial || []).map(f => (trabajos_.has(f.id)
      ? { ...f, ...vista_(trabajos_.get(f.id)), eventos: undefined, progreso: undefined }
      : { ...f, resumen: resumenPublico_(f.resumen) }));
    res.json({ ok: true, agente: agenteDiag_(), abierta: ab ? vista_(ab) : null, historial, tablaFalta });
  } catch (err) {
    console.error("[simax] estado:", err.message);
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

router.get("/api/simax/ejecuciones/:id", requireRol_(...ROLES), async (req, res) => {
  try {
    const t = await trabajo_(s_(req.params.id));
    if (!t) return res.status(404).json({ ok: false, error: "No encuentro esa ejecución." });
    res.json({ ok: true, ejecucion: vista_(t, { completa: true }), agente: agenteDiag_() });
  } catch (err) {
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

router.post("/api/simax/ejecuciones", requireRol_(...ROLES), async (req, res) => {
  try {
    const b = req.body || {};
    const tipo = s_(b.tipo).toUpperCase();
    const modo = s_(b.modo).toUpperCase();
    if (!["GRUPOS", "UNO"].includes(tipo)) return res.status(400).json({ ok: false, error: "Elige Grupos o Uno por uno." });
    if (!["REAL", "PRUEBA"].includes(modo)) return res.status(400).json({ ok: false, error: "Elige Prueba o Real." });
    const v = validarListaSimax_(b.lista);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.error });
    let vinPrueba = null, maxVin = null;
    if (tipo === "UNO" && modo === "PRUEBA") {
      vinPrueba = s_(b.vin).toUpperCase();
      if (!v.lista.some(f => f.vin === vinPrueba)) return res.status(400).json({ ok: false, error: "Elige el VIN de la lista con el que se hace la prueba." });
    }
    if (tipo === "UNO" && modo === "REAL" && b.max != null && s_(b.max) !== "") {
      maxVin = Math.trunc(Number(b.max));
      if (!Number.isFinite(maxVin) || maxVin < 0) return res.status(400).json({ ok: false, error: "Máximo de VIN inválido." });
    }

    await cargar_();
    await limpiar_();
    if (!agenteEnLinea_()) {
      return res.status(409).json({ ok: false, error: "La laptop del robot no está conectada. Revisa que esté prendida, con internet y con el agente corriendo (INSTALAR-AGENTE.bat)." });
    }
    const ab = abierta_();
    if (ab) {
      return res.status(409).json({
        ok: false,
        error: ab.fila.estado === "PENDIENTE" ? "Ya hay una lista esperando a la laptop." : "El robot ya está corriendo. Espera a que termine o detenlo.",
        abierta: ab.fila.id,
      });
    }
    if (agente_.ocupado) return res.status(409).json({ ok: false, error: "El robot está corriendo en la laptop (lo arrancaron allí). Espera a que termine." });

    const creadas = await sb_(TABLA, {
      method: "POST",
      body: {
        tipo, modo, origen: "APP", vin_prueba: vinPrueba, max_vin: maxVin,
        lista: v.lista, total_vin: v.lista.length, solicitado_por: emailDe_(req),
      },
    });
    const fila = Array.isArray(creadas) ? creadas[0] : creadas;
    const t = { fila, vivo: null, eventos: [], comandos: [] };
    evento_(t, { estado: "pendiente", mensaje: `Lista enviada: ${v.lista.length} VIN` });
    trabajos_.set(fila.id, t);
    emitEvent_("simax", { id: fila.id, estado: "PENDIENTE" });
    res.json({ ok: true, ejecucion: vista_(t) });
  } catch (err) {
    console.error("[simax] POST:", err.message);
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

router.post("/api/simax/ejecuciones/:id/detener", requireRol_(...ROLES), async (req, res) => {
  try {
    const t = await trabajo_(s_(req.params.id));
    if (!t || t.soloLectura) return res.status(404).json({ ok: false, error: "No encuentro esa ejecución abierta." });
    if (!ABIERTAS.has(t.fila.estado)) return res.status(409).json({ ok: false, error: "Esa ejecución ya terminó." });
    const quien = emailDe_(req);
    // Todavía no empezó: se cancela aquí mismo y no se vuelve a entregar.
    // Si la laptop justo la tomó, el comando de abajo cierra el robot apenas arranque.
    if (t.fila.estado === "PENDIENTE") {
      if (t.entregadaAt) t.comandos.push({ accion: "detener", por: quien, at: Date.now() });
      await cerrar_(t, "CANCELADA", { error: `Cancelada por ${quien} antes de empezar.` });
      return res.json({ ok: true, ejecucion: vista_(t) });
    }
    t.comandos.push({ accion: "detener", por: quien, at: Date.now() });
    t.deteniendo = true;
    evento_(t, { estado: "deteniendo", mensaje: `Detener pedido por ${quien}` });
    res.json({ ok: true, ejecucion: vista_(t) });
  } catch (err) {
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

// ─────────────────────────────────────────────────────────────────────────
//  Laptop (simax-robot/Agente-App.ps1), con el correo de un ADMIN o SUPERVISOR
//  (config.local.json → app.email).
// ─────────────────────────────────────────────────────────────────────────

/** Anota los latidos rechazados: la pantalla dice por qué la laptop no aparece. */
function anotarLatido_(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400) {
      Object.assign(rechazo_, { at: Date.now(), email: emailDe_(req), error: s_(body?.error).slice(0, 200) || `HTTP ${res.statusCode}` });
      console.warn(`[simax] latido rechazado (${res.statusCode}) de ${rechazo_.email || "sin correo"}: ${rechazo_.error}`);
    }
    return json(body);
  };
  next();
}

router.post("/api/simax/agente/latido", anotarLatido_, requireRol_(...ROLES), async (req, res) => {
  try {
    await cargar_();
    const b = req.body || {};
    const actual = s_(b.actual);
    Object.assign(agente_, {
      visto: Date.now(),
      email: emailDe_(req),
      equipo: s_(b.equipo).slice(0, 60),
      commit: s_(b.commit).slice(0, 12),
      ocupado: !!b.ocupado,
      actual,
    });

    // Avance de lo que corre.
    const t = actual ? trabajos_.get(actual) : null;
    if (t && ABIERTAS.has(t.fila.estado)) {
      if (t.fila.estado === "PENDIENTE") await empezar_(t);
      const p = progresoLimpio_(b.progreso);
      if (p) {
        anotarCambio_(t, p);
        t.vivo = { at: Date.now(), progreso: p };
      } else if (t.vivo) {
        t.vivo.at = Date.now();   // sin progreso.json nuevo, pero el robot sigue vivo
      }
    }

    // Lo EN_CURSO que la laptop ya no está corriendo se cortó allá (se
    // reinició la laptop o el agente con el robot cerrado).
    for (const x of trabajos_.values()) {
      if (x.fila.estado === "EN_CURSO" && x.fila.id !== actual && Date.now() - ultimoAvance_(x) > INTERRUMPIDA_MARGEN_MS) {
        await cerrar_(x, "ERROR", { error: "El robot se cortó en la laptop (se cerró o se reinició). Lo hecho quedó guardado allí: vuelve a mandar la misma lista para continuar." });
      }
    }
    await limpiar_();

    // La lista que le toca: la pendiente más vieja, si la laptop está libre.
    let trabajo = null;
    if (!b.ocupado && !actual) {
      const pend = [...trabajos_.values()].filter(x => x.fila.estado === "PENDIENTE")
        .sort((a, c) => Date.parse(a.fila.created_at) - Date.parse(c.fila.created_at))[0];
      if (pend) {
        const f = pend.fila;
        pend.entregadaAt = Date.now();
        trabajo = { id: f.id, tipo: f.tipo, modo: f.modo, vin: f.vin_prueba || "", max: f.max_vin || 0, lista: f.lista || [] };
      }
    }

    const comandos = [];
    for (const x of trabajos_.values()) {
      if (x.comandos.length) {
        for (const c of x.comandos) comandos.push({ id: x.fila.id, ...c });
        x.comandos = [];
      }
    }
    res.json({ ok: true, trabajo, comandos });
  } catch (err) {
    console.error("[simax] latido:", err.message);
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

router.post("/api/simax/agente/empezo/:id", requireRol_(...ROLES), async (req, res) => {
  try {
    const t = await trabajo_(s_(req.params.id));
    if (!t || t.soloLectura) return res.status(404).json({ ok: false, error: "No encuentro esa ejecución." });
    agente_.visto = Date.now();
    await empezar_(t);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

/**
 * El robot corre y el agente no sabe de qué ejecución es: lo arrancaron a
 * mano desde INICIAR.bat, o el agente se reinició con el robot corriendo.
 * En el segundo caso se retoma la ejecución abierta; en el primero se crea
 * una nueva (sin lista: la tiene la laptop) para verla en la app.
 */
router.post("/api/simax/agente/local", requireRol_(...ROLES), async (req, res) => {
  try {
    await cargar_();
    agente_.visto = Date.now();
    const b = req.body || {};
    const tipo = s_(b.tipo).toUpperCase() === "GRUPOS" ? "GRUPOS" : "UNO";
    const modo = s_(b.modo).toUpperCase() === "REAL" ? "REAL" : "PRUEBA";
    const ab = abierta_();
    if (ab && (ab.fila.estado === "EN_CURSO" || ab.entregadaAt) && ab.fila.tipo === tipo && ab.fila.modo === modo) {
      await empezar_(ab);
      return res.json({ ok: true, id: ab.fila.id, retomada: true });
    }
    // Lo que esperaba ya no va a correr: la laptop está ocupada con otra cosa.
    if (ab) await cerrar_(ab, ab.fila.estado === "PENDIENTE" ? "CANCELADA" : "ERROR", { error: "Se empezó otra corrida del robot en la laptop." });

    const creadas = await sb_(TABLA, {
      method: "POST",
      body: {
        tipo, modo, origen: "LAPTOP", estado: "EN_CURSO", iniciada_at: new Date().toISOString(),
        solicitado_por: emailDe_(req), equipo: s_(b.equipo).slice(0, 60),
      },
    });
    const fila = Array.isArray(creadas) ? creadas[0] : creadas;
    const t = { fila, vivo: null, eventos: [], comandos: [] };
    evento_(t, { estado: "corriendo", mensaje: "Robot arrancado a mano en la laptop" });
    trabajos_.set(fila.id, t);
    emitEvent_("simax", { id: fila.id, estado: "EN_CURSO" });
    res.json({ ok: true, id: fila.id });
  } catch (err) {
    console.error("[simax] local:", err.message);
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

// El reporte no se guarda sin límite: un Excel de 3000 VIN son ~1 MB.
const REPORTE_MAX_FILAS = 6000;
function reporteLimpio_(r) {
  if (!r || typeof r !== "object" || !Array.isArray(r.hojas)) return null;
  return {
    tipo: s_(r.tipo).slice(0, 10), modo: s_(r.modo).slice(0, 10), generado: s_(r.generado).slice(0, 30), equipo: s_(r.equipo).slice(0, 60),
    hojas: r.hojas.slice(0, 6).map(h => ({
      nombre: s_(h?.nombre).slice(0, 40),
      headers: (Array.isArray(h?.headers) ? h.headers : []).slice(0, 30).map(x => s_(x).slice(0, 60)),
      rows: (Array.isArray(h?.rows) ? h.rows : []).slice(0, REPORTE_MAX_FILAS)
        .map(row => (Array.isArray(row) ? row : [row]).slice(0, 30).map(x => s_(x).slice(0, 400))),
    })),
  };
}

/**
 * La captura de pantalla del error (la manda la laptop con el fin) va a R2
 * con una clave que no se puede adivinar; en la fila queda solo su clave y
 * nombre. Si no llega, no es una imagen o R2 falla, se sigue sin ella: el
 * reporte importa más que la foto.
 */
async function guardarCaptura_(t, raw) {
  const c = capturaSimax_(raw);
  if (!c) return null;
  try {
    const bytes = Buffer.from(c.base64, "base64");
    if (!esCapturaSimax_(bytes, c.tipo)) return null;
    const key = `simax-capturas/${t.fila.id}/${randomUUID()}.${c.tipo === "image/png" ? "png" : "jpg"}`;
    await r2GuardarBinario_(key, bytes, c.tipo);
    return { key, nombre: c.nombre, tipo: c.tipo, bytes: bytes.length, at: new Date().toISOString() };
  } catch (err) {
    console.warn("[simax] captura:", err.message);
    return null;
  }
}

router.get("/api/simax/ejecuciones/:id/captura", requireRol_(...ROLES), async (req, res) => {
  try {
    const t = await trabajo_(s_(req.params.id));
    const key = t?.fila?.resumen?.captura?.key;
    if (!key) return res.status(404).json({ ok: false, error: "Esta ejecución no tiene captura de pantalla." });
    const { bytes, tipo } = await r2LeerBinario_(key);
    res.set("Content-Type", tipo || t.fila.resumen.captura.tipo || "image/jpeg");
    res.set("Cache-Control", "private, no-store");
    res.send(bytes);
  } catch (err) {
    console.error("[simax] captura GET:", err.message);
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

router.post("/api/simax/agente/fin/:id", requireRol_(...ROLES), async (req, res) => {
  try {
    const t = await trabajo_(s_(req.params.id));
    if (!t) return res.status(404).json({ ok: false, error: "No encuentro esa ejecución." });
    agente_.visto = Date.now();
    const b = req.body || {};
    const p = progresoLimpio_(b.progreso);
    if (p) { anotarCambio_(t, p); t.vivo = { at: Date.now(), progreso: p }; }
    const reporte = reporteLimpio_(b.reporte);
    // un fin repetido (la laptop reintenta si la app no respondió) no borra la captura ya guardada
    const captura = (await guardarCaptura_(t, b.captura)) || t.fila.resumen?.captura || null;
    const resumen = { ...(reporte ? resumirReporteSimax_(reporte) : {}), ...(captura ? { captura } : {}) };

    let estado = ["TERMINADA", "DETENIDA", "ERROR"].includes(s_(b.estado).toUpperCase()) ? s_(b.estado).toUpperCase() : "ERROR";
    let error = null;
    if (estado === "ERROR") error = p?.mensaje || (b.codigo != null ? `El robot terminó con código ${b.codigo}.` : "El robot terminó con error.");
    if (estado === "DETENIDA") error = s_(b.detenidoPor) ? `Detenido desde la app por ${s_(b.detenidoPor)}.` : "Se cerró la ventana del robot en la laptop antes de terminar.";
    if (estado === "TERMINADA" && p?.estado !== "terminado") evento_(t, { estado: "terminado", mensaje: p?.mensaje || "Terminado" });

    if (FINALES.has(t.fila.estado)) {
      // Ya se había dado por cortada (p. ej. sin señal un rato): el reporte igual sirve.
      await patch_(t, { progreso: p, reporte, resumen, eventos: t.eventos });
    } else {
      // empezó y terminó entre dos latidos (prueba que falla al instante)
      if (!t.fila.iniciada_at) t.fila.iniciada_at = new Date().toISOString();
      await cerrar_(t, estado, { progreso: p, reporte, resumen, iniciada_at: t.fila.iniciada_at, ...(error ? { error } : {}) });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[simax] fin:", err.message);
    res.status(500).json({ ok: false, error: mensajeUtil_(err) });
  }
});

/** Al terminar, aviso al celular de quien mandó la lista. */
async function avisarFin_(t) {
  const f = t.fila;
  if (f.origen !== "APP" || !f.solicitado_por) return;
  const r = f.resumen || {};
  const cuentas = r.total ? ` · ${r.registrados || 0} de ${r.total} registrados${r.noRegistrados ? `, ${r.noRegistrados} sin registrar` : ""}` : "";
  const txt = {
    TERMINADA: `✔ Terminó${cuentas}`,
    DETENIDA: `■ Detenido${cuentas}`,
    ERROR: `✘ ${s_(f.error).slice(0, 140)}`,
    CANCELADA: `Cancelado: ${s_(f.error).slice(0, 140)}`,
  }[f.estado] || f.estado;
  await sendPushToEmails_([f.solicitado_por], {
    title: `Robot SIMAX · ${f.tipo === "GRUPOS" ? "Grupos" : "1 x 1"} ${f.modo === "REAL" ? "Real" : "Prueba"}`,
    body: txt,
    tag: `simax-${f.id}`,
    vibrate: [300, 100, 300],
    data: { url: "/" },
  });
}

export default router;
