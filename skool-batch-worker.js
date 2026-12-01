const sourcesByTab = new Map();
const processedBlobByDownload = new Map();
const BATCH_KEY = "skoolCourseBatchV1";
const BATCH_ALARM = "skool-course-batch-resume";
let batchRunner = null;
let pendingCanvaDownload = null;

function canvaDownloadMatches(item, pending = pendingCanvaDownload) {
  if (!item || !pending) return false;
  const startedAt = Date.parse(item.startTime || "") || Date.now();
  if (startedAt + 2_000 < pending.startedAt) return false;
  const address = [item.url, item.finalUrl, item.referrer].filter(Boolean).join(" ");
  return /(?:^|\.)canva\.com(?:[/:]|$)/i.test(address) ||
    /\.pdf(?:$|[?#])/i.test(address) ||
    /\.pdf$/i.test(String(item.filename || "")) ||
    /application\/pdf/i.test(String(item.mime || ""));
}

chrome.downloads.onCreated.addListener((item) => {
  if (canvaDownloadMatches(item) && pendingCanvaDownload && !pendingCanvaDownload.downloadId) {
    pendingCanvaDownload.downloadId = item.id;
  }
});

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (!canvaDownloadMatches(item) || !pendingCanvaDownload) return;
  pendingCanvaDownload.downloadId = item.id;
  suggest({ filename: pendingCanvaDownload.filename, conflictAction: "uniquify" });
});

function isAllowedUrl(value) {
  if (typeof value !== "string") return false;

  try {
    const url = new URL(value);
    return url.protocol === "https:" && (
      url.hostname === "www.skool.com" ||
      url.hostname.endsWith(".skool.com") ||
      url.hostname === "video.skool.com" ||
      url.hostname.endsWith(".video.skool.com") ||
      url.hostname === "www.loom.com" ||
      url.hostname.endsWith(".loom.com") ||
      url.hostname.endsWith(".loomcdn.com") ||
      url.hostname.endsWith(".cloudfront.net")
    );
  } catch {
    return false;
  }
}

function sanitizeFilename(value) {
  const cleaned = String(value || "video-skool")
    .normalize("NFKD")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

  return cleaned || "video-skool";
}

function sanitizePathPart(value, fallback = "Sin nombre") {
  const cleaned = String(value || fallback)
    .normalize("NFKD")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/[. ]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return cleaned || fallback;
}

function extensionFor(source) {
  if (source.kind === "mp4") return ".mp4";
  if (source.kind === "webm") return ".webm";
  if (source.kind === "mov") return ".mov";
  return ".mp4";
}

async function createChromeDownload(options) {
  let requestedFilename = options.filename;

  async function confirmCreated(downloadId) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [created] = await chrome.downloads.search({ id: downloadId });
      if (created) return created;
      await delay(100);
    }
    return null;
  }

  try {
    const downloadId = await chrome.downloads.download(options);
    const created = await confirmCreated(downloadId);
    if (!created) throw new Error("Chrome no creó el registro de descarga.");
    return { downloadId, filename: requestedFilename, fallback: false };
  } catch (firstError) {
    if (!requestedFilename?.includes("/")) throw firstError;
    const flatFilename = requestedFilename.replace(/\s*\/\s*/g, " - ").slice(-220);
    const downloadId = await chrome.downloads.download({ ...options, filename: flatFilename });
    const created = await confirmCreated(downloadId);
    if (!created) throw new Error("Chrome no creó la descarga ni siquiera con un nombre plano.");
    return { downloadId, filename: flatFilename, fallback: true };
  }
}

function titleScore(value) {
  const title = String(value || "").trim();
  if (!title) return 0;
  if (/^(video de skool|skool|classroom|untitled|video)$/i.test(title)) return 1;
  return Math.min(100, 10 + title.length);
}

function hlsScore(source) {
  const url = String(source.url || "").toLowerCase();
  let score = 0;
  if (/(master|manifest|multivariant)/.test(url)) score += 100;
  if (/(index|playlist)/.test(url)) score += 30;
  try {
    const path = new URL(source.url).pathname;
    if (/^\/[A-Za-z0-9_-]+\.m3u8$/.test(path)) score += 80;
  } catch {}
  if (/\/(chunk|segment|frag)/.test(url)) score -= 100;
  return score;
}

function directScore(source) {
  const path = (() => {
    try { return new URL(source.url).pathname.toLowerCase(); } catch { return ""; }
  })();
  let score = (source.width || 0) * (source.height || 0);
  if (source.kind === "mp4") score += 30_000_000;
  if (source.kind === "mov") score += 10_000_000;
  if ((source.duration || 0) > 10) score += 10_000_000;
  if ((source.duration || 0) > 60) score += 20_000_000;
  if (source.preview || (source.duration > 0 && source.duration < 8)) score -= 50_000_000;
  if (/(?:^|[\/_.-])(audio|opus|sound)(?:[\/_.-]|$)/.test(path)) score -= 40_000_000;
  if (/(?:^|[\/_.-])(video|screen|recording)(?:[\/_.-]|$)/.test(path)) score += 2_000_000;
  return score;
}

let creatingOffscreenDocument = null;

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL("offscreen/offscreen.html");

  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl]
    });
    if (contexts.length > 0) return;
  } else if (await chrome.offscreen.hasDocument()) {
    return;
  }

  if (!creatingOffscreenDocument) {
    creatingOffscreenDocument = chrome.offscreen.createDocument({
      url: "offscreen/offscreen.html",
      reasons: ["BLOBS"],
      justification: "Procesar localmente medios, PDF y recursos autorizados para crear archivos descargables."
    }).finally(() => {
      creatingOffscreenDocument = null;
    });
  }

  await creatingOffscreenDocument;
}

function mergeSources(tabId, incoming, frameId = 0) {
  const current = sourcesByTab.get(tabId) || new Map();

  for (const source of incoming || []) {
    if (!source || !isAllowedUrl(source.url)) continue;

    const previous = current.get(source.url) || {};
    const incomingTitle = String(source.title || "Video de Skool");
    const previousTitle = String(previous.title || "");
    const incomingTitleScore = titleScore(incomingTitle) + (frameId === 0 ? 20 : 0);
    const previousTitleScore = Number(previous.titleScore) || titleScore(previousTitle);

    current.set(source.url, {
      url: source.url,
      kind: source.kind || "media",
      label: source.label || "Fuente de video",
      direct: Boolean(source.direct),
      width: Math.max(Number(source.width) || 0, Number(previous.width) || 0),
      height: Math.max(Number(source.height) || 0, Number(previous.height) || 0),
      duration: Math.max(Number(source.duration) || 0, Number(previous.duration) || 0),
      preview: Boolean(source.preview || previous.preview),
      audioHint: Boolean(source.audioHint || previous.audioHint),
      loomVideoIds: [...new Set([
        ...(Array.isArray(previous.loomVideoIds) ? previous.loomVideoIds : []),
        ...(Array.isArray(source.loomVideoIds) ? source.loomVideoIds : [])
      ])],
      pageUrl: source.pageUrl || previous.pageUrl || "https://www.skool.com/",
      title: incomingTitleScore >= previousTitleScore ? incomingTitle : previousTitle,
      titleScore: Math.max(incomingTitleScore, previousTitleScore)
    });
  }

  sourcesByTab.set(tabId, current);
}

function chooseSingleSource(items) {
  if (!items.length) return [];

  const bestTitleSource = [...items].sort((a, b) => (b.titleScore || 0) - (a.titleScore || 0))[0];
  const title = bestTitleSource?.title || "Video de Skool";
  const hlsItems = items.filter((item) => item.kind === "hls").sort((a, b) => hlsScore(b) - hlsScore(a));

  if (hlsItems.length) {
    const primary = hlsItems[0];
    const auxiliaryItems = [
      ...hlsItems.slice(1),
      ...items.filter((item) => item.kind === "audio" || item.direct)
    ].filter((item, index, array) =>
      item.url !== primary.url && array.findIndex((candidate) => candidate.url === item.url) === index
    ).slice(0, 12);
    return [{
      ...primary,
      label: title,
      title,
      alternatives: auxiliaryItems.map((item) => ({
        url: item.url,
        kind: item.kind,
        audioHint: item.audioHint,
        width: item.width,
        height: item.height,
        duration: item.duration,
        preview: item.preview,
        loomVideoIds: item.loomVideoIds,
        pageUrl: item.pageUrl
      })),
      candidateCount: hlsItems.length
    }];
  }

  const directItems = items.filter((item) => item.direct).sort((a, b) => directScore(b) - directScore(a));
  if (directItems.length) {
    const primary = directItems[0];
    return [{
      ...primary,
      label: title,
      title,
      alternatives: directItems.slice(1, 12).map((item) => ({
        url: item.url,
        kind: item.kind,
        width: item.width,
        height: item.height,
        duration: item.duration,
        preview: item.preview,
        loomVideoIds: item.loomVideoIds,
        pageUrl: item.pageUrl
      })),
      candidateCount: directItems.length
    }];
  }

  const loomItem = items.find((item) => item.kind === "loom");
  if (loomItem) return [{ ...loomItem, label: title, title }];

  const dashItem = items.find((item) => item.kind === "dash");
  return dashItem ? [{ ...dashItem, label: title, title }] : [];
}

async function startSourceDownload(source, options = {}) {
  if (!source || !isAllowedUrl(source.url)) {
    throw new Error("Esta fuente no es un archivo de video directo.");
  }

  const saveAs = options.saveAs !== false;
  if (["hls", "webm", "loom"].includes(source.kind)) {
    const processType = source.kind === "hls"
      ? "hls:process"
      : source.kind === "loom"
        ? "loom:process"
        : "direct-webm:process";
    await ensureOffscreenDocument();
    const response = await chrome.runtime.sendMessage({ type: processType, source });
    if (!response?.ok || !response.blobUrl) {
      throw new Error(response?.error || "No se pudo preparar el archivo MP4.");
    }
    try {
      const filename = options.filename || response.filename;
      const created = await createChromeDownload({
        url: response.blobUrl,
        filename,
        saveAs,
        conflictAction: "uniquify"
      });
      processedBlobByDownload.set(created.downloadId, response.blobUrl);
      return {
        ok: true,
        downloadId: created.downloadId,
        filename: created.filename,
        warning: created.fallback
          ? "Chrome rechazó las subcarpetas; se guardó con un nombre plano."
          : response.warning || null
      };
    } catch (error) {
      chrome.runtime.sendMessage({ type: "media:release", blobUrl: response.blobUrl }).catch(() => {});
      throw error;
    }
  }

  if (!source.direct) throw new Error("Esta fuente segmentada todavía no es compatible.");
  const filename = options.filename || (sanitizeFilename(source.title) + extensionFor(source));
  const created = await createChromeDownload({
    url: source.url,
    filename,
    saveAs,
    conflictAction: "uniquify"
  });
  return {
    ok: true,
    downloadId: created.downloadId,
    filename: created.filename,
    warning: created.fallback ? "Chrome rechazó las subcarpetas; se guardó con un nombre plano." : null
  };
}

async function readBatch() {
  const stored = await chrome.storage.local.get(BATCH_KEY);
  return stored[BATCH_KEY] || null;
}

async function writeBatch(batch) {
  batch.updatedAt = new Date().toISOString();
  await chrome.storage.local.set({ [BATCH_KEY]: batch });
  if (["running", "cancelling"].includes(batch.state)) {
    chrome.alarms.create(BATCH_ALARM, { periodInMinutes: 0.5 });
  } else {
    chrome.alarms.clear(BATCH_ALARM);
  }
  chrome.runtime.sendMessage({ type: "batch:changed", batch }).catch(() => {});
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForTabComplete(tabId, timeoutMs = 35_000) {
  const current = await chrome.tabs.get(tabId).catch(() => null);
  if (current?.status === "complete") return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("La lección tardó demasiado en cargar."));
    }, timeoutMs);
    function listener(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function navigateToLesson(tabId, url) {
  sourcesByTab.delete(tabId);
  await chrome.tabs.sendMessage(tabId, { type: "sources:clear" }, { frameId: 0 }).catch(() => null);
  const tab = await chrome.tabs.get(tabId);
  if (tab.url === url) {
    await chrome.tabs.reload(tabId);
  } else {
    await chrome.tabs.update(tabId, { url, active: true });
  }
  await waitForTabComplete(tabId);
  await delay(900);
}

async function detectLessonSource(tabId) {
  for (let attempt = 0; attempt < 18; attempt += 1) {
    const activation = await chrome.tabs.sendMessage(
      tabId,
      { type: "lesson:activate-media" },
      { frameId: 0 }
    ).catch(() => null);
    await delay(attempt < 3 ? 700 : 1_100);
    const items = Array.from(sourcesByTab.get(tabId)?.values() || []);
    const source = chooseSingleSource(items)[0];
    if (source && (source.direct || ["hls", "webm", "loom"].includes(source.kind))) return source;
    if (attempt >= 3 && activation?.hasMediaCandidate === false) return null;
  }
  return null;
}

async function waitForDownload(downloadId, timeoutMs = 30 * 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (!item) throw new Error("Chrome perdió el registro de la descarga.");
    if (item.state === "complete") return item;
    if (item.state === "interrupted") throw new Error(item.error || "La descarga fue interrumpida.");
    await delay(1_000);
  }
  throw new Error("La descarga superó el tiempo máximo de espera.");
}

function batchFilename(batch, lesson) {
  const root = sanitizePathPart(batch.courseTitle, "Curso de Skool");
  const sectionNumber = String(Number(lesson.sectionOrder) || 1).padStart(2, "0");
  const lessonNumber = String(Number(lesson.sectionIndex) || Number(lesson.index) || 1).padStart(2, "0");
  const section = `${sectionNumber} - ${sanitizePathPart(lesson.section, "Clases")}`;
  const title = `${lessonNumber} - ${sanitizePathPart(lesson.title, "Lección")}.mp4`;
  return `${root}/${section}/${title}`;
}

function batchPdfFilename(batch, lesson, hasVideo = false) {
  const root = sanitizePathPart(batch.courseTitle, "Curso de Skool");
  const sectionNumber = String(Number(lesson.sectionOrder) || 1).padStart(2, "0");
  const lessonNumber = String(Number(lesson.sectionIndex) || Number(lesson.index) || 1).padStart(2, "0");
  const section = `${sectionNumber} - ${sanitizePathPart(lesson.section, "Clases")}`;
  const suffix = hasVideo ? " - material" : "";
  const title = `${lessonNumber} - ${sanitizePathPart(lesson.title, "Lección")}${suffix}.pdf`;
  return `${root}/${section}/${title}`;
}

function batchResourceFilename(batch, lesson, resourceIndex, resolvedFilename) {
  const root = sanitizePathPart(batch.courseTitle, "Curso de Skool");
  const sectionNumber = String(Number(lesson.sectionOrder) || 1).padStart(2, "0");
  const lessonNumber = String(Number(lesson.sectionIndex) || Number(lesson.index) || 1).padStart(2, "0");
  const section = `${sectionNumber} - ${sanitizePathPart(lesson.section, "Clases")}`;
  const resourceFolder = `${lessonNumber} - ${sanitizePathPart(lesson.title, "Lección")} - Recursos`;
  const fileNumber = String(Number(resourceIndex) + 1).padStart(2, "0");
  const filename = sanitizePathPart(resolvedFilename, `Recurso ${fileNumber}`);
  return `${root}/${section}/${resourceFolder}/${fileNumber} - ${filename}`;
}

async function extractLessonPayload(tabId, expectedTitle = "") {
  const response = await chrome.tabs.sendMessage(
    tabId,
    { type: "lesson:extract-content", expectedTitle },
    { frameId: 0 }
  ).catch(() => null);
  const documentData = response?.document;
  const blocks = Array.isArray(documentData?.blocks) ? documentData.blocks : [];
  const attachments = Array.isArray(response?.attachments) ? response.attachments.slice(0, 60) : [];
  const textLength = blocks.reduce((total, block) => total + String(block?.text || "").length, 0);
  const imageCount = blocks.filter((block) => block?.type === "image" && block.url).length;
  if (!response?.ok) return { document: null, attachments: [], error: response?.error || "No se pudo leer la lección." };
  return {
    document: imageCount || textLength >= 10 ? documentData : null,
    attachments,
    error: null
  };
}

function isSafeTemporaryResourceUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.includes(":")) return false;
    if (/^(?:127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return false;
    const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    return !(ipv4 && Number(ipv4[1]) === 172 && Number(ipv4[2]) >= 16 && Number(ipv4[2]) <= 31);
  } catch {
    return false;
  }
}

function isCanvaDesignUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(?:^|\.)canva\.com$/i.test(url.hostname) && /^\/design\//i.test(url.pathname);
  } catch {
    return false;
  }
}

function isCanvaUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(?:^|\.)canva\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function interactWithCanvaDownload(action) {
  const normalize = (value) => String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const visible = (element) => {
    if (element.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0" &&
      rect.width > 2 && rect.height > 2;
  };
  const unavailable = (element) => Boolean(
    element.matches(":disabled, [disabled], [aria-disabled='true']") ||
    element.closest("[aria-busy='true']")
  );
  const label = (element) => normalize([
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.getAttribute("data-testid"),
    element.textContent
  ].filter(Boolean).join(" "));
  const interactive = Array.from(document.querySelectorAll(
    "button, [role='button'], [role='menuitem'], [role='option'], [role='combobox'], a[href], select"
  )).filter(visible);
  const inOverlay = (element) => Boolean(element.closest("[role='dialog'], [role='menu'], [role='listbox'], [data-testid*='download' i]"));
  const inDownloadPanel = (element) => {
    let parent = element;
    for (let depth = 0; parent && parent !== document.body && depth < 7; depth += 1, parent = parent.parentElement) {
      const text = label(parent);
      if (/(?:file type|tipo de archivo|formato|pdf standard|pdf estandar|pdf print|pdf para impresion)/.test(text) &&
          /(?:download|descargar|export|exportar)/.test(text)) return true;
    }
    return false;
  };
  const choose = (patterns, options = {}) => interactive
    .map((element) => {
      const text = label(element);
      const matched = patterns.some((pattern) => pattern.test(text));
      if (!matched || (options.enabled !== false && unavailable(element))) return null;
      const downloadPanel = inDownloadPanel(element);
      if (options.requireDownloadPanel && !downloadPanel) return null;
      let score = 0;
      if (options.exact?.some((value) => text === value)) score += 100;
      if (inOverlay(element)) score += options.preferOverlay === false ? 0 : 35;
      if (downloadPanel) score += options.preferDownloadPanel === false ? 0 : 80;
      if (/download|descargar|export|exportar/.test(String(element.getAttribute("data-testid") || ""))) score += 20;
      if (element.matches("button, [role='button'], [role='menuitem'], [role='option']")) score += 10;
      return { element, text, score };
    })
    .filter(Boolean)
    .sort((left, right) => right.score - left.score)[0] || null;
  const click = (match) => {
    if (!match?.element) return { ok: false };
    if (unavailable(match.element)) return { ok: false, disabled: true, text: match.text };
    match.element.scrollIntoView({ block: "center", inline: "center" });
    match.element.focus({ preventScroll: true });
    match.element.click();
    return { ok: true, text: match.text };
  };

  if (action === "open-share") {
    return click(choose([/^share\b/, /^compartir\b/], { exact: ["share", "compartir"], preferOverlay: false }));
  }
  if (action === "open-download") {
    return click(choose([/^download\b/, /^descargar\b/], { exact: ["download", "descargar"] }));
  }
  if (action === "open-format") {
    const nativeSelect = interactive.find((element) => element.matches("select") &&
      Array.from(element.options || []).some((option) => /pdf/i.test(label(option))));
    if (nativeSelect) {
      const option = Array.from(nativeSelect.options).find((item) => /pdf standard|pdf estandar/i.test(label(item))) ||
        Array.from(nativeSelect.options).find((item) => /pdf/i.test(label(item)));
      if (option) {
        nativeSelect.value = option.value;
        nativeSelect.dispatchEvent(new Event("input", { bubbles: true }));
        nativeSelect.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, text: label(option), selected: true };
      }
    }
    return click(choose([
      /file type|tipo de archivo|formato/,
      /^(png|jpg|jpeg|gif|mp4|pdf standard|pdf print|pdf estandar|pdf para impresion)$/
    ]));
  }
  if (action === "choose-pdf") {
    return click(choose([
      /pdf standard/,
      /pdf estandar/,
      /pdf print/,
      /pdf para impresion/,
      /^pdf$/
    ], { exact: ["pdf standard", "pdf estandar", "pdf print", "pdf para impresion", "pdf"] }));
  }
  if (action === "verify-pdf") {
    const nativeSelected = Array.from(document.querySelectorAll("select"))
      .some((select) => /pdf/i.test(label(select.selectedOptions?.[0])));
    const selectedControl = Array.from(document.querySelectorAll(
      "[aria-selected='true'], [aria-checked='true'], [role='combobox'], select"
    )).filter(visible).some((element) => /\bpdf\b/i.test(label(element)));
    return { ok: nativeSelected || selectedControl };
  }
  if (action === "submit-download") {
    const patterns = [
      /^(?:download|descargar)(?!.*(?:watermark|marca de agua|watermarked|borrador))(?:\b|\s)/,
      /^(?:export|exportar)(?:\b|\s)/
    ];
    return click(
      choose(patterns, {
        exact: ["download", "descargar", "export", "exportar"],
        requireDownloadPanel: true
      }) ||
      choose(patterns, {
        exact: ["download", "descargar", "export", "exportar"]
      })
    );
  }
  if (action === "watermark") {
    return click(choose([
      /download .*watermark/,
      /descargar .*marca de agua/,
      /watermarked draft/,
      /borrador .*marca de agua/
    ]));
  }
  if (action === "inspect") {
    const pageText = normalize(document.body?.innerText).slice(0, 80_000);
    return {
      ok: true,
      hasPdf: /pdf standard|pdf estandar|pdf print|pdf para impresion/.test(pageText),
      hasWatermark: /download .*watermark|descargar .*marca de agua|watermarked draft|borrador .*marca de agua/.test(pageText),
      hasPaywall: /purchase|buy license|upgrade|premium|pro content|comprar|licencia|mejorar plan|contenido pro/.test(pageText),
      needsLogin: /inicia sesion|iniciar sesion|registrate o inicia sesion|usar google|usar mi correo/.test(pageText),
      title: document.title
    };
  }
  return { ok: false };
}

async function runCanvaUiAction(tabId, action, timeoutMs = 8_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: interactWithCanvaDownload,
      args: [action]
    }).catch(() => []);
    last = result?.result || last;
    if (last?.ok) return last;
    await delay(450);
  }
  return last || { ok: false };
}

async function waitForCanvaDownloadId(timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (pendingCanvaDownload?.downloadId) return pendingCanvaDownload.downloadId;
    await delay(250);
  }
  return null;
}

async function downloadCanvaOfficialPdf(resource) {
  if (!isCanvaDesignUrl(resource?.url)) throw new Error("El enlace no terminó en un diseño descargable de Canva.");
  const previousActive = (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;
  const created = await chrome.tabs.create({ url: resource.url, active: false });
  try {
    await waitForTabComplete(created.id, 45_000).catch(() => null);
    await chrome.tabs.update(created.id, { active: true });
    await delay(2_200);
    const current = await chrome.tabs.get(created.id);
    if (!isCanvaDesignUrl(current?.url)) throw new Error("Canva no abrió el diseño solicitado.");
    const initialState = await runCanvaUiAction(created.id, "inspect", 2_000);
    if (initialState?.needsLogin) {
      throw new Error("Canva exige iniciar sesión antes de usar la descarga oficial. Inicia sesión en Canva en este mismo perfil y vuelve a intentarlo.");
    }

    pendingCanvaDownload = {
      filename: resource.officialTargetFilename || `${sanitizePathPart(resource.label || "Diseño de Canva")}.pdf`,
      startedAt: Date.now(),
      downloadId: null
    };

    let opened = await runCanvaUiAction(created.id, "open-download", 2_500);
    if (!opened?.ok) {
      const shared = await runCanvaUiAction(created.id, "open-share", 7_000);
      if (!shared?.ok) throw new Error("Canva no mostró el menú Compartir para este diseño.");
      await delay(650);
      const shareState = await runCanvaUiAction(created.id, "inspect", 1_500);
      if (shareState?.needsLogin) {
        throw new Error("Canva exige iniciar sesión antes de mostrar sus opciones de descarga.");
      }
      opened = await runCanvaUiAction(created.id, "open-download", 7_000);
    }
    if (!opened?.ok) throw new Error("Canva no ofreció la opción oficial Descargar.");
    await delay(700);

    const format = await runCanvaUiAction(created.id, "open-format", 7_000);
    if (!format?.ok) throw new Error("Canva no mostró el selector de formato de archivo.");
    if (!format.selected) {
      await delay(350);
      const pdf = await runCanvaUiAction(created.id, "choose-pdf", 7_000);
      if (!pdf?.ok) throw new Error("Canva no ofreció PDF Standard ni PDF Print.");
    }
    await delay(500);
    const verifiedPdf = await runCanvaUiAction(created.id, "verify-pdf", 4_000);
    if (!verifiedPdf?.ok) throw new Error("Canva no confirmó que el formato seleccionado sea PDF.");

    const submitted = await runCanvaUiAction(created.id, "submit-download", 20_000);
    if (!submitted?.ok) throw new Error("Canva no habilitó el botón final de descarga PDF.");
    let downloadId = await waitForCanvaDownloadId(8_000);
    if (!downloadId) {
      const state = await runCanvaUiAction(created.id, "inspect", 1_500);
      if (state?.hasWatermark) {
        const watermark = await runCanvaUiAction(created.id, "watermark", 5_000);
        if (!watermark?.ok) throw new Error("Canva mostró la descarga con marca de agua, pero no permitió seleccionarla.");
        downloadId = await waitForCanvaDownloadId(90_000);
      } else if (state?.hasPaywall) {
        throw new Error("Canva exige una licencia Premium y no ofreció una descarga con marca de agua.");
      } else {
        const retried = await runCanvaUiAction(created.id, "submit-download", 12_000);
        if (!retried?.ok) throw new Error("Canva retiró o deshabilitó el botón final de descarga PDF.");
        downloadId = await waitForCanvaDownloadId(30_000);
      }
    }
    if (!downloadId) throw new Error("Canva no inició la descarga oficial del PDF.");
    return {
      ok: true,
      official: true,
      downloadId,
      filename: pendingCanvaDownload.filename,
      finalUrl: current.url,
      warning: "PDF generado mediante la opción oficial de Canva."
    };
  } finally {
    pendingCanvaDownload = null;
    if (previousActive?.id && previousActive.id !== created.id) {
      await chrome.tabs.update(previousActive.id, { active: true }).catch(() => {});
    }
    await chrome.tabs.remove(created.id).catch(() => {});
  }
}

function inspectCanvaDocument() {
  const counterPattern = /\b(\d+)\s+de\s+(\d+)\b/i;
  let totalPages = 0;
  for (const element of document.querySelectorAll("button, [role='button']")) {
    const match = String(element.textContent || element.getAttribute("aria-label") || "").match(counterPattern);
    if (match) totalPages = Math.max(totalPages, Number(match[2]) || 0);
  }
  const visiblePages = Array.from(document.querySelectorAll("[role='group'][aria-label]"))
    .map((element) => String(element.getAttribute("aria-label") || "").match(/^P[aá]gina\s+(\d+)/i)?.[1])
    .map(Number)
    .filter(Number.isFinite);
  totalPages = Math.max(totalPages, ...visiblePages, 0);
  return {
    totalPages,
    title: String(document.title || "Diseño de Canva")
      .replace(/\s+-\s+\d+(?:[.,]\d+)?\s*[×x]\s*\d+(?:[.,]\d+)?\s*(?:mm|cm|px|in)?\s*$/i, "")
      .trim()
  };
}

async function prepareCanvaPageCapture(pageNumber, totalPages) {
  const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const scrollable = Array.from(document.querySelectorAll("div"))
    .filter((element) => element.clientHeight >= 300 && element.scrollHeight > element.clientHeight * 2)
    .sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || null;
  if (!scrollable) return { ok: false, error: "Canva no expuso el contenedor desplazable del diseño." };

  const pageLabelPattern = new RegExp(`^P[aá]gina\\s+${pageNumber}$`, "i");
  const findGroup = () => Array.from(document.querySelectorAll("[role='group'][aria-label]"))
    .find((element) => pageLabelPattern.test(String(element.getAttribute("aria-label") || ""))) || null;
  const findVisual = (group) => {
    let element = group;
    for (let depth = 0; element && depth < 8; depth += 1, element = element.parentElement) {
      const rect = element.getBoundingClientRect();
      if (rect.width >= 180 && rect.height >= 240 && rect.width < innerWidth * 0.96 && rect.height < innerHeight * 1.35) {
        return element;
      }
    }
    return null;
  };

  const pitch = scrollable.scrollHeight / Math.max(1, totalPages);
  const target = Math.max(0, Math.min(
    scrollable.scrollHeight - scrollable.clientHeight,
    (pageNumber - 0.5) * pitch - scrollable.clientHeight / 2
  ));
  scrollable.scrollTop = target;
  await delay(650);

  let group = findGroup();
  for (let attempt = 0; !group && attempt < 3; attempt += 1) {
    const direction = attempt % 2 === 0 ? 1 : -1;
    const distance = Math.ceil((attempt + 1) / 2) * pitch * 0.7;
    scrollable.scrollTop = Math.max(0, Math.min(scrollable.scrollHeight - scrollable.clientHeight, target + direction * distance));
    await delay(550);
    group = findGroup();
  }
  if (!group) return { ok: false, error: `Canva no renderizó la página ${pageNumber}.` };

  let visual = findVisual(group);
  if (!visual) return { ok: false, error: `No se encontró el área visual de la página ${pageNumber}.` };
  visual.scrollIntoView({ block: "center", inline: "center" });
  await delay(500);
  group = findGroup() || group;
  visual = findVisual(group) || visual;
  const rect = visual.getBoundingClientRect();
  if (rect.width < 180 || rect.height < 240 || rect.top < -1 || rect.left < -1 || rect.bottom > innerHeight + 1 || rect.right > innerWidth + 1) {
    return { ok: false, error: `La página ${pageNumber} no cabe completa en la ventana de Canva.` };
  }
  return {
    ok: true,
    pageNumber,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    viewport: { width: innerWidth, height: innerHeight }
  };
}

async function captureCanvaDesignPdf(resource) {
  if (!isCanvaDesignUrl(resource?.url)) throw new Error("El enlace no corresponde a un diseño de Canva.");
  await ensureOffscreenDocument();
  const created = await chrome.tabs.create({ url: resource.url, active: false });
  const sessionId = crypto.randomUUID();
  let previousActive = null;
  let sessionStarted = false;
  let sessionFinished = false;
  try {
    previousActive = (await chrome.tabs.query({ active: true, windowId: created.windowId }))[0] || null;
    await waitForTabComplete(created.id, 40_000).catch(() => null);
    await delay(1_600);
    let documentInfo = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const [inspection] = await chrome.scripting.executeScript({
        target: { tabId: created.id },
        func: inspectCanvaDocument
      }).catch(() => []);
      documentInfo = inspection?.result || documentInfo;
      if (Number(documentInfo?.totalPages) > 0) break;
      await delay(800);
    }
    const totalPages = Math.min(100, Number(documentInfo?.totalPages) || 0);
    const title = documentInfo?.title || resource.label || "Diseño de Canva";
    if (!totalPages) throw new Error("Canva no indicó cuántas páginas contiene el diseño.");

    const started = await chrome.runtime.sendMessage({ type: "canva:capture-start", sessionId, title, totalPages });
    if (!started?.ok) throw new Error(started?.error || "No se pudo iniciar la captura de Canva.");
    sessionStarted = true;
    await chrome.tabs.update(created.id, { active: true });
    await delay(350);

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      let stored = null;
      for (let captureAttempt = 0; captureAttempt < 8; captureAttempt += 1) {
        const [prepared] = await chrome.scripting.executeScript({
          target: { tabId: created.id },
          func: prepareCanvaPageCapture,
          args: [pageNumber, totalPages]
        });
        const page = prepared?.result;
        if (!page?.ok) throw new Error(page?.error || `No se pudo preparar la página ${pageNumber} de Canva.`);
        const screenshot = await chrome.tabs.captureVisibleTab(created.windowId, { format: "png" });
        stored = await chrome.runtime.sendMessage({
          type: "canva:capture-page",
          sessionId,
          pageNumber,
          screenshot,
          rect: page.rect,
          viewport: page.viewport
        });
        if (stored?.ok) break;
        if (!stored?.retryable) throw new Error(stored?.error || `No se pudo guardar la página ${pageNumber} de Canva.`);
        await delay(1_200);
      }
      if (!stored?.ok) {
        throw new Error(stored?.error || `Canva no terminó de renderizar la página ${pageNumber}.`);
      }
      await delay(100);
    }

    const finished = await chrome.runtime.sendMessage({ type: "canva:capture-finish", sessionId });
    if (!finished?.ok || !finished.blobUrl) throw new Error(finished?.error || "No se pudo construir el PDF de Canva.");
    sessionFinished = true;
    return {
      ...finished,
      openedInTab: true,
      finalUrl: resource.url,
      warning: `PDF reconstruido localmente desde ${finished.pageCount || totalPages} página(s) renderizada(s) por Canva.`
    };
  } finally {
    if (sessionStarted && !sessionFinished) {
      await chrome.runtime.sendMessage({ type: "canva:capture-abort", sessionId }).catch(() => {});
    }
    if (previousActive?.id && previousActive.id !== created.id) {
      await chrome.tabs.update(previousActive.id, { active: true }).catch(() => {});
    }
    await chrome.tabs.remove(created.id).catch(() => {});
  }
}

function inspectDynamicResourcePage() {
  const filePattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp|psd|ai|fig|sketch|jpg|jpeg|png|webp|gif|mp3|wav|m4a)(?:$|[?#])/i;
  const documentPattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp)(?:$|[?#])/i;
  const imagePattern = /\.(?:jpg|jpeg|png|webp|gif)(?:$|[?#])/i;
  const labelFilePattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp)\b/i;
  const hintPattern = /\b(?:download|descargar|descarga|adjunto|attachment|archivo|file|recurso|material|plantilla|documento|pdf|gu[ií]a|ebook|workbook|worksheet|checklist|export)\b/i;
  const deliveryUrlPattern = /(?:\/|[?&])(?:download|export|attachment|file)(?:\/|=|[?&#]|$)|[?&](?:format|type)=pdf\b/i;
  const resourceProviderPattern = /(?:^|\.)(?:canva\.com|drive\.google\.com|docs\.google\.com|dropbox\.com|box\.com|onedrive\.live\.com|1drv\.ms|sharepoint\.com|figma\.com)$/i;
  const providerPage = resourceProviderPattern.test(location.hostname);
  const mediaPattern = /\.(?:m3u8|mpd|mp4|webm|mov)(?:$|[?#])/i;
  const candidates = [];

  function add(rawUrl, label, score, filenameHint = "", detectedFrom = "page") {
    let url;
    try { url = new URL(rawUrl, location.href); } catch { return; }
    if (url.protocol !== "https:" || url.pathname.includes("/classroom/") || /(?:^|\.)loom\.com$/i.test(url.hostname)) return;
    if (mediaPattern.test(url.pathname + url.search)) return;
    if (providerPage && imagePattern.test(url.pathname + url.search) && detectedFrom !== "explicit-download") return;
    candidates.push({
      url: url.href,
      label: String(label || document.title || "Recurso").replace(/\s+/g, " ").trim().slice(0, 180),
      filenameHint: String(filenameHint || "").replace(/\s+/g, " ").trim().slice(0, 180),
      kind: filePattern.test(url.pathname + url.search) ? "direct" : "landing",
      score,
      detectedFrom
    });
  }

  if (filePattern.test(location.pathname + location.search)) add(location.href, document.title, 180, "", "current-url");
  const selector = [
    "a[href]", "[role='link']", "button", "[data-href]", "[data-url]", "[data-download-url]",
    "[data-file-url]", "[data-attachment-url]", "iframe[src]", "embed[src]", "object[data]"
  ].join(", ");
  for (const element of document.querySelectorAll(selector)) {
    const inlineHandler = String(element.getAttribute("onclick") || "");
    const handlerUrl = inlineHandler.match(/https:\/\/[^\s"'<>\\)]+/i)?.[0] ||
      inlineHandler.match(/(?:location(?:\.href)?|window\.open)\s*(?:=|\()\s*["']([^"']+)/i)?.[1] || "";
    const rawUrl = element.getAttribute("href") || element.getAttribute("data-href") || element.getAttribute("data-url") ||
      element.getAttribute("data-download-url") || element.getAttribute("data-file-url") ||
      element.getAttribute("data-attachment-url") || element.getAttribute("src") || element.getAttribute("data") || handlerUrl;
    if (!rawUrl) continue;
    const label = String(
      element.getAttribute("download") || element.getAttribute("data-filename") || element.getAttribute("data-file-name") ||
      element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent || ""
    ).replace(/\s+/g, " ").trim();
    let absolute;
    try { absolute = new URL(rawUrl, location.href); } catch { continue; }
    const direct = element.hasAttribute("download") || filePattern.test(absolute.pathname + absolute.search) ||
      labelFilePattern.test(label) || /application\/(?:pdf|zip)/i.test(String(element.getAttribute("type") || ""));
    const hinted = hintPattern.test(label) || hintPattern.test(String(element.className || "")) ||
      hintPattern.test(String(element.getAttribute("data-testid") || "")) || deliveryUrlPattern.test(absolute.pathname + absolute.search) ||
      resourceProviderPattern.test(absolute.hostname);
    if (!direct && !hinted) continue;
    const filenameHint = element.getAttribute("download") || element.getAttribute("data-filename") ||
      element.getAttribute("data-file-name") || (labelFilePattern.test(label) ? label : "");
    add(
      absolute.href,
      label,
      (direct ? 120 : 50) + (element.matches("iframe, embed, object") ? 20 : 0),
      filenameHint,
      element.hasAttribute("download") ? "explicit-download" : element.tagName.toLowerCase()
    );
  }

  for (const entry of performance.getEntriesByType("resource")) {
    let parsed;
    try { parsed = new URL(entry.name); } catch { continue; }
    const address = parsed.pathname + parsed.search;
    if (documentPattern.test(address)) add(parsed.href, document.title, 100, "", "performance");
    else if (deliveryUrlPattern.test(address)) add(parsed.href, document.title, 45, "", "performance");
  }

  return {
    pageUrl: location.href,
    title: document.title,
    candidates: candidates
      .sort((a, b) => b.score - a.score)
      .filter((item, index, array) => array.findIndex((candidate) => candidate.url === item.url) === index)
      .slice(0, 25)
  };
}

async function inspectResourceInTemporaryTab(resource) {
  if (!isSafeTemporaryResourceUrl(resource?.url)) throw new Error("El enlace del recurso no puede abrirse de forma segura.");
  const created = await chrome.tabs.create({ url: resource.url, active: false });
  try {
    await waitForTabComplete(created.id, 35_000).catch(() => null);
    const candidates = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await delay(attempt === 0 ? 900 : 700);
      const current = await chrome.tabs.get(created.id).catch(() => null);
      if (current?.url && current.url !== resource.url && isSafeTemporaryResourceUrl(current.url)) {
        candidates.push({
          url: current.url,
          label: current.title || resource.label || "Recurso",
          filenameHint: resource.filenameHint || "",
          kind: "landing",
          score: 40,
          detectedFrom: "redirect"
        });
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: created.id, allFrames: true },
        func: inspectDynamicResourcePage
      }).catch(() => []);
      for (const result of results) {
        for (const candidate of result?.result?.candidates || []) candidates.push(candidate);
      }
      if (candidates.some((candidate) => candidate.score >= 100)) break;
    }
    return candidates
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .filter((item, index, array) => item?.url && array.findIndex((candidate) => candidate.url === item.url) === index)
      .slice(0, 25);
  } finally {
    await chrome.tabs.remove(created.id).catch(() => {});
  }
}

async function resolveResourceForDownload(resource) {
  await ensureOffscreenDocument();
  if (isCanvaDesignUrl(resource?.url)) return downloadCanvaOfficialPdf(resource);
  let openedInTab = false;
  let lastError = "El enlace inicial no expuso un archivo descargable.";

  const resolveCandidate = async (candidate) => {
    const response = await chrome.runtime.sendMessage({
      type: "resource:resolve",
      resource: {
        ...resource,
        ...candidate,
        label: candidate.label || resource.label,
        filenameHint: candidate.filenameHint || resource.filenameHint,
        pageUrl: candidate.url === resource.url ? resource.pageUrl : resource.url
      }
    }).catch((error) => ({
      ok: false,
      error: error?.message || "No se pudo consultar el recurso."
    }));
    if (response?.error) lastError = response.error;
    return response;
  };

  const resolveOpenedCandidates = async () => {
    const candidates = await inspectResourceInTemporaryTab(resource);
    openedInTab = true;
    for (const candidate of candidates) {
      if (candidate.url === resource.url) continue;
      if (isCanvaDesignUrl(candidate.url)) {
        return downloadCanvaOfficialPdf({
          ...resource,
          ...candidate,
          label: candidate.label || resource.label,
          filenameHint: candidate.filenameHint || resource.filenameHint,
          pageUrl: resource.url
        });
      }
      const response = await resolveCandidate(candidate);
      if (response?.ok && response.blobUrl) return response;
    }
    return null;
  };

  if (resource.kind === "landing") {
    const openedResponse = await resolveOpenedCandidates();
    if (openedResponse) return { ...openedResponse, openedInTab: true };
  }

  const directResponse = await resolveCandidate(resource);
  if (directResponse?.ok && directResponse.blobUrl) {
    return { ...directResponse, openedInTab };
  }

  if (!openedInTab) {
    const openedResponse = await resolveOpenedCandidates();
    if (openedResponse) return { ...openedResponse, openedInTab: true };
  }

  throw new Error(`${lastError} La página se abrió, pero no expuso un archivo reconocible.`);
}

async function startPdfDownload(documentData, filename) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({ type: "pdf:process", document: documentData });
  if (!response?.ok || !response.blobUrl) {
    throw new Error(response?.error || "No se pudo preparar el PDF.");
  }
  try {
    const created = await createChromeDownload({
      url: response.blobUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
    processedBlobByDownload.set(created.downloadId, response.blobUrl);
    return {
      ok: true,
      downloadId: created.downloadId,
      filename: created.filename,
      warning: created.fallback
        ? "Chrome rechazó las subcarpetas; el PDF se guardó con un nombre plano."
        : response.warning || null,
      pageCount: response.pageCount || 0
    };
  } catch (error) {
    chrome.runtime.sendMessage({ type: "media:release", blobUrl: response.blobUrl }).catch(() => {});
    throw error;
  }
}

async function startResourceDownload(resource, filenameBuilder) {
  const officialTargetFilename = filenameBuilder(
    `${sanitizePathPart(resource.filenameHint || resource.label || "Diseño de Canva").replace(/\.[a-z0-9]{1,10}$/i, "")}.pdf`
  );
  const response = await resolveResourceForDownload({ ...resource, officialTargetFilename });
  if (response?.official && response.downloadId) {
    return {
      ok: true,
      downloadId: response.downloadId,
      filename: response.filename || officialTargetFilename,
      warning: response.warning || null,
      sourceUrl: response.finalUrl || resource.url,
      size: 0
    };
  }
  try {
    const filename = filenameBuilder(response.filename || resource.filenameHint || resource.label || "Recurso");
    const created = await createChromeDownload({
      url: response.blobUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
    processedBlobByDownload.set(created.downloadId, response.blobUrl);
    return {
      ok: true,
      downloadId: created.downloadId,
      filename: created.filename,
      warning: created.fallback
        ? "Chrome rechazó la carpeta de recursos; el archivo se guardó con un nombre plano."
        : response.openedInTab
          ? "El recurso se resolvió abriendo temporalmente su enlace."
          : response.warning || null,
      sourceUrl: response.finalUrl || resource.url,
      size: Number(response.size) || 0
    };
  } catch (error) {
    chrome.runtime.sendMessage({ type: "media:release", blobUrl: response.blobUrl }).catch(() => {});
    throw error;
  }
}

function markBatchOutputComplete(batch, lesson, type, resourceIndex = null) {
  if (type === "resource") {
    const completed = Array.isArray(lesson.completedResourceIndexes) ? lesson.completedResourceIndexes : [];
    if (completed.includes(resourceIndex)) return;
    completed.push(resourceIndex);
    lesson.completedResourceIndexes = completed;
    lesson.resourceCountSaved = (lesson.resourceCountSaved || 0) + 1;
    batch.filesSaved = (batch.filesSaved || 0) + 1;
    batch.resourceFiles = (batch.resourceFiles || 0) + 1;
    return;
  }
  const flag = type === "pdf" ? "pdfDone" : "videoDone";
  if (lesson[flag]) return;
  lesson[flag] = true;
  batch.filesSaved = (batch.filesSaved || 0) + 1;
  if (type === "pdf") batch.pdfFiles = (batch.pdfFiles || 0) + 1;
  else batch.videoFiles = (batch.videoFiles || 0) + 1;
}

function normalizeBatchDownloadMode(value, legacyResourcesOnly = false) {
  if (["all", "resources", "downloadable"].includes(value)) return value;
  return legacyResourcesOnly ? "resources" : "all";
}

function getBatchDownloadMode(batch) {
  return normalizeBatchDownloadMode(batch?.downloadMode, batch?.resourcesOnly === true);
}

async function runBatch() {
  if (batchRunner) return batchRunner;
  batchRunner = (async () => {
    try {
      let batch = await readBatch();
      if (!batch || !["running", "cancelling"].includes(batch.state)) return;
      for (let index = batch.currentIndex || 0; index < batch.lessons.length; index += 1) {
        batch = await readBatch();
        if (!batch || batch.state === "cancelling") break;
        const lesson = batch.lessons[index];
        const downloadMode = getBatchDownloadMode(batch);
        if (["completed", "skipped", "failed"].includes(lesson.state)) {
          batch.currentIndex = index + 1;
          await writeBatch(batch);
          continue;
        }

        if (lesson.state === "downloading" && lesson.downloadId) {
          const pendingType = lesson.pendingType || "video";
          try {
            await waitForDownload(lesson.downloadId);
            markBatchOutputComplete(batch, lesson, pendingType, lesson.pendingResourceIndex);
            if (pendingType === "resource" && lesson.pendingResourceFilename) {
              lesson.resourceSavedAs = Array.isArray(lesson.resourceSavedAs) ? lesson.resourceSavedAs : [];
              if (!lesson.resourceSavedAs.includes(lesson.pendingResourceFilename)) {
                lesson.resourceSavedAs.push(lesson.pendingResourceFilename);
              }
            }
          } catch (error) {
            if (pendingType === "pdf") lesson.pdfError = error?.message || "La descarga del PDF se interrumpió.";
            else if (pendingType === "resource") {
              lesson.resourceErrors = [...(lesson.resourceErrors || []), error?.message || "La descarga del recurso se interrumpió."];
            } else lesson.videoError = error?.message || "La descarga del video se interrumpió.";
          }
          if (pendingType === "pdf") lesson.pdfAttempted = true;
          else if (pendingType === "resource") {
            lesson.resourceIndex = Math.max(Number(lesson.resourceIndex) || 0, Number(lesson.pendingResourceIndex) + 1 || 0);
          } else lesson.videoAttempted = true;
          lesson.downloadId = null;
          lesson.pendingType = null;
          lesson.pendingResourceIndex = null;
          lesson.pendingResourceFilename = null;
          await writeBatch(batch);
        }

        batch.currentIndex = index;
        lesson.state = "opening";
        lesson.error = null;
        await writeBatch(batch);

        try {
          await navigateToLesson(batch.tabId, lesson.url);

          if (downloadMode !== "all") {
            lesson.videoAttempted = true;
            lesson.videoSkipped = true;
            lesson.videoSkippedReason = downloadMode === "downloadable"
              ? "Omitido por el modo Solo descargables."
              : "Omitido por el modo Solo recursos.";
          } else if (!lesson.videoAttempted) {
            lesson.state = "detecting";
            await writeBatch(batch);
            const source = await detectLessonSource(batch.tabId);
            if (!source) {
              lesson.videoSkipped = true;
              lesson.videoAttempted = true;
            } else {
              try {
                lesson.state = "processing-video";
                await writeBatch(batch);
                const result = await startSourceDownload({ ...source, title: lesson.title }, {
                  filename: batchFilename(batch, lesson),
                  saveAs: false
                });
                lesson.state = "downloading";
                lesson.pendingType = "video";
                lesson.downloadId = result.downloadId;
                lesson.videoSavedAs = result.filename;
                lesson.savedAs = result.filename;
                lesson.videoWarning = result.warning || null;
                await writeBatch(batch);
                await waitForDownload(result.downloadId);
                markBatchOutputComplete(batch, lesson, "video");
              } catch (error) {
                lesson.videoError = error?.message || "No se pudo descargar el video.";
              } finally {
                lesson.videoAttempted = true;
                lesson.downloadId = null;
                lesson.pendingType = null;
                await writeBatch(batch);
              }
            }
          }

          if (downloadMode === "downloadable") {
            lesson.pdfAttempted = true;
            lesson.pdfSkipped = true;
            lesson.pdfSkippedReason = "Omitido por el modo Solo descargables.";
          }

          let contentPayload = null;
          if (!lesson.pdfAttempted || !lesson.resourcesAttempted) {
            lesson.state = "extracting-content";
            await writeBatch(batch);
            contentPayload = await extractLessonPayload(batch.tabId, lesson.title);
          }

          if (!lesson.pdfAttempted) {
            const documentData = contentPayload?.document || null;
            if (!documentData) {
              lesson.pdfSkipped = true;
              lesson.pdfSkippedReason = contentPayload?.error || "Skool no expuso texto o imágenes dentro del contenedor de la lección.";
              lesson.pdfAttempted = true;
            } else {
              lesson.pdfDiagnostics = documentData.diagnostics || null;
              try {
                lesson.state = "processing-pdf";
                await writeBatch(batch);
                const result = await startPdfDownload(
                  { ...documentData, title: lesson.title },
                  batchPdfFilename(batch, lesson, Boolean(lesson.videoDone))
                );
                lesson.state = "downloading";
                lesson.pendingType = "pdf";
                lesson.downloadId = result.downloadId;
                lesson.pdfSavedAs = result.filename;
                lesson.savedAs = result.filename;
                lesson.pdfWarning = result.warning || null;
                lesson.pdfPages = result.pageCount || 0;
                await writeBatch(batch);
                await waitForDownload(result.downloadId);
                markBatchOutputComplete(batch, lesson, "pdf");
              } catch (error) {
                lesson.pdfError = error?.message || "No se pudo guardar el PDF.";
              } finally {
                lesson.pdfAttempted = true;
                lesson.downloadId = null;
                lesson.pendingType = null;
                await writeBatch(batch);
              }
            }
          }

          if (!lesson.resourcesAttempted) {
            const attachments = Array.isArray(contentPayload?.attachments) ? contentPayload.attachments : [];
            lesson.resourceCountFound = attachments.length;
            lesson.resourceErrors = Array.isArray(lesson.resourceErrors) ? lesson.resourceErrors : [];
            lesson.resourceSavedAs = Array.isArray(lesson.resourceSavedAs) ? lesson.resourceSavedAs : [];
            for (let resourceIndex = Number(lesson.resourceIndex) || 0; resourceIndex < attachments.length; resourceIndex += 1) {
              const resource = attachments[resourceIndex];
              lesson.state = "processing-resource";
              lesson.currentResource = resource.label || `Recurso ${resourceIndex + 1}`;
              await writeBatch(batch);
              try {
                const result = await startResourceDownload(
                  resource,
                  (resolvedFilename) => batchResourceFilename(batch, lesson, resourceIndex, resolvedFilename)
                );
                lesson.state = "downloading";
                lesson.pendingType = "resource";
                lesson.pendingResourceIndex = resourceIndex;
                lesson.pendingResourceFilename = result.filename;
                lesson.downloadId = result.downloadId;
                if (result.warning) lesson.resourceWarnings = [...(lesson.resourceWarnings || []), result.warning];
                await writeBatch(batch);
                await waitForDownload(result.downloadId);
                markBatchOutputComplete(batch, lesson, "resource", resourceIndex);
                if (!lesson.resourceSavedAs.includes(result.filename)) lesson.resourceSavedAs.push(result.filename);
              } catch (error) {
                lesson.resourceErrors.push(`${resource.label || `Recurso ${resourceIndex + 1}`}: ${error?.message || "No se pudo descargar."}`);
              } finally {
                lesson.resourceIndex = resourceIndex + 1;
                lesson.downloadId = null;
                lesson.pendingType = null;
                lesson.pendingResourceIndex = null;
                lesson.pendingResourceFilename = null;
                await writeBatch(batch);
              }
            }
            lesson.resourcesAttempted = true;
            lesson.currentResource = null;
            if (!attachments.length) lesson.resourcesSkippedReason = "No se detectaron enlaces de archivo en la lección.";
            await writeBatch(batch);
          }
        } catch (error) {
          lesson.navigationError = error?.message || "No se pudo abrir esta lección.";
          lesson.videoAttempted = true;
          lesson.pdfAttempted = true;
          lesson.resourcesAttempted = true;
        }

        const errors = [
          lesson.navigationError ? `Página: ${lesson.navigationError}` : null,
          lesson.videoError ? `Video: ${lesson.videoError}` : null,
          lesson.pdfError ? `PDF: ${lesson.pdfError}` : null,
          lesson.resourceErrors?.length ? `Recursos: ${lesson.resourceErrors.length} error(es)` : null
        ].filter(Boolean);
        lesson.error = errors.join(" | ") || null;
        if (lesson.videoDone || lesson.pdfDone || (lesson.resourceCountSaved || 0) > 0) {
          lesson.state = "completed";
          batch.completed = (batch.completed || 0) + 1;
        } else if (errors.length) {
          lesson.state = "failed";
          batch.failed = (batch.failed || 0) + 1;
        } else {
          lesson.state = "skipped";
          lesson.error = downloadMode === "downloadable"
            ? "No se encontró ningún archivo adjunto o recurso enlazado exportable."
            : downloadMode === "resources"
              ? "No se encontró PDF ni archivo adjunto exportable."
              : "No se encontró video, PDF ni archivo adjunto exportable.";
        }
        batch.currentIndex = index + 1;
        await writeBatch(batch);
      }

      batch = await readBatch();
      if (!batch) return;
      batch.state = batch.state === "cancelling" ? "cancelled" : "completed";
      batch.finishedAt = new Date().toISOString();
      if (getBatchDownloadMode(batch) !== "downloadable" && !(batch.pdfFiles || 0)) {
        batch.pdfSummary = batch.lessons.find((lesson) => lesson.pdfError)?.pdfError ||
          batch.lessons.find((lesson) => lesson.pdfSkippedReason)?.pdfSkippedReason ||
          "No se detectó material textual exportable.";
      }
      if (!(batch.filesSaved || 0)) {
        batch.summaryError = batch.lessons.find((lesson) => lesson.error)?.error || "No se guardó ningún archivo.";
      }
      await writeBatch(batch);
      if ((batch.filesSaved || 0) > 0) chrome.downloads.showDefaultFolder();
      if (batch.returnUrl) await chrome.tabs.update(batch.tabId, { url: batch.returnUrl }).catch(() => {});
    } finally {
      batchRunner = null;
    }
  })();
  return batchRunner;
}

async function startBatch(tabId, inventory, options = {}) {
  const existing = await readBatch();
  if (existing && ["running", "cancelling"].includes(existing.state)) {
    throw new Error("Ya hay una descarga de curso en progreso.");
  }
  const tab = await chrome.tabs.get(tabId);
  const downloadMode = normalizeBatchDownloadMode(options?.downloadMode, options?.resourcesOnly === true);
  const skipVideo = downloadMode !== "all";
  const skipPdf = downloadMode === "downloadable";
  const lessons = (inventory?.lessons || []).filter((lesson) => isAllowedUrl(lesson.url)).map((lesson) => ({
    ...lesson,
    state: "pending",
    error: null,
    videoAttempted: skipVideo,
    videoDone: false,
    videoSkipped: skipVideo,
    videoSkippedReason: skipVideo
      ? downloadMode === "downloadable" ? "Omitido por el modo Solo descargables." : "Omitido por el modo Solo recursos."
      : null,
    pdfAttempted: skipPdf,
    pdfDone: false,
    pdfSkipped: skipPdf,
    pdfSkippedReason: skipPdf ? "Omitido por el modo Solo descargables." : null,
    resourcesAttempted: false,
    resourceIndex: 0,
    resourceCountSaved: 0
  }));
  if (!lessons.length) throw new Error("No se encontraron lecciones en el menú lateral.");
  const batch = {
    id: crypto.randomUUID(),
    tabId,
    returnUrl: tab.url,
    courseTitle: inventory.courseTitle || "Curso de Skool",
    downloadMode,
    resourcesOnly: downloadMode !== "all",
    sectionCount: Number(inventory.sectionCount) || 0,
    discoveredSectionCount: Number(inventory.discoveredSectionCount) || 0,
    capturedSectionCount: Number(inventory.capturedSectionCount) || 0,
    emptySections: Array.isArray(inventory.emptySections) ? inventory.emptySections.slice(0, 100) : [],
    lessons,
    currentIndex: 0,
    completed: 0,
    failed: 0,
    filesSaved: 0,
    videoFiles: 0,
    pdfFiles: 0,
    resourceFiles: 0,
    state: "running",
    startedAt: new Date().toISOString()
  };
  await writeBatch(batch);
  runBatch();
  return batch;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "sources:update") {
    if (sender.tab?.id !== undefined) {
      mergeSources(sender.tab.id, message.sources, sender.frameId || 0);
    }
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "sources:list") {
    const tabId = Number(message.tabId);
    const items = Array.from(sourcesByTab.get(tabId)?.values() || []);
    sendResponse({ ok: true, sources: chooseSingleSource(items) });
    return;
  }

  if (message?.type === "batch:get") {
    readBatch().then((batch) => sendResponse({ ok: true, batch }));
    return true;
  }

  if (message?.type === "batch:start") {
    startBatch(Number(message.tabId), message.inventory, message.options)
      .then((batch) => sendResponse({ ok: true, batch }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || "No se pudo iniciar el curso." }));
    return true;
  }

  if (message?.type === "batch:cancel") {
    readBatch().then(async (batch) => {
      if (batch && batch.state === "running") {
        batch.state = "cancelling";
        await writeBatch(batch);
      }
      sendResponse({ ok: true, batch });
    });
    return true;
  }

  if (message?.type === "downloads:open-folder") {
    chrome.downloads.showDefaultFolder();
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "download:start") {
    startSourceDownload(message.source, {
      filename: message.filename,
      saveAs: message.saveAs !== false
    }).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error?.message || "No se pudo iniciar la descarga." });
    });
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  sourcesByTab.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    sourcesByTab.delete(tabId);
  }
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta?.state || !["complete", "interrupted"].includes(delta.state.current)) return;
  const blobUrl = processedBlobByDownload.get(delta.id);
  if (!blobUrl) return;

  processedBlobByDownload.delete(delta.id);
  chrome.runtime.sendMessage({ type: "media:release", blobUrl }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BATCH_ALARM) runBatch();
});

chrome.runtime.onStartup.addListener(() => runBatch());
chrome.runtime.onInstalled.addListener(() => runBatch());
