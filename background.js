import { HEAVY_KINDS, JOB_STATES, QUEUE_ALARM, SOURCE_STATES } from "./core/constants.js";
import { createJobRecord, JobStore, mergeJobObservations } from "./core/job-store.js";
import { normalizeObservations, registeredProviders } from "./providers/registry.js";
import { selectBestMedia } from "./core/source-selector.js";
import { extensionFor, sanitizePart } from "./core/url.js";
import "./skool-batch-worker.js";

const store = new JobStore();
const downloadOwners = new Map();
let queueRunner = null;
let activeHeavy = null;

async function ensureOffscreenDocument() {
  const path = "offscreen/offscreen.html";
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL(path)] });
    if (contexts.length) return;
  } else if (await chrome.offscreen.hasDocument()) {
    return;
  }
  await chrome.offscreen.createDocument({
    url: path,
    reasons: ["BLOBS"],
    justification: "Transmuxar HLS VOD autorizado y unir pistas sin recodificar."
  });
}

function jobFilename(job, source, proposed = "") {
  const extension = proposed.includes(".") ? proposed.split(".").pop() : extensionFor(source);
  const rawTitle = source.label && source.kind === "attachment" ? source.label : source.title || job.title;
  const title = sanitizePart(rawTitle, "Archivo").replace(new RegExp(`\\.${extension}$`, "i"), "");
  return `Course Media Engine/${sanitizePart(job.title, "Exportación")}/${title}.${extension}`;
}

function deriveJobState(job) {
  const sources = Object.values(job.sources || {});
  if (sources.some((source) => [SOURCE_STATES.QUEUED, SOURCE_STATES.PROCESSING, SOURCE_STATES.DOWNLOADING].includes(source.state))) return JOB_STATES.RUNNING;
  const attempted = sources.filter((source) => [SOURCE_STATES.COMPLETED, SOURCE_STATES.FAILED].includes(source.state));
  if (!attempted.length) return sources.some((source) => source.state === SOURCE_STATES.AVAILABLE) ? JOB_STATES.READY : JOB_STATES.SCANNING;
  if (attempted.every((source) => source.state === SOURCE_STATES.COMPLETED)) return JOB_STATES.COMPLETED;
  return attempted.some((source) => source.state === SOURCE_STATES.COMPLETED) || sources.some((source) => source.state === SOURCE_STATES.AVAILABLE)
    ? JOB_STATES.PARTIAL
    : JOB_STATES.FAILED;
}

async function updateSource(jobId, sourceId, patch) {
  return store.update(jobId, (job) => {
    const source = job.sources[sourceId];
    if (!source) return job;
    job.sources[sourceId] = { ...source, ...patch, updatedAt: new Date().toISOString() };
    job.state = deriveJobState(job);
    return job;
  });
}

async function createChromeDownload(job, source, options) {
  const id = await chrome.downloads.download({
    url: options.url,
    filename: jobFilename(job, source, options.filename),
    saveAs: false,
    conflictAction: "uniquify"
  });
  downloadOwners.set(id, { jobId: job.id, sourceId: source.id, blobUrl: options.blobUrl || null });
  await updateSource(job.id, source.id, { state: SOURCE_STATES.DOWNLOADING, downloadId: id, progress: 100, detail: "Chrome está guardando el archivo" });
  return id;
}

async function processSource(job, source) {
  const sourceWithAlternatives = {
    ...source,
    alternatives: Object.values(job.sources || {})
      .filter((candidate) => candidate.id !== source.id)
      .filter((candidate) => ["hls", "mp4", "webm", "mov", "audio"].includes(candidate.kind))
      .filter((candidate) => candidate.state !== SOURCE_STATES.REJECTED)
      .map((candidate) => ({
        url: candidate.url,
        kind: candidate.kind,
        audioHint: candidate.kind === "audio" || Boolean(candidate.audioHint),
        duration: candidate.duration,
        preview: candidate.preview
      }))
  };
  await updateSource(job.id, source.id, { state: SOURCE_STATES.PROCESSING, progress: 0, error: null });
  if (source.kind === "attachment") {
    await ensureOffscreenDocument();
    const response = await chrome.runtime.sendMessage({ type: "resource:resolve", resource: source });
    if (!response?.ok || !response.blobUrl) throw new Error(response?.error || "No se pudo resolver el archivo adjunto.");
    try {
      await createChromeDownload(job, source, { url: response.blobUrl, blobUrl: response.blobUrl, filename: response.filename });
    } catch (error) {
      chrome.runtime.sendMessage({ type: "media:release", blobUrl: response.blobUrl }).catch(() => {});
      throw error;
    }
    return;
  }
  if (!HEAVY_KINDS.has(source.kind)) {
    await createChromeDownload(job, source, { url: source.url, filename: `${sanitizePart(source.label || source.title)}.${extensionFor(source)}` });
    return;
  }

  activeHeavy = { jobId: job.id, sourceId: source.id };
  try {
    await ensureOffscreenDocument();
    const type = source.kind === "hls" ? "hls:process" : source.kind === "loom" ? "loom:process" : "direct-media:process";
    let response = await chrome.runtime.sendMessage({ type, source: sourceWithAlternatives });
    if ((!response?.ok || !response.blobUrl) && ["hls", "loom"].includes(source.kind)) {
      const fallbacks = [...sourceWithAlternatives.alternatives].sort((left, right) => {
        const priority = { mp4: 4, webm: 3, mov: 2, hls: 1 };
        return (priority[right.kind] || 0) - (priority[left.kind] || 0);
      });
      for (const fallback of fallbacks) {
        if (!["hls", "mp4", "webm", "mov"].includes(fallback.kind) || fallback.preview) continue;
        const fallbackType = fallback.kind === "hls" ? "hls:process" : "direct-media:process";
        const fallbackSource = {
          ...sourceWithAlternatives,
          ...fallback,
          alternatives: sourceWithAlternatives.alternatives.filter((candidate) => candidate.url !== fallback.url)
        };
        response = await chrome.runtime.sendMessage({ type: fallbackType, source: fallbackSource });
        if (response?.ok && response.blobUrl) break;
      }
    }
    if (!response?.ok || !response.blobUrl) throw new Error(response?.error || "No se pudo preparar el archivo multimedia.");
    await createChromeDownload(job, source, { url: response.blobUrl, blobUrl: response.blobUrl, filename: response.filename });
  } finally {
    activeHeavy = null;
  }
}

async function markFailure(jobId, sourceId, error) {
  await updateSource(jobId, sourceId, {
    state: SOURCE_STATES.FAILED,
    error: error?.message || String(error || "Error desconocido"),
    detail: "No se pudo completar",
    progress: 0
  });
}

async function runQueue() {
  if (queueRunner) return queueRunner;
  queueRunner = (async () => {
    const jobs = await store.readAll();
    const queued = Object.values(jobs).flatMap((job) => Object.values(job.sources || {})
      .filter((source) => source.state === SOURCE_STATES.QUEUED)
      .map((source) => ({ job, source })));

    const direct = queued.filter(({ source }) => !HEAVY_KINDS.has(source.kind)).slice(0, 3);
    await Promise.all(direct.map(({ job, source }) => processSource(job, source).catch((error) => markFailure(job.id, source.id, error))));

    const heavy = queued.find(({ source }) => HEAVY_KINDS.has(source.kind));
    if (heavy) await processSource(heavy.job, heavy.source).catch((error) => markFailure(heavy.job.id, heavy.source.id, error));
  })().finally(() => { queueRunner = null; });
  await queueRunner;

  const remaining = Object.values(await store.readAll()).some((job) => Object.values(job.sources || {}).some((source) => source.state === SOURCE_STATES.QUEUED));
  if (remaining) chrome.alarms.create(QUEUE_ALARM, { when: Date.now() + 500 });
}

async function createJob(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const job = createJobRecord({ tabId, title: tab.title, pageUrl: tab.url });
  await store.upsert(job);
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content/observer.js"] });
  return job;
}

async function recoverQueue() {
  await store.transact((jobs) => {
    for (const job of Object.values(jobs)) {
      for (const source of Object.values(job.sources || {})) {
        if (source.state === SOURCE_STATES.PROCESSING) source.state = SOURCE_STATES.QUEUED;
      }
      job.state = deriveJobState(job);
    }
    return jobs;
  });
  runQueue();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "engine:observations") {
    (async () => {
      if (sender.tab?.id === undefined) return { ok: false };
      const jobs = await store.readAll();
      const job = Object.values(jobs)
        .filter((item) => item.tabId === sender.tab.id)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      if (!job) return { ok: false, error: "No existe un trabajo activo para esta pestaña." };
      const normalized = normalizeObservations(message.observations);
      const merged = mergeJobObservations({ ...job, title: message.page?.title || job.title, pageUrl: message.page?.url || job.pageUrl, platform: message.page?.platform || job.platform }, sender.frameId || 0, normalized);
      await store.upsert(merged);
      return { ok: true, count: normalized.length };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "engine:create-job") {
    createJob(Number(message.tabId)).then((job) => sendResponse({ ok: true, job })).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "engine:list") {
    store.readAll().then((jobs) => sendResponse({ ok: true, jobs: Object.values(jobs), providers: registeredProviders() }));
    return true;
  }

  if (message?.type === "engine:queue-source") {
    updateSource(message.jobId, message.sourceId, { state: SOURCE_STATES.QUEUED, error: null, progress: 0 })
      .then((job) => { runQueue(); sendResponse({ ok: Boolean(job), job }); })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "engine:queue-best") {
    store.update(message.jobId, (job) => {
      const source = selectBestMedia(Object.values(job.sources || {}));
      if (!source) throw new Error("No hay una fuente multimedia compatible.");
      job.sources[source.id].state = SOURCE_STATES.QUEUED;
      job.state = JOB_STATES.RUNNING;
      return job;
    }).then((job) => { runQueue(); sendResponse({ ok: true, job }); }).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "engine:remove-job") {
    store.remove(message.jobId).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === "media:progress") {
    if (activeHeavy) updateSource(activeHeavy.jobId, activeHeavy.sourceId, { progress: Math.round(message.percentage || 0), detail: message.detail || "Procesando" });
    return;
  }
});

chrome.downloads.onChanged.addListener((delta) => {
  const owner = downloadOwners.get(delta.id);
  if (!owner || !delta.state) return;
  if (delta.state.current === "complete") {
    updateSource(owner.jobId, owner.sourceId, { state: SOURCE_STATES.COMPLETED, detail: "Archivo guardado", progress: 100 });
  } else if (delta.state.current === "interrupted") {
    markFailure(owner.jobId, owner.sourceId, new Error(delta.error?.current || "Chrome interrumpió la descarga."));
  } else {
    return;
  }
  downloadOwners.delete(delta.id);
  if (owner.blobUrl) chrome.runtime.sendMessage({ type: "media:release", blobUrl: owner.blobUrl }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === QUEUE_ALARM) runQueue(); });
chrome.runtime.onStartup.addListener(recoverQueue);
chrome.runtime.onInstalled.addListener(recoverQueue);
