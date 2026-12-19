(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const site = globalThis.YummySite;
  const seen = new WeakSet();
  const videos = new Set();
  const bufferRanges = globalThis.YummyBufferRanges;
  // Only the external-player manifest entry loads this helper before content.js.
  const players = globalThis.YummyPlayers;
  const external = players?.externalProvider(location.href);
  const externalParent = external && players.playerParentOrigin();


  if (players && (!external || !externalParent)) return;
  // The next-episode frame can return before the normal overlay is created.
  // Connect storage here so it always uses the same limit as playback.
  if (site || /(^|\.)kodik(?:player\.com|\.info|\.biz)$/.test(location.hostname)) {
    const updated = new Set();
    function apply(key,value) {
      const root = document.documentElement;
      if (!root) return;
      if (key === "slowNetwork") {
        root.dataset.ybSlow = value === false ? "off" : "on";
        return;
      }
      const mib = [512,1024,2048,4096,8192].includes(value) ? value : 2048;
      if (root.dataset.ybCacheMiB === String(mib)) return;
      root.dataset.ybCacheMiB = String(mib);
      document.dispatchEvent(new Event("yb-cache-budget"));
    }
    const defaults = {cacheLimitMiB:2048,slowNetwork:true};
    ybApi.storage.onChanged.addListener((diff,area) => {
      if (area !== "local") return;
      for (const key of Object.keys(defaults)) {
        if (!diff[key]) continue;
        updated.add(key);
        apply(key,diff[key].newValue);
      }
    });
    ybApi.storage.local.get(defaults).then(data => {
      for (const key of Object.keys(defaults)) if (!updated.has(key)) apply(key,data[key]);
    }).catch(() => {});
  }
  // Only the extension popup may request a destructive action. The frame's
  // IndexedDB partition is the same one used by its media loader.
  if (!site?.target && !location.hash.startsWith("#yummy-buffer-next") &&
      (site || /(^|\.)kodik(?:player\.com|\.info|\.biz)$/.test(location.hostname))) {
    const management = async (action, expected) => {
      const d=document.documentElement.dataset;
      const id=d.ybPlayerId;
      if (!/^[a-f0-9]{64}$/.test(id) || (expected && id!==expected)) throw Error();
      const next=/^[a-f0-9]{64}$/.test(d.ybNextId) ? d.ybNextId : null;
      const db=await new Promise((resolve,reject)=>{
        const req=indexedDB.open("yummy-buffer-fragments",3);
        req.onupgradeneeded=()=>req.transaction.abort();
        req.onerror=()=>reject(req.error);
        req.onsuccess=()=>resolve(req.result);
      });
      try {
        return await new Promise((resolve,reject)=>{
          const tx=db.transaction(["state","fragments"],action==="status"?"readonly":"readwrite");
          const state=tx.objectStore("state");
          const bytes=state.get("bytes"),read=state.get("yb:pins");
          let result;
          read.onsuccess=()=>{
            const pins=new Map(read.result||[]);
            if (action==="pin") pins.set(id,next);
            if (action==="release") pins.delete(id);
            if (action==="all" || action==="clear") pins.clear();
            if (action==="clear") {
              tx.objectStore("fragments").clear();
              state.put(0,"bytes");
              state.delete("yb:pressure");
            }
            if (action!=="status") state.put([...pins],"yb:pins");
            result={id, next:!!next, pin:pins.has(id), count:pins.size,
              bytes:action==="clear"?0:bytes.result||0,limit:Number(d.ybCacheMiB||2048)*1048576,
              estimate:Number(d.ybSampleBytes||0)*(next?2:1),full:action!=='clear' && (['cache-full','quota'].includes(d.ybDiskReason)||['full','quota'].includes(d.ybCacheStatus))};
          };
          tx.onabort=()=>reject(tx.error);
          tx.oncomplete=()=>{
            if(action!=="status"){
              const ch=new BroadcastChannel("yb:fragments:3");
              ch.postMessage(action);ch.close();
            }
            resolve(result);
          };
        });
      } finally {db.close();}
    };
    ybApi.runtime.onMessage.addListener((m,sender,reply)=>{
      if (sender.id!==ybApi.runtime.id || m?.type!=="yb:manage" || !document.documentElement.dataset.ybPlayerId ||
          !["status","pin","release","all","clear"].includes(m.action) ||
          (m.action!=="status" && m.id!==document.documentElement.dataset.ybPlayerId)) return;
      management(m.action,m.id).then(reply,()=>reply({error:true}));
      return true;
    });
  }
  const preferences = { showCounter: true, autoHideCounter: true, showTimeline: true, recoverVideo: true,
    cacheFullEpisode: true };
  const COUNTER_DELAY = 3000;
  if (window === window.top && location.origin === "https://old.yummyani.me") {
    ybApi.runtime.sendMessage({ type: "anime:visit" }).catch(() => {});
    window.addEventListener("online", () => {
      if (ybApi.runtime?.id) ybApi.runtime.sendMessage({ type: "anime:visit" }).catch(() => {});
    });
  }
  const frameWatchers = new WeakMap();
  const bufferActivity = new WeakMap();
  const waitingMetadata = new WeakSet();
  const parentOrigin = externalParent || URL.parse(document.referrer)?.origin;
  const hasTitleParent = window.parent !== window &&
    ["https://old.yummyani.me", "https://old.yummy-ani.me"].includes(parentOrigin) &&
    !["#yummy-buffer-next", "#yummy-buffer-next-extended", "#yummy-buffer-next-full"].includes(location.hash);
  const nestedCvh = external === "CVH" && parentOrigin === "https://ru.yummyani.me";
  let badge;
  let counterUntil = 0;
  let seekGesture;
  let undoPoint;
  let timelineView;
  let updatePending = false;
  let lastReport = -Infinity;
  let reportedEnd = false;
  let lastResumeId = 0;
  let resumeRequest;
  let selectedVideo;
  let externalLayer;
  const shadowRoots = new WeakSet();

  // Some players stop buffering after 30–60 s in memory. Once playback
  // has actually started, a long quiet pause is safe for background work.
  const pausedSince = new WeakMap();
  function quietPause(video, ahead, network) {
    const since = pausedSince.get(video);
    return video.paused && !video.seeking && !video.error && !video.ended && video.readyState >= 2 &&
      video.played?.length > 0 && ahead >= 12 && !document.hidden &&
      since !== undefined && performance.now() - since >= 12000 &&
      network.networkBusy === false && network.networkIdleMs >= 8000;
  }

  let restored = false, lastSiteReport = 0, lastChoice = 0;
  function reportSite(video, ahead, confirmed) {
    if (!site || performance.now()-lastSiteReport < 450) return;
    lastSiteReport=performance.now();
    const data = document.documentElement.dataset;
    const state = site.selection();
    const network = networkActivity(lastSiteReport);
    const ready = preferences.cacheFullEpisode && data.ybDiskState === "ready" && matchesPlayer(data.ybDiskUrl) &&
      network.networkBusy === false && network.networkIdleMs > 2000 &&
      !video.seeking && !video.error && !video.ended && video.played.length > 0 &&
      (ahead >= Math.min(data.ybSlow==="on" ? 90 : 30,video.duration-video.currentTime)-0.25 ||
        quietPause(video, ahead, network));
    window.top.postMessage({type:"yb:watch",player:site.name,
      ...(site.name==="Ashdi" && {vodPath:location.pathname}),episode:state.episode,season:state.season,
      voice:state.voice,next:!!state.next,available:state.available||0,time:video.currentTime,duration:video.duration,started:video.played.length>0,
      paused:video.paused,seeking:video.seeking,ended:video.ended,restored,ready,
      room:data.ybRoomRevision,disk:diskSummary(data),failed:data.ybDiskState==="failed"},site.topOrigin);
  }
  if (site && !site.inline) {
    window.addEventListener("message",e=>{
      if (e.origin!==site.topOrigin || e.source!==window.top || !e.data) return;
      const {type,episode,season,voice,time,duration}=e.data;
      if(type==="yb:undo") return undoSeek();
      if(type==="yb:retry") return document.dispatchEvent(new Event("yb-disk-retry"));
      if(type!=="yb:restore" || restored || !Number.isSafeInteger(episode) || episode<1 || !Number.isFinite(time) || time<0) return;
      const state=site.selection();
      if((site.name==="Kodik" || site.name==="YummyAnime") && state.episode && state.episode!==episode){
        if(Date.now()-lastChoice>3000){ lastChoice=Date.now();site.select(season,episode,voice); }
        return;
      }
      const v=selectedVideo;
      if(!v?.isConnected || v.readyState<1 || !Number.isFinite(v.duration) || !Number.isFinite(duration) ||
         Math.abs(v.duration-duration)>2 || time>v.duration || v.seeking || Date.now()-lastChoice<1300 ||
         (state.episode && episode!==state.episode) || (season && season!==state.season) ||
         (voice && voice!==state.voice))return;
      restored=true;
      if (time && Math.abs(v.currentTime-time)>1) v.currentTime=time;
    });
    if(site.target){
      // A separate, muted frame selects only an existing episode via the native UI.
      // Never change the foreground player's selection or seek its video for prefetch.
      let selected = false, started = false, attempts=0;
      document.addEventListener("play",e=>{if(e.target instanceof HTMLVideoElement)e.target.muted=true;},true);
      setInterval(()=>{
        const state=site.selection();
        if(site.name!=="Ashdi" && state.episode!==site.target){
          if(!selected && state.episode && document.readyState==="complete") selected=site.select(site.season,site.target);
          return;
        }
        const v=site.name==="Kodik" ? document.querySelector(".flowplayer video.hlsjs-engine") : document.querySelector(site.selector);
        if(v)v.muted=true;
        const root=document.documentElement;
        if(!started && !root.dataset.ybDiskState && document.readyState==="complete"){
          const button=site.name==="Kodik"?document.querySelector(".play_button"):
            site.name==="YummyAnime"?document.querySelector(".vjs-big-play-button"):null;
          if(button && (!v?.currentSrc || site.name === "YummyAnime") && button.getClientRects().length){
            started=true;button.click();
            if(site.name==="Kodik" && ++attempts<3)setTimeout(()=>{started=false;},3000);
          }
          else if(site.name==="Ashdi" && v){started=true;document.dispatchEvent(new Event("yb-stage-player"));}
        }
        const data=root.dataset;
        if(!data.ybDiskState)return;
        if(v && !v.paused && v.readyState>=1)v.pause();
        data.ybDiskRequest="run";
        document.dispatchEvent(new Event("yb-disk-control"));
        window.top.postMessage({type:"yb:stage",episode:site.name==="Ashdi" ? site.target : state.episode,season:state.season||0,diskId:data.ybDiskId,state:data.ybDiskState,reason:data.ybDiskReason,voice:state.voice,
          seconds:Number(data.ybDiskSeconds),attempt:Number(data.ybDiskAttempt)},site.topOrigin);
      },500);
      return;
    }
  }


  function isFrameEpisode(episode) {
    if (external) return true;
    const current = Number(new URL(location.href).searchParams.get("episode"));
    return !current || current === episode;
  }

  function acknowledgeResume(request) {
    window.parent.postMessage({ type: "yummy-buffer:resumed", requestId: request.requestId,
      time: request.time, ...(external && { provider: external, frameUrl: location.href }) }, parentOrigin);
  }

  if (hasTitleParent || nestedCvh) {
    window.addEventListener("message", event => {
      if (event.origin !== parentOrigin || event.source !== window.parent || !event.data) return;
      const { type, requestId, time, episode } = event.data;
      if (type === "yummy-buffer:undo-seek") {
        undoSeek();
        return;
      }
      if (type === "yummy-buffer:retry-disk" && hasTitleParent && !external && isFrameEpisode(episode)) {
        document.dispatchEvent(new Event("yb-disk-retry"));
        return;
      }
      if (!hasTitleParent) return;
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

  function showControls() {
    const now = performance.now();
    if (now >= counterUntil && preferences.showCounter) scheduleUpdate();
    counterUntil = now + COUNTER_DELAY;
  }

  // Capture the position before a player handles input. A drag can trigger many
  // seeking events, all of which belong to the same original pointer press.
  function startGesture(pointerId) {
    const video = selectedVideo;
    if (!video?.isConnected || video.readyState < 1 || waitingMetadata.has(video)) return;
    seekGesture = { video, time: video.currentTime, url: location.href, pointerId,
      expires: performance.now() + (pointerId === undefined ? 700 : 60000) };
  }

  function noteUserSeek(video) {
    const gesture = seekGesture;
    if (gesture?.video !== video || gesture.url !== location.href || performance.now() > gesture.expires ||
        Math.abs(gesture.time - video.currentTime) < 0.25) return;
    undoPoint = { video, url: location.href, time: gesture.time, hintUntil: performance.now() + COUNTER_DELAY };
    showControls();
  }

  function undoSeek() {
    if (document.visibilityState !== "visible") return false;
    if (external === "CVH" && !nestedCvh && !selectedVideo) {
      const child = [...document.querySelectorAll("iframe")].find(frame =>
        players.externalProvider(frame.src) === "CVH" && new URL(frame.src).origin === "https://player.cdnvideohub.com" &&
        frame.getClientRects().length);
      if (!child?.contentWindow) return false;
      child.contentWindow.postMessage({ type: "yummy-buffer:undo-seek" }, "https://player.cdnvideohub.com");
      return true;
    }
    const video = selectedVideo;
    if (!video?.isConnected || undoPoint?.video !== video || undoPoint.url !== location.href ||
        video.readyState < 1 || waitingMetadata.has(video)) return false;
    seekGesture = null;
    try {
      video.currentTime = undoPoint.time;
    } catch (_) { return false; }
    undoPoint = null;
    showControls();
    return true;
  }

  window.addEventListener("pointermove", showControls, { passive: true, capture: true });
  window.addEventListener("pointerdown", event => {
    showControls();
    if ((site || hasTitleParent || nestedCvh) && event.isTrusted && event.button === 0 && event.isPrimary) {
      startGesture(event.pointerId);
    }
  }, true);
  window.addEventListener("pointerup", event => {
    if (seekGesture?.pointerId === event.pointerId) seekGesture.expires = performance.now() + 700;
  }, true);
  window.addEventListener("pointercancel", () => { seekGesture = null; }, true);
  window.addEventListener("keydown", event => {
    if ((!site && !hasTitleParent && !nestedCvh) || !event.isTrusted || event.defaultPrevented || event.isComposing || event.ctrlKey ||
        event.metaKey || event.shiftKey || event.composedPath().some(node =>
          node.isContentEditable || node.matches?.("input,textarea,select,[role=textbox]"))) return;
    showControls();
    if (event.altKey) {
      if (event.code === "KeyZ" && !event.repeat && undoSeek()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (!event.repeat && /^(ArrowLeft|ArrowRight|Home|End|KeyJ|KeyL|Digit\d)$/.test(event.code)) startGesture();
  }, true);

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
    const active = navigator.onLine!==false && !document.documentElement.dataset.ybReconnect && preferences.recoverVideo && document.visibilityState === "visible" && video.clientWidth > 0 && video.clientHeight > 0;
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
      seekGesture = null;
      video.currentTime = target;
      showControls();
      record.attempts++;
      video.setAttribute("data-yb-frame-recovery-attempts", String(record.attempts));
    } catch (_) {}
  }

  function scan(root) {
    if (!root || ![1, 9, 11].includes(root.nodeType)) return;
    const include = video => {
      if (site || !external || globalThis.YummyPlayers.isPlaybackVideo(external, video)) videos.add(video);
    };
    if (root instanceof HTMLVideoElement) include(root);
    if (root.querySelectorAll) root.querySelectorAll("video").forEach(include);
    for (const video of videos) {
      if (seen.has(video)) continue;
      seen.add(video);
      if (!external) video.preload = "auto";
      watchFrames(video);
      const resetSource = () => {
        pausedSince.delete(video);
        waitingMetadata.add(video);
        bufferActivity.delete(video);
        if (selectedVideo === video) {
          pauseDisk();
          seekGesture = null;
          undoPoint = null;
          reportedEnd = false;
        }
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
      const interruptPause = () => {
        pausedSince.delete(video);
        if (selectedVideo === video) pauseDisk();
      };
      video.addEventListener("play", interruptPause);
      video.addEventListener("seeking", () => {
        interruptPause();
        noteUserSeek(video);
      });
      for (const event of ["progress", "durationchange", "seeked", "seeking",
        "timeupdate", "playing", "pause", "waiting", "ended", "error", "ratechange"]) {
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

  function finishEstimate(video) {
    if (video.ended || !(video.playbackRate > 0)) return "";
    const seconds = Math.ceil((video.duration - video.currentTime) / video.playbackRate);
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    const end = new Date(Date.now() + seconds * 1000);
    const clock = [end.getHours(), end.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
    return `Ще ${format(seconds)} · кінець о ${clock}`;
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
    drawRanges(externalLayer, ranges, video.duration, true);
  }

  function matchesPlayer(savedUrl) {
    if (!savedUrl) return false;
    if (savedUrl === location.href) return true;
    const saved = URL.parse(savedUrl);
    if (!saved) return false;
    const current = new URL(location.href);
    // Match playerKey in fragment-cache.js. A bookmark or resume position can
    // change in place while the same episode remains open.
    for (const url of [saved, current]) {
      url.hash = "";
      for (const key of ["start_from", "skip_button", "hide_resume_button"]) url.searchParams.delete(key);
      url.searchParams.sort();
    }
    return saved.href === current.href;
  }

  function syncTimeline(video, ranges) {
    const player = video.closest(".flowplayer");
    const timeline = player && player.querySelector(".fp-timeline");
    const progress = timeline?.querySelector(":scope > .fp-progress");
    if (!progress && site) return syncExternalTimeline(video,ranges);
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

    // A verified playlist can differ from the media duration by a few frames.
    const disk = document.documentElement.dataset;
    if (disk.ybDiskState === "ready" && matchesPlayer(disk.ybDiskUrl) &&
        Math.abs(Number(disk.ybDiskTarget) - video.duration) < 1) {
      drawRanges(layer, [[0, video.duration]], video.duration, false);
      return;
    }
    let diskRanges = [];
    try {
      const root = document.documentElement;
      const stored = matchesPlayer(root.getAttribute("data-yb-cache-ranges-url"))
        ? JSON.parse(root.getAttribute("data-yb-cache-ranges")) : null;
      if (Array.isArray(stored)) {
        diskRanges = stored
          .filter(pair => Array.isArray(pair) && Number.isFinite(pair[0]) &&
            Number.isFinite(pair[1]) && pair[0] >= 0 && pair[0] < video.duration && pair[1] > pair[0])
          .map(([start, end]) => [start, Math.min(end, video.duration)]);
      }
    } catch (_) {}
    drawRanges(layer, bufferRanges.merge(ranges, diskRanges), video.duration, false);
  }

  function drawRanges(layer, ranges, duration, highContrast) {
    const segments = bufferRanges.percentages(ranges, duration);
    while (layer.children.length > segments.length) layer.lastElementChild.remove();
    while (layer.children.length < segments.length) {
      const part = document.createElement("span");
      part.style.cssText = "position:absolute;top:0;height:100%;pointer-events:none";
      layer.append(part);
    }
    segments.forEach((segment, index) => {
      layer.children[index].style.left = `${segment.left}%`;
      layer.children[index].style.width = `${segment.width}%`;
      layer.children[index].style.background = highContrast ? "rgba(210,235,233,.85)" : "#888";
    });
    layer.setAttribute("data-ranges", ranges.map(([start, end]) => `${start.toFixed(2)}-${end.toFixed(2)}`).join(","));
  }

  function ensureBadge() {
    const parent = overlayParent();
    if (!parent) return null;
    if (badge && badge.host.isConnected) {
      if (badge.host.parentElement !== parent) parent.append(badge.host);
      return badge;
    }
    const host = document.createElement("div");
    host.id = "yummy-buffer-status";
    host.style.cssText = "position:fixed;top:8px;left:8px;max-width:calc(100vw - 16px);z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const label = document.createElement("button");
    label.type = "button";
    label.setAttribute("aria-expanded", "false");
    label.style.cssText = "display:block;text-align:left;padding:5px 8px;border:0;border-radius:7px;background:rgba(15,18,25,.9);color:#f3f5fa;font:12px/1.4 system-ui,sans-serif;font-variant-numeric:tabular-nums;box-shadow:0 1px 6px #0005;pointer-events:auto;cursor:pointer";
    const disk = document.createElement("span");
    disk.style.cssText = "display:none;font-weight:600";
    const summary = document.createElement("span");
    const estimate = document.createElement("span");
    estimate.style.cssText = "color:#d1dae9;font-size:11px";
    label.append(disk, summary, estimate);
    const details = document.createElement("div");
    details.hidden = true;
    details.style.cssText = "margin-top:4px;padding:5px 8px;border-radius:7px;background:rgba(15,18,25,.9);color:#f3f5fa;font:12px/1.4 system-ui,sans-serif";
    label.addEventListener("click", () => {
      details.hidden = !details.hidden;
      label.setAttribute("aria-expanded", String(!details.hidden));
      showControls();
      scheduleUpdate();
    });
    label.addEventListener("focus", showControls);
    label.addEventListener("blur", showControls);
    shadow.append(label, details);
    parent.append(host);
    badge = { host, label, disk, summary, estimate, details };
    return badge;
  }

  function pauseDisk() {
    const data = document.documentElement?.dataset;
    if (!data || data.ybDiskRequest !== "run") return;
    data.ybDiskRequest = "pause";
    document.dispatchEvent(new Event("yb-disk-control"));
  }

  function diskActivity(video, ahead, confirmed, network) {
    const root = document.documentElement;
    const data = root?.dataset;
    if (!data?.ybDiskState || data.ybDiskState === "unsupported" || !matchesPlayer(data.ybDiskUrl)) return {};
    const started = !video.paused || video.played?.length > 0;
    const remaining = video.duration - video.currentTime;
    const enough = ahead >= 1 && ahead + 1 >= Math.min(580, remaining);
    const gentle = data.ybSlow === "on";
    const idle = (data.ybReconnect==="1" && network.networkBusy===false && network.networkIdleMs>=250) || quietPause(video, ahead, network) || network.networkBusy === false && (enough ? network.networkIdleMs >= (gentle ? 1200 : 800) :
      ahead >= (gentle && !video.paused ? 150 : 90) && network.networkIdleMs >= 8000);
    const allowed = confirmed && started && preferences.cacheFullEpisode && !document.hidden &&
      !video.seeking && !video.ended && !video.error && (!resumeRequest || resumeRequest.applied) && idle;
    data.ybDiskRequest = allowed ? "run" : "pause";
    document.dispatchEvent(new Event("yb-disk-control"));
    if (!preferences.cacheFullEpisode) return {};
    return { diskState: data.ybDiskState, diskSeconds: Number(data.ybDiskSeconds),
      diskTarget: Number(data.ybDiskTarget), diskReason: data.ybDiskReason, diskRevision: data.ybDiskRevision };
  }

  function diskSummary(data) {
    const state = data?.ybDiskState;
    const target = Number(data?.ybDiskTarget);
    const seconds = Number(data?.ybDiskSeconds);
    if ((external && !site) || !preferences.cacheFullEpisode || !matchesPlayer(data?.ybDiskUrl) ||
        !Number.isFinite(target) || target <= 0 || !Number.isFinite(seconds) || seconds < 0) return "";
    if (state === "ready") return `Уся серія на диску · ${format(target)}`;
    const progress = `На диску ${format(seconds)} / ${format(target)}`;
    if (state === "failed") {
      const full = ["quota", "cache-full"].includes(data.ybDiskReason);
      return progress + (full ? " · бракує місця" : " · збій");
    }
    if (state === "waiting" && data.ybDiskReason==="offline") return progress + " · немає мережі";
    if (state === "waiting" && data.ybDiskReason==="retry-network") return progress + " · повторюю запит";
    if (state === "loading") return progress;
    if (state === "waiting" && seconds > 0) return progress + " · пауза";
    return "";
  }

  function reportPlayback(video, ahead, confirmed) {
    if (!hasTitleParent) return;
    if (resumeRequest && !resumeRequest.applied && isFrameEpisode(resumeRequest.episode) &&
        (!external || resumeRequest.frameUrl === location.href) &&
        video.readyState >= 1 && Number.isFinite(video.duration)) {
      try {
        seekGesture = null;
        undoPoint = null;
        video.currentTime = Math.min(resumeRequest.time, Math.max(0, video.duration - 1));
        resumeRequest.applied = true;
        acknowledgeResume(resumeRequest);
        return;
      } catch (_) {}
    }
    const now = performance.now();
    if (now - lastReport < 300 && (!video.ended || reportedEnd)) return;
    lastReport = now;
    reportedEnd = video.ended;
    const metadata = external ? { provider: external, frameUrl: location.href } : networkActivity(now);
    window.parent.postMessage({
      type: "yummy-buffer:playback",
      playing: !video.paused && !video.ended,
      ended: video.ended,
      seeking: video.seeking,
      episode: external ? 0 : Number(new URL(location.href).searchParams.get("episode")),
      ...metadata,
      ...(!external && diskActivity(video, ahead, confirmed, metadata)),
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
    if (video.error) return { label: "помилка відео", full: false };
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
      if (site?.inline && Number.isFinite(v.duration) && v.duration<60) return false;
      const rect = v.getBoundingClientRect();
      if (site?.inline && (rect.width<160 || rect.height<85)) return false;
      const style = getComputedStyle(v);
      return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
        rect.left < innerWidth && rect.top < innerHeight && style.visibility === "visible" && style.opacity !== "0";
    }) : [...videos].filter(v => {
      if (site) return v.matches(site.selector) && (!Number.isFinite(v.duration) || v.duration>45);
      if (!hasTitleParent) return true;
      // A short clip before the episode cannot contain the pending bookmark.
      // Keep the request intact until the actual media has loaded.
      if (resumeRequest && !resumeRequest.applied && Number.isFinite(v.duration) &&
          resumeRequest.time >= v.duration) return false;
      return !v.closest?.(".preroll,.vast-ad,.ad-container,.vjs-ad-playing,[data-ad-playing='true']");
    });
    const video = candidates.sort((a, b) => {
      if (hasTitleParent && !external) {
        const main = v => Number(!!v.matches?.(".flowplayer video.fp-engine, .flowplayer video.hlsjs-engine"));
        if (main(a) !== main(b)) return main(a) - main(b);
      }
      const area = v => v.clientWidth * v.clientHeight;
      return Number(!a.paused) - Number(!b.paused) || area(a) - area(b);
    }).pop();
    if (selectedVideo !== video) {
      if (selectedVideo) pausedSince.delete(selectedVideo);
      pauseDisk();
      selectedVideo = video;
      seekGesture = null;
      undoPoint = null;
      lastReport = -Infinity;
      reportedEnd = false;
      counterUntil = performance.now() + COUNTER_DELAY;
      if (video && external) video.preload = "auto";
    }
    if (!video) {
      delete document.documentElement.dataset.ybOfflineSeconds;
      clearTimeline();
      if (badge) badge.host.hidden = true;
      return;
    }
    const root = document.documentElement;
    const targetSeconds = external ? Number(video.getAttribute("data-yb-hls-target")) :
      Number(root.getAttribute("data-yb-target-seconds")) || 600;
    const confirmed = external ? targetSeconds > 0 : Boolean(root.getAttribute("data-yb-config-source"));
    const mediaReady = video.readyState >= 1 && !waitingMetadata.has(video) &&
      Number.isFinite(video.duration) && video.duration > 0;
    const ranges = mediaReady ? bufferRanges.read(video.buffered, video.duration) : [];
    const { ahead, behind } = bufferRanges.around(ranges, video.currentTime);
    if (mediaReady && video.paused && !video.seeking && !video.error && !video.ended &&
        video.played?.length && !document.hidden) {
      if (!pausedSince.has(video)) pausedSince.set(video, performance.now());
    } else pausedSince.delete(video);
    if (site?.inline) globalThis.YummyCinemaProgress?.(video);
    else if (site) reportSite(video,ahead,confirmed);
    if (mediaReady) {
      if (site) diskActivity(video,ahead,confirmed,networkActivity(performance.now()));
      reportPlayback(video, ahead, confirmed);
      recoverFrameIfNeeded(video, ranges);
      if (external) syncExternalTimeline(video, ranges);
      else syncTimeline(video, ranges);
    } else {
      pauseDisk();
      clearTimeline();
    }
    const view = ensureBadge();
    if (!view) return;
    if (external) {
      const rect = video.getBoundingClientRect();
      view.host.style.left = Math.max(0, rect.left) + 8 + "px";
      view.host.style.top = Math.max(0, rect.top) + 8 + "px";
    }
    const status = mediaReady || video.error ? bufferStatus(video, ahead, targetSeconds, confirmed)
      : { label: "очікує на відео", full: false };
    const cacheBytes = root.getAttribute("data-yb-cache-bytes");
    const cacheStatus = root.getAttribute("data-yb-cache-status");
    const cacheIssue = cacheStatus === "quota" || cacheStatus === "error";
    const d=root.dataset;
    d.ybPosition=String(video.currentTime);
    let diskText = mediaReady ? diskSummary(d) : "";
    if(mediaReady && confirmed && !video.mediaKeys && !d.ybSeparateAudio && d.ybPlayable &&
        matchesPlayer(d.ybDiskUrl) && Math.abs(Number(d.ybDiskTarget)-video.duration)<1) {
      // Merge actual MSE spans and exact current-playlist hits only until the first hole.
      let end=video.currentTime;
      try {
        const spans=[...ranges,...JSON.parse(d.ybPlayable)].sort((a,b)=>a[0]-b[0]);
        for(const [a,b] of spans) {
          if(!Number.isFinite(a)||!Number.isFinite(b)||a>end+1e-6)break;
          end=Math.max(end,b);
        }
        const seconds=Math.max(0,Math.min(end,video.duration)-video.currentTime);
        d.ybOfflineSeconds=String(seconds);
        diskText="Без мережі "+format(seconds)+(diskText?" · "+diskText:"");
      } catch { delete d.ybOfflineSeconds; }
    } else delete d.ybOfflineSeconds;
    if (d.ybCacheStatus==="full") diskText+=" · бракує місця";
    const diskFailed = diskText && root.dataset.ybDiskState === "failed";
    const lowReserve = !status.full && ahead < 10 * (video.playbackRate || 1);
    const needsAttention = !mediaReady || video.error || video.seeking || video.readyState < 3 ||
      lowReserve || cacheIssue || (!external && !confirmed);
    const now = performance.now();
    if (needsAttention || diskFailed || video.paused || video.ended) counterUntil = now + COUNTER_DELAY;
    const interactive = now < counterUntil || !view.details.hidden || view.label.matches?.(":focus-visible");
    view.host.hidden = !preferences.showCounter || (preferences.autoHideCounter && !interactive);
    if (view.host.hidden) return;
    const details = [`Позаду ${format(behind)}`];
    view.disk.textContent = diskText;
    view.disk.style.display = diskText ? "block" : "none";
    view.disk.style.color = diskFailed ? "#ffc8a3" : "#87e8c1";
    if (diskText && confirmed) details.push(`Ціль у пам’яті ${format(targetSeconds)}`);
    if (cacheBytes !== null) {
      const limit = Number(root.dataset.ybCacheMiB);
      const cap = [512,1024,2048,4096,8192].includes(limit) ? " / " + limit : "";
      details.push("Увесь кеш " + (Number(cacheBytes) / 1048576).toFixed(1) + cap + " МіБ");
    }
    if (mediaReady && video.playbackRate > 0 && video.playbackRate !== 1)
      details.push("За швидкості " + video.playbackRate + "× вистачить на " + format(ahead / video.playbackRate));
    if (cacheStatus === "quota") details.push("Вичерпано квоту сховища браузера");
    if (cacheStatus === "error") details.push("Помилка запису кешу");
    const recoveries = frameWatchers.get(video)?.attempts;
    if (recoveries) details.push(`Спроб відновлення: ${recoveries}`);
    if (d.ybMediaReads!=null && d.ybMediaRequests!=null) {
      details.push("Відео з кешу YB: "+(Number(d.ybMediaReads)||0)+
        " · Запитів поза кешем YB: "+(Number(d.ybMediaRequests)||0));
      if (d.ybPlanChanged==="1") details.push("Змінився список фрагментів (якість або адреси)");
    }
    const preparedHits = Number(root.getAttribute("data-yb-prefetched-hits"));
    if (preparedHits > 0) details.push(`Із підготовленого кешу: ${preparedHits}`);
    const target = !external || confirmed ? ` з ${format(targetSeconds)}` : "";
    const issue = cacheIssue ? (cacheStatus === "quota" ? "вичерпано квоту сховища браузера" : "помилка кешу") : status.label;
    const reserve = external ? "Запас" : "Запас у пам’яті";
    view.summary.textContent = `${reserve} ${format(ahead)}${diskText ? "" : target}` +
      (!diskText || needsAttention ? " · " + issue : "");
    view.summary.style.color = cacheIssue || video.error ? "#ffc8a3" : status.full && !diskText ? "#a9edbc" : "#f3f5fa";
    const undoHint = undoPoint?.url === location.href ? `Alt+Z · повернутися до ${format(undoPoint.time)}` : "";
    const showHint = undoHint && now < undoPoint.hintUntil && view.details.hidden;
    const estimate = mediaReady && !video.error && interactive ? finishEstimate(video) : "";
    view.estimate.textContent = showHint ? undoHint : estimate;
    view.estimate.style.display = view.estimate.textContent ? "block" : "none";
    if (undoHint && !showHint) details.push(undoHint);
    view.details.textContent = details.join(" · ");
  }

  ybApi.storage.local.get(preferences).then(values => {
    for (const key of Object.keys(preferences)) preferences[key] = values[key] !== false;
    scheduleUpdate();
  }).catch(() => {});
  ybApi.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const key of Object.keys(preferences)) {
      if (changes[key]) preferences[key] = changes[key].newValue !== false;
    }
    if (!preferences.cacheFullEpisode) pauseDisk();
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
  if(site?.inline){
    document.addEventListener("scroll",scheduleUpdate,{capture:true,passive:true});
    window.addEventListener("resize",scheduleUpdate,{passive:true});
    document.addEventListener("fullscreenchange",scheduleUpdate);
  }
  setInterval(update, 500);
})();
