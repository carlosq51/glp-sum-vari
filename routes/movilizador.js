import { Router } from "express";
import { supabaseHeaders_, supabaseServiceHeaders_ } from "../lib/supabase.js";
import { isValidOT_, fechaPeruMenosDias_ } from "../lib/utils.js";
import { emitEvent_ } from "../lib/events.js";
import { getConfig_ } from "../lib/config.js";
import { cachedByTopics_ } from "../lib/poll-cache.js";
import { ttlConRealtime_ } from "../lib/realtime.js";
import { usuariosPorIds_, getUsuarioByEmail_, requireRol_ } from "../lib/authz.js";
import { gpsDeVins_, normVin_, registrarGps_, zonasApp_ } from "../lib/gps.js";
import { zonasActuales } from "../lib/esum.js";

const router = Router();

// Topics que invalidan el cache de las vistas del movilizador: cualquier cosa
// que mueva un VIN por el flujo (traslado propio, OT abierta o cerrada por un
// técnico, cambio de zona) tiene que verse en la pantalla del taller al toque.
//
// "asignaciones" NO está aquí a propósito. Es el topic más ruidoso del sistema
// (~130 mutaciones al día: cada avance de un técnico) y de esta vista solo
// mueve UN dato — la fecha de fin que list2 saca de las asignaciones
// FINALIZADAS. Tenerlo dentro obligaba a recalcular las ~210 KB de /status en
// cada avance (~27 MB/día de egress) para cambiar una hora en pantalla. Lo que
// de verdad mueve un VIN de lista es que su OT cambie de estado, y eso emite
// "work_orders", que sí invalida. La fecha, como mucho, llega un ciclo tarde.
// "vins" y "lista_diaria" los escribe Apps Script y llegan por Realtime
// (lib/realtime.js): sin ellos, un cambio de ubicación o de lista diaria solo
// se veía al vencer el TTL.
const TOPICS_MOV = ["movilizador", "work_orders", "zonas", "vins", "lista_diaria"];

/**
 * Desde qué fecha mira el movilizador ("YYYY-MM-DD", o "" = sin filtro).
 *
 * Por defecto es una ventana MÓVIL de MOV_VENTANA_DIAS días hacia atrás. La
 * fecha fija que había antes envejecía sola: nadie la mueve, y a los meses las
 * listas rozaban las 1000 filas del tope de PostgREST — se descargaba el
 * histórico entero en cada refresco y encima venía recortado sin avisar.
 *
 * MOV_VENTANA_DIAS = 0 devuelve el mando a FECHA_CORTE_MOVILIZADOR, para
 * cuando alguien necesite abrir la ventana a una revisión histórica puntual.
 */
function fechaCorteMovilizador_(cfg) {
  const dias = Number(cfg.MOV_VENTANA_DIAS) || 0;
  if (dias > 0) return fechaPeruMenosDias_(dias);
  return cfg.FECHA_CORTE_MOVILIZADOR || "";
}

/**
 * Desde qué fecha cuenta un traslado como "vivo" ("" = sin filtro).
 *
 * movilizador_traslados guarda UNA fila por VIN y solo cambia de estado; nada
 * la cierra. Sin filtro, un VIN registrado como EN_ESPERA_CONVERSION que nunca
 * llegó a convertirse se queda en la pantalla de Ingreso para siempre: al
 * escribir esto había 141 traslados activos, 53 de más de 20 días y el más
 * viejo de hacía tres meses y medio. El movilizador leía su lista de hoy
 * mezclada con el cementerio de mayo.
 *
 * La ventana es MÁS ANCHA que la de las OTs (MOV_VENTANA_DIAS) porque el
 * registro de entrada ocurre ANTES de la conversión: si fuera igual o menor,
 * un carro que espera turno más días que la ventana desaparecería de Ingreso
 * justo mientras sigue en el patio.
 *
 * Lo que cae fuera NO se tira: vuelve en `olvidados` para que la vista lo
 * muestre aparte. Un VIN que se esfuma en silencio es peor que uno viejo.
 */
function fechaCorteTraslados_(cfg) {
  const dias = Number(cfg.MOV_VENTANA_TRASLADOS_DIAS) || 0;
  return dias > 0 ? fechaPeruMenosDias_(dias) : "";
}

// ─── MOVILIZADOR STATUS ───────────────────────────────────────────────
// GET /api/movilizador/status
// Devuelve las 3 listas del flujo movilizador + fecha_corte activa
router.get("/api/movilizador/status", async (req, res) => {
  try {
    const cfg = await getConfig_();
    const fechaCorte = fechaCorteMovilizador_(cfg);
    const corteTraslados = fechaCorteTraslados_(cfg);

    // Las fechas de corte entran en la CLAVE del cache, no solo en la consulta:
    // al cruzar la medianoche las ventanas se desplazan un día y la entrada
    // vieja dejaría de corresponder a lo que se está pidiendo.
    const payload = await cachedByTopics_(
      `movilizador:status:${fechaCorte}:${corteTraslados}`, TOPICS_MOV, cfg.SRV_CACHE_PESADO_MS, async () => {
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();

    // 2. CONVERSION FINALIZADO

    // Sin `asignaciones(...)` embebido a propósito: ese embed duplicaba el peso
    // de la respuesta (366 KB → 189 KB al quitarlo) para calcular la fecha de
    // fin de un puñado de VINs. Las asignaciones se piden abajo, solo para los
    // que terminan en list2. El resto de la respuesta es idéntica.
    let convUrl = `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&estado_general=eq.FINALIZADO&select=id,vin,fecha_creacion,created_at,numero_ot`;
    if (fechaCorte) convUrl += `&created_at=gte.${fechaCorte}T00:00:00`;
    convUrl += `&order=fecha_creacion.asc`;
    const convResp = await fetch(convUrl, { method: "GET", headers });
    const convRows = convResp.ok ? await convResp.json() : [];

    // 3. Traslados movilizador — solo estados activos (excluye ENTREGADO_FINAL).
    // La tabla acumula un registro por VIN histórico; sin filtro, Supabase trunca
    // a 1000 filas y VINs "viejos" desaparecen del trasMap aunque tengan estado activo.
    // Los ENTREGADO_FINAL se chequean por separado en list3 (ver abajo).
    const trasResp = await fetch(
      `${SUPABASE_URL}/rest/v1/movilizador_traslados?estado=neq.ENTREGADO_FINAL&select=vin,estado,trasladado_at,trasladado_por,entregado_at,entregado_por`,
      { method: "GET", headers }
    );
    const trasRows = trasResp.ok ? await trasResp.json() : [];

    // La fila se sigue bajando entera (son ~140, 24 KB: partirla en dos
    // consultas no ahorraría nada) pero se separa aquí: `trasMap` es lo que
    // alimenta las listas del día, `trasOlvidados` lo que lleva meses sin que
    // nadie lo mueva y se devuelve aparte. El corte mira el ÚLTIMO movimiento
    // (entregado_at si lo hubo, si no el ingreso), no la fecha de entrada.
    const corteTrasMs = corteTraslados ? Date.parse(`${corteTraslados}T00:00:00Z`) : 0;
    const trasMap = new Map();
    const trasOlvidados = new Map();
    for (const t of (trasRows || [])) {
      if (!t.vin) continue;
      const ultimoMov = Date.parse(t.entregado_at || t.trasladado_at || "") || 0;
      if (corteTrasMs && ultimoMov && ultimoMov < corteTrasMs) trasOlvidados.set(t.vin, t);
      else trasMap.set(t.vin, t);
    }

    // Lista diaria vigente: Ingreso solo trabaja con estos VINs. Sin este
    // filtro, carros de hace un mes que quedaron en movilizador_traslados
    // seguían apareciendo entre los del día.
    const listaDiariaResp = await fetch(`${SUPABASE_URL}/rest/v1/lista_diaria_activa?select=vin`, { method: "GET", headers });
    const listaDiariaRows = listaDiariaResp.ok ? await listaDiariaResp.json() : null;
    // Si la consulta falla no se filtra: mejor ver de más que un Ingreso vacío.
    const enListaDiaria = listaDiariaRows
      ? new Set(listaDiariaRows.map(r => String(r.vin || "").trim().toUpperCase()).filter(Boolean))
      : null;
    const enLista_ = vin => !enListaDiaria || enListaDiaria.has(String(vin || "").trim().toUpperCase());

    // ¿Qué VINs de la lista diaria ya tienen su conversión terminada?
    //
    // Consulta aparte, sin filtro de fecha, porque es la única prueba
    // definitiva de que el carro ya se trabajó. Los mapas de arriba no sirven
    // para esto: convVinMap descarta a los que ya pasaron por calidad, y con
    // eso un carro terminado del todo reaparecía en Ingreso como "en espera"
    // (caso LVTDB11B8VH514333: convertido el 15/09, calidad el 24/09, y su
    // traslado seguía en EN_ESPERA_CONVERSION porque nadie lo mueve ya).
    // Tampoco vale mirar solo la ventana de fechas: la conversión puede ser
    // más vieja que el corte y el carro seguiría colgado en Ingreso.
    let convDoneSet = new Set();
    if (enListaDiaria?.size) {
      try {
        const inLista = [...enListaDiaria].map(v => `"${v}"`).join(",");
        const cdResp = await fetch(
          `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&estado_general=eq.FINALIZADO&vin=in.(${inLista})&select=vin`,
          { method: "GET", headers }
        );
        if (cdResp.ok) {
          const cdRows = await cdResp.json();
          convDoneSet = new Set((cdRows || []).map(r => r.vin).filter(Boolean));
        }
      } catch (_) { /* silencioso: se cae al filtro por convVinMap de abajo */ }
    }

    // 4. CALIDAD FINALIZADO (con filtro de fecha de corte)
    let calUrl = `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CALIDAD&estado_general=eq.FINALIZADO&select=vin,fecha_creacion,created_at`;
    if (fechaCorte) calUrl += `&fecha_creacion=gte.${fechaCorte}T00:00:00`;
    calUrl += `&order=fecha_creacion.desc`;
    const calResp = await fetch(calUrl, { method: "GET", headers });
    const calRows = calResp.ok ? await calResp.json() : [];
    const calidadDoneMap = new Map();
    for (const wo of (calRows || [])) {
      if (wo.vin && !calidadDoneMap.has(wo.vin)) calidadDoneMap.set(wo.vin, wo);
    }

    // 4b. CALIDAD ACTIVA (PENDIENTE o EN PROCESO) — para saber si el inspector está trabajando
    // Con la misma fecha de corte que el resto: era la única consulta del
    // endpoint sin filtro, y una OT de calidad que nadie cierra se quedaba
    // marcando "EN REVISIÓN" en Zona de Espera indefinidamente.
    let calActivaUrl = `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CALIDAD&estado_general=in.(PENDIENTE,EN PROCESO)&select=vin,fecha_creacion,created_at`;
    if (fechaCorte) calActivaUrl += `&fecha_creacion=gte.${fechaCorte}T00:00:00`;
    const calActivaResp = await fetch(calActivaUrl, { method: "GET", headers });
    const calActivaRows = calActivaResp.ok ? await calActivaResp.json() : [];
    // Map vin → OT data para VINs con CALIDAD activa
    const calidadActivaMap = new Map();
    for (const wo of (calActivaRows || [])) {
      if (wo.vin && !calidadActivaMap.has(wo.vin)) calidadActivaMap.set(wo.vin, wo);
    }

    // 4c. CONVERSION ACTIVA (PENDIENTE o EN PROCESO) — para saber si técnico ya inició
    let convActivaUrl = `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&estado_general=in.(PENDIENTE,EN%20PROCESO)&select=id,vin,created_at`;
    if (fechaCorte) convActivaUrl += `&created_at=gte.${fechaCorte}T00:00:00`;
    const convActivaResp = await fetch(convActivaUrl, { method: "GET", headers });
    const convActivaRows = convActivaResp.ok ? await convActivaResp.json() : [];
    const convActivaMap = new Set();
    const convActivaWo = new Map(); // vin → id de su OT abierta (para los técnicos)
    for (const wo of (convActivaRows || [])) {
      if (wo.vin) convActivaMap.add(wo.vin);
      if (wo.vin && wo.id) convActivaWo.set(wo.vin, wo.id);
    }

    // ─── Pendientes de calibración: conversión finalizada y sin OT de CALIDAD.
    //
    // Antes esta lista dependía del estado del traslado (solo entraba el que el
    // movilizador había marcado como TRASLADADO). En la práctica el movilizador
    // dejó de registrar ese movimiento, así que carros ya convertidos no
    // aparecían en ninguna parte. Lo que define a un pendiente de calibración
    // es la conversión terminada y la ausencia de calidad, no que alguien haya
    // pulsado un botón: el traslado ya no filtra nada.
    const convVinMap = new Map();
    // convAllMap: todos los CONVERSION FINALIZADO para lookup de numero_ot (incluye list3 VINs)
    const convAllMap = new Map();
    for (const wo of (convRows || [])) {
      if (!wo.vin) continue;
      const prev = convAllMap.get(wo.vin);
      if (!prev || new Date(wo.fecha_creacion) > new Date(prev.fecha_creacion)) {
        convAllMap.set(wo.vin, wo);
      }
      if (calidadDoneMap.has(wo.vin) || calidadActivaMap.has(wo.vin)) continue;
      const prev2 = convVinMap.get(wo.vin);
      if (!prev2 || new Date(wo.fecha_creacion) > new Date(prev2.fecha_creacion)) {
        convVinMap.set(wo.vin, wo);
      }
    }
    // Fecha fin = max updated_at de asignaciones FINALIZADAS (MOTOR/TANQUE).
    // Solo para las OTs pendientes de calibración: son decenas, no las 1000 que
    // traía el embed. Si la consulta falla se cae al fecha_creacion de la OT,
    // que es exactamente el fallback que ya tenía el cálculo anterior.
    const finPorWo = new Map();
    const pendWoIds = Array.from(convVinMap.values()).map(wo => wo.id).filter(Boolean);
    if (pendWoIds.length) {
      try {
        // En trozos: la lista puede rondar el millar de OTs y un solo `in.(...)`
        // con mil UUIDs produce una URL que el servidor rechaza — y el catch de
        // abajo lo tragaría en silencio, dejando todas las fechas en el
        // fallback sin que nada lo delate.
        const { LIM_VINS_POR_CONSULTA } = await getConfig_();
        const trozos = [];
        for (let i = 0; i < pendWoIds.length; i += LIM_VINS_POR_CONSULTA) {
          trozos.push(pendWoIds.slice(i, i + LIM_VINS_POR_CONSULTA));
        }
        const respuestas = await Promise.all(trozos.map(trozo =>
          fetch(
            `${SUPABASE_URL}/rest/v1/asignaciones?work_order_id=in.(${trozo.join(",")})` +
            // Una asignación anulada no fija la fecha de fin del carro: si es
            // la única, la OT cae a su fecha_creacion, que es el fallback que
            // este cálculo ya tenía previsto.
            `&activo=eq.true&estado_actual=eq.FINALIZADO&select=work_order_id,updated_at`,
            { method: "GET", headers }
          ).then(r => (r.ok ? r.json() : [])).catch(() => [])
        ));
        for (const filas of respuestas) {
          for (const a of (filas || [])) {
            const prev = finPorWo.get(a.work_order_id);
            if (!prev || new Date(a.updated_at) > new Date(prev)) {
              finPorWo.set(a.work_order_id, a.updated_at);
            }
          }
        }
      } catch (_) { /* silencioso: cae al fecha_creacion de la OT */ }
    }

    // Quién ya salió del taller. Se consulta antes de armar las listas porque
    // ENTREGADO_FINAL es lo único que saca a un carro de pendientes de
    // calibración sin pasar por calidad, y trasMap no lo trae (la consulta de
    // traslados excluye ese estado a propósito, ver arriba).
    const vinsSalida = new Set([...calidadDoneMap.keys(), ...convVinMap.keys()]);
    let entregadoFinalSet = new Set();
    if (vinsSalida.size > 0) {
      try {
        const efList = [...vinsSalida].map(v => `"${v}"`).join(",");
        const efResp = await fetch(
          `${SUPABASE_URL}/rest/v1/movilizador_traslados?estado=eq.ENTREGADO_FINAL&vin=in.(${efList})&select=vin`,
          { method: "GET", headers }
        );
        if (efResp.ok) {
          const efRows = await efResp.json();
          entregadoFinalSet = new Set((efRows || []).map(r => r.vin));
        }
      } catch (_) { /* silencioso */ }
    }

    // ─── Lista 0: en espera de conversión + en conversión activa
    const list0 = [];
    const list0Vins = new Set();

    // Un carro que ya pasó por calidad tuvo que convertirse antes, aunque su
    // OT de conversión no aparezca (sin FINALIZAR, borrada, de otro tipo).
    const yaConvertido_ = vin =>
      convDoneSet.has(vin) || convVinMap.has(vin) ||
      calidadDoneMap.has(vin) || calidadActivaMap.has(vin);

    // a) Registrados por movilizador como EN_ESPERA_CONVERSION
    for (const [vin, t] of trasMap) {
      if (t.estado !== "EN_ESPERA_CONVERSION") continue;
      if (yaConvertido_(vin)) continue; // ya se trabajó: no es un ingreso pendiente
      if (!enLista_(vin)) continue;
      list0.push({
        vin,
        fecha_entrada: t.trasladado_at,
        registrado_por: t.trasladado_por || "",
        en_conversion: convActivaMap.has(vin),
      });
      list0Vins.add(vin);
    }

    // b) VINs con OT de conversión activa pero sin registro de entrada (movilizador no los registró)
    for (const vin of convActivaMap) {
      if (list0Vins.has(vin)) continue; // ya está por traslado
      if (yaConvertido_(vin)) continue; // ya se trabajó: no es un ingreso pendiente
      if (!enLista_(vin)) continue;
      list0.push({
        vin,
        fecha_entrada: null,
        registrado_por: "",
        en_conversion: true,
        sin_registro: true,
      });
    }

    // Orden: primero En Espera, luego En Conversión.
    // Dentro de En Espera: el más VIEJO arriba (no el más nuevo). Esta lista
    // es la que delata un carro que se trajo y otra área se llevó antes de
    // que empiece su conversión — el que lleva más días esperando es el que
    // hay que mirar primero, no el que acaba de entrar.
    list0.sort((a, b) => {
      if (a.en_conversion !== b.en_conversion) return a.en_conversion ? 1 : -1;
      if (!a.en_conversion) return new Date(a.fecha_entrada || 0) - new Date(b.fecha_entrada || 0);
      return 0;
    });

    // ─── Lista 2: pendientes de calibración — convertidos, sin calidad.
    //
    // Los que están EN_REVISION quedan fuera (calidad ya les abrió OT): esos
    // dejaron de ser "falta de calibración", alguien ya los está calibrando.
    //
    // Cada carro trae sus dos relojes: desde que entró al taller (el registro
    // de ingreso del movilizador) y desde que terminó su conversión. El
    // segundo es el que importa para calidad; el primero delata al carro que
    // lleva semanas dentro sin que nadie lo cierre.
    const list2 = [];
    for (const [vin, wo] of convVinMap) {
      if (entregadoFinalSet.has(vin)) continue; // ya salió del taller
      const t = trasMap.get(vin);
      const fechaConversion = finPorWo.get(wo.id) || wo.fecha_creacion;
      list2.push({
        vin,
        // Ingreso registrado por el movilizador. Null cuando el carro entró sin
        // pasar por "marcar ingreso" — pasa, y es justo lo que conviene ver.
        fecha_entrada: t?.trasladado_at || null,
        fecha_conversion: fechaConversion,
        estado: t?.estado || null,
        registrado_por: t?.trasladado_por || "",
      });
    }
    // El que terminó su conversión hace más tiempo, arriba: es el que lleva
    // más esperando calidad.
    list2.sort((a, b) => new Date(a.fecha_conversion || 0) - new Date(b.fecha_conversion || 0));

    // ─── Lista 3: calidad finalizada (con o sin traslado registrado, excluye ENTREGADO_FINAL)
    const list3 = [];
    for (const [vin, wo] of calidadDoneMap) {
      if (entregadoFinalSet.has(vin)) continue;
      const tL3 = trasMap.get(vin);
      list3.push({
        vin,
        fecha_calidad: wo.fecha_creacion || wo.created_at,
        trasladado_por: tL3?.trasladado_por || "",
        destino: "",  // enriquecido abajo si la columna existe en vins
        tiene_ot: isValidOT_(convAllMap.get(vin)?.numero_ot),
      });
    }
    list3.sort((a, b) => new Date(b.fecha_calidad) - new Date(a.fecha_calidad));

    // Fallback sin-fecha para VINs sin OT: el convAllMap aplica fechaCorte sobre created_at,
    // por lo que WOs de conversión anteriores al corte quedan fuera aunque tengan numero_ot.
    // Esta consulta adicional (sin filtro de fecha) cubre esos casos.
    try {
      const sinOT = list3.filter(r => !r.tiene_ot);
      if (sinOT.length > 0) {
        const vinList = sinOT.map(r => `"${r.vin}"`).join(",");
        const otFallbackResp = await fetch(
          `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&estado_general=eq.FINALIZADO&vin=in.(${vinList})&select=vin,numero_ot&order=fecha_creacion.desc`,
          { method: "GET", headers }
        );
        if (otFallbackResp.ok) {
          const otFallbackRows = await otFallbackResp.json();
          const otFallbackMap = new Map();
          for (const row of (otFallbackRows || [])) {
            if (row.vin && !otFallbackMap.has(row.vin)) otFallbackMap.set(row.vin, row.numero_ot);
          }
          for (const item of list3) {
            if (!item.tiene_ot) item.tiene_ot = isValidOT_(otFallbackMap.get(item.vin));
          }
        }
      }
    } catch (_) { /* silencioso */ }

    // Enriquecer list0 y list3 con ultima_ubicacion desde tabla vins (fallback
    // silencioso). En Salida es el destino; en Ingreso, dónde está parado el
    // carro mientras espera — el movilizador lo busca por ahí.
    try {
      const vinsUbic = [...new Set([...list0, ...list3].map(r => r.vin))];
      if (vinsUbic.length > 0) {
        const vinList = vinsUbic.map(v => `"${v}"`).join(",");
        const destiResp = await fetch(
          `${SUPABASE_URL}/rest/v1/vins?vin=in.(${vinList})&select=vin,ultima_ubicacion`,
          { method: "GET", headers }
        );
        if (destiResp.ok) {
          const destiRows = await destiResp.json();
          if (Array.isArray(destiRows)) {
            const destiMap = new Map(destiRows.map(r => [r.vin, r.ultima_ubicacion || ""]));
            for (const item of list3) {
              item.destino = destiMap.get(item.vin) || "";
            }
            for (const item of list0) {
              item.ubicacion = destiMap.get(item.vin) || "";
            }
          }
        }
      }
    } catch (_) { /* columna ultima_ubicacion aún no existe en vins, se omite */ }

    // ─── Dónde está de verdad cada carro de Ingreso ────────────────────
    //
    // El registro de entrada solo dice cuándo llegó. Un carro que entró hace
    // tres días y nadie tocó parece olvidado — y a veces lo es (otra área se
    // lo llevó), pero otras veces acaban de ponerlo en una plaza y está
    // esperando su dupla. Caso 9BWBL6DF4TT433217: ingreso 02/10, GPS en
    // LISTOS, colocado en la Zona 11 el 05/10. Sin esto la tarjeta solo decía
    // "3 días".
    //
    // Se cruzan dos cosas: la plaza que ocupa (las 15 o Zona Libre) y quién
    // lo está trabajando (asignaciones vivas de su OT abierta). Los técnicos
    // no invalidan el cache (ver TOPICS_MOV): el nombre llega como mucho un
    // ciclo tarde, la OT abierta sí llega al instante. Fallo silencioso: si
    // una consulta falla, la tarjeta queda como antes.
    if (list0.length) {
      try {
        const q = list0.map(r => `"${r.vin}"`).join(",");
        const woIds = list0.map(r => convActivaWo.get(r.vin)).filter(Boolean);
        const getRows_ = url => fetch(url, { method: "GET", headers })
          .then(r => (r.ok ? r.json() : [])).catch(() => []);
        const [zRows, lRows, aRows] = await Promise.all([
          getRows_(`${SUPABASE_URL}/rest/v1/conversion_zonas?vin=in.(${q})&select=zona_id,vin,registrado_por,registrado_at`),
          getRows_(`${SUPABASE_URL}/rest/v1/zona_libre?vin=in.(${q})&select=vin,registrado_por,registrado_at`),
          woIds.length
            ? getRows_(`${SUPABASE_URL}/rest/v1/asignaciones?work_order_id=in.(${woIds.join(",")})&activo=eq.true&select=work_order_id,user_id,rol_trabajo,estado_actual`)
            : [],
        ]);

        const zonaMap = new Map();
        for (const z of (lRows || [])) {
          if (z.vin) zonaMap.set(z.vin, { id: "LIBRE", por: z.registrado_por || "", desde: z.registrado_at || null });
        }
        // Una plaza de las 15 manda sobre Zona Libre: no puede estar en dos sitios.
        for (const z of (zRows || [])) {
          if (z.vin) zonaMap.set(z.vin, { id: z.zona_id, por: z.registrado_por || "", desde: z.registrado_at || null });
        }

        const tecMap = new Map(); // work_order_id → { delantero, tanquero, *_fin }
        if (aRows?.length) {
          const usrs = await usuariosPorIds_(aRows.map(a => a.user_id)).catch(() => []);
          const nom = new Map((usrs || []).map(u => [u.id, String(u.nombre || "").trim().split(/\s+/)[0]]));
          for (const a of aRows) {
            const n = nom.get(a.user_id);
            if (!n) continue;
            const e = tecMap.get(a.work_order_id) || {};
            const fin = String(a.estado_actual || "").toUpperCase() === "FINALIZADO";
            const rol = String(a.rol_trabajo || "").toUpperCase();
            if (rol === "MOTOR") { e.delantero = n; e.delantero_fin = fin; }
            else if (rol === "TANQUE") { e.tanquero = n; e.tanquero_fin = fin; }
            tecMap.set(a.work_order_id, e);
          }
        }

        for (const item of list0) {
          item.zona = zonaMap.get(item.vin) || null;
          item.tecnicos = tecMap.get(convActivaWo.get(item.vin)) || null;
        }
      } catch (_) { /* silencioso: la tarjeta queda sin zona ni técnicos */ }
    }

    // ─── Lista Diaria: todos los VINs del flujo de conversión del día ───
    const allConvVins = new Set();
    for (const wo of (convRows || [])) { if (wo.vin) allConvVins.add(wo.vin); }
    for (const vin of convActivaMap) { allConvVins.add(vin); }
    // Incluir también los registrados por el movilizador aunque no tengan OT aún
    // (trasMap ya excluye ENTREGADO_FINAL, así que todos sus VINs son activos)
    for (const [vin] of trasMap) {
      allConvVins.add(vin);
    }

    const listDiaria = [];
    for (const vin of allConvVins) {
      const t = trasMap.get(vin);
      if (entregadoFinalSet.has(vin)) continue; // ya entregado, no mostrar
      if (!enLista_(vin)) continue;

      let flow_status;
      const fecha_ot = convVinMap.get(vin)?.fecha_creacion || null;

      if (calidadDoneMap.has(vin)) {
        flow_status = "LISTA_SALIDA";
      } else if (calidadActivaMap.has(vin) || t?.estado === "ENTREGADO_CALIDAD") {
        flow_status = "EN_REVISION";
      } else if (t?.estado === "TRASLADADO") {
        flow_status = "EN_ZONA";
      } else if (convVinMap.has(vin)) {
        flow_status = "CONVERSION_DONE";
      } else if (convActivaMap.has(vin)) {
        flow_status = "EN_CONVERSION";
      } else if (t?.estado === "EN_ESPERA_CONVERSION") {
        flow_status = "EN_ESPERA";
      } else {
        flow_status = "PENDIENTE_ENTRADA";
      }

      listDiaria.push({
        vin,
        flow_status,
        fecha_ot,
        registrado: !!t,
        fecha_entrada: t?.trasladado_at || null,
      });
    }
    const flowOrder = { PENDIENTE_ENTRADA: 0, EN_ESPERA: 1, EN_CONVERSION: 2, CONVERSION_DONE: 3, EN_ZONA: 4, EN_REVISION: 5, LISTA_SALIDA: 6 };
    listDiaria.sort((a, b) => (flowOrder[a.flow_status] ?? 9) - (flowOrder[b.flow_status] ?? 9));

    // ─── Olvidados: traslados fuera de la ventana que nadie cerró ───
    // Se muestran aparte (panel plegado en Ingreso) en vez de desaparecer:
    // casi siempre es un carro que salió sin registrar la salida, y el
    // movilizador es el único que puede saberlo. Los que sí siguen vivos en
    // alguna lista (su OT es reciente aunque el ingreso sea viejo) no cuentan.
    // calidadActivaMap entra aparte: list2 ya NO trae los VINs en revisión
    // activa (ver arriba), pero uno de esos puede tener un traslado VIEJO
    // (revisión que se alarga semanas) y sin esto se marcaría "olvidado"
    // estando en realidad en manos de calidad ahora mismo.
    const vivos = new Set([
      ...list0.map(r => r.vin),
      ...list2.map(r => r.vin), ...list3.map(r => r.vin),
      ...calidadActivaMap.keys(),
    ]);
    const olvidados = [];
    for (const [vin, t] of trasOlvidados) {
      if (vivos.has(vin)) continue;
      if (!enLista_(vin)) continue;
      olvidados.push({
        vin,
        estado: t.estado,
        fecha: t.entregado_at || t.trasladado_at || null,
        registrado_por: t.trasladado_por || "",
      });
    }
    olvidados.sort((a, b) => new Date(a.fecha || 0) - new Date(b.fecha || 0));

    return {
      ok: true,
      fechaCorte,
      corteTraslados,
      list0,
      list2,
      list3,
      listDiaria,
      olvidados,
      counts: {
        list0: list0.length,
        list0_espera: list0.filter(r => !r.en_conversion).length,
        list0_conversion: list0.filter(r => r.en_conversion).length,
        list2: list2.length,
        list3: list3.length,
        listDiaria: listDiaria.length,
        listDiariaPendientes: listDiaria.filter(r => r.flow_status === "PENDIENTE_ENTRADA").length,
        olvidados: olvidados.length,
      },
    };
      }, { bypass: req.query.fresh === "1" });
    return res.json(payload);
  } catch (e) {
    console.error("[MOVILIZADOR_STATUS]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// POST /api/movilizador/traslado
// body: { vin, accion: "TRASLADAR" | "ENTREGAR_CALIDAD" | "ENTREGAR_FINAL", usuario }
router.post("/api/movilizador/traslado", async (req, res) => {
  try {
    const { vin, accion, usuario } = req.body || {};
    if (!vin) return res.status(400).json({ ok: false, error: "Falta vin" });
    if (!["TRASLADAR", "ENTREGAR_CALIDAD", "ENTREGAR_FINAL", "REGISTRAR_ENTRADA", "REGISTRAR_SALIDA"].includes(accion)) {
      return res.status(400).json({ ok: false, error: "accion inválida: use TRASLADAR, ENTREGAR_CALIDAD, ENTREGAR_FINAL, REGISTRAR_ENTRADA o REGISTRAR_SALIDA" });
    }
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();
    const now = new Date().toISOString();
    const userName = String(usuario || "").trim();
    const vinNorm = String(vin || "").trim().toUpperCase();

    // ── Validación #OT antes de confirmar salida final ──────────────────
    if (accion === "ENTREGAR_FINAL") {
      const otCheckResp = await fetch(
        `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&vin=eq.${encodeURIComponent(vinNorm)}&estado_general=eq.FINALIZADO&select=id,numero_ot&order=fecha_creacion.desc&limit=1`,
        { method: "GET", headers }
      );
      const otCheckRows = otCheckResp.ok ? await otCheckResp.json() : [];
      if (!isValidOT_(otCheckRows[0]?.numero_ot)) {
        return res.status(400).json({
          ok: false,
          error: "❌ #OT no registrado: registre el número de OT en ASIGNACIONES (columna E) antes de confirmar la salida del vehículo."
        });
      }
    }
    // ────────────────────────────────────────────────────────────────────

    const data = accion === "TRASLADAR"
      ? { vin: vinNorm, estado: "TRASLADADO", trasladado_at: now, trasladado_por: userName }
      : accion === "ENTREGAR_CALIDAD"
        ? { vin: vinNorm, estado: "ENTREGADO_CALIDAD", entregado_at: now, entregado_por: userName }
        : accion === "REGISTRAR_ENTRADA"
          ? { vin: vinNorm, estado: "EN_ESPERA_CONVERSION", trasladado_at: now, trasladado_por: userName }
          : accion === "REGISTRAR_SALIDA"
            ? { vin: vinNorm, estado: "TRASLADADO", trasladado_at: now, trasladado_por: userName }
            : { vin: vinNorm, estado: "ENTREGADO_FINAL", entregado_at: now, entregado_por: userName };

    const resp = await fetch(`${SUPABASE_URL}/rest/v1/movilizador_traslados?on_conflict=vin`, {
      method: "POST",
      headers: { ...headers, "Prefer": "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(data),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      console.error("[MOVILIZADOR_TRASLADO_SUPABASE]", resp.status, text);
      return res.status(resp.status >= 400 && resp.status < 500 ? resp.status : 502).json({
        ok: false,
        error: `No se pudo guardar el traslado (${resp.status}).`,
        detail: text.slice(0, 500),
      });
    }
    emitEvent_("movilizador", { accion: "TRASLADO", vin: vinNorm });
    return res.json({ ok: true });
  } catch (e) {
    console.error("[MOVILIZADOR_TRASLADO]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/movilizador/pendientes  (misma lógica, accesible al movilizador)
router.get("/api/movilizador/pendientes", async (req, res) => {
  try {
    // TTL largo con Realtime sano: todo lo que lee avisa al cambiar.
    // (status no: lee asignaciones, que a propósito no está en TOPICS_MOV.)
    const cfg = await getConfig_();
    const payload = await cachedByTopics_(
      "movilizador:pendientes", TOPICS_MOV, ttlConRealtime_(cfg, cfg.SRV_CACHE_PESADO_MS), async () => {
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();

    // La lista diaria manda: son unas decenas de VINs. Antes se descargaban
    // movilizador_traslados y vins ENTEROS (2000 filas, ~124 KB) para consultar
    // esos pocos — y encima ambas chocaban con el tope de 1000 filas de
    // PostgREST, así que un VIN viejo podía salir como "sin registrar" estando
    // registrado. Ahora se pregunta solo por los VINs de la lista.
    const listaResp = await fetch(
      `${SUPABASE_URL}/rest/v1/lista_diaria_activa?select=vin,fecha_asignacion&order=fecha_asignacion.asc,vin.asc`,
      { method: "GET", headers }
    );
    const listaRows = listaResp.ok ? await listaResp.json() : [];

    const vinsLista = [...new Set((listaRows || []).map(r => r.vin).filter(Boolean))];
    if (!vinsLista.length) return { ok: true, sin_registrar: [], capturar: [] };

    const inList = vinsLista.map(v => `"${v}"`).join(",");
    const [trasResp, vinsResp, woResp] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/movilizador_traslados?vin=in.(${inList})&select=vin`, { method: "GET", headers }),
      fetch(`${SUPABASE_URL}/rest/v1/vins?vin=in.(${inList})&select=vin,ultima_ubicacion`, { method: "GET", headers }),
      // Una OT de CONVERSION ya es prueba de que el carro está físicamente en
      // el taller: un técnico lo trabajó. Sin esto, un VIN que entró sin pasar
      // por "marcar ingreso" del movilizador (caso real, no debería pasar pero
      // pasa) quedaba en "sin registrar" para siempre, aunque ya esté FINALIZADO.
      fetch(`${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&vin=in.(${inList})&select=vin`, { method: "GET", headers }),
    ]);
    const trasRows = trasResp.ok ? await trasResp.json() : [];
    const vinsRows = vinsResp.ok ? await vinsResp.json() : [];
    const woRows   = woResp.ok   ? await woResp.json()   : [];

    const registrado = new Set((trasRows || []).map(t => t.vin));
    (woRows || []).forEach(w => { if (w.vin) registrado.add(w.vin); });
    const ubicMap    = new Map((vinsRows || []).map(v => [v.vin, v.ultima_ubicacion || ""]));
    // Días que el ADMIN ocultó (carros sin kit, migración 018): no se le
    // muestran al movilizador. Sus VINs viajan aparte en `capturar` para que
    // el celular, si escanea uno, mande su GPS por detrás (ver /escaneo).
    const ocultas = await fechasOcultas_();
    const capturar = [];
    const pendientes = (listaRows || []).filter(r => {
      if (registrado.has(r.vin)) return false;
      if (ocultas.has(String(r.fecha_asignacion || "").slice(0, 10))) { capturar.push(r.vin); return false; }
      return true;
    });
    const obsMap = await leerObservaciones_(pendientes.map(r => r.vin));
    const sin_registrar = pendientes.map(r => {
      const o = obsMap.get(r.vin);
      return {
        vin: r.vin, fecha: r.fecha_asignacion, ubicacion: ubicMap.get(r.vin) || "",
        observacion: o ? { texto: o.texto, por: o.actualizado_por, at: o.actualizado_at } : null,
      };
    });
    return { ok: true, sin_registrar, capturar };
      }, { bypass: req.query.fresh === "1" });
    return res.json(payload);
  } catch (e) {
    console.error("[MOV_PENDIENTES]", e.message);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ─── Observaciones de la lista del día ────────────────────────────────
//
// Nota libre por VIN ("desarmado", "lo tiene pintura") para explicar por qué
// un carro de la lista todavía no se trajo. Tabla propia con RLS cerrado:
// solo se entra con la service key (ver supabase/historico/movilizador-observaciones.sql).

/** vin → fila de observación. Vacío si la tabla aún no existe o la consulta falla. */
async function leerObservaciones_(vins) {
  const out = new Map();
  if (!vins.length) return out;
  try {
    const inList = vins.map(v => `"${v}"`).join(",");
    const resp = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/movilizador_observaciones?vin=in.(${inList})&select=vin,texto,actualizado_por,actualizado_at`,
      { method: "GET", headers: supabaseServiceHeaders_() }
    );
    if (!resp.ok) return out;
    for (const r of (await resp.json()) || []) {
      if (r.vin && r.texto) out.set(r.vin, r);
    }
  } catch (_) { /* silencioso: la lista se ve igual, solo sin notas */ }
  return out;
}

// POST /api/movilizador/observacion  body: { vin, texto, usuario }
// Texto vacío = borrar la nota.
router.post("/api/movilizador/observacion", async (req, res) => {
  try {
    const vin = String(req.body?.vin || "").trim().toUpperCase();
    const texto = String(req.body?.texto || "").trim().slice(0, 200);
    const usuario = String(req.body?.usuario || "").trim();
    if (!vin) return res.status(400).json({ ok: false, error: "Falta vin" });

    const base = `${process.env.SUPABASE_URL}/rest/v1/movilizador_observaciones`;
    const headers = supabaseServiceHeaders_();
    const at = new Date().toISOString();
    const resp = texto
      ? await fetch(`${base}?on_conflict=vin`, {
          method: "POST",
          headers: { ...headers, "Prefer": "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify({ vin, texto, actualizado_por: usuario, actualizado_at: at }),
        })
      : await fetch(`${base}?vin=eq.${encodeURIComponent(vin)}`, { method: "DELETE", headers });

    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      console.error("[MOV_OBSERVACION]", resp.status, detail);
      // 404 / PGRST205 = la tabla no existe todavía: falta correr el SQL.
      const sinTabla = resp.status === 404 || /PGRST205|does not exist/i.test(detail);
      return res.status(502).json({
        ok: false,
        error: sinTabla
          ? "Falta crear la tabla de observaciones en Supabase."
          : `No se pudo guardar la observación (${resp.status}).`,
      });
    }
    // Invalida el cache de /pendientes: la nota tiene que verse en los demás celulares.
    emitEvent_("movilizador", { accion: "OBSERVACION", vin });
    return res.json({ ok: true, observacion: texto ? { texto, por: usuario, at } : null });
  } catch (e) {
    console.error("[MOV_OBSERVACION]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ─── Fechas ocultas y escaneos (migración 018) ────────────────────────
//
// El ADMIN oculta días enteros de la lista (carros que llegaron sin kit y no
// se pueden convertir). El movilizador no los ve; si escanea uno de esos
// carros, su celular manda por detrás dónde estaba, sin avisarle. Además cada
// escaneo con la cámara queda registrado para contar cuántos hace por día.
// Todo eso solo lo ve ADMIN (Admin → Movilizador).

const OCULTAS_TTL_MS = 60_000;
let _ocultas = null; // { set, rows, at }

/** Las filas de movilizador_fechas_ocultas (cache 60 s). [] si la tabla no existe. */
async function leerOcultas_({ fresh = false } = {}) {
  if (!fresh && _ocultas && Date.now() - _ocultas.at < OCULTAS_TTL_MS) return _ocultas;
  let rows = [];
  let falta = false;
  try {
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/movilizador_fechas_ocultas?select=fecha_lista,motivo,ocultado_por,created_at&order=fecha_lista.asc`,
      { headers: supabaseServiceHeaders_() }
    );
    if (r.ok) rows = (await r.json()) || [];
    else falta = r.status === 404 || /PGRST205|does not exist/i.test(await r.text().catch(() => ""));
  } catch (_) { /* sin red: se sigue sin ocultar nada */ }
  _ocultas = { set: new Set(rows.map(o => String(o.fecha_lista).slice(0, 10))), rows, falta, at: Date.now() };
  return _ocultas;
}

async function fechasOcultas_() {
  return (await leerOcultas_()).set;
}

/** "YYYY-MM-DD" del día en Lima (UTC-5 todo el año). */
const diaLima_ = iso => new Date(Date.parse(iso) - 5 * 3600_000).toISOString().slice(0, 10);

const TIPOS_ESCANEO = new Set(["LISTA", "INGRESO", "SALIDA"]);
const num_ = v => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// POST /api/movilizador/escaneo
// body: { email, usuario, vin, tipo, at, lat?, lng?, acc? }
//
// Lo manda el celular cada vez que lee un VIN con la cámara (o más tarde, si
// estaba sin señal). La posición solo llega si el VIN era de una fecha oculta,
// y solo se guarda si el servidor confirma que lo es. Responde siempre ok:
// el movilizador no tiene que notar nada.
router.post("/api/movilizador/escaneo", async (req, res) => {
  try {
    const b = req.body || {};
    const vin = normVin_(b.vin);
    const tipo = String(b.tipo || "").toUpperCase();
    if (!vin || !TIPOS_ESCANEO.has(tipo)) return res.status(400).json({ ok: false, error: "Falta vin o tipo" });
    const atMs = Date.parse(b.at || "");
    // Una hora absurda (celular con fecha mal) se cambia por la de llegada.
    const at = Number.isFinite(atMs) && Math.abs(Date.now() - atMs) < 7 * 86400_000
      ? new Date(atMs).toISOString() : new Date().toISOString();

    const u = await getUsuarioByEmail_(b.email);
    const quien = u?.nombre || String(b.usuario || "").trim();

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const ldResp = await fetch(
      `${SUPABASE_URL}/rest/v1/lista_diaria_activa?vin=eq.${encodeURIComponent(vin)}&select=fecha_asignacion`,
      { headers: supabaseHeaders_() }
    ).catch(() => null);
    const ld = ldResp?.ok ? (await ldResp.json())?.[0] : null;
    const fechaLista = ld?.fecha_asignacion ? String(ld.fecha_asignacion).slice(0, 10) : null;
    const oculto = !!fechaLista && (await fechasOcultas_()).has(fechaLista);

    const lat = oculto ? num_(b.lat) : null;
    const lng = oculto ? num_(b.lng) : null;
    const fila = {
      vin, tipo, escaneado_por: quien, escaneado_at: at,
      en_lista: !!ld, oculto, fecha_lista: fechaLista,
      latitud: lat, longitud: lng, precision_metros: oculto ? num_(b.acc) : null,
    };
    if (u?.id) fila.escaneado_por_user_id = u.id;

    const r = await fetch(`${SUPABASE_URL}/rest/v1/movilizador_escaneos?on_conflict=vin,escaneado_por,escaneado_at`, {
      method: "POST",
      headers: { ...supabaseServiceHeaders_(), "Prefer": "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(fila),
    });
    if (!r.ok) console.error("[MOV_ESCANEO]", r.status, (await r.text().catch(() => "")).slice(0, 300));

    // La posición también va a la app GPS, para que el carro aparezca ubicado
    // cuando se vuelva a mostrar su fecha. Por detrás: el celular no espera.
    if (oculto && lat != null && lng != null) {
      registrarGps_(vin, { lat, lng, acc: num_(b.acc), usuario: quien })
        .catch(e => console.warn("[MOV_ESCANEO_GPS]", vin, e.message));
    }
    return res.json({ ok: true });
  } catch (e) {
    console.error("[MOV_ESCANEO]", e);
    // ok: true igual — el celular lo descarta en vez de reintentar sin fin.
    return res.json({ ok: true });
  }
});

// GET /api/admin/movilizador?dias=14  (solo ADMIN)
//
// Lo que muestra Admin → Movilizador: los días de la lista con cuántos carros
// tienen y si están ocultos, los carros de días ocultos que se escanearon
// (dónde y cuándo) y los escaneos por día y por persona.
router.get("/api/admin/movilizador", requireRol_("ADMIN"), async (req, res) => {
  try {
    const dias = Math.min(Math.max(Number(req.query.dias) || 14, 1), 90);
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const sh = supabaseServiceHeaders_();
    const get_ = url => fetch(url, { headers: sh }).then(async r => (r.ok ? r.json() : [])).catch(() => []);
    // PostgREST corta en 1000 filas por respuesta: los escaneos se piden por páginas.
    const getTodo_ = async url => {
      const out = [];
      for (let off = 0; off < 20000; off += 1000) {
        const filas = await get_(`${url}&limit=1000&offset=${off}`);
        out.push(...filas);
        if (filas.length < 1000) break;
      }
      return out;
    };

    const [ocu, listaRows, escRows, ocultosRows] = await Promise.all([
      leerOcultas_({ fresh: true }),
      get_(`${SUPABASE_URL}/rest/v1/lista_diaria_activa?select=vin,fecha_asignacion`),
      getTodo_(`${SUPABASE_URL}/rest/v1/movilizador_escaneos?escaneado_at=gte.${fechaPeruMenosDias_(dias - 1)}T05:00:00Z` +
        `&select=vin,tipo,escaneado_por,escaneado_at,oculto&order=escaneado_at.desc`),
      get_(`${SUPABASE_URL}/rest/v1/movilizador_escaneos?oculto=eq.true` +
        `&select=vin,escaneado_por,escaneado_at,fecha_lista,latitud,longitud,precision_metros&order=escaneado_at.desc&limit=1000`),
    ]);

    // Días de la lista. "Por traer" = sin registro de ingreso ni OT, igual que
    // la Lista del día del movilizador.
    const vins = [...new Set((listaRows || []).map(r => r.vin).filter(Boolean))];
    const registrado = new Set();
    for (let i = 0; i < vins.length; i += 150) {
      const inList = vins.slice(i, i + 150).map(v => `"${v}"`).join(",");
      const [t, w] = await Promise.all([
        get_(`${SUPABASE_URL}/rest/v1/movilizador_traslados?vin=in.(${inList})&select=vin`),
        get_(`${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&vin=in.(${inList})&select=vin`),
      ]);
      for (const r of [...t, ...w]) if (r.vin) registrado.add(r.vin);
    }
    const porDia = new Map();
    for (const r of listaRows || []) {
      const f = String(r.fecha_asignacion || "").slice(0, 10);
      if (!porDia.has(f)) porDia.set(f, { fecha: f, total: 0, por_traer: 0 });
      const d = porDia.get(f);
      d.total++;
      if (!registrado.has(r.vin)) d.por_traer++;
    }
    const ocultaInfo = new Map(ocu.rows.map(o => [String(o.fecha_lista).slice(0, 10), o]));
    for (const f of ocultaInfo.keys()) if (!porDia.has(f)) porDia.set(f, { fecha: f, total: 0, por_traer: 0 });
    const listaDias = [...porDia.values()]
      .map(d => {
        const o = ocultaInfo.get(d.fecha);
        return { ...d, oculta: !!o, motivo: o?.motivo || "", ocultado_por: o?.ocultado_por || "", ocultado_at: o?.created_at || null };
      })
      .sort((a, b) => b.fecha.localeCompare(a.fecha));

    // Carros de días ocultos que alguien escaneó: el último escaneo de cada uno.
    const fechaDeVin = new Map((listaRows || []).map(r => [r.vin, String(r.fecha_asignacion || "").slice(0, 10)]));
    const vistos = new Map();
    for (const e of ocultosRows || []) {
      if (vistos.has(e.vin)) { vistos.get(e.vin).veces++; continue; }
      vistos.set(e.vin, {
        ...e, veces: 1,
        sigue_oculto: ocu.set.has(fechaDeVin.get(e.vin) || ""),
        ingresado: registrado.has(e.vin),
      });
    }

    // Productividad: por día (Lima) y persona. "vins" = carros distintos, que
    // es lo que cuenta; escanear dos veces el mismo no suma trabajo.
    const prod = new Map();
    for (const e of escRows || []) {
      const k = `${diaLima_(e.escaneado_at)}|${e.escaneado_por || "—"}`;
      if (!prod.has(k)) prod.set(k, { dia: diaLima_(e.escaneado_at), por: e.escaneado_por || "—", escaneos: 0, vins: new Set(), ocultos: 0, tipos: {}, primero: e.escaneado_at, ultimo: e.escaneado_at });
      const p = prod.get(k);
      p.escaneos++;
      p.vins.add(e.vin);
      if (e.oculto) p.ocultos++;
      p.tipos[e.tipo] = (p.tipos[e.tipo] || 0) + 1;
      if (e.escaneado_at < p.primero) p.primero = e.escaneado_at;
      if (e.escaneado_at > p.ultimo) p.ultimo = e.escaneado_at;
    }
    const productividad = [...prod.values()]
      .map(p => ({ ...p, vins: p.vins.size }))
      .sort((a, b) => b.dia.localeCompare(a.dia) || b.vins - a.vins);

    return res.json({
      ok: true, dias,
      tablaFalta: ocu.falta ? "Corre supabase/migrations/018_movilizador-ocultos-escaneos.sql en el SQL editor." : "",
      listaDias,
      ocultosEscaneados: [...vistos.values()],
      productividad,
    });
  } catch (e) {
    console.error("[ADMIN_MOVILIZADOR]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// POST /api/admin/movilizador/ocultar  body: { email, fecha, ocultar: bool, motivo }
router.post("/api/admin/movilizador/ocultar", requireRol_("ADMIN"), async (req, res) => {
  try {
    const fecha = String(req.body?.fecha || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ ok: false, error: "Fecha inválida (AAAA-MM-DD)" });
    const ocultar = req.body?.ocultar !== false;
    const base = `${process.env.SUPABASE_URL}/rest/v1/movilizador_fechas_ocultas`;
    const headers = supabaseServiceHeaders_();
    let r;
    if (ocultar) {
      const u = await getUsuarioByEmail_(req.body?.email || req.get("x-user-email"));
      const fila = { fecha_lista: fecha, motivo: String(req.body?.motivo || "").trim().slice(0, 200), ocultado_por: u?.nombre || "" };
      if (u?.id) fila.ocultado_por_user_id = u.id;
      r = await fetch(`${base}?on_conflict=fecha_lista`, {
        method: "POST",
        headers: { ...headers, "Prefer": "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(fila),
      });
    } else {
      r = await fetch(`${base}?fecha_lista=eq.${fecha}`, { method: "DELETE", headers });
    }
    if (!r.ok) {
      const detail = await r.text().catch(() => "");
      console.error("[ADMIN_MOV_OCULTAR]", r.status, detail);
      const sinTabla = r.status === 404 || /PGRST205|does not exist/i.test(detail);
      return res.status(502).json({
        ok: false,
        error: sinTabla ? "Falta correr la migración 018 en Supabase." : `No se pudo guardar (${r.status}).`,
      });
    }
    _ocultas = null;
    // Invalida /pendientes: la lista de los celulares cambia en el próximo poll.
    emitEvent_("movilizador", { accion: ocultar ? "OCULTAR_FECHA" : "MOSTRAR_FECHA", fecha });
    return res.json({ ok: true });
  } catch (e) {
    console.error("[ADMIN_MOV_OCULTAR]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/movilizador/vin-salida?vin=X
//
// Qué pasó con un VIN que NO está en la lista de salida. El caso que lo
// motivó: el movilizador marca la salida del VIN equivocado y, cuando escanea
// el carro que de verdad se fue, la app le decía "no está en la lista" sin
// más. Ahora le dice que ya se entregó, a dónde, quién y cuándo — y puede
// abrir la app GPS para registrar la ubicación igual.
//
// Sin cache: es una consulta puntual al escanear, no un poll.
router.get("/api/movilizador/vin-salida", async (req, res) => {
  try {
    const vin = String(req.query.vin || "").trim().toUpperCase();
    if (!vin) return res.status(400).json({ ok: false, error: "Falta vin" });
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();
    const v = encodeURIComponent(vin);
    const [trasResp, vinsResp] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/movilizador_traslados?vin=eq.${v}&select=estado,entregado_at,entregado_por`, { method: "GET", headers }),
      fetch(`${SUPABASE_URL}/rest/v1/vins?vin=eq.${v}&select=ultima_ubicacion`, { method: "GET", headers }),
    ]);
    const t = trasResp.ok ? (await trasResp.json())?.[0] : null;
    const u = vinsResp.ok ? (await vinsResp.json())?.[0] : null;
    const entregado = t?.estado === "ENTREGADO_FINAL";
    return res.json({
      ok: true,
      vin,
      existe: !!u,
      estado: t?.estado || null,
      entregado,
      entregado_at: entregado ? (t.entregado_at || null) : null,
      entregado_por: entregado ? (t.entregado_por || "") : "",
      ubicacion: u?.ultima_ubicacion || "",
    });
  } catch (e) {
    console.error("[MOV_VIN_SALIDA]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/movilizador/esum-actual?vins=A,B[&fresh=1]
//
// Zona de AHORA en eSUM, para los carros de Salida que no tienen destino
// (trabajados de forma extraordinaria: entraron a GLP antes de su proceso
// eSUM, así que Apps Script no guardó a dónde devolverlos). La vista muestra
// la zona si es ZONA DE INGRESO y si no, "Consultar ubicación con
// supervisor". Solo lectura; no toca vins.ultima_ubicacion (ver lib/esum.js).
const ESUM_MAX_VINS = 120;
router.get("/api/movilizador/esum-actual", async (req, res) => {
  try {
    const vins = [...new Set(String(req.query.vins || "").split(",").map(normVin_).filter(Boolean))];
    if (!vins.length) return res.status(400).json({ ok: false, error: "Falta vins" });
    if (vins.length > ESUM_MAX_VINS) return res.status(400).json({ ok: false, error: `Máximo ${ESUM_MAX_VINS} VINs` });
    const r = await zonasActuales(vins, { fresh: req.query.fresh === "1" });
    return res.json({ ok: true, ...r });
  } catch (e) {
    console.error("[MOV_ESUM_ACTUAL]", e);
    return res.status(502).json({ ok: false, error: `No se pudo consultar eSUM: ${e.message || e}` });
  }
});

// ─── GPS (ubicación física) ───────────────────────────────────────────
//
// GET /api/movilizador/gps?vins=A,B,C[&fresh=1]
//
// Última posición escaneada de cada VIN (ver lib/gps.js). Es la ubicación
// FÍSICA, la que registra el movilizador; no confundir con ESUM
// (`ubicacion`/`destino` de las otras rutas), que es la administrativa.
// `fresh` salta el cache, pero solo para pocos VINs: es para "acabo de
// registrar este carro en la app GPS", no para recargar listas enteras.
const GPS_MAX_VINS = 120;
router.get("/api/movilizador/gps", async (req, res) => {
  try {
    const vins = String(req.query.vins || "").split(",").map(normVin_).filter(Boolean).slice(0, GPS_MAX_VINS);
    if (!vins.length) return res.json({ ok: true, gps: {}, sin_dato: [], caido: false });
    const fresh = req.query.fresh === "1" && vins.length <= 5;
    const out = await gpsDeVins_(vins, { fresh });
    return res.json({ ok: true, ...out });
  } catch (e) {
    console.error("[MOV_GPS]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// POST /api/movilizador/gps-registrar
//
// Guarda la posición física de un VIN en la app de escaneos (ver lib/gps.js).
// El celular captura el GPS y lo manda aquí; el servidor reenvía a la app para
// no toparse con CORS y para que el `usuario` sea el nombre real de quien
// registra en GLP, no uno escrito a mano en la otra app.
//
// body: { vin, lat, lng, acc, usuario }           (por GPS)
//    o: { vin, zonaManual, usuario }               (manual, bajo techo)
router.post("/api/movilizador/gps-registrar", async (req, res) => {
  try {
    const vin = normVin_(req.body?.vin);
    if (!vin) return res.status(400).json({ ok: false, error: "Falta VIN" });
    const { lat, lng, acc, zonaManual, usuario, desde } = req.body || {};
    const manual = zonaManual != null && String(zonaManual).trim() !== "";
    if (!manual && (lat == null || lng == null)) {
      return res.status(400).json({ ok: false, error: "Falta la posición (lat/lng) o una zona manual" });
    }
    const r = await registrarGps_(vin, { lat, lng, acc, zonaManual, usuario: String(usuario || "").trim(), desde });
    // Que la lista de salidas-hoy reagrupe (el carro pasa a "GPS registrado").
    emitEvent_("movilizador", { accion: "GPS_REGISTRADO", vin });
    return res.json({ ok: true, vin, zona: r.zona });
  } catch (e) {
    console.error("[MOV_GPS_REGISTRAR]", e.message);
    return res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/movilizador/ping — la cola de GPS del celular pregunta si hay
// internet antes de gastar un intento.
router.get("/api/movilizador/ping", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, t: Date.now() });
});

// GET /api/movilizador/gps-zonas — lista de zonas de la app, para el modo manual.
router.get("/api/movilizador/gps-zonas", async (_req, res) => {
  try {
    return res.json({ ok: true, zonas: await zonasApp_() });
  } catch (e) {
    return res.json({ ok: true, zonas: [] });
  }
});

// GET /api/movilizador/salidas-hoy
//
// Carros con salida confirmada hoy (hora de Lima), con su destino ESUM. Con el
// GPS de cada uno la vista dice si el movilizador ya registró dónde lo dejó:
// a dónde va lo manda la oficina (ESUM); dónde quedó lo dice el GPS.
router.get("/api/movilizador/salidas-hoy", async (req, res) => {
  try {
    const cfg = await getConfig_();
    const hoy = fechaPeruMenosDias_(0);
    const payload = await cachedByTopics_(
      `movilizador:salidas-hoy:${hoy}`, TOPICS_MOV, cfg.SRV_CACHE_PESADO_MS, async () => {
        const SUPABASE_URL = process.env.SUPABASE_URL;
        const headers = supabaseHeaders_();
        // 00:00 de Lima = 05:00 UTC (Perú no tiene horario de verano).
        const desde = `${hoy}T05:00:00Z`;
        const tResp = await fetch(
          `${SUPABASE_URL}/rest/v1/movilizador_traslados?estado=eq.ENTREGADO_FINAL&entregado_at=gte.${desde}&select=vin,entregado_at,entregado_por&order=entregado_at.desc&limit=200`,
          { method: "GET", headers }
        );
        const rows = tResp.ok ? await tResp.json() : [];
        if (!rows.length) return { ok: true, salidas: [] };
        const inList = rows.map(r => `"${r.vin}"`).join(",");
        const vResp = await fetch(`${SUPABASE_URL}/rest/v1/vins?vin=in.(${inList})&select=vin,ultima_ubicacion`, { method: "GET", headers });
        const vRows = vResp.ok ? await vResp.json() : [];
        const esum = new Map((vRows || []).map(v => [v.vin, v.ultima_ubicacion || ""]));
        return {
          ok: true,
          salidas: rows.map(r => ({
            vin: r.vin, entregado_at: r.entregado_at, entregado_por: r.entregado_por || "",
            destino: esum.get(r.vin) || "",
          })),
        };
      }, { bypass: req.query.fresh === "1" });
    return res.json(payload);
  } catch (e) {
    console.error("[MOV_SALIDAS_HOY]", e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/movilizador/revalidate-ot?vins=VIN1,VIN2,...
// Consulta ligera: dado un set de VINs sin OT, devuelve cuáles ya tienen OT válida.
// Usado por el re-validador de 8 min del frontend para actualizar el estado sin
// llamar al endpoint completo /status.
router.get("/api/movilizador/revalidate-ot", async (req, res) => {
  try {
    const raw = String(req.query.vins || "").trim();
    if (!raw) return res.json({ ok: true, vins_con_ot: [] });

    const vins = raw.split(",")
      .map(v => v.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 50); // máx 50 VINs por llamada

    if (!vins.length) return res.json({ ok: true, vins_con_ot: [] });

    // Cacheado como el resto: todos los dispositivos con la pantalla de Salida
    // abierta preguntan por el MISMO conjunto de VINs (los que a esa hora no
    // tienen #OT), así que la clave se ordena para que coincidan. Sin esto era
    // el único endpoint del movilizador que iba directo a Supabase, N veces
    // cada POLL_OT_RECHECK_MS.
    //
    // Quien escribe numero_ot es Apps Script con un PATCH directo a Supabase,
    // que no pasa por este servidor. Desde la migración 007 ese PATCH llega
    // por Realtime como "work_orders" e invalida al toque; el TTL corto solo
    // vuelve a mandar si Realtime está caído.
    const cfg = await getConfig_();
    const clave = [...vins].sort().join(",");
    const payload = await cachedByTopics_(
      `movilizador:revalidate-ot:${clave}`, ["work_orders"], ttlConRealtime_(cfg, cfg.SRV_CACHE_PESADO_MS), async () => {
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();

    const vinFilter = vins.map(v => encodeURIComponent(v)).join(",");
    const resp = await fetch(
      `${SUPABASE_URL}/rest/v1/work_orders` +
      `?tipo_ot=eq.CONVERSION&estado_general=eq.FINALIZADO` +
      `&vin=in.(${vinFilter})` +
      `&select=vin,numero_ot`,
      { method: "GET", headers }
    );
    const rows = resp.ok ? await resp.json() : [];

    // Para cada VIN tomar la fila con OT válida (puede haber varias OTs por VIN)
    const vins_con_ot = [];
    const seen = new Set();
    for (const row of (rows || [])) {
      if (!row.vin || seen.has(row.vin)) continue;
      if (isValidOT_(row.numero_ot)) {
        vins_con_ot.push(row.vin);
        seen.add(row.vin);
      }
    }

    return { ok: true, vins_con_ot };
      });
    return res.json(payload);
  } catch (e) {
    console.error("[MOV_REVALIDATE_OT]", e.message);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/supervisor/lista-pendientes
// VINs de LISTA DIARIA que el movilizador aun no ha registrado en GLP
router.get("/api/supervisor/lista-pendientes", async (req, res) => {
  try {
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();

    const [listaResp, trasResp, vinsResp] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/lista_diaria_activa?select=vin,fecha_asignacion&order=fecha_asignacion.asc,vin.asc`, { method: "GET", headers }),
      fetch(`${SUPABASE_URL}/rest/v1/movilizador_traslados?select=vin,estado`, { method: "GET", headers }),
      fetch(`${SUPABASE_URL}/rest/v1/vins?ultima_ubicacion=neq.&select=vin,ultima_ubicacion`, { method: "GET", headers }),
    ]);

    const listaRows = listaResp.ok ? await listaResp.json() : [];
    const trasRows  = trasResp.ok  ? await trasResp.json()  : [];
    const vinsRows  = vinsResp.ok  ? await vinsResp.json()  : [];

    // Una OT de CONVERSION ya es prueba de que el carro está físicamente en
    // el taller: un técnico lo trabajó. Sin esto, un VIN que entró sin pasar
    // por "marcar ingreso" del movilizador (pasa, aunque no debería) quedaba
    // en "sin registrar" para siempre, aunque ya esté FINALIZADO.
    const vinsListaSet = new Set((listaRows || []).map(r => r.vin).filter(Boolean));
    let woVins = new Set();
    if (vinsListaSet.size) {
      const inList = [...vinsListaSet].map(v => `"${v}"`).join(",");
      const woResp = await fetch(
        `${SUPABASE_URL}/rest/v1/work_orders?tipo_ot=eq.CONVERSION&vin=in.(${inList})&select=vin`,
        { method: "GET", headers }
      );
      const woRows = woResp.ok ? await woResp.json() : [];
      woVins = new Set((woRows || []).map(w => w.vin).filter(Boolean));
    }

    const registradoMap = new Map();  // vin → estado traslado
    for (const t of (trasRows || [])) { if (t.vin) registradoMap.set(t.vin, t.estado); }

    const ubicMap = new Map();
    for (const v of (vinsRows || [])) { if (v.vin) ubicMap.set(v.vin, v.ultima_ubicacion || ""); }

    const sin_registrar  = [];  // en lista diaria, movilizador NO los ha traido NI hay evidencia de trabajo
    const en_proceso     = [];  // movilizador ya los registró, o ya tienen OT (trabajados sin registro)

    for (const row of (listaRows || [])) {
      const estado = registradoMap.get(row.vin) || null;
      const trabajadoSinRegistro = !estado && woVins.has(row.vin);
      const item = {
        vin:    row.vin,
        fecha:  row.fecha_asignacion,
        ubicacion: ubicMap.get(row.vin) || "",
        estado_traslado: trabajadoSinRegistro ? "TRABAJADO_SIN_REGISTRO" : (estado || ""),
      };
      if (trabajadoSinRegistro) {
        en_proceso.push(item);  // hay OT: ya está en el taller, aunque el movilizador nunca lo marcó
      } else if (!estado || estado === "ENTREGADO_FINAL") {
        if (!estado) sin_registrar.push(item);  // no registrado aun, ni evidencia de trabajo
      } else {
        en_proceso.push(item);
      }
    }

    return res.json({ ok: true, sin_registrar, en_proceso });
  } catch (e) {
    console.error("[LISTA_PENDIENTES]", e.message);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// GET /api/vin-validar — Verifica si un VIN está registrado para conversión
router.get("/api/vin-validar", async (req, res) => {
  try {
    const vin = String(req.query.vin || "").trim().toUpperCase();
    if (!vin) return res.json({ ok: false, error: "VIN requerido" });

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const headers = supabaseHeaders_();

    // 1. Buscar VIN en tabla vins
    const vinResp = await fetch(
      `${SUPABASE_URL}/rest/v1/vins?vin=eq.${encodeURIComponent(vin)}&select=vin,modelo,cliente,reductor_asignado,tanque_asignado`,
      { method: "GET", headers }
    );
    const vins = vinResp.ok ? await vinResp.json() : [];

    if (!vins?.length) {
      return res.json({ ok: true, found: false, vin: null, workOrders: [] });
    }

    // 2. Buscar work orders con sus asignaciones activas
    const woResp = await fetch(
      `${SUPABASE_URL}/rest/v1/work_orders?vin=eq.${encodeURIComponent(vin)}`
      + `&select=id,tipo_ot,fecha_creacion,asignaciones(id,rol_trabajo,estado_actual,activo,usuarios(nombre))`
      + `&order=fecha_creacion.desc&limit=5`,
      { method: "GET", headers }
    );
    const workOrders = woResp.ok ? await woResp.json() : [];

    return res.json({ ok: true, found: true, vin: vins[0], workOrders: workOrders || [] });
  } catch (e) {
    console.error("[GET /api/vin-validar]", e.message);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

export default router;
