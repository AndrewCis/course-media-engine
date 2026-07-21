const MEDIA_EXTENSIONS = Object.freeze({
  ".m3u8": "hls",
  ".mp4": "mp4",
  ".webm": "webm",
  ".mov": "mov",
  ".m4a": "audio",
  ".aac": "audio",
  ".mp3": "audio",
  ".ogg": "audio",
  ".wav": "audio",
  ".vtt": "subtitle",
  ".srt": "subtitle",
  ".mpd": "dash"
});

export function safeUrl(value, base) {
  try {
    const url = new URL(String(value || ""), base);
    if (!["https:", "http:"].includes(url.protocol)) return null;
    if (url.protocol === "http:" && !["localhost", "127.0.0.1"].includes(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

export function kindFromUrl(value) {
  const url = safeUrl(value);
  if (!url) return null;
  const path = url.pathname.toLowerCase();
  for (const [extension, kind] of Object.entries(MEDIA_EXTENSIONS)) {
    if (path.endsWith(extension)) return kind;
  }
  if (/embed\/iframe\/[a-z0-9]+/i.test(path) && /wistia\.(?:com|net)$/i.test(url.hostname)) return "provider";
  if (/player\.mux\.com$/i.test(url.hostname)) return "provider";
  if (/(?:loom\.com)$/i.test(url.hostname) && /\/(?:share|embed)\//i.test(path)) return "provider";
  return null;
}

export function sourceFingerprint(source) {
  const normalized = safeUrl(source?.url)?.href || String(source?.url || "");
  return [source?.provider || "generic-html5", source?.kind || "unknown", normalized].join("|");
}

export function originPattern(value) {
  const url = safeUrl(value);
  return url ? `${url.protocol}//${url.host}/*` : null;
}

export function sanitizePart(value, fallback = "Sin nombre") {
  const clean = String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  return (clean || fallback).slice(0, 140);
}

export function extensionFor(source) {
  return {
    mp4: "mp4",
    webm: "mp4",
    mov: "mov",
    hls: "mp4",
    loom: "mp4",
    audio: safeUrl(source?.url)?.pathname.split(".").pop()?.toLowerCase() || "m4a",
    subtitle: safeUrl(source?.url)?.pathname.split(".").pop()?.toLowerCase() || "vtt"
  }[source?.kind] || safeUrl(source?.url)?.pathname.split(".").pop()?.toLowerCase() || "bin";
}
