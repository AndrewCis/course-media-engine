import { safeUrl } from "../core/url.js";

function loomId(value) {
  return String(value || "").match(/\/(?:share|embed|v)\/([a-f0-9-]{20,40})(?:[/?#]|$)/i)?.[1] || null;
}

export const loomAdapter = {
  id: "loom",
  matches(candidate) {
    return (safeUrl(candidate?.url)?.hostname || "").endsWith("loom.com");
  },
  normalize(candidate) {
    const url = safeUrl(candidate?.url);
    const id = loomId(url?.href);
    if (!url || !id) return [];
    return [{
      ...candidate,
      url: url.href,
      kind: "loom",
      provider: "loom",
      direct: false,
      loomVideoIds: [id],
      label: "Video alojado en Loom"
    }];
  }
};
