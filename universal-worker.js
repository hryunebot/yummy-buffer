if (typeof importScripts === "function") importScripts("universal-common.js", "universal-hls.js");
(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const {key, pattern, valid, clean, host} = YBUniversal;
  const main = ["universal-hls.js","universal-start.js"];
  const isolated = ["universal-common.js", "buffer-ranges.js", "frame-watchdog.js", "universal.js"];
  const ids = ["yb3-main", "yb3-ui"];
  const read = async () => clean((await ybApi.storage.local.get(key))[key]);
  const granted = h => ybApi.permissions.contains({origins:[pattern(h)]});
  let queue = Promise.resolve();
  function serial(fn) {
    const result = queue.then(() => fn());
    queue = result.catch(() => {});
    return result;
  }
  async function register(list) {
    const existing = await ybApi.scripting.getRegisteredContentScripts({ids});
    const present = existing.map(s => s.id);
    if (!list.length) {
      if (present.length) await ybApi.scripting.unregisterContentScripts({ids:present});
      return;
    }
    const defs = ids.map((id,i) => ({
      id, matches:list.map(pattern), js:i ? isolated : main, allFrames:true,
      runAt:"document_start", world:i ? "ISOLATED" : "MAIN", persistAcrossSessions:true
    }));
    const add = defs.filter(d => !present.includes(d.id));
    const update = defs.filter(d => present.includes(d.id));
    if (add.length) await ybApi.scripting.registerContentScripts(add);
    if (update.length) await ybApi.scripting.updateContentScripts(update);
  }
  async function reconcile(removed=[]) {
    const stored = (await ybApi.storage.local.get(key))[key];
    const old = clean(stored);
    const allowed = await Promise.all(old.map(granted));
    const current = old.filter((h,i) => allowed[i] && !removed.includes(pattern(h)));
    if (JSON.stringify(current) !== JSON.stringify(stored ?? [])) await ybApi.storage.local.set({[key]:current});
    await register(current);
  }
  const refresh = () => serial(reconcile).catch(() => {});
  ybApi.permissions.onRemoved.addListener(change => serial(() => reconcile(change.origins)).catch(() => {}));
  ybApi.runtime.onStartup.addListener(refresh);
  ybApi.runtime.onInstalled.addListener(refresh);
  async function release(h) {
    const sync = (await ybApi.storage.local.get("anime:sync"))["anime:sync"];
    if (host(sync?.origin) !== h) await ybApi.permissions.remove({origins:[pattern(h)]});
  }
  async function setDomain(h, value) {
    const old = await read();
    if (value && !await granted(h)) throw Error("permission");
    const list = value ? clean([...old,h]) : old.filter(x => x !== h);
    try {
      await register(list);
      await ybApi.storage.local.set({[key]:list});
    } catch (e) {
      await register(old).catch(() => {});
      if (value && !old.includes(h)) await release(h).catch(() => {});
      throw e;
    }
    if (!value && old.includes(h)) {
      try { await release(h); } catch { return {ok:true,permissionKept:true}; }
    }
  }
  // Firefox may resolve with a per-frame error. Never announce an unconfirmed injection.
  async function runInDocument(options) {
    const result = await ybApi.scripting.executeScript(options);
    const expected = options.target.documentIds?.[0];
    if (result.length !== 1 || result[0].error ||
        (expected && expected !== result[0].documentId)) throw Error("injection");
    return result[0];
  }
  async function inject(tabId,h,once) {
    const tab = await ybApi.tabs.get(tabId);
    if (host(tab.url) !== h) throw Error("changed");
    const target = {tabId};
    const frame = await runInDocument({target,func:() => location.href});
    if (host(frame?.result) !== h) throw Error("changed");
    if (!frame.documentId) throw Error("document");
    const exact = {tabId, documentIds:[frame.documentId]};
    if (once) await runInDocument({target:exact,files:["universal-once.js"]});
    await runInDocument({target:exact, world:"MAIN", files:main});
    await runInDocument({target:exact, files:isolated});
  }
  ybApi.runtime.onMessage.addListener((m,sender,reply) => {
    if (m?.type === "yb3:embed" && sender.id === ybApi.runtime.id && sender.tab && sender.frameId > 0 &&
        sender.documentId && Array.isArray(m.parents) && m.parents.length > 0) {
      serial(async () => {
        const domains = await read();
        if (![host(sender.url),...m.parents].every(h => domains.includes(h)) ||
            host(sender.tab.url) !== m.parents.at(-1)) throw Error("origin");
        await runInDocument({target:{tabId:sender.tab.id, documentIds:[sender.documentId]},
          world:"MAIN",func:ybStartHlsV3});
      }).then(() => reply(true),() => reply(false));
      return true;
    }
    if (sender.id !== ybApi.runtime.id || sender.url?.split("?")[0] !== ybApi.runtime.getURL("popup.html") ||
        m?.type !== "yb3:change" || !valid(m.host) || !["on","off","once"].includes(m.mode)) return false;
    serial(async () => {
      if (m.mode !== "once") {
        const status = await setDomain(m.host,m.mode === "on");
        if (status) return status;
      }
      if (m.mode !== "off" && Number.isInteger(m.tabId)) {
        try { await inject(m.tabId,m.host,m.mode === "once"); }
        catch (e) {
          if (m.mode === "once") throw e;
          return {ok:true, reload:true};
        }
      }
      return {ok:true};
    }).then(reply, () => reply({ok:false}));
    return true;
  });
})();
