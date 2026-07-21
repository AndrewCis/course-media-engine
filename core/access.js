import { originPattern, safeUrl } from "./url.js";

const PROVIDER_PATTERNS = Object.freeze({
  mux: ["https://*.mux.com/*", "https://*.muxed.dev/*"],
  wistia: ["https://*.wistia.com/*", "https://*.wistia.net/*", "https://*.wi.st/*"],
  bunny: ["https://*.bunnycdn.com/*", "https://*.b-cdn.net/*"],
  loom: ["https://*.loom.com/*", "https://*.loomcdn.com/*", "https://*.cloudfront.net/*"]
});

export function accessPatternsFor(source) {
  const patterns = new Set(PROVIDER_PATTERNS[source?.provider] || []);
  const direct = originPattern(source?.url);
  if (direct) patterns.add(direct);
  for (const alternative of source?.alternatives || []) {
    const pattern = originPattern(alternative?.url);
    if (pattern) patterns.add(pattern);
  }
  return [...patterns];
}

export function pageAccessPattern(value) {
  const url = safeUrl(value);
  return url ? `${url.protocol}//${url.host}/*` : null;
}
