import { kindFromUrl, safeUrl } from "../core/url.js";

export const genericHtml5Adapter = {
  id: "generic-html5",
  matches(candidate) {
    return Boolean(kindFromUrl(candidate?.url) || candidate?.kind === "attachment" || candidate?.kind === "image");
  },
  normalize(candidate) {
    const url = safeUrl(candidate?.url, candidate?.pageUrl);
    if (!url) return [];
    const kind = candidate.kind || kindFromUrl(url.href);
    if (!kind) return [];
    return [{
      ...candidate,
      url: url.href,
      kind,
      provider: "generic-html5",
      direct: !["hls", "webm", "dash"].includes(kind),
      label: candidate.label || {
        hls: "Video HLS",
        mp4: "Video MP4",
        webm: "Video WebM",
        mov: "Video MOV",
        audio: "Pista de audio",
        subtitle: "Subtítulo",
        attachment: "Archivo adjunto",
        image: "Imagen"
      }[kind] || "Fuente multimedia"
    }];
  }
};
