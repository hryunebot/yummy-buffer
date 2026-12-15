(() => {
  "use strict";

  const { identity, prefix, labels, oldSiteMirrorOrigin } = globalThis.YummyAnimeList;
  const title = identity(location.href);
  if (!title) return;

  if (location.origin === oldSiteMirrorOrigin) {
    const syncOnVisit = () => {
      if (chrome.runtime?.id) chrome.runtime.sendMessage({ type: "anime:visit" }).catch(() => {});
    };
    syncOnVisit();
    window.addEventListener("online", syncOnVisit);
  }

  const host = document.createElement("div");
  host.style.cssText = "display:block;grid-column:1/-1;flex:0 0 100%;min-width:0;max-width:100%;margin:14px 0 0;padding:0";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `
    <style>
      [hidden] { display:none !important; }
      form { --accent:#ff6666; display:flex; align-items:center; justify-content:flex-start; flex-wrap:wrap;
        gap:8px 12px; box-sizing:border-box; min-height:48px; margin:0; padding:5px 14px 5px 0;
        background:#303030; color:#ededed; border:0; border-block:2px solid var(--accent);
        border-radius:0; font:500 14px/1.35 system-ui,sans-serif; color-scheme:dark; }
      .fields, .actions { display:flex; align-items:center; flex-wrap:wrap;
        gap:8px 12px; min-width:0; }
      label { display:inline-flex; flex-wrap:wrap; align-items:center; gap:6px; color:#ededed; }
      button, select { box-sizing:border-box; min-height:34px; padding:5px 10px; border:1px solid #525252;
        border-radius:6px; background:#252525; color:#f4f4f4; font:inherit; }
      button { cursor:pointer; }
      select { flex:none; inline-size:max-content; padding-inline-end:1em; }
      button:hover, select:hover { border-color:var(--accent); }
      button:focus-visible, select:focus-visible { outline:2px solid #ff8386; outline-offset:2px; }
      #watched { padding-inline:14px; border-color:var(--accent); background:var(--accent); color:#211b1b;
        font-weight:650; }
      #watched.is-watched { border-color:#47c881; background:#47c881; color:#16221b; }
      #watched:hover { filter:brightness(1.07); }
      #undo, #remove, #fold { color:#e2d7d7; background:transparent; }
      #fold { min-height:28px; padding:3px 8px; }
      .collapsed { min-height:32px; border:0; padding:0; background:transparent; }
      .collapsed :is(#watched,.fields,#remove) { display:none; }
      button:disabled, select:disabled { cursor:wait; opacity:.7; }
      .notice { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
      .notice:not(:has(output:empty)) {
        position:fixed; z-index:2147483647; inset:auto 16px 16px auto; max-width:calc(100vw - 32px);
        box-sizing:border-box; padding:9px 12px; border-radius:9px; border:1px solid #565656;
        background:#252525; color:#f6f6f6; box-shadow:0 4px 16px #0005; }
      .notice:has(output:empty) { position:absolute; width:1px; height:1px; overflow:hidden; }
      .notice #undo { color:#a5ebc6; border-color:#52886a; }
      output { font-size:13px; overflow-wrap:anywhere; }
      form:has(#reload:not([hidden])) .notice { position:static; width:auto; height:auto; background:transparent; padding:0; border:0; box-shadow:none; }
    </style>
    <form>
      <button type="button" id="fold" hidden></button>
      <button type="button" id="watched">Подивився</button>
      <div class="fields">
        <label>Статус <select id="state"><option value="" disabled>Оберіть статус</option></select></label>
        <label>Оцінка <select id="rating"><option value="">Без оцінки</option></select></label>
      </div>
      <div class="notice">
        <output aria-live="polite"></output>
        <button type="button" id="undo" hidden>Скасувати</button>
      </div>
      <div class="actions">
        <button type="button" id="remove" hidden>Прибрати зі списку</button>
        <button type="button" id="reload" hidden>Оновити сторінку</button>
      </div>
    </form>`;
  const form = shadow.querySelector("form");
  const state = shadow.querySelector("#state");
  const rating = shadow.querySelector("#rating");
  const watched = shadow.querySelector("#watched");
  const fold = shadow.querySelector("#fold");
  const reload = shadow.querySelector("#reload");
  const undo = shadow.querySelector("#undo");
  const output = shadow.querySelector("output");
  const remove = shadow.querySelector("#remove");
  const controls = [state, rating, watched, undo, remove];
  const recordKey = prefix + title.id;
  let record;
  let busy;
  let undoChange;
  let undoTimer;
  for (const [value, label] of Object.entries(labels)) state.add(new Option(label, value));
  for (let value = 1; value <= 10; value++) rating.add(new Option(String(value), String(value)));

  function setBusy(value) {
    busy = value || !reload.hidden;
    for (const control of controls) control.disabled = busy;
  }

  function clearUndo() {
    if (undoTimer !== undefined) clearTimeout(undoTimer);
    undoTimer = undefined;
    undoChange = undefined;
    undo.hidden = true;
  }

  function updateFold() {
    const closed = form.classList.contains("collapsed");
    const caption = record && !record.deleted
      ? [labels[record.status], record.rating && record.rating + "/10"].filter(Boolean).join(" · ")
      : "Додати до списку";
    fold.textContent = closed ? caption + " ▾" : "Згорнути ▴";
    fold.setAttribute("aria-expanded", String(!closed));
  }

  function compact(value) {
    form.classList.toggle("collapsed", value);
    fold.hidden = !value;
    updateFold();
  }
  fold.addEventListener("click", () => {
    form.classList.toggle("collapsed");
    updateFold();
  });

  function showRecord(saved) {
    if (record?.updated && saved?.updated && record.updated > saved.updated) return;
    const present = Boolean(saved && !saved.deleted);
    const isWatched = present && saved.status === "watched";
    state.value = present ? saved.status : "";
    record = saved;
    remove.hidden = !present;
    rating.value = present ? saved.rating ?? "" : "";
    watched.classList.toggle("is-watched", isWatched);
    watched.setAttribute("aria-label", isWatched ? "Подивився (збережено)" : "Подивився");
    if (undoChange && undoChange.expectedUpdated !== saved?.updated) clearUndo();
    updateFold();
  }

  let videoBlock;
  function mount() {
    if (title.site && identity(location.href)?.id!==title.id) {host.remove();return;}
    if (videoBlock?.isConnected && host.nextElementSibling === videoBlock) return;
    if (globalThis.YummySite?.inline) {
      videoBlock=document.querySelector(globalThis.YummySite.base);
      if(videoBlock)videoBlock.before(host);
      return;
    }
    if (title.site) {
      if (identity(location.href)?.id!==title.id) {host.remove();return;}
      videoBlock=document.querySelector({tv:".inner-page__player",tube:".playlist-container",hub:"h1",vost:"#kinoplayer"}[title.site]);
      if(videoBlock)videoBlock.before(host);
      return;
    }
    // The tab header exists independently of the embedded player.
    const videoTab = document.querySelector('.tabs-block > .video-header [data-id="#video"]');
    videoBlock = videoTab?.closest(".tabs-block");
    if (videoBlock) videoBlock.before(host);
  }

  function titleName() {
    return document.querySelector("h1")?.textContent.trim() || title.id;
  }

  setBusy(true);
  let recordChanged = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.compactMode) compact(changes.compactMode.newValue === true);
    if (area !== "local" || !changes[recordKey]) return;
    recordChanged = true;
    showRecord(changes[recordKey].newValue);
  });
  chrome.storage.local.get([recordKey, "compactMode"]).then(data => {
    compact(data.compactMode === true);
    if (!recordChanged) showRecord(data[recordKey]);
  }).catch(() => {}).finally(() => setBusy(false));
  mount();
  const observer = new MutationObserver(mount);
  observer.observe(document.body, { childList: true, subtree: true });

  function selectedRating() {
    return rating.value === "" ? null : Number(rating.value);
  }

  let noticeTimer;
  function notify(text) {
    clearTimeout(noticeTimer);
    output.textContent = text;
    noticeTimer = setTimeout(() => { output.textContent = ""; }, 7000);
  }

  function checkContext() {
    if (chrome.runtime?.id) return true;
    clearUndo();
    clearTimeout(noticeTimer);
    reload.hidden = false;
    setBusy(true);
    output.textContent = "Yummy Buffer оновлено або вимкнено. Оновіть сторінку, щоб продовжити.";
    return false;
  }
  reload.addEventListener("click", () => location.reload());
  window.addEventListener("focus", checkContext);
  window.addEventListener("pageshow", checkContext);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) checkContext();
  });

  async function write(message, success, offerUndo = true) {
    if (busy || !checkContext()) return false;
    const previous = record;
    const focused = shadow.activeElement;
    clearUndo();
    setBusy(true);
    try {
      const response = await chrome.runtime.sendMessage({ ...message, expectedUpdated: previous?.updated ?? null });
      if (!response?.ok) {
        const latest = await chrome.storage.local.get(recordKey);
        showRecord(latest[recordKey]);
        notify(response?.conflict ? "Запис уже змінено. Перевірте дані й повторіть." : "Не вдалося зберегти. Спробуйте ще раз.");
        return false;
      }
      showRecord(response.record);
      if (response.record.updated !== record?.updated) return false;
      notify(success);
      if (offerUndo) {
        undoChange = previous && !previous.deleted
          ? { type: "anime:save", status: previous.status, title: previous.title, rating: previous.rating ?? null }
          : { type: "anime:delete" };
        undoChange.expectedUpdated = record.updated;
        undo.hidden = false;
        undoTimer = setTimeout(clearUndo, 7000);
      }
      return true;
    } catch (_) {
      showRecord(record);
      if (checkContext()) notify("Не вдалося зберегти. Спробуйте ще раз.");
      return false;
    } finally {
      setBusy(false);
      if (focused && !focused.hidden && document.activeElement === document.body) focused.focus();
    }
  }

  function save(status) {
    if (!status || busy) return false;
    if (record?.status === status && selectedRating() === record.rating) return true;
    return write({
      type: "anime:save", title: titleName(), status, rating: selectedRating(),
    }, "Збережено · " + labels[status]);
  }

  state.addEventListener("change", () => save(state.value));
  rating.addEventListener("change", () => {
    if (busy) return;
    if (!record || record.deleted) {
      if (selectedRating() !== null) save("watching");
      return;
    }
    const previousRating = record.rating ?? null;
    if (selectedRating() !== previousRating) {
      write({ type: "anime:rate", rating: selectedRating(), expectedRating: previousRating }, "Оцінку збережено.");
    }
  });
  undo.addEventListener("click", () => {
    if (undoChange && undoChange.expectedUpdated === record?.updated) {
      write(undoChange, "Зміну скасовано.", false);
    }
  });
  watched.addEventListener("click", () => save("watched"));
  remove.addEventListener("click", () => {
    if (!window.confirm(`Прибрати «${titleName()}» зі списку?`)) return;
    write({ type: "anime:delete" }, "Прибрано зі списку.");
  });
  form.addEventListener("submit", event => event.preventDefault());

  globalThis.YummyTitlePanel = Object.freeze({
    markWatched: async () => save("watched"),
    isWatched: () => record?.status === "watched" && !record.deleted,
  });

  document.addEventListener("keydown", event => {
    if (event.code !== "KeyZ" || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.repeat || event.defaultPrevented || event.target.closest?.("input,textarea,select,[contenteditable]") ||
        shadow.activeElement) return;
    const frame = document.querySelector('#video.active iframe[title="Видео"], #video.active iframe[title="Відео"]');
    const url = URL.parse(frame?.src);
    if (!frame?.contentWindow || url?.protocol !== "https:") return;
    if (!/(^|\.)kodik(?:player\.com|\.info|\.biz)$/.test(url.hostname) && !globalThis.YummyPlayers.externalProvider(url)) return;
    event.preventDefault();
    frame.contentWindow.postMessage({ type: "yummy-buffer:undo-seek" }, url.origin);
  });
})();
