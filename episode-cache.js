(() => {
  "use strict";

  // HLS.js attaches the parsed playlist to the context inside its success callback.
  // The exact fragment objects identify the rendition, even for two levels numbered 0.
  const playlists = new WeakMap();
  const adaptive = new WeakSet();
  function adaptiveVod(config, frag) {
    const details = playlists.get(frag);
    return adaptive.has(config) && details?.live === false && details.fragments.length > 1 &&
      details.fragments[0] === frag && details.fragments.every(f=>f && !f.gap && !f.encrypted &&
        !f.decryptdata?.method && !f.initSegment && f.type==="main");
  }
  function remember(details) {
    if (details?.live !== false || !Array.isArray(details.fragments)) return;
    for (const frag of details.fragments) {
      if (!frag) continue;
      playlists.set(frag, details);
      if (frag.initSegment) playlists.set(frag.initSegment, details);
    }
  }
  class PlaylistLoader {
    constructor(config) {
      this.config = config;
      this.delegate = new config.loader(config);
    }
    get stats() { return this.delegate.stats; }
    get context() { return this.delegate.context; }
    abort() { this.delegate.abort(); }
    destroy() { this.delegate.destroy(); }
    getCacheAge() { return this.delegate.getCacheAge?.() ?? null; }
    getResponseHeader(name) { return this.delegate.getResponseHeader?.(name) ?? null; }
    load(context, options, callbacks) {
      const config = this.config;
      this.delegate.load(context, options, {
        ...callbacks,
        onSuccess(...args) {
          if (context.type === "manifest") {
            const text = args[0]?.data;
            if (typeof text === "string" && !text.includes("#EXT-X-SESSION-KEY:") &&
                text.indexOf("#EXT-X-STREAM-INF:") !== text.lastIndexOf("#EXT-X-STREAM-INF:")) {
              adaptive.add(config);
            } else adaptive.delete(config);
          }
          callbacks.onSuccess(...args);
          remember(context.levelDetails);
        },
      });
    }
  }

  function planFor(details, episode, sample) {
    if (!details?.fragments.length || details.live || !Number.isFinite(details.totalduration) ||
        details.totalduration <= 0) return null;
    const items = [];
    const seenInit = new Set();
    let offset = 0;
    function add(frag, duration) {
      const url = URL.parse(frag.url);
      if (url?.protocol !== "https:" || frag.gap || frag.encrypted || frag.decryptdata?.method || frag.type !== "main") return false;
      const range = Number.isFinite(frag.byteRangeStartOffset) && Number.isFinite(frag.byteRangeEndOffset);
      const rangeStart = range ? frag.byteRangeStartOffset : 0;
      const rangeEnd = range ? frag.byteRangeEndOffset : 0;
      const context = { frag, part: null, responseType: "arraybuffer", url: url.href,
        headers: { ...sample.headers }, rangeStart, rangeEnd };
      const key = JSON.stringify([episode, url.href, rangeStart, rangeEnd]);
      const coverage = duration ? [offset, offset + duration] : undefined;
      items.push({ key, context, coverage, duration });
      offset += duration;
      return true;
    }
    for (const frag of details.fragments) {
      if (!frag || !Number.isFinite(frag.duration) || frag.duration <= 0) return null;
      if (frag.initSegment && !seenInit.has(frag.initSegment)) {
        if (!add(frag.initSegment, 0)) return null;
        seenInit.add(frag.initSegment);
      }
      if (!add(frag, frag.duration)) return null;
    }
    if (Math.abs(offset - details.totalduration) > 0.5) return null;
    return { items, duration: offset };
  }

  // Use the same transport and request policy as the player. Never append the
  // background response to MediaSource or tell HLS that playback has moved.
  const slowMode = () => document.documentElement?.dataset?.ybSlow === "on";
  const offline = () => globalThis.navigator?.onLine === false;
  // Keep the player's transport, headers, retry rules and rendition. A stalled
  // first byte times out sooner than a transfer that is still making progress.
  function patientOptions(options, background=false) {
    if (!slowMode()) return options;
    const total = background ? 90000 : 60000;
    const initial = background ? 25000 : 15000;
    const result = { ...options, timeout: Math.max(options?.timeout || 0, total) };
    const policy = options?.loadPolicy;
    if (policy) result.loadPolicy = { ...policy,
      maxTimeToFirstByteMs: Math.max(policy.maxTimeToFirstByteMs || 0, initial),
      maxLoadTimeMs: Math.max(policy.maxLoadTimeMs || 0, total) };
    return result;
  }

  function request(job, item, signal) {
    const loader = new job.config.loader(job.config);
    let abort;
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("network"));
      abort = () => { fail(); loader.abort(); };
      signal.addEventListener("abort", abort, { once: true });
      if (item.duration>0) job.onRequest?.(job.activation);
      loader.load(item.context, { ...patientOptions(job.options,true), maxRetry: 0 }, {
        onSuccess(response) {
          const bytes = response?.data?.byteLength;
          const {rangeStart,rangeEnd} = item.context;
          if (!bytes || (rangeEnd && bytes !== rangeEnd - rangeStart)) return fail();
          resolve(response.data);
        },
        onError(response,ctx,details) {
          const code=Number(response?.code || details?.status || 0);
          if (code>0 && code<500) reject(new Error("response"));
          else fail();
        },
        onTimeout: fail, onAbort: fail,
      });
    }).finally(() => {
      signal.removeEventListener("abort", abort);
      loader.destroy();
    });
  }

  function create({ hidden, inventory, write, publish, current, maxBytes, heldFull, onRequest }) {
    let job;
    let controller;
    let canRun = hidden;
    let stopped = false;
    let revision = 0;
    let previousPlaylist, alarm;

    const data = () => document.documentElement.dataset;
    function invalidate() {
      if (hidden) return;
      delete data().ybPlayable;
      delete data().ybOfflineSeconds;
      delete data().ybReconnect;
      delete data().ybCacheRanges;
      delete data().ybSampleBytes;
    }
    function snapshot(active, hits) {
      if (hidden || job!==active || !current(active.activation)) return;
      const spans=[];
      const available=new Set();
      let total=0;
      active.items.forEach((item,i)=>{
        if (!hits[i]) return;
        const frag=item.context.frag;
        if (!item.duration) { available.add(frag); return; }
        if (frag.initSegment && !available.has(frag.initSegment)) return;
        const [a,b]=item.coverage;
        total+=item.duration;
        const last=spans.at(-1);
        if (last && a===last[1]) last[1]=b;
        else spans.push([a,b]);
      });
      active.seconds=total;
      active.present=new Set(active.items.filter((_,i)=>hits[i]).map(item=>item.key));
      const ranges=JSON.stringify(spans);
      Object.assign(data(),{ybPlayable:ranges,ybCacheRanges:ranges,ybCacheRangesUrl:location.href});
      if (hits.every(Boolean)) {
        delete data().ybReconnect;
        if (active.state!=="ready") {controller?.abort();controller=null;active.pending=null;report("ready");}
      } else if (active.state==="ready") {
        report("waiting",offline()?"offline":undefined);
      } else data().ybDiskSeconds=String(total);
    }
    let sequence=0;
    async function refresh() {
      const active=job;
      if (hidden || !active || !current(active.activation)) return;
      const tag=++sequence;
      try {
        const hits=await inventory(active.items,active.activation);
        if (tag===sequence) snapshot(active,hits);
      } catch (_) { if(tag===sequence) invalidate(); }
    }
    function order(active,saved) {
      const t=hidden?0:Number(data().ybPosition)||0;
      const pivot=active.items.findIndex(item=>item.coverage?.[1]>t);
      const sorted=new Set();
      const inits=new Map();
      active.items.forEach((item,i)=>{if(!item.duration)inits.set(item.context.frag,i);});
      for(let n=0;n<active.items.length;n++) {
        const i=(Math.max(0,pivot)+n)%active.items.length;
        const item=active.items[i];
        if (!item.duration) continue;
        const init=inits.get(item.context.frag.initSegment);
        if(init!==undefined && !saved[init]) sorted.add(active.items[init]);
        if(!saved[i]) sorted.add(item);
      }
      return [...sorted];
    }
    if (!hidden) {
      document.addEventListener("seeking",()=>{pause(); refresh();},true);
      document.addEventListener("yb-player-reset",()=>{pause();job=null;invalidate();});
      window.addEventListener("pageshow",refresh);
    }
    function report(state, reason, requiredBytes) {
      if (!job) return;
      job.state = state;
      job.reason = reason;
      publish({ state, reason, revision, attempt:job.attempts, seconds: job.seconds, target: job.duration, ...(requiredBytes && {requiredBytes}) });
    }

    function pause() {
      if (alarm != null) { clearTimeout(alarm); alarm=null; }
      canRun = false;
      controller?.abort();
      controller = null;
      if (job?.state === "loading") report("waiting");
    }

    async function run(active, signal) {
      const valid = () => !signal.aborted && current(active.activation) && active === job;
      const saved = await inventory(active.items,active.activation);
      if (!valid()) return;
      const missing = order(active,saved);
      // Keep at most one bounded fragment in this job. Another tab may have
      // committed it while we were waiting for space.
      if (active.pending && !missing.includes(active.pending.item)) active.pending = null;
      active.seconds = saved.reduce((total, hit, i) => total + (hit ? active.items[i].duration : 0), 0);
      report("loading");
      for (const item of missing) {
        if (!valid()) return;
        // The foreground or another tab may have filled a hole since inventory.
        if ((await inventory([item]))[0]) {
          if (!valid()) return;
          active.seconds+=item.duration;
          continue;
        }
        if (!valid()) return;
        const retained = active.pending?.item === item ? active.pending : null;
        let fragment = retained;
        if (!fragment) {
          if (offline()) {report("waiting","offline");return;}
          const started = performance.now();
          const data = await request(active, item, signal);
          if (!valid()) return;
          if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > maxBytes) {
            report("failed", "unsupported-loader");
            return;
          }
          fragment = { item, data, elapsed: performance.now() - started };
        }
        const {data, elapsed} = fragment;
        const result = await write(item.key, { data, coverage: item.coverage, savedAt: Date.now(),
          elapsed }, active.activation);
        if (!valid()) return;
        if (result.bytes === undefined) {
          if (result.reason === "cache-full" && !hidden) active.pending = fragment;
          report("failed", result.reason || "storage", result.reason === "cache-full" ? data.byteLength : undefined);
          return;
        }
        if (retained) active.pending = null;
        active.seconds += item.duration;
        active.attempts = 0;
        report("loading");
      }
      const verified = await inventory(active.items,active.activation);
      if (!valid()) return;
      if (!verified.every(Boolean)) {
        active.seconds = verified.reduce((total, hit, i) => total + (hit ? active.items[i].duration : 0), 0);
        report("failed", "cache-full");
        return;
      }
      active.seconds = active.duration;
      report("ready");
    }

    function resume() {
      if (stopped || !canRun || !job || controller || job.state !== "waiting" ||
          !current(job.activation) || document.hidden || Date.now() < job.retryAt) return;
      if (heldFull?.()) {
        report("failed","cache-full");
        return;
      }
      if (offline()) {
        if (job.reason !== "offline") report("waiting","offline");
        return;
      }
      const running = new AbortController();
      const active = job;
      controller = running;
      run(active, running.signal).catch(error => {
        if (controller !== running || active !== job || !current(active.activation)) return;
        const network = error.message === "network";
        const gentle = slowMode();
        if (network && offline()) {
          report("waiting","offline");
        } else if (network && active.attempts < (gentle ? 4 : hidden ? 0 : 2)) {
          const delay = gentle ? 2000 * 2 ** active.attempts : 3000 * (active.attempts+1);
          active.attempts++;
          active.retryAt = Date.now()+delay;
          report("waiting",gentle?"retry-network":undefined);
          // Hidden full-episode queues don't receive foreground control ticks.
          if (gentle) {
            if (alarm != null) clearTimeout(alarm);
            alarm=setTimeout(()=>{ alarm=null; if (active===job) resume(); },delay+5);
          }
        } else report("failed",network || error.message==="response" ? "network" :
          error.name==="QuotaExceededError" ? "quota" : "storage");
      }).finally(() => {
        if (controller === running) controller = null;
      });
    }
    window.addEventListener("offline", () => {
      if(!hidden) refresh();
      if (!job || !["loading","waiting"].includes(job.state)) return;
      const wasAllowed = canRun;
      pause();
      canRun = wasAllowed;
      report("waiting","offline");
    });
    window.addEventListener("online", () => {
      if (!job || !current(job.activation)) return;
      if (!hidden) {
        data().ybReconnect="1";
        refresh();
      }
      if (!hidden) canRun=false;
      if (job.state==="failed" && job.reason==="network") report("waiting");
      if (job.state!=="waiting") return;
      job.attempts=0;
      job.retryAt = 0;
      if (hidden) resume(); // Foreground resumes on a fresh network/position tick.
    });

    function observe(sample, config, options, episode, activation) {
      // HLS may request the first segment synchronously while parsing the manifest.
      queueMicrotask(() => {
        if (!current(activation)) return;
        const details = playlists.get(sample.frag);
        if (details && details === previousPlaylist && activation === job?.activation) return;
        if (!details && sample.frag.sn === "initSegment" && !hidden) return;
        controller?.abort();
        controller = null;
        if (!hidden) canRun = false;
        invalidate();
        previousPlaylist = details;
        let plan;
        try { plan = planFor(details, episode, sample); } catch (_) {}
        revision++;
        if (!plan) {
          job = null;
          publish({ state: "unsupported", reason: "unsupported-loader", revision, seconds: 0, target: 0 });
          return;
        }
        job = { ...plan, activation, config, options, onRequest, attempts: 0, retryAt: 0, seconds: 0 };
        report("waiting");
        refresh();
        resume();
      });
    }

    function control() {
      if (document.documentElement.dataset.ybDiskRequest !== "run") return pause();
      canRun = true;
      resume();
    }

    if (!hidden) {
      document.addEventListener("yb-disk-control", control);
      document.addEventListener("yb-disk-retry", () => {
        if (job?.state !== "failed") return;
        job.attempts = 0;
        job.retryAt = 0;
        report("waiting");
        control();
      });
    }
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) pause();
      else if (hidden) { canRun = true; resume(); }
    });
    window.addEventListener("pagehide", () => { stopped = true; pause(); if (job) job.pending = null; });
    window.addEventListener("pageshow", () => { stopped = false; });
    function cleared() {
      if (hidden || !job || !current(job.activation)) return;
      // Drop pre-clear snapshots, retries and uncommitted payloads. Return
      // control to the visible episode before the next queue can restart.
      sequence++;
      pause();
      invalidate();
      job.present = null;
      job.pending = null;
      job.seconds = job.attempts = job.retryAt = 0;
      revision++;
      report("waiting");
    }
    return { observe, pause, refresh, cleared, has:key=>job?.present?.has(key)===true };
  }

  globalThis.YummyEpisodeCache = Object.freeze({ create, PlaylistLoader, remember, patientOptions, adaptiveVod });
})();
