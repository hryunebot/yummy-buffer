(() => {
  "use strict";
  // Only the named cinema sites are registered in the manifest. A child must
  // have an unbroken same-origin parent chain and be inside the site's player.
  globalThis.YummyCinemaPage = true;
  const domain = location.hostname.replace(/^www\./, "");
  const filmix = ["filmix.gg","filmix.me"].includes(domain);
  if (!filmix && !["hdrezka.ag","rezka.ag"].includes(domain)) return;
  const base = filmix ? ".player-main-block, .player-item, #player, #oframeplayer" :
    "#cdnplayer-container, #cdnplayer, #oframecdnplayer, .b-player, #player";
  let page, url;
  try {
    if (Array.from(location.ancestorOrigins || []).some(origin => origin !== location.origin)) return;
    if (window !== top && (!window.frameElement?.closest(base) || window.parent!==window.top)) return;
    page = window.top.document;
    url = new URL(window.top.location.href);
  } catch (_) { return; }
  if (!/\/\d+-[^/]+\.html\/?$/i.test(url.pathname) || /^\/(mnews|news|articles)\//.test(url.pathname)) return;
  const name = filmix ? "Filmix" : "HDRezka";
  const selector = window === top ? " :is("+base+") video" : "video";
  const series = /^\/(?:seria|serials?|series|serialy)\//i.test(url.pathname);
  function eligible(v) {
    return v.matches(selector) && !v.mediaKeys && !v.closest(
      ".vjs-ad-playing,.vjs-ad-container,.trailer-video,#trailer-player,.rmp-ad-vast-video-player,[class*='ad-video'],[id*='ad-video'],[class*='vast-video'],[class*='preroll']");
  }
  const read = node => node?.textContent?.trim().replace(/\s+/g," ").slice(0,110) || "";
  const episodeNode = () => page.querySelector(".b-simple_episode__item.active, .b-simple_episode__item.current, [data-episode_id][aria-selected=true]");
  let caption;
  function selection() {
    if (filmix) {
      const pattern = /Серия\s*(\d+)\s*\(\s*Сезон\s*(\d+)\s*\)/i;
      if (!caption?.isConnected || !pattern.test(read(caption))) {
        caption = [...page.querySelectorAll("#oframeplayer pjsdiv, #player pjsdiv")].find(el=>
          el.childElementCount===0 && !el.closest("#player_playlist") && pattern.test(read(el)));
      }
      const match = pattern.exec(read(caption) || page.querySelector("#oframeplayer, #player")?.textContent || "");
      return {episode:match ? Number(match[1]) : series ? 0 : 1, season:match ? Number(match[2]) : 0};
    }
    const el = episodeNode();
    return {episode:Number(el?.getAttribute("data-episode_id")) || (series ? 0 : 1),
      season:Number(el?.getAttribute("data-season_id")) || 0,
      voice:read(page.querySelector(".b-translator__item.active"))};
  }
  function choose(season,episode) {
    if (!Number.isSafeInteger(episode) || episode<1 || !Number.isSafeInteger(season) || season<1) return false;
    if(!filmix) {
      const button=page.querySelector('.b-simple_episode__item[data-season_id="'+season+'"][data-episode_id="'+episode+'"]');
      if (button && !button.matches("[disabled], .disabled, [aria-disabled=true]")) {
        button.click();
        return true;
      }
    }
    return false;
  }
  function context() {
    const {season,episode,voice} = selection();
    return [url.pathname,season,episode,voice||""].join("|");
  }
  globalThis.YummySite = Object.freeze({name, topOrigin:location.origin, inline:true, selector,
    eligible, selection, context, choose, base, series});
})();
