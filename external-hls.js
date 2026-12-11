(() => {
  "use strict";
  const players = globalThis.YummyPlayers;
  const provider = players?.externalProvider(location.href);
  if (!provider || !players.playerParentOrigin()) return;

  const limits = {
    maxBufferLength: 600,
    maxMaxBufferLength: 600,
    maxBufferSize: 200000000,
    backBufferLength: 600,
  };
  const installed = new WeakSet();
  const attached = new WeakMap();

  function configure(config) {
    if (!config || !Object.keys(limits).every(key => typeof config[key] === "number")) return false;
    // Each supported instance gets ten minutes on both sides of the current position.
    Object.assign(config, limits);
    return Object.entries(limits).every(([key, value]) => config[key] === value);
  }

  function install(Hls) {
    try {
      if (typeof Hls !== "function" || installed.has(Hls) || typeof Hls.isSupported !== "function" ||
          typeof Hls.prototype?.attachMedia !== "function") return;
      const defaults = { ...Hls.DefaultConfig };
      if (!configure(defaults)) return;
      // Alloha's HLS library is also used on pages containing a separate advertising video.
      // Keep its defaults intact; apply these limits to the main video at attachment instead.
      if (provider !== "Alloha") Hls.DefaultConfig = defaults;
      installed.add(Hls);
      const original = Hls.prototype.attachMedia;
      Hls.prototype.attachMedia = function (...args) {
        // HLS.js accepts either the media element or an object containing it.
        const video = args[0]?.media || args[0];
        let configured = false;
        if (video instanceof HTMLVideoElement && players.isPlaybackVideo(provider, video)) {
          try { configured = configure(this.config); } catch (_) {}
        }
        const result = Reflect.apply(original, this, args);
        if (!configured || this.media !== video) return result;
        // Defaults alone do not prove which engine or limits the selected video uses.
        try {
          attached.get(video)?.();
          const checkSource = () => {
            if (!video.srcObject && !video.currentSrc.startsWith("blob:")) detach();
          };
          const detach = () => {
            if (attached.get(video) !== detach) return;
            attached.delete(video);
            video.removeAttribute("data-yb-hls-target");
            video.removeEventListener("loadedmetadata", checkSource);
          };
          attached.set(video, detach);
          video.setAttribute("data-yb-hls-target", String(limits.maxBufferLength));
          if (Hls.Events?.MEDIA_DETACHING && typeof this.once === "function") {
            this.once(Hls.Events.MEDIA_DETACHING, detach);
          }
          video.addEventListener("loadedmetadata", checkSource);
        } catch (_) {}
        return result;
      };
    } catch (_) {
      // Sealed configurations and providers with a different API keep native playback.
    }
  }

  const check = () => { try { install(window.Hls); } catch (_) {} };
  const descriptor = Object.getOwnPropertyDescriptor(window, "Hls");
  if (!descriptor || (descriptor.configurable && descriptor.writable)) {
    try {
      let value = window.Hls;
      Object.defineProperty(window, "Hls", {
        configurable: true, enumerable: descriptor?.enumerable ?? true,
        get() { return value; },
        set(next) { value = next; install(next); },
      });
    } catch (_) {}
  }
  check();
  document.addEventListener("load", event => { if (event.target instanceof HTMLScriptElement) check(); }, true);
  document.addEventListener("DOMContentLoaded", check, { once: true });
})();
