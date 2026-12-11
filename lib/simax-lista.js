// =========================
// lib/simax-lista.js
// La lista de VIN para el robot SIMAX (repo carlosq51/simax-robot): lo que
// se pega en Admin → Robot SIMAX. La usan el navegador (vista previa antes
// de enviar) y el servidor (valida lo que llega), así que no importa nada.
//
// El robot espera, por VIN, FECHA_ENTRADA y FECHA_SALIDA (entrada y salida
// de GLP). Aquí se aceptan las formas en que eso llega en la práctica:
//   · copiado de Excel (columnas separadas por tabulador), con o sin títulos
//   · CSV con ; o ,
//   · texto suelto: "VIN  01/12/2026 08:30  02/12/2026 17:10"
// y las fechas se dejan como dd/MM/yyyy HH:mm, que el robot lee sin dudas
// (Comun.ps1 → Get-Fecha).
// =========================

export const SIMAX_MAX_VIN = 3000;

const VIN_RE = /^[A-Z0-9]{17}$/;
const VIN_EN_TEXTO_RE = /\b[A-Z0-9]{17}\b/;
// d/m/aaaa o d-m-aaaa o d.m.aaaa, o aaaa-mm-dd; con hora opcional (y a. m./p. m.)
const FECHA_EN_TEXTO_RE = /(\d{4}-\d{1,2}-\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?\s*m\.?)?)?)/gi;

const norm_ = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const ALIAS = {
  vin: ["VIN", "BASTIDOR", "CHASIS", "SERIE"],
  fe: ["FECHAENTRADA", "FENTRADA", "ENTRADA", "FECHAINGRESO", "INGRESO", "INGRESOGLP", "ENTRADAGLP"],
  fs: ["FECHASALIDA", "FSALIDA", "SALIDA", "SALIDAGLP"],
};

const dos_ = (n) => String(n).padStart(2, "0");

function armar_(d, m, a, h = 0, mi = 0) {
  d = +d; m = +m; a = +a; h = +h; mi = +mi;
  if (!(a >= 2000 && a <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31 && h >= 0 && h <= 23 && mi >= 0 && mi <= 59)) return null;
  const f = new Date(Date.UTC(a, m - 1, d));
  if (f.getUTCMonth() !== m - 1) return null;   // 31/02 y parecidos
  return `${dos_(d)}/${dos_(m)}/${a} ${dos_(h)}:${dos_(mi)}`;
}

/**
 * Texto de fecha → "dd/MM/yyyy HH:mm", o null si no se entiende.
 * Día primero (como en Perú y en SIMAX). También el número de serie de
 * Excel (46357.354…) por si la celda se pegó sin formato.
 * @returns {{ valor: string|null, sinHora: boolean }}
 */
export function normalizarFechaSimax_(txt) {
  const s = String(txt ?? "").trim().replace(/\s+/g, " ");
  if (!s) return { valor: null, sinHora: false };

  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 36000 && n < 80000) {
      // Excel: días desde 1899-12-30; la fracción es la hora (redondeada al minuto)
      const ms = Math.round((n * 86400) / 60) * 60_000 + Date.UTC(1899, 11, 30);
      const f = new Date(ms);
      return {
        valor: armar_(f.getUTCDate(), f.getUTCMonth() + 1, f.getUTCFullYear(), f.getUTCHours(), f.getUTCMinutes()),
        sinHora: Number.isInteger(n),
      };
    }
  }

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/);
  if (m) return { valor: armar_(m[3], m[2], m[1], m[4] || 0, m[5] || 0), sinHora: m[4] == null };

  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*([ap])\.?\s*m\.?)?)?$/i);
  if (m) {
    let h = m[4] == null ? 0 : +m[4];
    const ap = (m[6] || "").toLowerCase();
    if (ap === "p" && h < 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
    return { valor: armar_(m[1], m[2], m[3], h, m[5] || 0), sinHora: m[4] == null };
  }
  return { valor: null, sinHora: false };
}

function separar_(linea, delim) {
  if (delim === "\t") return linea.split("\t");
  // CSV sencillo: respeta comillas ("01/12/2026, 08:30")
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (c === '"') { if (q && linea[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === delim && !q) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// ── 1. Texto pegado → cuadros ────────────────────────────────────────────
/**
 * Lo copiado de Excel / Google Sheets (columnas con tabulador), un CSV con ;
 * o , o texto suelto ("VIN 01/12/2026 08:30 02/12/2026 17:10") como tabla
 * de celdas. No interpreta nada: eso lo deciden las columnas elegidas.
 * @returns {string[][]}
 */
export function tablaDesdeTexto_(texto) {
  const lineas = String(texto ?? "").replace(/^﻿/, "").split(/\r?\n/);
  while (lineas.length && !lineas[lineas.length - 1].trim()) lineas.pop();
  const primera = lineas.find(l => l.trim()) || "";
  const delim = primera.includes("\t") ? "\t" : primera.includes(";") ? ";" : primera.split(",").length >= 3 ? "," : null;
  return lineas.map((l) => {
    if (delim) return separar_(l, delim).map(c => c.trim());
    const t = l.trim();
    if (!t) return [];
    // texto suelto: el VIN y las fechas en el orden en que aparecen
    const up = t.toUpperCase();
    const vin = (up.match(VIN_EN_TEXTO_RE) || [""])[0];
    if (!vin) return [t];
    const fechas = up.replace(vin, " ").match(FECHA_EN_TEXTO_RE) || [];
    return [vin, fechas[0] || "", fechas[1] || ""];
  });
}

// ── 2. Qué columna es qué ────────────────────────────────────────────────
function columnasDeTitulos_(celdas) {
  const n = celdas.map(norm_);
  const idx = (k) => n.findIndex(c => ALIAS[k].includes(c));
  const cols = { vin: idx("vin"), fe: idx("fe"), fs: idx("fs") };
  return cols.vin >= 0 ? cols : null;
}

const pareceFecha_ = (c) => /[/.-]/.test(c) && !!normalizarFechaSimax_(c).valor;
const pareceSerial_ = (c) => /^\d{5}(\.\d+)?$/.test(c) && !!normalizarFechaSimax_(c).valor;

/**
 * Propuesta de columnas para la tabla. Es solo la propuesta inicial que se
 * muestra en la cabecera de cada columna: quien pega la ve y la cambia.
 *   · si una fila tiene títulos (VIN, FECHA_ENTRADA…), por los títulos
 *   · si no, por COLUMNA (no por fila): la que más VIN tiene, y las dos
 *     primeras donde la mayoría de lo escrito son fechas (entrada, salida)
 * @returns {{ titulos: number, vin: number, fe: number, fs: number }}  -1 = ninguna
 */
export function sugerirColumnas_(tabla) {
  for (let i = 0; i < Math.min(tabla.length, 5); i++) {
    const t = columnasDeTitulos_(tabla[i] || []);
    if (t) return { titulos: i, ...t };
    if ((tabla[i] || []).some(c => VIN_RE.test(norm_(c)))) break;   // ya empezaron los datos
  }
  const ancho = Math.max(0, ...tabla.map(r => r.length));
  const cuenta = Array.from({ length: ancho }, () => ({ llenas: 0, vin: 0, fecha: 0, serial: 0 }));
  for (const r of tabla) {
    r.forEach((c, i) => {
      if (!c) return;
      const k = cuenta[i];
      k.llenas++;
      if (VIN_RE.test(norm_(c))) k.vin++;
      if (pareceFecha_(c)) k.fecha++;
      else if (pareceSerial_(c)) k.serial++;
    });
  }
  let vin = -1;
  cuenta.forEach((k, i) => { if (k.vin && (vin < 0 || k.vin > cuenta[vin].vin)) vin = i; });
  const mayoria = (k, campo) => k[campo] > 0 && k[campo] >= k.llenas / 2;
  let fechas = cuenta.map((k, i) => (i !== vin && mayoria(k, "fecha") ? i : -1)).filter(i => i >= 0);
  if (fechas.length < 2) {
    const seriales = cuenta.map((k, i) => (i !== vin && mayoria(k, "serial") ? i : -1)).filter(i => i >= 0);
    fechas = [...fechas, ...seriales].sort((a, b) => a - b);
  }
  return { titulos: -1, vin, fe: fechas[0] ?? -1, fs: fechas[1] ?? -1 };
}

// ── 3. Filas para el robot ───────────────────────────────────────────────
const aMin_ = (f) => { const m = String(f).match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]) / 60_000 : null; };
const deMin_ = (min) => { const d = new Date(min * 60_000); return armar_(d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCFullYear(), d.getUTCHours(), d.getUTCMinutes()); };
export function fmtMinSimax_(min) {
  if (min == null) return "";
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}

/**
 * La tabla con las columnas elegidas → lo que se manda. Cada fila dice cómo
 * quedó (`lineas`, una por fila de la tabla) para pintarla en los cuadros.
 *
 * Fecha que falta: con `completar`, si la fila tiene una de las dos, la otra
 * se calcula con la duración típica de ESTA lista (la mediana de salida −
 * entrada de las filas que tienen ambas). Queda marcada como calculada y se
 * puede corregir a mano. Sin ninguna de las dos, va vacía (ERROR FECHA).
 *
 * @returns {{ filas: {vin, fe, fs, linea, calc?: string[]}[], problemas, avisos,
 *   lineas: {estado: "ok"|"calc"|"warn"|"bad"|"vacia"|"titulos", msg, calc?: {fe?, fs?}}[], duracionMin: number|null }}
 */
export function filasDesdeTabla_(tabla, cols, { completar = true } = {}) {
  const lineas = tabla.map(() => ({ estado: "vacia", msg: "" }));
  const problemas = [], avisos = [];
  const pre = [];
  const vistos = new Map();
  const celda = (r, i) => (i >= 0 ? String(r[i] ?? "").trim() : "");

  tabla.forEach((r, idx) => {
    const linea = idx + 1;
    if (idx === cols.titulos) { lineas[idx] = { estado: "titulos", msg: "Títulos" }; return; }
    const vin = celda(r, cols.vin).toUpperCase().replace(/\s/g, "");
    if (!vin) return;                       // fila vacía o sin VIN: no cuenta
    const mal = (msg) => { problemas.push({ linea, vin, msg }); lineas[idx] = { estado: "bad", msg }; };
    if (!VIN_RE.test(vin)) return mal("VIN inválido (deben ser 17 letras y números)");
    if (vistos.has(vin)) {
      const msg = `Repetido (ya está en la línea ${vistos.get(vin)}): se envía una vez`;
      avisos.push({ linea, vin, msg }); lineas[idx] = { estado: "warn", msg };
      return;
    }
    vistos.set(vin, linea);
    const feTxt = celda(r, cols.fe), fsTxt = celda(r, cols.fs);
    const fe = normalizarFechaSimax_(feTxt), fs = normalizarFechaSimax_(fsTxt);
    if (feTxt && !fe.valor) return mal(`No entiendo la fecha de entrada "${feTxt}"`);
    if (fsTxt && !fs.valor) return mal(`No entiendo la fecha de salida "${fsTxt}"`);
    pre.push({ idx, linea, vin, fe: fe.valor || "", fs: fs.valor || "", sinHora: fe.sinHora || fs.sinHora });
  });

  // Duración típica de esta lista (mediana): sirve para la fecha que falta.
  const durs = pre.map(p => (p.fe && p.fs ? aMin_(p.fs) - aMin_(p.fe) : null)).filter(d => d != null && d > 0).sort((a, b) => a - b);
  const duracionMin = durs.length ? durs[Math.floor((durs.length - 1) / 2)] : null;

  const filas = [];
  for (const p of pre) {
    const f = { vin: p.vin, fe: p.fe, fs: p.fs, linea: p.linea };
    let estado = "ok", msg = "";
    if ((!p.fe || !p.fs) && (p.fe || p.fs) && completar && duracionMin != null) {
      if (!p.fe) { f.fe = deMin_(aMin_(p.fs) - duracionMin); f.calc = ["fe"]; msg = `Entrada calculada: salida − ${fmtMinSimax_(duracionMin)} (lo típico de esta lista)`; }
      else { f.fs = deMin_(aMin_(p.fe) + duracionMin); f.calc = ["fs"]; msg = `Salida calculada: entrada + ${fmtMinSimax_(duracionMin)} (lo típico de esta lista)`; }
      estado = "calc";
      lineas[p.idx] = { estado, msg, calc: { [f.calc[0]]: f[f.calc[0]] } };
    } else if (!p.fe || !p.fs) {
      estado = "warn"; msg = "Sin fecha de entrada o de salida: el robot lo dejará como ERROR FECHA";
    } else if (aMin_(p.fs) <= aMin_(p.fe)) {
      estado = "warn"; msg = "La salida es antes de la entrada: el robot correrá la salida";
    } else if (p.sinHora) {
      estado = "warn"; msg = "Fecha sin hora: se toma 00:00";
    }
    if (estado === "warn") { lineas[p.idx] = { estado, msg }; avisos.push({ linea: p.linea, vin: p.vin, msg }); }
    else if (estado === "calc") avisos.push({ linea: p.linea, vin: p.vin, msg, calc: true });
    else lineas[p.idx] = { estado: "ok", msg: "" };
    filas.push(f);
  }
  return { filas, problemas, avisos, lineas, duracionMin };
}

/**
 * Atajo: texto → filas con las columnas propuestas (lo usan las pruebas y
 * el servidor no; la pantalla usa los tres pasos para dejar elegir columnas).
 */
export function leerListaSimax_(texto, opciones) {
  const tabla = tablaDesdeTexto_(texto);
  const cols = sugerirColumnas_(tabla);
  return { ...filasDesdeTabla_(tabla, cols, opciones), conTitulos: cols.titulos >= 0, cols, tabla };
}


/**
 * Lo que valida el servidor antes de aceptar la lista (la app ya la
 * normalizó con leerListaSimax_; esto es la segunda barrera).
 * @returns {{ ok: true, lista: {vin, fe, fs}[] } | { ok: false, error: string }}
 */
export function validarListaSimax_(lista) {
  if (!Array.isArray(lista) || !lista.length) return { ok: false, error: "La lista está vacía." };
  if (lista.length > SIMAX_MAX_VIN) return { ok: false, error: `Como máximo ${SIMAX_MAX_VIN} VIN por envío.` };
  const FECHA = /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/;
  const vistos = new Set();
  const out = [];
  for (const [i, f] of lista.entries()) {
    const vin = String(f?.vin ?? "").toUpperCase().trim();
    const fe = String(f?.fe ?? "").trim(), fs = String(f?.fs ?? "").trim();
    if (!VIN_RE.test(vin)) return { ok: false, error: `Fila ${i + 1}: VIN inválido.` };
    if ((fe && !FECHA.test(fe)) || (fs && !FECHA.test(fs))) return { ok: false, error: `Fila ${i + 1} (${vin}): fecha con formato inválido.` };
    if (vistos.has(vin)) continue;
    vistos.add(vin);
    // calc: qué fecha se calculó en la app (queda en "Lista enviada"; el robot no la usa)
    const calc = Array.isArray(f?.calc) ? f.calc.filter(x => x === "fe" || x === "fs") : [];
    out.push(calc.length ? { vin, fe, fs, calc } : { vin, fe, fs });
  }
  return { ok: true, lista: out };
}

// ── Reporte ──────────────────────────────────────────────────────────────
// El robot manda las hojas de su Excel (ver Comun.ps1 → Write-ReporteJson).
// Estados por VIN (hoja Reporte) y por movimiento, agrupados por lo que
// significan para quien lee el reporte.

export const SIMAX_ESTADOS = {
  REGISTRADO:      { grupo: "ok",    txt: "Registrado" },
  OK:              { grupo: "ok",    txt: "Escrito" },
  COINCIDE:        { grupo: "ok",    txt: "Coincide" },
  "EN GRUPO":      { grupo: "info",  txt: "En grupo" },
  INCOMPLETO:      { grupo: "warn",  txt: "Incompleto" },
  PENDIENTE:       { grupo: "muted", txt: "Pendiente" },
  "NO ENCONTRADO": { grupo: "warn",  txt: "No encontrado" },
  FALTA:           { grupo: "warn",  txt: "Faltó" },
  "SIN VEHICULOS": { grupo: "muted", txt: "Sin vehículos" },
  "NO COINCIDE":   { grupo: "bad",   txt: "No coincide" },
  "ERROR FECHA":   { grupo: "bad",   txt: "Error de fecha" },
  "ERROR ROBOT":   { grupo: "bad",   txt: "Error del robot" },
  ERROR:           { grupo: "bad",   txt: "Error" },
  "NO VERIFICADO": { grupo: "bad",   txt: "No verificado" },
};

export function estadoSimax_(e) {
  const k = String(e ?? "").trim().toUpperCase();
  if (SIMAX_ESTADOS[k]) return { k, ...SIMAX_ESTADOS[k] };
  if (k.startsWith("OK")) return { k, grupo: "ok", txt: "Escrito" };
  return { k, grupo: "muted", txt: k ? k.charAt(0) + k.slice(1).toLowerCase() : "—" };
}

const nh_ = (s) => norm_(s);
export function hojaSimax_(reporte, nombre) {
  const n = nh_(nombre);
  return (reporte?.hojas || []).find(h => nh_(h.nombre) === n) || null;
}
export function colSimax_(hoja, ...nombres) {
  const hs = (hoja?.headers || []).map(nh_);
  for (const n of nombres) { const i = hs.indexOf(nh_(n)); if (i >= 0) return i; }
  return -1;
}

/** Cuentas del reporte para la lista de ejecuciones y las tarjetas de arriba. */
export function resumirReporteSimax_(reporte) {
  const rep = hojaSimax_(reporte, "Reporte");
  const porEstado = {};
  let total = 0;
  if (rep) {
    const ie = colSimax_(rep, "Estado");
    for (const r of rep.rows || []) {
      const k = estadoSimax_(r[ie]).k || "—";
      porEstado[k] = (porEstado[k] || 0) + 1;
      total++;
    }
  }
  const run = hojaSimax_(reporte, "Esta ejecucion");
  let escritos = 0, fallidos = 0;
  if (run) {
    const ie = colSimax_(run, "Estado", "Resultado");
    for (const r of run.rows || []) {
      const g = estadoSimax_(r[ie]);
      // Solo cuentan los movimientos guardados en SIMAX (OK…), no el análisis ni "EN GRUPO".
      if (g.k.startsWith("OK")) escritos++;
      else if (g.grupo === "bad" && (g.k === "ERROR" || g.k === "NO VERIFICADO")) fallidos++;
    }
  }
  const sum = (...ks) => ks.reduce((a, k) => a + (porEstado[k] || 0), 0);
  return {
    total,
    porEstado,
    registrados: sum("REGISTRADO"),
    incompletos: sum("INCOMPLETO"),
    pendientes: sum("PENDIENTE"),
    noRegistrados: sum("NO ENCONTRADO", "NO COINCIDE", "ERROR FECHA", "ERROR ROBOT"),
    escritos,
    fallidos,
  };
}

// ── Captura de pantalla del error ───────────────────────────────────────
// Cuando el robot se detiene por un error guarda una captura de la pantalla;
// el agente de la laptop la manda al terminar (JPG ~115 KB, en base64) para
// verla desde la app y entender el error sin estar frente a la laptop.
export const SIMAX_CAPTURA_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Valida la captura que manda la laptop: { nombre, tipo, base64 }.
 * Devuelve { nombre, tipo, base64, bytes } o null si no sirve (tipo raro,
 * base64 roto, vacía o más de 4 MB). No revisa el contenido: eso lo hace el
 * servidor con los primeros bytes (esCapturaSimax_).
 */
export function capturaSimax_(c) {
  if (!c || typeof c !== "object") return null;
  const tipo = String(c.tipo || "").toLowerCase().trim();
  if (tipo !== "image/jpeg" && tipo !== "image/png") return null;
  const b64 = String(c.base64 || "").replace(/\s+/g, "");
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const bytes = (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (bytes < 100 || bytes > SIMAX_CAPTURA_MAX_BYTES) return null;
  const nombre = String(c.nombre || "").replace(/[^\w.-]/g, "_").slice(0, 120) || "captura";
  return { nombre, tipo, base64: b64, bytes };
}

/** ¿Los primeros bytes son de un JPG o un PNG? (que no cuelen otra cosa como imagen) */
export function esCapturaSimax_(bytes, tipo) {
  const b = bytes || [];
  if (tipo === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (tipo === "image/png") return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  return false;
}
