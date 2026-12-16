(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;

  const { entries, identity, labels, prefix, oldSiteOrigin, oldSiteMirrorOrigin, readProgress } = globalThis.YummyAnimeList;
  const { cachePrefix, parse: parseEpisodes, posterUrl, mergeCard } = globalThis.YummyAnimeEpisodes;
  const progressPrefix = "anime:progress:";
  const updatesKey = "anime:today";
  const episodeCacheAge = 60 * 60 * 1000;
  const episodeRetryDelay = 5 * 60 * 1000;
  const timeZone = "Europe/Kyiv";
  const calendar = new Intl.DateTimeFormat("uk-UA", { timeZone });
  const updateTime = new Intl.DateTimeFormat("uk-UA", { timeZone, hour: "2-digit", minute: "2-digit" });
  const episodeDates = new Intl.DateTimeFormat("uk-UA", {
    timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
  const search = document.querySelector("#search");
  const statusFilter = document.querySelector("#statusFilter");
  const ratingFilter = document.querySelector("#ratingFilter");
  const sortOrder = document.querySelector("#sortOrder");
  const newEpisodesOnly = document.querySelector("#newEpisodesOnly");
  const results = document.querySelector("#results");
  const todaySection = document.querySelector("#todaySection");
  const todayTitles = document.querySelector("#todayTitles");
  const watchingSection = document.querySelector("#watchingSection");
  const watchingTitles = document.querySelector("#watchingTitles");
  const otherTitlesHeading = document.querySelector("#otherTitlesHeading");
  const titles = document.querySelector("#titles");
  const titleRow = document.querySelector("#titleRow");
  const continuePanel = document.querySelector("#continuePanel");
  const continuePoster = document.querySelector("#continuePoster");
  const continueTitle = document.querySelector("#continueTitle");
  const continueDetails = document.querySelector("#continueDetails");
  const continueLink = document.querySelector("#continueLink");
  let records = [];
  let progressByTitle = new Map();
  const episodeData = new Map();
  const episodeAttempts = new Map();
  const visibleCovers = new Set();
  const coverObserver = new IntersectionObserver(changes => {
    for (const change of changes) {
      const id = change.target.dataset.id;
      if (change.isIntersecting) visibleCovers.add(id);
      else visibleCovers.delete(id);
    }
    refreshEpisodes().catch(() => {});
  }, { rootMargin: "240px" });
  let todayUpdates = new Map();
  let lastUpdateCheck = 0;
  let lastRenderDate;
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

  function showPoster(image, value) {
    const url = posterUrl(value);
    if (url && image.src === url) return;
    image.hidden = true;
    if (!url) {
      image.removeAttribute("src");
      return;
    }
    image.hidden = false;
    image.style.opacity = "0";
    image.onload = () => { image.style.opacity = "1"; };
    image.onerror = () => { image.hidden = true; };
    image.src = url;
  }

  function positionText(progress, total) {
    if (!(total >= progress.episode)) return progress.position;
    return progress.position.replace(" · ", "/" + total + " · ");
  }

  function showProgress(row, progress, total) {
    const position = row.querySelector(".title-progress");
    position.textContent = positionText(progress, total);
    position.hidden = false;
    if (!(total >= progress.episode)) return;
    const bar = row.querySelector(".episode-progress");
    const fraction = Number.isFinite(progress.duration) && progress.duration > 0
      ? Math.min(1, progress.time / progress.duration) : 0;
    bar.max = total;
    bar.value = progress.episode - 1 + fraction;
    bar.setAttribute("aria-valuetext", position.textContent);
    bar.hidden = false;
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
    if (nextAt > Date.now() && !(total > 0 && total === released)) {
      const next = row.querySelector(".title-next");
      next.textContent = `Наступний ефір ${episodeDates.format(nextAt)}`;
      next.hidden = false;
    }
  }

  function renderList() {
    coverObserver.disconnect();
    visibleCovers.clear();
    const now = Date.now();
    lastRenderDate = calendar.format(now);
    const query = search.value.trim().toLocaleLowerCase("uk");
    const status = statusFilter.value;
    const rating = ratingFilter.value;
    const rows = [];
    const watchingRows = [];
    const todayRows = [];
    records.sort((a, b) => {
      if (sortOrder.value === "title") return a.title.localeCompare(b.title, "uk", { numeric: true });
      if (sortOrder.value === "viewed" && a.viewedAt !== b.viewedAt) return b.viewedAt - a.viewedAt;
      return (b.updated || 0) - (a.updated || 0);
    });
    for (const record of records) {
      if (query && !record.title.toLocaleLowerCase("uk").includes(query)) continue;
      if (status && record.status !== status) continue;
      const rated = validRating(record.rating);
      if (rating === "none" && rated) continue;
      if (rating && rating !== "none" && record.rating !== Number(rating)) continue;

      const watching = record.status === "watching";
      const title = record.identity;
      const progress = watching && title && progressByTitle.get(title.id);
      const episodes = title && episodeData.get(title.id);
      const release = title && todayUpdates.get(title.id);
      const today = (watching || record.status === "planned") && release && release.at <= now &&
        calendar.format(release.at) === lastRenderDate;
      const released = today ? Math.max(episodes?.released ?? 0, release.episode) : episodes?.released;
      const firstNewEpisode = progress && released >= progress.firstUnseen ? progress.firstUnseen : null;
      if (newEpisodesOnly.checked && !firstNewEpisode) continue;

      const row = titleRow.content.cloneNode(true);
      const cover = row.querySelector(".cover");
      cover.querySelector("span").textContent = Array.from(record.title.trim())[0]?.toLocaleUpperCase("uk") || "•";
      showPoster(cover.querySelector("img"), episodes?.poster);
      if (title && !watching && !episodes?.poster) {
        cover.dataset.id = title.id;
        coverObserver.observe(cover);
      }
      const link = row.querySelector(".title");
      if (title) link.href = title.url;
      link.textContent = record.title;
      const statusLabel = row.querySelector(".title-status");
      statusLabel.textContent = labels[record.status] ?? "";
      statusLabel.hidden = watching;
      row.querySelector(".title-rating").textContent = rated ? `${record.rating}/10` : "—";
      if (today) {
        const note = row.querySelector(".title-today");
        note.textContent = [updateTime.format(release.at), `Серія ${release.episode}`, release.voice]
          .filter(Boolean).join(" · ");
        note.hidden = false;
      }
      if (progress) {
        showProgress(row, progress, episodes?.total);
        const resume = row.querySelector(".title-resume");
        resume.href = progress.href;
        resume.setAttribute("aria-label", `Продовжити «${record.title}»`);
        resume.hidden = false;
      }
      if (watching && (episodes || today)) {
        const total = episodes?.total >= released ? episodes.total : null;
        showEpisodes(row, { released, total, nextAt: episodes?.nextAt }, firstNewEpisode);
      }
      if (today) todayRows.push(row);
      else if (watching) watchingRows.push(row);
      else rows.push(row);
    }
    todayTitles.replaceChildren(...todayRows);
    todaySection.hidden = !todayRows.length;
    watchingTitles.replaceChildren(...watchingRows);
    watchingSection.hidden = !watchingRows.length;
    otherTitlesHeading.hidden = (!watchingRows.length && !todayRows.length) || !rows.length;
    titles.replaceChildren(...rows);
    const visibleCount = todayRows.length + watchingRows.length + rows.length;
    if (!records.length) {
      results.textContent = "Додайте тайтл до списку на його сторінці в Ямі.";
    } else if (!visibleCount) {
      results.textContent = "За цими фільтрами нічого не знайдено.";
    } else {
      results.textContent = `Показано ${visibleCount} із ${records.length}`;
    }
  }

  function renderContinue() {
    let latest;
    for (const progress of progressByTitle.values()) {
      if (!latest || progress.updated > latest.updated) latest = progress;
    }
    continuePanel.hidden = !latest;
    if (!latest) return;
    const episodes = episodeData.get(latest.id);
    showPoster(continuePoster, episodes?.poster);
    continueTitle.textContent = latest.title;
    continueDetails.textContent = [positionText(latest, episodes?.total), latest.voice, latest.player].filter(Boolean).join(" · ");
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

  async function fetchPage(path, parse) {
    for (const origin of [oldSiteOrigin, oldSiteMirrorOrigin]) {
      try {
        const response = await fetch(origin + path, {
          credentials: "omit", redirect: "error", cache: "no-cache", signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) continue;
        const page = document.createElement("template");
        // Opera checks event attributes against extension CSP even in an inert template.
        const markup = (await response.text()).replace(/(\s)on[a-z]+\s*=/gi, "$1data-ignored-handler=");
        if (page.setHTML) page.setHTML(markup, { sanitizer: {} });
        else page.innerHTML = markup;
        const data = parse(page.content);
        if (data) return data;
      } catch (_) {
        // Якщо картка недоступна, спробуємо дзеркало.
      }
    }
    return null;
  }

  // The feed dates actual uploads. A scheduled broadcast alone is not a release on Yami.
  function readUpdates(page) {
    const rows = page.querySelectorAll(".one-video-update");
    if (!rows.length) return null;
    const updates = [];
    for (const row of rows) {
      const stamp = row.querySelector(".update-date")?.dataset.time;
      const href = row.querySelector("a[href]")?.getAttribute("href");
      const title = href && identity(URL.parse(href, oldSiteOrigin)?.href);
      const info = row.querySelector(".update-info");
      const number = /^(\d{1,5})(?:-\p{L}+)?$/u.exec(info?.querySelector("b")?.textContent.trim());
      if (!title || !/^\d{10}$/.test(stamp) || !number || Number(number[1]) === 0) continue;
      const voice = info.textContent.split(":").slice(1).join(":").trim().slice(0, 100);
      updates.push({ id: title.id, at: Number(stamp) * 1000, episode: Number(number[1]), voice });
    }
    return updates;
  }

  function combineUpdates(rows, now) {
    const today = calendar.format(now);
    const active = new Set(records.filter(record => ["watching", "planned"].includes(record.status))
      .map(record => record.identity?.id));
    const updates = new Map();
    for (const item of rows) {
      if (!active.has(item?.id) || !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > now ||
          calendar.format(item.at) !== today || !Number.isInteger(item.episode) || item.episode < 1) continue;
      const previous = updates.get(item.id);
      if (!previous || item.episode > previous.episode ||
          (item.episode === previous.episode && item.at > previous.at)) updates.set(item.id, item);
    }
    return updates;
  }

  async function refreshUpdates() {
    const now = Date.now();
    if (document.hidden || now - lastUpdateCheck < episodeRetryDelay ||
        !records.some(record => ["watching", "planned"].includes(record.status))) return;
    lastUpdateCheck = now;
    const rows = await fetchPage("/catalog/anime-updates", readUpdates);
    if (!rows || lastUpdateCheck !== now) return;
    todayUpdates = combineUpdates([...todayUpdates.values(), ...rows], Date.now());
    renderList();
    await ybApi.storage.local.set({ [updatesKey]: { checkedAt: now, rows: [...todayUpdates.values()] } });
  }

  async function refreshEpisodes() {
    if (refreshingEpisodes) return;
    refreshingEpisodes = true;
    try {
      while (document.visibilityState !== "hidden") {
        const now = Date.now();
        const batch = [];
        for (const record of records) {
          const title = record.identity;
          if (!title || title.site || now - (episodeAttempts.get(title.id) ?? 0) < episodeRetryDelay) continue;
          const cached = episodeData.get(title.id);
          if (record.status !== "watching" && (cached?.poster || !visibleCovers.has(title.id))) continue;
          const justAired = cached?.nextAt > cached?.checkedAt && cached.nextAt <= now;
          if (cached && "poster" in cached && !justAired && now - cached.checkedAt < episodeCacheAge) continue;
          episodeAttempts.set(title.id, now);
          batch.push(title.id);
          if (batch.length === 3) break;
        }
        if (!batch.length) break;
        const fetched = await Promise.all(batch.map(id => fetchPage("/catalog/item/" + id, parseEpisodes)));
        const updates = {};
        for (const [index, card] of fetched.entries()) {
          const id = batch[index];
          const saved = episodeData.get(id);
          if (!card || saved?.checkedAt > now) continue;
          const data = mergeCard(saved, card, now);
          episodeData.set(id, data);
          updates[cachePrefix + id] = data;
        }
        if (Object.keys(updates).length) {
          renderList();
          renderContinue();
          await ybApi.storage.local.set(updates).catch(() => {});
        }
      }
    } finally {
      refreshingEpisodes = false;
    }
  }

  function refresh() {
    if (document.hidden) return;
    if (lastRenderDate !== calendar.format(Date.now())) renderList();
    refreshUpdates().catch(() => {});
    refreshEpisodes().catch(() => {});
  }

  async function load() {
    const revision = ++loadRevision;
    try {
      const data = await ybApi.storage.local.get(null);
      if (revision !== loadRevision) return;
      records = entries(data).filter(record => record && !record.deleted && typeof record.title === "string")
        .map(record => {
          const title = identity(record.url);
          const progress = title && data[progressPrefix + title.id];
          const viewedAt = Number.isFinite(progress?.updated) && identity(progress.url)?.id === title.id
            ? progress.updated : 0;
          return { ...record, identity: title, viewedAt };
        });
      progressByTitle = readProgress(data);
      readEpisodeCache(data);
      const cached = data[updatesKey];
      if (Array.isArray(cached?.rows) && Number.isFinite(cached.checkedAt) && cached.checkedAt >= lastUpdateCheck) {
        todayUpdates = combineUpdates(cached.rows, Date.now());
        lastUpdateCheck = cached.checkedAt;
      }
      renderList();
      renderContinue();
      refresh();
    } catch (_) {
      if (revision === loadRevision) results.textContent = "Не вдалося завантажити список. Оновіть сторінку.";
    }
  }

  search.addEventListener("input", renderList);
  statusFilter.addEventListener("change", renderList);
  ratingFilter.addEventListener("change", renderList);
  sortOrder.addEventListener("change", renderList);
  newEpisodesOnly.addEventListener("change", renderList);
  document.addEventListener("visibilitychange", refresh);
  setInterval(refresh, 60000);
  ybApi.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.keys(changes).some(key =>
      key === updatesKey || [prefix, progressPrefix, cachePrefix].some(start => key.startsWith(start)))) {
      load();
    }
  });
  load();
})();
