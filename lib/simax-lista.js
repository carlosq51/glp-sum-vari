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

function columnasDeTitulos_(celdas) {
  const n = celdas.map(norm_);
  const idx = (k) => n.findIndex(c => ALIAS[k].includes(c));
  const cols = { vin: idx("vin"), fe: idx("fe"), fs: idx("fs") };
  return cols.vin >= 0 ? cols : null;
}

/**
 * Lee la lista pegada. No tira error: lo que no se entiende va a `problemas`
 * con su número de línea, para mostrarlo antes de enviar.
 * @returns {{ filas: {vin, fe, fs, linea}[], problemas: {linea, vin, msg}[], avisos: {linea, vin, msg}[], conTitulos: boolean }}
 */
export function leerListaSimax_(texto) {
  const lineas = String(texto ?? "").replace(/^﻿/, "").split(/\r?\n/);
  const filas = [], problemas = [], avisos = [];
  const vistos = new Map();
  const primera = lineas.find(l => l.trim()) || "";
  const delim = primera.includes("\t") ? "\t" : primera.includes(";") ? ";" : primera.split(",").length >= 3 ? "," : null;

  let cols = null;
  let conTitulos = false;
  lineas.forEach((crudo, i) => {
    const linea = i + 1;
    if (!crudo.trim()) return;
    const celdas = delim ? separar_(crudo, delim).map(c => c.trim()) : [crudo.trim()];

    if (!cols && !conTitulos) {
      const t = columnasDeTitulos_(celdas);
      if (t) { cols = t; conTitulos = true; return; }
    }

    let vin = "", feTxt = "", fsTxt = "";
    if (cols) {
      vin = celdas[cols.vin] ?? "";
      feTxt = cols.fe >= 0 ? celdas[cols.fe] ?? "" : "";
      fsTxt = cols.fs >= 0 ? celdas[cols.fs] ?? "" : "";
    } else if (celdas.length >= 2) {
      // Sin títulos: la columna con el VIN y, de las demás, las que son fechas (en
      // orden: entrada y salida). Las listas reales traen columnas extra en medio
      // (OT, número de pedido, empresa), así que no se asume que vayan pegadas al VIN.
      const iv = celdas.findIndex(c => VIN_RE.test(norm_(c)));
      const j = iv >= 0 ? iv : 0;
      vin = celdas[j];
      const otras = celdas.map((c, i) => ({ c, i })).filter(x => x.i !== j && x.c);
      // Primero las que tienen forma de fecha (01/12/2026, 2026-12-01 08:30); el
      // número de serie de Excel (46357.35) solo si no alcanza, para no confundir
      // un código de 5 cifras con una fecha.
      let fechas = otras.filter(x => /[/.-]/.test(x.c) && normalizarFechaSimax_(x.c).valor);
      if (fechas.length < 2) {
        const seriales = otras.filter(x => /^\d{5}(\.\d+)?$/.test(x.c) && normalizarFechaSimax_(x.c).valor);
        fechas = [...fechas, ...seriales].sort((a, b) => a.i - b.i);
      }
      feTxt = fechas[0]?.c || ""; fsTxt = fechas[1]?.c || "";
    } else {
      // texto suelto: el VIN y las fechas en el orden en que aparecen
      const t = crudo.toUpperCase();
      vin = (t.match(VIN_EN_TEXTO_RE) || [""])[0];
      const fechas = (vin ? t.replace(vin, " ") : t).match(FECHA_EN_TEXTO_RE) || [];
      feTxt = fechas[0] || ""; fsTxt = fechas[1] || "";
    }

    vin = String(vin || "").toUpperCase().replace(/\s/g, "");
    if (!vin) return;   // fila vacía de Excel
    if (!VIN_RE.test(vin)) { problemas.push({ linea, vin, msg: "VIN inválido (deben ser 17 letras y números)" }); return; }
    if (vistos.has(vin)) { avisos.push({ linea, vin, msg: `Repetido (ya está en la línea ${vistos.get(vin)}): se envía una vez` }); return; }
    vistos.set(vin, linea);

    const fe = normalizarFechaSimax_(feTxt), fs = normalizarFechaSimax_(fsTxt);
    if (feTxt && !fe.valor) problemas.push({ linea, vin, msg: `No entiendo la fecha de entrada "${feTxt}"` });
    if (fsTxt && !fs.valor) problemas.push({ linea, vin, msg: `No entiendo la fecha de salida "${fsTxt}"` });
    if ((feTxt && !fe.valor) || (fsTxt && !fs.valor)) return;
    if (!fe.valor || !fs.valor) avisos.push({ linea, vin, msg: "Sin fecha de entrada o de salida: el robot lo dejará como ERROR FECHA" });
    else if (fe.sinHora || fs.sinHora) avisos.push({ linea, vin, msg: "Fecha sin hora: se toma 00:00" });
    filas.push({ vin, fe: fe.valor || "", fs: fs.valor || "", linea });
  });

  return { filas, problemas, avisos, conTitulos };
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
    out.push({ vin, fe, fs });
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
