(() => {
  "use strict";

  const MAX_BYTES = 768 * 1024 * 1024;
  const MAX_FRAGMENT_BYTES = 24 * 1024 * 1024;
  const READ_TIMEOUT = 120;
  let database;
  let episode;
  let activeEpisode;
  let coverageTimer;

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
      const request = indexedDB.open("yummy-buffer-fragments", 2);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (event.oldVersion === 0) {
          db.createObjectStore("fragments").createIndex("savedAt", "savedAt");
          db.createObjectStore("state");
        }
        request.transaction.objectStore("fragments").createIndex("coverage", "coverage");
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Fragment cache is blocked"));
    });
  }

  function scheduleCoverage() {
    if (coverageTimer) return;
    coverageTimer = setTimeout(async () => {
      coverageTimer = null;
      const current = episode;
      if (!current) return;
      try {
        const id = await activeEpisode;
        const db = await openDatabase();
        const transaction = db.transaction(["fragments", "state"]);
        const index = transaction.objectStore("fragments").index("coverage");
        const usage = transaction.objectStore("state").get("bytes");
        usage.onsuccess = () => {
          if (episode === current && !document.documentElement?.hasAttribute("data-yb-cache-bytes")) {
            document.documentElement?.setAttribute("data-yb-cache-bytes", String(usage.result || 0));
          }
        };
        const ranges = [];
        const cursorRequest = index.openKeyCursor(IDBKeyRange.bound([id], [id, []]));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) {
            if (episode === current) {
              document.documentElement?.setAttribute("data-yb-cache-ranges", JSON.stringify(ranges));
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

  async function activateEpisode(current) {
    const [id, db] = await Promise.all([diskKey(current), openDatabase()]);
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["fragments", "state"], "readwrite");
      const state = transaction.objectStore("state");
      const previous = state.get("episode");
      previous.onsuccess = () => {
        if (previous.result && previous.result !== id) {
          transaction.objectStore("fragments").clear();
          state.put(0, "bytes");
        }
        state.put(id, "episode");
      };
      transaction.oncomplete = () => resolve(id);
      transaction.onabort = () => reject(transaction.error || new Error("Cache reset aborted"));
    });
  }

  async function get(key, activation) {
    await activation;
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
    if (entry.coverage) entry.coverage.unshift(id);
    key = await diskKey(key);
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["fragments", "state"], "readwrite");
      const fragments = transaction.objectStore("fragments");
      const state = transaction.objectStore("state");
      const prior = fragments.get(key);
      const usage = state.get("bytes");
      const current = state.get("episode");
      let committedBytes;
      current.onsuccess = () => {
        if (current.result !== id) return;
        let bytes = (usage.result || 0) - (prior.result?.data.byteLength || 0);
        const writeEntry = () => {
          committedBytes = bytes + entry.data.byteLength;
          fragments.put(entry, key);
          state.put(committedBytes, "bytes");
        };
        if (bytes + entry.data.byteLength <= MAX_BYTES) {
          writeEntry();
          return;
        }
        fragments.delete(key);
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
    const player = new URL(location.href);
    player.hash = "";
    player.searchParams.delete("start_from");
    player.searchParams.sort();
    if (episode !== player.href) {
      episode = player.href;
      activeEpisode = activateEpisode(episode);
      document.documentElement?.removeAttribute("data-yb-cache-ranges");
      document.documentElement?.removeAttribute("data-yb-cache-bytes");
      document.documentElement?.removeAttribute("data-yb-cache-status");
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
    }

    get stats() { return this.delegate.stats || this.fallbackStats; }
    get context() { return this.delegate.context || this.pending?.context; }
    getCacheAge() { return this.delegate.getCacheAge?.() ?? null; }
    getResponseHeader(name) { return this.delegate.getResponseHeader?.(name) ?? null; }

    load(context, config, callbacks) {
      let key;
      try {
        if (this.enabled && globalThis.indexedDB) key = keyFor(context);
      } catch (_) {}
      const { start, duration, type } = context.frag || {};
      const end = start + duration;
      const activation = activeEpisode;
      const coverage = key && type === "main" && Number.isFinite(start) && start >= 0 &&
        Number.isFinite(end) && end > start ? [start, end] : undefined;

      const loadFromNetwork = () => {
        this.delegate.load(context, config, {
          ...callbacks,
          onSuccess: (response, stats, loadedContext, details) => {
            const { data } = response;
            if (key && data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength <= MAX_FRAGMENT_BYTES) {
              const elapsed = stats.loading
                ? stats.loading.end - stats.loading.start
                : stats.tload - stats.trequest;
              save(key, { data, elapsed, coverage, savedAt: Date.now() }, activation)
                .then(bytes => {
                  if (bytes === undefined || activeEpisode !== activation) return;
                  publishCache(bytes);
                  scheduleCoverage();
                }, error => publishCache(undefined, error));
            }
            callbacks.onSuccess(response, stats, loadedContext, details);
          },
        });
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
        callbacks.onSuccess({ url: context.url, data: entry.data }, stats, context, null);
      };
      pending.timer = setTimeout(finish, READ_TIMEOUT);
      get(key, activation).then(finish, () => finish());
    }

    abort() {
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
      if (this.pending) clearTimeout(this.pending.timer);
      this.pending = null;
      this.delegate.destroy();
    }
  }

  globalThis.YummyCachedFragmentLoader = CachedFragmentLoader;
})();
