// =========================
// lib/image-optimize.js
// Normalización/compresión de imágenes en el servidor (sharp; HEIC se rechaza, ver normalizeImage_)
//
// Red de seguridad universal para R2: el frontend ya comprime con canvas
// (800px, q0.55), pero hay huecos que inflan el bucket:
//   - HEIC/HEIF de iPhone se sube SIN comprimir (2-8 MB) y el navegador
//     ni siquiera puede mostrarlo después.
//   - Si el canvas falla por cualquier razón, se sube el original completo.
// Aquí TODO lo que entra a R2 se re-encoda a JPEG mozjpeg ≤800px q60.
// =========================

import sharp from "sharp";

// El servidor vive en 512 MB. La caché de libvips (hasta 50 MB por defecto)
// no sirve aquí —cada foto se procesa una sola vez— y solo sube el piso.
sharp.cache(false);

export const MAX_WIDTH = 800;
export const JPEG_QUALITY = 60;

/**
 * Casillas que se tienen que leer (VIN, manómetros): más resolución y más
 * calidad. Mismo criterio que SLOTS_NITIDOS de public/js/core/image-compress.js.
 * El celular ya las manda a 1200 px q0.75; aquí solo se evita achicarlas.
 */
export const SLOTS_NITIDOS = ["vin", "comp_1", "comp_2", "comp_3", "comp_4"];
export const OPCIONES_NITIDA = { maxLado: 1200, calidad: 80 };

/** Opciones de normalizeImage para una casilla de registro. */
export function opcionesNormalizar(slot) {
  return SLOTS_NITIDOS.includes(slot) ? { ...OPCIONES_NITIDA } : {};
}

/** Detecta HEIC/HEIF por magic bytes (ftypheic/heix/hevc/mif1...) */
export function isHeicBuffer_(buf) {
  if (!buf || buf.length < 12) return false;
  const ftyp = buf.toString("ascii", 4, 8);
  if (ftyp !== "ftyp") return false;
  const brand = buf.toString("ascii", 8, 12);
  return /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)/.test(brand);
}

/**
 * normalizeImage — re-encoda cualquier imagen a JPEG optimizado (≤800px, mozjpeg q60).
 * Nunca lanza: si algo falla devuelve el buffer original intacto.
 *
 * @param {Buffer} buffer
 * @param {string} mimeType hint del cliente (puede mentir)
 * @returns {Promise<{ buffer: Buffer, contentType: string, optimized: boolean }>}
 */
export function normalizeImage(buffer, mimeType = "image/jpeg", opts = {}) {
  // De una en una. Cuando el celular no logra comprimir sube el ORIGINAL
  // (10-20 MB) y el cliente reintenta: dos de esos a la vez no deben sumar su
  // memoria en un servidor de 512 MB.
  const turno = cola_.then(() => normalizeImage_(buffer, mimeType, opts));
  cola_ = turno.catch(() => {});
  return turno;
}

let cola_ = Promise.resolve();

async function normalizeImage_(buffer, mimeType, { maxLado = MAX_WIDTH, calidad = JPEG_QUALITY } = {}) {
  const original = { buffer, contentType: mimeType || "image/jpeg", optimized: false };
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return original;
    // No tocar contenido que no sea imagen (notas .txt, actas .json, etc.)
    if (mimeType && !/^image\//i.test(mimeType) && !isHeicBuffer_(buffer)) return original;

    // HEIC no se decodifica aquí. sharp precompilado no trae decoder HEIF y
    // heic-convert (JS puro) abre la foto a resolución completa en memoria: un
    // HEIC de 3,5 MB tumbó el servidor cuatro veces seguidas con el proceso en
    // 124 MB (2026-10-03). Quien sube decide qué hacer con él (ver r2-uploads).
    if (isHeicBuffer_(buffer) || /heic|heif/i.test(mimeType || "")) return original;

    const out = await sharp(buffer)
      .rotate() // respeta orientación EXIF antes de descartar metadata
      .resize({ width: maxLado, height: maxLado, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: calidad, mozjpeg: true })
      .toBuffer();

    // Si la re-compresión no ahorra nada y ya era JPEG, dejar el original.
    // (PNG siempre se convierte: el objetivo también es que se pueda VER.)
    const wasJpeg = /jpe?g/i.test(mimeType || "");
    if (wasJpeg && out.length >= buffer.length) return original;

    return { buffer: out, contentType: "image/jpeg", optimized: true };
  } catch (e) {
    console.warn("[image-optimize] fallo, subiendo original:", e?.message || e);
    return original;
  }
}

/**
 * huellaImagen — "huella visual" de 256 bits (dHash 16×16) para hallar fotos
 * repetidas. La foto se reduce a 17×16 en grises y cada bit dice si un píxel
 * es más claro que su vecino de la derecha. Recomprimir, cambiar el tamaño o
 * reenviar la misma foto por WhatsApp casi no mueve los bits; otra foto, aunque
 * sea del mismo manómetro, cambia decenas. Se comparan contando bits distintos
 * (ver glp_fotos_repetidas en supabase/migrations/008).
 *
 * @param {Buffer} buffer imagen ya normalizada (JPEG ≤800px)
 * @returns {Promise<string>} 256 caracteres "0"/"1", listo para bit(256)
 */
export async function huellaImagen(buffer) {
  const data = await sharp(buffer)
    .rotate()
    .grayscale()
    .resize(17, 16, { fit: "fill" })
    .raw()
    .toBuffer();
  let bits = "";
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      bits += data[y * 17 + x] > data[y * 17 + x + 1] ? "1" : "0";
    }
  }
  return bits;
}
