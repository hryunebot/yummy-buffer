(() => {
  "use strict";

  const cachePrefix = "anime:episodes:";
  const rowLabels = new Map([
    ["вышло серий", "released"], ["вийшло серій", "released"], ["вийшло епізодів", "released"],
    ["количество серий", "total"], ["кількість серій", "total"], ["кількість епізодів", "total"],
    ["статус", "status"],
    ["следующий эпизод", "next"], ["наступний епізод", "next"], ["наступна серія", "next"],
  ]);
  const completed = new Set(["вышел", "вийшов", "вийшло", "завершено", "завершений"]);
  const normalized = text => text.trim().replace(/\s+/g, " ").replace(/\s*:$/, "").toLocaleLowerCase("uk");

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
    if (released === null && completed.has(textOf("status")) && /^\d{1,5}$/.test(planned)) {
      released = total = Number(planned);
    }
    if (total !== null && total < released) total = null;

    // Ямі публікує час ефіру в Японії, а не час появи перекладу.
    const time = fields.get("next")?.querySelector("local-time[data-time], time-counter[data-time]")?.getAttribute("data-time");
    const nextAt = /^\d{10}$/.test(time ?? "") ? Number(time) * 1000 : null;
    return released !== null || nextAt !== null ? { released, total, nextAt } : null;
  }

  globalThis.YummyAnimeEpisodes = Object.freeze({ cachePrefix, parse });
})();
