import { kindFromUrl, safeUrl } from "../core/url.js";

function playbackIdFrom(value) {
  const url = safeUrl(value);
  if (!url) return null;
  if (url.hostname === "player.mux.com") return url.pathname.split("/").filter(Boolean)[0] || null;
  if (url.hostname === "stream.mux.com") return url.pathname.split("/").filter(Boolean)[0]?.replace(/\.(?:m3u8|mp4)$/i, "") || null;
  return null;
}

export const muxAdapter = {
  id: "mux",
  matches(candidate) {
    const url = safeUrl(candidate?.url);
    return Boolean(url && (url.hostname.endsWith("mux.com") || url.hostname.endsWith("muxed.dev")));
  },
  normalize(candidate) {
    const url = safeUrl(candidate?.url);
    if (!url) return [];
    const kind = candidate.kind || kindFromUrl(url.href);
    if (kind && kind !== "provider") {
      return [{ ...candidate, url: url.href, kind, provider: "mux", direct: kind !== "hls", label: candidate.label || "Video de Mux" }];
    }
    const playbackId = playbackIdFrom(url.href);
    if (!playbackId) return [];
    const token = url.searchParams.get("token") || url.searchParams.get("playback-token");
    const hls = new URL(`https://stream.mux.com/${playbackId}.m3u8`);
    if (token) hls.searchParams.set("token", token);
    return [{
      ...candidate,
      url: hls.href,
      kind: "hls",
      provider: "mux",
      direct: false,
      label: "Video de Mux · HLS"
    }];
  }
};
