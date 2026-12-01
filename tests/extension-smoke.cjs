const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const extensionPath = path.resolve(__dirname, "..");
const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const workerSource = fs.readFileSync(path.join(extensionPath, "skool-batch-worker.js"), "utf8");
const canvaInteractionSource = workerSource.slice(
  workerSource.indexOf("function interactWithCanvaDownload"),
  workerSource.indexOf("\nasync function runCanvaUiAction")
);

async function main() {
  const server = http.createServer((request, response) => {
    if (request.url === "/canva-mock") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>Diseño de prueba</title>
        <button id="share" aria-label="Compartir">Compartir</button>
        <div id="share-menu" role="menu" hidden><button id="open-download">Descargar</button></div>
        <div id="download-panel" role="dialog" hidden>
          <label>Tipo de archivo <select aria-label="Tipo de archivo"><option value="png">PNG</option><option value="pdf">PDF estándar</option></select></label>
          <button id="final-download" aria-label="Exportar diseño" data-testid="download-button" disabled>Descargar 2 páginas</button>
          <button id="watermark">Descargar borrador con marca de agua</button>
        </div>
        <script>
          share.onclick = () => document.querySelector('#share-menu').hidden = false;
          document.querySelector('#open-download').onclick = () => {
            document.querySelector('#share-menu').hidden = true;
            document.querySelector('#download-panel').hidden = false;
            setTimeout(() => document.querySelector('#final-download').disabled = false, 50);
          };
          window.finalDownloadClicks = 0;
          document.querySelector('#final-download').onclick = () => window.finalDownloadClicks += 1;
        </script>`);
      return;
    }
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>Curso autorizado de prueba</title>
        <aside><a href="/classroom/leccion-uno">Lección uno</a><a href="/classroom/leccion-dos">Lección dos</a></aside>
        <main><h1>Lección uno</h1>
        <video controls src="/lesson.mp4"></video>
        <section class="resources"><a href="/guide.pdf">Guía de trabajo</a></section></main>
        <script>fetch('/live.m3u8').catch(() => {})</script>`);
      return;
    }
    if (request.url === "/live.m3u8") {
      response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      response.end("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2,\nsegment.ts\n");
      return;
    }
    response.writeHead(200, { "content-type": request.url.endsWith(".pdf") ? "application/pdf" : "video/mp4" });
    response.end(Buffer.from("fixture"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "course-media-engine-"));

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: edgePath,
    headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
  });
  try {
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 15000 });
    worker.on("console", (message) => console.log("worker:", message.type(), message.text()));
    worker.on("close", () => console.log("worker: closed"));
    const extensionId = new URL(worker.url()).host;
    const canvaMock = await context.newPage();
    await canvaMock.goto(`http://127.0.0.1:${port}/canva-mock`);
    await canvaMock.addScriptTag({ content: canvaInteractionSource });
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("open-share"))).ok, true);
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("open-download"))).ok, true);
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("open-format"))).selected, true);
    assert.equal(await canvaMock.locator("select").inputValue(), "pdf");
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("verify-pdf"))).ok, true);
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("submit-download"))).ok, false);
    await canvaMock.waitForFunction(() => !document.querySelector('#final-download').disabled);
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("submit-download"))).ok, true);
    assert.equal(await canvaMock.evaluate(() => window.finalDownloadClicks), 1);
    assert.equal((await canvaMock.evaluate(() => interactWithCanvaDownload("watermark"))).ok, true);
    await canvaMock.close();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.locator("#scan").click();
    try {
      await popup.waitForFunction(() => document.querySelectorAll(".source").length >= 2, null, { timeout: 15000 });
    } catch (error) {
      console.log("popup status:", await popup.locator("#status").innerText());
      console.log("popup body:", await popup.locator("body").innerText());
      console.log("permissions:", await popup.evaluate(() => chrome.permissions.getAll()));
      console.log("jobs:", await popup.evaluate(() => chrome.runtime.sendMessage({ type: "engine:list" })));
      throw error;
    }
    const sourceText = await popup.locator(".sources").innerText();
    assert.match(sourceText, /Video de la lección/i);
    assert.match(sourceText, /Guía de trabajo/i);
    assert.doesNotMatch(sourceText, /HTML5|Loom|Mux|Wistia|Bunny|Video HLS|Video MP4/i);
    const jobMeta = await popup.locator(".job .meta").innerText();
    assert.match(jobMeta, /2 fuentes/);
    assert.match(jobMeta, /2 seleccionadas/);
    assert.deepEqual(await popup.locator("input[name='download-mode']").evaluateAll((items) => items.map((item) => item.value)), ["all", "resources", "downloadable"]);
    await popup.locator("input[name='download-mode'][value='resources'] + span").click();
    const persistedMode = await popup.evaluate(() => chrome.storage.local.get("courseMediaDownloadModeV1"));
    assert.equal(persistedMode.courseMediaDownloadModeV1, "resources");
    const inventory = await popup.evaluate(async (targetUrl) => {
      const [tab] = await chrome.tabs.query({ url: `${targetUrl}*` });
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ["content/skool-course.js"] });
      return chrome.tabs.sendMessage(tab.id, { type: "course:inventory" }, { frameId: 0 });
    }, `http://127.0.0.1:${port}/`);
    assert.equal(inventory.ok, true);
    assert.deepEqual(inventory.lessons.map((lesson) => lesson.title), ["Lección uno", "Lección dos"]);
    const resourceRow = popup.locator(".source").filter({ hasText: "Guía de trabajo" });
    const resourceSelection = resourceRow.locator(".source-select");
    assert.equal(await resourceSelection.getAttribute("aria-pressed"), "true");
    await resourceSelection.click();
    await popup.waitForFunction(() => document.querySelector(".job .meta")?.textContent.includes("1 seleccionada"));
    assert.equal(await resourceSelection.getAttribute("aria-pressed"), "false");
    await resourceSelection.click();
    await popup.waitForFunction(() => document.querySelector(".job .meta")?.textContent.includes("2 seleccionadas"));
    const videoRow = popup.locator(".source").filter({ hasText: "Video de la lección" });
    await videoRow.locator(".source-action").click();
    await popup.waitForFunction(async () => {
      const response = await chrome.runtime.sendMessage({ type: "engine:list" });
      return response.jobs.some((job) => Object.values(job.sources || {}).some((source) => source.kind === "hls" && source.state === "failed"));
    }, null, { timeout: 15000 });
    const validator = await context.newPage();
    await validator.goto(`chrome-extension://${extensionId}/offscreen/offscreen.html`);
    const loadingCaptureDetected = await validator.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 612;
      canvas.height = 360;
      const context = canvas.getContext("2d");
      context.fillStyle = "#202020";
      context.fillRect(0, 0, canvas.width, canvas.height);
      const gradient = context.createLinearGradient(210, 85, 385, 275);
      gradient.addColorStop(0, "#08c8d2");
      gradient.addColorStop(0.52, "#378be8");
      gradient.addColorStop(1, "#7025ed");
      context.fillStyle = gradient;
      context.beginPath();
      context.arc(306, 180, 96, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "#ffffff";
      context.font = "150px Georgia";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText("C", 306, 178);
      return looksLikeCanvaLoadingBrand(context, canvas.width, canvas.height);
    });
    assert.equal(loadingCaptureDetected, true);
    await validator.close();
    await popup.screenshot({ path: path.join(__dirname, "popup-smoke.png"), fullPage: true });
    await popup.locator("#theme-toggle").click();
    assert.equal(await popup.locator("html").getAttribute("data-theme"), "dark");
    await popup.waitForTimeout(150);
    await popup.screenshot({ path: path.join(__dirname, "popup-smoke-dark.png"), fullPage: true });
    const persistedTheme = await popup.evaluate(() => chrome.storage.local.get("courseMediaThemeV1"));
    assert.equal(persistedTheme.courseMediaThemeV1, "dark");
    await popup.setViewportSize({ width: 140, height: 700 });
    const narrowBodyWidth = await popup.evaluate(() => Number.parseFloat(getComputedStyle(document.body).width));
    assert.equal(narrowBodyWidth, 430, "El popup debe conservar 430 px aunque el viewport provisional sea estrecho.");
    console.log(`Extension smoke OK (${extensionId})`);
  } finally {
    await context.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
