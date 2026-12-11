(() => {
  "use strict";

  const MAX_BYTES = 768 * 1024 * 1024;
  const MAX_FRAGMENT_BYTES = 24 * 1024 * 1024;
  const PREFETCH_BYTES = 24 * 1024 * 1024;
  const EXTENDED_BYTES = 128 * 1024 * 1024;
  const READ_TIMEOUT = 120;
  let database;
  let episode;
  let activeEpisode;
  let coverageTimer;
  let preparedUntil = 0;
  const preparedRanges = [];
  let prefetchFinished = false;
  let reportedFragment = false;
  let cachedHits = 0;
  let prefetchedHits = 0;
  let activeRequests = 0;
  let trackingNetwork = false;

  function playerKey(value) {
    const player = new URL(value);
    player.hash = "";
    player.searchParams.delete("start_from");
    player.searchParams.delete("skip_button");
    player.searchParams.delete("hide_resume_button");
    player.searchParams.sort();
    return player;
  }

  function isPrefetchFrame() {
    if (window.parent === window || !["#yummy-buffer-next", "#yummy-buffer-next-extended"].includes(location.hash)) return false;
    const player = new URL(location.href);
    const number = Number(player.searchParams.get("episode"));
    return player.pathname.startsWith("/season/") && Number.isSafeInteger(number) && number > 1;
  }

  const prefetch = isPrefetchFrame();
  const extended = prefetch && location.hash === "#yummy-buffer-next-extended";
  const prefetchSeconds = extended ? 600 : 20;
  const prefetchBytes = extended ? EXTENDED_BYTES : PREFETCH_BYTES;

  function publishNetwork() {
    const root = document.documentElement;
    if (!root) return;
    root.setAttribute("data-yb-network-active", String(activeRequests));
    root.setAttribute("data-yb-network-last", String(performance.now()));
    trackingNetwork = true;
  }

  function prefetchTarget() {
    const video = document.querySelector("video");
    return video?.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0
      ? Math.min(prefetchSeconds, video.duration) : prefetchSeconds;
  }

  function reportPrefetch(status, reason) {
    const video = document.querySelector("video");
    window.parent.postMessage({
      type: "yummy-buffer:next-status", status, reason, seconds: preparedUntil, targetSeconds: prefetchTarget(),
      completeEpisode: video?.readyState >= 1 && video.duration > 0 && preparedUntil + 0.05 >= video.duration,
    }, "*");
  }

  function notePrepared(start, end) {
    if (!prefetch || prefetchFinished || !Number.isFinite(start) || !Number.isFinite(end)) return;
    preparedRanges.push([start, end]);
    preparedRanges.sort((a, b) => a[0] - b[0]);
    while (preparedRanges.length && preparedRanges[0][0] <= preparedUntil + 0.3) {
      preparedUntil = Math.max(preparedUntil, preparedRanges.shift()[1]);
    }
    prefetchFinished = preparedUntil + 0.05 >= prefetchTarget();
    reportPrefetch(prefetchFinished ? "ready" : "loading");
  }

  function publishCache(bytes, error) {
    const root = document.documentElement;
    if (!root) return;
    if (Number.isFinite(bytes)) root.setAttribute("data-yb-cache-bytes", String(bytes));
    if (error) {
      const status = error.name === "QuotaExceededError" ? "quota" : "error";
      root.setAttribute("data-yb-cache-status", status);
    } else {
      root.setAttribute("data-yb-cache-status", "ok");
    }
  }

  function openDatabase() {
    return database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("yummy-buffer-fragments", 3);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (event.oldVersion === 0) {
          db.createObjectStore("fragments").createIndex("savedAt", "savedAt");
          db.createObjectStore("state");
        }
        const fragments = request.transaction.objectStore("fragments");
        if (event.oldVersion < 2) fragments.createIndex("coverage", "coverage");
        fragments.createIndex("prefetchSize", "prefetchSize");
        if (event.oldVersion > 0) {
          const state = request.transaction.objectStore("state");
          state.delete("episode");
          state.delete("prepared");
          // Preserve v2 payloads and include previously prefetched bytes in their episode budgets.
          const entries = fragments.openCursor();
          entries.onsuccess = () => {
            const cursor = entries.result;
            if (!cursor) return;
            const entry = cursor.value;
            if (entry.prefetched && entry.episodeId) {
              entry.prefetchSize = [entry.episodeId, entry.data.byteLength];
              cursor.update(entry);
            }
            cursor.continue();
          };
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = undefined;
        };
        resolve(request.result);
      };
      request.onerror = () => {
        database = undefined;
        reject(request.error);
      };
    });
  }

  function scheduleCoverage() {
    if (prefetch || coverageTimer) return;
    coverageTimer = setTimeout(async () => {
      coverageTimer = null;
      const activation = activeEpisode;
      if (!activation) return;
      try {
        const id = await activation;
        const db = await openDatabase();
        if (!id || !isCurrentActivation(activation)) return;
        const transaction = db.transaction(["fragments", "state"]);
        const index = transaction.objectStore("fragments").index("coverage");
        const state = transaction.objectStore("state");
        const usage = state.get("bytes");
        usage.onsuccess = () => {
          if (isCurrentActivation(activation)) {
            document.documentElement?.setAttribute("data-yb-cache-bytes", String(usage.result || 0));
          }
        };
        const ranges = [];
        const cursorRequest = index.openKeyCursor(IDBKeyRange.bound([id], [id, []]));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) {
            if (isCurrentActivation(activation)) {
              const root = document.documentElement;
              root?.setAttribute("data-yb-cache-ranges-url", location.href);
              root?.setAttribute("data-yb-cache-ranges", JSON.stringify(ranges));
            }
            return;
          }
          const [, start, end] = cursor.key;
          const last = ranges[ranges.length - 1];
          if (last && start <= last[1]) last[1] = Math.max(last[1], end);
          else ranges.push([start, end]);
          cursor.continue();
        };
      } catch (_) {}
    }, 250);
  }

  function isCurrentActivation(activation) {
    return activeEpisode === activation && playerKey(location.href).href === episode;
  }

  async function get(key) {
    key = await diskKey(key);
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction("fragments").objectStore("fragments").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function save(key, entry, activation) {
    // Playback may transfer and detach the original ArrayBuffer as soon as it receives it.
    entry.data = entry.data.slice(0);
    const id = await activation;
    if (!id) return;
    entry.episodeId = id;
    entry.prefetched = prefetch;
    if (prefetch) entry.prefetchSize = [id, entry.data.byteLength];
    if (entry.coverage) entry.coverage = [id, ...entry.coverage];
    key = await diskKey(key);
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["fragments", "state"], "readwrite");
      const fragments = transaction.objectStore("fragments");
      const state = transaction.objectStore("state");
      const prior = fragments.getKey(key);
      const usage = state.get("bytes");
      let committedBytes;
      usage.onsuccess = () => {
        let bytes = usage.result || 0;
        // Another player or a slow disk read may have populated this exact resource first.
        if (prior.result !== undefined) {
          committedBytes = bytes;
          return;
        }
        const writeEntry = () => {
          committedBytes = bytes + entry.data.byteLength;
          fragments.put(entry, key);
          state.put(committedBytes, "bytes");
        };
        if (prefetch) {
          if (entry.data.byteLength > prefetchBytes || bytes + entry.data.byteLength > MAX_BYTES) return;
          let preparedBytes = entry.data.byteLength;
          const range = IDBKeyRange.bound([id], [id, []]);
          const sizes = fragments.index("prefetchSize").openKeyCursor(range);
          sizes.onsuccess = () => {
            const cursor = sizes.result;
            if (!cursor) {
              writeEntry();
              return;
            }
            preparedBytes += cursor.key[1];
            if (preparedBytes <= prefetchBytes) cursor.continue();
          };
          return;
        }
        if (bytes + entry.data.byteLength <= MAX_BYTES) {
          writeEntry();
          return;
        }
        const cursorRequest = fragments.index("savedAt").openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor && bytes + entry.data.byteLength > MAX_BYTES) {
            bytes -= cursor.value.data.byteLength;
            cursor.delete();
            cursor.continue();
            return;
          }
          writeEntry();
        };
      };
      transaction.oncomplete = () => resolve(committedBytes);
      transaction.onabort = () => reject(transaction.error || new Error("Fragment write aborted"));
    });
  }

  function keyFor(context) {
    if (!context.frag || context.part || context.responseType !== "arraybuffer") return null;
    const url = new URL(context.url, location.href);
    if (url.protocol !== "https:") return null;
    const player = playerKey(location.href);
    if (episode !== player.href) {
      episode = player.href;
      activeEpisode = diskKey(episode);
      cachedHits = 0;
      prefetchedHits = 0;
      document.documentElement?.removeAttribute("data-yb-cache-ranges");
      document.documentElement?.removeAttribute("data-yb-cache-ranges-url");
      document.documentElement?.removeAttribute("data-yb-cache-bytes");
      document.documentElement?.removeAttribute("data-yb-cache-status");
      document.documentElement?.removeAttribute("data-yb-cache-hits");
      document.documentElement?.removeAttribute("data-yb-prefetched-hits");
      scheduleCoverage();
    }
    return JSON.stringify([episode, url.href, context.rangeStart, context.rangeEnd]);
  }

  async function diskKey(key) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  class CachedFragmentLoader {
    constructor(config) {
      this.delegate = new config.loader(config);
      this.enabled = !config.progressive;
      this.pending = null;
      this.fallbackStats = {};
      this.endNetwork = null;
    }

    get stats() { return this.delegate.stats || this.fallbackStats; }
    get context() { return this.delegate.context || this.pending?.context; }
    getCacheAge() { return this.delegate.getCacheAge?.() ?? null; }
    getResponseHeader(name) { return this.delegate.getResponseHeader?.(name) ?? null; }

    load(context, config, callbacks) {
      if (!prefetch && context.frag && !trackingNetwork) publishNetwork();
      if (prefetch && !reportedFragment && context.frag) {
        reportedFragment = true;
        window.parent.postMessage({ type: "yummy-buffer:probe-phase", phase: "fragment" }, "*");
      }
      let key;
      try {
        if (this.enabled && globalThis.indexedDB) key = keyFor(context);
      } catch (_) {}
      const { start, duration, type } = context.frag || {};
      const end = start + duration;
      const activation = activeEpisode;
      const coverage = key && type === "main" && Number.isFinite(start) && start >= 0 &&
        Number.isFinite(end) && end > start ? [start, end] : undefined;

      const abortRequest = () => {
        this.stats.aborted = true;
        callbacks.onAbort?.(this.stats, context, null);
      };
      const loadFromNetwork = () => {
        if (prefetch && (prefetchFinished || !key || start >= prefetchTarget())) {
          abortRequest();
          return;
        }
        const networkCallbacks = { ...callbacks };
        if (!prefetch && context.frag) {
          this.endNetwork?.();
          activeRequests++;
          publishNetwork();
          if (activeRequests === 1 && window.parent !== window) {
            const parentOrigin = URL.parse(document.referrer)?.origin;
            if (["https://old.yummyani.me", "https://old.yummy-ani.me"].includes(parentOrigin)) {
              window.parent.postMessage({ type: "yummy-buffer:network-active",
                episode: Number(new URL(location.href).searchParams.get("episode")) }, parentOrigin);
            }
          }
          const endNetwork = () => {
            if (this.endNetwork !== endNetwork) return;
            this.endNetwork = null;
            activeRequests--;
            publishNetwork();
          };
          this.endNetwork = endNetwork;
          for (const event of ["onSuccess", "onError", "onTimeout", "onAbort"]) {
            networkCallbacks[event] = (...args) => {
              endNetwork();
              return callbacks[event]?.(...args);
            };
          }
        }
        const delegateCallbacks = {
          ...networkCallbacks,
          onSuccess: (response, stats, loadedContext, details) => {
            const { data } = response;
            if (key && data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength <= MAX_FRAGMENT_BYTES) {
              const elapsed = stats.loading
                ? stats.loading.end - stats.loading.start
                : stats.tload - stats.trequest;
              save(key, { data, elapsed, coverage, savedAt: Date.now() }, activation)
                .then(bytes => {
                  if (!isCurrentActivation(activation)) return;
                  if (prefetch) {
                    if (bytes === undefined) {
                      prefetchFinished = true;
                      reportPrefetch("failed", "capacity");
                    } else if (coverage) {
                      notePrepared(start, end);
                    }
                    return;
                  }
                  if (bytes === undefined) return;
                  publishCache(bytes);
                  scheduleCoverage();
                }, error => {
                  if (!isCurrentActivation(activation)) return;
                  if (prefetch) {
                    prefetchFinished = true;
                    reportPrefetch("failed");
                  } else publishCache(undefined, error);
                });
            }
            networkCallbacks.onSuccess(response, stats, loadedContext, details);
          },
        };
        try {
          this.delegate.load(context, config, delegateCallbacks);
        } catch (error) {
          this.endNetwork?.();
          throw error;
        }
      };

      if (!key) {
        loadFromNetwork();
        return;
      }

      const pending = { context, callbacks, timer: null };
      this.pending = pending;
      const finish = entry => {
        if (this.pending !== pending) return;
        clearTimeout(pending.timer);
        this.pending = null;
        if (!entry) {
          loadFromNetwork();
          return;
        }
        const end = performance.now();
        const elapsed = Number.isFinite(entry.elapsed) ? Math.max(50, entry.elapsed) : 250;
        const start = end - elapsed;
        const stats = this.stats;
        Object.assign(stats, {
          aborted: false, loaded: entry.data.byteLength, total: entry.data.byteLength,
          trequest: start, tfirst: start, tload: end,
        });
        if (stats.loading) Object.assign(stats.loading, { start, first: start, end });
        if (entry.coverage) notePrepared(entry.coverage[1], entry.coverage[2]);
        if (!prefetch && isCurrentActivation(activation)) {
          document.documentElement?.setAttribute("data-yb-cache-hits", String(++cachedHits));
          if (entry.prefetched) {
            document.documentElement?.setAttribute("data-yb-prefetched-hits", String(++prefetchedHits));
          }
          scheduleCoverage();
        }
        callbacks.onSuccess({ url: context.url, data: entry.data }, stats, context, null);
      };
      pending.timer = setTimeout(finish, READ_TIMEOUT);
      get(key).then(finish, () => finish());
    }

    abort() {
      this.endNetwork?.();
      const pending = this.pending;
      if (!pending) {
        this.delegate.abort();
        return;
      }
      clearTimeout(pending.timer);
      this.pending = null;
      this.stats.aborted = true;
      pending.callbacks.onAbort?.(this.stats, pending.context, null);
    }

    destroy() {
      this.endNetwork?.();
      if (this.pending) clearTimeout(this.pending.timer);
      this.pending = null;
      this.delegate.destroy();
    }
  }

  globalThis.YummyCachedFragmentLoader = CachedFragmentLoader;
  if (prefetch) {
    globalThis.YummyBufferPrefetchTarget = prefetchSeconds;
    // A very short episode may finish loading before the video reports its duration.
    const checkDuration = () => {
      if (preparedUntil > 0 && preparedUntil + 0.05 >= prefetchTarget()) notePrepared(0, preparedUntil);
    };
    document.addEventListener("loadedmetadata", checkDuration, true);
    document.addEventListener("durationchange", checkDuration, true);
  }
})();
