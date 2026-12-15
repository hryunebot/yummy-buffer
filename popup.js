(() => {
  "use strict";
  const defaults = { showCounter: true, autoHideCounter: true, showTimeline: true, recoverVideo: true,
    cacheFullEpisode: true, prefetchNext: true, compactMode: false };
  const status = document.getElementById("status");
  chrome.storage.local.get(defaults, values => {
    for (const key of Object.keys(defaults)) {
      const checkbox = document.getElementById(key);
      checkbox.checked = values[key] === true;
      checkbox.addEventListener("change", () => {
        chrome.storage.local.set({ [key]: checkbox.checked }, () => {
          const failed = chrome.runtime.lastError;
          if (failed) checkbox.checked = !checkbox.checked;
          status.textContent = failed ? "Не вдалося зберегти налаштування" : "Збережено";
        });
      });
    }
  });
})();
