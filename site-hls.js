(() => {
  "use strict";
  const site = globalThis.YummySite;
  if (!site || site.name === "Kodik" || site.name === "AnimeVost") return;
  const limits = {maxBufferLength:600,maxMaxBufferLength:600,backBufferLength:600,maxBufferSize:200000000};
  const instances = new WeakMap();
  function configure(hls,video) {
    if (!(video instanceof HTMLVideoElement) || !video.matches(site.selector) || video.mediaKeys) return;
    if (site.inline && !site.eligible(video)) return;
    const c = hls?.config;
    if (!c || c.emeEnabled || !Object.keys(limits).every(k => typeof c[k] === "number")) return;
    const old = instances.get(hls);
    if (old === video && video.dataset.ybHlsTarget) return;
    try {
      Object.assign(c, limits);
      if (!Object.keys(limits).every(k => c[k] === limits[k])) return;
      if (!c.fLoader && !c.progressive && typeof c.loader === "function") {
        c.fLoader = globalThis.YummyCachedFragmentLoader;
        // Register the active rendition on level load; do not cache incomplete multi-audio VOD.
      }
      // An already running Video.js tech may have parsed its playlist before we found it.
      const register = () => {
        if (hls.media !== video) return;
        for (const level of hls.levels || []) {
          if (level.details && !hls.audioTracks?.length) globalThis.YummyEpisodeCache.remember(level.details);
        }
      };
      instances.set(hls,video);
      video.dataset.ybHlsTarget = "600";
      const detach = () => {
        if (instances.get(hls) !== video) return;
        instances.delete(hls);
        delete video.dataset.ybHlsTarget;
        hls.off?.("hlsLevelLoaded",register);
        document.dispatchEvent(new Event("yb-player-reset"));
      };
      hls.once?.("hlsMediaDetaching",detach);
      hls.on?.("hlsLevelLoaded",register);
      register();
    } catch (_) { /* A read-only runtime continues with its own settings. */ }
  }
  if (site.name === "YummyAnime") {
    const check = () => {
      try {
        const video = document.querySelector(site.selector);
        const hls = document.getElementById("rootVideoEl")?.player?.tech_?.hlsjs;
        if (video && hls?.media === video && typeof hls.attachMedia === "function") configure(hls,video);
        else if (video?.dataset.ybHlsTarget) delete video.dataset.ybHlsTarget;
      } catch (_) {}
    };
    for (const type of ["loadstart","loadedmetadata","play","durationchange"]) document.addEventListener(type,check,true);
    setInterval(check,500);
    return;
  }
  if (site.name === "Ashdi" && site.target) {
    document.addEventListener("yb-stage-player",()=>{
      try {window.player?.api?.("play");} catch (_) {}
    },{once:true});
  }
  const wrapped = new WeakSet();
  function install(Hls) {
    try {
      if (typeof Hls !== "function" || wrapped.has(Hls) || typeof Hls.isSupported !== "function") return;
      const attach = Hls.prototype?.attachMedia;
      if (typeof attach !== "function") return;
      Hls.prototype.attachMedia = function(...args) {
        const video = args[0]?.media || args[0];
        const result = Reflect.apply(attach,this,args);
        if (this.media === video) {
          configure(this,video);
          queueMicrotask(() => { if (this.media === video) configure(this,video); });
        }
        return result;
      };
      wrapped.add(Hls);
    } catch (_) {}
  }
  if (!Object.getOwnPropertyDescriptor(window,"Hls")) {
    let value;
    try { Object.defineProperty(window,"Hls",{configurable:true,enumerable:true,get(){return value;},
      set(next){value=next;install(next);}}); } catch (_) {}
  }
  install(window.Hls);
  document.addEventListener("load",e=>{if(e.target instanceof HTMLScriptElement)install(window.Hls);},true);
})();
