import { kindFromUrl, safeUrl } from "../core/url.js";

function hashedId(value) {
  const text = String(value || "");
  return text.match(/\/(?:medias|iframe)\/([a-z0-9]{6,32})/i)?.[1] ||
    text.match(/wistia_async_([a-z0-9]{6,32})/i)?.[1] || null;
}

export const wistiaAdapter = {
  id: "wistia",
  matches(candidate) {
    const host = safeUrl(candidate?.url)?.hostname || "";
    return host.endsWith("wistia.com") || host.endsWith("wistia.net") || host.endsWith("wi.st");
  },
  normalize(candidate) {
    const url = safeUrl(candidate?.url);
    if (!url) return [];
    const kind = candidate.kind || kindFromUrl(url.href);
    if (kind && kind !== "provider") {
      return [{ ...candidate, url: url.href, kind, provider: "wistia", direct: kind !== "hls", label: candidate.label || "Video de Wistia" }];
    }
    const id = hashedId(url.href);
    if (!id) return [];
    return [{
      ...candidate,
      url: `https://fast.wistia.com/embed/medias/${id}.m3u8`,
      kind: "hls",
      provider: "wistia",
      direct: false,
      label: "Video de Wistia · HLS"
    }];
  }
};
