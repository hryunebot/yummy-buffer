(() => {
  "use strict";

  const TARGET_SECONDS = 600;
  const TARGET = Object.freeze({
    maxBufferLength: TARGET_SECONDS,
    maxMaxBufferLength: TARGET_SECONDS,
    maxBufferSize: 200000000,
    // Leave space in the media buffer for the new position after a seek.
    // Earlier downloaded fragments can still be loaded from the disk cache.
    backBufferLength: 60,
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

  function tune(config, source) {
    if (!config || typeof config !== "object") return false;
    try {
      for (const [key, value] of Object.entries(TARGET)) config[key] = value;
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
})();
