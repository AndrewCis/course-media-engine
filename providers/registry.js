import { bunnyAdapter } from "./bunny.js";
import { genericHtml5Adapter } from "./generic-html5.js";
import { loomAdapter } from "./loom.js";
import { muxAdapter } from "./mux.js";
import { ownerOnlyAdapter } from "./owner-only.js";
import { wistiaAdapter } from "./wistia.js";

const adapters = [muxAdapter, wistiaAdapter, bunnyAdapter, loomAdapter, ownerOnlyAdapter, genericHtml5Adapter];

export function normalizeObservation(candidate) {
  const adapter = adapters.find((item) => item.matches(candidate));
  return adapter ? adapter.normalize(candidate) : [];
}

export function normalizeObservations(candidates) {
  return (candidates || []).flatMap(normalizeObservation);
}

export function registeredProviders() {
  return adapters.map((adapter) => adapter.id);
}
