import { Router } from "express";
import { getUsuarioByEmail_ } from "../lib/authz.js";
import {
  supabaseHeaders_,
  supabaseGet_,
  supabasePost_,
  supabasePatch_,
  getCachedUserIdByEmail_,
  setCachedUserIdByEmail_,
} from "../lib/supabase.js";
import { addServerTiming_ } from "../lib/timing.js";
import { r2GetStatus } from "../r2-uploads.js";
import { bloqueosDeFotos } from "../lib/fin-prerequisites.js";
import { bloqueoCierreCalidad_ } from "./ot-calidad.js";
import { pendingSuggestions_ } from "../lib/ml-state.js";
import { emitEvent_ } from "../lib/events.js";
import { avisarCarroListo_ } from "../lib/aviso-listos.js";
import { avisarFotosRepetidas_ } from "../lib/aviso-fotos-repetidas.js";
import { getConfig_ } from "../lib/config.js";
import {
  esOtDeUnSoloRol_, estadoGeneralDeAsignacion_, estadoGeneralDeConversion_, inicioDiaPeruISO_,
  fechaPeruMenosDias_, slugMarca_,
} from "../lib/utils.js";
import { dispararMotor_, despachoReparteAhora_, apoyosPorPuesto_, duplaDeTrabajoDe_, zonasDeVins_ } from "./despacho.js";
import { jornadaFecha_ } from "../lib/despacho.js";
import {
  puedeColaborar_, notaApoyo_, notaDupla_, combinarNotas_,
  ESTADOS_CALIDAD_COLABORATIVA,
} from "../lib/colaboracion.js";
import { accionesDe_, esBloqueo_ } from "../lib/ot-estados.js";

const router = Router();

// ── Código de ramal legible ──────────────────────────────────────────────────
//
// Un ramal no tiene VIN, pero TODA la base cuelga de esa columna, así que hay
// que inventarle uno. Durante meses fue `RAMAL-<epoch>-<4 al azar>`: único, sí,
// pero ilegible — el supervisor leía "RAMAL-1790686306788-46NX" en el LIVE y no
// podía decir qué ramal había armado nadie.
//
// Ahora el código lleva encima lo único que se le pregunta a un ramal: qué
// marca es y cuál del día. `RAMAL-260929-JETOUR-07` se lee en voz alta, y se lee
// igual de bien en la base, en el CSV del reporte y en un WhatsApp.
//
// La unicidad la arbitra `vins` (vin es PRIMARY KEY): se calcula el siguiente
// correlativo, se INTENTA reservar, y si otro ramalero ganó la carrera el
// insert choca con 23505 y se prueba el siguiente. Ese reintento es lo que
// sustituye al sufijo aleatorio — sin él, dos "EMPEZAR RAMAL" en el mismo
// segundo se pisarían el código.
// ─────────────────────────────────────────────────────────────────────────────

const RAMAL_SEQ_MAX = 99;

function esDuplicado_(err) {
  const m = String(err?.message || err);
  return m.includes("23505") || m.includes("duplicate") || m.includes("already exists");
}

/** Reserva y devuelve el siguiente código libre del día para esa marca. */
async function nuevoVinRamal_(tipoRamal) {
  const prefijo = `RAMAL-${fechaPeruMenosDias_(0).slice(2).replace(/-/g, "")}-${slugMarca_(tipoRamal)}`;

  // Cuántos van hoy de esa marca. El correlativo va con dos dígitos a propósito:
  // así el orden lexicográfico de la PK coincide con el numérico y basta pedir
  // el último, sin traerse la lista entera.
  const previos = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/vins` +
    `?select=vin&vin=like.${encodeURIComponent(prefijo + "-*")}&order=vin.desc&limit=1`,
    { method: "GET", headers: supabaseHeaders_() },
  ).then(r => (r.ok ? r.json() : [])).catch(() => []);
  const ultimo = Number(String(previos[0]?.vin || "").split("-").pop()) || 0;

  for (let seq = ultimo + 1; seq <= RAMAL_SEQ_MAX; seq++) {
    const vin = `${prefijo}-${String(seq).padStart(2, "0")}`;
    try {
      await supabasePost_("vins", { vin, modelo: "RAMAL" });
      return vin;
    } catch (e) {
      if (!esDuplicado_(e)) throw e;   // la base falló de verdad, no es carrera
    }
  }

  // Más de 99 de la misma marca en un día no ha pasado nunca. Si pasa, el taller
  // no se para: se vuelve a un sufijo único por construcción.
  return `${prefijo}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
}

// ── Helpers compartidos por mis-activas y mis-finalizadas ────────────────────

const ASG_SELECT = [
  "id,work_order_id,tipo_ot,rol_trabajo,estado_actual",
  "running_since,tiempo_trab_ms,updated_at,last_nota,user_id",
  "usuarios!inner(id,email,nombre)",
  "work_orders(id,vin,tipo_ramal,fecha_creacion,vins(reductor_asignado,tanque_asignado))",
].join(",");

// Resuelve user_id desde email (con cache). Lanza { status, error } si no existe.
async function resolveUserId_(email, userId) {
  let finalUserId = userId;
  let tecnicoEmail = email;
  if (!finalUserId && email) {
    finalUserId = getCachedUserIdByEmail_(email);
    if (!finalUserId) {
      const usuarios = await supabaseGet_("usuarios", { email });
      if (!usuarios?.length) throw { status: 404, error: "Usuario no encontrado" };
      finalUserId = usuarios[0].id;
      tecnicoEmail = usuarios[0].email;
      setCachedUserIdByEmail_(email, finalUserId);
    }
  } else if (finalUserId) {
    const usuarios = await supabaseGet_("usuarios", { id: `eq.${finalUserId}` });
    if (usuarios?.length) tecnicoEmail = usuarios[0].email;
  }
  return { finalUserId, tecnicoEmail };
}

// PostgREST devuelve el embed como OBJETO cuando la relación es de muchos a uno
// y como ARRAY cuando la lee por el otro lado. Aquí conviven los dos casos
// (`usuarios!inner(...)` llega como objeto), y leer siempre `[0]` dejaba el
// nombre del titular en blanco — que es justo el dato que necesita la tarjeta
// de una OT ajena. Se aplana una vez, en un sitio.
const uno_ = (x) => (Array.isArray(x) ? x[0] : x) || {};

// Fila de `asignaciones` → item que pinta la tarjeta del técnico.
// Lo comparten la lista propia y la de CALIDAD ajena: si cada una armara el
// suyo, la misma OT se vería distinta según de qué lista viniera.
function mapAsignacion_(asg, tecnicoEmail) {
  const wo    = uno_(asg.work_orders);
  const dueno = uno_(asg.usuarios);
  const vins  = uno_(wo.vins);
  return {
    id:                 asg.id,
    work_order_id:      asg.work_order_id,
    tipo_ot:            asg.tipo_ot,
    rol_trabajo:        asg.rol_trabajo,
    estado_actual:      asg.estado_actual,
    running_since:      asg.running_since,
    created_at:         asg.running_since || wo.fecha_creacion || "",
    fecha_creacion:     wo.fecha_creacion || "",
    tiempo_trab_ms:     asg.tiempo_trab_ms || 0,
    updated_at:         asg.updated_at,
    last_nota:          asg.last_nota || "",
    vin:                wo.vin || "",
    tipo_ramal:         wo.tipo_ramal || "",
    tipoRamal:          wo.tipo_ramal || "",
    estado:             asg.estado_actual,
    tiempo_ms:          asg.tiempo_trab_ms || 0,
    reductor_asignado:  vins.reductor_asignado || "",
    tanque_asignado:    vins.tanque_asignado   || "",
    tecnico_id:         asg.user_id,
    tecnico_email:      dueno.email  || tecnicoEmail || "",
    tecnico_nombre:     dueno.nombre || "",
  };
}

// Consulta asignaciones y normaliza el resultado.
// filtro: string que va directo en la querystring de Supabase
// (ej. "activo=eq.true&estado_actual=eq.FINALIZADO&limit=5000")
async function fetchAsignaciones_(filtro, tecnicoEmail = "") {
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const headers = supabaseHeaders_();
  const url = `${SUPABASE_URL}/rest/v1/asignaciones?${filtro}&select=${ASG_SELECT}&order=updated_at.desc`;
  const r = await fetch(url, { method: "GET", headers });
  if (!r.ok) throw new Error(`Supabase asignaciones ${r.status}`);

  const asignaciones = await r.json();
  return (asignaciones || []).map(asg => mapAsignacion_(asg, tecnicoEmail));
}

async function fetchAsignacionesByUser_(finalUserId, tecnicoEmail, filtro) {
  return fetchAsignaciones_(`user_id=eq.${finalUserId}&${filtro}`, tecnicoEmail);
}

// ── CALIDAD colaborativa: poder tocarla no servía de nada si no se veía ──────
//
// El permiso ya existía (lib/colaboracion.js, y el 409 de /api/evento que lo
// consulta): el segundo inspector puede accionar la OT que el primero empezó.
// Pero la lista de trabajos activos seguía siendo `user_id=eq.yo`, así que la
// OT de Wilmer no aparecía en la pantalla de Jesús y el permiso solo servía si
// Jesús adivinaba el VIN y lo escribía a mano. Un permiso que no se ve no
// existe: en el taller se seguía esperando a que volviera el otro.
//
// El crédito NO se mueve —el user_id sigue siendo el del titular— y por eso las
// OTs ajenas viajan marcadas con `ajena` y con el nombre de quien las registró:
// la tarjeta tiene que decir de quién es. El CIERRE tampoco se mueve: el otro
// inspector la ve y la acciona, pero el FIN lo da su titular (puedeColaborar_).
const _esCalidadCache = new Map();          // user_id → { ts, es }
const CALIDAD_CACHE_MS = 10 * 60 * 1000;

async function esInspectorCalidad_(userId) {
  if (!userId) return false;
  const hit = _esCalidadCache.get(userId);
  if (hit && (Date.now() - hit.ts) < CALIDAD_CACHE_MS) return hit.es;
  try {
    const mods = await supabaseGet_("usuario_modulos", { user_id: userId });
    const es = (mods || []).some(m => String(m.modulo || "").toUpperCase() === "CALIDAD");
    _esCalidadCache.set(userId, { ts: Date.now(), es });
    return es;
  } catch {
    // Ante un fallo de lectura, la lista de siempre. No se abre una puerta
    // porque una consulta accesoria se haya caído.
    return false;
  }
}

/**
 * OTs de CALIDAD de los DEMÁS inspectores que este puede accionar.
 *
 * Solo las que el titular ya empezó: es la misma frontera de puedeColaborar_
 * (ESTADOS_CALIDAD_COLABORATIVA). Enseñar una SIN_INICIAR sería invitar a entrar
 * a una inspección que nadie hizo, y además la acción rebotaría con 409.
 *
 * Devuelve [] si el usuario no es inspector. Que falle Supabase lo maneja quien
 * llama: quedarse sin las ajenas es una pantalla incompleta, quedarse sin las
 * propias es no poder trabajar.
 */
async function calidadDeOtros_(finalUserId) {
  if (!finalUserId) return [];
  if (!(await esInspectorCalidad_(finalUserId))) return [];
  const estados = ESTADOS_CALIDAD_COLABORATIVA.join(",");
  const items = await fetchAsignaciones_(
    `user_id=neq.${finalUserId}&tipo_ot=eq.CALIDAD&activo=eq.true&estado_actual=in.(${estados})`,
  );
  return items.map(it => ({
    ...it,
    ajena: true,
    titular_nombre: it.tecnico_nombre || "",
    titular_email:  it.tecnico_email  || "",
  }));
}

/**
 * activasDe_ — la lista de trabajos abiertos de alguien, completa.
 *
 * "Completa" son tres cosas, y las tres tienen que ir juntas:
 *   1. sus asignaciones activas,
 *   2. las de CALIDAD que el otro inspector ya empezó,
 *   3. la plaza donde está aparcado cada carro.
 *
 * Existe porque /api/mis-activas y /api/sync alimentan LA MISMA pantalla y las
 * hacían por separado: dos consultas distintas, dos mapeos distintos y los
 * pasos 2 y 3 copiados. La zona ya se había quedado fuera de uno de los dos
 * antes, y el síntoma de eso es de los peores: la plaza aparece o desaparece
 * según por qué camino entró el dato.
 *
 * Los fallos de los pasos 2 y 3 no tumban la lista: quedarse sin las ajenas o
 * sin la plaza es una pantalla incompleta; quedarse sin las propias es no poder
 * trabajar.
 */
async function activasDe_(finalUserId, tecnicoEmail) {
  const items = await fetchAsignacionesByUser_(
    finalUserId, tecnicoEmail, "activo=eq.true&estado_actual=neq.FINALIZADO",
  );

  try {
    const ajenas = await calidadDeOtros_(finalUserId);
    for (const a of ajenas) if (!items.some(i => i.id === a.id)) items.push(a);
  } catch (e) {
    console.warn("[activas] calidad colaborativa:", e.message);
  }

  // En una OT cerrada la zona no se pide: ahí ya no dice dónde está el carro
  // —lo más probable es que se haya ido— y sería una consulta de más por
  // refresco para acabar mostrando algo falso.
  try {
    const zonas = await zonasDeVins_(items.map(i => i.vin));
    for (const it of items) it.zona = zonas.get(it.vin) ?? null;
  } catch (e) {
    console.warn("[activas] no se pudo resolver zonas:", e.message);
  }

  return items;
}

/** Nombre de un usuario por id. Devuelve "" si no se puede: una nota sin
 *  nombre es preferible a romper el cierre de un carro. */
async function nombreDeUsuario_(userId) {
  if (!userId) return "";
  try {
    const u = await supabaseGet_("usuarios", { id: userId });
    return String(u?.[0]?.nombre || "").trim();
  } catch { return ""; }
}

// Registra omisión en Supabase (tabla pairing_omisiones).
// Reglas:
//   mode="pair"    → omisión solo si el complementario del carro NO está en los IDs sugeridos.
//   mode="new_car" → omisión si el carro ya tiene un complementario trabajando.
//   sin sugerencia → complementario activo = omisión directa.
async function checkAndRecordOmision_(userId, nombre, rolTrabajo, workOrderId, vin) {
  try {
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const hdrs         = supabaseHeaders_();
    const complemento  = rolTrabajo === "MOTOR" ? "TANQUE" : rolTrabajo === "TANQUE" ? "MOTOR" : null;
    if (!complemento) return;

    // ¿Hay un complementario ACTIVO en este work_order?
    const rComp = await fetch(
      `${SUPABASE_URL}/rest/v1/asignaciones?work_order_id=eq.${workOrderId}&rol_trabajo=eq.${complemento}&activo=eq.true&estado_actual=neq.FINALIZADO&select=id,user_id`,
      { method: "GET", headers: hdrs }
    );
    const compRows = rComp.ok ? await rComp.json() : [];

    if (!compRows.length) { pendingSuggestions_.delete(userId); return; }

    const complementUserId = compRows[0]?.user_id;
    const suggestion = pendingSuggestions_.get(userId);
    const TWO_HOURS  = 2 * 60 * 60 * 1000;
    const isRecent   = suggestion && (Date.now() - suggestion.ts) < TWO_HOURS;

    let isOmision = false;
    let modeUsed  = "sin_sugerencia";

    if (isRecent) {
      modeUsed = suggestion.mode;
      isOmision = suggestion.mode === "new_car"
        ? true
        : !suggestion.suggestedIds.includes(complementUserId);
    } else {
      isOmision = true;
    }

    pendingSuggestions_.delete(userId);
    if (!isOmision) {
      console.log(`[OMISION] ${nombre} ok — complementario sugerido (modo: ${modeUsed})`);
      return;
    }

    // Obtener modelo del VIN para enriquecer el registro
    let modelo = null;
    try {
      const rVin = await fetch(
        `${SUPABASE_URL}/rest/v1/vins?vin=eq.${encodeURIComponent(vin)}&select=modelo&limit=1`,
        { method: "GET", headers: hdrs }
      );
      modelo = rVin.ok ? (await rVin.json())[0]?.modelo || null : null;
    } catch {}

    await fetch(`${SUPABASE_URL}/rest/v1/pairing_omisiones`, {
      method:  "POST",
      headers: { ...hdrs, "Prefer": "return=minimal" },
      body:    JSON.stringify({
        user_id:       userId,
        nombre,
        rol_trabajo:   rolTrabajo,
        work_order_id: workOrderId,
        vin,
        modelo,
        mode:          modeUsed,
        suggested_ids: suggestion?.suggestedIds || [],
        complement_id: complementUserId || null,
      }),
    });
    console.log(`[OMISION] ${nombre} (${rolTrabajo}) VIN=${vin} modelo=${modelo} modo=${modeUsed}`);
  } catch (err) {
    console.warn("[OMISION] Error al registrar:", err.message);
  }
}

// endpoint Node → Supabase (me) - LECTURA SOLO
router.get("/api/me", async (req, res) => {
  try {
    const email = String(req.query.email || "").trim().toLowerCase();
    const timings = [];

    if (!email) {
      addServerTiming_(res, timings);
      return res.status(400).json({ ok: false, error: "Falta ?email=" });
    }

    // ?? LECTURA DESDE SUPABASE
    const t1 = Date.now();
    const usuarios = await supabaseGet_("usuarios", { email });
    timings.push({ label: "usuarios_by_email", duration: Date.now() - t1 });

    if (!usuarios || !usuarios.length) {
      addServerTiming_(res, timings);
      return res.status(404).json({ ok: false, error: "Usuario no encontrado" });
    }

    const usuario = usuarios[0];

    // Obtener módulos del usuario
    const t2 = Date.now();
    const modulos = await supabaseGet_("usuario_modulos", { user_id: usuario.id });
    timings.push({ label: "user_modulos", duration: Date.now() - t2 });

    addServerTiming_(res, timings);
    return res.json({
      ok: true,
      profile: {
        id: usuario.id,
        email: usuario.email,
        nombre: usuario.nombre,
        rol: usuario.rol,
        especialidad: usuario.especialidad,
        activo: usuario.activo,
        modulos: Array.isArray(modulos) ? modulos.map(m => m.modulo) : [],
      }
    });
  } catch (e) {
    console.error("[GET /api/me]", e.message);
    addServerTiming_(res, timings || []);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

router.get("/api/mis-activas", async (req, res) => {
  try {
    const email  = String(req.query.email  || "").trim().toLowerCase();
    const userId = String(req.query.userId || "").trim();
    if (!email && !userId) return res.status(400).json({ ok: false, error: "Envía ?email= o ?userId=" });

    const t1 = Date.now();
    const { finalUserId, tecnicoEmail } = await resolveUserId_(email, userId);
    const items = await activasDe_(finalUserId, tecnicoEmail);

    const duration = Date.now() - t1;

    res.set("Server-Timing", `query;dur=${duration}`);
    return res.json({ ok: true, items, count: items.length, _timing: `${duration}ms` });
  } catch (e) {
    if (e.status === 404) return res.status(404).json({ ok: false, error: e.error });
    console.error("[GET /api/mis-activas]", e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

router.get("/api/mis-finalizadas", async (req, res) => {
  try {
    const email  = String(req.query.email  || "").trim().toLowerCase();
    const userId = String(req.query.userId || "").trim();
    if (!email && !userId) return res.status(400).json({ ok: false, error: "Envía ?email= o ?userId=" });

    const t1 = Date.now();
    const { finalUserId, tecnicoEmail } = await resolveUserId_(email, userId);

    // Acotado por VENTANA y TOPE, no "todo el histórico del técnico".
    //
    // Estaba en limit=5000 sin filtro de fecha, que es tanto como no tener
    // tope: devolvía 141 KB para un ramalero y 277 KB para un técnico veterano,
    // y crecía sola cada mes. La lista la pinta "Mi rendimiento" y los
    // finalizados del ramalero — pantallas donde nadie revisa carros de hace
    // cuatro meses desde el celular. Para eso está el reporte del supervisor.
    //
    // Mismos límites que la ruta directa a Supabase del navegador
    // (public/js/core/supabase-client.js): si divergieran, el técnico vería una
    // lista distinta según si Supabase está configurado o no.
    const { LIM_FINALIZADOS_DIAS, LIM_FINALIZADOS, LIM_FINALIZADOS_RANGO } = await getConfig_();

    // ?desde=&hasta= (YYYY-MM-DD, días de Perú): el que pide ELIGE qué días
    // quiere ver — el ramalero justificando su producción. Ahí el rango ya
    // acota, y el tope sube para no cortarle el mes a la mitad. Sin rango,
    // la ventana móvil de siempre.
    const RE_DIA = /^\d{4}-\d{2}-\d{2}$/;
    const pedidos = [req.query.desde, req.query.hasta].map(String).filter(f => RE_DIA.test(f)).sort();
    let filtroFecha, tope;
    if (pedidos.length) {
      const lo = pedidos[0], hi = pedidos[pedidos.length - 1];
      filtroFecha =
        `updated_at=gte.${encodeURIComponent(inicioDiaPeruISO_(lo))}` +
        `&updated_at=lt.${encodeURIComponent(inicioDiaPeruISO_(hi, 1))}`;
      tope = Math.max(1, Number(LIM_FINALIZADOS_RANGO) || 1000);
    } else {
      const dias  = Math.max(1, Number(LIM_FINALIZADOS_DIAS) || 30);
      const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
      filtroFecha = `updated_at=gte.${encodeURIComponent(desde)}`;
      tope = Math.max(1, Number(LIM_FINALIZADOS) || 100);
    }

    // Sin `order` aquí: fetchAsignacionesByUser_ ya lo añade (updated_at.desc),
    // y dos parámetros `order` en la misma URL de PostgREST no son idempotentes.
    // `activo=eq.true`: el carro que se le quitó a alguien deja de estar en
    // SU lista. Sin esto, el técnico seguía viendo como suyo un carro que los
    // reportes ya no le contaban, que es la peor de las dos mentiras posibles.
    const items = await fetchAsignacionesByUser_(
      finalUserId, tecnicoEmail,
      `activo=eq.true&estado_actual=eq.FINALIZADO&${filtroFecha}&limit=${tope}`,
    );
    const duration = Date.now() - t1;

    res.set("Server-Timing", `query;dur=${duration}`);
    return res.json({ ok: true, items, count: items.length, _timing: `${duration}ms` });
  } catch (e) {
    if (e.status === 404) return res.status(404).json({ ok: false, error: e.error });
    console.error("[GET /api/mis-finalizadas]", e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

router.post("/api/evento", async (req, res) => {
  try {
    const body = req.body || {};

    const email = body.email;
    let vin = String(body.vin || "").trim().toUpperCase();
    const rolTrabajo = String(body.rolTrabajo || "").trim().toUpperCase();
    const accion = String(body.accion || "").trim().toUpperCase();
    const nota = String(body.nota || "").trim();
    const tipoRamal = String(body.tipoRamal || "").trim();
    const conversionIdBody = String(body.conversionId || "").trim();

    // RAMALERO no usa VIN: generar pseudo-VIN o buscar por conversionId
    const isRamalero = rolTrabajo === "RAMALERO";

    // Un ramalero arma UN ramal a la vez. Con dos corriendo en paralelo el
    // reloj de cada uno se superpone y los minutos por ramal dejan de ser
    // ciertos (pedido de Carlos, 2026-11-24). Vale para todos los ramaleros.
    // Se revisa antes de reservar el pseudo-VIN para no dejar códigos huérfanos.
    if (isRamalero && (accion === "INICIO" || accion === "REANUDAR") && email) {
      const uid = (await getUsuarioByEmail_(email))?.id;
      if (uid) {
        const rCorr = await fetch(
          `${process.env.SUPABASE_URL}/rest/v1/asignaciones?user_id=eq.${uid}` +
          `&rol_trabajo=eq.RAMALERO&activo=eq.true&estado_actual=eq.TRABAJANDO&select=id&limit=1`,
          { method: "GET", headers: supabaseHeaders_() },
        );
        const corriendo = rCorr.ok ? await rCorr.json() : [];
        if (Array.isArray(corriendo) && corriendo.length) {
          return res.status(409).json({
            ok: false,
            error: "Ya tienes un ramal en curso. Finalízalo (o páusalo) antes de empezar otro.",
            errorType: "RAMAL_EN_CURSO",
          });
        }
      }
    }
    // Para RAMALERO con WO existente, resolver VIN o generar uno
    if (isRamalero && !vin && conversionIdBody) {
      const woExist = await supabaseGet_("work_orders", { id: conversionIdBody });
      if (woExist?.length) {
        vin = woExist[0].vin || "";
        // Si el WO existe pero no tiene VIN, generar pseudo-VIN y actualizar el WO
        if (!vin) {
          // nuevoVinRamal_ ya deja la fila en `vins` al reservar el código.
          vin = await nuevoVinRamal_(tipoRamal);
          // Actualizar el work_order con el VIN generado
          try {
            await supabasePatch_("work_orders", { id: conversionIdBody }, { vin });
            console.log(`[EVENTO] VIN generado y asignado a WO ${conversionIdBody}: ${vin}`);
          } catch (e) {
            console.warn(`[EVENTO] No se pudo actualizar WO con VIN:`, e.message);
          }
        }
      }
    }
    if (isRamalero && !vin && accion === "INICIO") {
      // Nuevo ramal: código legible y único (queda reservado en `vins`)
      vin = await nuevoVinRamal_(tipoRamal);
    }

    // Un código RAMAL-… es un ramal, no un carro: solo el ramalero lo trabaja.
    // Calidad llegó a iniciar (y cerrar) OTs sobre ramales eligiéndolos en el
    // buscador de VIN; el buscador ya no los ofrece y aquí se cierra la puerta.
    if (!isRamalero && /^RAMAL-/i.test(vin)) {
      return res.status(400).json({
        ok: false,
        error: `"${vin}" es un ramal, no un carro. Escribe el VIN del vehículo.`,
        errorType: "VIN_ES_RAMAL",
        vin,
      });
    }

    if (!email || !vin || !rolTrabajo || !accion) {
      return res.status(400).json({
        ok: false,
        error: "Faltan campos: email, vin, rolTrabajo, accion"
      });
    }

    const t1 = Date.now();

    // 1?? Obtener user_id (cache de lib/authz.js)
    const userId = (await getUsuarioByEmail_(email))?.id;
    if (!userId) {
      return res.status(404).json({ ok: false, error: "Usuario no encontrado" });
    }

    // 2️⃣ Mapear rolTrabajo → tipo_ot para buscar el work_order correcto
    const ROL_TO_TIPO_OT = {
      "MOTOR": "CONVERSION",
      "TANQUE": "CONVERSION",
      "CALIDAD": "CALIDAD",
      "RAMALERO": "RAMALERO",
    };
    const tipoOtBuscado = ROL_TO_TIPO_OT[rolTrabajo] || "CONVERSION";

    // Buscar work_order por VIN + tipo_ot (evita tomar el WO equivocado)
    let workOrders = await supabaseGet_("work_orders", { vin, tipo_ot: tipoOtBuscado });
    let workOrderId, tipoOt;

    if (!workOrders || !workOrders.length) {
      // Verificar si el VIN existe en la lista de VINs válidos
      let vins = await supabaseGet_("vins", { vin });

      if (!vins || !vins.length) {
        // ⚠️ VIN NO EXISTE EN LA LISTA
        // Para RAMALERO: crear pseudo-VIN automáticamente (ya generado arriba)
        // Para otros roles: ERROR - VIN debe existir en la lista
        if (isRamalero) {
          // RAMALERO puede crear VINs automáticamente (pseudo-VINs)
          try {
            const vinData = {
              vin: vin,
              modelo: "RAMAL",
            };
            await supabasePost_("vins", vinData);
            console.log(`[EVENTO] Pseudo-VIN RAMALERO creado: ${vin}`);
          } catch (vinErr) {
            const errMsg = String(vinErr.message || vinErr);
            // Si ya existe (duplicate), está bien
            if (!errMsg.includes("23505") && !errMsg.includes("duplicate") && !errMsg.includes("already exists")) {
              console.error(`[EVENTO] Error creando pseudo-VIN RAMALERO:`, errMsg);
              throw new Error(`No se pudo crear pseudo-VIN RAMALERO: ${errMsg}`);
            }
          }
        } else {
          // ❌ ERROR: VIN no existe en la lista - NO se debe crear automáticamente
          console.warn(`[EVENTO] VIN inválido: ${vin} no existe en la lista de VINs`);
          return res.status(404).json({
            ok: false,
            error: `El VIN "${vin}" no existe en la lista de vehículos registrados. Verifica que el VIN sea correcto.`,
            errorType: "VIN_NOT_FOUND",
            vin: vin,
          });
        }
      }

      // ✅ Ahora sí CREAR work_order con el tipo_ot correcto
      try {
        const woData = {
          tipo_ot: tipoOtBuscado,
          vin: vin,
          estado_general: "PENDIENTE",
        };
        // RAMALERO: guardar tipo_ramal en el work_order
        if (isRamalero && tipoRamal) woData.tipo_ramal = tipoRamal;
        const createdWO = await supabasePost_("work_orders", woData);
        const wo = Array.isArray(createdWO) ? createdWO[0] : createdWO;
        workOrderId = wo.id;
        tipoOt = wo.tipo_ot;
        console.log(`[EVENTO] Work Order creado: ${workOrderId} para VIN ${vin}, tipo_ot=${tipoOt}`);
      } catch (woErr) {
        const errMsg = String(woErr.message || woErr);
        console.error(`[EVENTO] CRÍTICO - No se pudo crear Work Order:`, errMsg);
        throw new Error(`No se pudo crear Work Order para VIN ${vin}: ${errMsg}`);
      }
    } else {
      workOrderId = workOrders[0].id;
      tipoOt = workOrders[0].tipo_ot;
      console.log(`[EVENTO] Work Order existente encontrado: ${workOrderId} (tipo_ot=${tipoOt})`);
    }

    // Calidad no se cierra si el Registro de OT dice que el tanque o el
    // reductor no coinciden con el equipo virtual (routes/ot-calidad.js).
    if (accion === "FIN" && String(tipoOt || "").toUpperCase() === "CALIDAD") {
      const bloqueo = await bloqueoCierreCalidad_(vin);
      if (bloqueo) {
        return res.status(409).json({ ok: false, error: bloqueo, errorType: "OT_CALIDAD_NO_COINCIDE", vin });
      }
    }

    // 3?? Buscar asignación ACTIVA por (work_order_id, rol_trabajo) - SIN filtrar user_id
    // Esto devuelve la asignación activa EXISTENTE, sea de quien sea
    let query = `${process.env.SUPABASE_URL}/rest/v1/asignaciones?`;
    query += `work_order_id=eq.${workOrderId}&rol_trabajo=eq.${rolTrabajo}&activo=eq.true`;

    const headers = supabaseHeaders_();
    const res_asg = await fetch(query, { method: "GET", headers });
    const asignacionesActivas = (await res_asg.json()) || [];
    const asignacionActiva = asignacionesActivas.length > 0 ? asignacionesActivas[0] : null;

    // 4?? ¿Es de otro? Antes de rebotar, mirar si puede COLABORAR.
    //
    // La regla "cada OT tiene un dueño y solo él la mueve" sigue siendo la de
    // por defecto — sin dueño, dos técnicos se pisan el mismo carro y el tiempo
    // trabajado deja de significar nada. Pero tiene dos excepciones que el
    // taller ya resolvía por fuera del sistema (ver lib/colaboracion.js):
    // el AYUDANTE del carro extra, y el segundo inspector de CALIDAD.
    //
    // En ninguna de las dos se mueve el user_id: el crédito sigue siendo de
    // quien la registró. Lo que se abre es quién la acciona, no de quién es.
    let apoyoDelPuesto = null;   // dupla de apoyo, si quien pide es el ayudante
    let colaborando = false;     // acciona una OT ajena con permiso

    if (asignacionActiva && asignacionActiva.user_id !== userId) {
      try {
        const apoyos = await apoyosPorPuesto_(jornadaFecha_());
        const a = apoyos.get(`${vin}|${rolTrabajo}`);
        if (a && a.ayudanteId === userId && a.anclaId === asignacionActiva.user_id) {
          apoyoDelPuesto = a;
        }
      } catch (e) {
        // Si no se puede leer el apoyo, NO se asume que lo hay: se cae al
        // rechazo de siempre. Un fallo de lectura no debe abrir una puerta.
        console.warn("[EVENTO] No se pudo leer el apoyo del puesto:", e.message);
      }

      const permiso = puedeColaborar_({
        tipoOt,
        estadoTitular: asignacionActiva.estado_actual,
        esApoyo: !!apoyoDelPuesto,
        accion,
      });

      if (!permiso.permitido) {
        // Obtener nombre del usuario que tiene asignada
        let otroUsuario = "otro usuario";
        let otroEmail = "";
        try {
          const otrosUsuarios = await supabaseGet_("usuarios", { id: asignacionActiva.user_id });
          if (otrosUsuarios && otrosUsuarios.length) {
            otroUsuario = `${otrosUsuarios[0].nombre || ""}`.trim() || otrosUsuarios[0].email;
            otroEmail = otrosUsuarios[0].email || "";
          }
        } catch (e) { /* ignore */ }

        // El motivo viaja para que la vista pueda explicar POR QUÉ no puede.
        // "CALIDAD_SIN_INICIAR" no es lo mismo que "no es tuya": es "todavía no".
        return res.status(409).json({
          ok: false,
          error: permiso.motivo === "CALIDAD_SIN_INICIAR"
            ? `${otroUsuario} registró esta OT pero aún no la ha empezado. Podrás entrar cuando la inicie.`
            : permiso.motivo === "CALIDAD_CIERRE_AJENO"
              ? `Esta OT la registró ${otroUsuario} y la finaliza ${otroUsuario}. Puedes trabajarla y anotar, pero el cierre es suyo.`
              : `Esta OT ya está asignada a ${otroUsuario} en rol ${rolTrabajo}`,
          errorType: "ALREADY_ASSIGNED",
          motivoColaboracion: permiso.motivo,
          assignedTo: otroUsuario,
          assignedEmail: otroEmail,
          assignedRol: rolTrabajo,
          vin: vin,
        });
      }

      colaborando = true;
      console.log(`[EVENTO] Colaboración permitida (${permiso.motivo}): ${email} sobre OT de ${asignacionActiva.user_id}`);
    }

    // 5?? Si existe asignación del usuario actual, usarla; si no, será null (crearemos nueva).
    // Al colaborar se opera sobre la ajena SIN tocar su user_id: por eso entra
    // aquí como si fuera propia, pero el dueño en la base no cambia.
    let asignacion = asignacionActiva && (asignacionActiva.user_id === userId || colaborando)
      ? asignacionActiva
      : null;

    // 5b?? DESPACHO EN MODO REAL — dos restricciones sobre el técnico:
    //   · No puede ABRIR un carro nuevo de conversión: lo reparte la pantalla.
    //   · No puede PAUSAR: las pausas las pone el supervisor, con duración
    //     (5/10/15/indefinida), vía /api/despacho/pausa-ot.
    // INICIO, REANUDAR, FIN y NOTA siguen siendo suyos. Con el módulo en OFF o
    // SOMBRA no cambia absolutamente nada del flujo actual.
    //
    // REANUDAR estuvo bloqueado junto con PAUSA y era una trampa: al marcar
    // salida, pausarTrabajoDe_ deja sus carros en PAUSADO SIN pausa_hasta, así
    // que reanudarPausasVencidas_ no los toca nunca y el técnico tampoco podía.
    // Volvía al taller y dependía de que el supervisor se lo levantara a mano.
    // Poner una pausa es decisión de supervisión; volver al trabajo no lo es.
    if (rolTrabajo === "MOTOR" || rolTrabajo === "TANQUE") {
      const cfgDesp = await getConfig_();
      const enReal  = String(cfgDesp.DESPACHO_MODO || "OFF").toUpperCase() === "REAL";
      const deSupervisor = String(nota || "").includes("supervisión")
        || String(nota || "").startsWith("__SUP_")
        || String(nota || "").startsWith("__ADMIN_");

      if (enReal && !asignacion) {
        return res.status(409).json({
          ok: false,
          error: "El taller está en despacho dirigido: espera a que la pantalla te asigne el carro. Si necesitas este vehículo, pídeselo al supervisor.",
          errorType: "DESPACHO_DIRIGIDO",
          vin,
        });
      }

      // Retomar un carro bloqueado por insumo mientras corre otro dejaría dos
      // cronómetros contando a la vez, que es justo lo que el bloqueo evita.
      if (accion === "REANUDAR" && esBloqueo_(asignacion?.last_nota)) {
        const otros = await fetch(
          `${process.env.SUPABASE_URL}/rest/v1/asignaciones?user_id=eq.${userId}&activo=eq.true` +
          `&estado_actual=eq.TRABAJANDO&tipo_ot=eq.CONVERSION&id=neq.${asignacion.id}&select=id`,
          { headers: supabaseHeaders_() },
        ).then(r => r.ok ? r.json() : []).catch(() => []);
        if (otros.length) {
          return res.status(409).json({
            ok: false,
            error: "Tienes otro carro corriendo. Termínalo, o pide al supervisor que lo pause, antes de retomar el bloqueado.",
            errorType: "BLOQUEO_CON_OTRO_ACTIVO",
            vin,
          });
        }
      }

      if (enReal && !deSupervisor && accion === "PAUSA") {
        return res.status(409).json({
          ok: false,
          error: "Las pausas las maneja el supervisor. Pídele que la registre desde su consola.",
          errorType: "PAUSA_SOLO_SUPERVISOR",
          vin,
        });
      }
    }

    // 6?? Calcular nuevo estado según acción
    const estadoActual = asignacion?.estado_actual || "SIN_INICIAR";
    let nuevoEstado = estadoActual;
    let runningSince = asignacion?.running_since || null;
    let tiempoAgregado = 0;

    // VALIDACIÓN DE TRANSICIÓN DE ESTADO (lado servidor).
    // La tabla vive en lib/ot-estados.js porque la pantalla necesita la misma:
    // si cada lado tuviera la suya, un botón podría ofrecer algo que el
    // servidor rechaza. Lo de la OT ajena no se pasa aquí: a este punto solo
    // se llega con el permiso ya resuelto por puedeColaborar_.
    const accionesValidas = accionesDe_(estadoActual);
    if (!accionesValidas.includes(accion)) {
      console.warn(
        `[EVENTO] Acción no permitida: estado=${estadoActual}, accion=${accion}. ` +
        `Permitidas: ${accionesValidas.join(", ")}`
      );
      return res.status(400).json({
        ok: false,
        error: `Acción ${accion} no permitida desde estado ${estadoActual}`,
        estadoActual: estadoActual,
        accionesPermitidas: accionesValidas,
      });
    }

    switch (accion) {
      case "INICIO":
        nuevoEstado = "TRABAJANDO";
        runningSince = new Date().toISOString();
        break;
      case "PAUSA":
        nuevoEstado = "PAUSADO";
        if (estadoActual === "TRABAJANDO" && runningSince) {
          tiempoAgregado = Date.now() - new Date(runningSince).getTime();
        }
        runningSince = null;
        break;
      case "REANUDAR":
        nuevoEstado = "TRABAJANDO";
        runningSince = new Date().toISOString();
        break;
      case "FIN":
        nuevoEstado = "FINALIZADO";
        if (estadoActual === "TRABAJANDO" && runningSince) {
          tiempoAgregado = Date.now() - new Date(runningSince).getTime();
        }
        runningSince = null;
        break;
      case "NOTA":
        // No cambia estado, solo agrega nota
        break;
    }

    // 7?? Crear evento en Supabase
    const eventoData = {
      timestamp: new Date().toISOString(),
      user_id: userId,
      work_order_id: workOrderId,
      tipo_ot: tipoOt,
      rol_trabajo: rolTrabajo,
      accion: accion,
      nota: nota || "",
    };

    await supabasePost_("eventos", eventoData);

    // 8?? Si no existe asignación, crearla
    if (!asignacion) {
      const asgData = {
        work_order_id: workOrderId,
        user_id: userId,
        tipo_ot: tipoOt,
        rol_trabajo: rolTrabajo,
        estado_actual: nuevoEstado,
        running_since: runningSince,
        tiempo_trab_ms: 0,
        activo: true,
      };
      asignacion = await supabasePost_("asignaciones", asgData);
      if (Array.isArray(asignacion)) asignacion = asignacion[0];
    } else {
      // 9?? Actualizar asignación existente
      const updateData = {
        estado_actual: nuevoEstado,
        running_since: runningSince,
        tiempo_trab_ms: (asignacion.tiempo_trab_ms || 0) + tiempoAgregado,
        updated_at: new Date().toISOString(),
      };
      if (accion === "NOTA") {
        updateData.last_nota = nota;
        updateData.last_nota_ts = new Date().toISOString();
      }

      // Al CERRAR, el sistema deja constancia de que el carro no lo hizo uno
      // solo. Se arma con lo que ya sabe —quién apoyó a quién y desde cuándo—
      // en vez de pedírsela a quien cierra: una nota que hay que escribir se
      // olvida, se escribe distinta cada vez y no sirve para sumar horas.
      //
      // Va en last_nota porque es el campo que el reporte del supervisor ya
      // trae consigo; no hace falta columna nueva para que se vea.
      if (accion === "FIN") {
        const extras = [];

        if (apoyoDelPuesto) {
          // Cierra el AYUDANTE: la nota nombra al ancla, que es el dueño del
          // carro y con quien estuvo trabajando.
          const nombreAncla = await nombreDeUsuario_(apoyoDelPuesto.anclaId);
          extras.push(notaApoyo_({ companero: nombreAncla, desdeIso: apoyoDelPuesto.desde }));
        } else {
          // Cierra el ANCLA: si su puesto tuvo ayudante, la nota lo nombra a él.
          try {
            const apoyos = await apoyosPorPuesto_(jornadaFecha_());
            const a = apoyos.get(`${vin}|${rolTrabajo}`);
            if (a && a.anclaId === asignacion.user_id) {
              const nombreAyudante = await nombreDeUsuario_(a.ayudanteId);
              extras.push(notaApoyo_({ companero: nombreAyudante, desdeIso: a.desde }));
            }
          } catch (e) {
            console.warn("[EVENTO] No se pudo anotar el apoyo al cerrar:", e.message);
          }
        }

        // DUPLA DE TRABAJO: distinta del apoyo y se anota distinto. En el apoyo
        // el carro es del ancla; aquí los dos se emparejaron toda la jornada y
        // el crédito se reparte por alternancia. Leer "trabajó con X" en los dos
        // casos borraría esa diferencia en la pantalla donde se mide a la gente.
        if (!apoyoDelPuesto) {
          try {
            const dup = await duplaDeTrabajoDe_(jornadaFecha_(), asignacion.user_id);
            if (dup?.companeroId) {
              const nombreCompa = await nombreDeUsuario_(dup.companeroId);
              extras.push(notaDupla_({ companero: nombreCompa, desdeIso: dup.desde }));
            }
          } catch (e) {
            console.warn("[EVENTO] No se pudo anotar la dupla al cerrar:", e.message);
          }
        }

        const nueva = combinarNotas_(nota, asignacion.last_nota, ...extras);
        if (nueva && nueva !== asignacion.last_nota) {
          updateData.last_nota = nueva;
          updateData.last_nota_ts = new Date().toISOString();
        }
      }
      // Al volver al trabajo, la pausa dejó de existir: si venía con reloj
      // (pausa de supervisión de 5/10/15 min), su vencimiento ya no aplica.
      // Sin esto queda un pausa_hasta futuro sobre una OT que está TRABAJANDO.
      if (accion === "REANUDAR") updateData.pausa_hasta = null;

      const updateResult = await supabasePatch_("asignaciones",
        { id: asignacion.id },
        updateData
      );
      asignacion = Array.isArray(updateResult) ? updateResult[0] : updateResult;
    }

    // 9b. Verificar omisión al hacer INICIO (fire-and-forget, no bloquea respuesta)
    if (accion === "INICIO" && (rolTrabajo === "MOTOR" || rolTrabajo === "TANQUE")) {
      const nombreTech = usuarios[0]?.nombre || email;
      checkAndRecordOmision_(userId, nombreTech, rolTrabajo, workOrderId, vin).catch(() => {});
    }

    // 10️⃣ Actualizar estado_general del work_order (MOTOR/TANQUE)
    // Solo FINALIZADO si AMBAS asignaciones (MOTOR y TANQUE) existen y están FINALIZADO
    if ((rolTrabajo === "MOTOR" || rolTrabajo === "TANQUE") && tipoOt === "CONVERSION") {
      try {
        const allAsg = await supabaseGet_("asignaciones", {
          work_order_id: workOrderId,
          activo: true,
        });
        // La regla (hacen falta LOS DOS puestos) vive en lib/utils.js: aquí se
        // aplicaba al finalizar, y en ningún sitio más. Al quitarle un puesto a
        // un carro nadie la volvía a evaluar y la OT se quedaba en FINALIZADO
        // con medio trabajo sin hacer.
        const estadoGeneral = estadoGeneralDeConversion_(allAsg || []);

        const woPatch = { estado_general: estadoGeneral };
        // Registrar fecha en que el último técnico (motor o tanque) finalizó.
        // Solo se escribe la primera vez (cuando transiciona a FINALIZADO).
        if (estadoGeneral === "FINALIZADO") {
          woPatch.fecha_sin_calidad = new Date().toISOString();
        }
        await supabasePatch_("work_orders", { id: workOrderId }, woPatch);
        // El carro se puso verde en el mapa: aviso a quien lo mueve.
        if (estadoGeneral === "FINALIZADO" && accion === "FIN") {
          avisarCarroListo_(vin);
          // Y si trae fotos repetidas, 🚨 al grupo de incidencias.
          avisarFotosRepetidas_(vin);
        }
        console.log(`[EVENTO] estado_general actualizado: ${estadoGeneral}`);
      } catch (err) {
        console.warn("[EVENTO] No se pudo actualizar estado_general:", err.message);
      }
    }

    // 10b. estado_general de las OTs de UN SOLO ROL (CALIDAD y RAMALERO).
    //
    // A diferencia de CONVERSION —que espera a MOTOR *y* TANQUE— aquí la OT
    // tiene una única asignación, así que su estado ES el de esa asignación.
    //
    // RAMALERO faltaba en esta lista y por eso sus OTs no se cerraban NUNCA:
    // el ramalero terminaba, su asignación pasaba a FINALIZADO, y el
    // work_order se quedaba con el "PENDIENTE" que le puso el alta. Se
    // acumularon 695 OTs dadas por vivas con el trabajo hecho —algunas de hace
    // más de tres meses— ensuciando la consola del supervisor, que es
    // justamente donde se mira qué falta por hacer.
    if (esOtDeUnSoloRol_(tipoOt, rolTrabajo)) {
      try {
        const estadoGeneral = estadoGeneralDeAsignacion_(nuevoEstado);
        await supabasePatch_("work_orders", { id: workOrderId }, { estado_general: estadoGeneral });
        console.log(`[EVENTO] ${tipoOt} estado_general actualizado: ${estadoGeneral}`);
      } catch (err) {
        console.warn(`[EVENTO] No se pudo actualizar estado_general ${tipoOt}:`, err.message);
      }
    }

    // ?? Retornar asignación actualizada - CON TODOS LOS CAMPOS ESPERADOS Y NORMALIZADOS
    const duration = Date.now() - t1;

    // ? NORMALIZACIÓN GARANTIZADA
    const respuesta = {
      ok: true,
      // Campos de asignación
      id: asignacion.id,
      work_order_id: workOrderId,
      user_id: userId,
      tipo_ot: tipoOt,
      rol_trabajo: rolTrabajo,
      estado_actual: asignacion.estado_actual,
      running_since: asignacion.running_since,
      tiempo_trab_ms: asignacion.tiempo_trab_ms || 0,
      activo: asignacion.activo,
      created_at: asignacion.created_at,
      updated_at: asignacion.updated_at,
      last_nota: asignacion.last_nota || "",
      last_nota_ts: asignacion.last_nota_ts,

      // Campos mapeados para compatibilidad con frontend
      vin: vin,  // ? VIN GARANTIZADO
      conversionId: workOrderId,  // Alias
      estado: asignacion.estado_actual,  // Alias
      tiempo_ms: asignacion.tiempo_trab_ms || 0,  // Alias
      rolTrabajo: rolTrabajo,  // camelCase
      tipoRamal: tipoRamal || "",  // Para RAMALERO

      // Metadata
      _timing: `${duration}ms`,
      _source: "supabase",
      _debugInfo: {
        nuevoEstado,
        estadoActualAnterior: estadoActual,
        accion,
      },
    };

    console.log(`[EVENTO] ? Exitoso: ${accion} para VIN=${vin}, ROL=${rolTrabajo}, ESTADO=${nuevoEstado}`);
    // Aviso en vivo a todas las vistas conectadas (supervisor live, mapas, colas)
    emitEvent_("asignaciones", { vin, rol: rolTrabajo, accion, estado: nuevoEstado });

    // Un FIN libera al técnico: el motor reparte YA, no en el próximo intervalo.
    // Sin esto se queda parado hasta un minuto en medio del taller, que es el
    // tiempo muerto que el despacho dirigido venía a eliminar.
    //
    // Fire-and-forget a propósito: la respuesta del FIN no puede quedar colgada
    // de una corrida del motor, que consulta media base. Si falla, el intervalo
    // lo recoge igual — el disparo es un atajo, nunca el único camino.
    if (accion === "FIN" && tipoOt === "CONVERSION" &&
        (rolTrabajo === "MOTOR" || rolTrabajo === "TANQUE")) {
      despachoReparteAhora_()
        .then(puede => { if (puede) return dispararMotor_(`FIN de ${vin}`); })
        .catch(err => console.warn("[EVENTO] Disparo del motor falló:", err.message));
    }

    return res.json(respuesta);
  } catch (e) {
    console.error("[POST /api/evento]", e.message, e.stack);

    // ? Retornar error más informativo y categorizado
    const errorMsg = String(e.message || e);
    let statusCode = 500;
    let errorType = "INTERNAL_ERROR";
    let userMsg = "Error al registrar evento";

    if (errorMsg.includes("404") || errorMsg.includes("no encontrado")) {
      statusCode = 404;
      errorType = "NOT_FOUND";
      userMsg = "Usuario, VIN o  elemento no encontrado";
    } else if (errorMsg.includes("Usuario")) {
      statusCode = 404;
      errorType = "USER_NOT_FOUND";
      userMsg = "Usuario no encontrado";
    } else if (errorMsg.includes("Constraint") || errorMsg.includes("conflict")) {
      statusCode = 409;
      errorType = "CONFLICT";
      userMsg = "Conflicto al crear/actualizar registro";
    } else if (errorMsg.includes("permission") || errorMsg.includes("forbidden")) {
      statusCode = 403;
      errorType = "FORBIDDEN";
      userMsg = "Permiso denegado";
    } else if (errorMsg.includes("timeout") || errorMsg.includes("timed out")) {
      statusCode = 504;
      errorType = "TIMEOUT";
      userMsg = "La operación tardó demasiado. Intenta de nuevo.";
    }

    res.status(statusCode).json({
      ok: false,
      error: userMsg,
      errorType: errorType,
      details: errorMsg,
      _debug: process.env.NODE_ENV === "development" ? e.message : undefined,
    });
  }
});

// endpoint Node → Supabase (estado) - LECTURA SOLO
router.get("/api/estado", async (req, res) => {
  try {
    const email = String(req.query.email || "").trim().toLowerCase();
    const vin = String(req.query.vin || "").trim().toUpperCase();
    const rolTrabajo = String(req.query.rolTrabajo || "").trim().toUpperCase();
    const timings = [];

    if (!email) return res.status(400).json({ ok:false, error:"Falta email" });
    if (!vin) return res.status(400).json({ ok:false, error:"Falta vin" });
    if (!rolTrabajo) return res.status(400).json({ ok:false, error:"Falta rolTrabajo" });

    // ?? LECTURA DESDE SUPABASE
    // 1. Obtener usuario. Por la cache email → id: esta ruta es el poll de
    // cada celular cada 30 s, y el id de una persona no cambia. Sin cache, la
    // búsqueda por email era un tercio de sus peticiones, y cada petición a
    // Supabase cuenta en la cuota de logs aunque devuelva una fila.
    const t1 = Date.now();
    let userId = getCachedUserIdByEmail_(email);
    if (!userId) {
      const usuarios = await supabaseGet_("usuarios", { email });
      userId = usuarios?.[0]?.id || null;
      if (userId) setCachedUserIdByEmail_(email, userId);
    }
    timings.push({ label: "usuarios_by_email", duration: Date.now() - t1 });

    if (!userId) {
      addServerTiming_(res, timings);
      return res.status(404).json({ ok: false, error: "Usuario no encontrado" });
    }

    // 2. Obtener work_order por VIN
    const t2 = Date.now();
    const workOrders = await supabaseGet_("work_orders", { vin });
    timings.push({ label: "work_order_by_vin", duration: Date.now() - t2 });

    if (!workOrders || !workOrders.length) {
      addServerTiming_(res, timings);
      return res.status(404).json({ ok: false, error: "VIN no encontrado" });
    }
    const workOrder = workOrders[0];

    // 3. Obtener asignación activa para este usuario + rol
    const t3 = Date.now();
    const asignaciones = await supabaseGet_("asignaciones", {
      work_order_id: workOrder.id,
      user_id: userId,
      rol_trabajo: rolTrabajo,
    });
    timings.push({ label: "asignacion_by_triple", duration: Date.now() - t3 });

    const asignacion = asignaciones && asignaciones.length ? asignaciones[0] : null;

    addServerTiming_(res, timings);
    return res.json({
      ok: true,
      vin,
      rolTrabajo,
      estado: asignacion?.estado_actual || "SIN_INICIAR",
      tiempoMs: asignacion?.tiempo_trab_ms || 0,
      asignacion: asignacion || null,
    });
  } catch (e) {
    console.error("[GET /api/estado]", e.message);
    addServerTiming_(res, timings || []);
    res.status(500).json({ ok:false, error: String(e.message || e) });
  }
});

// =========================
// SYNC — el respaldo de /api/mis-activas
// =========================
//
// Devuelve lo mismo que /api/mis-activas; lo único suyo es el sobre
// (server_time, rev, full) que espera el poll del frontend.
//
// `since` y `excludeFinalizados` llegaban en el body y ya no se leen: el
// primero nunca se aplicó —esta ruta siempre respondió la lista entera con
// `full:false`— y el segundo solo se manda en true. Dejarlos como parámetros
// prometía un sync incremental que no existe.
router.post("/api/sync", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const userId = String(req.body?.userId || "").trim();
    const t1 = Date.now();

    if (!email && !userId) {
      return res.status(400).json({ ok: false, error: "Envía email o userId" });
    }

    const { finalUserId, tecnicoEmail } = await resolveUserId_(email, userId);

    // La MISMA lista que /api/mis-activas, por el mismo camino. Esta ruta se
    // la armaba aparte —su consulta, su mapeo, su copia de las ajenas y de las
    // zonas— y el frontend la usa como respaldo del acceso directo a Supabase:
    // el día que las dos no coincidan, el técnico ve una pantalla distinta
    // según qué camino estuviera disponible, que es imposible de depurar.
    const items = await activasDe_(finalUserId, tecnicoEmail);
    const duration = Date.now() - t1;

    return res.json({
      ok: true,
      items,
      count: items.length,
      full: false,
      server_time: new Date().toISOString(),
      rev: null,
      mode: "sync_supabase",
      _timing: `${duration}ms`,
      _source: "supabase_optimized",
    });

  } catch (e) {
    // El 404 de usuario desconocido lo lanza resolveUserId_ como objeto, no
    // como Error: sin esta rama se convertía en un 500 con el mensaje vacío.
    if (e.status === 404) return res.status(404).json({ ok: false, error: e.error });
    console.error("[POST /api/sync]", e.message);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});


router.post("/api/equipo-conformidad", async (req, res) => {
  try {
    const body = req.body || {};

    // Obtener user_id si viene email
    let userId = body.userId || body.user_id;
    if (!userId && body.email) {
      const usuarios = await supabaseGet_("usuarios", { email: body.email });
      if (usuarios && usuarios.length) userId = usuarios[0].id;
    }

    // Leer checks del payload (frontend envía ck1/ck2/ck3 o checks.ck1)
    const checks = body.checks || {};
    const ck1 = !!(body.ck1 ?? body.conf_ck1 ?? checks.ck1);
    const ck2 = !!(body.ck2 ?? body.conf_ck2 ?? checks.ck2);
    const ck3 = !!(body.ck3 ?? body.conf_ck3 ?? checks.ck3);

    if (!ck1 || !ck2 || !ck3) {
      return res.json({ ok: false, error: "Debes marcar los 3 checks de conformidad." });
    }

    const conformidadData = {
      conf_ck1: ck1,
      conf_ck2: ck2,
      conf_ck3: ck3,
      conf_ts: new Date().toISOString(),
      conf_by: body.email || userId,
    };

    const equipoTipo  = String(body.equipoTipo  || "").trim().toUpperCase();
    const equipoCodigo = String(body.equipoCodigo || "").trim().toUpperCase();
    if (equipoCodigo) {
      if (equipoTipo === "TANQUE")   conformidadData.tanque_registrado   = equipoCodigo;
      if (equipoTipo === "REDUCTOR") conformidadData.reductor_registrado = equipoCodigo;
    }

    await supabasePatch_("work_orders", { id: body.conversionId }, conformidadData);

    return res.json({ ok: true });
  } catch (e) {
    console.error("[POST /api/equipo-conformidad]", e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// =========================
// FIN PREREQUISITES — valida antes de finalizar OT
// POST /api/fin-prerequisites
// Body: { vin, rol, workOrderId, dateStr }
// Returns: { ok, canFin, blockers: string[], warnings: string[], esUltimo }
//
// blockers impide cerrar; warnings se avisa y se puede cerrar igual. El
// registro de parámetros cae en uno u otro según si este técnico es el último
// que queda en el carro (ver lib/fin-prerequisites.js).
// =========================
router.post("/api/fin-prerequisites", async (req, res) => {
  try {
    const { vin, rol, workOrderId, dateStr } = req.body || {};
    const rolUp = String(rol || "").trim().toUpperCase();
    const blockers = [];
    const warnings = [];

    // Solo aplica a MOTOR y TANQUE
    if (rolUp !== "MOTOR" && rolUp !== "TANQUE") {
      return res.json({ ok: true, canFin: true, blockers: [], warnings: [], esUltimo: true });
    }

    // ¿Queda alguien detrás de este técnico en el carro?
    //
    // El registro de parámetros (VIN + compresiones) se sube una sola vez
    // entre los dos roles. Si el complementario sigue trabajando, todavía
    // puede subirlo: a este se le avisa y se le deja cerrar. Si ya cerró —o
    // nunca hubo complementario— este es el último que puede subirlo, y
    // cerrarlo sin registro deja el carro sin prueba de qué se le hizo.
    //
    // Ante la duda (Supabase no responde) se asume ÚLTIMO: el falso bloqueo
    // se resuelve subiendo la foto que igual había que subir; el falso pase
    // no se resuelve nunca, porque la OT ya se cerró.
    let esUltimo = true;
    if (workOrderId) {
      const complemento = rolUp === "MOTOR" ? "TANQUE" : "MOTOR";
      try {
        const asgs = await supabaseGet_("asignaciones", {
          work_order_id: workOrderId,
          activo: true,
        });
        const comp = (asgs || []).find(
          (a) => String(a.rol_trabajo || "").toUpperCase() === complemento
        );
        if (comp && String(comp.estado_actual || "").toUpperCase() !== "FINALIZADO") {
          esUltimo = false;
        }
      } catch (e) {
        console.warn("[FIN-PREREQ] No se pudo ver al complementario:", e.message);
      }
    }

    // 1) Conformidad de equipos
    if (workOrderId) {
      try {
        const wos = await supabaseGet_("work_orders", { id: workOrderId });
        const wo = wos?.[0] || {};

        if (rolUp === "TANQUE" && !wo.tanque_registrado) {
          blockers.push("Falta registrar la serie del TANQUE (Conformidad equipo → TANQUE).");
        }

        if (rolUp === "MOTOR" && !wo.reductor_registrado) {
          blockers.push("Falta registrar la serie del REDUCTOR (Conformidad equipo → REDUCTOR).");
        }
      } catch (e) {
        console.warn("[FIN-PREREQ] Error consultando work_order:", e.message);
      }
    }

    // 2) Fotos en R2: soldadura del rol + registro de parametros
    if (vin) {
      // Usar siempre hora Lima para evitar desfase UTC vs Peru (bug al finalizar después de 7 PM)
      const limaToday = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Lima" }).format(new Date());

      try {
        // r2GetStatus ya mira todas las carpetas de mes del carro (también el
        // mes anterior), así que un carro que cruzó de mes sale completo.
        const r2 = await r2GetStatus({ vin, dateStr: limaToday });

        // Qué falta lo decide lib/fin-prerequisites.js. Aquí solo se consigue
        // el estado; la regla vive aparte porque es la parte que cambia y la
        // única que se puede probar sin R2 delante.
        const fotos = bloqueosDeFotos({
          rol: rolUp,
          status: r2.status,
          esUltimo,
        });
        blockers.push(...fotos.bloqueos);
        warnings.push(...fotos.avisos);
      } catch (e) {
        // Si R2 no responde no se bloquea a nadie: una caída del almacenamiento
        // dejaría a todos los técnicos sin poder cerrar carros que sí están
        // bien. El aviso queda en el log, y el cliente ya advierte al técnico
        // cuando la verificación no se pudo hacer.
        console.warn("[FIN-PREREQ] Error consultando R2 status:", e.message);
      }
    }

    return res.json({
      ok: true,
      canFin: blockers.length === 0,
      blockers,
      warnings,
      esUltimo,
    });
  } catch (e) {
    console.error("[POST /api/fin-prerequisites]", e.message);
    res.status(500).json({ ok: false, canFin: true, blockers: [], warnings: [], esUltimo: true, error: String(e.message || e) });
  }
});

router.get("/api/tecnicos-list", async (req, res) => {
  try {
    const t1 = Date.now();

    // ?? LECTURA DIRECTA DE SUPABASE: técnicos activos
    let query = `${process.env.SUPABASE_URL}/rest/v1/usuarios?`;
    query += `rol=eq.TECNICO&activo=eq.true`;
    query += `&select=id,nombre,email,rol,especialidad,created_at`;
    query += `&order=nombre.asc`;

    const headers = supabaseHeaders_();
    const res_data = await fetch(query, { method: "GET", headers });

    if (!res_data.ok) throw new Error(`${res_data.status}`);

    const items = await res_data.json();
    const duration = Date.now() - t1;

    return res.json({
      ok: true,
      items,
      count: items.length,
      _timing: `${duration}ms`,
      _source: "supabase",
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// -----------------------------------------------------------------
// ? ENDPOINTS OPTIMIZADOS SUPABASE (queries ultra-rápidas)
// -----------------------------------------------------------------

// 1?? GET /api/asignaciones-activas — Por rol (MOTOR, TANQUE, CALIDAD)
router.get("/api/asignaciones-activas", async (req, res) => {
  try {
    const rol = String(req.query.rol || "MOTOR").toUpperCase();
    const t1 = Date.now();

    // Obtén asignaciones ACTIVAS por rol (ENUM = super rápido)
    let query = `${process.env.SUPABASE_URL}/rest/v1/asignaciones?`;
    query += `rol_trabajo=eq.${rol}&activo=eq.true`;
    query += `&estado_actual=neq.FINALIZADO`;
    query += `&order=running_since.desc&limit=100`;

    const headers = supabaseHeaders_();
    const res_data = await fetch(query, { method: "GET", headers });

    if (!res_data.ok) throw new Error(`${res_data.status}`);

    const items = await res_data.json();
    const duration = Date.now() - t1;

    return res.json({
      ok: true,
      items,
      count: items.length,
      _timing: `${duration}ms`,
      _source: "supabase",
    });
  } catch (e) {
    console.error("[GET /api/asignaciones-activas]", e.message);
    res.status(500).json({ ok: false, error: String(e.message) });
  }
});

// 2?? GET /api/work-orders — Por estado + tipo (ENUM filtering)
router.get("/api/work-orders", async (req, res) => {
  try {
    const estado = String(req.query.estado || "EN PROCESO").trim();
    const tipo = String( req.query.tipo || "CONVERSION").toUpperCase();
    const limit = Math.min(parseInt(req.query.limit || "50"), 500);
    const t1 = Date.now();

    let query = `${process.env.SUPABASE_URL}/rest/v1/work_orders?`;
    query += `estado_general=eq.${encodeURIComponent(estado)}&tipo_ot=eq.${tipo}`;
    query += `&select=*,asignaciones(*)&order=created_at.desc&limit=${limit}`;

    const headers = supabaseHeaders_();
    const res_data = await fetch(query, { method: "GET", headers });

    if (!res_data.ok) throw new Error(`${res_data.status}`);

    const items = await res_data.json();
    const duration = Date.now() - t1;

    return res.json({
      ok: true,
      items,
      count: items.length,
      _timing: `${duration}ms`,
      _source: "supabase",
    });
  } catch (e) {
    console.error("[GET /api/work-orders]", e.message);
    res.status(500).json({ ok: false, error: String(e.message) });
  }
});

// 3?? GET /api/eventos — Timeline (últimas X horas)
router.get("/api/eventos", async (req, res) => {
  try {
    const horasAtras = Math.min(parseInt(req.query.horas || "24"), 365 * 24);
    const limit = Math.min(parseInt(req.query.limit || "50"), 500);
    const t1 = Date.now();

    const sinceDate = new Date();
    sinceDate.setHours(sinceDate.getHours() - horasAtras);

    let query = `${process.env.SUPABASE_URL}/rest/v1/eventos?`;
    query += `timestamp=gte.${sinceDate.toISOString()}`;
    query += `&select=*,usuarios(*),work_orders(vin,tipo_ot)`;
    query += `&order=timestamp.desc&limit=${limit}`;

    const headers = supabaseHeaders_();
    const res_data = await fetch(query, { method: "GET", headers });

    if (!res_data.ok) throw new Error(`${res_data.status}`);

    const items = await res_data.json();
    const duration = Date.now() - t1;

    return res.json({
      ok: true,
      items,
      count: items.length,
      _timing: `${duration}ms`,
      _source: "supabase",
    });
  } catch (e) {
    console.error("[GET /api/eventos]", e.message);
    res.status(500).json({ ok: false, error: String(e.message) });
  }
});

// 4?? GET /api/usuarios-activos — Con módulos
router.get("/api/usuarios-activos", async (req, res) => {
  try {
    const t1 = Date.now();

    let query = `${process.env.SUPABASE_URL}/rest/v1/usuarios?`;
    query += `activo=eq.true&select=id,email,nombre,rol,especialidad,usuario_modulos(modulo)`;
    query += `&order=nombre.asc`;

    const headers = supabaseHeaders_();
    const res_data = await fetch(query, { method: "GET", headers });

    if (!res_data.ok) throw new Error(`${res_data.status}`);

    const usuarios = await res_data.json();
    const duration = Date.now() - t1;

    // Transforma lookup en array
    const items = usuarios.map(u => ({
      ...u,
      modulos: u.usuario_modulos?.map(m => m.modulo) || [],
    }));

    return res.json({
      ok: true,
      items,
      count: items.length,
      _timing: `${duration}ms`,
      _source: "supabase",
    });
  } catch (e) {
    console.error("[GET /api/usuarios-activos]", e.message);
    res.status(500).json({ ok: false, error: String(e.message) });
  }
});

export default router;
