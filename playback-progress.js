(() => {
  "use strict";

  const title = globalThis.YummyAnimeList.identity(location.href);
  if (!title) return;
  const key = "anime:progress:" + title.id;
  const page = new URL(location.href);
  const resumeRequested = page.searchParams.get("ybResume") === "1";
  const episodeSelector = "#video .Yqy0 > .Y56k";
  let pending;
  let restoring = resumeRequested;
  let attempt = 0;
  let bookmark;
  let recoveryPanel;
  let responseTimer;
  let lastWrite;
  let lastPlayback;
  let externalBinding;
  const cvhFrames = new WeakMap();

  function cvhSession(frame, url) {
    let session = cvhFrames.get(frame);
    if (!session) {
      session = { href: url.href, loaded: true };
      cvhFrames.set(frame, session);
      frame.addEventListener("load", () => {
        const current = cvhFrames.get(frame);
        if (current.href === frame.src && current.loaded && !current.sawLoad) current.sawLoad = true;
        else cvhFrames.set(frame, { href: frame.src, loaded: true, sawLoad: true });
      });
    } else if (session.href !== url.href) {
      session = { href: url.href, loaded: false };
      cvhFrames.set(frame, session);
    }
    return session;
  }

  function episodeNumber(node) {
    const label = node?.textContent.trim();
    return /^\d+$/.test(label || "") ? Number(label) : 0;
  }

  function selectionLabel(node) {
    return node?.textContent.trim()
      .replace(/^(Озвучка|Плеер|Плеєр)(?:\s*:\s*|\s+)/i, "")
      .replace(/\s*\(\d+\s*(?:эп|еп)\.\)\s*$/i, "") || "";
  }

  function currentSelection() {
    const inputs = document.querySelectorAll('#video .selectors [role="combobox"]');
    return {
      voice: selectionLabel(inputs[0]?.parentElement?.previousElementSibling),
      player: selectionLabel(inputs[1]?.parentElement?.previousElementSibling),
      episode: episodeNumber(document.querySelector(episodeSelector + ".pQCG")),
    };
  }

  function waitFor(read) {
    const value = read();
    if (value) return Promise.resolve(value);
    return new Promise(resolve => {
      function finish(result) {
        observer.disconnect();
        clearTimeout(timer);
        resolve(result);
      }
      const observer = new MutationObserver(() => {
        const result = read();
        if (result) finish(result);
      });
      const timer = setTimeout(() => finish(null), 4000);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true,
        attributeFilter: ["aria-expanded", "class", "src"] });
    });
  }

  async function choose(index, value, revision) {
    if (!value) return true;
    const field = index === 0 ? "voice" : "player";
    if (currentSelection()[field] === value) return true;
    const input = document.querySelectorAll('#video .selectors [role="combobox"]')[index];
    const control = input?.closest('[class*="-control"]');
    if (!control || !input.id.endsWith("-input")) return false;
    const prefix = input.id.slice(0, -"-input".length);
    if (input.getAttribute("aria-expanded") !== "true") {
      control.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    }
    const menu = document.getElementById(prefix + "-listbox") ||
      await waitFor(() => document.getElementById(prefix + "-listbox"));
    if (revision !== attempt) return false;
    const option = menu && [...menu.querySelectorAll('[role="option"], [id]')]
      .find(node => node.id.startsWith(prefix + "-option-") && selectionLabel(node) === value);
    if (!option) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return false;
    }
    option.click();
    return Boolean(await waitFor(() => currentSelection()[field] === value));
  }

  function activePlayer() {
    const frame = document.querySelector('#video iframe[title="Видео"], #video iframe[title="Відео"]') ||
      document.querySelector('#video iframe:not([aria-hidden="true"]):only-of-type');
    const url = URL.parse(frame?.src);
    if (url?.protocol !== "https:" || !frame.contentWindow) return null;
    const selection = currentSelection();
    if (/(^|\.)kodik(?:player\.com|\.info|\.biz)$/.test(url.hostname)) {
      if (/^(Alloha|CVH)$/i.test(selection.player)) return null;
      externalBinding = null;
      return { frame, url };
    }
    const provider = globalThis.YummyPlayers?.externalProvider(url);
    const cvh = provider === "CVH" ? cvhSession(frame, url) : null;
    if (!provider || selection.player.toLowerCase() !== provider.toLowerCase() || !selection.episode) return null;
    const hasFrameEpisode = url.searchParams.has("episode");
    if (hasFrameEpisode && Number(url.searchParams.get("episode")) !== selection.episode) return null;
    if (externalBinding) {
      const sameMedia = externalBinding.frame === frame.contentWindow && externalBinding.href === url.href;
      const sameSelection = externalBinding.episode === selection.episode && externalBinding.voice === selection.voice &&
        externalBinding.player === selection.player;
      if (sameMedia && !sameSelection) return null;
      // On a reused window, an opaque new URL can arrive before its new selector.
      // A matching episode parameter or a replacement window identifies a legitimate reload.
      if (!sameMedia && sameSelection && !hasFrameEpisode && externalBinding.frame === frame.contentWindow) return null;
    }
    externalBinding = { ...selection, frame: frame.contentWindow, href: url.href };
    return { frame, url, provider, cvh };
  }

  function matchesTarget(player) {
    if (!pending || !player) return false;
    const selection = currentSelection();
    const frameEpisode = player.provider ? 0 : Number(player.url.searchParams.get("episode"));
    return selection.episode === pending.episode && (!frameEpisode || frameEpisode === pending.episode) &&
      (!pending.voice || selection.voice === pending.voice) && (!pending.player || selection.player === pending.player);
  }

  function seekWhenReady(player) {
    if (!matchesTarget(player)) return;
    pending.frame = player.frame.contentWindow;
    pending.origin = player.url.origin;
    pending.frameUrl = player.provider ? player.url.href : undefined;
    if (player.cvh && player.cvh.transport !== "bridge") {
      const session = player.cvh;
      if (session.transport !== "native" || !session.duration ||
          pending.nativeSession === session || pending.time >= session.duration) return;
      pending.nativeSession = session;
      pending.frame.postMessage({ method: "seek", seconds: pending.time }, pending.origin);
      return;
    }
    pending.frame.postMessage({ type: "yummy-buffer:resume", requestId: pending.requestId,
      episode: pending.episode, time: pending.time,
      ...(pending.frameUrl && { frameUrl: pending.frameUrl }) }, pending.origin);
  }

  function stopAttempt() {
    if (responseTimer !== undefined) window.clearTimeout(responseTimer);
    responseTimer = undefined;
    if (pending?.frame && !pending.nativeSession) {
      pending.frame.postMessage({ type: "yummy-buffer:cancel-resume", requestId: pending.requestId,
        ...(pending.frameUrl && { frameUrl: pending.frameUrl }) }, pending.origin);
    }
    pending = null;
    return ++attempt;
  }

  function finishResume() {
    pending = null;
    stopAttempt();
    restoring = false;
    recoveryPanel?.remove();
    recoveryPanel = null;
    const current = new URL(location.href);
    if (!current.searchParams.has("ybResume")) return;
    current.searchParams.delete("ybResume");
    history.replaceState(history.state, "", current.href);
  }

  function saveProgress(selection, time, throttle = false) {
    const now = Date.now();
    if (lastWrite?.episode === selection.episode && lastWrite.voice === selection.voice &&
        lastWrite.player === selection.player && (lastWrite.time === time ||
          (throttle && now - lastWrite.updated < 5000))) return;
    lastWrite = {
      id: title.id, url: title.url, title: document.querySelector("h1")?.textContent.trim() || title.id,
      ...selection, time, origin: location.origin, updated: now,
    };
    try {
      chrome.storage.local.set({ [key]: lastWrite }).catch(() => {});
    } catch (_) {
      // An already open tab can outlive the context of a reloaded extension.
    }
  }

  function rememberAdvance() {
    const player = activePlayer();
    if (player?.provider || restoring || pending || !lastPlayback?.ending || Date.now() - lastPlayback.at > 10000) return;
    const next = lastPlayback.episode + 1;
    if (!player || player.url.origin !== lastPlayback.origin || player.url.pathname !== lastPlayback.path ||
        Number(player.url.searchParams.get("episode")) !== next) return;
    const selection = currentSelection();
    if (selection.episode !== next || selection.voice !== lastPlayback.voice ||
        selection.player !== lastPlayback.player) return;
    lastPlayback = null;
    saveProgress(selection, 0);
  }

  function showRecovery(message) {
    if (!recoveryPanel?.isConnected) {
      recoveryPanel = document.createElement("section");
      recoveryPanel.id = "yb-resume-recovery";
      const shadow = recoveryPanel.attachShadow({ mode: "open" });
      shadow.innerHTML = `
        <style>
          :host { display:block; margin:10px 0; }
          div { padding:12px; border:1px solid #888; border-radius:6px; background:#292929; color:#fff;
            font:14px/1.45 system-ui,sans-serif; }
          p { margin:0 0 8px; }
          button { font:inherit; margin:2px 6px 2px 0; padding:4px 9px; cursor:pointer; }
        </style>
        <div><p role="status"></p>
          <button type="button" id="retry">Відновити з обраною озвучкою</button>
          <button type="button" id="restart">Почати поточну серію з 0:00</button>
        </div>`;
      shadow.querySelector("#retry").addEventListener("click", () => restore("selected"));
      shadow.querySelector("#restart").addEventListener("click", () => restore("restart"));
      const anchor = document.querySelector("#video");
      if (anchor) (anchor.closest(".tabs-block") || anchor).before(recoveryPanel);
      else document.body.prepend(recoveryPanel);
    }
    const time = Math.floor(bookmark?.time || 0);
    const detail = bookmark
      ? ` Закладка: серія ${bookmark.episode}, ${Math.floor(time / 60)}:${String(time % 60).padStart(2, "0")}.` : "";
    recoveryPanel.shadowRoot.querySelector("p").textContent = message + detail;
  }

  async function restore(mode = "saved") {
    const revision = stopAttempt();
    try {
      const stored = bookmark || (await chrome.storage.local.get(key))[key];
      if (revision !== attempt) return;
      if (!stored || !Number.isInteger(stored.episode) || stored.episode < 1 ||
          !Number.isFinite(stored.time) || stored.time < 0) {
        finishResume();
        return;
      }
      bookmark = stored;
      if (!await waitFor(() => currentSelection().episode > 0)) throw new Error();
      if (revision !== attempt) return;
      if (mode === "saved" && !await choose(0, stored.voice, revision)) throw new Error();
      if (revision !== attempt) return;
      if (mode === "saved" && !await choose(1, stored.player, revision)) throw new Error();
      if (revision !== attempt) return;
      const episode = mode === "restart" ? currentSelection().episode : stored.episode;
      if (currentSelection().episode !== episode) {
        const button = await waitFor(() => [...document.querySelectorAll(episodeSelector)]
          .find(node => episodeNumber(node) === episode));
        if (!button) throw new Error();
        if (revision !== attempt) return;
        button.click();
        if (!await waitFor(() => currentSelection().episode === episode)) throw new Error();
      }
      if (revision !== attempt) return;
      pending = { ...currentSelection(), requestId: revision, episode, time: mode === "restart" ? 0 : stored.time };
      seekWhenReady(activePlayer());
      if (revision === attempt) {
        responseTimer = document.defaultView?.setTimeout(() => {
          if (revision === attempt) showRecovery("Очікуємо на відповідь плеєра. Можна обрати іншу озвучку або плеєр.");
        }, 8000);
      }
    } catch (_) {
      if (revision === attempt) showRecovery("Не вдалося відновити позицію. Оберіть доступну озвучку та плеєр.");
    }
  }

  window.addEventListener("click", event => {
    if (!event.isTrusted || !event.target.closest?.(`${episodeSelector}, #video .selectors`)) return;
    lastPlayback = null;
    if (restoring) {
      stopAttempt();
      showRecovery("Оберіть озвучку та плеєр, потім натисніть кнопку відновлення.");
    }
  }, true);

  function handlePlayback(player, message) {
    if (restoring) {
      seekWhenReady(player);
      return;
    }
    if (document.visibilityState !== "visible" || message.seeking ||
        !Number.isFinite(message.time) || !Number.isFinite(message.duration) ||
        message.time < 1 || message.time > message.duration + 1) return;
    const selection = currentSelection();
    if (!selection.episode || (!player.provider && message.episode && message.episode !== selection.episode)) return;

    const now = Date.now();
    const wasPlaying = lastPlayback?.episode === selection.episode && lastPlayback.voice === selection.voice &&
      lastPlayback.player === selection.player && lastPlayback.href === player.url.href && now - lastPlayback.at < 2000;
    if (message.playing) {
      const ending = /\[ending\](\d+(?:\.\d+)?)-/i.exec(player.url.searchParams.get("skip_button") || "");
      const endingStart = Number(ending?.[1]);
      lastPlayback = {
        ...selection, at: now, origin: player.url.origin, path: player.url.pathname, href: player.url.href,
        ending: message.time >= endingStart - 1 || message.duration - message.time <= 30,
      };
    }
    if (!message.playing && !wasPlaying && !message.ended) return;
    const next = selection.episode + 1;
    const advance = message.ended && [...document.querySelectorAll(episodeSelector)]
      .some(node => episodeNumber(node) === next);
    const episode = advance ? next : selection.episode;
    const time = advance ? 0 : Math.floor(message.time);
    saveProgress({ ...selection, episode }, time, message.playing);
  }

  function cvhEvent(player, message) {
    const session = player.cvh;
    if (!session?.loaded || session.transport === "bridge") return;
    let ended = false;
    if (message.key === "player_time_update" || message.key === "player_duration_update") {
      const value = typeof message.value === "string" && message.value.trim() ? Number(message.value) : message.value;
      if (!Number.isFinite(value) || value <= 0) return;
      if (message.key === "player_duration_update") session.duration = value;
      else session.time = value;
    } else if (message.key === "player_play") session.playing = true;
    else if (message.key === "player_pause") session.playing = false;
    else if (message.key === "player_video_started") {
      session.time = undefined;
      session.playing = true;
    } else if (message.key === "player_video_ended") {
      session.playing = false;
      ended = true;
    } else return;
    session.transport = "native";

    if (restoring) {
      if (pending?.nativeSession === session && message.key === "player_time_update" && matchesTarget(player)) {
        // CVH suppresses timestamps below 1 s. For a restart wait for playback near the start.
        const reached = pending.time === 0
          ? session.playing && session.time >= 1 && session.time <= Math.min(2, session.duration / 2)
          : Math.abs(session.time - pending.time) <= Math.min(1, pending.time / 3, session.duration / 10);
        if (reached && session.time <= session.duration) {
          saveProgress(currentSelection(), pending.time);
          finishResume();
          return;
        }
      }
      seekWhenReady(player);
      return;
    }
    if (message.key !== "player_duration_update" && message.key !== "player_video_started") {
      handlePlayback(player, { time: ended ? session.duration : session.time, duration: session.duration,
        playing: Boolean(session.playing), ended });
    }
  }

  window.addEventListener("message", event => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    const bridge = ["yummy-buffer:playback", "yummy-buffer:resumed"].includes(message.type);
    if (!bridge && (typeof message.key !== "string" || !message.key.startsWith("player_"))) return;
    const player = activePlayer();
    if (!player || event.origin !== player.url.origin || event.source !== player.frame.contentWindow) return;
    if (!bridge) {
      cvhEvent(player, message);
      return;
    }
    if (player.provider && (message.provider !== player.provider || message.frameUrl !== player.url.href)) return;
    if (player.cvh) {
      if (player.cvh.transport === "native") return;
      player.cvh.transport = "bridge";
    }
    if (message.type === "yummy-buffer:resumed") {
      if (pending?.frame === event.source && pending.requestId === message.requestId &&
          pending.time === message.time && matchesTarget(player)) {
        saveProgress(currentSelection(), pending.time);
        finishResume();
      }
    } else handlePlayback(player, message);
  });

  // Kodik can switch frames when skipping the ending before the old video reports ended.
  const videoTabs = document.querySelector("#video");
  if (videoTabs) activePlayer();
  if (videoTabs) new MutationObserver(rememberAdvance).observe(videoTabs, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["src", "class"],
  });

  if (resumeRequested) restore();
})();
