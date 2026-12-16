(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;

  const cachePrefix = "anime:episodes:";
  const rowLabels = new Map([
    ["вышло серий", "released"], ["вийшло серій", "released"], ["вийшло епізодів", "released"],
    ["количество серий", "total"], ["кількість серій", "total"], ["кількість епізодів", "total"],
    ["статус", "status"],
    ["следующий эпизод", "next"], ["наступний епізод", "next"], ["наступна серія", "next"],
  ]);
  const completed = new Set(["вышел", "вийшов", "вийшло", "завершено", "завершений"]);
  const normalized = text => text.trim().replace(/\s+/g, " ").replace(/\s*:$/, "").toLocaleLowerCase("uk");

  function posterUrl(value) {
    if (typeof value !== "string") return null;
    const url = URL.parse(value, "https://old.yummyani.me/");
    if (url?.origin !== "https://static.yani.tv" || url.username || url.password ||
        !url.pathname.startsWith("/posters/")) return null;
    return url.href;
  }

  function parse(document) {
    const fields = new Map();
    for (const row of document.querySelectorAll(".content-main-info > .categories-list")) {
      const label = row.querySelector(":scope > span");
      const value = row.querySelector(":scope > div");
      const key = label && rowLabels.get(normalized(label.textContent));
      if (key && value) fields.set(key, value);
    }

    const textOf = name => normalized(fields.get(name)?.textContent ?? "");
    const match = /^(\d{1,5})(?:\s*(?:из|із|з|\/)\s*(\d{1,5}|\?|—))?$/.exec(textOf("released"));
    const planned = textOf("total");
    let released = match ? Number(match[1]) : null;
    let total = match?.[2] && /^\d+$/.test(match[2]) ? Number(match[2]) : null;
    const complete = completed.has(textOf("status"));
    if (total === null && /^\d{1,5}$/.test(planned)) total = Number(planned);
    if (released === null && complete) released = total;
    if (total !== null && total < released) total = null;

    // Ямі публікує час ефіру в Японії, а не час появи перекладу.
    const time = fields.get("next")?.querySelector("local-time[data-time], time-counter[data-time]")?.getAttribute("data-time");
    const nextAt = !complete && /^\d{10}$/.test(time ?? "") ? Number(time) * 1000 : null;
    const poster = posterUrl(document.querySelector('meta[property="og:image"]')?.getAttribute("content")) ||
      posterUrl(document.querySelector(".poster-block img")?.getAttribute("src"));
    if (!fields.size && !poster) return null;
    return { released, total, nextAt, complete, poster };
  }

  function mergeCard(saved, card, checkedAt) {
    const released = card.released ?? saved?.released ?? null;
    const total = card.total ?? saved?.total ?? null;
    return {
      ...saved, ...card, checkedAt, released, total: total >= released ? total : null,
      poster: card.poster ?? posterUrl(saved?.poster),
      nextAt: card.nextAt ?? (!card.complete && saved?.nextAt > checkedAt ? saved.nextAt : null),
    };
  }

  globalThis.YummyAnimeEpisodes = Object.freeze({ cachePrefix, parse, posterUrl, mergeCard });

  // Seed the library from a visit, including titles first added on this page.
  const list = globalThis.YummyAnimeList;
  const title = list?.identity(location.href);
  if (!title) return;
  const key = cachePrefix + title.id;
  const titleKey = list.prefix + title.id;
  const checkedAt = Date.now();
  const card = parse(document);
  if (!card) return;
  async function saveCard() {
    const data = await ybApi.storage.local.get([key, titleKey]);
    const saved = data[key];
    if (!data[titleKey] || data[titleKey].deleted || saved?.checkedAt >= checkedAt) return;
    if (checkedAt - saved?.checkedAt < 300000 &&
        Object.keys(card).every(field => saved[field] === card[field])) return;
    await ybApi.storage.local.set({ [key]: mergeCard(saved, card, checkedAt) });
  }
  ybApi.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[titleKey]?.newValue && !changes[titleKey].newValue.deleted) {
      saveCard().catch(() => {});
    }
  });
  saveCard().catch(() => {});
})();
