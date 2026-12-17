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
      let previousBytes;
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
            bytes -= freed;
            writeEntry();
          },new Set((manual.result||[]).flat().filter(Boolean)));
          if (hiddenLocks) readLeases(state,pinned,true,evictUnpinned,owners);
          else evictUnpinned();
        };
        if (reserve) preparedBytesFor(fragments, nextId, evict);
        else evict(0);
      };
      transaction.oncomplete = () => {
        if(committedBytes!==undefined && prior.result===undefined) bus?.postMessage("changed");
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
      activeNextEpisode = null;
      const number = Number(player.searchParams.get("episode"));
      if (!prefetch && player.pathname.startsWith("/season/") && Number.isSafeInteger(number) && number > 0) {
        const next = new URL(episode);
        next.searchParams.set("episode", String(number + 1));
        next.searchParams.sort();
        activeNextEpisode = diskKey(next.href);
      }
      const d=document.documentElement.dataset;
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

  async function inventory(items) {
    const keys = await Promise.all(items.map(item => item.hash ??= diskKey(item.key)));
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
      current: isCurrentActivation, maxBytes: MAX_FRAGMENT_BYTES });

  let bus;
  try {
    bus=new BroadcastChannel("yb:fragments:3");
    bus.onmessage=({data})=>{
      if(prefetch || site?.target || !activeEpisode)return;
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
      if (key && diskQueue && type === "main") {
        diskQueue.observe(context, this.config, config, episode, activation);
      }
      if (fullProbe) {
        // Let the native player open its playlist. The disk queue handles all media
        // (including the initialization fragment) without decoding a second episode.
        if (!key || !diskQueue || type !== "main") reportPrefetch("failed", "unsupported-loader");
        abortRequest();
        return;
      }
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
          document.documentElement?.setAttribute("data-yb-cache-hits", String(++cachedHits));
          if (entry.prefetched) {
            document.documentElement?.setAttribute("data-yb-prefetched-hits", String(++prefetchedHits));
          }
          scheduleCoverage();
        }
        callbacks.onSuccess({ url: context.url, data: entry.data }, stats, context, null);
      };
      // Already inventoried fragments should not be fetched twice on a slow disk.
      if (!diskQueue?.has(key)) pending.timer=setTimeout(finish,readBudget());
      get(key).then(finish, () => finish());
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
