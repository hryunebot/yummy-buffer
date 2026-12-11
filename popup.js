(() => {
  "use strict";
  const defaults = { showCounter: true, showTimeline: true, recoverVideo: true, prefetchNext: true };
  const status = document.getElementById("status");
  chrome.storage.local.get(defaults, values => {
    for (const key of Object.keys(defaults)) {
      const checkbox = document.getElementById(key);
      checkbox.checked = values[key] !== false;
      checkbox.addEventListener("change", () => {
        chrome.storage.local.set({ [key]: checkbox.checked }, () => {
          status.textContent = chrome.runtime.lastError ? "Не удалось сохранить настройку" : "Сохранено";
        });
      });
    }
  });
})();
