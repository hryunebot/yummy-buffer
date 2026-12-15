(() => {
  "use strict";

  // HLS.js attaches the parsed playlist to the context inside its success callback.
  // The exact fragment objects identify the rendition, even for two levels numbered 0.
  const playlists = new WeakMap();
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
      this.delegate = new config.loader(config);
    }
    get stats() { return this.delegate.stats; }
    get context() { return this.delegate.context; }
    abort() { this.delegate.abort(); }
    destroy() { this.delegate.destroy(); }
    getCacheAge() { return this.delegate.getCacheAge?.() ?? null; }
    getResponseHeader(name) { return this.delegate.getResponseHeader?.(name) ?? null; }
    load(context, options, callbacks) {
      this.delegate.load(context, options, {
        ...callbacks,
        onSuccess(...args) {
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
      if (url?.protocol !== "https:" || frag.gap || frag.encrypted || frag.type !== "main") return false;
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

  function create({ hidden, inventory, write, publish, current, maxBytes }) {
    let job;
    let controller;
    let canRun = hidden;
    let stopped = false;
    let revision = 0;
    let previousPlaylist, alarm;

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
      const saved = await inventory(active.items);
      if (!valid()) return;
      const missing = active.items.filter((item, i) => !saved[i]);
      active.seconds = saved.reduce((total, hit, i) => total + (hit ? active.items[i].duration : 0), 0);
      report("loading");
      for (const item of missing) {
        if (!valid()) return;
        if (slowMode() && offline()) {report("waiting","offline");return;}
        const started = performance.now();
        const data = await request(active, item, signal);
        if (!valid()) return;
        if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > maxBytes) {
          report("failed", "unsupported-loader");
          return;
        }
        const result = await write(item.key, { data, coverage: item.coverage, savedAt: Date.now(),
          elapsed: performance.now() - started }, active.activation);
        if (!valid()) return;
        if (result.bytes === undefined) {
          report("failed", result.reason || "storage", result.reason === "cache-full" ? data.byteLength : undefined);
          return;
        }
        active.seconds += item.duration;
        active.attempts = 0;
        report("loading");
      }
      const verified = await inventory(active.items);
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
      if (slowMode() && offline()) {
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
        if (network && gentle && offline()) {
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
      if (!slowMode() || !job || !["loading","waiting"].includes(job.state)) return;
      const wasAllowed = canRun;
      pause();
      canRun = wasAllowed;
      report("waiting","offline");
    });
    window.addEventListener("online", () => {
      if (job?.state !== "waiting" || job.reason !== "offline") return;
      job.retryAt = 0;
      if (hidden) resume(); else control();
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
        previousPlaylist = details;
        let plan;
        try { plan = planFor(details, episode, sample); } catch (_) {}
        revision++;
        if (!plan) {
          job = null;
          publish({ state: "unsupported", reason: "unsupported-loader", revision, seconds: 0, target: 0 });
          return;
        }
        job = { ...plan, activation, config, options, attempts: 0, retryAt: 0, seconds: 0 };
        report("waiting");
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
    window.addEventListener("pagehide", () => { stopped = true; pause(); });
    window.addEventListener("pageshow", () => { stopped = false; });
    return { observe, pause };
  }

  globalThis.YummyEpisodeCache = Object.freeze({ create, PlaylistLoader, remember, patientOptions });
})();
