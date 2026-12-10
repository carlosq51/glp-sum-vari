// =========================
// lib/aviso-fotos-repetidas.js
// 🚨 FOTO REPETIDA al grupo de incidencias.
//
// El técnico de conversión sube una foto de parámetros o de soldadura igual a
// otra ya subida; la app se lo avisa en la casilla y aun así la manda y
// cierra. Hasta ahora eso solo se veía cuando Calidad abría la OT (tarjeta en
// rojo). Ahora, cuando el carro se pone VERDE en el mapa (motor y tanque
// cerrados y el carro en una zona — el mismo momento que avisarCarroListo_),
// sale al grupo un aviso con cada foto repetida y su original al lado, y se
// etiqueta a quien la subió. De la original no se dice de qué carro ni de
// quién es (decisión de Carlos, 2026-12-10).
//
// Un aviso por carro y por técnico, una sola vez: la marca queda en R2
// (avisos-wsp-hechos/repetida_<VIN>.json), así una OT reabierta y vuelta a
// cerrar no lo repite.
//
// Nunca lanza: lo llama /api/evento después de responder al técnico.
// =========================

import { supabaseServiceHeaders_ } from "./supabase.js";
import { getUsuarioByEmail_ } from "./authz.js";
import { copiasDeVinConOriginal_ } from "./fotos-huella.js";
import { r2GuardarJson_, r2ListarJson_ } from "../r2-uploads.js";
import { encolarFotoRepetida_ } from "../routes/whatsapp.js";

const MARCA = (vin) => `avisos-wsp-hechos/repetida_${vin}.json`;
// La última foto puede estar terminando de subir cuando llega el FIN: se
// espera un poco a que su huella quede marcada.
const ESPERA_MS = 60_000;
const PARES_MAX = 3;   // 6 fotos: lo que admite un aviso (routes/whatsapp.js)

async function get_(path) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, { headers: supabaseServiceHeaders_() });
  return r.ok ? r.json() : [];
}

async function enElMapa_(vin) {
  const v = encodeURIComponent(vin);
  const [zona, libre] = await Promise.all([
    get_(`conversion_zonas?select=vin&vin=eq.${v}&limit=1`),
    get_(`zona_libre?select=vin&vin=eq.${v}&limit=1`),
  ]);
  return zona.length > 0 || libre.length > 0;
}

/** El texto de un aviso: qué casillas repitió y cómo leer los pares. */
export function notaRepetidas_(copias) {
  const grupo = { parametros: "parámetros", soldadura: "soldadura" };
  const lineas = copias.map(c => `• ${c.etiqueta} (${grupo[c.grupo] || c.grupo})`);
  const pares = Math.min(copias.length, PARES_MAX);
  return [
    `Mandó ${copias.length === 1 ? "una foto igual" : `${copias.length} fotos iguales`} a otra${copias.length === 1 ? "" : "s"} ya subida${copias.length === 1 ? "" : "s"}, a pesar del aviso:`,
    ...lineas,
    `📷 En cada par: 1ª la que mandó · 2ª la original.${copias.length > pares ? ` Van ${pares} de ${copias.length}.` : ""}`,
  ].join("\n");
}

export function avisarFotosRepetidas_(vin) {
  const v = String(vin || "").trim().toUpperCase();
  if (!v) return;
  setTimeout(() => {
    revisar_(v).catch(e => console.warn("[AVISO_REPETIDAS]", v, e.message));
  }, ESPERA_MS).unref?.();
}

async function revisar_(vin) {
  if (!(await enElMapa_(vin))) return;                      // no se puso verde
  if ((await r2ListarJson_(MARCA(vin), 1)).length) return;  // ya se avisó

  const copias = await copiasDeVinConOriginal_(vin);
  if (!copias.length) return;

  const porTecnico = new Map();
  for (const c of copias) {
    if (!porTecnico.has(c.subidoPor)) porTecnico.set(c.subidoPor, []);
    porTecnico.get(c.subidoPor).push(c);
  }

  // La marca va ANTES de encolar: dos FIN casi a la vez no mandan dos avisos.
  await r2GuardarJson_(MARCA(vin), { vin, at: new Date().toISOString(), fotos: copias.length });

  for (const [email, lista] of porTecnico) {
    const u = email ? await getUsuarioByEmail_(email).catch(() => null) : null;
    await encolarFotoRepetida_({
      vin,
      tecnico: u?.nombre || "",
      tecnicoEmail: email,
      nota: notaRepetidas_(lista),
      fotoUrls: lista.slice(0, PARES_MAX).flatMap(c => [c.url, c.igualUrl]),
    });
  }
  console.log(`[AVISO_REPETIDAS] ${vin}: ${copias.length} foto(s) repetida(s) al grupo`);
}
