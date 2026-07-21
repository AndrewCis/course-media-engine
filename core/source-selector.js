import { REJECTION_MESSAGES, SOURCE_STATES } from "./constants.js";

export function rejectionFor(source) {
  if (source?.drm) return { code: "drm", message: REJECTION_MESSAGES.drm };
  if (source?.encrypted) return { code: "encrypted", message: REJECTION_MESSAGES.encrypted };
  if (source?.live) return { code: "live", message: REJECTION_MESSAGES.live };
  if (source?.kind === "dash") return { code: "dash", message: REJECTION_MESSAGES.dash };
  if (source?.ownerOnly && !source?.ownerAuthorized) return { code: "unauthorized", message: REJECTION_MESSAGES.unauthorized };
  return null;
}

export function scoreSource(source) {
  if (!source || rejectionFor(source)) return -100000;
  let score = 0;
  if (source.kind === "hls") score += 600;
  if (source.kind === "mp4") score += 500;
  if (source.kind === "webm" || source.kind === "mov") score += 420;
  if (source.kind === "loom") score += 550;
  if (source.kind === "audio") score += 100;
  if (source.preview) score -= 900;
  score += Math.min(300, Number(source.height || 0) / 4);
  score += Math.min(180, Number(source.duration || 0) / 20);
  if (source.provider && source.provider !== "generic-html5") score += 35;
  return score;
}

export function selectBestMedia(sources) {
  return [...(sources || [])]
    .filter((source) => !["subtitle", "attachment", "image"].includes(source.kind))
    .filter((source) => source.state !== SOURCE_STATES.REJECTED)
    .sort((left, right) => scoreSource(right) - scoreSource(left))[0] || null;
}
