import express from "express";
import compression from "compression";
import dotenv from "dotenv";
import { existsSync } from "fs";
import { resolve } from "path";
import webpush from "web-push";

import uploaderRouter from "./routes/uploader.js";
import pushRouter from "./routes/push.js";
import ramalRouter from "./routes/ramal.js";
import ramalesRouter from "./routes/ramales.js";
import incidenciasRouter from "./routes/incidencias.js";
import supervisorRouter from "./routes/supervisor.js";
import trabajoRouter from "./routes/trabajo.js";
import adminRouter, { scheduleAutoNormalize_ } from "./routes/admin.js";
import otsRouter from "./routes/ots.js";
import movilizadorRouter from "./routes/movilizador.js";
import tecnicoRouter from "./routes/tecnico.js";
import mlRouter, { scheduleAutoRetrain_, loadPairingModelFromSupabase_ } from "./routes/ml.js";
import vinsRouter from "./routes/vins.js";
import zonasRouter from "./routes/zonas.js";
import profileRouter from "./routes/profile.js";
import informesRouter from "./routes/informes.js";
import hojasCalidadRouter from "./routes/hojas-calidad.js";
import otCalidadRouter from "./routes/ot-calidad.js";
import calibracionRouter from "./routes/calibracion.js";
import simaxRouter from "./routes/simax.js";
import whatsappRouter from "./routes/whatsapp.js";
import whatsappProduccionRouter, { scheduleProduccionWsp_ } from "./routes/whatsapp-produccion.js";
import telefonosRouter from "./routes/telefonos.js";
import despachoRouter, { scheduleCierreJornada_, scheduleMotor_ } from "./routes/despacho.js";
import { tiemposEstandar_ } from "./lib/tiempos-estandar.js";
import invitadoRouter from "./routes/invitado.js";
import produccionRouter from "./routes/produccion.js";
import dbRouter from "./routes/db.js";
import { sseHandler_ } from "./lib/events.js";
import { iniciarRealtime_ } from "./lib/realtime.js";
import { scheduleHorariosPausa_ } from "./lib/pausa-masiva.js";

dotenv.config();

// ── Web Push (VAPID) ──────────────────────────────────────────────────────────
if (process.env.VAPID_SUBJECT && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY,
  );
} else {
  console.warn("[WebPush] VAPID keys not set — push notifications disabled. Add VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY to env.");
}

const app = express();
const PORT = process.env.PORT || 3000;

// gzip/brotli para respuestas JSON y estáticos — reduce ~70-85% el peso de
// los reportes grandes (supervisor/live) en redes móviles
app.use(compression());

app.use(express.json({ limit: "30mb" }));
app.use(express.urlencoded({ extended: true, limit: "30mb" }));

// Inyecta variables VITE_* como window.__ENV__ para que funcione sin Vite
app.get("/env-config.js", (_req, res) => {
  res.type("application/javascript");
  res.send(
    `window.__ENV__=${JSON.stringify({
      R2_PUBLIC_URL: process.env.R2_PUBLIC_URL || "",
    })};`
  );
});

// Serve Vite build output if available, otherwise fallback to source
const staticDir = existsSync("dist") ? "dist" : "public";

// Headers especiales para PWA (Service Worker + Manifest)
app.get(["/sw.js", "/sw-custom.js"], (_req, res, next) => {
  res.setHeader("Service-Worker-Allowed", "/");
  res.setHeader("Cache-Control", "no-cache");
  next();
});
app.use((_req, res, next) => {
  if (/^\/workbox-[^/]+\.js$/.test(_req.path)) {
    res.setHeader("Cache-Control", "no-cache");
  }
  if (_req.path === "/manifest.webmanifest") {
    res.setHeader("Content-Type", "application/manifest+json");
  }
  next();
});

app.use(express.static(staticDir, {
  setHeaders(res, path) {
    // Assets de Vite llevan hash en el nombre → cachear 1 año, inmutable.
    // index.html y sw*.js quedan fuera (sus rutas ya fuerzan no-cache arriba).
    if (/[\\/]assets[\\/]/.test(path)) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
  },
}));

// ── Rutas de la SPA con URL propia ────────────────────────────────────────────
// El inventario se abre en mi-dominio/inventario. Como la app es una sola
// página, cualquier ruta suya tiene que devolver el index.html; el cliente
// mira location.pathname y monta la vista que toca (public/app.js).
// El botón "Volver" de esa página apunta a "/", que ya sirve express.static.
// Express no distingue "/inventario" de "/inventario/": una sola ruta cubre
// las dos formas.
app.get(["/inventario", "/ramales", "/informe-taller"], (_req, res) => {
  res.sendFile(resolve(staticDir, "index.html"));
});

// ── Vista de invitado (PDI) ───────────────────────────────────────────────────
// Página suelta, fuera de la PWA: quien la abre no tiene cuenta ni la va a
// tener. Se sirve con su propio HTML para que no cargue la app entera ni pida
// sesión. La lógica del veredicto está en routes/invitado.js.
app.get("/invitado", (_req, res) => {
  res.sendFile(resolve(staticDir, "invitado.html"));
});

// ── Eventos en vivo (SSE) ─────────────────────────────────────────────────────
// Las vistas se suscriben aquí; cada mutación emite su topic (lib/events.js)
app.get("/api/events", sseHandler_);

// ── Route modules ─────────────────────────────────────────────────────────────
app.use(uploaderRouter);
app.use(pushRouter);
app.use(ramalRouter);
app.use(ramalesRouter);
app.use(incidenciasRouter);
app.use(supervisorRouter);
app.use(trabajoRouter);
app.use(adminRouter);
app.use(otsRouter);
app.use(informesRouter);
app.use(hojasCalidadRouter);
app.use(otCalidadRouter);
app.use(calibracionRouter);
app.use(simaxRouter);
app.use(whatsappRouter);
app.use(whatsappProduccionRouter);
app.use(telefonosRouter);
app.use(movilizadorRouter);
app.use(tecnicoRouter);
app.use(mlRouter);
app.use(vinsRouter);
app.use(zonasRouter);
app.use(profileRouter);
// Despacho: inerte mientras DESPACHO_MODO=OFF (los endpoints de escritura
// responden 503 y nada del flujo actual cambia). Ver supabase/historico/despacho.sql.
app.use(despachoRouter);
// Consulta pública de un VIN (PDI). Sin sesión: ver la cabecera del archivo.
app.use(invitadoRouter);
// Horas extra de la proyección del día (la proyección viaja en el LIVE).
app.use(produccionRouter);
// Lo que el navegador antes pedía directo a Supabase (inventario, CRUD de
// Admin, listas del técnico). Ver la cabecera de routes/db.js.
app.use(dbRouter);

// ── Start server ──────────────────────────────────────────────────────────────
app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Servidor corriendo en puerto ${PORT}`);
  console.log(`Ábrelo desde tu celular con: http://192.168.18.121:${PORT}`);
  // El disco de Render se borra en cada reinicio: el modelo se restaura de
  // Supabase ANTES de programar el reentrenamiento. Sin el await, el
  // programador miraba el disco vacío y reentrenaba ~8 000 carros en cada
  // arranque — en medio de una racha de caídas por memoria, lo peor posible.
  if (!existsSync("./pairing-model.json")) {
    await loadPairingModelFromSupabase_().catch(() => {});
  }
  scheduleAutoRetrain_();
  scheduleAutoNormalize_();
  scheduleHorariosPausa_(); // hora de comida: pausa y reanuda desde el servidor
  scheduleProduccionWsp_(); // mensaje de producción de cada corte al grupo de WhatsApp
  scheduleCierreJornada_(); // no-op mientras DESPACHO_MODO=OFF
  scheduleMotor_();         // idem: el motor no corre con el módulo apagado
  iniciarRealtime_();       // cambios de Apps Script → caches y pantallas (lib/realtime.js)
  // El tiempo normal de cada trabajo y técnico (lib/tiempos-estandar.js): se
  // calienta un minuto después del arranque para no competir con él.
  setTimeout(() => tiemposEstandar_().catch(() => {}), 60_000).unref?.();
});
