import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createJobRecord, mergeJobObservations } from "../core/job-store.js";
import { normalizeObservation, registeredProviders } from "../providers/registry.js";
import { rejectionFor, selectBestMedia } from "../core/source-selector.js";

test("mantiene fuentes aisladas entre trabajos, pestañas y frames", () => {
  const first = createJobRecord({ id: "job-a", tabId: 10, title: "Curso A", pageUrl: "https://a.example/lesson" });
  const second = createJobRecord({ id: "job-b", tabId: 11, title: "Curso B", pageUrl: "https://b.example/lesson" });
  const mergedA = mergeJobObservations(first, 0, [{ url: "https://cdn.example/a.mp4", kind: "mp4", provider: "generic-html5" }]);
  const mergedB = mergeJobObservations(second, 3, [{ url: "https://cdn.example/b.m3u8", kind: "hls", provider: "generic-html5" }]);
  assert.equal(Object.values(mergedA.sources)[0].jobId, "job-a");
  assert.equal(Object.values(mergedA.sources)[0].tabId, 10);
  assert.equal(Object.values(mergedA.sources)[0].frameId, 0);
  assert.equal(Object.values(mergedB.sources)[0].jobId, "job-b");
  assert.equal(Object.values(mergedB.sources)[0].frameId, 3);
  assert.equal(Object.values(mergedA.sources).some((source) => source.url.includes("b.m3u8")), false);
});

test("Mux convierte una referencia pública del player en HLS", () => {
  const [source] = normalizeObservation({ url: "https://player.mux.com/abc123", kind: "provider", title: "Lección" });
  assert.equal(source.provider, "mux");
  assert.equal(source.kind, "hls");
  assert.equal(source.url, "https://stream.mux.com/abc123.m3u8");
});

test("Wistia convierte un iframe en la lista HLS principal", () => {
  const [source] = normalizeObservation({ url: "https://fast.wistia.net/embed/iframe/e4a27b971d", kind: "provider" });
  assert.equal(source.provider, "wistia");
  assert.equal(source.url, "https://fast.wistia.com/embed/medias/e4a27b971d.m3u8");
});

test("Bunny conserva el fallback MP4 observado", () => {
  const [source] = normalizeObservation({ url: "https://vz-example.b-cdn.net/id/play_720p.mp4", kind: "mp4" });
  assert.equal(source.provider, "bunny");
  assert.equal(source.direct, true);
});

test("Vimeo y Cloudflare quedan bloqueados sin conexión de propietario", () => {
  const [source] = normalizeObservation({ url: "https://player.vimeo.com/video/123", kind: "provider" });
  assert.equal(source.provider, "vimeo-owner");
  assert.equal(rejectionFor(source).code, "unauthorized");
});

test("prioriza HLS completo sobre un preview MP4", () => {
  const selected = selectBestMedia([
    { id: "preview", kind: "mp4", preview: true, height: 1080 },
    { id: "full", kind: "hls", preview: false, height: 720 }
  ]);
  assert.equal(selected.id, "full");
});

test("rechaza DRM, cifrado, directos y DASH con una causa visible", () => {
  assert.equal(rejectionFor({ kind: "mp4", drm: true }).code, "drm");
  assert.equal(rejectionFor({ kind: "hls", encrypted: true }).code, "encrypted");
  assert.equal(rejectionFor({ kind: "hls", live: true }).code, "live");
  assert.equal(rejectionFor({ kind: "dash" }).code, "dash");
});

test("expone el conjunto inicial de adaptadores", () => {
  assert.deepEqual(registeredProviders(), ["mux", "wistia", "bunny", "loom", "owner-official", "generic-html5"]);
});

test("registra el lote Skool persistente y sus tres modos", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const popup = fs.readFileSync(new URL("../popup/popup.html", import.meta.url), "utf8");
  const background = fs.readFileSync(new URL("../background.js", import.meta.url), "utf8");
  const skoolScripts = manifest.content_scripts.find((entry) => entry.matches.some((match) => match.includes("skool.com")))?.js || [];
  assert.ok(skoolScripts.includes("content/skool-course.js"));
  assert.match(background, /import "\.\/skool-batch-worker\.js"/);
  assert.deepEqual([...popup.matchAll(/name="download-mode" value="([^"]+)"/g)].map((match) => match[1]), ["all", "resources", "downloadable"]);
});

test("Canva usa el flujo oficial y no acepta logos o manifiestos como documentos", () => {
  const worker = fs.readFileSync(new URL("../skool-batch-worker.js", import.meta.url), "utf8");
  const processor = fs.readFileSync(new URL("../offscreen/processor.js", import.meta.url), "utf8");
  const content = fs.readFileSync(new URL("../content/skool-course.js", import.meta.url), "utf8");
  assert.match(worker, /downloadCanvaOfficialPdf/);
  assert.match(worker, /PDF Standard ni PDF Print/);
  assert.match(worker, /hasWatermark/);
  assert.match(processor, /looksLikeCanvaLoadingBrand/);
  assert.match(processor, /providerLanding && imagePattern\.test\(url\)/);
  assert.doesNotMatch(content, /ods\|odp\|json\|xml/);
});
