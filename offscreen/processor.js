const MAX_TOTAL_BYTES = 750 * 1024 * 1024;
const MAX_RESOURCE_BYTES = 250 * 1024 * 1024;
const CONCURRENCY = 5;
const activeBlobUrls = new Set();
const canvaCaptureSessions = new Map();

function isAllowedUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(host)) return true;
    if (url.protocol !== "https:" || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (/^(?:127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return false;
    const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (ipv4 && Number(ipv4[1]) === 172 && Number(ipv4[2]) >= 16 && Number(ipv4[2]) <= 31) return false;
    return true;
  } catch {
    return false;
  }
}

function sanitizeFilename(value) {
  const cleaned = String(value || "video")
    .normalize("NFKD")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

  return cleaned || "video";
}

function parseAttributes(line) {
  const attributes = {};
  const source = line.slice(line.indexOf(":") + 1);
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;

  for (const match of source.matchAll(pattern)) {
    attributes[match[1].toUpperCase()] = match[2].replace(/^"|"$/g, "");
  }

  return attributes;
}

function meaningfulLines(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

const SIGNED_QUERY_KEYS = /^(policy|signature|key-pair-id|expires|token|jwt|auth|hdnts|hdntl)$/i;

function resolveHlsUrl(value, baseUrl) {
  const base = new URL(baseUrl);
  const resolved = new URL(value, base);
  const isRelative = !/^[a-z][a-z0-9+.-]*:/i.test(String(value));

  if (isRelative && resolved.hostname === base.hostname) {
    for (const [key, queryValue] of base.searchParams) {
      if (SIGNED_QUERY_KEYS.test(key) && !resolved.searchParams.has(key)) {
        resolved.searchParams.set(key, queryValue);
      }
    }
  }

  return resolved.href;
}

async function fetchPlaylist(url) {
  if (!isAllowedUrl(url)) throw new Error("La lista HLS utiliza un dominio no autorizado.");

  const response = await fetch(url, {
    credentials: "include",
    cache: "no-store",
    referrerPolicy: "no-referrer"
  });

  if (!response.ok) throw new Error(`No se pudo obtener la lista HLS (${response.status}).`);
  const text = await response.text();
  if (!text.includes("#EXTM3U")) throw new Error("La respuesta no es una lista HLS válida.");
  return text;
}

function selectBestVariant(text, baseUrl) {
  const lines = meaningfulLines(text);
  const audioGroups = new Map();
  const variants = [];

  for (const line of lines) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;

    const attributes = parseAttributes(line);
    if (String(attributes.TYPE || "").toUpperCase() !== "AUDIO" || !attributes.URI) continue;

    const url = resolveHlsUrl(attributes.URI, baseUrl);
    if (!isAllowedUrl(url)) continue;

    const groupId = attributes["GROUP-ID"] || "";
    const renditions = audioGroups.get(groupId) || [];
    renditions.push({
      url,
      preferred: (String(attributes.DEFAULT).toUpperCase() === "YES" ? 2 : 0) +
        (String(attributes.AUTOSELECT).toUpperCase() === "YES" ? 1 : 0)
    });
    audioGroups.set(groupId, renditions);
  }

  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("#EXT-X-STREAM-INF:")) continue;

    const attributes = parseAttributes(lines[index]);
    let cursor = index + 1;
    while (cursor < lines.length && lines[cursor].startsWith("#")) cursor += 1;
    if (cursor >= lines.length) continue;

    const url = resolveHlsUrl(lines[cursor], baseUrl);
    if (!isAllowedUrl(url)) continue;

    const resolution = String(attributes.RESOLUTION || "").split("x").map(Number);
    variants.push({
      url,
      audioGroup: attributes.AUDIO || "",
      bandwidth: Number(attributes.BANDWIDTH) || 0,
      pixels: (resolution[0] || 0) * (resolution[1] || 0)
    });
  }

  variants.sort((a, b) => (b.pixels - a.pixels) || (b.bandwidth - a.bandwidth));
  const best = variants[0];
  if (!best) return null;

  let audioRenditions = audioGroups.get(best.audioGroup) || [];
  if (audioRenditions.length === 0 && audioGroups.size === 1) {
    audioRenditions = [...audioGroups.values()][0];
  }
  audioRenditions.sort((a, b) => b.preferred - a.preferred);

  return {
    url: best.url,
    audioUrl: audioRenditions[0]?.url || null
  };
}

function parseByteRange(value, previousEnd) {
  const [lengthText, offsetText] = String(value || "").split("@");
  const length = Number(lengthText);
  const start = offsetText === undefined ? previousEnd : Number(offsetText);

  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(start) || start < 0) {
    throw new Error("La lista contiene un rango de bytes HLS inválido.");
  }

  return { start, end: start + length - 1, next: start + length };
}

function parseMediaPlaylist(text, baseUrl) {
  if (!text.includes("#EXT-X-ENDLIST")) {
    throw new Error("Las transmisiones HLS en vivo no son compatibles.");
  }

  for (const line of meaningfulLines(text)) {
    if (!line.startsWith("#EXT-X-KEY:")) continue;
    const attributes = parseAttributes(line);
    if (String(attributes.METHOD || "NONE").toUpperCase() !== "NONE") {
      throw new Error("La transmisión HLS está cifrada y no puede procesarse.");
    }
  }

  const lines = meaningfulLines(text);
  const items = [];
  let pendingByteRange = null;
  let previousByteRangeEnd = 0;
  let initUrl = null;
  let initByteRange = null;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MAP:")) {
      const attributes = parseAttributes(line);
      if (attributes.URI) {
        initUrl = resolveHlsUrl(attributes.URI, baseUrl);
        if (attributes.BYTERANGE) {
          const parsed = parseByteRange(attributes.BYTERANGE, 0);
          initByteRange = { start: parsed.start, end: parsed.end };
        }
      }
      continue;
    }

    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = line.slice(line.indexOf(":") + 1);
      continue;
    }

    if (line.startsWith("#")) continue;

    const url = resolveHlsUrl(line, baseUrl);
    if (!isAllowedUrl(url)) throw new Error("Un segmento HLS utiliza un dominio no autorizado.");

    let range = null;
    if (pendingByteRange) {
      const parsed = parseByteRange(pendingByteRange, previousByteRangeEnd);
      range = { start: parsed.start, end: parsed.end };
      previousByteRangeEnd = parsed.next;
      pendingByteRange = null;
    } else {
      previousByteRangeEnd = 0;
    }

    items.push({ url, range });
  }

  if (initUrl) {
    if (!isAllowedUrl(initUrl)) throw new Error("El segmento de inicialización utiliza un dominio no autorizado.");
    items.unshift({ url: initUrl, range: initByteRange, init: true });
  }

  if (items.length === 0) throw new Error("La lista HLS no contiene segmentos descargables.");
  return { items, fragmentedMp4: Boolean(initUrl) };
}

function sendProgress(completed, total, detail = "") {
  const percentage = total > 0 ? (completed / total) * 100 : 0;
  chrome.runtime.sendMessage({
    type: "media:progress",
    percentage,
    detail
  }).catch(() => {});
}

async function fetchDirectMedia(url) {
  if (!isAllowedUrl(url)) throw new Error("El archivo utiliza un dominio no autorizado.");

  const response = await fetch(url, {
    credentials: "include",
    cache: "no-store",
    referrerPolicy: "no-referrer"
  });
  if (!response.ok) throw new Error(`No se pudo obtener el archivo multimedia (${response.status}).`);

  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/html") || contentType.includes("application/json")) {
    throw new Error("La URL auxiliar respondió con datos en lugar de un archivo multimedia.");
  }

  const expectedBytes = Number(response.headers.get("content-length")) || 0;
  if (expectedBytes > MAX_TOTAL_BYTES) {
    throw new Error("El video supera el límite local aproximado de 750 MB.");
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_TOTAL_BYTES) {
      throw new Error("El video supera el límite local aproximado de 750 MB.");
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const parts = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;

    totalBytes += value.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) {
      await reader.cancel();
      throw new Error("El video supera el límite local aproximado de 750 MB.");
    }

    parts.push(value);
    const megabytes = (totalBytes / 1024 / 1024).toFixed(1);
    sendProgress(totalBytes, expectedBytes || totalBytes, `descargando archivo · ${megabytes} MB`);
  }

  return concatenateParts(parts);
}

function isAllowedResourceUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.includes(":")
    ) return false;
    if (/^(?:127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return false;
    const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (ipv4 && Number(ipv4[1]) === 172 && Number(ipv4[2]) >= 16 && Number(ipv4[2]) <= 31) return false;
    return true;
  } catch {
    return false;
  }
}

function resourceFilenameFromDisposition(value) {
  const header = String(value || "");
  const encoded = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.replace(/^"|"$/g, "")); } catch {}
  }
  return header.match(/filename\s*=\s*"([^"]+)"/i)?.[1] ||
    header.match(/filename\s*=\s*([^;]+)/i)?.[1]?.trim() || null;
}

function resourceExtensionForType(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  return ({
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/x-7z-compressed": ".7z",
    "application/vnd.rar": ".rar",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "text/csv": ".csv",
    "text/plain": ".txt",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav"
  })[type] || "";
}

function resourceFilename(response, fallback = "Recurso", resolvedContentType = "") {
  const dispositionName = resourceFilenameFromDisposition(response.headers.get("content-disposition"));
  let pathName = "";
  try {
    pathName = decodeURIComponent(new URL(response.url).pathname.split("/").filter(Boolean).pop() || "");
  } catch {}
  const fallbackName = sanitizeFilename(fallback);
  const namedFilePattern = /\.[a-z0-9]{1,10}$/i;
  let filename = dispositionName ||
    (namedFilePattern.test(pathName) ? pathName : "") ||
    (namedFilePattern.test(fallbackName) ? fallbackName : "") ||
    pathName ||
    fallbackName;
  filename = sanitizeFilename(filename).slice(0, 150);
  if (!namedFilePattern.test(filename)) {
    filename += resourceExtensionForType(resolvedContentType || response.headers.get("content-type"));
  }
  return filename || "Recurso";
}

function sniffResourceContentType(bytes, declaredType) {
  const declared = String(declaredType || "").split(";")[0].trim().toLowerCase();
  if (bytes?.byteLength >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-") return "application/pdf";
  if (bytes?.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && [0x03, 0x05, 0x07].includes(bytes[2])) {
    return declared && declared !== "application/octet-stream" ? declared : "application/zip";
  }
  if (bytes?.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes?.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return declared || "application/octet-stream";
}

function normalizeResourceUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const googleFile = url.pathname.match(/^\/file\/d\/([^/]+)/i);
    if (host === "drive.google.com" && googleFile) {
      return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(googleFile[1])}`;
    }
    if (host === "drive.google.com" && /^\/(?:open|uc)$/i.test(url.pathname) && url.searchParams.get("id")) {
      return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(url.searchParams.get("id"))}`;
    }
    const googleDocument = url.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([^/]+)/i);
    if (host === "docs.google.com" && googleDocument) {
      const format = googleDocument[1] === "spreadsheets" ? "xlsx" : googleDocument[1] === "presentation" ? "pptx" : "pdf";
      return `https://docs.google.com/${googleDocument[1]}/d/${encodeURIComponent(googleDocument[2])}/export?format=${format}`;
    }
    if (host === "www.dropbox.com" || host === "dropbox.com") {
      url.searchParams.set("dl", "1");
      return url.href;
    }
    return url.href;
  } catch {
    return value;
  }
}

async function readResourceBytes(response) {
  const expected = Number(response.headers.get("content-length")) || 0;
  if (expected > MAX_RESOURCE_BYTES) throw new Error("El recurso supera el límite local de 250 MB.");
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_RESOURCE_BYTES) throw new Error("El recurso supera el límite local de 250 MB.");
    return bytes;
  }
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    total += value.byteLength;
    if (total > MAX_RESOURCE_BYTES) {
      await reader.cancel();
      throw new Error("El recurso supera el límite local de 250 MB.");
    }
    parts.push(value);
    sendProgress(total, expected || total, `descargando recurso · ${(total / 1024 / 1024).toFixed(1)} MB`);
  }
  return concatenateParts(parts);
}

function resourceLinksFromHtml(html, baseUrl) {
  const documentNode = new DOMParser().parseFromString(html, "text/html");
  let providerLanding = false;
  try {
    providerLanding = /(?:^|\.)(?:canva\.com|drive\.google\.com|docs\.google\.com)$/i.test(new URL(baseUrl).hostname);
  } catch {}
  const filePattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp|psd|ai|fig|sketch|jpg|jpeg|png|webp|gif|mp3|wav|m4a)(?:$|[?#])/i;
  const imagePattern = /\.(?:jpg|jpeg|png|webp|gif)(?:$|[?#])/i;
  const hintPattern = /\b(?:download|descargar|descarga|archivo|recurso|material|plantilla|documento|gu[ií]a|workbook|worksheet|checklist)\b/i;
  const deliveryPattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|rtf|epub|odt|ods|odp)(?:$|[?#])/i;
  const formatLabelPattern = /\b(?:pdf|word|docx?|excel|xlsx?|powerpoint|pptx?|zip|rar|7z|epub)\b/i;
  const candidates = [];
  const resourceElements = documentNode.querySelectorAll(
    "a[href], [data-href], [data-url], [data-download-url], [data-file-url], [data-attachment-url], " +
    "iframe[src], embed[src], object[data]"
  );
  for (const element of resourceElements) {
    const rawUrl = element.getAttribute("href") || element.getAttribute("data-href") || element.getAttribute("data-url") ||
      element.getAttribute("data-download-url") || element.getAttribute("data-file-url") ||
      element.getAttribute("data-attachment-url") || element.getAttribute("src") || element.getAttribute("data");
    let url;
    try { url = normalizeResourceUrl(new URL(rawUrl, baseUrl).href); } catch { continue; }
    if (!isAllowedResourceUrl(url)) continue;
    if (providerLanding && imagePattern.test(url) && !element.hasAttribute("download")) continue;
    const label = String(element.getAttribute("download") || element.textContent || element.getAttribute("aria-label") ||
      element.getAttribute("title") || element.getAttribute("data-filename") || "").trim();
    const declaredType = String(element.getAttribute("type") || "");
    const score = (element.hasAttribute("download") ? 100 : 0) +
      (filePattern.test(url) ? 80 : 0) +
      (deliveryPattern.test(url) ? 40 : 0) +
      (hintPattern.test(label) ? 30 : 0) +
      (formatLabelPattern.test(label) ? 35 : 0) +
      (/application\/pdf/i.test(declaredType) ? 100 : 0);
    if (score) candidates.push({ url, score });
  }
  const embeddedPattern = providerLanding
    ? /https:\/\/[^\s"'<>\\]+?\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub)(?:\?[^\s"'<>\\]*)?/gi
    : /https:\/\/[^\s"'<>\\]+?\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|jpg|jpeg|png)(?:\?[^\s"'<>\\]*)?/gi;
  for (const match of html.matchAll(embeddedPattern)) {
    if (isAllowedResourceUrl(match[0])) candidates.push({ url: match[0], score: 60 });
  }
  return candidates
    .sort((a, b) => b.score - a.score)
    .filter((item, index, array) => array.findIndex((candidate) => candidate.url === item.url) === index)
    .slice(0, 15)
    .map((item) => item.url);
}

async function resolveResourceResponse(url, fallbackName, depth = 0, visited = new Set()) {
  url = normalizeResourceUrl(url);
  if (!isAllowedResourceUrl(url) || visited.has(url)) throw new Error("El enlace del recurso no es seguro o ya fue visitado.");
  visited.add(url);
  const response = await fetch(url, { credentials: "include", cache: "no-store", redirect: "follow" });
  if (!response.ok) throw new Error(`El recurso respondió con HTTP ${response.status}.`);
  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  const disposition = String(response.headers.get("content-disposition") || "").toLowerCase();
  const directByUrl = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp|psd|ai|fig|sketch|jpg|jpeg|png|webp|gif|mp3|wav|m4a)(?:$|[?#])/i.test(response.url);
  const isLanding = !disposition.includes("attachment") && !directByUrl && (
    contentType.includes("text/html") || contentType.includes("application/xhtml") || contentType.includes("application/json")
  );

  if (isLanding && depth < 2) {
    const expected = Number(response.headers.get("content-length")) || 0;
    if (expected > 5 * 1024 * 1024) throw new Error("La página intermedia es demasiado grande.");
    const text = await response.text();
    if (text.length > 5_000_000) throw new Error("La página intermedia es demasiado grande.");
    let candidates = [];
    if (contentType.includes("json")) {
      try {
        const payload = JSON.parse(text);
        const strings = [];
        const visit = (value, level = 0) => {
          if (level > 6 || strings.length > 50) return;
          if (typeof value === "string" && /^https:\/\//i.test(value)) strings.push(value);
          else if (Array.isArray(value)) value.forEach((item) => visit(item, level + 1));
          else if (value && typeof value === "object") Object.values(value).forEach((item) => visit(item, level + 1));
        };
        visit(payload);
        const downloadablePattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp)(?:$|[?#])/i;
        candidates = strings.filter((candidate) => isAllowedResourceUrl(candidate) && downloadablePattern.test(candidate));
      } catch {}
    } else {
      candidates = resourceLinksFromHtml(text, response.url);
    }
    let lastError = null;
    for (const candidate of candidates) {
      try { return await resolveResourceResponse(candidate, fallbackName, depth + 1, visited); }
      catch (error) { lastError = error; }
    }
    throw lastError || new Error("La página intermedia no contiene un enlace de descarga reconocible.");
  }

  if (contentType.includes("text/html") && !disposition.includes("attachment")) {
    throw new Error("El enlace terminó en una página HTML, no en un archivo.");
  }
  const bytes = await readResourceBytes(response);
  const resolvedContentType = sniffResourceContentType(bytes, contentType);
  return {
    bytes,
    filename: resourceFilename(response, fallbackName, resolvedContentType),
    contentType: resolvedContentType,
    finalUrl: response.url
  };
}

async function processResource(resource) {
  if (!resource?.url || !isAllowedResourceUrl(resource.url)) throw new Error("El recurso no utiliza una URL HTTPS permitida.");
  sendProgress(0, 1, resource.kind === "landing" ? "abriendo página del recurso" : "preparando recurso");
  const resolved = await resolveResourceResponse(resource.url, resource.filenameHint || resource.label || "Recurso");
  const blob = new Blob([resolved.bytes], { type: resolved.contentType });
  const blobUrl = URL.createObjectURL(blob);
  activeBlobUrls.add(blobUrl);
  setTimeout(() => {
    if (!activeBlobUrls.delete(blobUrl)) return;
    URL.revokeObjectURL(blobUrl);
  }, 10 * 60_000);
  sendProgress(1, 1, "recurso preparado");
  return {
    ok: true,
    blobUrl,
    filename: resolved.filename,
    finalUrl: resolved.finalUrl,
    size: resolved.bytes.byteLength
  };
}

function extractLoomVideoIds(source) {
  const values = [
    source?.url,
    ...(Array.isArray(source?.alternatives) ? source.alternatives.map((item) => item?.url) : []),
    source?.pageUrl,
    ...(Array.isArray(source?.alternatives) ? source.alternatives.map((item) => item?.pageUrl) : [])
  ];
  const suppliedIds = [
    ...(Array.isArray(source?.loomVideoIds) ? source.loomVideoIds : []),
    ...(Array.isArray(source?.alternatives)
      ? source.alternatives.flatMap((item) => Array.isArray(item?.loomVideoIds) ? item.loomVideoIds : [])
      : [])
  ];
  const routedIds = [];
  const rootIds = [];
  for (const value of values) {
    try {
      const url = new URL(value);
      for (const match of url.pathname.matchAll(/\/(?:share|embed|v|id|sessions?|videos?)\/([a-f0-9]{32}|[a-f0-9-]{36})(?:\/|$)/gi)) {
        routedIds.push(match[1]);
      }
      const rootMatch = url.pathname.match(/^\/([a-f0-9]{32}|[a-f0-9-]{36})\/?$/i);
      if (url.hostname.endsWith("loom.com") && rootMatch) rootIds.push(rootMatch[1]);
    } catch {
      // La siguiente URL puede contener el identificador correcto.
    }
  }
  return [...suppliedIds, ...routedIds, ...rootIds]
    .flatMap((value) => [value, value.replaceAll("-", "")])
    .filter((value, index, array) => value && array.indexOf(value) === index);
}

async function fetchOfficialSessionUrl(source, resource) {
  const possibleIds = extractLoomVideoIds(source);
  for (const possibleId of possibleIds) {
    try {
      const response = await fetch(
        `https://www.loom.com/api/campaigns/sessions/${encodeURIComponent(possibleId)}/${resource}`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({
            anonID: crypto.randomUUID(),
            deviceID: null,
            force_original: false,
            password: null
          })
        }
      );
      if (!response.ok) continue;
      const payload = await response.json();
      const url = payload?.url || payload?.data?.url || payload?.transcoded_url || null;
      if (isAllowedUrl(url)) return url;
    } catch {
      // Se probará el identificador o recurso alternativo.
    }
  }
  return null;
}

function fetchOfficialTranscodedUrl(source) {
  return fetchOfficialSessionUrl(source, "transcoded-url");
}

function fetchOfficialRawUrl(source) {
  return fetchOfficialSessionUrl(source, "raw-url");
}

async function fetchOfficialGraphqlUrl(source) {
  const possibleIds = extractLoomVideoIds(source);
  const operationName = "GetVideoSource";
  const clientVersion = "45a5bd4";
  const query = `query GetVideoSource($videoId: ID!, $acceptableMimes: [CloudfrontVideoAcceptableMime]) {
    getVideo(id: $videoId) {
      ... on RegularUserVideo {
        nullableRawCdnUrl(acceptableMimes: $acceptableMimes) { url }
      }
    }
  }`;
  for (const videoId of possibleIds) {
    try {
      const response = await fetch("https://www.loom.com/graphql", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "x-loom-request-source": `loom_web_${clientVersion}`,
          "apollographql-client-name": "web",
          "apollographql-client-version": clientVersion,
          "graphql-operation-name": operationName
        },
        body: JSON.stringify({
          operationName,
          variables: { videoId, acceptableMimes: ["DASH", "M3U8", "MP4", "WEBM"] },
          query
        })
      });
      if (!response.ok) continue;
      const payload = await response.json();
      const url = payload?.data?.getVideo?.nullableRawCdnUrl?.url || null;
      if (isAllowedUrl(url)) return url;
    } catch {
      // El siguiente identificador todavía puede apuntar a la grabación.
    }
  }
  return null;
}

function directKindForUrl(value) {
  try {
    const path = new URL(value).pathname.toLowerCase();
    if (path.endsWith(".m3u8")) return "hls";
    if (path.endsWith(".mpd")) return "dash";
    if (/\.(?:m4a|aac|mp3)$/.test(path)) return "audio";
    if (path.endsWith(".mp4")) return "mp4";
    if (path.endsWith(".mov")) return "mov";
    if (path.endsWith(".webm")) return "webm";
  } catch {
    // La inspección del archivo determinará el formato.
  }
  return "media";
}

async function fetchSegment(item) {
  const headers = {};
  if (item.range) headers.Range = `bytes=${item.range.start}-${item.range.end}`;

  const response = await fetch(item.url, {
    credentials: "include",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers
  });

  if (!response.ok && response.status !== 206) {
    throw new Error(`Falló un segmento HLS (${response.status}).`);
  }

  return new Uint8Array(await response.arrayBuffer());
}

async function downloadSegments(items) {
  const parts = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;
  let totalBytes = 0;

  async function worker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;

      const bytes = await fetchSegment(items[index]);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new Error("El video supera el límite local aproximado de 750 MB.");
      }

      parts[index] = bytes;
      completed += 1;
      const megabytes = (totalBytes / 1024 / 1024).toFixed(1);
      sendProgress(completed, items.length, `${completed}/${items.length} segmentos · ${megabytes} MB`);
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker());
  await Promise.all(workers);
  return parts;
}

function transmuxTsToMp4(parts) {
  const muxMp4 = globalThis.muxjs?.mp4 || globalThis.muxjs;
  if (!muxMp4?.Transmuxer) {
    throw new Error("El convertidor TS a MP4 no se cargó correctamente.");
  }

  const transmuxer = new muxMp4.Transmuxer({
    remux: true,
    keepOriginalTimestamps: false
  });
  const mp4Parts = [];
  let initAdded = false;
  let hasAudio = false;
  let hasVideo = false;

  transmuxer.on("data", (segment) => {
    try {
      const tracks = muxMp4.probe.tracks(segment.initSegment) || [];
      hasAudio ||= tracks.some((track) => track.type === "audio");
      hasVideo ||= tracks.some((track) => track.type === "video");
    } catch {
      hasAudio ||= segment.type === "audio" || segment.type === "combined";
      hasVideo ||= segment.type === "video" || segment.type === "combined";
    }

    if (!initAdded && segment.initSegment?.byteLength) {
      mp4Parts.push(new Uint8Array(segment.initSegment));
      initAdded = true;
    }
    if (segment.data?.byteLength) {
      mp4Parts.push(new Uint8Array(segment.data));
    }
  });

  for (const part of parts) {
    transmuxer.push(part);
    transmuxer.flush();
  }

  transmuxer.dispose?.();
  if (!initAdded || mp4Parts.length < 2) {
    throw new Error("No se pudo convertir la transmisión MPEG-TS a MP4.");
  }

  return { parts: mp4Parts, hasAudio, hasVideo };
}

function concatenateParts(parts) {
  const size = parts.reduce((total, part) => total + part.byteLength, 0);
  const result = new Uint8Array(size);
  let offset = 0;

  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }

  return result;
}

let mediabunnyPromise = null;

function loadMediabunny() {
  if (globalThis.__mediabunnyForTest) return Promise.resolve(globalThis.__mediabunnyForTest);
  mediabunnyPromise ||= import(chrome.runtime.getURL("vendor/mediabunny/mediabunny.min.mjs"));
  return mediabunnyPromise;
}

async function inspectMp4(bytes) {
  const media = await loadMediabunny();
  const input = new media.Input({
    source: new media.BufferSource(bytes),
    formats: [media.MP4]
  });

  try {
    const [videoTrack, audioTrack] = await Promise.all([
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack()
    ]);
    return { hasVideo: Boolean(videoTrack), hasAudio: Boolean(audioTrack) };
  } finally {
    input.dispose();
  }
}

async function prepareMp4Track(playlistText, playlistUrl, label) {
  const playlist = parseMediaPlaylist(playlistText, playlistUrl);
  const downloadedParts = await downloadSegments(playlist.items);

  if (!playlist.fragmentedMp4) {
    sendProgress(1, 1, `convirtiendo ${label} a MP4`);
    const converted = transmuxTsToMp4(downloadedParts);
    return {
      bytes: concatenateParts(converted.parts),
      hasAudio: converted.hasAudio,
      hasVideo: converted.hasVideo
    };
  }

  const bytes = concatenateParts(downloadedParts);
  const tracks = await inspectMp4(bytes);
  return { bytes, ...tracks };
}

async function addPackets(media, track, source, decoderConfig, timestampOffset = 0) {
  const sink = new media.EncodedPacketSink(track);
  let firstPacket = true;

  async function writePacket(packet, adjustedTimestamp) {
    const safeTimestamp = Math.max(0, adjustedTimestamp);
    const outputPacket = safeTimestamp === packet.timestamp
      ? packet
      : packet.clone({ timestamp: safeTimestamp });
    await source.add(outputPacket, firstPacket && decoderConfig ? { decoderConfig } : undefined);
    firstPacket = false;
  }

  if (track.type === "video") {
    let gop = [];
    let rollingOffset = timestampOffset;
    let previousGopMax = null;

    async function flushGop() {
      if (gop.length === 0) return;

      let minimumTimestamp = Infinity;
      for (const packet of gop) {
        minimumTimestamp = Math.min(minimumTimestamp, packet.timestamp + rollingOffset);
      }
      const requiredMinimum = previousGopMax === null ? 0 : previousGopMax + 0.000001;
      if (minimumTimestamp < requiredMinimum) {
        rollingOffset += requiredMinimum - minimumTimestamp;
      }

      let currentGopMax = requiredMinimum;
      for (const packet of gop) {
        const adjustedTimestamp = packet.timestamp + rollingOffset;
        await writePacket(packet, adjustedTimestamp);
        currentGopMax = Math.max(currentGopMax, adjustedTimestamp);
      }

      previousGopMax = currentGopMax;
      gop = [];
    }

    for await (const packet of sink.packets()) {
      if (packet.type === "key" && gop.length > 0) await flushGop();
      gop.push(packet);
    }
    await flushGop();
  } else {
    let rollingOffset = timestampOffset;
    let previousTimestamp = null;
    let previousDuration = 0;

    for await (const packet of sink.packets()) {
      let adjustedTimestamp = packet.timestamp + rollingOffset;
      if (previousTimestamp !== null && adjustedTimestamp < previousTimestamp) {
        const continuation = previousTimestamp + Math.max(previousDuration, 0.000001);
        rollingOffset += continuation - adjustedTimestamp;
        adjustedTimestamp = continuation;
      }

      await writePacket(packet, adjustedTimestamp);
      previousTimestamp = adjustedTimestamp;
      previousDuration = packet.duration;
    }
  }

  if (firstPacket) throw new Error("Una de las pistas no contiene datos multimedia.");
}

async function muxSeparateMp4(videoBytes, audioBytes) {
  const media = await loadMediabunny();
  const videoInput = new media.Input({
    source: new media.BufferSource(videoBytes),
    formats: [media.MP4]
  });
  const audioInput = new media.Input({
    source: new media.BufferSource(audioBytes),
    formats: [media.MP4]
  });

  try {
    const [videoTrack, audioTrack] = await Promise.all([
      videoInput.getPrimaryVideoTrack(),
      audioInput.getPrimaryAudioTrack()
    ]);
    if (!videoTrack) throw new Error("No se encontró la pista de video para unir.");
    if (!audioTrack) throw new Error("No se encontró la pista de audio para unir.");

    const [videoCodec, audioCodec, videoConfig, audioConfig, rotation, videoStart, audioStart] = await Promise.all([
      videoTrack.getCodec(),
      audioTrack.getCodec(),
      videoTrack.getDecoderConfig(),
      audioTrack.getDecoderConfig(),
      videoTrack.getRotation(),
      videoTrack.getFirstTimestamp(),
      audioTrack.getFirstTimestamp()
    ]);
    if (!videoCodec || !videoConfig) throw new Error("La pista de video usa un códec no compatible.");
    if (!audioCodec || !audioConfig) throw new Error("La pista de audio usa un códec no compatible.");

    const videoSource = new media.EncodedVideoPacketSource(videoCodec);
    const audioSource = new media.EncodedAudioPacketSource(audioCodec);
    const target = new media.BufferTarget();
    const output = new media.Output({
      format: new media.Mp4OutputFormat({ fastStart: "in-memory" }),
      target
    });
    output.addVideoTrack(videoSource, { rotation });
    output.addAudioTrack(audioSource);
    await output.start();

    const timelineOffset = -Math.min(videoStart, audioStart);
    await Promise.all([
      addPackets(media, videoTrack, videoSource, videoConfig, timelineOffset),
      addPackets(media, audioTrack, audioSource, audioConfig, timelineOffset)
    ]);
    await output.finalize();

    if (!target.buffer) throw new Error("No se pudo crear el MP4 final.");
    return new Uint8Array(target.buffer);
  } finally {
    videoInput.dispose();
    audioInput.dispose();
  }
}

async function remuxDirectToMp4(inputBytes) {
  const media = await loadMediabunny();
  const input = new media.Input({
    source: new media.BufferSource(inputBytes),
    formats: media.ALL_FORMATS
  });
  const target = new media.BufferTarget();
  const output = new media.Output({
    format: new media.Mp4OutputFormat({ fastStart: "in-memory" }),
    target
  });

  try {
    const [videoTrack, audioTrack] = await Promise.all([
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack()
    ]);
    if (!videoTrack && !audioTrack) {
      throw new Error("La fuente no contiene pistas de video o audio compatibles.");
    }

    const durationValues = await Promise.all([videoTrack, audioTrack].filter(Boolean).map(async (track) => {
      const metadataDuration = await track.getDurationFromMetadata();
      return Number.isFinite(metadataDuration) ? metadataDuration : track.computeDuration();
    }));
    const duration = Math.max(0, ...durationValues.filter(Number.isFinite));

    const conversion = await media.Conversion.init({
      input,
      output,
      tracks: "primary",
      showWarnings: false
    });
    if (!conversion.isValid) {
      throw new Error("No se pudo convertir la fuente directa a un contenedor MP4.");
    }
    if (videoTrack && !conversion.utilizedTracks.includes(videoTrack)) {
      throw new Error("No se pudo conservar la pista de video de la fuente directa.");
    }
    if (audioTrack && !conversion.utilizedTracks.includes(audioTrack)) {
      throw new Error("No se pudo conservar la pista de audio del archivo WebM.");
    }

    conversion.onProgress = (progress) => {
      sendProgress(progress, 1, "preparando fuente directa");
    };
    await conversion.execute();

    if (!target.buffer) throw new Error("No se pudo crear el MP4 final.");
    const bytes = new Uint8Array(target.buffer);
    const tracks = await inspectMp4(bytes);
    if (videoTrack && !tracks.hasVideo) throw new Error("El MP4 convertido perdió la pista de video.");
    if (audioTrack && !tracks.hasAudio) throw new Error("El MP4 convertido perdió la pista de audio.");

    return { bytes, ...tracks, duration };
  } finally {
    input.dispose();
  }
}

function createDownloadResult(source, bytes, warning = null) {
  const blob = new Blob([bytes], { type: "video/mp4" });
  const blobUrl = URL.createObjectURL(blob);
  const filename = sanitizeFilename(source.title) + ".mp4";
  activeBlobUrls.add(blobUrl);
  sendProgress(1, 1, "archivo preparado");

  setTimeout(() => {
    if (!activeBlobUrls.delete(blobUrl)) return;
    URL.revokeObjectURL(blobUrl);
  }, 10 * 60_000);

  return { ok: true, blobUrl, filename, warning };
}

function pdfSafeText(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/[–—]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…/g, "...")
    .replace(/•/g, "*")
    .replace(/€/g, "EUR")
    .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function wrapPdfText(value, font, size, maxWidth) {
  const paragraphs = pdfSafeText(value).split(/\r?\n/);
  const lines = [];
  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        line = word;
        continue;
      }
      let fragment = "";
      for (const character of word) {
        if (fragment && font.widthOfTextAtSize(fragment + character, size) > maxWidth) {
          lines.push(fragment);
          fragment = character;
        } else {
          fragment += character;
        }
      }
      line = fragment;
    }
    if (line) lines.push(line);
  }
  return lines;
}

async function embedPdfImage(pdfDocument, block) {
  const response = await fetch(block.url, { credentials: "include", cache: "no-store" });
  if (!response.ok) throw new Error(`imagen HTTP ${response.status}`);
  const expectedBytes = Number(response.headers.get("content-length")) || 0;
  if (expectedBytes > 20 * 1024 * 1024) throw new Error("imagen mayor de 20 MB");
  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  let bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("imagen mayor de 20 MB");

  if (contentType.includes("jpeg") || contentType.includes("jpg") || /\.jpe?g(?:$|[?#])/i.test(block.url)) {
    return pdfDocument.embedJpg(bytes);
  }
  if (contentType.includes("png") || /\.png(?:$|[?#])/i.test(block.url)) {
    return pdfDocument.embedPng(bytes);
  }

  const bitmap = await createImageBitmap(new Blob([bytes], { type: contentType || "application/octet-stream" }));
  try {
    const maxDimension = 2200;
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpegBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("no se pudo convertir la imagen")), "image/jpeg", 0.9);
    });
    bytes = new Uint8Array(await jpegBlob.arrayBuffer());
    return pdfDocument.embedJpg(bytes);
  } finally {
    bitmap.close();
  }
}

async function processPdf(documentData) {
  if (!globalThis.PDFLib?.PDFDocument) throw new Error("El motor PDF local no está disponible.");
  const blocks = Array.isArray(documentData?.blocks) ? documentData.blocks.slice(0, 800) : [];
  if (!blocks.length) throw new Error("La lección no contiene texto ni imágenes exportables.");

  const { PDFDocument, StandardFonts, rgb } = globalThis.PDFLib;
  const pdfDocument = await PDFDocument.create();
  const regular = await pdfDocument.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDocument.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdfDocument.embedFont(StandardFonts.Courier);
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = 48;
  const contentWidth = pageWidth - margin * 2;
  const title = pdfSafeText(documentData.title || "Material de la lección") || "Material de la lección";
  const sourceUrl = pdfSafeText(documentData.sourceUrl || "");
  const pages = [];
  let page;
  let y;
  let imageFailures = 0;

  function addPage() {
    page = pdfDocument.addPage([pageWidth, pageHeight]);
    pages.push(page);
    y = pageHeight - margin;
    page.drawLine({
      start: { x: margin, y: pageHeight - 32 },
      end: { x: pageWidth - margin, y: pageHeight - 32 },
      thickness: 0.7,
      color: rgb(0.86, 0.88, 0.92)
    });
    return page;
  }

  function ensureSpace(height) {
    if (y - height < margin + 24) addPage();
  }

  function drawTextBlock(text, options = {}) {
    const font = options.font || regular;
    const size = options.size || 10.5;
    const lineHeight = options.lineHeight || size * 1.42;
    const indent = options.indent || 0;
    const color = options.color || rgb(0.13, 0.15, 0.2);
    const lines = wrapPdfText(text, font, size, contentWidth - indent);
    if (!lines.length) return;
    ensureSpace(Math.min(lines.length, 2) * lineHeight + (options.before || 0));
    y -= options.before || 0;
    for (const line of lines) {
      ensureSpace(lineHeight);
      page.drawText(line || " ", { x: margin + indent, y: y - size, size, font, color });
      y -= lineHeight;
    }
    y -= options.after ?? 6;
  }

  addPage();
  drawTextBlock(title, { font: bold, size: 22, lineHeight: 27, color: rgb(0.08, 0.16, 0.34), after: 10 });
  if (sourceUrl) drawTextBlock(sourceUrl, { size: 8, lineHeight: 11, color: rgb(0.2, 0.38, 0.72), after: 14 });

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index] || {};
    sendProgress(index, blocks.length, block.type === "image" ? "añadiendo imagen al PDF" : "maquetando PDF");
    if (block.type === "image" && block.url) {
      try {
        const image = await embedPdfImage(pdfDocument, block);
        const dimensions = image.scale(1);
        const scale = Math.min(contentWidth / dimensions.width, 390 / dimensions.height, 1);
        const width = dimensions.width * scale;
        const height = dimensions.height * scale;
        ensureSpace(height + 20);
        page.drawImage(image, { x: margin + (contentWidth - width) / 2, y: y - height, width, height });
        y -= height + 8;
        if (block.alt) drawTextBlock(block.alt, { size: 8.5, lineHeight: 11, color: rgb(0.35, 0.38, 0.44), after: 8 });
      } catch (error) {
        imageFailures += 1;
        drawTextBlock(`[Imagen no disponible: ${block.alt || block.url}]`, {
          size: 8.5,
          lineHeight: 11,
          color: rgb(0.65, 0.2, 0.2),
          after: 8
        });
      }
      continue;
    }
    if (!block.text) continue;
    if (block.type === "heading") {
      const level = Math.max(1, Math.min(4, Number(block.level) || 2));
      drawTextBlock(block.text, {
        font: bold,
        size: level <= 2 ? 16 : level === 3 ? 13 : 11.5,
        lineHeight: level <= 2 ? 20 : 16,
        color: rgb(0.1, 0.2, 0.38),
        before: 7,
        after: 6
      });
    } else if (block.type === "list") {
      drawTextBlock(`- ${block.text}`, { indent: 12, after: 4 });
    } else if (block.type === "code") {
      drawTextBlock(block.text, { font: mono, size: 8.5, lineHeight: 11.5, indent: 10, after: 8 });
    } else if (block.type === "quote") {
      drawTextBlock(block.text, { indent: 14, color: rgb(0.3, 0.32, 0.38), after: 8 });
    } else {
      drawTextBlock(block.text, { after: 7 });
      for (const link of Array.isArray(block.links) ? block.links.slice(0, 10) : []) {
        drawTextBlock(link, { size: 8, lineHeight: 10.5, indent: 8, color: rgb(0.2, 0.38, 0.72), after: 3 });
      }
    }
  }

  for (let index = 0; index < pages.length; index += 1) {
    pages[index].drawText(`${index + 1} / ${pages.length}`, {
      x: pageWidth - margin - 38,
      y: 20,
      size: 8,
      font: regular,
      color: rgb(0.45, 0.48, 0.54)
    });
  }
  pdfDocument.setTitle(title);
  pdfDocument.setCreator("Course Media Engine");
  pdfDocument.setProducer("pdf-lib 1.17.1");
  const bytes = await pdfDocument.save();
  const blob = new Blob([bytes], { type: "application/pdf" });
  const blobUrl = URL.createObjectURL(blob);
  activeBlobUrls.add(blobUrl);
  setTimeout(() => {
    if (!activeBlobUrls.delete(blobUrl)) return;
    URL.revokeObjectURL(blobUrl);
  }, 10 * 60_000);
  sendProgress(1, 1, "PDF preparado");
  return {
    ok: true,
    blobUrl,
    filename: `${sanitizeFilename(title)}.pdf`,
    warning: imageFailures ? `${imageFailures} imagen(es) no pudieron incluirse.` : null,
    pageCount: pages.length
  };
}

function startCanvaCapture(message) {
  const sessionId = String(message?.sessionId || "");
  const totalPages = Math.min(100, Math.max(1, Number(message?.totalPages) || 0));
  if (!sessionId || !totalPages) throw new Error("La sesión de captura de Canva no es válida.");
  canvaCaptureSessions.set(sessionId, {
    title: sanitizeFilename(message?.title || "Diseño de Canva"),
    totalPages,
    pages: new Map(),
    createdAt: Date.now()
  });
  setTimeout(() => canvaCaptureSessions.delete(sessionId), 10 * 60_000);
  return { ok: true, sessionId, totalPages };
}

function looksLikeCanvaLoadingBrand(context, width, height) {
  if (width < 180 || height < 160) return false;
  const pixels = context.getImageData(0, 0, width, height).data;
  const cornerPoints = [[2, 2], [width - 3, 2], [2, height - 3], [width - 3, height - 3]];
  const background = cornerPoints.reduce((total, [x, y]) => {
    const offset = (y * width + x) * 4;
    total[0] += pixels[offset];
    total[1] += pixels[offset + 1];
    total[2] += pixels[offset + 2];
    return total;
  }, [0, 0, 0]).map((value) => value / cornerPoints.length);
  const backgroundBrightness = (background[0] + background[1] + background[2]) / 3;
  if (backgroundBrightness > 70) return false;

  const step = Math.max(1, Math.floor(Math.sqrt(width * height / 90_000)));
  let sampled = 0;
  let backgroundMatches = 0;
  let borderSamples = 0;
  let borderMatches = 0;
  let cyan = 0;
  let violet = 0;
  let white = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const offset = (y * width + x) * 4;
      const red = pixels[offset];
      const green = pixels[offset + 1];
      const blue = pixels[offset + 2];
      const distance = Math.abs(red - background[0]) + Math.abs(green - background[1]) + Math.abs(blue - background[2]);
      const matches = distance < 42;
      sampled += 1;
      if (matches) backgroundMatches += 1;
      else {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      if (x < width * 0.08 || x > width * 0.92 || y < height * 0.08 || y > height * 0.92) {
        borderSamples += 1;
        if (matches) borderMatches += 1;
      }
      if (blue > 135 && green > 105 && blue - red > 35) cyan += 1;
      if (blue > 120 && red > 85 && blue - green > 18) violet += 1;
      if (red > 225 && green > 225 && blue > 225) white += 1;
    }
  }
  if (maxX < minX || maxY < minY) return false;
  const foregroundWidth = (maxX - minX + step) / width;
  const foregroundHeight = (maxY - minY + step) / height;
  const centerX = ((minX + maxX) / 2) / width;
  const centerY = ((minY + maxY) / 2) / height;
  return backgroundMatches / sampled > 0.72 &&
    borderMatches / Math.max(1, borderSamples) > 0.94 &&
    foregroundWidth > 0.16 && foregroundWidth < 0.52 &&
    foregroundHeight > 0.24 && foregroundHeight < 0.76 &&
    Math.abs(centerX - 0.5) < 0.12 && Math.abs(centerY - 0.5) < 0.12 &&
    cyan / sampled > 0.002 && violet / sampled > 0.002 && white / sampled > 0.002;
}

async function storeCanvaCapturePage(message) {
  const session = canvaCaptureSessions.get(String(message?.sessionId || ""));
  if (!session) throw new Error("La sesión de captura de Canva expiró.");
  const pageNumber = Number(message?.pageNumber) || 0;
  if (pageNumber < 1 || pageNumber > session.totalPages) throw new Error("El número de página de Canva no es válido.");
  if (!String(message?.screenshot || "").startsWith("data:image/png")) throw new Error("Chrome no devolvió una captura PNG válida.");

  const rect = message?.rect || {};
  const viewport = message?.viewport || {};
  const values = [rect.x, rect.y, rect.width, rect.height, viewport.width, viewport.height].map(Number);
  if (values.some((value) => !Number.isFinite(value)) || rect.width < 1 || rect.height < 1 || viewport.width < 1 || viewport.height < 1) {
    throw new Error("Las dimensiones de captura de Canva no son válidas.");
  }

  const screenshotBlob = await (await fetch(message.screenshot)).blob();
  const bitmap = await createImageBitmap(screenshotBlob);
  try {
    const scaleX = bitmap.width / Number(viewport.width);
    const scaleY = bitmap.height / Number(viewport.height);
    const sourceX = Math.max(0, Math.round(Number(rect.x) * scaleX));
    const sourceY = Math.max(0, Math.round(Number(rect.y) * scaleY));
    const sourceWidth = Math.min(bitmap.width - sourceX, Math.max(1, Math.round(Number(rect.width) * scaleX)));
    const sourceHeight = Math.min(bitmap.height - sourceY, Math.max(1, Math.round(Number(rect.height) * scaleY)));
    if (sourceWidth < 50 || sourceHeight < 50) throw new Error("El recorte de la página de Canva quedó vacío.");

    const canvas = document.createElement("canvas");
    canvas.width = sourceWidth;
    canvas.height = sourceHeight;
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, canvas.width, canvas.height);
    if (looksLikeCanvaLoadingBrand(context, canvas.width, canvas.height)) {
      const error = new Error("Canva todavía muestra su pantalla de carga; esperando el documento.");
      error.retryable = true;
      throw error;
    }
    const jpegBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("No se pudo comprimir la página de Canva.")), "image/jpeg", 0.94);
    });
    const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
    session.pages.set(pageNumber, { bytes, width: canvas.width, height: canvas.height });
    return { ok: true, pageNumber, storedPages: session.pages.size };
  } finally {
    bitmap.close();
  }
}

async function finishCanvaCapture(message) {
  const sessionId = String(message?.sessionId || "");
  const session = canvaCaptureSessions.get(sessionId);
  if (!session) throw new Error("La sesión de captura de Canva expiró.");
  if (session.pages.size !== session.totalPages) {
    throw new Error(`Solo se capturaron ${session.pages.size} de ${session.totalPages} páginas de Canva.`);
  }
  if (!globalThis.PDFLib?.PDFDocument) throw new Error("El motor PDF local no está disponible.");

  const pdfDocument = await globalThis.PDFLib.PDFDocument.create();
  for (let pageNumber = 1; pageNumber <= session.totalPages; pageNumber += 1) {
    const captured = session.pages.get(pageNumber);
    if (!captured) throw new Error(`Falta la página ${pageNumber} de Canva.`);
    sendProgress(pageNumber - 1, session.totalPages, `creando PDF de Canva ${pageNumber}/${session.totalPages}`);
    const image = await pdfDocument.embedJpg(captured.bytes);
    const page = pdfDocument.addPage([captured.width, captured.height]);
    page.drawImage(image, { x: 0, y: 0, width: captured.width, height: captured.height });
  }
  pdfDocument.setTitle(session.title);
  pdfDocument.setCreator("Course Media Engine");
  pdfDocument.setProducer("pdf-lib 1.17.1");
  const bytes = await pdfDocument.save();
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  activeBlobUrls.add(blobUrl);
  canvaCaptureSessions.delete(sessionId);
  setTimeout(() => {
    if (!activeBlobUrls.delete(blobUrl)) return;
    URL.revokeObjectURL(blobUrl);
  }, 10 * 60_000);
  sendProgress(1, 1, "PDF de Canva preparado");
  return {
    ok: true,
    blobUrl,
    filename: `${session.title}.pdf`,
    pageCount: session.totalPages,
    size: bytes.byteLength
  };
}

async function processDirectWebm(source) {
  if (!["mp4", "webm", "mov"].includes(source?.kind) || !isAllowedUrl(source.url)) {
    throw new Error("La fuente no es un archivo de video directo compatible.");
  }

  const candidates = [
    { url: source.url, kind: source.kind },
    ...(Array.isArray(source.alternatives) ? source.alternatives : [])
  ].filter((candidate, index, array) =>
    candidate?.url &&
    isAllowedUrl(candidate.url) &&
    array.findIndex((item) => item?.url === candidate.url) === index
  );

  let videoOnly = null;
  let audioOnly = null;
  let lastError = null;

  for (let index = 0; index < candidates.length; index += 1) {
    sendProgress(0, 1, `analizando fuente ${index + 1}/${candidates.length}`);
    try {
      if (candidates[index].kind === "hls") {
        return await processHlsCandidate(source, candidates[index]);
      }
      const inputBytes = await fetchDirectMedia(candidates[index].url);
      const converted = await remuxDirectToMp4(inputBytes);
      const expectedDuration = Number(candidates[index].duration || source.duration) || 0;
      const isShortPreview = converted.hasVideo && converted.duration > 0 && converted.duration < 8 && (
        expectedDuration > converted.duration + 5 ||
        candidates[index].preview ||
        candidates[index].url === source.url
      );

      if (isShortPreview) {
        lastError = new Error(`La fuente encontrada era solo una vista previa de ${converted.duration.toFixed(1)} segundos.`);
        continue;
      }

      if (converted.hasVideo && converted.hasAudio) {
        return createDownloadResult(source, converted.bytes);
      }
      if (converted.hasVideo && !videoOnly) videoOnly = converted;
      if (converted.hasAudio && !audioOnly) audioOnly = converted;
      if (videoOnly && audioOnly) break;
    } catch (error) {
      lastError = /unsupported or unrecognizable format/i.test(String(error?.message || ""))
        ? new Error("La fuente auxiliar no era un archivo multimedia completo.")
        : error;
    }
  }

  if (videoOnly && audioOnly) {
    sendProgress(1, 1, "uniendo video y audio directos");
    const combined = await muxSeparateMp4(videoOnly.bytes, audioOnly.bytes);
    return createDownloadResult(source, combined);
  }

  if (!videoOnly) {
    throw lastError || new Error("El proveedor no publicó una fuente directa que contenga el video completo.");
  }

  throw new Error(
    "La fuente directa no contiene audio. Reproduce la clase unos segundos y vuelve a analizar para detectar la pista completa."
  );
}

async function probeMediaPlaylist(playlistText, playlistUrl) {
  const playlist = parseMediaPlaylist(playlistText, playlistUrl);
  const sampleItems = playlist.fragmentedMp4
    ? [playlist.items.find((item) => item.init), playlist.items.find((item) => !item.init)].filter(Boolean)
    : playlist.items.slice(0, 1);
  if (sampleItems.length === 0) return {hasAudio: false, hasVideo: false};

  const parts = await downloadSegments(sampleItems);
  if (playlist.fragmentedMp4) return inspectMp4(concatenateParts(parts));

  const converted = transmuxTsToMp4(parts);
  return {hasAudio: converted.hasAudio, hasVideo: converted.hasVideo};
}

async function prepareSeparateAudioCandidate(candidate) {
  if (!candidate?.url || !isAllowedUrl(candidate.url)) return null;

  const kind = candidate.kind || directKindForUrl(candidate.url);
  if (kind !== "hls") {
    if (kind === "dash") return null;
    const bytes = await fetchDirectMedia(candidate.url);
    const converted = await remuxDirectToMp4(bytes);
    const isShortPreview = converted.hasVideo && converted.duration > 0 && converted.duration < 8;
    return converted.hasAudio && !isShortPreview ? converted : null;
  }

  let playlistUrl = candidate.url;
  let playlistText = await fetchPlaylist(playlistUrl);
  const selection = selectBestVariant(playlistText, playlistUrl);
  if (selection?.audioUrl) {
    playlistUrl = selection.audioUrl;
    playlistText = await fetchPlaylist(playlistUrl);
  } else if (selection?.url) {
    playlistUrl = selection.url;
    playlistText = await fetchPlaylist(playlistUrl);
  }

  const tracks = await probeMediaPlaylist(playlistText, playlistUrl);
  if (!tracks.hasAudio || (tracks.hasVideo && !candidate.audioHint && !selection?.audioUrl)) return null;

  const audio = await prepareMp4Track(playlistText, playlistUrl, "audio");
  return audio.hasAudio ? audio : null;
}

async function processHlsCandidate(source, candidate) {
  const originalPlaylistUrl = candidate.url;
  let playlistUrl = candidate.url;
  let playlistText;

  try {
    const normalizedUrl = new URL(playlistUrl);
    if (normalizedUrl.pathname.endsWith("-split.m3u8")) {
      normalizedUrl.pathname = normalizedUrl.pathname.replace(/-split\.m3u8$/, ".m3u8");
      playlistUrl = normalizedUrl.href;
    }
    playlistText = await fetchPlaylist(playlistUrl);
  } catch (error) {
    if (playlistUrl === candidate.url) throw error;
    playlistUrl = candidate.url;
    playlistText = await fetchPlaylist(playlistUrl);
  }
  const selection = selectBestVariant(playlistText, playlistUrl);
  let audioPlaylistUrl = null;

  if (selection) {
    playlistUrl = selection.url;
    audioPlaylistUrl = selection.audioUrl;
    playlistText = await fetchPlaylist(playlistUrl);
  }

  const video = await prepareMp4Track(playlistText, playlistUrl, "video");
  if (!video.hasVideo) throw new Error("La variante seleccionada no contiene una pista de video compatible.");
  let outputBytes = video.bytes;
  let hasAudio = video.hasAudio;

  if (!hasAudio && audioPlaylistUrl) {
    sendProgress(0, 1, "descargando pista de audio");
    const audioPlaylistText = await fetchPlaylist(audioPlaylistUrl);
    const audio = await prepareMp4Track(audioPlaylistText, audioPlaylistUrl, "audio");
    if (!audio.hasAudio) throw new Error("La pista separada no contiene audio compatible.");

    sendProgress(1, 1, "uniendo video y audio");
    outputBytes = await muxSeparateMp4(video.bytes, audio.bytes);
    hasAudio = true;
  }

  async function attachAudioFromCandidates(candidates) {
    const audioCandidates = candidates
      .filter((item, index, array) =>
        item?.url &&
        item.url !== playlistUrl &&
        array.findIndex((candidateItem) => candidateItem?.url === item.url) === index
      )
      .sort((a, b) => Number(Boolean(b.audioHint)) - Number(Boolean(a.audioHint)));

    for (let index = 0; index < audioCandidates.length; index += 1) {
      sendProgress(0, 1, `buscando pista de audio ${index + 1}/${audioCandidates.length}`);
      try {
        const audio = await prepareSeparateAudioCandidate(audioCandidates[index]);
        if (!audio) continue;

        sendProgress(1, 1, "uniendo video y audio");
        outputBytes = await muxSeparateMp4(video.bytes, audio.bytes);
        hasAudio = true;
        return true;
      } catch {
        // La siguiente fuente puede ser la pista de audio correcta.
      }
    }
    return false;
  }

  if (!hasAudio) {
    const audioCandidates = [
      originalPlaylistUrl !== playlistUrl
        ? { url: originalPlaylistUrl, kind: "hls", audioHint: Boolean(candidate.audioHint) }
        : null,
      ...(Array.isArray(source.alternatives) ? source.alternatives : [])
    ].filter(Boolean);
    await attachAudioFromCandidates(audioCandidates);
  }

  if (!hasAudio && extractLoomVideoIds(source).length) {
    sendProgress(0, 1, "consultando fuente oficial de Loom");
    const [transcodedUrl, rawUrl, graphqlUrl] = await Promise.all([
      fetchOfficialTranscodedUrl(source),
      fetchOfficialRawUrl(source),
      fetchOfficialGraphqlUrl(source)
    ]);
    const officialCandidates = [transcodedUrl, rawUrl, graphqlUrl]
      .filter(Boolean)
      .map((url) => ({ url, kind: directKindForUrl(url), audioHint: true }));
    await attachAudioFromCandidates(officialCandidates);
  }

  if (!hasAudio) {
    throw new Error("No se encontró todavía la pista de audio. Reproduce el video unos segundos y pulsa Buscar antes de descargar.");
  }

  return createDownloadResult(source, outputBytes);
}

async function processHls(source) {
  const candidates = [
    { url: source.url, kind: source.kind, audioHint: source.audioHint, pageUrl: source.pageUrl },
    ...(Array.isArray(source.alternatives) ? source.alternatives : [])
  ].filter((candidate, index, array) =>
    candidate?.url &&
    (candidate.kind === undefined || candidate.kind === "hls") &&
    array.findIndex((item) => item?.url === candidate.url) === index
  );

  let lastError = null;
  for (let index = 0; index < candidates.length; index += 1) {
    sendProgress(0, 1, `probando fuente ${index + 1}/${candidates.length}`);
    try {
      return await processHlsCandidate(source, candidates[index]);
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("No se encontró una fuente HLS descargable.");
}

async function processLoom(source) {
  if (!source || extractLoomVideoIds(source).length === 0) {
    throw new Error("No se encontró el identificador del video de Loom.");
  }
  sendProgress(0, 1, "consultando fuentes oficiales de Loom");
  const resolvedUrls = await Promise.all([
    fetchOfficialTranscodedUrl(source),
    fetchOfficialRawUrl(source),
    fetchOfficialGraphqlUrl(source)
  ]);
  const candidates = resolvedUrls
    .filter((url, index, array) => isAllowedUrl(url) && array.indexOf(url) === index)
    .map((url) => ({ url, kind: directKindForUrl(url), audioHint: false }));
  if (!candidates.length) {
    throw new Error("Loom no publicó una fuente accesible para esta sesión autorizada.");
  }

  let lastError = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    sendProgress(0, 1, `probando fuente Loom ${index + 1}/${candidates.length}`);
    try {
      if (candidate.kind === "hls") {
        return await processHls({
          ...source,
          ...candidate,
          alternatives: candidates.filter((item) => item.url !== candidate.url)
        });
      }
      if (candidate.kind === "dash" || candidate.kind === "audio") continue;
      return await processDirectWebm({
        ...source,
        url: candidate.url,
        kind: "webm",
        alternatives: candidates.filter((item) => item.url !== candidate.url)
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("No se encontró una fuente Loom descargable sin DRM.");
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "media:release") {
    if (activeBlobUrls.delete(message.blobUrl)) {
      URL.revokeObjectURL(message.blobUrl);
    }
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "canva:capture-start") {
    try {
      sendResponse(startCanvaCapture(message));
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || "No se pudo iniciar la captura de Canva." });
    }
    return;
  }

  if (message?.type === "canva:capture-page") {
    storeCanvaCapturePage(message).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, retryable: Boolean(error?.retryable), error: error?.message || "No se pudo guardar una página de Canva." });
    });
    return true;
  }

  if (message?.type === "canva:capture-finish") {
    finishCanvaCapture(message).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error?.message || "No se pudo crear el PDF de Canva." });
    });
    return true;
  }

  if (message?.type === "canva:capture-abort") {
    canvaCaptureSessions.delete(String(message?.sessionId || ""));
    sendResponse({ ok: true });
    return;
  }

  if (["direct-webm:process", "direct-media:process"].includes(message?.type)) {
    processDirectWebm(message.source).then(sendResponse).catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || "No se pudo convertir el archivo WebM a MP4."
      });
    });
    return true;
  }

  if (message?.type === "loom:process") {
    processLoom(message.source).then(sendResponse).catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || "No se pudo preparar el video de Loom."
      });
    });
    return true;
  }

  if (message?.type === "pdf:process") {
    processPdf(message.document).then(sendResponse).catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || "No se pudo generar el PDF."
      });
    });
    return true;
  }

  if (message?.type === "resource:resolve") {
    processResource(message.resource).then(sendResponse).catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || "No se pudo resolver el archivo adjunto."
      });
    });
    return true;
  }

  if (message?.type !== "hls:process") return;

  processHls(message.source).then(sendResponse).catch((error) => {
    sendResponse({
      ok: false,
      error: error?.message || "No se pudo procesar la transmisión HLS."
    });
  });
  return true;
});
