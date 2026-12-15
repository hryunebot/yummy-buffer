(() => {
  "use strict";
  const titleOrigins = new Set(["https://old.yummyani.me", "https://old.yummy-ani.me"]);

  function externalProvider(value) {
    if (globalThis.YummySite && value === location.href) return globalThis.YummySite.name;
    const url = URL.parse(value);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (url.hostname === "alloha.yani.tv") return "Alloha";
    if (url.hostname === "ru.yummyani.me" && url.pathname === "/iframeCVH.html") return "CVH";
    if (url.hostname === "player.cdnvideohub.com" && /^\/s2\/[^/]+\/frame\/?$/.test(url.pathname)) return "CVH";
    return null;
  }

  function playerParentOrigin() {
    if (globalThis.YummySite) return globalThis.YummySite.topOrigin;
    if (window.parent === window) return null;
    const ancestors = location.ancestorOrigins;
    const origin = ancestors?.[0] || URL.parse(document.referrer)?.origin;
    if (location.hostname === "player.cdnvideohub.com") {
      return origin === "https://ru.yummyani.me" && titleOrigins.has(ancestors?.[1]) ? origin : null;
    }
    return titleOrigins.has(origin) ? origin : null;
  }

  function isPlaybackVideo(provider, video) {
    if (globalThis.YummySite?.inline) return globalThis.YummySite.eligible(video);
    if (globalThis.YummySite) return video.matches(globalThis.YummySite.selector);
    if (provider === "Alloha") return video.matches("video.allplay__video:not(.rmp-ad-vast-video-player)");
    return provider === "CVH" && video.matches("video:not(.rmp-ad-vast-video-player)");
  }

  globalThis.YummyPlayers = Object.freeze({ externalProvider, playerParentOrigin, isPlaybackVideo });
})();
