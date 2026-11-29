(() => {
  "use strict";
  const seen = new WeakSet();
  const videos = new Set();
  const bufferRanges = globalThis.YummyBufferRanges;
  const preferences = { showCounter: true, showTimeline: true, recoverVideo: true };
  const frameWatchers = new WeakMap();
  let badge;
  let updatePending = false;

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
      watcher.frame(now, video.currentTime);
      video.requestVideoFrameCallback(observe);
    };
    video.requestVideoFrameCallback(observe);
    const markSeek = () => watcher.seek(performance.now(), video.currentTime);
    video.addEventListener("seeking", markSeek);
    video.addEventListener("seeked", markSeek);
    video.addEventListener("emptied", () => watcher.reset());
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
    if (root instanceof HTMLVideoElement) videos.add(root);
    if (root.querySelectorAll) root.querySelectorAll("video").forEach(video => videos.add(video));
    for (const video of videos) {
      if (seen.has(video)) continue;
      seen.add(video);
      video.preload = "auto";
      watchFrames(video);
      for (const event of ["progress", "loadedmetadata", "durationchange", "seeked", "seeking", "emptied", "timeupdate"]) {
        video.addEventListener(event, scheduleUpdate);
      }
      scheduleUpdate();
    }
  }

  function format(seconds) {
    const whole = Math.max(0, Math.floor(seconds));
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  }

  function syncTimeline(video, ranges) {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    const player = video.closest(".flowplayer");
    const timeline = player && player.querySelector(".fp-timeline");
    if (!timeline) return;
    const progress = timeline.querySelector(":scope > .fp-progress");
    if (!progress) return;

    let layer = timeline.querySelector(":scope > .yb-buffer-ranges");
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "yb-buffer-ranges";
      layer.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden";
      // Keep the native playback progress and all seeking handlers above this layer.
      timeline.insertBefore(layer, progress);
    }
    for (const original of timeline.querySelectorAll(":scope > .fp-buffer, :scope > .fp-x-buffer")) {
      original.style.setProperty("visibility", "hidden", "important");
    }
    layer.hidden = !preferences.showTimeline;
    if (!preferences.showTimeline) return;

    let diskRanges = [];
    try {
      const stored = JSON.parse(document.documentElement.getAttribute("data-yb-cache-ranges"));
      if (Array.isArray(stored)) {
        diskRanges = stored
          .filter(pair => Array.isArray(pair) && Number.isFinite(pair[0]) &&
            Number.isFinite(pair[1]) && pair[0] >= 0 && pair[0] < video.duration && pair[1] > pair[0])
          .map(([start, end]) => [start, Math.min(end, video.duration)]);
      }
    } catch (_) {}
    const disk = bufferRanges.percentages(diskRanges, video.duration);
    const memory = bufferRanges.percentages(ranges, video.duration);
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
        : "rgba(214,214,214,.28)";
    });
    layer.setAttribute("data-ranges", ranges.map(([start, end]) => `${start.toFixed(2)}-${end.toFixed(2)}`).join(","));
  }

  function ensureBadge() {
    if (badge && badge.host.isConnected) return badge;
    const parent = document.body || document.documentElement;
    if (!parent) return null;
    const host = document.createElement("div");
    host.id = "yummy-buffer-status";
    host.style.cssText = "position:fixed;top:8px;left:8px;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const label = document.createElement("span");
    label.style.cssText = "display:block;padding:5px 8px;border-radius:7px;background:rgba(15,18,25,.85);color:#f3f5fa;font:12px/1.4 system-ui,sans-serif;box-shadow:0 1px 6px #0005";
    shadow.append(label);
    parent.append(host);
    badge = { host, label };
    return badge;
  }

  function update() {
    for (const video of videos) if (!video.isConnected) videos.delete(video);
    const video = [...videos].sort((a, b) => {
      const area = v => v.clientWidth * v.clientHeight;
      return Number(!a.paused) - Number(!b.paused) || area(a) - area(b);
    }).pop();
    if (!video) {
      if (badge) badge.host.hidden = true;
      return;
    }
    const view = ensureBadge();
    if (!view) return;
    view.host.hidden = !preferences.showCounter;
    const root = document.documentElement;
    const targetSeconds = Number(root.getAttribute("data-yb-target-seconds")) || 600;
    const confirmed = Boolean(root.getAttribute("data-yb-config-source"));
    const ranges = bufferRanges.read(video.buffered, video.duration);
    const { ahead, behind } = bufferRanges.around(ranges, video.currentTime);
    recoverFrameIfNeeded(video, ranges);
    syncTimeline(video, ranges);
    const status = confirmed ? `цель ${format(targetSeconds)}` : "перехват не подтверждён";
    const cacheBytes = root.getAttribute("data-yb-cache-bytes");
    const cacheStatus = root.getAttribute("data-yb-cache-status");
    let cache = cacheBytes === null ? "" : ` · Диск ${(Number(cacheBytes) / 1048576).toFixed(1)} МиБ`;
    if (cacheStatus === "quota") cache += " · квота диска";
    if (cacheStatus === "error") cache += " · ошибка записи кэша";
    view.label.textContent = `Буфер ↑ ${format(ahead)} ↓ ${format(behind)} · ${status}${cache}`;
    view.label.style.color = confirmed && ahead >= 120 ? "#a9edbc" : "#f3f5fa";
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
  scan(document);
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) scan(node);
  }).observe(document, { childList: true, subtree: true });
  setInterval(update, 500);
})();
