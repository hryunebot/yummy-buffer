(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;

  const { entries, labels, prefix, destination, defaultServer, isWriteKey, scopeOf, readProgress } = globalThis.YummyAnimeList;
  const form = document.querySelector("#animeSync");
  const server = document.querySelector("#animeServer");
  const key = document.querySelector("#animeKey");
  const create = document.querySelector("#createAnimeSync");
  const verify = document.querySelector("#verifyAnimeSync");
  const transfer = document.querySelector("#transferAnimeSync");
  const copyReadKey = document.querySelector("#copyAnimeReadKey");
  const disable = document.querySelector("#disableAnimeSync");
  const deleteList = document.querySelector("#deleteAnimeSync");
  const syncState = document.querySelector("#syncState");
  const syncStatus = document.querySelector("#syncStatus");
  const animeStatus = document.querySelector("#animeStatus");
  const list = document.querySelector("#animeEntries");
  const copy = document.querySelector("#copyAnime");
  const buttons = [...form.querySelectorAll("button")];
  const backups = document.querySelector("#backups");
  const backupList = document.querySelector("#backupList");
  const restore = document.querySelector("#restoreBackup");
  const backupStatus = document.querySelector("#backupStatus");
  let settings;
  let readKey;
  let exportText = "";
  let busy = false;

  const errors = {
    invalid_key: "Потрібен дійсний ключ запису yl_w_…",
    no_key: "Сервер відхилив ключ запису.",
    wrong_list: "Ключ належить іншому списку. Підключіть його окремо.",
    permission: "Браузер не надав доступ до сервера.",
    network: "Не вдалося з’єднатися з сервером.",
    list_full: "Перевищено ліміт тайтлів у списку.",
    too_many_lists_from_you: "Досягнуто добового ліміту створення списків з вашої адреси.",
    too_many_lists_today: "Досягнуто добового ліміту створення списків на сервері.",
    too_many_writes_today: "Досягнуто добового ліміту правок. Решта записів залишилась у черзі.",
  };

  function updateButtons(blocked) {
    const connected = Boolean(scopeOf(settings));
    for (const button of buttons) button.disabled = busy;
    create.hidden = Boolean(settings) && !blocked;
    verify.hidden = !settings;
    disable.hidden = !settings;
    transfer.hidden = !connected || blocked;
    deleteList.hidden = !connected || blocked;
    copyReadKey.hidden = !readKey;
  }

  function renderRecent(data) {
    const latest = [...readProgress(data).values()].sort((a, b) => b.updated - a.updated).slice(0, 3);
    const links = latest.map(progress => {
      const link = document.createElement("a");
      link.href = progress.href;
      link.target = "_blank";
      link.rel = "noopener";
      link.title = [progress.title, progress.position, progress.voice, progress.player].filter(Boolean).join(" · ");
      const name = document.createElement("strong");
      name.textContent = progress.title;
      const position = document.createElement("span");
      position.textContent = progress.position;
      link.append(name, position);
      return link;
    });
    document.querySelector("#recentLinks").replaceChildren(...links);
    document.querySelector("#recent").hidden = !links.length;
  }

  async function readBackups() {
    const response = await ybApi.runtime.sendMessage({ type: "anime:backups" }).catch(() => null);
    const copies = response?.copies ?? [];
    backupList.hidden = restore.hidden = copies.length === 0;
    const formatter = new Intl.DateTimeFormat("uk-UA", { dateStyle: "short", timeStyle: "medium" });
    const options = copies.map(item => {
      const label = formatter.format(item.created) + " · тайтлів " + item.count + (item.current ? " · поточна" : "");
      const option = new Option(label, String(item.id));
      option.disabled = item.current;
      return option;
    });
    backupList.replaceChildren(...options);
    restore.hidden = !copies.some(item => !item.current);
    backupList.selectedIndex = restore.hidden ? 0 : options.findIndex(option => !option.disabled);
    if (!response?.ok) backupStatus.textContent = "Не вдалося відкрити резервні копії.";
    else if (!copies.length) backupStatus.textContent = "Копія з’явиться, коли у списку будуть тайтли.";
    else backupStatus.textContent = "";
  }
  backups.addEventListener("toggle", () => {
    if (backups.open) readBackups();
  });
  restore.addEventListener("click", async () => {
    const id = Number(backupList.value);
    const warning = scopeOf(settings) ? " Зміни пов’язаних тайтлів буде синхронізовано." : "";
    if (!id || !window.confirm("Відновити статуси й оцінки з вибраної копії?" + warning)) return;
    restore.disabled = true;
    try {
      const result = await ybApi.runtime.sendMessage({ type: "anime:restore", id, scope: scopeOf(settings) });
      if (!result?.ok) throw new Error();
      await readBackups();
      backupStatus.textContent = result.count ? "Відновлено тайтлів — " + result.count : "Список уже відповідає копії.";
    } catch (_) {
      backupStatus.textContent = "Не вдалося відновити список. Відкрийте копії ще раз.";
    } finally {
      restore.disabled = false;
    }
  });

  async function render({ resetAddress = false } = {}) {
    const data = await ybApi.storage.local.get(null);
    renderRecent(data);
    settings = data["anime:sync"];
    const scope = scopeOf(settings);
    const status = data["anime:sync-status"];
    const blocked = Boolean(settings && status?.session === settings.session && status.blocked);
    readKey = scope ? data["anime:read-key:" + scope] : undefined;
    if (resetAddress) server.value = settings?.origin ?? defaultServer;
    syncState.textContent = settings
      ? "Сервер: " + settings.origin + (blocked ? " · потрібен ключ запису" : "")
      : "Синхронізацію вимкнено. Список зберігається в браузері.";
    updateButtons(blocked);

    const records = entries(data).filter(record => !record.deleted)
      .sort((first, second) => second.updated - first.updated);
    const rows = [];
    const lines = [];
    for (const record of records) {
      const row = document.createElement("li");
      const url = globalThis.YummyAnimeList.identity(record.url)?.url;
      const link = document.createElement("a");
      if (url) link.href = url;
      link.textContent = record.title;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const rating = record.rating === null ? "" : " · " + record.rating + "/10";
      const description = labels[record.status] + rating;
      row.append(url ? link : record.title, " · " + description);
      rows.push(row);
      lines.push(record.title + " — " + description + (url ? " — " + url : ""));
    }
    list.replaceChildren(...rows);
    exportText = lines.join("\n");
    copy.disabled = !exportText;
    if (!exportText) animeStatus.textContent = "Додайте тайтл на його сторінці на Ямі.";
    else if (!animeStatus.dataset.copied) animeStatus.textContent = "";

    if (settings && status?.session === settings.session && status.error) {
      syncStatus.textContent = errors[status.error] ?? "Сервер тимчасово не приймає зміни.";
    } else if (scope) {
      const rejected = records.filter(record => {
        const ack = data["anime:ack:" + scope + ":" + record.id];
        return ack?.updated === record.updated && ack.error;
      });
      if (rejected.length) syncStatus.textContent = "Сервер відхилив записи: " +
        rejected.map(record => record.title + " (" + data["anime:ack:" + scope + ":" + record.id].error + ")").join(", ");
    }
  }

  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(exportText);
      animeStatus.dataset.copied = "true";
      animeStatus.textContent = "Список скопійовано.";
    } catch (_) {
      animeStatus.textContent = "Не вдалося скопіювати.";
    }
  });

  copyReadKey.addEventListener("click", async () => {
    if (!readKey) return;
    try {
      await navigator.clipboard.writeText(readKey);
      syncStatus.textContent = "Ключ читання скопійовано.";
    } catch (_) {
      syncStatus.textContent = "Не вдалося скопіювати ключ.";
    }
  });

  async function run(message, working, success, target) {
    if (busy) return;
    busy = true;
    for (const button of buttons) button.disabled = true;
    syncStatus.textContent = working;
    const previous = settings && destination(settings.origin);
    let result;
    try {
      if (target && !(await ybApi.permissions.request({ origins: [target.permission] }))) {
        result = { ok: false, error: "permission" };
      } else {
        result = await ybApi.runtime.sendMessage(message);
      }
      syncStatus.textContent = result?.ok ? success(result) : errors[result?.error] ?? "Не вдалося виконати дію.";
      if (result?.ok) {
        const disconnect = message.type === "anime:disable" || message.type === "anime:delete-list";
        if (previous && (disconnect || (target && previous.permission !== target.permission))) {
          const domains = (await ybApi.storage.local.get("yb3:domains"))?.["yb3:domains"];
          if (!Array.isArray(domains) || !domains.includes(new URL(previous.permission).hostname)) {
            await ybApi.permissions.remove({ origins: [previous.permission] });
          }
        }
        if (target) key.value = "";
      }
    } catch (_) {
      syncStatus.textContent = errors.network;
    } finally {
      busy = false;
      await render({ resetAddress: Boolean(result?.ok && target) }).catch(() => {});
    }
  }

  function selectedServer() {
    const target = destination(server.value.trim());
    if (!target) syncStatus.textContent = "Вкажіть HTTPS-адресу сервера без шляху.";
    return target;
  }

  create.addEventListener("click", () => {
    const target = selectedServer();
    if (target) {
      run({ type: "anime:create", origin: target.origin }, "Створюємо список…",
        () => "Список створено. Скопіюйте ключ читання або перенесіть записи з браузера.", target);
    }
  });

  form.addEventListener("submit", event => {
    event.preventDefault();
    const target = selectedServer();
    if (!target) return;
    const writeKey = key.value.trim();
    if (!isWriteKey(writeKey)) {
      syncStatus.textContent = errors.invalid_key;
      return;
    }
    run({ type: "anime:connect", origin: target.origin, key: writeKey }, "Перевіряємо ключ…",
      () => "Список підключено. Щоб додати записи з браузера, натисніть «Перенести мій список».", target);
  });

  verify.addEventListener("click", () =>
    run({ type: "anime:verify" }, "Перевіряємо ключ…",
      result => result.synced ? "Ключ працює. Список синхронізовано." : "Ключ працює. Синхронізацію не завершено."));

  transfer.addEventListener("click", () => {
    if (!settings?.list) return;
    run({ type: "anime:transfer", list: settings.list, session: settings.session }, "Переносимо локальний список…",
      result => result.synced ? "Чергу перенесення оброблено." : "Записи залишились у черзі для наступної спроби.");
  });

  disable.addEventListener("click", () =>
    run({ type: "anime:disable" }, "Вимикаємо синхронізацію…", () => "Синхронізацію вимкнено."));

  deleteList.addEventListener("click", () => {
    const selected = settings;
    if (!selected?.list || !window.confirm(
      "Видалити список із сервера? Обидва ключі перестануть працювати. Записи в цьому браузері залишаться."
    )) return;
    run({ type: "anime:delete-list", list: selected.list, session: selected.session },
      "Видаляємо список із сервера…", () => "Список видалено з сервера. Локальні записи залишились.");
  });

  render({ resetAddress: true }).catch(() => {});
  ybApi.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.keys(changes).some(key => key.startsWith("anime:progress:"))) {
      ybApi.storage.local.get(null).then(renderRecent).catch(() => {});
    }
    if (area === "local" && Object.keys(changes).some(changed =>
      changed.startsWith(prefix) || changed.startsWith("anime:ack:") ||
      changed === "anime:sync-status" || changed === "anime:sync")) {
      render().catch(() => {});
    }
  });
})();
