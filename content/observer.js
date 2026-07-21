(() => {
  if (globalThis.__courseMediaEngineObserver) {
    globalThis.__courseMediaEngineObserver.scan();
    return;
  }

  const observations = new Map();
  let sendTimer = null;
  const startedAt = performance.now();

  function safeUrl(value) {
    try {
      const url = new URL(String(value || ""), location.href);
      if (!["https:", "http:"].includes(url.protocol) || url.href.startsWith("blob:")) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function pageTitle() {
    return String(
      document.querySelector('meta[property="og:title"]')?.content ||
      document.querySelector("main h1")?.textContent ||
      document.title ||
      "Página sin título"
    ).replace(/\s+/g, " ").trim();
  }

  function platform() {
    const host = location.hostname;
    if (/(^|\.)skool\.com$/i.test(host)) return "skool";
    if (/(^|\.)kajabi\.com$/i.test(host)) return "kajabi";
    if (/(^|\.)teachable\.com$/i.test(host)) return "teachable";
    if (/(^|\.)thinkific\.com$/i.test(host)) return "thinkific";
    if (/(^|\.)podia\.com$/i.test(host)) return "podia";
    if (/(^|\.)circle\.so$/i.test(host)) return "circle";
    if (/(^|\.)learnworlds\.com$/i.test(host)) return "learnworlds";
    if (/wordpress|learndash/i.test(document.documentElement.innerHTML.slice(0, 250000))) return "wordpress-learndash";
    return "generic-page";
  }

  function mediaKind(value) {
    const path = new URL(value).pathname.toLowerCase();
    if (path.endsWith(".m3u8")) return "hls";
    if (path.endsWith(".mp4")) return "mp4";
    if (path.endsWith(".webm")) return "webm";
    if (path.endsWith(".mov")) return "mov";
    if (/\.(?:m4a|aac|mp3|ogg|wav)$/.test(path)) return "audio";
    if (/\.(?:vtt|srt)$/.test(path)) return "subtitle";
    if (path.endsWith(".mpd")) return "dash";
    if (/\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|epub)$/.test(path)) return "attachment";
    return null;
  }

  function providerReference(value) {
    const url = new URL(value);
    if (url.hostname === "player.mux.com") return true;
    if (/(?:wistia\.(?:com|net)|wi\.st)$/i.test(url.hostname) && /\/(?:medias|iframe)\//i.test(url.pathname)) return true;
    if (/(^|\.)loom\.com$/i.test(url.hostname) && /\/(?:share|embed|v)\//i.test(url.pathname)) return true;
    if (/(^|\.)vimeo\.com$/i.test(url.hostname)) return true;
    if (/(?:videodelivery\.net|cloudflarestream\.com)$/i.test(url.hostname)) return true;
    return false;
  }

  function add(value, details = {}) {
    const url = safeUrl(value);
    if (!url) return;
    const kind = details.kind || mediaKind(url) || (providerReference(url) ? "provider" : null);
    if (!kind) return;
    const key = `${kind}|${url}`;
    const prior = observations.get(key) || {};
    observations.set(key, {
      ...prior,
      ...details,
      url,
      kind,
      title: pageTitle(),
      pageUrl: location.href,
      preview: details.preview ?? /(?:preview|teaser|trailer|thumbnail|thumb|storyboard|sprite|poster)/i.test(new URL(url).pathname),
      drm: Boolean(details.drm),
      observedAt: new Date().toISOString()
    });
    scheduleSend();
  }

  function scanElements() {
    for (const media of document.querySelectorAll("video, audio")) {
      const details = {
        width: media.videoWidth || 0,
        height: media.videoHeight || 0,
        duration: Number.isFinite(media.duration) ? media.duration : 0,
        drm: Boolean(media.mediaKeys)
      };
      add(media.currentSrc, details);
      add(media.src, details);
      for (const source of media.querySelectorAll("source[src]")) add(source.src, details);
      for (const track of media.querySelectorAll("track[src]")) add(track.src, { kind: "subtitle", label: track.label || track.srclang || "Subtítulo" });
    }

    for (const frame of document.querySelectorAll("iframe[src]")) add(frame.src);
    for (const item of document.querySelectorAll('meta[property^="og:video"], meta[name="twitter:player:stream"], link[rel="preload"][as="video"]')) {
      add(item.content || item.href);
    }

    for (const image of document.querySelectorAll("main img[src], article img[src], [class*='lesson' i] img[src]")) {
      const width = image.naturalWidth || Number(image.getAttribute("width")) || 0;
      const height = image.naturalHeight || Number(image.getAttribute("height")) || 0;
      if (width && height && width * height < 40000) continue;
      add(image.currentSrc || image.src, { kind: "image", label: image.alt || "Imagen de la lección", width, height });
    }

    const resourceContainer = /resource|recurso|download|descarga|attachment|adjunto|material/i;
    for (const anchor of document.querySelectorAll("a[href]")) {
      const url = safeUrl(anchor.href);
      if (!url) continue;
      const kind = mediaKind(url);
      const context = `${anchor.textContent || ""} ${anchor.getAttribute("download") || ""} ${anchor.closest("section, article, div")?.getAttribute("class") || ""}`;
      if (kind === "attachment" || anchor.hasAttribute("download") || resourceContainer.test(context)) {
        add(url, { kind: kind || "attachment", label: String(anchor.textContent || "Archivo adjunto").replace(/\s+/g, " ").trim() });
      }
    }
  }

  function scanEmbeddedData() {
    const pattern = /https?:\\?\/\\?\/[\w.-]+[^\s"'<>\\]*?\.(?:m3u8|mp4|webm|mov|mpd|m4a|aac|mp3|vtt|srt)(?:\?[^\s"'<>\\]*)?/gi;
    for (const script of document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__, script')) {
      const raw = script.textContent || "";
      if (!raw || raw.length > 2000000) continue;
      const normalized = raw.replaceAll("\\u0026", "&").replaceAll("\\/", "/");
      for (const match of normalized.matchAll(pattern)) add(match[0]);
    }
  }

  function scanPerformance(entries = performance.getEntriesByType("resource")) {
    for (const entry of entries) {
      if (entry.startTime + 1000 < startedAt) continue;
      add(entry.name);
    }
  }

  function scan() {
    scanElements();
    scanEmbeddedData();
    scanPerformance();
  }

  function scheduleSend() {
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      chrome.runtime.sendMessage({
        type: "engine:observations",
        page: { title: pageTitle(), url: location.href, platform: platform() },
        observations: [...observations.values()]
      }).catch(() => {});
    }, 180);
  }

  const mutationObserver = new MutationObserver(() => scanElements());
  mutationObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "href"] });

  try {
    const resourceObserver = new PerformanceObserver((list) => scanPerformance(list.getEntries()));
    resourceObserver.observe({ type: "resource", buffered: true });
  } catch {
    // El escaneo periódico conserva compatibilidad con navegadores antiguos.
  }

  const interval = setInterval(scan, 2500);
  globalThis.__courseMediaEngineObserver = { scan, stop: () => { clearInterval(interval); mutationObserver.disconnect(); } };
  scan();
})();
