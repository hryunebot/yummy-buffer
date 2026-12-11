(() => {
  "use strict";

  const { identity, prefix, labels, oldSiteMirrorOrigin } = globalThis.YummyAnimeList;
  const title = identity(location.href);
  if (!title) return;

  if (location.origin === oldSiteMirrorOrigin) {
    const syncOnVisit = () => chrome.runtime.sendMessage({ type: "anime:visit" }).catch(() => {});
    syncOnVisit();
    window.addEventListener("online", syncOnVisit);
  }

  const host = document.createElement("div");
  host.style.cssText = "display:block;grid-column:1/-1;flex:0 0 100%;min-width:0;max-width:100%;margin:14px 0 0;padding:0";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `
    <style>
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
      #undo, #remove { color:#e2d7d7; background:transparent; }
      button:disabled, select:disabled { cursor:wait; opacity:.7; }
      output { flex:0 0 100%; box-sizing:border-box; padding-inline-start:10px; color:#e2d7d7; font-size:13px; overflow-wrap:anywhere; }
      output:empty { position:absolute; width:1px; height:1px; overflow:hidden; }
    </style>
    <form>
      <button type="button" id="watched">Подивився</button>
      <div class="fields">
        <label>Статус <select id="state"><option value="">Оберіть статус</option></select></label>
        <label>Оцінка <select id="rating"><option value="">Без оцінки</option></select></label>
      </div>
      <div class="actions">
        <button type="submit" id="save">Зберегти</button>
        <button type="button" id="undo" hidden>Скасувати оцінку</button>
        <button type="button" id="remove" hidden>Прибрати зі списку</button>
      </div>
      <output aria-live="polite"></output>
    </form>`;
  const form = shadow.querySelector("form");
  const state = shadow.querySelector("#state");
  const rating = shadow.querySelector("#rating");
  const watched = shadow.querySelector("#watched");
  const saveButton = shadow.querySelector("#save");
  const undo = shadow.querySelector("#undo");
  const output = shadow.querySelector("output");
  const remove = shadow.querySelector("#remove");
  const controls = [state, rating, watched, saveButton, undo, remove];
  const recordKey = prefix + title.id;
  let record;
  let busy;
  let undoRating;
  let undoTimer;
  for (const [value, label] of Object.entries(labels)) state.add(new Option(label, value));
  for (let value = 1; value <= 10; value++) rating.add(new Option(String(value), String(value)));

  function setBusy(value) {
    busy = value;
    for (const control of controls) control.disabled = value;
  }

  function clearUndo() {
    if (undoTimer !== undefined) clearTimeout(undoTimer);
    undoTimer = undefined;
    undoRating = undefined;
    undo.hidden = true;
  }

  function showRecord(saved, resetStatus = false) {
    if (record?.updated && saved?.updated && record.updated > saved.updated) return;
    const present = Boolean(saved && !saved.deleted);
    const isWatched = present && saved.status === "watched";
    // Keep a selected status as a draft while only the rating changes.
    if (resetStatus || !present || saved.status !== record?.status || state.value === record?.status) {
      state.value = present ? saved.status : "";
    }
    record = saved;
    remove.hidden = !present;
    rating.value = present ? saved.rating ?? "" : "";
    watched.classList.toggle("is-watched", isWatched);
    watched.setAttribute("aria-label", isWatched ? "Подивився (збережено)" : "Подивився");
    if (undoRating && undoRating.updated !== saved?.updated) clearUndo();
  }

  let videoBlock;
  function mount() {
    if (videoBlock?.isConnected && host.nextElementSibling === videoBlock) return;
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
    if (area !== "local" || !changes[recordKey]) return;
    recordChanged = true;
    showRecord(changes[recordKey].newValue);
  });
  chrome.storage.local.get(recordKey).then(data => {
    if (!recordChanged) showRecord(data[recordKey]);
  }).catch(() => {}).finally(() => setBusy(false));
  mount();
  const observer = new MutationObserver(mount);
  observer.observe(document.body, { childList: true, subtree: true });

  function selectedRating() {
    return rating.value === "" ? null : Number(rating.value);
  }

  async function write(message, success, previousRating) {
    if (busy) return;
    const focused = shadow.activeElement;
    clearUndo();
    setBusy(true);
    try {
      const response = await chrome.runtime.sendMessage(message);
      if (!response?.ok) throw new Error();
      showRecord(response.record, message.type !== "anime:rate");
      output.textContent = success;
      if (previousRating !== undefined && response.record.updated === record?.updated) {
        undoRating = { rating: previousRating, expectedRating: response.record.rating, updated: record.updated };
        undo.hidden = false;
        undoTimer = setTimeout(clearUndo, 7000);
      }
    } catch (_) {
      if (message.type === "anime:rate") rating.value = record?.rating ?? "";
      output.textContent = "Не вдалося зберегти.";
    } finally {
      setBusy(false);
      if (focused && !focused.hidden && document.activeElement === document.body) focused.focus();
    }
  }

  function save(status) {
    if (!status) {
      output.textContent = "Спочатку оберіть статус.";
      return;
    }
    return write({
      type: "anime:save", title: titleName(), status, rating: selectedRating(),
    }, "Збережено в браузері.");
  }

  rating.addEventListener("change", () => {
    if (busy) return;
    if (!record || record.deleted) {
      output.textContent = state.value
        ? "Натисніть «Зберегти», щоб додати оцінку."
        : "Оберіть статус і натисніть «Зберегти».";
      return;
    }
    const previousRating = record.rating ?? null;
    const value = selectedRating();
    if (value === previousRating) return;
    return write({ type: "anime:rate", rating: value, expectedRating: previousRating },
      "Оцінку збережено.", previousRating);
  });
  undo.addEventListener("click", () => {
    if (!undoRating) return;
    const { rating, expectedRating, updated } = undoRating;
    return write({ type: "anime:rate", rating, expectedRating, expectedUpdated: updated },
      "Попередню оцінку відновлено.");
  });
  watched.addEventListener("click", () => save("watched"));
  remove.addEventListener("click", () => {
    if (!window.confirm(`Прибрати «${titleName()}» зі списку?`)) return;
    return write({ type: "anime:delete" }, "Прибрано зі списку.");
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    save(state.value);
  });
})();
