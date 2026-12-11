(() => {
  "use strict";

  const labels = Object.freeze({ watched: "Подивився", watching: "Дивлюся", planned: "У планах", dropped: "Кинув" });
  const prefix = "anime:title:";
  const idPattern = /^[a-z0-9][a-z0-9._-]{0,199}$/i;
  const defaultServer = "https://yummy-list.reddit-tagger-server.workers.dev";
  const listPattern = /^l_[a-f0-9]{24}$/;
  const hosts = ["yummyani.me", "yummy-anime.ru", "yummyanime.tv", "yummyanime.club"];
  const oldSiteOrigin = "https://old.yummyani.me";
  const oldSiteMirrorOrigin = "https://old.yummy-ani.me";

  function identity(value) {
    const url = URL.parse(value);
    if (url?.protocol !== "https:" || url.username || url.password) return null;
    const isOldSiteMirror = url.origin === oldSiteMirrorOrigin;
    if (!isOldSiteMirror &&
        !hosts.some(host => url.hostname === host || url.hostname.endsWith("." + host))) return null;
    const match = /^\/catalog\/item\/([^/]+)\/?$/.exec(url.pathname);
    if (!match || !idPattern.test(match[1])) return null;
    const id = match[1].toLowerCase();
    const origin = isOldSiteMirror ? oldSiteOrigin : url.origin;
    return { id, url: origin + "/catalog/item/" + id };
  }

  function destination(value) {
    const url = URL.parse(value);
    if (url?.protocol !== "https:" || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return { origin: url.origin, permission: "https://" + url.hostname + "/*" };
  }

  function entries(data) {
    return Object.keys(data).filter(key => key.startsWith(prefix)).map(key => data[key]);
  }

  function scopeOf(settings) {
    return typeof settings?.list === "string" && listPattern.test(settings.list)
      ? settings.origin + "|" + settings.list : null;
  }

  globalThis.YummyAnimeList = Object.freeze({
    labels, prefix, idPattern, defaultServer, oldSiteOrigin, oldSiteMirrorOrigin,
    identity, destination, entries, scopeOf,
    isWriteKey: value => typeof value === "string" && /^yl_w_[A-Za-z0-9_-]{43}$/.test(value),
    isReadKey: value => typeof value === "string" && /^yl_r_[A-Za-z0-9_-]{43}$/.test(value),
  });
})();
