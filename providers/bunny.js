import { kindFromUrl, safeUrl } from "../core/url.js";

export const bunnyAdapter = {
  id: "bunny",
  matches(candidate) {
    const host = safeUrl(candidate?.url)?.hostname || "";
    return host.endsWith("bunnycdn.com") || host.endsWith("b-cdn.net");
  },
  normalize(candidate) {
    const url = safeUrl(candidate?.url);
    const kind = candidate.kind || kindFromUrl(url?.href);
    if (!url || !kind) return [];
    return [{
      ...candidate,
      url: url.href,
      kind,
      provider: "bunny",
      direct: !["hls", "webm", "dash"].includes(kind),
      label: candidate.label || (kind === "hls" ? "Bunny Stream · HLS" : "Bunny Stream · MP4")
    }];
  }
};
