# Course Media Engine

**A browser extension (Manifest V3) for exporting course content you own or are authorized to
keep — video, PDFs and attachments — with the course's structure intact.**

Version 0.3.4-alpha · Chrome and Edge · JavaScript, no build step

> **Español:** la descripción original en español está en [`README.es.md`](README.es.md).

<p>
  <img src="tests/popup-smoke.png" alt="Popup, light theme" width="300">
  <img src="tests/popup-smoke-dark.png" alt="Popup, dark theme" width="300">
</p>

## What it does

Open a lesson, press **Analizar** (*analyze this tab*; the interface is in Spanish), and the extension lists what the page actually
contains: the lesson video in its best available quality, linked PDFs, subtitles and
attachments. You pick what to keep and it is saved locally, organized by chapter and lesson.

- **Video sources:** direct MP4/MOV/audio files, plus unencrypted HLS (VOD) and WebM, which are
  processed into MP4 locally in the browser.
- **Providers:** Mux, Wistia, Bunny Stream, Loom and generic HTML5 players. Vimeo and Cloudflare
  Stream are detected but left to an official owner connection.
- **Whole-course export on Skool:** inventories modules and lessons, walks them one by one, keeps
  the folder structure, and resumes the batch if the popup closes or the service worker restarts.
  Three modes: everything, PDFs plus resources, or resources only.
- **Documents:** Canva designs through Canva's own *Share → Download → PDF* flow, and Google Drive
  documents through Drive's official export routes.
- **Platform detection:** Skool, Kajabi, Teachable, Thinkific, Podia, Circle, LearnWorlds and
  WordPress/LearnDash pages are recognized; full inventories beyond Skool are on the roadmap.
- **Isolation and queueing:** sources are grouped per job, tab and frame, the queue persists in
  `chrome.storage.local`, and only one heavy media job runs at a time.

## What it does not do

- It does **not** remove or bypass DRM, and it refuses encrypted HLS, DASH and live streams.
- It does **not** get around passwords, paywalls, licenses or permissions: it only sees what the
  signed-in user can already open in that browser profile. If Canva requires a license and offers
  no watermarked copy, the item is logged as an error and the course continues.

**Use it only on content you own or have permission to export, and within the terms of each
platform.**

## Permissions, stated plainly

Besides the usual extension permissions (`downloads`, `storage`, `tabs`, `scripting`,
`offscreen`), it asks for site access per page or provider when it is used. One
`declarativeNetRequest` rule (`rules.json`) sets the `Referer` and `Origin` headers that Skool's
video host expects, so lesson video already available to the user can be fetched for saving.

## Install (developer mode)

1. Open `chrome://extensions` or `edge://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose this folder.
4. Open a lesson you are authorized to export and press **Analizar**.
5. If a source does not show up yet, play the video for a few seconds.

## Tests

```powershell
node --test tests/*.test.js        # engine, selection, adapters and rejections
node tests/extension-smoke.cjs     # end-to-end popup and Canva flow (needs Playwright and Edge)
```

## Structure

```
core/        persistent jobs, source selection, permissions, URL rules
providers/   one adapter per video provider (Mux, Wistia, Bunny, Loom, HTML5, owner-only)
platforms/   course-platform registry
content/     page observer and the Skool course walker
offscreen/   local HLS/WebM to MP4 processing
popup/       interface and diagnostics
vendor/      mux.js, Mediabunny and pdf-lib, unmodified
```

## Author and license

Created and maintained by **[Juan Cisneros](https://github.com/AndrewCis)**.

The extension's functionality was developed with assistance from ChatGPT.
Claude Code assisted with the interface design.

The extension's own code is released under the [MIT License](LICENSE). The bundled libraries
keep their own licenses — mux.js (Apache-2.0), Mediabunny (MPL-2.0) and pdf-lib (MIT); see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and `vendor/`.

The license covers the code, not the content it handles: using the extension does not grant
any right over courses or materials that belong to someone else.
