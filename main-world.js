(() => {
  "use strict";

  const prefetchSeconds = globalThis.YummyBufferPrefetchTarget;
  const TARGET_SECONDS = prefetchSeconds || 600;
  const FRAGMENT_RETRIES = 6;
  const FRAGMENT_RETRY_DELAY_MS = 500;
  const FRAGMENT_MAX_RETRY_DELAY_MS = 2000;
  const TARGET = Object.freeze({
    maxBufferLength: TARGET_SECONDS,
    maxMaxBufferLength: TARGET_SECONDS,
    maxBufferSize: prefetchSeconds === 20 ? 24000000 : prefetchSeconds ? 128 * 1024 * 1024 : 200000000,
    // Keep the watched window available for backward seeks in the active player.
    backBufferLength: prefetchSeconds ? 0 : TARGET_SECONDS,
    frontBufferFlushThreshold: TARGET_SECONDS,
    nudgeOnVideoHole: true,
  });
  let confirmedSource = "";
  const watchedSettings = new WeakSet();
  const wrappedConstructors = new WeakMap();

  function publish() {
    const root = document.documentElement;
    if (!root) return;
    if (!confirmedSource) {
      root.removeAttribute("data-yb-config-source");
      root.removeAttribute("data-yb-target-seconds");
      root.removeAttribute("data-yb-target-bytes");
      return;
    }
    root.setAttribute("data-yb-config-source", confirmedSource);
    root.removeAttribute("data-yb-target-bytes");
    root.setAttribute("data-yb-target-seconds", String(TARGET.maxBufferLength));
  }

  function fragmentRetry(retry) {
    return {
      ...retry,
      maxNumRetry: Math.max(retry?.maxNumRetry ?? 0, FRAGMENT_RETRIES),
      retryDelayMs: FRAGMENT_RETRY_DELAY_MS,
      maxRetryDelayMs: FRAGMENT_MAX_RETRY_DELAY_MS,
    };
  }

  function tuneFragmentRetries(config) {
    const policy = config.fragLoadPolicy;
    if (policy?.default) {
      config.fragLoadPolicy = {
        ...policy,
        default: {
          ...policy.default,
          timeoutRetry: fragmentRetry(policy.default.timeoutRetry),
          errorRetry: fragmentRetry(policy.default.errorRetry),
        },
      };
      return;
    }
    config.fragLoadingMaxRetry = Math.max(config.fragLoadingMaxRetry ?? 0, FRAGMENT_RETRIES);
    config.fragLoadingRetryDelay = FRAGMENT_RETRY_DELAY_MS;
    config.fragLoadingMaxRetryTimeout = FRAGMENT_MAX_RETRY_DELAY_MS;
  }

  function tune(config, source) {
    if (!config || typeof config !== "object") return false;
    try {
      for (const [key, value] of Object.entries(TARGET)) config[key] = value;
      tuneFragmentRetries(config);
      if (!config.fLoader && typeof globalThis.YummyCachedFragmentLoader === "function") {
        config.fLoader = globalThis.YummyCachedFragmentLoader;
      }
      if (!Object.entries(TARGET).every(([key, value]) => config[key] === value)) return false;
      confirmedSource = source;
      publish();
      return true;
    } catch (_) {
      if (confirmedSource === source) {
        confirmedSource = "";
        publish();
      }
      return false;
    }
  }

  function tuneSettings(settings) {
    if (!settings || typeof settings !== "object") return settings;
    tune(settings.hlsjs, "playerSettings.hlsjs");
    if (watchedSettings.has(settings)) return settings;
    watchedSettings.add(settings);
    const descriptor = Object.getOwnPropertyDescriptor(settings, "hlsjs");
    // Preserve accessors installed by the page or another extension.
    if (descriptor && (!descriptor.configurable || descriptor.get || descriptor.set)) return settings;
    let config = settings.hlsjs;
    try {
      Object.defineProperty(settings, "hlsjs", {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : true,
        get() { return config; },
        set(value) {
          config = value;
          if (!tune(config, "playerSettings.hlsjs")) {
            confirmedSource = "";
            publish();
          }
        },
      });
    } catch (_) {}
    return settings;
  }

  function wrapHls(Hls) {
    if (typeof Hls !== "function") return Hls;
    if (wrappedConstructors.has(Hls)) return wrappedConstructors.get(Hls);
    const wrapped = new Proxy(Hls, {
      construct(target, args, newTarget) {
        const config = { ...(args[0] || {}) };
        tune(config, "Hls constructor");
        return Reflect.construct(target, [config, ...args.slice(1)], newTarget);
      },
    });
    wrappedConstructors.set(Hls, wrapped);
    wrappedConstructors.set(wrapped, wrapped);
    return wrapped;
  }

  function watchGlobal(name, transform) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(window, name);
      if (descriptor && (!descriptor.configurable || descriptor.get || descriptor.set)) {
        if ("value" in descriptor) transform(descriptor.value);
        return;
      }
      let value = transform(descriptor ? descriptor.value : undefined);
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : true,
        get() { return value; },
        set(next) { value = transform(next); },
      });
    } catch (_) {}
  }

  // Kodik assigns window.playerSettings before it constructs its bundled HLS engine.
  watchGlobal("playerSettings", tuneSettings);
  // Fallback for versions which expose Hls as a global constructor.
  watchGlobal("Hls", wrapHls);
  document.addEventListener("DOMContentLoaded", publish, { once: true });

  if (prefetchSeconds) {
    // The hidden player must not publish its mute state as a playback preference.
    window.addEventListener("volumechange", event => {
      if (event.target instanceof HTMLMediaElement) event.stopImmediatePropagation();
    }, true);
    const videos = new WeakSet();
    const RETRY_DELAY = 1500;
    let clicks = 0;
    let firstClickAt = 0;
    let pageReady = document.readyState === "complete";
    function report(phase) {
      window.parent.postMessage({ type: "yummy-buffer:probe-phase", phase }, "*");
    }
    report("initialized");
    function startMuted() {
      const media = document.querySelectorAll("video");
      for (const video of media) {
        if (videos.has(video)) continue;
        videos.add(video);
        report("video");
        function start() {
          video.muted = true;
          if (!video.paused) return;
          video.play().catch(error => {
            if (error.name === "NotAllowedError") report("blocked");
            else if (video.currentSrc && error.name === "NotSupportedError") report("media-error");
          });
        }
        video.addEventListener("loadedmetadata", start, { once: true });
        video.addEventListener("play", () => { video.muted = true; });
        video.addEventListener("error", () => report("media-error"), { once: true });
        start();
      }
      if (media.length || !pageReady || clicks >= 2 ||
          (clicks && performance.now() - firstClickAt < RETRY_DELAY)) return;
      const playButton = document.querySelector(".play_background > a.play_button");
      if (!playButton?.getClientRects().length) return;
      clicks += 1;
      if (clicks === 1) {
        firstClickAt = performance.now();
        report("clicked");
        setTimeout(startMuted, RETRY_DELAY + 25);
      } else {
        report("retried");
      }
      playButton.click();
    }
    document.addEventListener("play", event => {
      if (event.target instanceof HTMLVideoElement) event.target.muted = true;
    }, true);
    function ready() {
      pageReady = true;
      setTimeout(startMuted, 0);
    }
    document.addEventListener("DOMContentLoaded", ready, { once: true });
    window.addEventListener("load", ready, { once: true });
    function watchVideos() {
      startMuted();
      new MutationObserver(startMuted).observe(document.documentElement, { childList: true, subtree: true });
    }
    if (document.documentElement) watchVideos();
    else document.addEventListener("DOMContentLoaded", watchVideos, { once: true });
  }
})();
