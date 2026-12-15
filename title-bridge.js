(() => {
  "use strict";
  // This script is intentionally DOM-read-only. The list editor belongs to
  // the extension popup. No page nodes, keyboard handlers or mutation observers.
  if (window !== window.top || !globalThis.YummyAnimeList) return;
  const {identity} = globalThis.YummyAnimeList;
  const popup = chrome.runtime.getURL("popup.html");
  const operations = new Set(["anime:save", "anime:rate", "anime:delete"]);
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.url?.split("?")[0] !== popup ||
        message?.type !== "yb:list-editor") return false;
    const title = identity(location.href);
    if (!title?.site) { respond({ok:false}); return false; }
    if (!message.action) {
      const heading = document.querySelector("h1")?.textContent?.trim() || document.title || title.id;
      respond({ok:true, url:title.url, name:heading.replace(/\s+/g," ").slice(0,300)});
      return false;
    }
    if (message.url !== title.url || !operations.has(message.action.type)) {
      respond({ok:false,changed:true});
      return false;
    }
    chrome.runtime.sendMessage({...message.action, editorTitleId:title.id})
      .then(respond, () => respond({ok:false}));
    return true;
  });
})();
