import { selectBestMedia, scoreSource } from "../core/source-selector.js";

const THEME_KEY = "courseMediaThemeV1";
const SELECTION_KEY = "courseMediaSelectionsV1";
const DOWNLOAD_MODE_KEY = "courseMediaDownloadModeV1";
const BUSY_STATES = new Set(["queued", "processing", "downloading"]);
const RESOURCE_KINDS = new Set(["attachment", "subtitle", "image"]);
const DOWNLOAD_MODE_HINTS = {
  all: "Videos, PDF de cada lección y recursos enlazados.",
  resources: "PDF, texto, imágenes y recursos enlazados; sin videos.",
  downloadable: "Solo archivos y páginas accesibles mediante enlaces; sin videos ni PDF generado."
};

const scanButton = document.querySelector("#scan");
const themeButton = document.querySelector("#theme-toggle");
const status = document.querySelector("#status");
const jobsRoot = document.querySelector("#jobs");
const downloadModeControl = document.querySelector("#download-mode");
const downloadModeHint = document.querySelector("#download-mode-hint");
const downloadModeInputs = [...document.querySelectorAll("input[name='download-mode']")];

let jobs = [];
let selections = {};
let batch = null;
let refreshTimer = null;

function setStatus(message, error = false) {
  status.textContent = message || "";
  status.classList.toggle("error", error);
}

function currentTheme() {
  return document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

function applyTheme(theme) {
  const normalized = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = normalized;
  themeButton.setAttribute("aria-label", normalized === "dark" ? "Usar tema claro" : "Usar tema oscuro");
  themeButton.title = normalized === "dark" ? "Usar tema claro" : "Usar tema oscuro";
}

async function initializeUiState() {
  const stored = await chrome.storage.local.get([THEME_KEY, SELECTION_KEY, DOWNLOAD_MODE_KEY]);
  applyTheme(stored[THEME_KEY] || currentTheme());
  selections = stored[SELECTION_KEY] || {};
  applyDownloadMode(stored[DOWNLOAD_MODE_KEY] || "all", false);
}

function normalizeDownloadMode(value) {
  return ["all", "resources", "downloadable"].includes(value) ? value : "all";
}

function selectedDownloadMode() {
  return normalizeDownloadMode(downloadModeInputs.find((input) => input.checked)?.value);
}

function applyDownloadMode(value, persist = true) {
  const mode = normalizeDownloadMode(value);
  for (const input of downloadModeInputs) input.checked = input.value === mode;
  downloadModeHint.textContent = DOWNLOAD_MODE_HINTS[mode];
  if (persist) chrome.storage.local.set({ [DOWNLOAD_MODE_KEY]: mode }).catch(() => {});
  return mode;
}

function isSkoolJob(job) {
  if (job?.platform === "skool") return true;
  try {
    return /(^|\.)skool\.com$/i.test(new URL(job?.pageUrl || "").hostname);
  } catch {
    return false;
  }
}

function batchDoneCount(value) {
  return (value?.lessons || []).filter((lesson) => ["completed", "failed", "skipped"].includes(lesson.state)).length;
}

async function sendSkoolMessage(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch (error) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(error?.message || ""))) throw error;
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["content/skool-course.js"] });
    return chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  }
}

async function startCourseDownload(job) {
  const mode = selectedDownloadMode();
  downloadModeControl.disabled = true;
  setStatus("Leyendo módulos y lecciones del curso…");
  try {
    const inventory = await sendSkoolMessage(job.tabId, { type: "course:inventory" });
    if (!inventory?.ok || !inventory.lessons?.length) {
      throw new Error(inventory?.error || "No se encontraron lecciones en el Classroom de Skool.");
    }
    const response = await chrome.runtime.sendMessage({
      type: "batch:start",
      tabId: job.tabId,
      inventory,
      options: { downloadMode: mode }
    });
    if (!response?.ok) throw new Error(response?.error || "No se pudo iniciar la descarga del curso.");
    batch = response.batch;
    setStatus(`Curso iniciado: ${inventory.lessons.length} lecciones en modo ${mode === "all" ? "Todo" : mode === "resources" ? "PDFs + recursos" : "Solo recursos"}.`);
    render();
  } catch (error) {
    setStatus(error?.message || "No se pudo leer el curso.", true);
  } finally {
    downloadModeControl.disabled = ["running", "cancelling"].includes(batch?.state);
  }
}

async function cancelCourseDownload() {
  const response = await chrome.runtime.sendMessage({ type: "batch:cancel" });
  if (response?.ok) {
    batch = response.batch;
    setStatus("Deteniendo el curso al terminar el elemento actual.");
    render();
  }
}

async function persistSelections() {
  await chrome.storage.local.set({ [SELECTION_KEY]: selections });
}

function isSelectable(source) {
  return !source?.rejection && !BUSY_STATES.has(source?.state);
}

function defaultSelection(job, sources) {
  const best = selectBestMedia(sources);
  const ids = new Set(best ? [best.id] : []);
  for (const source of sources) {
    if (RESOURCE_KINDS.has(source.kind) && isSelectable(source)) ids.add(source.id);
  }
  selections[job.id] = [...ids];
  persistSelections().catch(() => {});
  return ids;
}

function selectionFor(job, sources) {
  if (!Object.hasOwn(selections, job.id)) return defaultSelection(job, sources);
  const existing = new Set(selections[job.id] || []);
  const validIds = new Set(sources.map((source) => source.id));
  return new Set([...existing].filter((id) => validIds.has(id)));
}

async function setSelection(jobId, selectedIds) {
  selections = { ...selections, [jobId]: [...selectedIds] };
  await persistSelections();
  render();
}

function jobStateName(state) {
  return {
    scanning: "Buscando",
    ready: "Listo",
    running: "En curso",
    completed: "Completo",
    partial: "Parcial",
    failed: "Con errores"
  }[state] || state || "";
}

function warningText(source) {
  if (source.rejection?.message) return source.rejection.message;
  if (source.error) return source.error;
  return null;
}

function sourceMeta(source) {
  const parts = [];
  if (["hls", "mp4", "webm", "mov", "loom"].includes(source.kind)) {
    parts.push(source.height ? `${source.height}p` : "Mejor calidad disponible");
  } else if (source.kind === "attachment") {
    parts.push("Archivo descargable");
  } else if (source.kind === "subtitle") {
    parts.push("Subtítulos");
  } else if (source.kind === "image") {
    parts.push("Imagen de la lección");
  } else if (source.kind === "audio") {
    parts.push("Audio");
  }
  if (source.state === "completed") parts.push("Guardado");
  else if (BUSY_STATES.has(source.state)) parts.push(source.detail || "Preparando descarga");
  return parts.join(" · ");
}

function isMediaSource(source) {
  return ["hls", "mp4", "webm", "mov", "loom"].includes(source?.kind);
}

function displaySourcesForJob(sources) {
  const mediaCandidates = [];
  const resources = [];
  for (const source of sources) {
    if (!isMediaSource(source)) {
      if (source.kind !== "audio") resources.push(source);
      continue;
    }
    mediaCandidates.push(source);
  }

  const healthy = mediaCandidates.filter((source) => !source.rejection && source.state !== "failed");
  const bestMedia = selectBestMedia(healthy.length ? healthy : mediaCandidates) || mediaCandidates[0] || null;
  const media = bestMedia ? [bestMedia] : [];

  return [...media, ...resources].sort((left, right) => {
    if (isMediaSource(left) !== isMediaSource(right)) return isMediaSource(left) ? -1 : 1;
    return scoreSource(right) - scoreSource(left);
  });
}

function friendlySourceName(source, mediaIndex = 0, mediaCount = 1) {
  if (isMediaSource(source)) return mediaCount > 1 ? `Video ${mediaIndex + 1}` : "Video de la lección";
  return source.label || source.title || {
    attachment: "Material de la lección",
    subtitle: "Subtítulos",
    image: "Imagen de la lección"
  }[source.kind] || "Recurso descargable";
}

function iconMarkup(kind) {
  if (kind === "attachment") return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v5h5M10 13h5M10 17h5"/></svg>';
  if (kind === "subtitle") return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 11h3M7 15h5M14 11h3M14 15h3"/></svg>';
  if (kind === "image") return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m5 18 5-5 3 3 2-2 4 4"/></svg>';
  if (kind === "audio") return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>';
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="filled" d="m8 5 11 7-11 7z"/></svg>';
}

function downloadIconMarkup() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M4 20h16"/></svg>';
}

function moreIconMarkup() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>';
}

async function queueSources(job, sources) {
  const ready = sources.filter(isSelectable);
  if (!ready.length) {
    setStatus("Selecciona al menos una fuente disponible.", true);
    return;
  }

  try {
    const results = await Promise.all(ready.map((source) => chrome.runtime.sendMessage({
      type: "engine:queue-source",
      jobId: job.id,
      sourceId: source.id
    })));
    const failed = results.filter((result) => !result?.ok);
    if (failed.length === ready.length) throw new Error(failed[0]?.error || "No se pudo añadir la selección a la cola.");
    setStatus(`${ready.length - failed.length} elemento${ready.length - failed.length === 1 ? "" : "s"} añadido${ready.length - failed.length === 1 ? "" : "s"} a la cola.`, false);
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
}

function renderSource(job, source, index, selectedIds, mediaIndex, mediaCount) {
  const row = document.createElement("div");
  row.className = `source ${source.state || "available"}`;

  const number = document.createElement("span");
  number.className = "source-index";
  number.textContent = String(index + 1).padStart(2, "0");

  const icon = document.createElement("span");
  icon.className = `source-icon ${source.kind || "media"}`;
  icon.innerHTML = iconMarkup(source.kind);

  const body = document.createElement("div");
  body.className = "source-body";
  const name = document.createElement("div");
  name.className = "source-name";
  name.textContent = friendlySourceName(source, mediaIndex, mediaCount);
  const meta = document.createElement("div");
  meta.className = "source-meta";
  meta.textContent = sourceMeta(source);
  body.append(name, meta);

  const warning = warningText(source);
  if (warning) {
    const annotation = document.createElement("div");
    annotation.className = "source-warning";
    annotation.textContent = warning;
    body.append(annotation);
  }

  if (BUSY_STATES.has(source.state)) {
    const progress = document.createElement("div");
    progress.className = "progress";
    const bar = document.createElement("i");
    bar.style.width = `${Math.max(2, Math.min(100, Number(source.progress || 0)))}%`;
    progress.append(bar);
    row.append(progress);
  }

  const select = document.createElement("button");
  select.className = "source-select";
  select.type = "button";
  const selected = selectedIds.has(source.id);
  select.setAttribute("aria-pressed", String(selected));
  select.setAttribute("aria-label", `${selected ? "Quitar" : "Añadir"} ${name.textContent} ${selected ? "de" : "a"} la selección`);
  select.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
  select.disabled = !isSelectable(source);
  select.addEventListener("click", async () => {
    const next = new Set(selectionFor(job, Object.values(job.sources || {})));
    if (next.has(source.id)) next.delete(source.id);
    else next.add(source.id);
    await setSelection(job.id, next);
  });

  const action = document.createElement("button");
  action.className = "source-action";
  action.type = "button";
  action.title = `Descargar solo ${name.textContent}`;
  action.setAttribute("aria-label", `Descargar solo ${name.textContent}`);
  action.innerHTML = moreIconMarkup();
  action.disabled = !isSelectable(source);
  action.addEventListener("click", () => queueSources(job, [source]));

  row.append(number, icon, body, select, action);
  return row;
}

function renderJob(job, chapterIndex) {
  const section = document.createElement("section");
  section.className = "job";
  const allSources = Object.values(job.sources || {});
  const sources = displaySourcesForJob(allSources);
  const selectedIds = selectionFor(job, sources);
  const selectedSources = sources.filter((source) => selectedIds.has(source.id) && isSelectable(source));
  const queuedCount = sources.filter((source) => BUSY_STATES.has(source.state)).length;

  section.innerHTML = `
    <div class="job-head">
      <div>
        <div class="chapter-label"></div>
        <div class="job-title"></div>
        <div class="meta"></div>
      </div>
      <div class="job-tools">
        <span class="job-state"></span>
        <button class="remove-job" type="button" aria-label="Quitar trabajo" title="Quitar trabajo">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </div>
    <div class="job-progress"><span class="job-progress-text"></span><span class="job-progress-track"><i></i></span></div>
    <div class="course-batch" hidden>
      <div class="course-batch-copy">
        <strong>Curso completo</strong>
        <span class="course-batch-status">Recorre módulos y conserva sus carpetas.</span>
      </div>
      <div class="course-batch-progress" hidden><i></i></div>
      <button class="download-course" type="button"></button>
      <button class="cancel-course" type="button" hidden>Detener</button>
    </div>
    <div class="sources"></div>
    <div class="job-footer">
      <span class="quality"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>Mejor calidad</span>
      <span class="queue-count"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg><span></span></span>
      <button class="download-selection" type="button"></button>
    </div>`;

  section.querySelector(".chapter-label").textContent = `Capítulo ${String(chapterIndex + 1).padStart(2, "0")}`;
  section.querySelector(".job-title").textContent = job.title;
  section.querySelector(".meta").textContent = `${sources.length} fuente${sources.length === 1 ? "" : "s"} · ${selectedIds.size} seleccionada${selectedIds.size === 1 ? "" : "s"}`;
  section.querySelector(".job-state").textContent = jobStateName(job.state);
  section.querySelector(".job-progress-text").textContent = sources.length ? `${sources.length} / ${sources.length}` : "0 / —";
  section.querySelector(".job-progress-track i").style.width = sources.length ? "100%" : "0%";
  section.querySelector(".queue-count span").textContent = `Cola ${queuedCount}`;

  if (isSkoolJob(job)) {
    const batchPanel = section.querySelector(".course-batch");
    const courseButton = section.querySelector(".download-course");
    const cancelButton = section.querySelector(".cancel-course");
    const batchStatus = section.querySelector(".course-batch-status");
    const batchProgress = section.querySelector(".course-batch-progress");
    const belongsToJob = Number(batch?.tabId) === Number(job.tabId);
    const active = belongsToJob && ["running", "cancelling"].includes(batch?.state);
    batchPanel.hidden = false;
    courseButton.innerHTML = `${downloadIconMarkup()}<span>Descargar curso completo</span>`;
    courseButton.hidden = active;
    courseButton.addEventListener("click", () => startCourseDownload(job));
    cancelButton.hidden = !active;
    cancelButton.disabled = batch?.state === "cancelling";
    cancelButton.addEventListener("click", cancelCourseDownload);
    if (belongsToJob && batch?.lessons?.length) {
      const done = batchDoneCount(batch);
      const total = batch.lessons.length;
      const percent = Math.round(done / total * 100);
      const lesson = batch.lessons[Math.min(batch.currentIndex || 0, total - 1)];
      batchProgress.hidden = false;
      batchProgress.querySelector("i").style.width = `${percent}%`;
      batchStatus.textContent = active
        ? `${done}/${total} · ${lesson?.section || "Curso"} › ${lesson?.title || "Preparando"}`
        : batch.state === "completed"
          ? `Finalizado · ${batch.filesSaved || 0} archivos guardados`
          : `${done}/${total} lecciones procesadas`;
    }
  }

  section.querySelector(".remove-job").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "engine:remove-job", jobId: job.id });
    delete selections[job.id];
    await persistSelections();
    await refresh();
  });

  const sourceRoot = section.querySelector(".sources");
  const mediaCount = sources.filter(isMediaSource).length;
  let mediaIndex = 0;
  sources.forEach((source, index) => {
    sourceRoot.append(renderSource(job, source, index, selectedIds, mediaIndex, mediaCount));
    if (isMediaSource(source)) mediaIndex += 1;
  });
  if (!sources.length) {
    const waiting = document.createElement("div");
    waiting.className = "empty";
    waiting.innerHTML = "<p>Buscando fuentes… reproduce el video unos segundos si aún no aparece.</p>";
    sourceRoot.append(waiting);
  }

  const downloadButton = section.querySelector(".download-selection");
  downloadButton.innerHTML = `${downloadIconMarkup()}<span>Descargar selección</span>`;
  downloadButton.disabled = !selectedSources.length;
  downloadButton.title = selectedSources.length ? `Descargar ${selectedSources.length} elemento${selectedSources.length === 1 ? "" : "s"}` : "Selecciona una fuente";
  downloadButton.addEventListener("click", () => queueSources(job, selectedSources));
  return section;
}

function render() {
  jobsRoot.replaceChildren();
  if (!jobs.length) {
    jobsRoot.append(document.querySelector("#empty-template").content.cloneNode(true));
    return;
  }
  const ordered = [...jobs].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  ordered.forEach((job, index) => jobsRoot.append(renderJob(job, index)));
}

async function refresh() {
  const [response, batchResponse] = await Promise.all([
    chrome.runtime.sendMessage({ type: "engine:list" }).catch(() => null),
    chrome.runtime.sendMessage({ type: "batch:get" }).catch(() => null)
  ]);
  if (!response?.ok) return;
  jobs = response.jobs || [];
  batch = batchResponse?.ok ? batchResponse.batch : null;
  const batchActive = ["running", "cancelling"].includes(batch?.state);
  downloadModeControl.disabled = batchActive;
  if (batchActive) applyDownloadMode(batch.downloadMode || (batch.resourcesOnly ? "resources" : "all"), false);
  render();
}

themeButton.addEventListener("click", async () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  applyTheme(next);
  await chrome.storage.local.set({ [THEME_KEY]: next });
});

for (const input of downloadModeInputs) {
  input.addEventListener("change", () => {
    if (input.checked) applyDownloadMode(input.value);
  });
}

scanButton.addEventListener("click", async () => {
  scanButton.disabled = true;
  try {
    const windowTabs = await chrome.tabs.query({ currentWindow: true });
    const tab = windowTabs.find((item) => item.active && /^https?:/i.test(item.url || "")) ||
      windowTabs.filter((item) => /^https?:/i.test(item.url || "")).sort((a, b) => Number(b.lastAccessed || 0) - Number(a.lastAccessed || 0))[0];
    if (!tab?.id || !/^https?:/i.test(tab.url || "")) throw new Error("Abre una página web compatible antes de analizar.");
    const response = await chrome.runtime.sendMessage({ type: "engine:create-job", tabId: tab.id });
    if (!response?.ok) throw new Error(response?.error || "No se pudo iniciar el análisis.");
    setStatus("Analizando la pestaña. Reproduce el video unos segundos si la fuente tarda en aparecer.");
    await new Promise((resolve) => setTimeout(resolve, 350));
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    scanButton.disabled = false;
  }
});

await initializeUiState();
await refresh();
refreshTimer = setInterval(refresh, 1200);
addEventListener("unload", () => clearInterval(refreshTimer));
