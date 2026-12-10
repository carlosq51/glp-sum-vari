// =========================
// whatsapp/produccion.mjs
// Tercer canal del agente: el mensaje de producción de cada corte.
//
//   1. A cada hora de corte el servidor deja en su cola la tarjeta del corte
//      (HTML) y el texto (routes/whatsapp-produccion.js) y avisa por
//      /api/events (topic "whatsapp-prod").
//   2. Este canal la lee (GET /api/whatsapp/produccion/cola), abre el HTML con
//      Chrome sin ventana y saca la captura: esa es la imagen.
//   3. La manda al grupo que dice el aviso (Admin → Configuración → Mensaje de
//      producción), con el texto debajo, y avisa POST …/produccion/enviado.
//
// El grupo lo elige el Admin en la app, no este archivo: el número alternativo
// tiene que estar en ese grupo. Chrome (o Edge) es el mismo que usa la
// impresora; si está en otro sitio, GLP_CHROME con la ruta.
// =========================

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const VUELTA_MS = 2 * 60_000;
const CHROMES = [
  process.env.GLP_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].filter(Boolean);
const CHROME = CHROMES.find(p => existsSync(p));
const CARPETA = join(tmpdir(), "glp-wsp-produccion");

/**
 * `ctx`: { sock: () => socket de Baileys, log, app, email, buscarGrupo, espera, prueba }.
 * Devuelve { alConectar, alDesconectar, revisar }.
 */
export function canalProduccion(ctx) {
  const { log, espera } = ctx;
  const q_ = `email=${encodeURIComponent(ctx.email)}`;
  const grupos = new Map();          // nombre → id
  const yaEnviados = new Set();
  let conectado = false;
  let corriendo = false;
  let otraVez = false;
  let reloj = null;

  if (!CHROME) log("Producción: no encuentro Chrome ni Edge (GLP_CHROME). Las tarjetas saldrán solo como texto.");

  async function grupoId_(nombre) {
    if (grupos.has(nombre)) return grupos.get(nombre);
    const id = await ctx.buscarGrupo(nombre).catch(() => "");
    if (id) grupos.set(nombre, id);
    return id;
  }

  /** HTML → PNG con Chrome sin ventana. Devuelve el Buffer o null. */
  async function imagen_(it) {
    if (!CHROME || !it.html) return null;
    mkdirSync(CARPETA, { recursive: true });
    const html = join(CARPETA, `${it.id}.html`);
    const png = join(CARPETA, `${it.id}.png`);
    writeFileSync(html, it.html);
    rmSync(png, { force: true });
    await new Promise((resolve) => {
      const p = spawn(CHROME, [
        "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
        "--force-device-scale-factor=1",
        `--user-data-dir=${join(CARPETA, "perfil")}`,
        `--window-size=${it.ancho || 1080},${it.alto || 1350}`,
        `--screenshot=${png}`,
        pathToFileURL(html).href,
      ], { stdio: "ignore", windowsHide: true });
      const t = setTimeout(() => { try { p.kill(); } catch { /* ya terminó */ } }, 45_000);
      p.on("exit", () => { clearTimeout(t); resolve(); });
      p.on("error", () => { clearTimeout(t); resolve(); });
    });
    try { return readFileSync(png); }
    catch { return null; }
    finally { rmSync(html, { force: true }); rmSync(png, { force: true }); }
  }

  async function mandar_(it) {
    if (!yaEnviados.has(it.id)) {
      const gid = await grupoId_(it.grupo);
      if (!gid) throw new Error(`no encuentro el grupo "${it.grupo}" (¿está el número alternativo en él?)`);
      const foto = await imagen_(it);
      if (!foto) log(`Producción ${it.hora}: no salió la imagen, va solo el texto.`);
      if (ctx.prueba) {
        log(`PRUEBA · Producción ${it.fecha} ${it.hora} → "${it.grupo}" · ${foto ? `${foto.length} bytes` : "sin imagen"} · ${String(it.texto).replace(/\n/g, " | ")}`);
        yaEnviados.add(it.id);
        return;
      }
      await ctx.sock().sendMessage(gid, foto ? { image: foto, caption: it.texto } : { text: it.texto });
      yaEnviados.add(it.id);
      log(`Producción · enviado corte ${it.fecha} ${it.hora} a "${it.grupo}"`);
    }
    if (ctx.prueba) return;
    const r = await fetch(`${ctx.app}/api/whatsapp/produccion/enviado`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: ctx.email, id: it.id }),
    });
    if (!r.ok) log(`Producción ${it.hora}: salió al grupo pero no pude sacarlo de la cola (${r.status}). Reintento luego.`);
  }

  async function revisar() {
    if (!conectado) return;
    if (corriendo) { otraVez = true; return; }
    corriendo = true;
    try {
      do {
        otraVez = false;
        const r = await fetch(`${ctx.app}/api/whatsapp/produccion/cola?${q_}`);
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) throw new Error(j.error || `la cola respondió ${r.status}`);
        for (const it of j.items || []) {
          if (!conectado) break;
          try { await mandar_(it); }
          catch (err) { log(`Producción ${it.hora}: no se pudo mandar — ${err.message}`); }
          await espera(1_500);
        }
      } while (otraVez && conectado);
    } catch (err) {
      log("Producción: no pude leer la cola:", err.message);
    } finally {
      corriendo = false;
    }
  }

  return {
    alConectar() {
      conectado = true;
      grupos.clear();   // el número pudo entrar o salir de grupos
      clearInterval(reloj);
      reloj = setInterval(revisar, VUELTA_MS);
      revisar();
    },
    alDesconectar() {
      conectado = false;
      clearInterval(reloj);
    },
    revisar,
  };
}
