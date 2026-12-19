(() => {
  "use strict";

  const site = globalThis.YummySite;
  if (globalThis.YummyCinemaPage && !site?.inline) return;
  if (!site && ["ceramet.net","fenixplay.xyz","ashdi.vip"].includes(location.hostname)) return;
  function cacheByteLimit() {
    const mib = Number(document.documentElement?.dataset?.ybCacheMiB);
    return ([512,1024,2048,4096,8192].includes(mib) ? mib : 2048) * 1024 * 1024;
  }
  const MAX_FRAGMENT_BYTES = 24 * 1024 * 1024;
  const PREFETCH_BYTES = 24 * 1024 * 1024;
  const EXTENDED_BYTES = 128 * 1024 * 1024;
  // A real miss falls through immediately. Bound only a pending disk read.
  function readBudget() {
    if (globalThis.navigator?.onLine === false) return 3000;
    return document.documentElement?.dataset?.ybSlow === "on" ? 650 : 120;
  }
  let database;
  let episode;
  let activeEpisode;
  let activeNextEpisode;
  let coverageTimer;
  let preparedUntil = 0;
  const preparedRanges = [];
  let prefetchFinished = false;
  let reportedFragment = false;
  let reportedOffset = false;
  let cachedHits = 0;
  let prefetchedHits = 0;
  let activeRequests = 0;
  let trackingNetwork = false;

  function playerKey(value) {
    const player = new URL(value);
    if(site?.inline)player.searchParams.delete("ybResume");
    player.hash = site ? site.context() : "";
    player.searchParams.delete("start_from");
    player.searchParams.delete("skip_button");
    player.searchParams.delete("hide_resume_button");
    player.searchParams.sort();
    return player;
  }

  function isPrefetchFrame() {
    if (window.parent === window ||
        !["#yummy-buffer-next", "#yummy-buffer-next-extended", "#yummy-buffer-next-full"].includes(location.hash)) return false;
    const player = new URL(location.href);
    const number = Number(player.searchParams.get("episode"));
    return player.pathname.startsWith("/season/") && Number.isSafeInteger(number) && number > 1;
  }

  const prefetch = isPrefetchFrame();
  const fullProbe = prefetch && location.hash === "#yummy-buffer-next-full";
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

  function notifyForeground(type, extra = {}) {
    if (window.parent === window) return;
    const origin = URL.parse(document.referrer)?.origin;
    if (["https://old.yummyani.me", "https://old.yummy-ani.me"].includes(origin)) {
      window.parent.postMessage({ type, episode: Number(new URL(location.href).searchParams.get("episode")), ...extra }, origin);
    }
  }

  function prefetchTarget() {
    const video = document.querySelector("video");
    return video?.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0
      ? Math.min(prefetchSeconds, video.duration) : prefetchSeconds;
  }

  function reportPrefetch(status, reason, requiredBytes) {
    const video = document.querySelector("video");
    window.parent.postMessage({
      type: "yummy-buffer:next-status", status, reason, requiredBytes, seconds: preparedUntil, targetSeconds: prefetchTarget(),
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
    if (database) return database;
    let blocked = false;
    const pending = new Promise((resolve, reject) => {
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
        if (blocked) { request.result.close(); return; }
        request.result.onclose = () => { if (database === pending) database = null; };
        request.result.onversionchange = () => {
          request.result.close();
          if (database === pending) database = null;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => { blocked = true; reject(new Error("blocked")); };
    });
    database = pending;
    pending.catch(() => { if (database === pending) database = null; });
    return pending;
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
        if (diskQueue && document.documentElement.dataset.ybDiskState!=="unsupported") {
          diskQueue.refresh();
          return;
        }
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

  function preparedBytesFor(fragments, episodeId, done) {
    let bytes = 0;
    const range = IDBKeyRange.bound([episodeId], [episodeId, []]);
    const sizes = fragments.index("prefetchSize").openKeyCursor(range);
    sizes.onsuccess = () => {
      const cursor = sizes.result;
      if (!cursor) return done(bytes);
      bytes += cursor.key[1];
      cursor.continue();
    };
  }

  // Shared locks expose the episodes used by other tabs, including paused ones.
  // The browser releases them when a document closes, even after a crash.
  const lockPrefix = "yummy-buffer-active:";
  // Releasing an unfinished staging frame does not mean that another tab
  // freed space. Exclude these transient locks from wake-up notifications.
  const stagePrefix = "yummy-buffer-stage:";
  // Firefox can partition IndexedDB in an embedded player while hiding the
  // Web Locks inventory. Publish only this document's episode hashes inside
  // that same storage partition. No player URLs or tab identities are stored.
  const kept = new Map();
  let hiddenLocks = false, leaseKey, heartbeat, pinnedHere, leaseDB;
  const leaseRange = () => IDBKeyRange.bound("yb:lease:", "yb:lease:\uffff");
  function writeLease(db) {
    if (!hiddenLocks || prefetch) return;
    leaseDB = db;
    const ids = pinnedHere ? [pinnedHere, ...kept.keys()] : [];
    if (!ids.length && !leaseKey) return;
    const state = db.transaction("state","readwrite").objectStore("state");
    if (!ids.length) {
      state.delete(leaseKey);
      clearInterval(heartbeat);
      heartbeat = null;
      return;
    }
    leaseKey ||= "yb:lease:" + crypto.randomUUID();
    state.put({ids, stage:!!site?.target, until:Date.now()+180000},leaseKey);
    heartbeat ||= setInterval(updateLease,30000);
  }
  function updateLease() {
    if (!hiddenLocks || prefetch) return;
    if (leaseDB) {
      try { writeLease(leaseDB); return; } catch { leaseDB = null; }
    }
    if (pinnedHere) openDatabase().then(writeLease).catch(()=>{});
  }
  // Inspect pins in the eviction transaction. A failed read aborts the
  // transaction rather than treating an unknown inventory as an empty one.
  function readLeases(state, ids, includeStaging, done, owners) {
    const now = Date.now();
    const rows = state.openCursor(leaseRange());
    rows.onsuccess = () => {
      const row = rows.result;
      if (!row) { done(ids); return; }
      const entry = row.value;
      if (!(entry?.until > now) || !Array.isArray(entry.ids)) {
        if (state.transaction.mode === "readwrite") row.delete();
      } else if (includeStaging || !entry.stage) {
        for (const id of entry.ids.slice(0,6)) if (typeof id==="string" && /^[a-f0-9]{64}$/.test(id)) {
          ids.add(id);
          if (!entry.stage) owners?.add(id);
        }
      }
      row.continue();
    };
  }
  let releaseEpisode;
  function pinEpisode(activation) {
    if (prefetch) return;
    releaseEpisode?.();
    const { promise, resolve } = Promise.withResolvers();
    releaseEpisode = resolve;
    activation.then(id => {
      if (id && releaseEpisode === resolve) {
        pinnedHere = id;
        updateLease();
        return navigator.locks?.request((site?.target ? stagePrefix : lockPrefix) + id, { mode: "shared" }, () => promise);
      }
    }).catch(() => {});
  }
  function unpin() {
    releaseEpisode?.();
    releaseEpisode = null;
    pinnedHere = null;
    updateLease();
  }
  window.addEventListener("pagehide",unpin);
  window.addEventListener("pageshow", event => {
    if (event.persisted && activeEpisode) pinEpisode(activeEpisode);
  });

  async function activeEpisodes(includeStaging=true, owners) {
    const ids = new Set();
    if (!hiddenLocks) {
      try {
        const locks = await navigator.locks.query();
        for (const { name } of [...locks.held, ...locks.pending]) {
          if (name.startsWith(lockPrefix)) {
            const id = name.slice(lockPrefix.length);
            ids.add(id);
            owners?.add(id);
          }
          if (includeStaging && name.startsWith(stagePrefix)) ids.add(name.slice(stagePrefix.length));
        }
        return ids;
      } catch {
        hiddenLocks = true;
        updateLease();
      }
    }
    if (includeStaging) return ids; // save() includes leases only when eviction is needed.
    const db = await openDatabase();
    return new Promise((resolve,reject) => {
      const tx = db.transaction("state");
      readLeases(tx.objectStore("state"),ids,false,resolve);
      tx.onabort = () => reject(tx.error);
    });
  }

  function reclaim(fragments, pinned, required, reserve, background, done, hard) {
    // Reading just the keys avoids copying hundreds of MiB of protected media.
    const protectedKeys = new Set(), mandatory=new Set();
    // Skip pinned payloads by index, including those owned by closed tabs.
    for(const id of hard){
      const entries=fragments.index("coverage").getAllKeys(IDBKeyRange.bound([id],[id,[]]));
      entries.onsuccess=()=>{for(const key of entries.result) mandatory.add(key);};
    }
    for (const id of pinned) {
      const range = IDBKeyRange.bound([id], [id, []]);
      const entries = fragments.index("coverage").getAllKeys(range);
      entries.onsuccess = () => { for (const key of entries.result) protectedKeys.add(key); };
    }
    const fifo = fragments.index("savedAt").getAllKeys();
    fifo.onsuccess = () => {
      const victims = [];
      const fallback = [];
      let keys = fifo.result.filter(key=>!mandatory.has(key));
      let index = 0;
      let freed = 0;
      function select() {
        while (keys !== fallback && index < keys.length && protectedKeys.has(keys[index])) {
          fallback.push(keys[index++]);
        }
        // Only normal playback can fall back to replacing protected data, and
        // only to fit the requested segment itself, never to reserve space.
        if (index === keys.length && !background && keys !== fallback && freed < required) {
          keys = fallback;
          index = 0;
          reserve = 0;
        }
        if (freed >= required + reserve || index === keys.length) {
          if (freed < required) return done(null);
          for (const key of victims) fragments.delete(key);
          return done(freed);
        }
        const key = keys[index++];
        const read = fragments.get(key);
        read.onsuccess = () => {
          const entry = read.result;
          // Initialization segments and older entries may have no coverage key.
          if (hard.has(entry.episodeId)) return select();
          if (keys !== fallback && pinned.has(entry.episodeId)) fallback.push(key);
          else {
            victims.push(key);
            freed += entry.data.byteLength;
          }
          select();
        };
      }
      select();
    };
  }

  async function save(key, entry, activation, nextActivation, protectedId) {
    // Playback may transfer and detach the original ArrayBuffer as soon as it receives it.
    entry.data = entry.data.slice(0);
    const MAX_BYTES = cacheByteLimit();
    const legacyProbe = prefetch && !protectedId;
    const owners = new Set();
    const [id, nextId, pinned] = await Promise.all([activation, nextActivation, legacyProbe ? null : activeEpisodes(true, owners)]);
    if (!id) return { reason: "storage" };
    entry.episodeId = id;
    entry.prefetched = prefetch || Boolean(site?.target);
    if (prefetch) entry.prefetchSize = [id, entry.data.byteLength];
    if (entry.coverage) entry.coverage = [id, ...entry.coverage];
    key = await diskKey(key);
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["fragments", "state"], "readwrite");
      const fragments = transaction.objectStore("fragments");
      const state = transaction.objectStore("state");
      const manual = state.get("yb:pins");
      const prior = fragments.getKey(key);
      const usage = state.get("bytes");
      let committedBytes;
      let reason;
      let previousBytes, evicted=false;
      usage.onsuccess = () => {
        let bytes = usage.result || 0;
        previousBytes = bytes;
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
        if (legacyProbe) {
          preparedBytesFor(fragments, id, staged => {
            if (staged + entry.data.byteLength > prefetchBytes) reason = "episode-limit";
            else if (bytes + entry.data.byteLength > MAX_BYTES) reason = "cache-full";
            else writeEntry();
          });
          return;
        }
        // Make room for the next episode while performing the foreground's normal FIFO
        // eviction. Its already prepared bytes count towards this reservation.
        const reserve = nextId && !protectedId ? Math.min(PREFETCH_BYTES, Math.floor(MAX_BYTES / 32)) : 0;
        if (bytes + entry.data.byteLength <= MAX_BYTES - reserve) {
          writeEntry();
          return;
        }
        pinned.add(id);
        if (protectedId) pinned.add(protectedId);
        if (nextId) pinned.add(nextId);
        const evict = prepared => {
          const required = bytes + entry.data.byteLength - MAX_BYTES;
          const extra = Math.max(0, reserve - prepared);
          if (required + extra <= 0) return writeEntry();
          const evictUnpinned = () => reclaim(fragments, pinned, required, extra, Boolean(protectedId || site?.target), freed => {
            if (freed === null) {
              // A tab may acquire and release its pin entirely between two
              // polls. Remember the actual owners at the failed write. Never
              // include transient staging frames or inferred successor IDs.
              if (owners.size) {
                const keys = [...owners].filter(k => typeof k === "string" && k.length <= 64).slice(0,128);
                state.put({at:Date.now(), keys}, "yb:pressure");
              }
              reason = "cache-full";
              return;
            }
            evicted=freed>0;
            bytes -= freed;
            writeEntry();
          },new Set([...(manual.result||[]).flat().filter(Boolean), ...guardedIds()]));
          if (hiddenLocks) readLeases(state,pinned,true,evictUnpinned,owners);
          else evictUnpinned();
        };
        if (reserve) preparedBytesFor(fragments, nextId, evict);
        else evict(0);
      };
      transaction.oncomplete = () => {
        if(committedBytes!==undefined && prior.result===undefined) bus?.postMessage(evicted?"evicted":"changed");
        if(evicted) scheduleAudit();
        resolve({ bytes: committedBytes, reason, freedRoom: committedBytes < previousBytes ? MAX_BYTES - committedBytes : 0 });
      };
      transaction.onabort = () => reject(transaction.error || new Error("Fragment write aborted"));
    });
  }

  function keyFor(context) {
    if (context.frag?.encrypted) return null;
    if (site && (context.frag?.type !== "main" || (site.target && site.name !== "Ashdi" && site.selection().episode !== site.target))) return null;
    if (!context.frag || context.part || context.responseType !== "arraybuffer") return null;
    const url = new URL(context.url, location.href);
    if (url.protocol !== "https:") return null;
    const player = playerKey(location.href);
    if (episode !== player.href) {
      if (site) resetSite();
      episode = player.href;
      activeEpisode = diskKey(episode);
      pinEpisode(activeEpisode);
      visit(player,activeEpisode);
      scheduleAudit(0);
      activeNextEpisode = null;
      const number = Number(player.searchParams.get("episode"));
      if (!prefetch && player.pathname.startsWith("/season/") && Number.isSafeInteger(number) && number > 0) {
        const next = new URL(episode);
        next.searchParams.set("episode", String(number + 1));
        next.searchParams.sort();
        activeNextEpisode = diskKey(next.href);
      }
      const d=document.documentElement.dataset;
      if (oldSeason && !prefetch) {
        d.ybMediaReads = "0";
        d.ybMediaRequests = "0";
        delete d.ybPlanChanged;
        priorPlan = undefined;
      }
      delete d.ybPlayerId;
      delete d.ybNextId;
      delete d.ybPlayable;
      delete d.ybSeparateAudio;
      if (!prefetch && !site?.target) {
        const activation=activeEpisode;
        let successor=activeNextEpisode;
        if(site && !site.inline) {
          const s=site.selection();
          successor=null;
          if(s.next && s.episode>0) {
            const u=new URL(episode);
            if(site.name==="Kodik" && u.searchParams.has("episode")) u.searchParams.set("episode",String(s.episode+1));
            u.hash=[s.season||0,s.episode+1,s.voice||""].join("|");
            successor=diskKey(u.href);
          }
        }
        Promise.all([activation,successor]).then(([id,next])=>{
          if(!isCurrentActivation(activation))return;
          d.ybPlayerId=id;
          if(next)d.ybNextId=next;
        }).catch(()=>{});
      }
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

  async function inventory(items, activation) {
    const keys = await Promise.all(items.map(item => item.hash ??= diskKey(item.key)));
    rememberPlan(items,keys,activation);
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("fragments");
      const store = tx.objectStore("fragments");
      const requests = keys.map(key => store.getKey(key));
      tx.oncomplete = () => resolve(requests.map(request => request.result !== undefined));
      tx.onabort = () => reject(tx.error || new Error("cache"));
    });
  }

  async function writeBackground(key, entry, activation) {
    let protectedId = await activation;
    if (fullProbe) {
      const foreground = new URL(episode);
      foreground.searchParams.set("episode", String(Number(foreground.searchParams.get("episode")) - 1));
      protectedId = await diskKey(foreground.href);
    }
    if (!isCurrentActivation(activation)) return { reason: "storage" };
    const result = await save(key, entry, activation, activeNextEpisode, protectedId);
    if (!fullProbe && isCurrentActivation(activation) && result.bytes !== undefined) {
      publishCache(result.bytes);
      scheduleCoverage();
    }
    return result;
  }

  function publishDisk({ state, seconds, target, reason, revision, requiredBytes, attempt }) {
    if (fullProbe) {
      const message = { type:"yummy-buffer:next-status", reason, requiredBytes, attempt, seconds,
        episode:Number(new URL(location.href).searchParams.get("episode")), targetSeconds:target,
        status:state==="unsupported"?"failed":state==="waiting"?"loading":state,
        completeEpisode:state==="ready" };
      if (state==="ready" && activeEpisode) {
        const activation=activeEpisode;
        activation.then(id=>{
          if(isCurrentActivation(activation)) window.parent.postMessage({...message,diskId:id},parentSite);
        }).catch(()=>{});
      } else window.parent.postMessage(message,parentSite);
      return;
    }
    const root = document.documentElement;
    if (!root) return;
    if (site?.target && state==="ready" && activeEpisode) {
      const activation=activeEpisode;
      activation.then(id=>{
        if(isCurrentActivation(activation) && root.dataset.ybDiskState==="ready") root.dataset.ybDiskId=id;
      }).catch(()=>{});
    } else if (site?.target) delete root.dataset.ybDiskId;
    Object.assign(root.dataset, { ybDiskUrl: location.href, ybDiskState: state, ybDiskTarget: String(target), ybDiskSeconds: String(seconds),
      ybDiskReason: reason || "", ybDiskAttempt:String(attempt||0), ybDiskRevision: String(revision) });
  }

  const parentSite = location.ancestorOrigins?.[0] || URL.parse(document.referrer)?.origin;
  const diskQueue = (!prefetch || fullProbe) && (site?.inline || window.parent !== window) &&
    (site || ["https://old.yummyani.me", "https://old.yummy-ani.me"].includes(parentSite)) &&
    globalThis.YummyEpisodeCache?.create({ hidden: fullProbe, inventory, write: writeBackground, publish: publishDisk,
      current: isCurrentActivation, maxBytes: MAX_FRAGMENT_BYTES, onRequest:mediaRequest,
      heldFull: () => !prefetch && document.documentElement.dataset.ybCacheStatus==="full" && guardedIds().length>0 });

  // A Kodik iframe is replaced on an episode click. This tab's session
  // remembers only hashes and timings, never media, signed links or tokens.
  const oldSeason = !site && diskQueue && location.pathname.startsWith("/season/") &&
    ["https://old.yummyani.me","https://old.yummy-ani.me"].includes(parentSite);
  const PLANS = "yb:plans:1", VISIT = "yb:visit:1", GRACE = "yb:jump:1";
  const isId = x => typeof x==="string" && /^[a-f0-9]{64}$/.test(x);
  let lastPlan, priorPlan, graceTimer, auditTimer, auditSequence=0, requested;
  function mediaRequest(activation) {
    if (!oldSeason || prefetch || !isCurrentActivation(activation)) return;
    const d=document.documentElement.dataset;
    d.ybMediaRequests=String((Number(d.ybMediaRequests)||0)+1);
  }
  function readTab(key) {
    try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
  }
  function writeTab(key, value) {
    try { sessionStorage.setItem(key,JSON.stringify(value)); } catch {}
  }
  function tabPlans() {
    const rows=readTab(PLANS);
    return Array.isArray(rows) ? rows.slice(0,16) : [];
  }
  function guardedIds() {
    if (!oldSeason) return [];
    const grace=readTab(GRACE);
    const remaining=grace?.until-Date.now();
    if (!(remaining>0 && remaining<=90000) || !Array.isArray(grace.ids)) return [];
    if (!prefetch && !graceTimer) {
      graceTimer=setTimeout(()=>{
        graceTimer=null;
        if (!guardedIds().length && activeEpisode) {
          delete document.documentElement.dataset.ybCacheStatus;
          roomAvailable();
        }
      },remaining+50);
    }
    return grace.ids.slice(0,6).filter(isId);
  }
  function visit(player, activation) {
    if (!oldSeason) return;
    const n=Number(player.searchParams.get("episode"));
    if (!Number.isSafeInteger(n) || n<1) return;
    activation.then(id=>{
      if (!isCurrentActivation(activation)) return;
      const last=readTab(VISIT);
      if (!prefetch) {
        // The FIRST write of the new episode can otherwise reclaim the
        // previous queue under pressure, before the parent gets a report.
        if (last && Math.abs(n-last.n)>1 && Array.isArray(last.ids) && last.ids.length &&
            !guardedIds().length) {
          writeTab(GRACE,{until:Date.now()+90000,ids:last.ids.slice(0,6).filter(isId)});
        }
        writeTab(VISIT,{n,ids:[id]});
        guardedIds();
      } else if (fullProbe && Array.isArray(last?.ids) && n>last.n && n<=last.n+5) {
        last.ids[n-last.n]=id;
        writeTab(VISIT,{n:last.n,ids:last.ids.slice(0,6)});
      }
    }).catch(()=>{});
  }
  function rememberPlan(items, keys, activation) {
    if (!oldSeason || lastPlan===items || !activation || !keys.length ||
        keys.length>4096 || !isCurrentActivation(activation)) return;
    lastPlan=items;
    const n=Number(new URL(episode).searchParams.get("episode"));
    activation.then(id=>{
      if (!isCurrentActivation(activation) || lastPlan!==items || !isId(id)) return;
      const inits=new Map();
      const times=items.map(({duration,context},i)=>{
        if (!duration) inits.set(context.frag,i);
        return [duration,inits.get(context.frag.initSegment)??-1];
      });
      const plans=tabPlans();
      if (!prefetch) {
        // Compare with the plan seen before playback. A temporary startup
        // level must not replace our baseline for subsequent comparisons.
        if (priorPlan===undefined) priorPlan=plans.find(p=>p?.id===id && Array.isArray(p.keys))?.keys || null;
        const d=document.documentElement.dataset;
        if (priorPlan && (priorPlan.length!==keys.length || keys.some((key,i)=>key!==priorPlan[i]))) {
          d.ybPlanChanged="1";
        } else delete d.ybPlanChanged;
      }
      const rows=[{id,n,keys,times}];
      let size=keys.length;
      for(const row of plans){
        if (!isId(row?.id) || !Array.isArray(row.keys) || row.id===id) continue;
        if (size+row.keys.length>14000 || rows.length===16) break;
        rows.push(row);
        size+=row.keys.length;
      }
      writeTab(PLANS,rows);
    }).catch(()=>{});
  }
  function scheduleAudit(delay=250) {
    if(!oldSeason || prefetch || !requested || !activeEpisode || auditTimer) return;
    auditTimer=setTimeout(()=>{
      auditTimer=null;
      audit(requested).catch(()=>{});
    },delay);
  }
  async function audit(token) {
    const activation=activeEpisode, turn=++auditSequence;
    if(!activation || !isCurrentActivation(activation)) return;
    const rows=[];
    for (const row of tabPlans()) {
      if (!Number.isSafeInteger(row?.n) || row.n<1 || !isId(row.id) ||
          !Array.isArray(row.keys) || !row.keys.length || row.keys.length>4096 ||
          !Array.isArray(row.times) || row.times.length!==row.keys.length) continue;
      // Match the player's exact season, origin, voice and sorted options.
      const u=new URL(episode);
      if (Number(u.searchParams.get("episode"))===row.n) continue;
      u.searchParams.set("episode",String(row.n));
      if (await diskKey(u.href)===row.id) rows.push(row);
    }
    const results=[];
    if (rows.length) {
      const db=await openDatabase();
      const found=await new Promise((resolve,reject)=>{
        const tx=db.transaction("fragments");
        const keys=tx.objectStore("fragments").getAllKeys();
        tx.oncomplete=()=>resolve(new Set(keys.result));
        tx.onabort=()=>reject(tx.error);
      });
      for(const {n,id,keys,times} of rows) {
        let seconds=0, duration=0, complete=true;
        for(let i=0;i<keys.length;i++){
          const [length,init]=times[i];
          if (!Number.isFinite(length) || length<0) {duration=0;break;}
          duration+=length;
          if(found.has(keys[i]) && (init===-1 || found.has(keys[init]))) seconds+=length;
          else complete=false;
        }
        if(seconds>0 && duration>=seconds) results.push({n,id,seconds,duration,complete});
      }
    }
    if (token!==requested || turn!==auditSequence || !isCurrentActivation(activation)) return;
    window.parent.postMessage({type:"yb:inventory",episode:Number(new URL(episode).searchParams.get("episode")),
      token,results},parentSite);
  }
  if (oldSeason && !prefetch) window.addEventListener("message",event=>{
    const msg=event.data;
    if(event.source!==window.parent || event.origin!==parentSite || msg?.type!=="yb:inspect" ||
       msg.episode!==Number(new URL(location.href).searchParams.get("episode")) ||
       typeof msg.token!=="string" || msg.token.length>64)return;
    requested=msg.token;
    scheduleAudit(0);
  });

  let bus;
  try {
    bus=new BroadcastChannel("yb:fragments:3");
    bus.onmessage=({data})=>{
      if(prefetch || site?.target || !activeEpisode)return;
      if(data==="clear" && oldSeason) {
        diskQueue.cleared();
        auditSequence++;
        clearTimeout(auditTimer);
        auditTimer=null;
        if (requested) notifyForeground("yb:cleared",{token:requested});
        requested=null;
        writeTab(PLANS,[]);
        writeTab(GRACE,null);
        writeTab(VISIT,null);
        lastPlan=null;
        priorPlan=undefined;
        delete document.documentElement.dataset.ybPlanChanged;
      }
      if(data==="clear" || data==="evicted") scheduleAudit(0);
      if(data==="clear"||data==="release"||data==="all") {
        delete document.documentElement.dataset.ybCacheStatus;
        roomAvailable();
      }
      scheduleCoverage();
    };
  } catch (_) {}
  // Retain episodes already completed by the queue while the selected
  // title is active. Only the matching embedding page may send these IDs.
  function keepEpisodes(ids) {
    const eligible = new Set(ids);
    if (oldSeason && ids.length) {
      const current=readTab(VISIT);
      if (current?.n===Number(new URL(location.href).searchParams.get("episode")) && Array.isArray(current.ids)) {
        ids.forEach((id,i)=>current.ids[i+1]=id);
        writeTab(VISIT,current);
      }
    }
    for (const [id,release] of kept) {
      if (!eligible.has(id)) { release(); kept.delete(id); }
    }
    for (const id of eligible) {
      if (kept.has(id)) continue;
      const {promise, resolve} = Promise.withResolvers();
      kept.set(id,resolve);
      Promise.resolve().then(()=>navigator.locks?.request(lockPrefix + id,{mode:"shared"},()=>promise)).catch(()=>{});
    }
    updateLease();
  }
  if (diskQueue && !prefetch && !site?.target && !site?.inline && window.top!==window) {
    const owner = site?.topOrigin || parentSite;
    const source = site ? window.top : window.parent;
    let announced;
    window.addEventListener("message", event => {
      if(event.source===source && event.origin===owner && site?.name==="Ashdi" &&
          event.data?.type==="yb:successor" && activeEpisode &&
          URL.parse(event.data.source)?.pathname===location.pathname){
        const href=event.data.href;
        const d=document.documentElement.dataset;
        if(announced===href && d.ybNextId)return;
        announced=href;delete d.ybNextId;
        const u=URL.parse(href);
        if(u?.origin===location.origin && /^\/vod\/\d+$/.test(u.pathname) && !u.username && !u.password) {
          const activation=activeEpisode;
          diskKey(playerKey(u.href).href).then(id=>{
            if(isCurrentActivation(activation)&&announced===href)d.ybNextId=id;
          }).catch(()=>{});
        }
        return;
      }
      if (event.source !== source || event.origin !== owner || event.data?.type !== "yb:keep") return;
      const ids = event.data.ids;
      if (!Array.isArray(ids) || ids.length>5 ||
          !ids.every(id=>typeof id==="string" && /^[a-f0-9]{64}$/.test(id))) return;
      keepEpisodes(ids);
    });
    window.addEventListener("pagehide",()=>keepEpisodes([]));
  }

  // A limit change only affects subsequent writes. It never clears storage.
  // Wake both the current and the staged episode after gaining capacity.
  let revision = 0;
  function roomAvailable() {
    const data = document.documentElement.dataset;
    if (data.ybCacheStatus==="full") delete data.ybCacheStatus;
    data.ybRoomRevision = String(++revision);
    if (data.ybDiskState === "failed" && data.ybDiskReason === "cache-full") {
      document.dispatchEvent(new Event("yb-disk-retry"));
    }
    notifyForeground("yummy-buffer:cache-released");
  }
  if (diskQueue && !prefetch && !site?.target) {
    let previousLimit = cacheByteLimit();
    document.addEventListener("yb-cache-budget", () => {
      const limit = cacheByteLimit();
      const larger = limit > previousLimit;
      previousLimit = limit;
      if (larger) {delete document.documentElement.dataset.ybCacheStatus;roomAvailable();}
    });
  }

  // Closing another tab makes its previously pinned episode reclaimable even
  // when no new network write arrives to emit a cache-room notification.
  if (diskQueue && !prefetch && !site?.target) {
    let previous, lastPressure = Date.now()-1, polling = false;
    // This single bounded record shares the existing cache transaction and
    // contains only lock IDs. Each foreground player consumes an event once.
    async function recentPressure() {
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("state");
        const req = tx.objectStore("state").get("yb:pressure");
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = () => reject(tx.error);
      });
    }
    setInterval(async () => {
      if (!activeEpisode || document.hidden || polling) return;
      polling = true;
      try {
        const activation = activeEpisode;
        const own = await activation;
        const pressure = await recentPressure().catch(() => null);
        const held = await activeEpisodes(false);
        if (activation !== activeEpisode || document.hidden) return;
        held.delete(own);
        let released = previous && [...previous].some(id=>!held.has(id));
        if (Number.isSafeInteger(pressure?.at) && pressure.at > lastPressure &&
            pressure.at <= Date.now() && Array.isArray(pressure.keys)) {
          lastPressure = pressure.at;
          released ||= pressure.keys.slice(0,128).some(id=>id !== own && !held.has(id));
        }
        previous = held;
        if (released) roomAvailable();
      } catch (_) {} finally { polling = false; }
    },5000);
  }

  function resetSite() {
    unpin();
    keepEpisodes([]);
    diskQueue?.pause();
    activeEpisode = null;
    episode = undefined;
    const data = document.documentElement?.dataset;
    if (data) for (const k of ["ybPlayerId","ybNextId","ybPlayable","ybDiskState","ybDiskId","ybDiskSeconds","ybDiskTarget","ybDiskUrl","ybCacheRanges","ybCacheRangesUrl"]) delete data[k];
  }
  if (site) document.addEventListener("yb-player-reset",resetSite);

  // A hidden HLS engine can start with a bandwidth sample at a different
  // level. Give it just the opening TS fragment before planning a whole
  // episode. Use its own loader, credentials, headers and rendition choice.
  let startupSample = false, startupFallback;
  class CachedFragmentLoader {
    constructor(config) {
      this.config = config;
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
      let storageUnavailable = false;
      try {
        storageUnavailable = !globalThis.indexedDB;
        if (this.enabled && !storageUnavailable) key = keyFor(context);
      } catch (_) { storageUnavailable = true; }
      const { start, duration, type } = context.frag || {};
      if(type==="audio") document.documentElement.dataset.ybSeparateAudio="1";
      const end = start + duration;
      const activation = activeEpisode;
      const nextActivation = activeNextEpisode;
      const coverage = key && type === "main" && Number.isFinite(start) && start >= 0 &&
        Number.isFinite(end) && end > start ? [start, end] : undefined;

      const abortRequest = () => {
        this.stats.aborted = true;
        callbacks.onAbort?.(this.stats, context, null);
      };
      const observe = () => diskQueue.observe(context, this.config, config, episode, activation);
      if (fullProbe) {
        if (!key || !diskQueue || type !== "main") {
          reportPrefetch("failed", "unsupported-loader");
          abortRequest();
          return;
        }
        clearTimeout(startupFallback);
        if (oldSeason && !startupSample && coverage && start < 0.05 && context.frag.sn !== "initSegment") {
          const pending = this.pending = { context, callbacks };
          // The parser registers the fragment after the playlist callback.
          queueMicrotask(() => {
            if (this.pending !== pending) return;
            if (!globalThis.YummyEpisodeCache.adaptiveVod(this.config, context.frag)) {
              this.pending = null;
              observe();
              abortRequest();
              return;
            }
            startupSample = true;
            this.prime(pending,key,config,activation,coverage,observe);
          });
          return;
        }
        observe();
        abortRequest();
        return;
      }
      if (key && diskQueue && type === "main") observe();
      const loadFromNetwork = () => {
        const mainMedia = type === "main" && context.frag?.sn !== "initSegment";
        if (prefetch && !prefetchFinished && !key && mainMedia) {
          prefetchFinished = true;
          reportPrefetch("failed", storageUnavailable ? "storage" : "unsupported-loader");
        }
        if (prefetch && (prefetchFinished || start >= prefetchTarget())) {
          if (!prefetchFinished && !reportedOffset && preparedUntil === 0 && mainMedia && start >= prefetchTarget()) {
            reportedOffset = true;
            window.parent.postMessage({ type: "yummy-buffer:probe-phase", phase: "offset" }, "*");
          }
          abortRequest();
          return;
        }
        const networkCallbacks = { ...callbacks };
        if (!prefetch && context.frag) {
          if (diskQueue) diskQueue.pause();
          this.endNetwork?.();
          activeRequests++;
          publishNetwork();
          if (activeRequests === 1) notifyForeground("yummy-buffer:network-active");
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
            if (key && (!context.rangeEnd || data?.byteLength===context.rangeEnd-(context.rangeStart||0)) && data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength <= MAX_FRAGMENT_BYTES) {
              const payloadSize = data.byteLength;
              const d=document.documentElement.dataset;
              if(coverage && isCurrentActivation(activation) && d.ybDiskTarget)
                d.ybSampleBytes=String(Math.round(payloadSize/duration*Number(d.ybDiskTarget)));
              const elapsed = stats.loading
                ? stats.loading.end - stats.loading.start
                : stats.tload - stats.trequest;
              save(key, { data, elapsed, coverage, savedAt: Date.now() }, activation, nextActivation)
                .then(({ bytes, reason, freedRoom }) => {
                  if (!isCurrentActivation(activation)) return;
                  if (prefetch) {
                    if (bytes === undefined) {
                      prefetchFinished = true;
                      reportPrefetch("failed", reason, reason === "cache-full" ? payloadSize : undefined);
                    } else if (coverage) {
                      notePrepared(start, end);
                    }
                    return;
                  }
                  if (bytes === undefined) {
                    if(reason==="cache-full") document.documentElement.dataset.ybCacheStatus="full";
                    return;
                  }
                  publishCache(bytes);
                  if (freedRoom) notifyForeground("yummy-buffer:cache-room", { freeBytes: freedRoom });
                  scheduleCoverage();
                }, error => {
                  if (!isCurrentActivation(activation)) return;
                  if (prefetch) {
                    prefetchFinished = true;
                    reportPrefetch("failed", error?.name === "QuotaExceededError" ? "quota" : "storage");
                  } else publishCache(undefined, error);
                });
            } else if (prefetch && !prefetchFinished && mainMedia && data?.byteLength > MAX_FRAGMENT_BYTES) {
              prefetchFinished = true;
              reportPrefetch("failed", data.byteLength > prefetchBytes ? "episode-limit" : "unsupported-loader");
            }
            networkCallbacks.onSuccess(response, stats, loadedContext, details);
          },
        };
        try {
          const options = key && type==="main" ? globalThis.YummyEpisodeCache?.patientOptions?.(config) : null;
          if (key && mainMedia) mediaRequest(activation);
          this.delegate.load(context, options || config, delegateCallbacks);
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
          if (!prefetch && !site?.target && diskQueue && type==="main" && navigator.onLine===false) {
            // No error retry storm, ABR downswitch or forced seek at an offline hole.
            this.pending=pending;
            pending.wake=()=>{
              if(this.pending!==pending)return;
              pending.wake=null;
              get(key).then(finish,()=>finish());
            };
            window.addEventListener("online",pending.wake,{once:true});
            return;
          }
          loadFromNetwork();
          return;
        }
        const meta=document.documentElement.dataset;
        if(coverage && meta.ybDiskTarget && !meta.ybSampleBytes && isCurrentActivation(activation))
          meta.ybSampleBytes=String(Math.round(entry.data.byteLength/duration*Number(meta.ybDiskTarget)));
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
          if (oldSeason && type==="main" && context.frag.sn!=="initSegment") {
            meta.ybMediaReads=String((Number(meta.ybMediaReads)||0)+1);
          }
          document.documentElement?.setAttribute("data-yb-cache-hits", String(++cachedHits));
          if (entry.prefetched) {
            document.documentElement?.setAttribute("data-yb-prefetched-hits", String(++prefetchedHits));
          }
          scheduleCoverage();
        }
        callbacks.onSuccess({ url: context.url, data: entry.data }, stats, context, null);
      };
      // Already inventoried fragments should not be fetched twice on a slow disk.
      if (!diskQueue?.has(key)) pending.timer=setTimeout(()=>{
        // At startup the index can finish before the larger payload does.
        // Only fall through if it still isn't a known hit.
        if (this.pending !== pending) return;
        if (oldSeason && diskQueue?.has(key)) pending.timer=setTimeout(finish,5000);
        else finish();
      },readBudget());
      get(key).then(finish, () => finish());
    }

    async prime(pending,key,config,activation,coverage,observe) {
      const {context,callbacks} = pending;
      const valid = () => this.pending === pending && isCurrentActivation(activation);
      const fail = (reason,required) => {
        if (!valid()) return;
        this.pending = null;
        reportPrefetch("failed",reason,required);
        this.stats.aborted = true;
        callbacks.onAbort?.(this.stats,context,null);
      };
      const deliver = (response,stats,details) => {
        if (!valid()) return;
        this.pending = null;
        // Some players pause after one segment. Don't wait indefinitely.
        startupFallback = setTimeout(() => {
          if (isCurrentActivation(activation)) observe();
        }, 3500);
        callbacks.onSuccess(response,stats,context,details);
      };
      try {
        const hit = await get(key);
        if (!valid()) return;
        if (hit) {
          const end=performance.now(), start=end-Math.max(50,hit.elapsed || 250);
          const stats=this.stats;
          Object.assign(stats,{aborted:false,loaded:hit.data.byteLength,total:hit.data.byteLength,
            trequest:start,tfirst:start,tload:end});
          if (stats.loading) Object.assign(stats.loading,{start,first:start,end});
          return deliver({url:context.url,data:hit.data},stats,null);
        }
        if (navigator.onLine === false) return fail("network");
        pending.loading = true;
        this.delegate.load(context,globalThis.YummyEpisodeCache.patientOptions(config,true),{
          onSuccess: async (response,stats,ctx,details) => {
            if (!valid()) return;
            const {data} = response;
            if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength>MAX_FRAGMENT_BYTES ||
                (context.rangeEnd && data.byteLength!==context.rangeEnd-(context.rangeStart||0))) {
              return fail("unsupported-loader");
            }
            const elapsed = stats.loading ? stats.loading.end-stats.loading.start : stats.tload-stats.trequest;
            let result;
            try {
              result=await writeBackground(key,{data,elapsed,coverage,savedAt:Date.now()},activation);
            } catch (e) {return fail(e.name==="QuotaExceededError"?"quota":"storage");}
            if (result.bytes===undefined) return fail(result.reason||"storage",data.byteLength);
            deliver(response,stats,details);
          },
          onTimeout:()=>fail("network"), onError:()=>fail("network"), onAbort:()=>fail("network")
        });
      } catch { fail("storage"); }
    }

    abort() {
      this.endNetwork?.();
      const pending = this.pending;
      if (!pending) {
        this.delegate.abort();
        return;
      }
      if(pending.wake) window.removeEventListener("online",pending.wake);
      clearTimeout(pending.timer);
      this.pending = null;
      if (pending.loading) this.delegate.abort();
      this.stats.aborted = true;
      pending.callbacks.onAbort?.(this.stats, pending.context, null);
    }

    destroy() {
      this.endNetwork?.();
      if(this.pending?.wake) window.removeEventListener("online",this.pending.wake);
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
