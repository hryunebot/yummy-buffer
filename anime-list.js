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
    const cinema = {"filmix.gg":"filmix","filmix.me":"filmix","hdrezka.ag":"rezka","rezka.ag":"rezka"}[url.hostname.replace(/^www\./,"")];
    if (cinema && !url.port && !/^\/(mnews|news|articles)\//.test(url.pathname)) {
      const id = /\/(\d{1,15})-[^/]+\.html\/?$/i.exec(url.pathname)?.[1];
      if (id) return {site:cinema,id:"yb."+cinema+"."+id,url:url.origin+url.pathname};
    }
    const sites = {
      "yummyanime.tv":["tv",/^\/(\d+)-[\w-]+\.html$/i],
      "anitube.in.ua":["tube",/^\/(\d+)-[\w-]+\.html$/i],
      "anihub.in.ua":["hub",/^\/anime\/[\w-]+-(\d+)\/?$/i],
      "animevost.org":["vost",/^\/tip\/[\w-]+\/(\d+)-[\w-]+\.html$/i]
    };
    const site=sites[url.hostname];
    if(site && !url.port){
      const id=site[1].exec(url.pathname)?.[1];
      if(id && id.length<16)return {site:site[0],id:"yb."+site[0]+"."+id,url:url.origin+url.pathname};
    }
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

  // Both entry points must resume the same episode on the same mirror.
  function readProgress(data) {
    const progress = new Map();
    const progressPrefix = "anime:progress:";
    for (const [key, value] of Object.entries(data)) {
      if (!key.startsWith(progressPrefix) || !value || !Number.isFinite(value.time) ||
          value.time < 0 || !Number.isFinite(value.updated) ||
          !Number.isInteger(value.episode) || value.episode < 1) continue;
      const title = identity(value.url);
      if (!title || key !== progressPrefix + title.id) continue;
      const record = data[prefix + title.id];
      if (record?.deleted || ["watched", "dropped"].includes(record?.status)) continue;
      const canonical = new URL(title.url);
      const origin = [oldSiteOrigin, oldSiteMirrorOrigin].includes(value.origin) ? value.origin : canonical.origin;
      const resume = new URL(canonical.pathname, origin);
      resume.searchParams.set("ybResume", "1");
      const time = Math.floor(value.time);
      const clock = Math.floor(time / 60) + ":" + String(time % 60).padStart(2, "0");
      progress.set(title.id, {
        id: title.id, title: value.title || record?.title || title.id, href: resume.href,
        episode: value.episode, time: value.time, duration: value.duration,
        // Automatic advance saves the next episode at zero before playback starts.
        firstUnseen: value.time === 0 ? value.episode : value.episode + 1,
        position: "Серія " + value.episode + " · " + clock,
        voice: value.voice, player: value.player, updated: value.updated,
      });
    }
    return progress;
  }

  function scopeOf(settings) {
    return typeof settings?.list === "string" && listPattern.test(settings.list)
      ? settings.origin + "|" + settings.list : null;
  }

  globalThis.YummyAnimeList = Object.freeze({
    labels, prefix, idPattern, defaultServer, oldSiteOrigin, oldSiteMirrorOrigin,
    identity, destination, entries, readProgress, scopeOf,
    isWriteKey: value => typeof value === "string" && /^yl_w_[A-Za-z0-9_-]{43}$/.test(value),
    isReadKey: value => typeof value === "string" && /^yl_r_[A-Za-z0-9_-]{43}$/.test(value),
  });
})();
