(() => {
  "use strict";
  const seen = new WeakSet();
  const videos = new Set();
  const bufferRanges = globalThis.YummyBufferRanges;
  // Only the external-player manifest entry loads this helper before content.js.
  const players = globalThis.YummyPlayers;
  const external = players?.externalProvider(location.href);
  const externalParent = external && players.playerParentOrigin();
  if (players && (!external || !externalParent)) return;
  const preferences = { showCounter: true, showTimeline: true, recoverVideo: true };
  if (window === window.top && location.origin === "https://old.yummyani.me") {
    chrome.runtime.sendMessage({ type: "anime:visit" }).catch(() => {});
    window.addEventListener("online", () => chrome.runtime.sendMessage({ type: "anime:visit" }).catch(() => {}));
  }
  const frameWatchers = new WeakMap();
  const bufferActivity = new WeakMap();
  const waitingMetadata = new WeakSet();
  const parentOrigin = externalParent || URL.parse(document.referrer)?.origin;
  const hasTitleParent = window.parent !== window &&
    ["https://old.yummyani.me", "https://old.yummy-ani.me"].includes(parentOrigin) &&
    !["#yummy-buffer-next", "#yummy-buffer-next-extended"].includes(location.hash);
  let badge;
  let timelineView;
  let updatePending = false;
  let lastReport = -Infinity;
  let lastResumeId = 0;
  let resumeRequest;
  let selectedVideo;
  let externalLayer;
  const shadowRoots = new WeakSet();

  function isFrameEpisode(episode) {
    if (external) return true;
    const current = Number(new URL(location.href).searchParams.get("episode"));
    return !current || current === episode;
  }

  function acknowledgeResume(request) {
    window.parent.postMessage({ type: "yummy-buffer:resumed", requestId: request.requestId,
      time: request.time, ...(external && { provider: external, frameUrl: location.href }) }, parentOrigin);
  }

  if (hasTitleParent) {
    window.addEventListener("message", event => {
      if (event.origin !== parentOrigin || event.source !== window.parent || !event.data) return;
      const { type, requestId, time, episode } = event.data;
      if (!Number.isSafeInteger(requestId) || requestId < 1 || requestId < lastResumeId) return;
      if (external && event.data.frameUrl !== location.href) return;
      if (type === "yummy-buffer:cancel-resume") {
        lastResumeId = requestId;
        resumeRequest = null;
        return;
      }
      if (type !== "yummy-buffer:resume" || !Number.isFinite(time) || time < 0 ||
          !Number.isSafeInteger(episode) || episode < 1 || !isFrameEpisode(episode)) return;
      if (requestId === lastResumeId) {
        if (resumeRequest?.applied && resumeRequest.time === time && resumeRequest.episode === episode) {
          acknowledgeResume(resumeRequest);
        }
        return;
      }
      lastResumeId = requestId;
      resumeRequest = { requestId, episode, time, applied: false, frameUrl: location.href };
      scheduleUpdate();
    });
  }

  function scheduleUpdate() {
    if (updatePending) return;
    updatePending = true;
    requestAnimationFrame(() => {
      updatePending = false;
      update();
    });
  }

  function watchFrames(video) {
    if (typeof video.requestVideoFrameCallback !== "function") return;
    const watcher = new globalThis.YummyFrameWatchdog.FrameWatchdog();
    const record = { watcher, attempts: 0 };
    frameWatchers.set(video, record);
    const observe = now => {
      if (video.readyState >= 2 && !waitingMetadata.has(video)) watcher.frame(now, video.currentTime);
      video.requestVideoFrameCallback(observe);
    };
    video.requestVideoFrameCallback(observe);
    const markSeek = () => watcher.seek(performance.now(), video.currentTime);
    video.addEventListener("seeking", markSeek);
    video.addEventListener("seeked", markSeek);
  }

  function recoverFrameIfNeeded(video, ranges) {
    const record = frameWatchers.get(video);
    if (!record) return;
    const active = preferences.recoverVideo && document.visibilityState === "visible" && video.clientWidth > 0 && video.clientHeight > 0;
    const target = record.watcher.check({
      now: performance.now(),
      position: video.currentTime,
      duration: video.duration,
      paused: video.paused,
      seeking: video.seeking,
      visible: active,
      readyState: video.readyState,
      ranges,
    });
    if (target === null) return;
    // Seek into buffered video to restart frame presentation.
    try {
      video.currentTime = target;
      record.attempts++;
      video.setAttribute("data-yb-frame-recovery-attempts", String(record.attempts));
    } catch (_) {}
  }

  function scan(root) {
    if (!root || ![1, 9, 11].includes(root.nodeType)) return;
    const include = video => {
      if (!external || globalThis.YummyPlayers.isPlaybackVideo(external, video)) videos.add(video);
    };
    if (root instanceof HTMLVideoElement) include(root);
    if (root.querySelectorAll) root.querySelectorAll("video").forEach(include);
    for (const video of videos) {
      if (seen.has(video)) continue;
      seen.add(video);
      if (!external) video.preload = "auto";
      watchFrames(video);
      const resetSource = () => {
        waitingMetadata.add(video);
        bufferActivity.delete(video);
        const record = frameWatchers.get(video);
        if (record) {
          record.watcher.reset();
          record.attempts = 0;
          video.removeAttribute("data-yb-frame-recovery-attempts");
        }
        if (timelineView?.video === video) clearTimeline();
        scheduleUpdate();
      };
      video.addEventListener("loadstart", resetSource);
      video.addEventListener("emptied", resetSource);
      video.addEventListener("loadedmetadata", () => {
        waitingMetadata.delete(video);
        scheduleUpdate();
      });
      for (const event of ["progress", "durationchange", "seeked", "seeking",
        "timeupdate", "playing", "pause", "waiting", "ended"]) {
        video.addEventListener(event, scheduleUpdate);
      }
      scheduleUpdate();
    }
  }

  function findShadowVideos(root) {
    if (!root?.querySelectorAll) return;
    const hosts = root.shadowRoot ? [root, ...root.querySelectorAll("*")] : root.querySelectorAll("*");
    for (const host of hosts) {
      const shadow = host.shadowRoot;
      if (!shadow) continue;
      if (!shadowRoots.has(shadow)) {
        shadowRoots.add(shadow);
        observer.observe(shadow, observation);
        scan(shadow);
      }
      findShadowVideos(shadow);
    }
  }

  function format(seconds) {
    const whole = Math.max(0, Math.floor(seconds));
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  }

  function clearTimeline() {
    if (externalLayer) externalLayer.hidden = true;
    if (!timelineView) return;
    const { layer } = timelineView;
    layer.hidden = true;
    layer.replaceChildren();
    layer.removeAttribute("data-ranges");
    timelineView = null;
  }

  function overlayParent() {
    const fullscreen = document.fullscreenElement;
    return (fullscreen && !(fullscreen instanceof HTMLVideoElement) && fullscreen) ||
      document.body || document.documentElement;
  }

  function syncExternalTimeline(video, ranges) {
    const parent = overlayParent();
    if (!parent) return;
    if (!externalLayer) {
      externalLayer = document.createElement("div");
      externalLayer.className = "yb-external-ranges";
      externalLayer.setAttribute("aria-hidden", "true");
      externalLayer.style.cssText = "position:fixed;height:4px;overflow:hidden;pointer-events:none;z-index:2147483646;background:rgba(0,0,0,.45)";
    }
    if (externalLayer.parentElement !== parent) parent.append(externalLayer);
    externalLayer.hidden = !preferences.showTimeline;
    if (externalLayer.hidden) return;
    const rect = video.getBoundingClientRect();
    externalLayer.style.left = rect.left + "px";
    externalLayer.style.top = Math.max(0, rect.top) + "px";
    externalLayer.style.width = rect.width + "px";
    drawRanges(externalLayer, ranges, [], video.duration, true);
  }

  function syncTimeline(video, ranges) {
    const player = video.closest(".flowplayer");
    const timeline = player && player.querySelector(".fp-timeline");
    const progress = timeline?.querySelector(":scope > .fp-progress");
    if (!progress) {
      clearTimeline();
      return;
    }

    let layer = timeline.querySelector(":scope > .yb-buffer-ranges");
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "yb-buffer-ranges";
      layer.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden";
      // Keep the native playback progress and all seeking handlers above this layer.
      timeline.insertBefore(layer, progress);
    }
    if (timelineView?.video !== video || timelineView.layer !== layer) {
      clearTimeline();
      timelineView = { video, layer };
    }
    for (const original of timeline.querySelectorAll(":scope > .fp-buffer, :scope > .fp-x-buffer")) {
      original.style.setProperty("visibility", "hidden", "important");
    }
    layer.hidden = !preferences.showTimeline;
    if (!preferences.showTimeline) return;

    let diskRanges = [];
    try {
      const root = document.documentElement;
      const stored = root.getAttribute("data-yb-cache-ranges-url") === location.href
        ? JSON.parse(root.getAttribute("data-yb-cache-ranges")) : null;
      if (Array.isArray(stored)) {
        diskRanges = stored
          .filter(pair => Array.isArray(pair) && Number.isFinite(pair[0]) &&
            Number.isFinite(pair[1]) && pair[0] >= 0 && pair[0] < video.duration && pair[1] > pair[0])
          .map(([start, end]) => [start, Math.min(end, video.duration)]);
      }
    } catch (_) {}
    drawRanges(layer, ranges, diskRanges, video.duration, false);
  }

  function drawRanges(layer, ranges, diskRanges, duration, highContrast) {
    const disk = bufferRanges.percentages(diskRanges, duration);
    const memory = bufferRanges.percentages(ranges, duration);
    const segments = [...disk, ...memory];
    while (layer.children.length > segments.length) layer.lastElementChild.remove();
    while (layer.children.length < segments.length) {
      const part = document.createElement("span");
      part.style.cssText = "position:absolute;top:0;height:100%;pointer-events:none";
      layer.append(part);
    }
    segments.forEach((segment, index) => {
      layer.children[index].style.left = `${segment.left}%`;
      layer.children[index].style.width = `${segment.width}%`;
      layer.children[index].style.background = index < disk.length
        ? "rgba(162,162,162,.20)"
        : highContrast ? "rgba(210,235,233,.85)" : "rgba(214,214,214,.28)";
    });
    layer.setAttribute("data-ranges", ranges.map(([start, end]) => `${start.toFixed(2)}-${end.toFixed(2)}`).join(","));
  }

  function ensureBadge() {
    const parent = external ? overlayParent() : document.body || document.documentElement;
    if (!parent) return null;
    if (badge && badge.host.isConnected) {
      if (external && badge.host.parentElement !== parent) parent.append(badge.host);
      return badge;
    }
    const host = document.createElement("div");
    host.id = "yummy-buffer-status";
    host.style.cssText = "position:fixed;top:8px;left:8px;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const label = document.createElement("button");
    label.type = "button";
    label.setAttribute("aria-expanded", "false");
    label.style.cssText = "display:block;padding:5px 8px;border:0;border-radius:7px;background:rgba(15,18,25,.9);color:#f3f5fa;font:12px/1.4 system-ui,sans-serif;box-shadow:0 1px 6px #0005;pointer-events:auto;cursor:pointer";
    const details = document.createElement("div");
    details.hidden = true;
    details.style.cssText = "margin-top:4px;padding:5px 8px;border-radius:7px;background:rgba(15,18,25,.9);color:#f3f5fa;font:12px/1.4 system-ui,sans-serif";
    label.addEventListener("click", () => {
      details.hidden = !details.hidden;
      label.setAttribute("aria-expanded", String(!details.hidden));
    });
    shadow.append(label, details);
    parent.append(host);
    badge = { host, label, details };
    return badge;
  }

  function reportPlayback(video, ahead, confirmed) {
    if (!hasTitleParent) return;
    if (resumeRequest && !resumeRequest.applied && isFrameEpisode(resumeRequest.episode) &&
        (!external || resumeRequest.frameUrl === location.href) &&
        video.readyState >= 1 && Number.isFinite(video.duration)) {
      try {
        video.currentTime = Math.min(resumeRequest.time, Math.max(0, video.duration - 1));
        resumeRequest.applied = true;
        acknowledgeResume(resumeRequest);
        return;
      } catch (_) {}
    }
    const now = performance.now();
    if (now - lastReport < 300) return;
    lastReport = now;
    const metadata = external ? { provider: external, frameUrl: location.href } : networkActivity(now);
    window.parent.postMessage({
      type: "yummy-buffer:playback",
      playing: !video.paused && !video.ended,
      ended: video.ended,
      seeking: video.seeking,
      episode: external ? 0 : Number(new URL(location.href).searchParams.get("episode")),
      ...metadata,
      ahead,
      time: video.currentTime,
      duration: video.duration,
      confirmed,
    }, parentOrigin);
  }

  function networkActivity(now) {
    const root = document.documentElement;
    const active = root.getAttribute("data-yb-network-active");
    const last = root.getAttribute("data-yb-network-last");
    const networkBusy = active !== null && /^\d+$/.test(active) ? Number(active) > 0 : null;
    const networkIdleMs = networkBusy === false && last !== null && last !== "" && Number.isFinite(Number(last))
      ? Math.max(0, now - Number(last)) : 0;
    return { networkBusy, networkIdleMs };
  }

  function bufferStatus(video, ahead, targetSeconds, confirmed) {
    const now = performance.now();
    const position = video.currentTime;
    const edge = position + ahead;
    const recent = bufferActivity.get(video);
    let grewAt = -Infinity;
    if (recent && !video.seeking && Math.abs(recent.position - position) < 3) {
      grewAt = edge > recent.edge + 0.05 ? now : recent.grewAt;
    }
    bufferActivity.set(video, { position, edge, grewAt });
    const remaining = Number.isFinite(video.duration) ? video.duration - position : Infinity;
    const toEnd = ahead > 0 && ahead >= remaining - 0.5;
    const full = (confirmed && ahead >= targetSeconds - 0.5) || toEnd;
    if (!confirmed && !external) return { label: "Налаштування плеєра не підтверджено", full: false };
    if (full) return { label: toEnd && (!confirmed || remaining < targetSeconds) ? "до кінця серії" : "ціль досягнута", full };
    if (video.seeking) return { label: "перемотування", full };
    if (!video.paused && !video.ended && video.readyState < 3) return { label: "очікує на відео", full };
    return { label: now - grewAt < 3000 ? "завантажується" : "запас поки не зростає", full };
  }

  function update() {
    for (const video of videos) if (!video.isConnected) videos.delete(video);
    const candidates = external ? [...videos].filter(v => {
      if (!globalThis.YummyPlayers.isPlaybackVideo(external, v)) return false;
      const rect = v.getBoundingClientRect();
      const style = getComputedStyle(v);
      return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
        rect.left < innerWidth && rect.top < innerHeight && style.visibility === "visible" && style.opacity !== "0";
    }) : [...videos];
    const video = candidates.sort((a, b) => {
      const area = v => v.clientWidth * v.clientHeight;
      return Number(!a.paused) - Number(!b.paused) || area(a) - area(b);
    }).pop();
    if (!video) {
      clearTimeline();
      if (badge) badge.host.hidden = true;
      return;
    }
    if (external && selectedVideo !== video) {
      selectedVideo = video;
      video.preload = "auto";
      lastReport = -Infinity;
    }
    const root = document.documentElement;
    const targetSeconds = external ? Number(video.getAttribute("data-yb-hls-target")) :
      Number(root.getAttribute("data-yb-target-seconds")) || 600;
    const confirmed = external ? targetSeconds > 0 : Boolean(root.getAttribute("data-yb-config-source"));
    const mediaReady = video.readyState >= 1 && !waitingMetadata.has(video) &&
      Number.isFinite(video.duration) && video.duration > 0;
    const ranges = mediaReady ? bufferRanges.read(video.buffered, video.duration) : [];
    const { ahead, behind } = bufferRanges.around(ranges, video.currentTime);
    if (mediaReady) {
      reportPlayback(video, ahead, confirmed);
      recoverFrameIfNeeded(video, ranges);
      if (external) syncExternalTimeline(video, ranges);
      else syncTimeline(video, ranges);
    } else clearTimeline();
    const view = ensureBadge();
    if (!view) return;
    if (external) {
      const rect = video.getBoundingClientRect();
      view.host.style.left = Math.max(0, rect.left) + 8 + "px";
      view.host.style.top = Math.max(0, rect.top) + 8 + "px";
    }
    view.host.hidden = !preferences.showCounter;
    const status = mediaReady ? bufferStatus(video, ahead, targetSeconds, confirmed)
      : { label: "очікує на відео", full: false };
    const cacheBytes = root.getAttribute("data-yb-cache-bytes");
    const cacheStatus = root.getAttribute("data-yb-cache-status");
    const details = [`Позаду ${format(behind)}`];
    if (cacheBytes !== null) details.push(`Диск ${(Number(cacheBytes) / 1048576).toFixed(1)} МіБ`);
    if (cacheStatus === "quota") details.push("Диск заповнений");
    if (cacheStatus === "error") details.push("Помилка запису кешу");
    const recoveries = frameWatchers.get(video)?.attempts;
    if (recoveries) details.push(`Спроб відновлення: ${recoveries}`);
    const preparedHits = Number(root.getAttribute("data-yb-prefetched-hits"));
    if (preparedHits > 0) details.push(`Із підготовленого кешу: ${preparedHits}`);
    const target = !external || confirmed ? ` з ${format(targetSeconds)}` : "";
    view.label.textContent = `Запас ${format(ahead)}${target} · ${status.label}`;
    view.label.style.color = status.full ? "#a9edbc" : "#f3f5fa";
    view.details.textContent = details.join(" · ");
  }

  chrome.storage.local.get(preferences, values => {
    for (const key of Object.keys(preferences)) preferences[key] = values[key] !== false;
    scheduleUpdate();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const key of Object.keys(preferences)) {
      if (changes[key]) preferences[key] = changes[key].newValue !== false;
    }
    scheduleUpdate();
  });
  const observation = external ? { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] } :
    { childList: true, subtree: true };
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof HTMLVideoElement) scan(record.target);
      for (const node of record.addedNodes) {
        scan(node);
        if (external) findShadowVideos(node);
      }
    }
  });
  observer.observe(document, observation);
  scan(document);
  if (external) {
    findShadowVideos(document);
    // An existing element may acquire a shadow root without a light-DOM mutation.
    setInterval(() => findShadowVideos(document), 2000);
  }
  setInterval(update, 500);
})();
