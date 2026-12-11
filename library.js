(() => {
  "use strict";

  const { entries, identity, labels, prefix, oldSiteOrigin, oldSiteMirrorOrigin } = globalThis.YummyAnimeList;
  const { cachePrefix, parse: parseEpisodes } = globalThis.YummyAnimeEpisodes;
  const progressPrefix = "anime:progress:";
  const episodeCacheAge = 60 * 60 * 1000;
  const episodeRetryDelay = 5 * 60 * 1000;
  const episodeDates = new Intl.DateTimeFormat("uk-UA", {
    weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
  const search = document.querySelector("#search");
  const statusFilter = document.querySelector("#statusFilter");
  const ratingFilter = document.querySelector("#ratingFilter");
  const newEpisodesOnly = document.querySelector("#newEpisodesOnly");
  const results = document.querySelector("#results");
  const watchingSection = document.querySelector("#watchingSection");
  const watchingTitles = document.querySelector("#watchingTitles");
  const otherTitlesHeading = document.querySelector("#otherTitlesHeading");
  const titles = document.querySelector("#titles");
  const titleRow = document.querySelector("#titleRow");
  const continuePanel = document.querySelector("#continuePanel");
  const continueTitle = document.querySelector("#continueTitle");
  const continueDetails = document.querySelector("#continueDetails");
  const continueLink = document.querySelector("#continueLink");
  let records = [];
  let progressByTitle = new Map();
  const episodeData = new Map();
  const episodeAttempts = new Map();
  let refreshingEpisodes = false;
  let loadRevision = 0;

  for (const [value, label] of Object.entries(labels)) {
    statusFilter.add(new Option(label, value));
  }
  for (let value = 10; value >= 1; value--) {
    ratingFilter.add(new Option(`${value}/10`, String(value)));
  }

  function validRating(rating) {
    return Number.isInteger(rating) && rating >= 1 && rating <= 10;
  }

  function showEpisodes(row, data, firstNewEpisode) {
    if (!data) return;
    const { released, total, nextAt } = data;
    if (released !== null) {
      const aired = row.querySelector(".title-episodes");
      aired.textContent = total === null ? `Вийшло ${released}` : `Вийшло ${released} із ${total}`;
      aired.hidden = false;
      if (firstNewEpisode) {
        const ahead = row.querySelector(".title-ahead");
        ahead.textContent = firstNewEpisode === released
          ? `Далі вийшла серія ${firstNewEpisode}`
          : `Далі вийшли серії ${firstNewEpisode}–${released}`;
        ahead.hidden = false;
      }
    }
    if (nextAt > Date.now()) {
      const next = row.querySelector(".title-next");
      next.textContent = `Наступний ефір ${episodeDates.format(nextAt)}`;
      next.hidden = false;
    }
  }

  function renderList() {
    const query = search.value.trim().toLocaleLowerCase("uk");
    const status = statusFilter.value;
    const rating = ratingFilter.value;
    const rows = [];
    const watchingRows = [];
    for (const record of records) {
      if (query && !record.title.toLocaleLowerCase("uk").includes(query)) continue;
      if (status && record.status !== status) continue;
      const rated = validRating(record.rating);
      if (rating === "none" && rated) continue;
      if (rating && rating !== "none" && record.rating !== Number(rating)) continue;

      const watching = record.status === "watching";
      const title = identity(record.url);
      const progress = watching && title && progressByTitle.get(title.id);
      const episodes = watching && title && episodeData.get(title.id);
      const firstNewEpisode = progress && episodes?.released >= progress.firstUnseen ? progress.firstUnseen : null;
      if (newEpisodesOnly.checked && !firstNewEpisode) continue;

      const row = titleRow.content.cloneNode(true);
      const link = row.querySelector(".title");
      if (title) link.href = title.url;
      link.textContent = record.title;
      const statusLabel = row.querySelector(".title-status");
      statusLabel.textContent = labels[record.status] ?? "";
      statusLabel.hidden = watching;
      row.querySelector(".title-rating").textContent = rated ? `${record.rating}/10` : "—";
      if (progress) {
        const position = row.querySelector(".title-progress");
        position.textContent = progress.position;
        position.hidden = false;
        const resume = row.querySelector(".title-resume");
        resume.href = progress.href;
        resume.setAttribute("aria-label", `Продовжити «${record.title}»`);
        resume.hidden = false;
      }
      if (episodes) showEpisodes(row, episodes, firstNewEpisode);
      (watching ? watchingRows : rows).push(row);
    }
    watchingTitles.replaceChildren(...watchingRows);
    watchingSection.hidden = !watchingRows.length;
    otherTitlesHeading.hidden = !watchingRows.length || !rows.length;
    titles.replaceChildren(...rows);
    const visibleCount = watchingRows.length + rows.length;
    if (!records.length) {
      results.textContent = "Додайте тайтл до списку на його сторінці в Ямі.";
    } else if (!visibleCount) {
      results.textContent = "За цими фільтрами нічого не знайдено.";
    } else {
      results.textContent = `Показано ${visibleCount} із ${records.length}`;
    }
  }

  function readProgress(data) {
    const progress = new Map();
    for (const [key, value] of Object.entries(data)) {
      if (!key.startsWith(progressPrefix) || !value || !Number.isFinite(value.time) ||
          value.time < 0 || !Number.isFinite(value.updated) ||
          !Number.isInteger(value.episode) || value.episode < 1) continue;
      const title = identity(value.url);
      if (!title || key !== progressPrefix + title.id) continue;
      const record = data[prefix + title.id];
      if (record?.deleted || record?.status === "watched" || record?.status === "dropped") continue;
      const canonical = new URL(title.url);
      const origin = [oldSiteOrigin, oldSiteMirrorOrigin].includes(value.origin) ? value.origin : canonical.origin;
      const resume = new URL(canonical.pathname, origin);
      resume.searchParams.set("ybResume", "1");
      const time = Math.floor(value.time);
      const clock = `${Math.floor(time / 60)}:${String(time % 60).padStart(2, "0")}`;
      progress.set(title.id, {
        title: value.title || title.id,
        href: resume.href,
        // Automatic advance saves the next episode at zero before playback starts.
        firstUnseen: value.time === 0 ? value.episode : value.episode + 1,
        position: `Серія ${value.episode} · ${clock}`,
        voice: value.voice,
        player: value.player,
        updated: value.updated,
      });
    }
    return progress;
  }

  function renderContinue() {
    let latest;
    for (const progress of progressByTitle.values()) {
      if (!latest || progress.updated > latest.updated) latest = progress;
    }
    continuePanel.hidden = !latest;
    if (!latest) return;
    continueTitle.textContent = latest.title;
    continueDetails.textContent = [latest.position, latest.voice, latest.player].filter(Boolean).join(" · ");
    continueLink.href = latest.href;
  }

  function readEpisodeCache(data) {
    for (const [key, saved] of Object.entries(data)) {
      if (!key.startsWith(cachePrefix) || !Number.isFinite(saved?.checkedAt)) continue;
      const id = key.slice(cachePrefix.length);
      const validCount = count => count === null || (Number.isInteger(count) && count >= 0);
      if (!validCount(saved.released) || !validCount(saved.total) ||
          (saved.nextAt !== null && (!Number.isSafeInteger(saved.nextAt) || saved.nextAt < 0))) continue;
      if ((episodeData.get(id)?.checkedAt ?? 0) <= saved.checkedAt) episodeData.set(id, saved);
    }
  }

  async function fetchEpisodes(id, checkedAt) {
    for (const origin of [oldSiteOrigin, oldSiteMirrorOrigin]) {
      try {
        const response = await fetch(`${origin}/catalog/item/${id}`, {
          credentials: "omit", redirect: "error", cache: "no-cache", signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) continue;
        const page = document.createElement("template");
        page.innerHTML = await response.text();
        const data = parseEpisodes(page.content);
        if (data) return { ...data, checkedAt };
      } catch (_) {
        // Якщо картка недоступна, спробуємо дзеркало.
      }
    }
    return null;
  }

  async function refreshEpisodes() {
    if (refreshingEpisodes) return;
    refreshingEpisodes = true;
    try {
      while (document.visibilityState !== "hidden") {
        const now = Date.now();
        const batch = [];
        for (const record of records) {
          if (record.status !== "watching") continue;
          const title = identity(record.url);
          if (!title || now - (episodeAttempts.get(title.id) ?? 0) < episodeRetryDelay) continue;
          const cached = episodeData.get(title.id);
          const justAired = cached?.nextAt > cached?.checkedAt && cached.nextAt <= now;
          if (cached && !justAired && now - cached.checkedAt < episodeCacheAge) continue;
          episodeAttempts.set(title.id, now);
          batch.push(title.id);
          if (batch.length === 3) break;
        }
        if (!batch.length) break;
        const fetched = await Promise.all(batch.map(id => fetchEpisodes(id, now)));
        const updates = {};
        for (const [index, data] of fetched.entries()) {
          const id = batch[index];
          if (!data || (episodeData.get(id)?.checkedAt ?? 0) > data.checkedAt) continue;
          episodeData.set(id, data);
          updates[cachePrefix + id] = data;
        }
        if (Object.keys(updates).length) {
          renderList();
          await chrome.storage.local.set(updates).catch(() => {});
        }
      }
    } finally {
      refreshingEpisodes = false;
    }
  }

  async function load() {
    const revision = ++loadRevision;
    try {
      const data = await chrome.storage.local.get(null);
      if (revision !== loadRevision) return;
      records = entries(data).filter(record => record && !record.deleted && typeof record.title === "string")
        .sort((first, second) => (second.updated || 0) - (first.updated || 0));
      progressByTitle = readProgress(data);
      readEpisodeCache(data);
      renderList();
      renderContinue();
      refreshEpisodes().catch(() => {});
    } catch (_) {
      if (revision === loadRevision) results.textContent = "Не вдалося завантажити список. Оновіть сторінку.";
    }
  }

  search.addEventListener("input", renderList);
  statusFilter.addEventListener("change", renderList);
  ratingFilter.addEventListener("change", renderList);
  newEpisodesOnly.addEventListener("change", renderList);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") {
      renderList();
      refreshEpisodes().catch(() => {});
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.keys(changes).some(key =>
      [prefix, progressPrefix, cachePrefix].some(start => key.startsWith(start)))) {
      load();
    }
  });
  load();
})();
