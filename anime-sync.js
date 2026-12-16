const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
// Chromium uses a worker. Firefox loads the same files in manifest order on an event page.
if (typeof importScripts === "function") importScripts("anime-list.js", "anime-backups.js");

const { prefix, labels, idPattern, identity, destination, entries, scopeOf, oldSiteOrigin, oldSiteMirrorOrigin,
  isReadKey, isWriteKey } = globalThis.YummyAnimeList;
const SETTINGS = "anime:sync";
const STATUS = "anime:sync-status";
const CURSOR = "anime:cursor:";
const ACK = "anime:ack:";
const PENDING = "anime:pending:";
const READ_KEY = "anime:read-key:";
const BATCH_SIZE = 100;
let activeSync;
let requested = false;
let changingConnection = false;
const activeRequests = new Set();
let localQueue = Promise.resolve();
let connectionQueue = Promise.resolve();

function updateLocal(action) {
  const next = localQueue.then(action);
  localQueue = next.catch(() => {});
  return next;
}

async function saveListChanges(data, changes, restoring = false) {
  const backup = globalThis.YummyBackups;
  // Preserve the current list before a restore or the first edit after upgrading.
  let copies = data["anime:backups"];
  if (restoring) copies = await backup.checkpoint(data);
  else if (!copies) copies = await backup.checkpoint(data).catch(() => []);
  await ybApi.storage.local.set(changes);
  await backup.checkpoint({ ...data, ...changes, "anime:backups": copies }).catch(() => {});
}

ybApi.runtime.onInstalled?.addListener(() => {
  updateLocal(async () => {
    await globalThis.YummyBackups.checkpoint(await ybApi.storage.local.get(null));
  }).catch(() => {});
});

function updateConnection(action) {
  const next = connectionQueue.then(async () => {
    changingConnection = true;
    try {
      return await action();
    } finally {
      changingConnection = false;
    }
  });
  connectionQueue = next.catch(() => {});
  return next;
}

function sameSession(settings, current) {
  return Boolean(settings && current && current.session === settings.session &&
    current.origin === settings.origin && current.key === settings.key);
}

function itemKey(base, scope, id) {
  return base + scope + ":" + id;
}

async function currentSettings() {
  return (await ybApi.storage.local.get(SETTINGS))[SETTINGS];
}

async function hostAllowed(origin) {
  const server = destination(origin);
  return server?.origin === origin &&
    await ybApi.permissions.contains({ origins: [server.permission] });
}

async function request(origin, path, { key, method = "GET", items } = {}, signal) {
  if (!(await hostAllowed(origin))) return { ok: false, error: "permission" };
  const headers = {};
  if (key) headers.Authorization = "Bearer " + key;
  if (items) headers["Content-Type"] = "application/json";
  const response = await fetch(origin + path, {
    method, headers, body: items && JSON.stringify({ items }),
    redirect: "error", credentials: "omit", cache: "no-store",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
  });
  const body = await response.json().catch(() => null);
  return { ok: response.ok && body?.ok === true, body, status: response.status, error: body?.error };
}

async function setStatus(settings, changes) {
  if (sameSession(settings, await currentSettings())) {
    await ybApi.storage.local.set({ [STATUS]: { session: settings.session, ...changes } });
  }
}

async function callServer(path, settings, options) {
  if (!isWriteKey(settings.key) || !sameSession(settings, await currentSettings())) return null;
  const controller = new AbortController();
  activeRequests.add(controller);
  try {
    const result = await request(settings.origin, path, { ...options, key: settings.key }, controller.signal);
    if (result.status === 401 || result.status === 403) {
      await setStatus(settings, { blocked: true, error: "invalid_key" });
      return null;
    }
    if (result.status === 429) {
      await setStatus(settings, { error: result.error || "too_many_writes_today" });
    }
    return result;
  } finally {
    activeRequests.delete(controller);
  }
}

async function verifySettings(settings) {
  const result = await callServer("/v1/ping", settings);
  if (!result?.ok || result.body.role !== "write") return null;
  const verified = { ...settings, list: result.body.list, maxTitles: result.body.max_titles };
  if (!scopeOf(verified) || (settings.list && settings.list !== verified.list)) {
    await setStatus(settings, { blocked: true, error: "wrong_list" });
    return null;
  }
  if (!settings.list) {
    // Legacy data stays local until the owner explicitly transfers it.
    const saved = await updateLocal(async () => {
      if (!sameSession(settings, await currentSettings())) return false;
      await ybApi.storage.local.set({ [SETTINGS]: verified });
      return true;
    });
    if (!saved) return null;
  }
  return verified;
}

function wireRecord(record) {
  const { id, title, url, status, rating, updated } = record;
  return record.deleted ? { id, updated, deleted: true } : { id, title, url, status, rating, updated };
}

async function applyAcknowledgments(batch, scope, settings, result) {
  const acknowledged = new Set([...result.applied, ...result.stale]);
  const errors = new Map(result.errors.map(error => [error.i, error.error]));
  return updateLocal(async () => {
    if (!sameSession(settings, await currentSettings())) return false;
    const data = await ybApi.storage.local.get(null);
    const changes = {};
    const remove = [];
    let handled = 0;
    batch.forEach((record, index) => {
      if (!acknowledged.has(record.id) && !errors.has(index)) return;
      handled++;
      const key = itemKey(PENDING, scope, record.id);
      if (data[key]?.updated !== record.updated) return;
      changes[itemKey(ACK, scope, record.id)] = {
        list: settings.list, updated: record.updated, error: errors.get(index) ?? null,
      };
      remove.push(key);
    });
    await ybApi.storage.local.set(changes);
    await ybApi.storage.local.remove(remove);
    return handled === batch.length;
  });
}

async function sendPending(snapshot, settings) {
  const scope = scopeOf(settings);
  const queuePrefix = PENDING + scope + ":";
  const pending = Object.keys(snapshot).filter(key => key.startsWith(queuePrefix)).map(key => snapshot[key]);

  // 100 bounded records stay under both the 200-item and the 256 KiB API limits.
  for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
    if (changingConnection) return false;
    const batch = pending.slice(offset, offset + BATCH_SIZE);
    const response = await callServer("/v1/sync", settings, { method: "POST", items: batch.map(wireRecord) });
    const result = response?.body;
    // Mixed batches return ok:false when individual entries are rejected.
    if (response?.status !== 200 || result?.list !== settings.list ||
        !Array.isArray(result.applied) || !Array.isArray(result.stale) || !Array.isArray(result.errors)) return false;
    if (!(await applyAcknowledgments(batch, scope, settings, result))) return false;
  }
  return true;
}

function safeRemote(item, scope) {
  if (typeof item?.id !== "string" || !idPattern.test(item.id) || !Number.isSafeInteger(item.saved) ||
      !Number.isSafeInteger(item.updated) || item.updated <= 0) return null;
  const id = item.id.toLowerCase();
  const version = { id, updated: item.updated, saved: item.saved, scope };
  if (item.deleted === true) return { ...version, deleted: true };
  if (typeof item.title !== "string" || !item.title.trim() || item.title.length > 300 ||
      !Object.hasOwn(labels, item.status) ||
      (item.rating !== null && (!Number.isInteger(item.rating) || item.rating < 1 || item.rating > 10))) return null;
  return { ...version, url: identity(item.url)?.url ?? null, title: item.title, status: item.status, rating: item.rating };
}

async function pullChanges(settings) {
  const scope = scopeOf(settings);
  const cursorKey = CURSOR + scope;
  const cursor = (await ybApi.storage.local.get(cursorKey))[cursorKey];
  const since = cursor?.list === settings.list ? Math.max(0, cursor.now - 60000) : 0;
  const response = await callServer("/v1/titles?since=" + since, settings);
  const result = response?.body;
  if (!response?.ok || result.list !== settings.list ||
      !Array.isArray(result.items) || !Number.isSafeInteger(result.now)) return false;
  return updateLocal(async () => {
    const latest = await ybApi.storage.local.get(null);
    if (!sameSession(settings, latest[SETTINGS])) return false;
    const changes = { [cursorKey]: { list: settings.list, now: result.now } };
    for (const item of result.items) {
      const remote = safeRemote(item, scope);
      if (!remote) continue;
      const key = prefix + remote.id;
      const local = changes[key] ?? latest[key];
      if (local && (local.scope && local.scope !== scope ||
          local.updated > remote.updated ||
          (local.updated === remote.updated && ((local.saved ?? 0) >= remote.saved ||
            latest[itemKey(PENDING, scope, remote.id)]?.updated === local.updated)))) continue;
      // Remote deletions apply only to records attached to this list.
      if (remote.deleted && local?.scope !== scope) continue;
      changes[key] = remote;
    }
    if (Object.keys(changes).length > 1) await saveListChanges(latest, changes);
    else await ybApi.storage.local.set(changes);
    return true;
  });
}

async function syncOnce() {
  if (changingConnection) return false;
  const snapshot = await ybApi.storage.local.get([SETTINGS, STATUS]);
  const settings = snapshot[SETTINGS];
  if (!isWriteKey(settings?.key) || (snapshot[STATUS]?.session === settings.session && snapshot[STATUS].blocked)) return false;
  const verified = await verifySettings(settings);
  if (!verified || changingConnection) return false;
  if (!(await sendPending(await ybApi.storage.local.get(null), verified)) || changingConnection) return false;
  const pulled = await pullChanges(verified);
  if (pulled) await setStatus(verified, { synced: true });
  return pulled;
}

function requestSync() {
  requested = true;
  if (!activeSync) {
    activeSync = (async () => {
      let ok = false;
      while (requested) {
        requested = false;
        ok = await syncOnce().catch(() => false);
      }
      return { ok };
    })().finally(() => {
      activeSync = null;
      if (requested) requestSync();
    });
  }
  return activeSync;
}

function validRating(rating) {
  return rating === null || Number.isInteger(rating) && rating >= 1 && rating <= 10;
}

async function saveRecord(message, title) {
  const key = prefix + title.id;
  const data = await ybApi.storage.local.get(null);
  const previous = data[key];
  if (message.expectedUpdated !== undefined && (previous?.updated ?? null) !== message.expectedUpdated) {
    return false;
  }
  const settings = data[SETTINGS];
  const scope = title.site ? null : scopeOf(settings);
  const updated = Math.max(Date.now(), (previous?.updated ?? 0) + 1);
  let record;
  if (message.type === "anime:delete") {
    if (!previous || previous.deleted) return false;
    record = { id: title.id, updated, deleted: true };
  } else if (message.type === "anime:rate") {
    const { rating, expectedRating } = message;
    if (!previous || previous.deleted || !validRating(rating) ||
        (previous.rating ?? null) !== expectedRating) return false;
    record = { ...title, title: previous.title, status: previous.status, rating, updated };
  } else {
    const { status, rating } = message;
    const name = typeof message.title === "string" ? message.title.trim() : "";
    if (!name || name.length > 300 || !Object.hasOwn(labels, status) || !validRating(rating)) return false;
    record = { ...title, title: name, status, rating, updated };
  }
  const changes = { [key]: scope ? { ...record, scope } : record };
  if (scope && (!record.deleted || previous.scope === scope)) {
    changes[itemKey(PENDING, scope, record.id)] = record;
  }
  await saveListChanges(data, changes);
  return record;
}

async function restoreBackup(message) {
  if (!Number.isSafeInteger(message.id) || message.id < 1) return { ok: false };
  const backup = globalThis.YummyBackups;
  const data = await ybApi.storage.local.get(null);
  const records = await backup.read(data, message.id);
  const scope = scopeOf(data[SETTINGS]);
  if (!records || scope !== message.scope) return { ok: false };
  const changes = {};
  let count = 0;
  for (const item of records) {
    const key = prefix + item.id;
    const previous = data[key];
    if (previous && !previous.deleted && previous.status === item.status && previous.rating === item.rating) continue;
    // Only requeue edits already associated with this same server list.
    const record = {
      id: item.id, title: previous?.title || item.title, url: previous?.url || item.url,
      status: item.status, rating: item.rating, updated: Math.max(Date.now(), (previous?.updated ?? 0) + 1),
    };
    if (previous?.scope) record.scope = previous.scope;
    if (scope && record.scope === scope) changes[itemKey(PENDING, scope, item.id)] = wireRecord(record);
    changes[key] = record;
    count++;
  }
  if (count) await saveListChanges(data, changes, true);
  return { ok: true, count };
}

async function connect(message) {
  const server = destination(message.origin);
  if (!server || !isWriteKey(message.key)) return { ok: false, error: "invalid_key" };
  const result = await request(server.origin, "/v1/ping", { key: message.key });
  if (!result.ok || result.body.role !== "write") return { ok: false, error: result.error || "invalid_key" };
  const next = { origin: server.origin, key: message.key, list: result.body.list,
    maxTitles: result.body.max_titles, session: crypto.randomUUID() };
  if (!scopeOf(next)) return { ok: false, error: "wrong_list" };
  await updateLocal(() => ybApi.storage.local.set({ [SETTINGS]: next, [STATUS]: { session: next.session } }));
  return { ok: true };
}

async function create(message) {
  const server = destination(message.origin);
  if (!server) return { ok: false, error: "permission" };
  const result = await request(server.origin, "/v1/lists", { method: "POST" });
  if (!result.ok) return { ok: false, error: result.error };
  const { list, write_key: key, read_key: readKey, max_titles: maxTitles } = result.body;
  const next = { origin: server.origin, key, list, maxTitles, session: crypto.randomUUID() };
  const scope = scopeOf(next);
  if (!scope || !isWriteKey(key) || !isReadKey(readKey)) return { ok: false, error: "bad_response" };
  await updateLocal(() => ybApi.storage.local.set({ [SETTINGS]: next, [READ_KEY + scope]: readKey,
    [STATUS]: { session: next.session } }));
  return { ok: true };
}

async function enqueueTransfer(message) {
  return updateLocal(async () => {
    const data = await ybApi.storage.local.get(null);
    const settings = data[SETTINGS];
    const scope = scopeOf(settings);
    if (!scope || message.list !== settings.list || message.session !== settings.session) {
      return { ok: false, error: "wrong_list" };
    }
    const records = entries(data).filter(record => !record.deleted && !identity(record.url)?.site);
    if (records.length > (settings.maxTitles ?? 5000)) return { ok: false, error: "list_full" };
    const changes = {};
    for (const record of records) {
      const ack = data[itemKey(ACK, scope, record.id)];
      if (record.scope === scope && ack?.updated === record.updated && !ack.error) continue;
      changes[itemKey(PENDING, scope, record.id)] = wireRecord(record);
      changes[prefix + record.id] = { ...record, scope };
    }
    await ybApi.storage.local.set(changes);
    return { ok: true };
  });
}

async function forgetConnection(settings, removeServerData) {
  return updateLocal(async () => {
    if (!sameSession(settings, await currentSettings())) return { ok: false };
    const keys = [SETTINGS, STATUS];
    if (removeServerData) {
      const scope = scopeOf(settings);
      const data = await ybApi.storage.local.get(null);
      keys.push(READ_KEY + scope, CURSOR + scope);
      keys.push(...Object.keys(data).filter(key =>
        key.startsWith(PENDING + scope + ":") || key.startsWith(ACK + scope + ":")));
    }
    await ybApi.storage.local.remove(keys);
    return { ok: true };
  });
}

async function deleteList(message) {
  const settings = await currentSettings();
  if (!settings?.list || message.list !== settings.list || message.session !== settings.session) return { ok: false };
  const verified = await verifySettings(settings);
  if (!verified) return { ok: false };
  const result = await callServer("/v1/list", verified, { method: "DELETE" });
  if (!result?.ok || result.body.list !== verified.list) return { ok: false, error: result?.error };
  return forgetConnection(verified, true);
}

async function checkKey() {
  const settings = await currentSettings();
  if (!isWriteKey(settings?.key)) return { ok: false };
  const verified = await verifySettings(settings);
  if (!verified) return { ok: false };
  await setStatus(verified, { blocked: false });
  return { ok: true };
}

ybApi.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[SETTINGS] &&
      !sameSession(changes[SETTINGS].oldValue, changes[SETTINGS].newValue)) {
    for (const controller of activeRequests) controller.abort();
  }
});

ybApi.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== ybApi.runtime.id) return false;
  if (sender.frameId === 0 && ["anime:save", "anime:delete", "anime:rate"].includes(message?.type)) {
    const title = identity(sender.url);
    if (!title || (message.editorTitleId !== undefined && title.id !== message.editorTitleId)) return false;
    updateLocal(() => saveRecord(message, title)).then(record => {
      respond(record ? { ok: true, record } : { ok: false, conflict: true });
      if (record) requestSync();
    }, () => respond({ ok: false }));
    return true;
  }
  if (message?.type === "anime:visit" && sender.frameId === 0) {
    const origin = URL.parse(sender.url)?.origin;
    if (origin === oldSiteOrigin || origin === oldSiteMirrorOrigin) {
      requestSync().then(respond);
      return true;
    }
  }
  if (sender.url !== ybApi.runtime.getURL("popup.html")) return false;

  if (message?.type === "anime:backups") {
    updateLocal(async () => {
      const backup = globalThis.YummyBackups;
      return { ok: true, copies: await backup.list(await ybApi.storage.local.get(null)) };
    }).then(respond, () => respond({ ok: false }));
    return true;
  }
  if (message?.type === "anime:restore") {
    updateLocal(() => restoreBackup(message)).then(result => {
      respond(result);
      if (result.count && message.scope) requestSync();
    }, () => respond({ ok: false }));
    return true;
  }

  let operation;
  switch (message?.type) {
    case "anime:create": operation = () => create(message); break;
    case "anime:connect": operation = () => connect(message); break;
    case "anime:verify": operation = checkKey; break;
    case "anime:transfer": operation = () => enqueueTransfer(message); break;
    case "anime:delete-list": operation = () => deleteList(message); break;
    case "anime:disable": operation = async () => forgetConnection(await currentSettings(), false); break;
    default: return false;
  }
  updateConnection(operation).then(async result => {
    if (result.ok && ["anime:create", "anime:connect", "anime:verify", "anime:transfer"].includes(message.type)) {
      const sync = await requestSync();
      respond({ ...result, synced: sync.ok });
    } else {
      respond(result);
    }
  }).catch(() => respond({ ok: false, error: "network" }));
  return true;
});

if (typeof importScripts === "function" && ybApi.scripting?.registerContentScripts) importScripts("universal-worker.js");
