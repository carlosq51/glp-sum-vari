// =========================
// r2-uploads.js
// Cloudflare R2 upload helpers (S3-compatible)
// Reemplaza Google Apps Script / Drive para almacenamiento de fotos

// Requiere en .env:
//   R2_ACCOUNT_ID=xxxx
//   R2_ACCESS_KEY_ID=xxxx
//   R2_SECRET_ACCESS_KEY=xxxx
//   R2_BUCKET=glp-fotos
//   R2_PUBLIC_URL=https://pub-c7d6e000a03d4913b0694c761ea901d2.r2.dev
// =========================

import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand, HeadObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { normalizeImage, isHeicBuffer_, huellaImagen, opcionesNormalizar } from "./lib/image-optimize.js";
import { registrarHuella_, fotosRepetidas_, olvidarCopias_, marcarCopia_, borrarHuella_, fotosDelVin_, recalcularCopiasDe_ } from "./lib/fotos-huella.js";
import { supabaseGet_ } from "./lib/supabase.js";

/** Mensaje para el técnico: lo único que arregla esto es cambiar la cámara. */
export const MSG_FOTO_HEIC =
  "La foto está en formato HEIC y este celular no la pudo convertir. " +
  "En la cámara cambia el formato a JPG (Ajustes → Formato de imagen / \"Más compatible\") y vuelve a tomarla.";

let _client = null;

function getClient() {
  if (_client) return _client;
  const accountId  = process.env.R2_ACCOUNT_ID;
  const accessKey  = process.env.R2_ACCESS_KEY_ID;
  const secretKey  = process.env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKey || !secretKey) {
    throw new Error("R2 no configurado. Agrega R2_ACCOUNT_ID, R2_ACCESS_KEY_ID y R2_SECRET_ACCESS_KEY al .env");
  }
  _client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: accessKey,
      secretAccessKey: secretKey,
    },
  });
  return _client;
}

function R2_BUCKET()     { return process.env.R2_BUCKET || "glp-fotos"; }
function R2_PUBLIC_URL() { return (process.env.R2_PUBLIC_URL || "").replace(/\/$/, ""); }

// ─── helpers ────────────────────────────────────────────────────────────────

export function r2Url(key) {
  const pub = R2_PUBLIC_URL();
  if (!pub) throw new Error("R2_PUBLIC_URL no configurado");
  return `${pub}/${key}`;
}

/**
 * vistaPrevia_ — las URLs que pinta el celular, con la hora de la foto.
 *
 * Reemplazar una casilla deja la MISMA clave en R2, así que la URL no cambiaba
 * y el navegador del técnico seguía mostrando la foto vieja de su caché (en
 * otro celular, sin caché, salía la nueva). Con `?v=<hora>` cada versión de la
 * foto tiene su propia URL. `url` queda limpia: es la que se guarda y se
 * compara en otras partes.
 */
function vistaPrevia_(key, ts) {
  const url = r2Url(key);
  const ver = ts ? `${url}?v=${ts}` : url;
  return { key, url, thumbUrl: ver, imgUrl: ver };
}

/** Si foto_file_id contiene "/" es una clave R2, sino es un Drive file ID (legacy) */
export function photoUrls(fotoFileId) {
  if (!fotoFileId) return { url: "", thumbUrl: "", imgUrl: "" };
  if (fotoFileId.includes("/")) {
    const url = r2Url(fotoFileId);
    return { url, thumbUrl: url, imgUrl: url };
  }
  // Legacy Drive
  return {
    url:      `https://drive.google.com/file/d/${fotoFileId}/view`,
    thumbUrl: `https://drive.google.com/thumbnail?id=${fotoFileId}&sz=w400`,
    imgUrl:   `https://drive.google.com/uc?export=view&id=${fotoFileId}`,
  };
}

function currentYYYYMM(dateStr) {
  if (dateStr && dateStr.length >= 7) return dateStr.substring(0, 7);
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** El mes anterior a un "YYYY-MM". */
function mesAnterior_(mes) {
  const [a, m] = mes.split("-").map(Number);
  return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, "0")}`;
}

/**
 * carpetaDelVin_ — en qué carpeta de mes viven las fotos de un carro.
 *
 * La ruta lleva el mes (registro/AAAA-MM/VIN/…), y antes se sacaba de la
 * fecha del día. Un carro que empezó el 30 y siguió el 1 quedaba partido: el
 * uploader del día 1 miraba la carpeta nueva, no veía las fotos de ayer y el
 * técnico las daba por borradas. Ahora la carpeta es del carro: si el VIN ya
 * tiene fotos, se sigue usando su mes; solo un carro nuevo estrena el mes de
 * la fecha.
 *
 * El índice es fotos_huella (cada foto de r2UploadOne deja ahí su clave). Si
 * no responde, se cae a lo de antes: el mes de la fecha y el anterior.
 *
 * Devuelve { meses, mesDe(slot) }: `meses` son las carpetas donde mirar y
 * `mesDe` dónde subir o borrar esa casilla — donde ya está, para reemplazarla
 * y no dejar dos; si no está, en la carpeta más nueva del carro.
 */
async function carpetaDelVin_(vin, dateStr) {
  const actual = currentYYYYMM(dateStr);
  let filas = [];
  try {
    filas = await fotosDelVin_(vin);
  } catch (e) {
    console.warn("[R2] carpeta del VIN:", e.message);
  }

  const meses = new Set([actual, mesAnterior_(actual)]);
  const vigente = {};   // slot → { mes, at } de su foto más nueva
  let ultimo = "";
  for (const f of filas || []) {
    const mes = String(f.clave || "").split("/")[1] || "";
    if (!/^\d{4}-\d{2}$/.test(mes)) continue;
    meses.add(mes);
    if (mes > ultimo) ultimo = mes;
    if (!vigente[f.slot] || f.created_at > vigente[f.slot].at) vigente[f.slot] = { mes, at: f.created_at };
  }

  return {
    meses: [...meses],
    mesDe: (slot) => vigente[slot]?.mes || ultimo || actual,
  };
}

function batchId() {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
    "_",
    String(d.getHours()).padStart(2, "0"),
    String(d.getMinutes()).padStart(2, "0"),
    String(d.getSeconds()).padStart(2, "0"),
  ].join("");
}

async function put(key, b64OrBuffer, contentType = "image/jpeg", metadata = undefined) {
  return (await subir_(key, b64OrBuffer, contentType, metadata)).url;
}

/** Como put, pero devuelve también lo que de verdad quedó guardado (para la huella). */
async function subir_(key, b64OrBuffer, contentType = "image/jpeg", metadata = undefined, opcionesImagen = {}) {
  const client = getClient();
  const raw = Buffer.isBuffer(b64OrBuffer)
    ? b64OrBuffer
    : Buffer.from(b64OrBuffer, "base64");

  // Si llega algo pesado es que el celular no pudo comprimir: queda en el log
  // qué foto y qué formato entró, por si el servidor se cae justo después.
  if (raw.length > 2 * 1024 * 1024) {
    const rssMb = (process.memoryUsage().rss / 1048576).toFixed(0);
    console.log(`[R2] original pesado ${key}: ${(raw.length / 1048576).toFixed(1)}MB ${contentType} · rss ${rssMb}MB`);
  }

  // Un HEIC que el celular no pudo abrir no se convierte aquí (ver
  // image-optimize): guardarlo crudo dejaría una foto que Chrome no muestra.
  if (isHeicBuffer_(raw) || /heic|heif/i.test(contentType || "")) {
    const e = new Error(MSG_FOTO_HEIC);
    e.code = "FOTO_HEIC";
    throw e;
  }

  // Red de seguridad: re-comprime TODO (atrapa HEIC de iPhone y originales sin
  // comprimir cuando el canvas del cliente falló). Nunca lanza — fallback al original.
  const { buffer: body, contentType: finalType, optimized } = await normalizeImage(raw, contentType, opcionesImagen);
  if (optimized && raw.length > body.length * 1.5) {
    console.log(`[R2] optimizada ${key}: ${(raw.length / 1024).toFixed(0)}KB → ${(body.length / 1024).toFixed(0)}KB`);
  }

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET(),
    Key: key,
    Body: body,
    ContentType: finalType,
    ...(metadata ? { Metadata: metadata } : {}),
  }));
  return { url: r2Url(key), body };
}

// ─── slot maps (mirror of gas/00_config_core.js) ────────────────────────────

const SLOT_NAMES = {
  vin:        "vin.jpg",
  comp_1:     "comp_1.jpg",
  comp_2:     "comp_2.jpg",
  comp_3:     "comp_3.jpg",
  comp_4:     "comp_4.jpg",
  corr_pre:   "corr_pre.jpg",
  corr_post:  "corr_post.jpg",
  voltaje:    "voltaje.jpg",
  scan_carro: "scan_carro.jpg",
  // Soldadura
  sold_sensor_antes: "sold_sensor_antes.jpg",
  sold_sensor_post:  "sold_sensor_post.jpg",
  sold_cabina_antes: "sold_cabina_antes.jpg",
  sold_cabina_post:  "sold_cabina_post.jpg",
};

const CALIDAD_SLOT_NAMES = {
  calidad_1: "calidad_1.jpg",
  calidad_2: "calidad_2.jpg",
  calidad_3: "calidad_3.jpg",
  calidad_4: "calidad_4.jpg",
};

// ─── upload functions ────────────────────────────────────────────────────────

/**
 * uploadOne — 1 foto a REGISTRO o CALIDAD (según slot)
 * Ruta R2: registro/{YYYY-MM}/{VIN}/{slot}.jpg
 *          calidad/{YYYY-MM}/{VIN}/{slot}.jpg
 * El mes es el de la carpeta del carro (carpetaDelVin_), no el del día.
 */
export async function r2UploadOne({ vin, dateStr, slot, b64, mimeType = "image/jpeg", email = "" }) {
  if (!vin || !slot || !b64) throw new Error("Faltan parámetros: vin, slot, b64");

  const isCalidad  = !!CALIDAD_SLOT_NAMES[slot];
  const isRegistro = !!SLOT_NAMES[slot];
  if (!isCalidad && !isRegistro) throw new Error(`Slot desconocido: ${slot}`);

  const month    = (await carpetaDelVin_(vin, dateStr)).mesDe(slot);
  const fileName = isCalidad ? CALIDAD_SLOT_NAMES[slot] : SLOT_NAMES[slot];
  const category = isCalidad ? "calidad" : "registro";
  const key      = `${category}/${month}/${vin}/${fileName}`;

  // Quién la subió viaja como metadato de la propia foto: el Registro de
  // Producción marca COMPRESIÓN y SCANNER a quien subió esas fotos, no a
  // quien tenga el rol que "suele" hacerlas.
  const quien = String(email || "").trim().toLowerCase();
  const { url, body } = await subir_(key, b64, mimeType, quien ? { "subido-por": quien } : undefined,
    isRegistro ? opcionesNormalizar(slot) : {});

  // Huella para hallar fotos repetidas (lib/fotos-huella.js). Si falla, la
  // foto ya está guardada: solo se pierde el aviso.
  let repetida = [];
  try {
    const huella = await huellaImagen(body);
    await registrarHuella_({ clave: key, vin, slot, huella, subidoPor: quien });
    olvidarCopias_(vin);
    repetida = (await fotosRepetidas_(vin))[key] || [];
    if (repetida.length) {
      console.log(`[R2] foto repetida ${key} (${quien || "?"}) = ${repetida.map(r => `${r.vin}/${r.slot}`).join(", ")}`);
    }
    // Las que se le parecen ya estaban: esta es la copia. Volver a subir la
    // casilla con una foto nueva la deja en null.
    await marcarCopia_(key, repetida[0]?.clave || null)
      .catch((e) => console.warn("[R2] copia_de:", e.message));
    // Si esta casilla reemplazó a otra foto, las que eran "copia" de la
    // anterior ya no se comparan con lo mismo.
    await recalcularCopiasDe_(key)
      .catch((e) => console.warn("[R2] recalcular copias:", e.message));
  } catch (e) {
    console.warn("[R2] huella:", e.message);
  }

  return {
    ok: true,
    vin,
    slot,
    folderKind: isCalidad ? "CALIDAD" : "REGISTRO",
    saved: { slot, key, url },
    preview: vistaPrevia_(key, Date.now()),
    repetida,
  };
}

/**
 * uploadFalla — N fotos + nota
 * Ruta R2: fallas/{YYYY-MM}/{VIN}/{batchId}/001.jpg, nota.txt
 */
export async function r2UploadFalla({ vin, dateStr, note, files = [] }) {
  if (!vin) throw new Error("Falta VIN");
  if (!files.length && !note) throw new Error("No hay fotos ni nota");

  const month = currentYYYYMM(dateStr);
  const bid   = batchId();
  const saved = [];

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f?.b64) continue;
    const idx = String(i + 1).padStart(3, "0");
    const key = `fallas/${month}/${vin}/${bid}/${idx}.jpg`;
    const url = await put(key, f.b64, f.mimeType || "image/jpeg");
    saved.push({ kind: "foto", key, url, index: i + 1 });
  }

  if (note) {
    const key = `fallas/${month}/${vin}/${bid}/nota.txt`;
    await getClient().send(new PutObjectCommand({
      Bucket: R2_BUCKET(),
      Key: key,
      Body: note,
      ContentType: "text/plain; charset=utf-8",
    }));
    saved.push({ kind: "nota", key });
  }

  return {
    ok: true,
    vin,
    batchId: bid,
    savedCount: saved.length,
    saved,
    fotoUrls: saved.filter(s => s.kind === "foto").map(s => s.url),
  };
}

/**
 * uploadCalidad — 3-4 fotos de calidad
 * Ruta R2: calidad/{YYYY-MM}/{VIN}/calidad_1.jpg, ...
 */
export async function r2UploadCalidad({ vin, dateStr, files = [] }) {
  if (!vin) throw new Error("Falta VIN");
  const valid = files.filter(x => x?.slot && CALIDAD_SLOT_NAMES[x.slot] && x.b64);
  if (valid.length < 3) throw new Error("Calidad requiere mínimo 3 fotos");

  const month = currentYYYYMM(dateStr);
  const saved = [];

  for (const f of valid) {
    const fileName = CALIDAD_SLOT_NAMES[f.slot];
    const key      = `calidad/${month}/${vin}/${fileName}`;
    const url      = await put(key, f.b64, f.mimeType || "image/jpeg");
    saved.push({ slot: f.slot, key, url });
  }

  return {
    ok: true,
    vin,
    savedCount: saved.length,
    saved,
  };
}

/**
 * uploadConformidad — foto + checklist JSON
 * Ruta R2: conformidad/{YYYY-MM}/{VIN}/{TIPO}/{batchId}.jpg
 *          conformidad/{YYYY-MM}/{VIN}/{TIPO}/{batchId}_acta.json
 */
export async function r2UploadConformidad({ tipo, vin, dateStr, tecnico, checklist, file }) {
  if (!vin || !file?.b64) throw new Error("Falta VIN o foto");

  const tipoKey = String(tipo || "CONF").trim().toUpperCase();
  if (!["TANQUE", "REDUCTOR"].includes(tipoKey)) throw new Error("Tipo inválido. Usa TANQUE o REDUCTOR");

  const checklist_ = checklist || {};
  if (!checklist_.revisadoConTiempo || !checklist_.responsablePerdida || !checklist_.todoConforme) {
    throw new Error("Debes marcar los 3 checks de conformidad");
  }

  const month  = currentYYYYMM(dateStr);
  const bid    = batchId();
  const keyImg = `conformidad/${month}/${vin}/${tipoKey}/${bid}.jpg`;

  const url = await put(keyImg, file.b64, file.mimeType || "image/jpeg");

  // Save acta JSON
  const keyAct = `conformidad/${month}/${vin}/${tipoKey}/${bid}_acta.json`;
  await getClient().send(new PutObjectCommand({
    Bucket: R2_BUCKET(),
    Key: keyAct,
    Body: JSON.stringify({ vin, tipo: tipoKey, tecnico, checklist: checklist_, dateStr, batchId: bid, createdAt: new Date().toISOString() }, null, 2),
    ContentType: "application/json",
  }));

  return {
    ok: true,
    vin,
    tipo: tipoKey,
    batchId: bid,
    photoId: keyImg,
    key: keyImg,
    url,
    fotoUrl: url,
    actaKey: keyAct,
  };
}

/**
 * uploadIncidencia — 1 foto de incidencia
 * Ruta R2: incidencias/{YYYY-MM}/{VIN}/{batchId}_{TIPO}.jpg
 * Devuelve `photoId = key` para guardar en Supabase como foto_file_id
 */
export async function r2UploadIncidencia({ vin, tipo, file }) {
  if (!file?.b64) throw new Error("Falta foto (b64)");

  const month   = currentYYYYMM();
  const bid     = batchId();
  const tipoKey = String(tipo || "INC").trim().toUpperCase();
  const vinKey  = String(vin || "SIN_VIN").trim().toUpperCase();
  const key     = `incidencias/${month}/${vinKey}/${bid}_${tipoKey}.jpg`;

  const url = await put(key, file.b64, file.mimeType || "image/jpeg");

  return {
    ok: true,
    vin: vinKey,
    tipo: tipoKey,
    batchId: bid,
    photoId: key,   // clave R2 — se guarda en supabase como foto_file_id
    key,
    url,
    photoUrl:      url,
    photoThumbUrl: url,
    photoImgUrl:   url,
  };
}

/**
 * getStatus — lista qué slots existen en R2 para un VIN
 * (equivalente al getStatus de Apps Script, sin crear nada)
 * Mira todas las carpetas de mes del carro: si una casilla está en dos, gana
 * la foto más nueva.
 */
export async function r2GetStatus({ vin, dateStr, detalle = false }) {
  if (!vin) throw new Error("Falta VIN");
  const carpeta = await carpetaDelVin_(vin, dateStr);
  const month   = carpeta.mesDe("");
  const client  = getClient();

  const listar = (cat) => Promise.all(carpeta.meses.map(mes =>
    client.send(new ListObjectsV2Command({ Bucket: R2_BUCKET(), Prefix: `${cat}/${mes}/${vin}/` }))
      .then(r => r.Contents || [])
      .catch(() => [])
  )).then(listas => listas.flat());

  const [regObjs, calObjs, falObjs] = await Promise.all([
    listar("registro"), listar("calidad"), listar("fallas"),
  ]);

  /** nombre de archivo → { key, ts } de su foto más nueva */
  const porNombre = (objs) => {
    const out = {};
    for (const obj of objs) {
      const nombre = obj.Key.split("/").pop();
      const ts = obj.LastModified?.getTime?.() || 0;
      if (!out[nombre] || ts > out[nombre].ts) out[nombre] = { key: obj.Key, ts };
    }
    return out;
  };

  // ── REGISTRO ─────────────────────────────────────────────────────────────
  const status   = {};
  const previews = {};
  Object.keys(SLOT_NAMES).forEach(s => { status[s] = false; });

  const regByName = porNombre(regObjs);
  for (const slot of Object.keys(SLOT_NAMES)) {
    const name = SLOT_NAMES[slot];
    if (regByName[name]) {
      status[slot] = true;
      previews[slot] = vistaPrevia_(regByName[name].key, regByName[name].ts);
    }
  }

  // ── CALIDAD ───────────────────────────────────────────────────────────────
  const calidadStatus   = {};
  const calidadPreviews = {};
  Object.keys(CALIDAD_SLOT_NAMES).forEach(s => { calidadStatus[s] = false; });

  const calByName = porNombre(calObjs);
  for (const slot of Object.keys(CALIDAD_SLOT_NAMES)) {
    const name = CALIDAD_SLOT_NAMES[slot];
    if (calByName[name]) {
      calidadStatus[slot] = true;
      calidadPreviews[slot] = vistaPrevia_(calByName[name].key, calByName[name].ts);
    }
  }

  // ── FALLAS ────────────────────────────────────────────────────────────────
  const fallaCount = falObjs.filter(o => o.Key.endsWith(".jpg")).length;

  const hasAny = Object.values(status).some(Boolean) || Object.values(calidadStatus).some(Boolean);

  // El visor de fotos (no el uploader) pide además quién subió cada una y
  // si se repite en otro lado.
  if (detalle) await agregarDetalle_(vin, [previews, calidadPreviews]);

  return {
    ok: true,
    vin,
    dateStr: dateStr || new Date().toISOString().substring(0, 10),
    monthYYYYMM: month,
    exists: {
      month:    hasAny,
      car:      hasAny,
      registro: Object.values(status).some(Boolean),
    },
    status,
    previews,
    calidad: {
      exists:   Object.values(calidadStatus).some(Boolean),
      status:   calidadStatus,
      previews: calidadPreviews,
    },
    fallas: {
      exists: fallaCount > 0,
      count:  fallaCount,
    },
  };
}

/**
 * agregarDetalle_ — a cada preview le pone `subidoPor` { email, nombre } y
 * `repetida` (ver fotosRepetidas_). El autor sale del metadato de la foto en
 * R2; las subidas antes de que existiera ese metadato quedan sin autor.
 */
async function agregarDetalle_(vin, grupos) {
  const client = getClient();
  const todas = grupos.flatMap(g => Object.values(g));
  if (!todas.length) return;

  const [, repetidas, usuarios] = await Promise.all([
    Promise.all(todas.map(async (p) => {
      try {
        const h = await client.send(new HeadObjectCommand({ Bucket: R2_BUCKET(), Key: p.key }));
        const email = h.Metadata?.["subido-por"];
        if (email) p.subidoPor = { email, nombre: "" };
      } catch { /* sin metadato */ }
    })),
    fotosRepetidas_(vin).catch((e) => { console.warn("[R2] repetidas:", e.message); return {}; }),
    supabaseGet_("usuarios").catch(() => []),
  ]);

  const nombrePorEmail = {};
  for (const u of usuarios || []) {
    if (u?.email) nombrePorEmail[String(u.email).trim().toLowerCase()] = u.nombre || "";
  }
  for (const p of todas) {
    if (p.subidoPor) p.subidoPor.nombre = nombrePorEmail[p.subidoPor.email] || "";
    p.repetida = repetidas[p.key] || [];
  }
}

/**
 * autoresRegistro — quién subió cada foto del registro de un VIN.
 * Mira los meses dados (un carro puede cruzar de mes) y gana el más nuevo.
 * Devuelve { slot: email } solo para las fotos que tienen autor guardado:
 * las subidas antes de que existiera el metadato no aparecen.
 */
export async function r2AutoresRegistro({ vin, meses = [], slots = [] }) {
  if (!vin || !slots.length) return {};
  const client = getClient();
  const autores = {};
  const carpeta = await carpetaDelVin_(vin);
  const unicos = [...new Set([...meses.filter(Boolean).map(m => currentYYYYMM(m)), ...carpeta.meses])];

  await Promise.all(slots.filter(s => SLOT_NAMES[s]).flatMap(slot =>
    unicos.map(async (mes) => {
      try {
        const h = await client.send(new HeadObjectCommand({
          Bucket: R2_BUCKET(),
          Key: `registro/${mes}/${vin}/${SLOT_NAMES[slot]}`,
        }));
        const quien = h.Metadata?.["subido-por"];
        if (!quien) return;
        const t = h.LastModified?.getTime?.() || 0;
        if (!autores[slot] || t > autores[slot].t) autores[slot] = { email: quien, t };
      } catch { /* no existe en ese mes */ }
    })
  ));

  return Object.fromEntries(Object.entries(autores).map(([s, a]) => [s, a.email]));
}

/**
 * deleteSlot — elimina una foto de R2 para un VIN/slot dado
 */
export async function r2DeleteSlot({ vin, dateStr, slot }) {
  if (!vin || !slot) throw new Error("Faltan parámetros: vin, slot");

  const isCalidad  = !!CALIDAD_SLOT_NAMES[slot];
  const isRegistro = !!SLOT_NAMES[slot];
  if (!isCalidad && !isRegistro) throw new Error(`Slot desconocido: ${slot}`);

  const month    = (await carpetaDelVin_(vin, dateStr)).mesDe(slot);
  const fileName = isCalidad ? CALIDAD_SLOT_NAMES[slot] : SLOT_NAMES[slot];
  const category = isCalidad ? "calidad" : "registro";
  const key      = `${category}/${month}/${vin}/${fileName}`;

  await getClient().send(new DeleteObjectCommand({
    Bucket: R2_BUCKET(),
    Key:    key,
  }));

  // Sin la foto, su huella no tiene que seguir contando (ver fotos-huella).
  await borrarHuella_(key).catch((e) => console.warn("[R2] borrar huella:", e.message));
  await recalcularCopiasDe_(key).catch((e) => console.warn("[R2] recalcular copias:", e.message));
  olvidarCopias_(vin);

  return { ok: true, vin, slot, deleted: key };
}

/**
 * uploadAvatar — sube la foto de perfil de un usuario
 * Ruta R2: avatares/{email_sanitizado}.jpg
 * Devuelve la URL pública para guardar en usuario.avatar_url
 */
export async function r2UploadAvatar({ email, b64, mimeType = "image/jpeg" }) {
  if (!email || !b64) throw new Error("Faltan parámetros: email, b64");

  const emailSanitized = String(email || "").toLowerCase().replace(/[^a-z0-9.+_-]/g, "_");
  const key = `avatares/${emailSanitized}.jpg`;

  const url = await put(key, b64, mimeType);

  return {
    ok: true,
    email,
    key,
    url,
    avatarUrl: url,
  };
}

// ─── JSON pequeños (colas) ──────────────────────────────────────────────────
// La cola de avisos a WhatsApp (routes/whatsapp.js) vive en R2 y no en
// Supabase: son pocos archivos, se borran al enviarse y no gastan la cuota
// de logs de la base. Un archivo = un aviso pendiente.

export async function r2GuardarJson_(key, obj) {
  await getClient().send(new PutObjectCommand({
    Bucket: R2_BUCKET(), Key: key,
    Body: JSON.stringify(obj),
    ContentType: "application/json; charset=utf-8",
  }));
}

/** Los JSON bajo el prefijo, del más viejo al más nuevo (por nombre). Máx 50. */
export async function r2ListarJson_(prefix, max = 50) {
  const client = getClient();
  const r = await client.send(new ListObjectsV2Command({ Bucket: R2_BUCKET(), Prefix: prefix, MaxKeys: 1000 }));
  const keys = (r.Contents || []).map(o => o.Key).filter(k => k.endsWith(".json")).sort().slice(0, max);
  const out = [];
  for (const key of keys) {
    try {
      const o = await client.send(new GetObjectCommand({ Bucket: R2_BUCKET(), Key: key }));
      out.push({ key, data: JSON.parse(await o.Body.transformToString()) });
    } catch (e) {
      console.warn("[R2] JSON ilegible", key, e.message);
    }
  }
  return out;
}

// ─── Binarios privados (capturas del robot SIMAX) ───────────────────────────
// No se arma URL pública: la app los pide al servidor (con rol) y el servidor
// los lee de aquí. La clave lleva un UUID para que no se pueda adivinar.

export async function r2GuardarBinario_(key, bytes, contentType) {
  await getClient().send(new PutObjectCommand({
    Bucket: R2_BUCKET(), Key: key,
    Body: bytes,
    ContentType: contentType,
    CacheControl: "private, no-store",
  }));
}

export async function r2LeerBinario_(key) {
  const o = await getClient().send(new GetObjectCommand({ Bucket: R2_BUCKET(), Key: key }));
  return { bytes: Buffer.from(await o.Body.transformToByteArray()), tipo: o.ContentType || "" };
}

export async function r2BorrarKey_(key) {
  await getClient().send(new DeleteObjectCommand({ Bucket: R2_BUCKET(), Key: key }));
}
