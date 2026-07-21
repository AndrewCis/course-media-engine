(() => {
  const sources = new Map();
  const loomVideoIds = new Set();
  let updateTimer = null;
  let resourceCutoff = 0;
  let officialScanPromise = null;
  let lastOfficialFingerprint = "";

  function isLoomHost(hostname = location.hostname) {
    const host = String(hostname || "").toLowerCase();
    return host === "www.loom.com" || host.endsWith(".loom.com");
  }

  function collectLoomVideoIds(value) {
    const text = String(value || "").replaceAll("\\/", "/");
    const patterns = [
      /https:\/\/(?:[^/]+\.)?loom\.com\/(?:share\/|embed\/|v\/|id\/)?([a-f0-9]{32}|[a-f0-9-]{36})(?:[/?#]|$)/gi,
      /\/(?:share|embed|v|id|sessions?|videos?)\/([a-f0-9]{32}|[a-f0-9-]{36})(?:[/?#]|$)/gi
    ];
    let changed = false;
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (loomVideoIds.has(match[1])) continue;
        loomVideoIds.add(match[1]);
        changed = true;
      }
    }
    if (changed) scheduleUpdate();
    return changed;
  }

  function cleanUrl(value) {
    if (!value || typeof value !== "string" || value.startsWith("blob:")) return null;

    try {
      const url = new URL(value, location.href);
      if (url.protocol !== "https:") return null;

      const host = url.hostname.toLowerCase();
      const allowed = host === "www.skool.com" ||
        host.endsWith(".skool.com") ||
        host === "video.skool.com" ||
        host.endsWith(".video.skool.com") ||
        host === "www.loom.com" ||
        host.endsWith(".loom.com") ||
        host.endsWith(".loomcdn.com") ||
        host.endsWith(".cloudfront.net");
      return allowed ? url.href : null;
    } catch {
      return null;
    }
  }

  function classify(url) {
    const path = new URL(url).pathname.toLowerCase();
    const audioHint = /(?:^|[\/_.-])(audio|aac|m4a|opus|sound)(?:[\/_.-]|$)/i.test(path);
    if (path.endsWith(".m3u8")) return {
      kind: "hls",
      direct: false,
      audioHint,
      label: audioHint ? "Pista de audio · HLS" : "Video completo · HLS"
    };
    if (/\.(?:m4a|aac|mp3)$/.test(path)) return { kind: "audio", direct: false, audioHint: true, label: "Pista de audio" };
    if (path.endsWith(".mp4")) return { kind: "mp4", direct: true, audioHint, label: audioHint ? "Pista de audio MP4" : "Video MP4" };
    if (path.endsWith(".webm")) return { kind: "webm", direct: true, audioHint, label: audioHint ? "Pista de audio WebM" : "Video WebM" };
    if (path.endsWith(".mov")) return { kind: "mov", direct: true, audioHint, label: "Video MOV" };
    if (path.endsWith(".mpd")) return { kind: "dash", direct: false, label: "Transmisión DASH" };
    return null;
  }

  function pageTitle() {
    const candidates = [
      document.querySelector('meta[property="og:title"]')?.content,
      document.querySelector('[data-testid*="lesson" i] h1, [data-testid*="title" i]')?.textContent,
      document.querySelector("main h1")?.textContent,
      document.title
    ].map((value) => String(value || "").replace(/\s*[|–—-]\s*(?:Skool|Loom)\s*$/i, "").trim()).filter(Boolean);

    return candidates.find((value) => !/^(skool|loom|classroom|video)$/i.test(value)) || (isLoomHost() ? "Video de Loom" : "Video de Skool");
  }

  function scheduleUpdate() {
    clearTimeout(updateTimer);
    updateTimer = setTimeout(() => {
      chrome.runtime.sendMessage({
        type: "sources:update",
        sources: Array.from(sources.values()).map((source) => ({
          ...source,
          loomVideoIds: Array.from(loomVideoIds)
        }))
      }).catch(() => {});
    }, 150);
  }

  function addSource(value, details = {}) {
    collectLoomVideoIds(value);
    const url = cleanUrl(value);
    if (!url) return;

    const classification = classify(url);
    if (!classification) return;

    const previous = sources.get(url) || {};
    sources.set(url, {
      url,
      ...classification,
      width: Number(details.width || previous.width) || 0,
      height: Number(details.height || previous.height) || 0,
      duration: Number(details.duration || previous.duration) || 0,
      preview: /(?:preview|teaser|thumbnail|thumb|storyboard|sprite|poster)/i.test(new URL(url).pathname),
      loomVideoIds: Array.from(loomVideoIds),
      title: pageTitle(),
      pageUrl: location.href
    });
    scheduleUpdate();
  }

  function addLoomReference(value) {
    collectLoomVideoIds(value);
    const ids = Array.from(loomVideoIds);
    if (!ids.length) return;
    const url = cleanUrl(value) || `https://www.loom.com/share/${ids[0]}`;
    if (!isLoomHost(new URL(url).hostname)) return;
    sources.set(`loom:${ids[0]}`, {
      url,
      kind: "loom",
      direct: false,
      audioHint: false,
      label: "Video alojado en Loom",
      width: 0,
      height: 0,
      duration: 0,
      preview: false,
      loomVideoIds: ids,
      title: pageTitle(),
      pageUrl: location.href
    });
    scheduleUpdate();
  }

  function scanMediaElements() {
    for (const video of document.querySelectorAll("video")) {
      const details = {width: video.videoWidth, height: video.videoHeight, duration: video.duration};
      addSource(video.currentSrc, details);
      addSource(video.src, details);
      for (const source of video.querySelectorAll("source[src]")) addSource(source.src, details);
    }

    const selectors = [
      'meta[property="og:video"]',
      'meta[property="og:video:url"]',
      'meta[property="og:video:secure_url"]',
      'meta[name="twitter:player:stream"]',
      'link[rel="preload"][as="video"]'
    ];
    for (const element of document.querySelectorAll(selectors.join(","))) {
      addSource(element.content || element.href);
    }

    for (const frame of document.querySelectorAll("iframe[src]")) {
      if (/https:\/\/(?:[^/]+\.)?loom\.com\//i.test(frame.src)) addLoomReference(frame.src);
    }
  }

  function scanEmbeddedData() {
    const pattern = /https:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4|webm|mov|mpd|m4a|aac|mp3)(?:\?[^\s"'<>\\]*)?/gi;
    for (const script of document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__, script')) {
      const raw = script.textContent || "";
      if (raw.length > 2_000_000) continue;
      const text = raw.replaceAll("\\u0026", "&").replaceAll("\\/", "/");
      collectLoomVideoIds(text);
      for (const match of text.matchAll(pattern)) addSource(match[0]);
    }
  }

  function scanPerformanceEntries(entries = performance.getEntriesByType("resource")) {
    for (const entry of entries) {
      if (Number(entry.startTime) < resourceCutoff) continue;
      collectLoomVideoIds(entry.name);
      addSource(entry.name);
    }
  }

  function currentLoomVideoIds() {
    collectLoomVideoIds(location.href);
    return Array.from(loomVideoIds);
  }

  async function requestOfficialSource(videoId, resource) {
    const possibleIds = [videoId, videoId.replaceAll("-", "")]
      .filter((value, index, array) => value && array.indexOf(value) === index);
    for (const possibleId of possibleIds) {
      try {
        const response = await fetch(
          `${location.origin}/api/campaigns/sessions/${encodeURIComponent(possibleId)}/${resource}`,
          {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({
              anonID: crypto.randomUUID(),
              deviceID: null,
              force_original: false,
              password: null
            })
          }
        );
        if (!response.ok) continue;
        const payload = await response.json();
        const url = payload?.url || payload?.data?.url || payload?.transcoded_url || null;
        if (cleanUrl(url)) return url;
      } catch {
        // Se probará el identificador o recurso alternativo.
      }
    }
    return null;
  }

  async function requestGraphqlSource(videoId) {
    const operationName = "GetVideoSource";
    const clientVersion = "45a5bd4";
    const query = `query GetVideoSource($videoId: ID!, $acceptableMimes: [CloudfrontVideoAcceptableMime]) {
      getVideo(id: $videoId) {
        ... on RegularUserVideo {
          nullableRawCdnUrl(acceptableMimes: $acceptableMimes) { url }
        }
      }
    }`;
    try {
      const response = await fetch(`${location.origin}/graphql`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "x-loom-request-source": `loom_web_${clientVersion}`,
          "apollographql-client-name": "web",
          "apollographql-client-version": clientVersion,
          "graphql-operation-name": operationName
        },
        body: JSON.stringify({
          operationName,
          variables: { videoId, acceptableMimes: ["DASH", "M3U8", "MP4", "WEBM"] },
          query
        })
      });
      if (!response.ok) return null;
      const payload = await response.json();
      const url = payload?.data?.getVideo?.nullableRawCdnUrl?.url || null;
      return cleanUrl(url);
    } catch {
      return null;
    }
  }

  function scanOfficialSources() {
    if (!isLoomHost()) return;
    const videoIds = currentLoomVideoIds();
    const fingerprint = videoIds.slice().sort().join(",");
    if (!fingerprint || officialScanPromise || fingerprint === lastOfficialFingerprint) return;
    lastOfficialFingerprint = fingerprint;
    officialScanPromise = (async () => {
      for (const videoId of videoIds) {
        addLoomReference(`https://www.loom.com/share/${videoId}`);
        const transcodedUrl = await requestOfficialSource(videoId, "transcoded-url");
        if (transcodedUrl) addSource(transcodedUrl);
        const rawUrl = await requestOfficialSource(videoId, "raw-url");
        if (rawUrl) addSource(rawUrl);
        const cdnUrl = await requestGraphqlSource(videoId);
        if (cdnUrl) addSource(cdnUrl);
      }
    })().finally(() => {
      officialScanPromise = null;
    });
  }

  function scanPage() {
    scanMediaElements();
    scanEmbeddedData();
    scanPerformanceEntries();
    scanOfficialSources();
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function isLessonUrl(value) {
    try {
      const url = new URL(value, location.href);
      if (url.origin !== location.origin || !url.pathname.includes("/classroom/")) return false;
      const tail = url.pathname.split("/classroom/")[1] || "";
      return tail.split("/").filter(Boolean).length > 0;
    } catch {
      return false;
    }
  }

  function visibleLeftSide(element) {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.left < innerWidth * 0.48;
  }

  function commonAncestor(elements) {
    if (!elements.length) return null;
    let node = elements[0];
    while (node && !elements.every((element) => node.contains(element))) node = node.parentElement;
    return node || document.body;
  }

  function directText(element) {
    const clone = element.cloneNode(true);
    for (const nested of clone.querySelectorAll("a, ul, ol")) nested.remove();
    return cleanText(clone.textContent);
  }

  function sectionFor(anchor, root, headers) {
    let best = null;
    for (const header of headers) {
      if (header === anchor || header.contains(anchor)) continue;
      const position = header.compareDocumentPosition(anchor);
      if (position & Node.DOCUMENT_POSITION_FOLLOWING) best = header;
    }
    if (best) return cleanText(best.textContent).slice(0, 120);

    let node = anchor.parentElement;
    while (node && node !== root) {
      const candidate = node.querySelector(":scope > button, :scope > [role='button'], :scope > [aria-expanded]");
      const text = directText(candidate || node);
      if (text && text !== cleanText(anchor.textContent) && text.length <= 120) return text;
      node = node.parentElement;
    }
    return "Clases";
  }

  function classroomInventory() {
    const allLinks = Array.from(document.querySelectorAll("a[href]"));
    const lessonLinks = allLinks.filter((anchor) => isLessonUrl(anchor.href) && (
      visibleLeftSide(anchor) || anchor.closest("aside, nav, [data-testid*='classroom' i], [class*='sidebar' i]")
    ));
    const uniqueLinks = [];
    const seen = new Set();
    for (const anchor of lessonLinks) {
      const url = new URL(anchor.href, location.href);
      url.hash = "";
      const key = url.href;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueLinks.push(anchor);
    }

    const root = classroomScrollContainer() ||
      uniqueLinks[0]?.closest("aside, nav, [data-testid*='classroom' i], [class*='sidebar' i]") ||
      commonAncestor(uniqueLinks) ||
      document.querySelector("aside, nav") ||
      document.body;
    const headers = Array.from(root.querySelectorAll("button, [role='button'], [aria-expanded]"))
      .filter((element) => {
        const text = cleanText(element.textContent);
        return text && text.length <= 120 && !element.closest("a[href]") && !/search|buscar/i.test(text);
      });
    const sectionCounts = new Map();
    const sectionOrders = new Map();
    const lessons = uniqueLinks.map((anchor, index) => {
      const section = sectionFor(anchor, root, headers) || "Clases";
      if (!sectionOrders.has(section)) sectionOrders.set(section, sectionOrders.size + 1);
      const sectionIndex = (sectionCounts.get(section) || 0) + 1;
      sectionCounts.set(section, sectionIndex);
      const title = cleanText(anchor.getAttribute("title") || anchor.textContent) || `Lección ${index + 1}`;
      return {
        index: index + 1,
        sectionOrder: sectionOrders.get(section),
        sectionIndex,
        section,
        title: title.slice(0, 180),
        url: new URL(anchor.href, location.href).href
      };
    });

    const headerBrand = Array.from(document.querySelectorAll("header a, header button"))
      .map((element) => cleanText(element.textContent))
      .find((text) => text && /\p{L}/u.test(text) && text.length <= 100 && !/^(community|classroom|calendar|members|map|leaderboards|about|search)$/i.test(text));
    const courseCandidates = [
      headerBrand,
      document.querySelector("aside h1, nav h1")?.textContent,
      document.querySelector('[data-testid*="course" i]')?.textContent,
      document.querySelector("header h1")?.textContent,
      document.title.replace(/\s*[|–—-]\s*Skool\s*$/i, "")
    ].map(cleanText).filter((text) => text && text.length <= 160);

    return {
      courseTitle: courseCandidates[0] || "Curso de Skool",
      lessons
    };
  }

  function classroomScrollContainer() {
    const candidates = Array.from(document.querySelectorAll("aside, nav, div, section"))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.left >= innerWidth * 0.5 || rect.width < 180 || rect.height < 180) return false;
        return element.scrollHeight > element.clientHeight + 80;
      })
      .map((element) => ({
        element,
        score: element.querySelectorAll("a[href*='/classroom/'], [aria-expanded], [data-state]").length * 100 + element.clientHeight
      }))
      .sort((a, b) => b.score - a.score);
    return candidates[0]?.element || null;
  }

  function classroomSectionControls() {
    const rawControls = Array.from(document.querySelectorAll(
      "button[aria-expanded], [role='button'][aria-expanded], [data-state='open'], [data-state='closed'], " +
      "[data-state='expanded'], [data-state='collapsed']"
    ));
    const controls = [];
    const seenTargets = new Set();
    for (const element of rawControls) {
      const target = sectionClickTarget(element);
      if (!target || seenTargets.has(target) || !visibleLeftSide(target) || target.closest("a[href]")) continue;
      const text = sectionControlName(element);
      if (!text || text.length > 140 || /search|buscar|notification|profile/i.test(text)) continue;
      seenTargets.add(target);
      controls.push(element);
    }
    return controls;
  }

  function sectionClickTarget(control) {
    if (!control) return null;
    if (control.matches("button, [role='button']")) return control;
    return control.querySelector(":scope > button, :scope > [role='button'], button[aria-expanded], [role='button'][aria-expanded]") || control;
  }

  function sectionControlName(control) {
    const target = sectionClickTarget(control);
    const label = target?.getAttribute("aria-label") || target?.getAttribute("title") || directText(target || control);
    return cleanText(label).replace(/\s+\d+%\s*$/, "");
  }

  function sectionControlExpanded(control) {
    const target = sectionClickTarget(control);
    const stateOwner = control?.matches("[data-state]") ? control : target?.closest("[data-state]");
    const ariaOwner = target?.matches("[aria-expanded]") ? target : control?.querySelector("[aria-expanded]");
    const aria = ariaOwner?.getAttribute("aria-expanded");
    const state = String(stateOwner?.getAttribute("data-state") || "").toLowerCase();
    return aria === "true" || state === "open" || state === "expanded";
  }

  async function classroomInventoryDeep() {
    const lessonsByUrl = new Map();
    const sectionOrders = new Map();
    const lessonOrders = new Map();
    let courseTitle = "Curso de Skool";
    let discoveryIndex = 0;
    const capturedSectionNames = new Set();

    function rememberSection(section) {
      const name = cleanText(section) || "Clases";
      if (!sectionOrders.has(name)) sectionOrders.set(name, sectionOrders.size + 1);
      return name;
    }

    function collect() {
      for (const control of classroomSectionControls()) {
        const section = rememberSection(sectionControlName(control));
        if (sectionControlExpanded(control)) capturedSectionNames.add(section);
      }
      const snapshot = classroomInventory();
      if (snapshot.courseTitle && snapshot.courseTitle !== "Curso de Skool") courseTitle = snapshot.courseTitle;
      for (const lesson of snapshot.lessons) {
        const section = rememberSection(lesson.section);
        let orderForSection = lessonOrders.get(section);
        if (!orderForSection) {
          orderForSection = new Map();
          lessonOrders.set(section, orderForSection);
        }
        if (!orderForSection.has(lesson.url)) orderForSection.set(lesson.url, orderForSection.size + 1);
        if (!lessonsByUrl.has(lesson.url)) {
          lessonsByUrl.set(lesson.url, { ...lesson, section, discoveredAt: discoveryIndex++ });
        } else {
          const previous = lessonsByUrl.get(lesson.url);
          if (previous.section === "Clases" && section !== "Clases") previous.section = section;
          if ((!previous.title || /^Lección \d+$/i.test(previous.title)) && lesson.title) previous.title = lesson.title;
        }
      }
    }

    const initialScroller = classroomScrollContainer();
    const originalScrollTop = initialScroller?.scrollTop || 0;
    try {
      for (let sweep = 0; sweep < 3; sweep += 1) {
        const scroller = classroomScrollContainer();
        if (scroller) scroller.scrollTop = 0;
        await new Promise((resolve) => setTimeout(resolve, 120));
        let stagnant = 0;
        for (let step = 0; step < 40 && stagnant < 3; step += 1) {
          const beforeCount = lessonsByUrl.size;
          collect();

          const currentScroller = classroomScrollContainer();
          let moved = false;
          if (currentScroller) {
            const previousTop = currentScroller.scrollTop;
            const maximum = Math.max(0, currentScroller.scrollHeight - currentScroller.clientHeight);
            currentScroller.scrollTop = Math.min(maximum, previousTop + Math.max(220, currentScroller.clientHeight * 0.72));
            moved = currentScroller.scrollTop > previousTop + 2;
            if (moved) await new Promise((resolve) => setTimeout(resolve, 160));
          }
          const changed = lessonsByUrl.size > beforeCount || moved;
          stagnant = changed ? 0 : stagnant + 1;
        }
      }
      collect();
    } finally {
      const scroller = classroomScrollContainer() || initialScroller;
      if (scroller) scroller.scrollTop = Math.min(originalScrollTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
    }

    const lessons = Array.from(lessonsByUrl.values())
      .sort((a, b) => {
        const sectionDelta = (sectionOrders.get(a.section) || 999) - (sectionOrders.get(b.section) || 999);
        if (sectionDelta) return sectionDelta;
        const aOrder = lessonOrders.get(a.section)?.get(a.url) || a.discoveredAt;
        const bOrder = lessonOrders.get(b.section)?.get(b.url) || b.discoveredAt;
        return aOrder - bOrder;
      });
    const counts = new Map();
    const sectionsWithLessons = new Set(lessons.map((lesson) => lesson.section));
    const emptySections = Array.from(sectionOrders.keys()).filter((section) =>
      section !== "Clases" && !sectionsWithLessons.has(section)
    );
    return {
      courseTitle,
      sectionCount: sectionsWithLessons.size,
      discoveredSectionCount: sectionOrders.size,
      capturedSectionCount: capturedSectionNames.size,
      emptySections,
      lessons: lessons.map((lesson, index) => {
        const sectionIndex = (counts.get(lesson.section) || 0) + 1;
        counts.set(lesson.section, sectionIndex);
        return {
          index: index + 1,
          sectionOrder: sectionOrders.get(lesson.section) || sectionOrders.size + 1,
          sectionIndex,
          section: lesson.section,
          title: lesson.title,
          url: lesson.url
        };
      })
    };
  }

  function isVisibleContentElement(element) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && rect.left > innerWidth * 0.18;
  }

  function isExcludedLessonElement(element) {
    const excluded = element.closest(
      "nav, aside, header, footer, button, form, dialog, video, iframe, canvas, " +
      "[role='navigation'], [role='button'], [aria-modal='true'], " +
      "[class*='player' i], [class*='controls' i], [class*='sidebar' i], [class*='comment' i]"
    );
    return Boolean(excluded);
  }

  function lessonContentTitle(expectedTitle = "") {
    const expected = cleanText(expectedTitle).toLowerCase();
    const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, [data-testid*='title' i], [class*='title' i]"))
      .filter((element) => isVisibleContentElement(element) && !isExcludedLessonElement(element))
      .map((element) => cleanText(element.textContent))
      .filter((text) => text && text.length <= 220);
    return headings.find((text) => expected && (
      text.toLowerCase() === expected || text.toLowerCase().includes(expected) || expected.includes(text.toLowerCase())
    )) || headings[0] || expectedTitle || pageTitle();
  }

  function lessonContentRoot(expectedTitle = "") {
    const expected = cleanText(expectedTitle).toLowerCase();
    const titleCandidates = Array.from(document.querySelectorAll(
      "h1, h2, h3, h4, [data-testid*='lesson' i], [data-testid*='title' i], [class*='lesson-title' i]"
    )).filter((element) => {
      if (!isVisibleContentElement(element) || isExcludedLessonElement(element)) return false;
      const text = cleanText(element.textContent).toLowerCase();
      return text && (!expected || text === expected || text.includes(expected) || expected.includes(text));
    });

    const titleElement = titleCandidates.sort((a, b) => {
      const aText = cleanText(a.textContent).toLowerCase();
      const bText = cleanText(b.textContent).toLowerCase();
      return Number(bText === expected) - Number(aText === expected);
    })[0] || null;

    let best = null;
    let node = titleElement?.parentElement || null;
    while (node && node !== document.body && node !== document.documentElement) {
      const rect = node.getBoundingClientRect();
      const classroomLinks = node.querySelectorAll("a[href*='/classroom/']").length;
      const mediaAndContent = node.querySelectorAll("p, li, img, table, blockquote, pre, video, iframe").length;
      if (
        rect.left > innerWidth * 0.16 && rect.width >= 320 && rect.width <= innerWidth * 0.84 &&
        classroomLinks <= 3 && mediaAndContent > 0
      ) best = node;
      if (classroomLinks > 6 || rect.width > innerWidth * 0.9) break;
      node = node.parentElement;
    }
    if (best) return best;

    const fallbackCandidates = Array.from(document.querySelectorAll(
      "[data-testid*='lesson' i], [class*='lesson-content' i], article, main, [role='main'], section, div"
    )).filter((element) => {
      if (!isVisibleContentElement(element) || isExcludedLessonElement(element)) return false;
      const rect = element.getBoundingClientRect();
      return rect.width >= 320 && rect.width <= innerWidth * 0.86 && element.querySelectorAll("a[href*='/classroom/']").length <= 3;
    }).map((element) => ({
      element,
      score: Math.min(4000, cleanText(element.textContent).length) +
        element.querySelectorAll("p, li, table, blockquote, pre").length * 80 +
        element.querySelectorAll("img").length * 160
    })).sort((a, b) => b.score - a.score);
    return fallbackCandidates[0]?.element || null;
  }

  function bestImageUrl(image) {
    const candidates = [
      image.currentSrc,
      image.src,
      image.getAttribute("data-src"),
      image.getAttribute("data-original")
    ].filter(Boolean);
    const srcset = image.getAttribute("srcset");
    if (srcset) {
      const last = srcset.split(",").map((item) => item.trim().split(/\s+/)[0]).filter(Boolean).pop();
      if (last) candidates.unshift(last);
    }
    for (const candidate of candidates) {
      try {
        const url = new URL(candidate, location.href);
        if (["https:", "data:"].includes(url.protocol)) return url.href;
      } catch {
        // Se probará la siguiente variante de la imagen.
      }
    }
    return null;
  }

  function resourceScanRoots(root) {
    const roots = [root];
    const enclosing = root.closest("main, article, [role='main'], [data-testid*='lesson' i], [class*='lesson-content' i]");
    if (enclosing && enclosing !== root) roots.push(enclosing);
    for (const candidate of document.querySelectorAll("main, article, [role='main']")) {
      const rect = candidate.getBoundingClientRect();
      if (rect.width >= 300 && rect.height >= 100 && rect.left > innerWidth * 0.12) roots.push(candidate);
    }
    return roots.filter((item, index, array) => item && array.indexOf(item) === index);
  }

  function isExcludedResourceElement(element) {
    return Boolean(element.closest(
      "nav, aside, header, footer, form, dialog, video, canvas, [role='navigation'], [aria-modal='true'], " +
      "[class*='player' i], [class*='controls' i], [class*='sidebar' i], [class*='comment' i]"
    ));
  }

  function resourceElementLabel(element) {
    const card = element.closest(
      "[data-testid*='resource' i], [data-testid*='attachment' i], [data-testid*='file' i], " +
      "[class*='resource' i], [class*='attachment' i], [class*='download' i]"
    );
    const primary = cleanText(
      element.getAttribute("download") ||
      element.getAttribute("data-filename") ||
      element.getAttribute("data-file-name") ||
      element.getAttribute("aria-label") ||
      element.getAttribute("title") ||
      element.textContent
    );
    const cardActions = card?.querySelectorAll(
      "a[href], button, [role='link'], [data-href], [data-url], [data-download-url], [data-file-url], [data-attachment-url]"
    ).length || 0;
    const cardText = card && card !== element && cardActions <= 2 ? cleanText(card.textContent) : "";
    const context = cardText && cardText !== primary ? cardText : "";
    return cleanText([primary, context].filter(Boolean).join(" ")).slice(0, 300);
  }

  function resourceUrlsFromElement(element) {
    const values = [
      element.getAttribute("href"),
      element.getAttribute("data-href"),
      element.getAttribute("data-url"),
      element.getAttribute("data-download-url"),
      element.getAttribute("data-file-url"),
      element.getAttribute("data-attachment-url"),
      element.matches("iframe, embed") ? element.getAttribute("src") : null,
      element.matches("object") ? element.getAttribute("data") : null
    ].filter(Boolean);
    const inlineHandler = String(element.getAttribute("onclick") || "");
    for (const match of inlineHandler.matchAll(/["'](https:\/\/[^"']+|\/[^"']+)["']/gi)) values.push(match[1]);
    return values;
  }

  function extractLessonAttachments(root) {
    const attachments = [];
    const seen = new Set();
    const filePattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp|psd|ai|fig|sketch|jpg|jpeg|png|webp|gif|mp3|wav|m4a)(?:$|[?#])/i;
    const labelFilePattern = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|md|rtf|epub|odt|ods|odp|psd|ai|fig|sketch|jpg|jpeg|png|webp|gif|mp3|wav|m4a)\b/i;
    const resourcePattern = /\b(?:download|descargar|descarga|adjunto|attachment|archivo|file|recurso|material|plantilla|documento|doc|pdf|gu[ií]a|ebook|workbook|worksheet|checklist|presentaci[oó]n|diapositivas?)\b/i;
    const resourceProviderPattern = /(?:^|\.)(?:canva\.com|drive\.google\.com|docs\.google\.com|dropbox\.com|box\.com|onedrive\.live\.com|1drv\.ms|sharepoint\.com|figma\.com)$/i;
    const mediaPattern = /\.(?:m3u8|mpd|mp4|webm|mov)(?:$|[?#])/i;
    const selector = [
      "a[href]", "[role='link']", "button", "[data-href]", "[data-url]", "[data-download-url]",
      "[data-file-url]", "[data-attachment-url]", "iframe[src]", "embed[src]", "object[data]"
    ].join(", ");

    for (const scanRoot of resourceScanRoots(root)) {
      for (const element of scanRoot.querySelectorAll(selector)) {
        if (isExcludedResourceElement(element)) continue;
        const label = resourceElementLabel(element);
        const metadata = [
          label,
          String(element.className || ""),
          element.getAttribute("data-testid"),
          element.getAttribute("type")
        ].filter(Boolean).join(" ");
        for (const candidate of resourceUrlsFromElement(element)) {
          let url;
          try { url = new URL(candidate, location.href); } catch { continue; }
          if (url.protocol !== "https:" || url.href === location.href || seen.has(url.href)) continue;
          if (url.pathname.includes("/classroom/") || /(?:^|\.)loom\.com$/i.test(url.hostname)) continue;
          if (mediaPattern.test(url.pathname + url.search)) continue;

          const direct = Boolean(
            element.hasAttribute("download") ||
            filePattern.test(url.pathname + url.search) ||
            labelFilePattern.test(label) ||
            /application\/(?:pdf|zip)|text\/csv/i.test(String(element.getAttribute("type") || ""))
          );
          const hinted = resourcePattern.test(metadata);
          const providerLink = resourceProviderPattern.test(url.hostname);
          const embeddedDocument = element.matches("iframe, embed, object") && (direct || hinted);
          if (!direct && !hinted && !embeddedDocument && !providerLink) continue;

          const explicitFilename = cleanText(
            element.getAttribute("download") ||
            element.getAttribute("data-filename") ||
            element.getAttribute("data-file-name") ||
            (labelFilePattern.test(label) ? label : "")
          ).slice(0, 180);
          seen.add(url.href);
          attachments.push({
            url: url.href,
            label: label.slice(0, 180) || "Recurso",
            filenameHint: explicitFilename,
            kind: direct ? "direct" : "landing",
            pageUrl: location.href,
            detectedFrom: element.tagName.toLowerCase()
          });
          if (attachments.length >= 60) return attachments;
        }
      }
    }
    return attachments;
  }

  function extractLessonDocument(expectedTitle = "") {
    const blocks = [];
    const seenText = new Set();
    const root = lessonContentRoot(expectedTitle);
    if (!root) {
      return { ok: false, error: "No se encontró el contenedor de contenido de la lección." };
    }
    const elements = Array.from(root.querySelectorAll(
      "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, table, a[href], img, div, span"
    ));

    for (const element of elements) {
      if (!isVisibleContentElement(element) || isExcludedLessonElement(element)) continue;
      if (element.matches("p") && element.closest("li")) continue;
      if (element.matches("img")) {
        const rect = element.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 55) continue;
        const url = bestImageUrl(element);
        if (!url) continue;
        blocks.push({
          type: "image",
          url,
          alt: cleanText(element.alt || element.getAttribute("aria-label")),
          width: Math.round(element.naturalWidth || rect.width),
          height: Math.round(element.naturalHeight || rect.height)
        });
        continue;
      }

      if (element.matches("div, span") && element.querySelector("h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, table, div")) continue;
      const tableText = element.matches("table")
        ? Array.from(element.querySelectorAll("tr"))
          .map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cleanText(cell.textContent)).filter(Boolean).join(" | "))
          .filter(Boolean)
          .join("\n")
        : null;
      const text = cleanText(tableText || element.textContent);
      if (!text || text.length < 2 || seenText.has(text)) continue;
      if (/^(play|pause|download|share|mark as complete|previous|next)$/i.test(text)) continue;
      seenText.add(text);
      if (/^H[1-6]$/.test(element.tagName)) {
        blocks.push({ type: "heading", level: Number(element.tagName[1]), text });
      } else if (element.matches("li")) {
        blocks.push({ type: "list", text });
      } else if (element.matches("pre")) {
        blocks.push({ type: "code", text: String(element.textContent || "").trim().slice(0, 20_000) });
      } else if (element.matches("blockquote")) {
        blocks.push({ type: "quote", text });
      } else if (element.matches("table")) {
        blocks.push({ type: "code", text: tableText });
      } else {
        const links = [
          ...(element.matches("a[href]") ? [element.href] : []),
          ...Array.from(element.querySelectorAll("a[href]")).map((anchor) => anchor.href)
        ]
          .filter((url, index, array) => /^https:\/\//i.test(url) && array.indexOf(url) === index);
        blocks.push({ type: "paragraph", text, links });
      }
    }

    const title = lessonContentTitle(expectedTitle);
    const meaningfulBlocks = blocks.filter((block) => block.type === "image" || (block.text && cleanText(block.text) !== cleanText(title)));
    return {
      ok: true,
      attachments: extractLessonAttachments(root),
      document: {
        title,
        sourceUrl: location.href,
        blocks: meaningfulBlocks.slice(0, 800),
        diagnostics: {
          rootTag: root.tagName,
          rootClass: String(root.className || "").slice(0, 200),
          textBlocks: meaningfulBlocks.filter((block) => block.type !== "image").length,
          images: meaningfulBlocks.filter((block) => block.type === "image").length
        },
        extractedAt: new Date().toISOString()
      }
    };
  }

  async function activateLessonMedia() {
    scanPage();
    const hasMediaCandidate = () => Boolean(
      sources.size ||
      document.querySelector("video, iframe[src*='loom.com'], iframe[src*='video.skool.com']")
    );
    if (sources.size) return { ok: true, count: sources.size, hasMediaCandidate: true };

    const video = document.querySelector("video");
    if (video) {
      video.muted = true;
      await video.play().catch(() => {});
    }
    const playControl = document.querySelector(
      '[aria-label*="play" i], [aria-label*="reproduc" i], button[data-testid*="play" i], [class*="player" i] button'
    );
    playControl?.click();
    await new Promise((resolve) => setTimeout(resolve, 650));
    scanPage();
    return { ok: true, count: sources.size, hasMediaCandidate: hasMediaCandidate() };
  }

  const mutationObserver = new MutationObserver(scanMediaElements);
  mutationObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"]
  });

  if (typeof PerformanceObserver === "function") {
    try {
      const observer = new PerformanceObserver((list) => scanPerformanceEntries(list.getEntries()));
      observer.observe({type: "resource", buffered: true});
    } catch {
      // El escaneo manual sigue disponible en versiones antiguas de Chrome.
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "sources:rescan") {
      scanPage();
      sendResponse({ok: true, count: sources.size});
      return;
    }
    if (message?.type === "sources:clear") {
      sources.clear();
      loomVideoIds.clear();
      lastOfficialFingerprint = "";
      resourceCutoff = performance.now();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "course:inventory") {
      classroomInventoryDeep()
        .then((inventory) => sendResponse({ ok: true, ...inventory }))
        .catch((error) => sendResponse({
          ok: false,
          error: error?.message || "No se pudo recorrer el menú completo del curso."
        }));
      return true;
    }
    if (message?.type === "lesson:activate-media") {
      activateLessonMedia().then(sendResponse);
      return true;
    }
    if (message?.type === "lesson:extract-content") {
      sendResponse(extractLessonDocument(message.expectedTitle || ""));
      return;
    }
  });

  scanPage();
  setTimeout(scanPage, 1200);
  setTimeout(scanPage, 3500);
})();
