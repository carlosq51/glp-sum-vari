// =========================
// routes/whatsapp-produccion.js
// La producción de cada corte → grupo de WhatsApp, sola.
//
// A cada hora de la lista (lib/wsp-produccion.js · horasDelDia_) el servidor
// lee el LIVE, arma la tarjeta del corte y la deja en la cola de R2
// `avisos-wsp-prod/`. El agente de la laptop (whatsapp/produccion.mjs) la
// pasa a imagen con Chrome y la manda al grupo WSP_PROD_GRUPO.
//
// Cola APARTE de la de fallas (avisos-wsp/) a propósito: un agente viejo que
// no sepa de producción manda TODO lo que hay en su cola al grupo de fallas,
// y la tarjeta acabaría ahí como un texto suelto.
//
//   · GET  /api/whatsapp/produccion/cola      agente: lo pendiente
//   · POST /api/whatsapp/produccion/enviado   agente: ya salió
//   · GET  /api/whatsapp/produccion/vista     Admin: la tarjeta de un corte
//                                              (fecha, hora) sin mandarla
//   · POST /api/whatsapp/produccion/enviar    Admin: mandar ya el corte de
//                                              ahora (o el de una hora dada)
//
// Que un corte no salga dos veces: la marca WSP_PROD_ULTIMO en app_config
// ("2026-12-10 11:00"), que sobrevive a los reinicios, y el id fijo del aviso
// (PROD_<jornada>_<hhmm>): si se encola otra vez, pisa al mismo archivo.
// =========================

import { Router } from "express";
import { requireRol_ } from "../lib/authz.js";
import { emitEvent_ } from "../lib/events.js";
import { supabaseHeaders_ } from "../lib/supabase.js";
import { getConfig_, invalidateConfigCache_ } from "../lib/config.js";
import { jornadaPeru_ } from "../lib/utils.js";
import { minutoJornada_ } from "../lib/proyeccion.js";
import { minutosPE_, hhmmAMin_ } from "../public/js/core/format.js";
import { r2GuardarJson_, r2ListarJson_, r2BorrarKey_ } from "../r2-uploads.js";
import {
  horasDelDia_, corteQueToca_, resumenCorte_, textoCorte_, tarjetaHTML_, leerHoras_,
  TARJETA_ANCHO, altoTarjeta_,
} from "../lib/wsp-produccion.js";
import { liveDeJornada_, modelosDeVinsSrv_ } from "./supervisor.js";

const router = Router();
const PREFIJO = "avisos-wsp-prod/";
const CLAVE_ULTIMO = "WSP_PROD_ULTIMO";
const CHECK_MS = 30_000;
// Hasta cuántos minutos tarde se manda un corte (reinicio, servidor dormido).
const MARGEN_MIN = 20;

const s_ = (v) => String(v ?? "").trim();
const inicio_ = (cfg) => hhmmAMin_(String(cfg.LIVE_JORNADA_INICIO || "05:00")) ?? 300;

/** Los números y la tarjeta de un corte. `fresco`: sin cache (el corte de ahora). */
async function armarCorte_({ cfg, fecha, hora, fresco }) {
  const live = await liveDeJornada_(fecha, { fresco });
  const { horas } = horasDelDia_(cfg, live.fecha || fecha);
  // El modelo de cada mitad cerrada: el LIVE solo lo trae de los carros
  // completos, y la tabla lo pinta por técnico y tramo.
  const conocidos = new Set([...(live.cierresDet?.conv || []), ...(live.cierresDet?.cal || [])]
    .filter(c => c.modelo).map(c => c.vin));
  const faltan = new Set((live.techs || []).flatMap(t => (t.asignacionesHoy || [])
    .filter(a => a.estado === "FINALIZADO" && a.vin && !conocidos.has(a.vin)).map(a => a.vin)));
  const modelos = faltan.size ? await modelosDeVinsSrv_(faltan).catch(() => ({})) : {};
  const r = resumenCorte_({ live, cfg, hora, horas, modelos });
  return { r, texto: textoCorte_(r), html: tarjetaHTML_(r), alto: altoTarjeta_(r) };
}

async function encolar_({ cfg, fecha, hora, fresco = true }) {
  const grupo = s_(cfg.WSP_PROD_GRUPO);
  if (!grupo) throw new Error("Falta el grupo de WhatsApp (Admin → Configuración → Mensaje de producción).");
  const { r, texto, html, alto } = await armarCorte_({ cfg, fecha, hora, fresco });
  const id = `PROD_${r.fecha.replace(/-/g, "")}_${hora.replace(":", "")}`;
  await r2GuardarJson_(`${PREFIJO}${id}.json`, {
    id, tipo: "PRODUCCION", grupo, texto, html,
    ancho: TARJETA_ANCHO, alto,
    fecha: r.fecha, hora, creado: new Date().toISOString(),
  });
  emitEvent_("whatsapp-prod", { id });
  return { id, resumen: r, texto };
}

async function marcar_(valor) {
  await fetch(`${process.env.SUPABASE_URL}/rest/v1/app_config`, {
    method: "POST",
    headers: { ...supabaseHeaders_(), "Prefer": "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ key: CLAVE_ULTIMO, value: valor }),
  });
  invalidateConfigCache_();
}

// ── El reloj ─────────────────────────────────────────────────────────────
const enCurso = new Set();

async function tick_() {
  const cfg = await getConfig_();
  if (!s_(cfg.WSP_PROD_GRUPO)) return;
  const jornada = jornadaPeru_(cfg.LIVE_JORNADA_INICIO);
  const { horas } = horasDelDia_(cfg, jornada);
  if (!horas.length) return;

  const ini = inicio_(cfg);
  const ahora = minutosPE_();
  const hora = corteQueToca_(horas, ahora < ini ? ahora + 1440 : ahora, ini, MARGEN_MIN);
  if (!hora) return;
  const marca = `${jornada} ${hora}`;
  if (s_(cfg[CLAVE_ULTIMO]) === marca || enCurso.has(marca)) return;

  enCurso.add(marca);
  try {
    await encolar_({ cfg, fecha: jornada, hora });
    await marcar_(marca);
    console.log(`[WSP-PROD] corte ${marca} en cola`);
  } catch (e) {
    console.warn(`[WSP-PROD] corte ${marca}:`, e.message);
  } finally {
    // Se suelta aunque haya salido bien: desde aquí manda la marca de la base.
    // Si falló, el próximo tick (dentro del margen) lo vuelve a intentar.
    setTimeout(() => enCurso.delete(marca), CHECK_MS * 2).unref?.();
  }
}

export function scheduleProduccionWsp_() {
  setInterval(() => {
    tick_().catch(e => console.warn("[WSP-PROD] tick:", e.message));
  }, CHECK_MS).unref?.();
}

// ── Rutas ────────────────────────────────────────────────────────────────
function fechaValida_(q, hoy) {
  const f = s_(q);
  return /^\d{4}-\d{2}-\d{2}$/.test(f) && f <= hoy ? f : hoy;
}

router.get("/api/whatsapp/produccion/cola", requireRol_("ADMIN", "SUPERVISOR"), async (_req, res) => {
  try {
    const items = (await r2ListarJson_(PREFIJO)).map(x => x.data).filter(d => d?.id);
    res.json({ ok: true, items });
  } catch (err) {
    console.error("[WSP-PROD] cola:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post("/api/whatsapp/produccion/enviado", requireRol_("ADMIN", "SUPERVISOR"), async (req, res) => {
  const id = s_(req.body?.id);
  if (!/^PROD_\d{8}_\d{4}$/.test(id)) return res.status(400).json({ ok: false, error: "id inválido" });
  try {
    await r2BorrarKey_(`${PREFIJO}${id}.json`);
    res.json({ ok: true });
  } catch (err) {
    console.error("[WSP-PROD] enviado:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET ?fecha=YYYY-MM-DD&hora=HH:MM → { ok, html, texto, horas }
// Sin hora: la última de la lista de ese día (el cierre).
router.get("/api/whatsapp/produccion/vista", requireRol_("ADMIN", "SUPERVISOR"), async (req, res) => {
  try {
    const cfg = await getConfig_();
    const hoy = jornadaPeru_(cfg.LIVE_JORNADA_INICIO);
    const fecha = fechaValida_(req.query.fecha, hoy);
    const { horas, propias } = horasDelDia_(cfg, fecha);
    const hora = leerHoras_(req.query.hora)[0] || horas[horas.length - 1] || "16:30";
    const { texto, html, alto } = await armarCorte_({ cfg, fecha, hora, fresco: false });
    res.json({ ok: true, fecha, hora, horas, propias, texto, html, ancho: TARJETA_ANCHO, alto });
  } catch (e) {
    console.error("[WSP-PROD] vista:", e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// POST { hora? } → manda ya el corte de hoy a esa hora (por defecto, ahora).
router.post("/api/whatsapp/produccion/enviar", requireRol_("ADMIN"), async (req, res) => {
  try {
    const cfg = await getConfig_();
    const ini = inicio_(cfg);
    const jornada = jornadaPeru_(cfg.LIVE_JORNADA_INICIO);
    const ahoraTxt = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Lima", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date());
    const hora = leerHoras_(req.body?.hora)[0] || ahoraTxt;
    // Un corte del futuro no tiene datos: se manda como mucho el de ahora.
    const ahoraLin = minutoJornada_(ahoraTxt, ini);
    if (minutoJornada_(hora, ini) > ahoraLin) {
      return res.status(400).json({ ok: false, error: `Las ${hora} todavía no llegan.` });
    }
    const r = await encolar_({ cfg, fecha: jornada, hora });
    res.json({ ok: true, id: r.id, texto: r.texto });
  } catch (e) {
    console.error("[WSP-PROD] enviar:", e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

export default router;
