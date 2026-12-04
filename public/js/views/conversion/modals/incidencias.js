// =========================
// public/js/views/conversion/modals/incidencias.js
// Modal de incidencias (CALIDAD)
// - abre/cierra modal
// - autocomplete de técnicos (api/name-suggest)
// - guarda incidencia (api/incidencia)
// =========================

import {
  CORE, $, el_, ctx_, setOut, withLock, getJSON, postJSON, escapeHtml, getEmail
} from "../../../core/core.js";

import { createSuggest_ } from "../../../core/suggest.js";
import { comprimirImagen, ahorroLegible } from "../../../core/image-compress.js";
import { tomarFoto } from "../../../core/camara-app.js";

import {
  renderActivas_, renderFinalizados_, patchVisibleCards_,
  rebuildListsFromStore_, snapshotNotasActivas_, restoreNotasActivas_,
} from "../../../work/index.js";

// -----------------------------------------
// Estado local del modal
// -----------------------------------------
const INC = {
  open: false,
  itemKey: "",
  item: null,
  // foto incidencia (1 foto)
  photo: null, // { b64, mimeType, name, previewUrl }
  // técnico seleccionado real
  techSelected: null, // { userId, name, email, label }

  cache: { ts: 0, items: [] }, // cache local para fallback del autocomplete
};

const INC_TECH_CACHE_TTL = 10 * 60 * 1000; // 10 min

// -----------------------------------------
// Helpers UI
// -----------------------------------------

function incFotoInput() {
  return incEl("incFotoInput");
}

function incFotoPreview() {
  return incEl("incFotoPreview");
}

function incFotoPreviewWrap() {
  return incEl("incFotoPreviewWrap");
}

function incFotoCamInput() {
  return incEl("incFotoCam");
}

function incFotoFileInput() {
  return incEl("incFotoFile");
}

function clearIncFoto_() {
  INC.photo = null;

  const cam = incFotoCamInput();
  if (cam) cam.value = "";

  const fi = incFotoFileInput();
  if (fi) fi.value = "";

  const img = incFotoPreview();
  if (img) img.src = "";

  incFotoPreviewWrap()?.classList.add("hidden");
}

/**
 * imageFileToUploadPayload_ — deja la foto de la incidencia lista para subir.
 *
 * La compresión vive en core/image-compress.js. Aquí había una copia casi
 * idéntica a la del uploader, con la misma renuncia ante los HEIC del iPhone:
 * se subían crudos, 3-8 MB, y encima sin vista previa. Ahora se decodifican
 * como cualquier otra foto y el técnico ve lo que mandó.
 */
async function imageFileToUploadPayload_(file) {
  const foto = await comprimirImagen(file);
  const nombreBase = (file.name || "incidencia.jpg").replace(/\.[^.]+$/, "");

  return {
    mimeType: foto.mimeType,
    b64: foto.b64,
    // Solo se ofrece vista previa de lo que el navegador seguro puede pintar.
    // Un HEIC que no se pudo decodificar tampoco se va a poder mostrar.
    previewUrl: foto.comprimida ? `data:${foto.mimeType};base64,${foto.b64}` : null,
    name: foto.comprimida ? `${nombreBase}.jpg` : (file.name || "incidencia"),
    bytes: foto.bytes,
    bytesOriginales: foto.bytesOriginales,
    comprimida: foto.comprimida,
  };
}

async function onIncFotoChange_(e) {
  try {
    const file = e.target?.files?.[0];
    if (!file) {
      clearIncFoto_();
      return;
    }

    if (!String(file.type || "").startsWith("image/")) {
      incSetMsg("Solo se permiten imágenes.");
      clearIncFoto_();
      return;
    }

    // ✅ Validación de tamaño en iPhone
    const maxSizeMB = 50;
    const maxSizeBytes = maxSizeMB * 1024 * 1024;
    if (file.size > maxSizeBytes) {
      incSetMsg(`❌ Archivo muy grande (máx ${maxSizeMB}MB). Intenta con otra foto.`);
      clearIncFoto_();
      return;
    }

    incSetMsg("Procesando foto...");
    const payload = await imageFileToUploadPayload_(file);

    INC.photo = {
      b64: payload.b64,
      mimeType: payload.mimeType,
      name: payload.name,
      previewUrl: payload.previewUrl,
    };

    const img = incFotoPreview();
    const wrap = incFotoPreviewWrap();
    if (payload.previewUrl) {
      if (img) img.src = payload.previewUrl;
      wrap?.classList.remove("hidden");
    } else {
      // HEIC u otro sin preview: mostrar placeholder
      if (wrap) {
        wrap.classList.remove("hidden");
        wrap.innerHTML = `<div style="padding:12px;text-align:center;opacity:.7;">
          &#128247; ${escapeHtml(payload.name || "foto")}<br>
          <small>Vista previa no disponible en este dispositivo</small>
        </div>`;
      }
    }
    // Se deja a la vista lo que pesó al final. Sin esto la compresión es
    // invisible y el técnico no sabe si va a subir 100 KB o 4 MB por su plan.
    incSetMsg(`📷 ${ahorroLegible(payload)}`);
  } catch (err) {
    console.error("[INC foto] ERROR:", err);
    incSetMsg("❌ No se pudo procesar la foto. " + String(err?.message || ""));
    clearIncFoto_();
  }
}

function incEl(id) {
  return document.getElementById(id);
}

function incSetMsg(t) {
  const el = incEl("incMsg");
  if (el) el.textContent = String(t || "");
}

function incSetInfo(t) {
  const el = incEl("incInfo");
  if (el) el.textContent = String(t || "");
}

function incModal() {
  return incEl("incModal");
}

function incBtnSave() {
  return incEl("btnIncSave");
}

function incInputTech() {
  return incEl("incTechInput");
}

function incSelectHidden() {
  return incEl("incTech");
}

function incTitulo() {
  return incEl("incTitulo");
}

function incGravedadValue() {
  const checked = document.querySelector('input[name="incGravedad"]:checked');
  return checked ? checked.value : "";
}

function incGravedadReset_() {
  document.querySelectorAll('input[name="incGravedad"]').forEach(r => { r.checked = false; });
}

function incNota() {
  return incEl("incNota");
}

function resetIncForm_() {
  clearIncFoto_();
  INC.itemKey = "";
  INC.item = null;
  INC.techSelected = null;

  const ti = incInputTech();
  if (ti) ti.value = "";

  const sel = incSelectHidden();
  if (sel) sel.innerHTML = "";

  const titulo = incTitulo();
  if (titulo) titulo.value = "";
  incGravedadReset_();

  const nota = incNota();
  if (nota) nota.value = "";

  incSetMsg("");
  incSetInfo("");

  techSug_?.hide();
  incRefreshSaveBtn_();
}

function incRefreshSaveBtn_() {
  const btn = incBtnSave();
  if (!btn) return;

  const okTech = !!INC.techSelected?.userId || !!INC.techSelected?.email;
  const okTitulo = !!String(incTitulo()?.value || "").trim();
  const okGravedad = !!incGravedadValue();

  btn.disabled = !(okTech && okTitulo && okGravedad);
}

// -----------------------------------------
// Suggest técnicos — widget compartido (core/suggest.js)
// Particularidades de este modal: fallback al cache local pre-cargado
// y filas .nsItem (estilo propio del modal de incidencias).
// -----------------------------------------
let techSug_ = null;

function norm_(s) {
  return String(s || "").trim().toLowerCase();
}

function hay_(u) {
  return norm_([u.name, u.email, u.label].filter(Boolean).join(" "));
}

function setSelectedTech_(u) {
  INC.techSelected = u || null;

  const input = incInputTech();
  if (input) {
    input.value = u ? String(u.name || "").trim() : "";
  }

  // select oculto (por compatibilidad / debug / futuro)
  const sel = incSelectHidden();
  if (sel) {
    sel.innerHTML = "";
    if (u) {
      const opt = document.createElement("option");
      opt.value = String(u.userId || u.email || "");
      opt.textContent = String(u.name || "").trim();
      opt.selected = true;
      sel.appendChild(opt);
    }
  }

  techSug_?.hide();
  incRefreshSaveBtn_();
}

async function fetchTechSuggest_(q) {
  const qq = String(q || "").trim();
  if (!qq) return [];

  const j = await getJSON(`/api/name-suggest?q=${encodeURIComponent(qq)}&limit=12`);
  if (!j?.ok) return [];

  const items = Array.isArray(j.items) ? j.items : [];
  return items.map((x) => ({
    userId: String(x.userId || x.id || "").trim(),
    name: String(x.name || x.nombre || "").trim(),
    email: String(x.email || "").trim(),
    label: String(x.label || "").trim(),
  }));
}

/**
 * Los dos técnicos encargados del carro (MOTOR y TANQUERO de la tarjeta),
 * como fichas del padrón. Van primero en la lista: casi siempre la incidencia
 * es de uno de ellos y así no hay que escribir el nombre.
 */
function encargados_() {
  const it = INC.item || {};
  const out = [];
  for (const [rol, nombre] of [["MOTOR", it.motorNombre], ["TANQUERO", it.tanqueroNombre]]) {
    const n = norm_(nombre || "");
    if (!n) continue;
    const u = INC.cache.items.find((x) => norm_(x.name) === n);
    if (u && !out.some((o) => (o.email || o.userId) === (u.email || u.userId))) out.push({ ...u, encargado: rol });
  }
  return out;
}

function createTechSuggest_() {
  return createSuggest_({
    input: "incTechInput",
    box: "incTechSuggest",
    guard: () => INC.open,
    // min 0 + abrir en foco: al abrir el modal ya se ven los dos encargados.
    min: 0,
    abrirEnFoco: true,
    debounce: 180,
    limit: 12,
    async fetchFn(q) {
      const enc = encargados_();
      const qn = norm_(q);
      if (!qn) return enc;
      let items = await fetchTechSuggest_(q);
      if (!items.length && INC.cache.items.length) items = INC.cache.items.filter((u) => hay_(u).includes(qn));
      const clave = (u) => u.email || u.userId;
      const primero = enc.filter((u) => hay_(u).includes(qn));
      return [...primero, ...items.filter((u) => !primero.some((p) => clave(p) === clave(u)))].slice(0, 12);
    },
    renderItem(u, i, active) {
      const tag = u.encargado
        ? ` <span class="small" style="opacity:.75; font-weight:700;">· ${u.encargado === "MOTOR" ? "🔧 MOTOR" : "🛢️ TANQUERO"} de este carro</span>`
        : "";
      return `
        <div class="nsItem${active ? " active" : ""}" data-sug-idx="${i}" role="option" aria-selected="${active}">
          <div class="nsTitle">${escapeHtml(String(u.name || "").trim())}${tag}</div>
        </div>
      `;
    },
    onPick: setSelectedTech_,
  });
}

// -----------------------------------------
// Open / Close modal
// -----------------------------------------
function getItemFromKey_(k) {
  const c = ctx_();
  return c.itemsByKey.get(String(k || "")) || null;
}

function buildIncInfoText_(it) {
  const vin = String(it?.vin || "").trim().toUpperCase();
  const cid = String(it?.conversionId || "").trim();
  const l = Number(it?.inc_leve || 0);
  const m = Number(it?.inc_moderada || 0);
  const c = Number(it?.inc_critica || 0);

  return `VIN: ${vin || "-"} | OT: ${cid || "-"} | Acumulado → L:${l} M:${m} C:${c}`;
}

export async function openIncidenciaModalForKey_(itemKey) {
  if (CORE.state.currentModule !== "CALIDAD") return;

  const it = getItemFromKey_(itemKey);
  if (!it) {
    setOut({ ok: false, error: "No se encontró el trabajo para registrar incidencia." });
    return;
  }

  resetIncForm_();

  INC.itemKey = String(itemKey || "");
  INC.item = it;

  incSetInfo(buildIncInfoText_(it));
  incSetMsg("");

  const modal = incModal();
  if (modal) {
    modal.classList.add("show");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("modal-open"); // ✅ ADD
  }
  INC.open = true;

  // Pre-carga ligera de lista base para que el autocomplete responda rápido
  try {
    const now = Date.now();
    if (!INC.cache.items.length || (now - INC.cache.ts) > INC_TECH_CACHE_TTL) {
      const j = await getJSON(`/api/name-suggest?q=.&limit=120`);
      if (j?.ok) {
        INC.cache.items = (Array.isArray(j.items) ? j.items : []).map((x) => ({
          userId: String(x.userId || x.id || "").trim(),
          name: String(x.name || x.nombre || "").trim(),
          email: String(x.email || "").trim(),
          label: String(x.label || "").trim(),
        }));
        INC.cache.ts = now;
      }
    }
  } catch {}

  setTimeout(() => incInputTech()?.focus(), 0);
}

export async function closeIncidenciaModal_() {
  const modal = incModal();
  if (modal) {
    // ✅ evita warning aria-hidden + focus
    const active = document.activeElement;
    if (active && modal.contains(active)) active.blur();

    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
  }

  document.body.classList.remove("modal-open"); // ✅ ADD
  INC.open = false;
  resetIncForm_();
}

// -----------------------------------------
// Save incidencia
// -----------------------------------------
async function saveIncidencia_() {
  if (CORE.state.currentModule !== "CALIDAD") return;
  if (!INC.item) return;

  const email = String(getEmail?.() || "").trim().toLowerCase();
  if (!email) {
    incSetMsg("No hay email de sesión.");
    setOut({ ok: false, error: "No hay email de sesión." });
    return;
  }

  const titulo = String(incTitulo()?.value || "").trim();
  if (!titulo) {
    incSetMsg("Selecciona el tipo de incidencia.");
    return;
  }

  const gravedad = incGravedadValue().toUpperCase();
  if (!["LEVE", "MODERADA", "CRITICA"].includes(gravedad)) {
    incSetMsg("Selecciona el nivel (A, B o C).");
    return;
  }

  const tech = INC.techSelected;
  if (!tech || (!tech.userId && !tech.email)) {
    incSetMsg("Selecciona un técnico de la lista.");
    return;
  }

  const notaExtra = String(incNota()?.value || "").trim();
  const nota = notaExtra ? `${titulo}\n${notaExtra}` : titulo;

  const it = INC.item;
  const payload = {
    email,
    conversionId: String(it.conversionId || "").trim(),
    vin: String(it.vin || "").trim().toUpperCase(),
    rolTrabajo: "CALIDAD",

    tecnicoUserId: String(tech.userId || "").trim(),
    tecnicoEmail: String(tech.email || "").trim(),
    tecnicoNombre: String(tech.name || "").trim(),

    tipo: gravedad,
    nota,

        // ✅ foto opcional (1 por incidencia)
    foto: INC.photo
      ? {
          b64: INC.photo.b64,
          mimeType: INC.photo.mimeType,
          name: INC.photo.name,
        }
      : null,
  };

  let j;
  try {
    // ✅ sin postJSON_user, porque ya estás en withLock()
    j = await postJSON("/api/incidencia", payload);
    setOut(j);
  } catch (e) {
    console.error("[INC save] ERROR:", e);
    const errMsg = String(e?.message || e || "Error desconocido");
    incSetMsg(`❌ Error: ${errMsg}`);
    setOut({ ok: false, error: errMsg });
    return;
  }

  if (!j || typeof j !== "object") {
    incSetMsg("❌ Respuesta inválida del servidor.");
    setOut({ ok: false, error: "Respuesta inválida del servidor", raw: j });
    return;
  }

  if (!j.ok) {
    const msg = j.error || j.message || JSON.stringify(j);
    incSetMsg(`❌ ${msg}`);
    return;
  }

  // patch de contadores (igual que tu lógica)
  try {
    const c = ctx_();
    const maybeItem = j.item || j.data || j.row || null;

    if (maybeItem && (maybeItem.conversionId || maybeItem.vin)) {
      const current = c.itemsByKey.get(INC.itemKey);
      if (current) {
        const next = { ...current };

        if (maybeItem.inc_leve != null) next.inc_leve = Number(maybeItem.inc_leve || 0);
        else if (gravedad === "LEVE") next.inc_leve = Number(next.inc_leve || 0) + 1;

        if (maybeItem.inc_moderada != null) next.inc_moderada = Number(maybeItem.inc_moderada || 0);
        else if (gravedad === "MODERADA") next.inc_moderada = Number(next.inc_moderada || 0) + 1;

        if (maybeItem.inc_critica != null) next.inc_critica = Number(maybeItem.inc_critica || 0);
        else if (gravedad === "CRITICA") next.inc_critica = Number(next.inc_critica || 0) + 1;

        c.itemsByKey.set(INC.itemKey, next);

        const snap = snapshotNotasActivas_();
        rebuildListsFromStore_();
        renderActivas_();
        renderFinalizados_();
        restoreNotasActivas_(snap);
      }
    }
  } catch (e) {
    console.warn("[INC patch local] warning:", e);
  }

  incSetMsg("✅ Incidencia registrada.");
  setTimeout(() => {
    closeIncidenciaModal_().catch(() => {});
  }, 350);
}

// -----------------------------------------
// Bind once
// -----------------------------------------
export function initIncidenciasUI_() {
  const modal = incModal();
  if (!modal) return;
  if (modal.dataset.bound === "1") return;
  modal.dataset.bound = "1";

  // cerrar
  incEl("btnCloseInc")?.addEventListener("click", () => {
    closeIncidenciaModal_().catch(() => {});
  });

  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      closeIncidenciaModal_().catch(() => {});
    }
  });

  // técnico autocomplete (widget compartido de core/suggest.js)
  techSug_ = createTechSuggest_();
  techSug_.bind();
  // escribir después de elegir invalida la selección real
  incInputTech()?.addEventListener("input", () => {
    INC.techSelected = null;
    incRefreshSaveBtn_();
  });

    // foto
  // --------------------------
  // FOTO: 2 botones (cam / file) + 2 inputs hidden
  // --------------------------
  incEl("btnIncFotoCam")?.addEventListener("click", () => {
    incSetMsg("");
    tomarFoto({ titulo: "Foto de la incidencia", inputNativo: incFotoCamInput() })
      .then((f) => { if (f) onIncFotoChange_({ target: { files: [f] } }); })
      .catch(() => {});
  });

  incEl("btnIncFotoFile")?.addEventListener("click", () => {
    incSetMsg("");
    incFotoFileInput()?.click();
  });

  // cambios de archivos
  incFotoCamInput()?.addEventListener("change", onIncFotoChange_);
  incFotoFileInput()?.addEventListener("change", onIncFotoChange_);

  // quitar foto
  incEl("btnIncFotoClear")?.addEventListener("click", () => {
    clearIncFoto_();
    incSetMsg("");
  });

  // titulo / gravedad / nota
  incTitulo()?.addEventListener("change", () => {
    incSetMsg("");
    incRefreshSaveBtn_();
  });

  document.querySelectorAll('input[name="incGravedad"]').forEach(r => {
    r.addEventListener("change", () => {
      incSetMsg("");
      incRefreshSaveBtn_();
    });
  });

  incNota()?.addEventListener("input", () => {
    incSetMsg("");
  });

  // guardar
  incBtnSave()?.addEventListener("click", async () => {
    await withLock(async () => {
      await saveIncidencia_();
    }, "Guardando incidencia...");
  });

  // ESC
  document.addEventListener("keydown", (e) => {
    if (!INC.open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeIncidenciaModal_().catch(() => {});
    }
  });
}