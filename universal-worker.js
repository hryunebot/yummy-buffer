importScripts("universal-common.js", "universal-hls.js");
(() => {
  "use strict";
  const {key, pattern, valid, clean, host} = YBUniversal;
  const main = ["universal-hls.js","universal-start.js"];
  const isolated = ["universal-common.js", "buffer-ranges.js", "frame-watchdog.js", "universal.js"];
  const ids = ["yb3-main", "yb3-ui"];
  const read = async () => clean((await chrome.storage.local.get(key))[key]);
  const granted = h => chrome.permissions.contains({origins:[pattern(h)]});
  let queue = Promise.resolve();
  function serial(fn) {
    const result = queue.then(() => fn());
    queue = result.catch(() => {});
    return result;
  }
  async function register(list) {
    const existing = await chrome.scripting.getRegisteredContentScripts({ids});
    const present = existing.map(s => s.id);
    if (!list.length) {
      if (present.length) await chrome.scripting.unregisterContentScripts({ids:present});
      return;
    }
    const defs = ids.map((id,i) => ({
      id, matches:list.map(pattern), js:i ? isolated : main, allFrames:true,
      runAt:"document_start", world:i ? "ISOLATED" : "MAIN", persistAcrossSessions:true
    }));
    const add = defs.filter(d => !present.includes(d.id));
    const update = defs.filter(d => present.includes(d.id));
    if (add.length) await chrome.scripting.registerContentScripts(add);
    if (update.length) await chrome.scripting.updateContentScripts(update);
  }
  async function reconcile(removed=[]) {
    const stored = (await chrome.storage.local.get(key))[key];
    const old = clean(stored);
    const allowed = await Promise.all(old.map(granted));
    const current = old.filter((h,i) => allowed[i] && !removed.includes(pattern(h)));
    if (JSON.stringify(current) !== JSON.stringify(stored ?? [])) await chrome.storage.local.set({[key]:current});
    await register(current);
  }
  const refresh = () => serial(reconcile).catch(() => {});
  chrome.permissions.onRemoved.addListener(change => serial(() => reconcile(change.origins)).catch(() => {}));
  chrome.runtime.onStartup.addListener(refresh);
  chrome.runtime.onInstalled.addListener(refresh);
  async function release(h) {
    const sync = (await chrome.storage.local.get("anime:sync"))["anime:sync"];
    if (host(sync?.origin) !== h) await chrome.permissions.remove({origins:[pattern(h)]});
  }
  async function setDomain(h, value) {
    const old = await read();
    if (value && !await granted(h)) throw Error("permission");
    const list = value ? clean([...old,h]) : old.filter(x => x !== h);
    try {
      await register(list);
      await chrome.storage.local.set({[key]:list});
    } catch (e) {
      await register(old).catch(() => {});
      if (value && !old.includes(h)) await release(h).catch(() => {});
      throw e;
    }
    if (!value && old.includes(h)) {
      try { await release(h); } catch { return {ok:true,permissionKept:true}; }
    }
  }
  async function inject(tabId,h,once) {
    const tab = await chrome.tabs.get(tabId);
    if (host(tab.url) !== h) throw Error("changed");
    const target = {tabId};
    const [frame] = await chrome.scripting.executeScript({target,func:() => location.href});
    if (host(frame?.result) !== h) throw Error("changed");
    const exact = frame.documentId ? {tabId, documentIds:[frame.documentId]} : target;
    if (once) await chrome.scripting.executeScript({target:exact,files:["universal-once.js"]});
    await chrome.scripting.executeScript({target:exact, world:"MAIN", files:main});
    await chrome.scripting.executeScript({target:exact, files:isolated});
  }
  chrome.runtime.onMessage.addListener((m,sender,reply) => {
    if (m?.type === "yb3:embed" && sender.id === chrome.runtime.id && sender.tab && sender.frameId > 0 &&
        sender.documentId && Array.isArray(m.parents) && m.parents.length > 0) {
      serial(async () => {
        const domains = await read();
        if (![host(sender.url),...m.parents].every(h => domains.includes(h)) ||
            host(sender.tab.url) !== m.parents.at(-1)) throw Error("origin");
        await chrome.scripting.executeScript({target:{tabId:sender.tab.id, documentIds:[sender.documentId]},
          world:"MAIN",func:ybStartHlsV3});
      }).then(() => reply(true),() => reply(false));
      return true;
    }
    if (sender.id !== chrome.runtime.id || sender.url?.split("?")[0] !== chrome.runtime.getURL("popup.html") ||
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
