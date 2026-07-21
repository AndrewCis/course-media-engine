import { safeUrl } from "../core/url.js";

export const ownerOnlyAdapter = {
  id: "owner-official",
  matches(candidate) {
    const host = safeUrl(candidate?.url)?.hostname || "";
    return host.endsWith("vimeo.com") || host.endsWith("videodelivery.net") || host.endsWith("cloudflarestream.com");
  },
  normalize(candidate) {
    const url = safeUrl(candidate?.url);
    if (!url) return [];
    const provider = url.hostname.endsWith("vimeo.com") ? "vimeo-owner" : "cloudflare-owner";
    return [{
      ...candidate,
      url: url.href,
      kind: candidate.kind || "provider",
      provider,
      ownerOnly: true,
      ownerAuthorized: false,
      direct: false,
      label: provider === "vimeo-owner" ? "Vimeo · conexión del propietario requerida" : "Cloudflare Stream · descarga del propietario requerida"
    }];
  }
};
