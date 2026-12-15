(() => {
  "use strict";
  const origin = location.origin;
  const path = location.pathname;
  const tree = Array.from(location.ancestorOrigins || []);
  const topOrigin = tree.at(-1);

  if (!topOrigin || window === window.top) return;
  const is = host => origin === "https://" + host;
  const parentIs = host => topOrigin === "https://" + host && tree.length === 1;
  const yummy = topOrigin === "https://yummyanime.tv" && tree.length <= 2 && tree.every(x => x === topOrigin);
  let name;
  if (yummy && is("ceramet.net") && /^\/bil\/\d+\/?$/.test(path)) name = "YummyAnime";
  if (yummy && /(^|\.)kodik(?:player\.com|\.biz|\.info)$/.test(location.hostname) &&
      /^\/(serial|season|video)\//.test(path)) name = "Kodik";
  if (parentIs("anitube.in.ua") && is("ashdi.vip") && /^\/vod\/\d+\/?$/.test(path)) name = "Ashdi";
  if ((parentIs("anitube.in.ua") || parentIs("anihub.in.ua")) && is("fenixplay.xyz") && path.startsWith("/embed/")) name = "Fenix";
  if (parentIs("animevost.org") && is("animevost.org") && path === "/frame5.php") name = "AnimeVost";
  if (!name) return;

  const selector = {
    YummyAnime: "#rootVideoEl video#rootVideoEl_html5_api.vjs-tech",
    Ashdi: '[id^="videoplayer"] video:not([class*="ad-"])',
    Fenix: "#fenix-player video#fenix-video",
    AnimeVost: "#player video#aniland",
    Kodik: ".flowplayer video.hlsjs-engine, .flowplayer video.fp-engine",
  }[name];
  const text = s => document.querySelector(s)?.textContent?.trim().slice(0,100) || "";
  function seriesOptions(episode) {
    if (!Number.isSafeInteger(episode) || episode<1) return {available:0};
    const availableOptions = new Map();
    const selector = name==="Kodik" ? ".serial-series-box .item[data-link]" : ".episodeSelect .ultimateSelect_option";
    for (const el of document.querySelectorAll(selector)) {
      const n=parseInt(el.textContent,10);
      if (!Number.isSafeInteger(n) || n<=episode || n>episode+5 ||
          (name==="Kodik" && Number(el.dataset.link)!==n) ||
          el.matches(".disabled,[disabled],[aria-disabled=true],[data-disabled=true]")) continue;
      if (availableOptions.has(n)) availableOptions.set(n,null);
      else availableOptions.set(n,el);
    }
    let available=0;
    while (available<5 && availableOptions.get(episode+available+1)) available++;
    return {next:availableOptions.get(episode+1),available};
  }
  function selection() {
    if (name === "YummyAnime") {
      const season = parseInt(text(".seasonSelect .ultimateSelect_valueTrigger-label"),10);
      const episode = parseInt(text(".episodeSelect .ultimateSelect_valueTrigger-label"),10);
      const voice = [...document.querySelectorAll(".playlistControlWrapper .ultimateSelect_valueTrigger-label")]
        .at(2)?.textContent.trim().slice(0,100) || "";
      return { season, episode, voice, ...seriesOptions(episode) };
    }
    if (name === "Kodik") {
      const season = parseInt(text(".serial-seasons-box option:checked"),10);
      const episode = parseInt(text(".serial-series-box option:checked"),10) || Number(new URL(location.href).searchParams.get("episode"));
      const voice = text(".serial-translations-box option:checked").replace(/\s*\(\d+\s+эп.*$/, "");
      return { season, episode, voice, ...seriesOptions(episode) };
    }
    if (name === "Fenix") return { episode: Number(text("#fenix-btn-episode").match(/серія\s+(\d+)/i)?.[1]) };
    return {};
  }
  const probe = /^#yb-next-(\d+)-(\d+)$/.exec(/^yb-next-\d+-\d+$/.test(window.name) ? "#"+window.name : location.hash);
  const target = probe && Number(probe[2]);
  function context() {
    const {season,episode,voice} = selection();
    return [season||0,episode||0,voice||""].join("|");
  }
  function select(season, episode, voice) {
    const current = selection();
    if (season && season !== current.season) return false;
    if (voice && current.voice !== voice) return false;
    if (episode === current.episode) return true;
    const options = name === "Kodik" ? ".serial-series-box .item[data-link]" : ".episodeSelect .ultimateSelect_option";
    const choice = [...document.querySelectorAll(options)].find(x => parseInt(x.textContent,10) === episode);
    if (!choice || choice.matches(".disabled,[disabled],[aria-disabled=true],[data-disabled=true]") || (name==="Kodik" && Number(choice.dataset.link)!==episode)) return false;
    choice.click();
    return true;
  }
  globalThis.YummySite = Object.freeze({name, topOrigin, selector, selection, context, select, target,
    season: probe && Number(probe[1])});
})();
