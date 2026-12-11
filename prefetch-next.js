(() => {
  "use strict";

  const START_RESERVE = 30;
  const STOP_RESERVE = 12;
  const PROBE_TIMEOUT = 25000;
  const STARTUP_TIMEOUT = 45000;
  const TARGET_SECONDS = 20;
  const EXTENDED_TARGET = 600;
  const EXTENDED_RESERVE = 90;
  const NETWORK_IDLE_MS = 8000;
  const PAUSE_GRACE_MS = 12000;
  const RETRY_DELAYS = [4000, 8000];
  const kodikHost = /^(?:[a-z0-9-]+\.)*(?:kodik\.info|kodik\.biz|kodikplayer\.com)$/i;
  const labels = {
    waiting: "чекаю запасу поточної серії",
    loading: "завантажую початок",
    partial: "початок підготовлено частково",
    retrying: "повторю підготовку",
    ready: "початок готовий",
    failed: "не вдалося підготувати початок",
    unsupported: "передзавантаження доступне для серій у Kodik",
  };
  const phases = {
    initialized: "плеєр відкрився",
    clicked: "плеєр запущено",
    retried: "плеєр запущено повторно",
    video: "відео знайдено",
    blocked: "браузер очікує натискання",
    "media-error": "помилка відео",
    fragment: "перший фрагмент запитано",
    offset: "очікую на перші секунди серії",
  };
  const failureLabels = {
    "cache-full": "кеш заповнений; очікуємо вільного місця",
    "episode-limit": "досягнуто ліміту кешу для наступної серії",
    capacity: "досягнуто ліміту кешу",
    quota: "браузеру бракує місця для відеокешу",
    storage: "браузер не зміг відкрити або записати відеокеш",
    "unsupported-loader": "цей режим плеєра не підтримує кешування",
    blocked: "браузер призупинив запуск фонового плеєра",
    "media-error": "фоновий плеєр повідомив про помилку відео",
    opening: "фоновий плеєр Kodik не відповів",
    starting: "Kodik не почав завантажувати відео вчасно",
    fragment: "перші фрагменти відео не вдалося зберегти вчасно",
    offset: "Kodik почав завантаження із середини серії",
  };

  let enabled = false;
  let player = null;
  let candidate = null;
  let playback = null;
  let probe = null;
  let ready = false;
  let extended = false;
  let completeEpisode = false;
  let lastEdge = null;
  let edgeChangedAt = 0;
  let hasPlayed = false;
  let pausedAt = null;
  let seconds = 0;
  let target = TARGET_SECONDS;
  let phase = "";
  let retryTimer = null;
  let failures = 0;
  let failureReason = "";
  let neededCacheBytes = 0;
  let retryOnPause = false;
  let scheduled = false;
  const probeWindows = new WeakSet();
  const status = document.createElement("p");
  status.style.cssText = "margin:0 0 9px;color:inherit;font-size:13px;opacity:.84";
  status.hidden = true;
  const description = document.createElement("span");
  const retryButton = document.createElement("button");
  retryButton.type = "button";
  retryButton.textContent = "Повторити";
  retryButton.style.cssText = "margin-inline-start:.5em;padding:2px 8px;border:1px solid currentColor;border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer";
  retryButton.hidden = true;
  status.append(description, retryButton);
  retryButton.addEventListener("click", () => {
    failures = 0;
    failureReason = "";
    neededCacheBytes = 0;
    retryOnPause = true;
    refresh();
  });

  function publish(state) {
    document.documentElement.dataset.ybNextState = state;
    document.documentElement.dataset.ybNextSeconds = String(Math.floor(seconds));
    const selectors = document.querySelector("#video .selectors");
    if (selectors && selectors.nextElementSibling !== status) selectors.after(status);
    const exhausted = failures > RETRY_DELAYS.length;
    const problem = (state === "failed" || (exhausted && state === "partial")) && failureLabels[failureReason];
    const label = problem || (extended && state === "loading" ? "завантажую наступну серію" : labels[state]);
    status.hidden = !label;
    document.documentElement.dataset.ybNextPhase = phase;
    const showProgress = seconds > 0 && ["partial", "loading", "ready"].includes(state);
    const preparedLabel = state === "ready" ? String(Math.round(target * 10) / 10) : String(Math.floor(seconds * 10) / 10);
    const detail = showProgress ? ` (${preparedLabel} з ${Math.round(target * 10) / 10} с)`
      : state === "loading" && phases[phase] ? ` (${phases[phase]})` : "";
    const text = label ? `Наступна серія · ${label}${detail}` : "";
    if (description.textContent !== text) description.textContent = text;
    retryButton.hidden = failures <= RETRY_DELAYS.length || (state !== "partial" && state !== "failed");
  }

  function readPage() {
    const video = document.getElementById("video");
    if (!video?.classList.contains("active")) return { state: "idle" };
    const activeFrame = video.querySelector('iframe[title="Видео"], iframe[title="Відео"]');
    if (!activeFrame) return { state: "idle" };
    const current = URL.parse(activeFrame.src);
    const episode = Number(current?.searchParams.get("episode"));
    if (current?.protocol !== "https:" || !kodikHost.test(current.hostname) ||
        !current.pathname.startsWith("/season/") || !Number.isSafeInteger(episode) || episode < 1) {
      return { state: "unsupported" };
    }
    const buttons = [...video.querySelectorAll(".Yqy0 > .Y56k")];
    const selected = buttons.find(button => button.classList.contains("pQCG"));
    if (!selected || Number(selected.textContent.trim()) !== episode) return { state: "idle" };
    const successor = buttons[buttons.indexOf(selected) + 1];
    if (!successor || Number(successor.textContent.trim()) !== episode + 1) return { state: "last" };

    const next = new URL(current);
    next.searchParams.set("episode", String(episode + 1));
    next.searchParams.delete("skip_button");
    next.searchParams.set("start_from", "0");
    next.searchParams.delete("hide_resume_button");
    next.hash = "yummy-buffer-next";
    return { candidate: { source: current.href, origin: current.origin, episode, next: next.href }, player: activeFrame };
  }

  function stopProbe() {
    if (!probe) return;
    clearTimeout(probe.timeout);
    probe.frame.remove();
    probe = null;
  }

  function resetPreparation() {
    stopProbe();
    clearTimeout(retryTimer);
    retryTimer = null;
    ready = false;
    extended = false;
    completeEpisode = false;
    lastEdge = null;
    edgeChangedAt = 0;
    hasPlayed = false;
    pausedAt = null;
    failures = 0;
    failureReason = "";
    neededCacheBytes = 0;
    retryOnPause = false;
    seconds = 0;
    target = TARGET_SECONDS;
    phase = "";
  }

  function failProbe(reason, requiredBytes) {
    neededCacheBytes = reason === "cache-full" && Number.isSafeInteger(requiredBytes) && requiredBytes > 0
      ? requiredBytes : 0;
    failureReason = Object.hasOwn(failureLabels, reason) ? reason :
      ["blocked", "media-error", "fragment", "offset"].includes(phase) ? phase : phase ? "starting" : "opening";
    stopProbe();
    retryOnPause = false;
    if (["capacity", "cache-full", "episode-limit", "quota", "unsupported-loader"].includes(reason)) {
      failures = RETRY_DELAYS.length;
    }
    const delay = RETRY_DELAYS[failures++];
    if (delay !== undefined) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        refresh();
      }, delay);
    }
    refresh();
  }

  function startProbe() {
    const frame = document.createElement("iframe");
    frame.title = "Передзавантаження наступної серії";
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:640px;height:360px;border:0;pointer-events:none";
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("allow", "autoplay");
    const referrerPolicy = player.getAttribute("referrerpolicy");
    if (referrerPolicy) frame.setAttribute("referrerpolicy", referrerPolicy);
    const url = new URL(candidate.next);
    if (extended) url.hash = "yummy-buffer-next-extended";
    frame.src = url.href;
    phase = "";
    probe = {
      frame, origin: candidate.origin, observed: 0, phases: new Set(), started: Date.now(),
      timeout: setTimeout(failProbe, PROBE_TIMEOUT),
    };
    document.body.append(frame);
    if (frame.contentWindow) probeWindows.add(frame.contentWindow);
    else {
      failProbe();
      return;
    }
    publish("loading");
  }

  window.addEventListener("message", event => {
    // Keep background playback events away from the site's active player handling.
    if (!probeWindows.has(event.source)) return;
    event.stopImmediatePropagation();
    if (event.source !== probe?.frame.contentWindow || event.origin !== probe.origin) return;
    if (event.data?.type === "yummy-buffer:probe-phase" && Object.hasOwn(phases, event.data.phase)) {
      if (!["fragment", "offset"].includes(phase) || event.data.phase === "offset") phase = event.data.phase;
      if (!probe.phases.has(event.data.phase) && probe.observed === 0) {
        probe.phases.add(event.data.phase);
        const remaining = STARTUP_TIMEOUT - (Date.now() - probe.started);
        clearTimeout(probe.timeout);
        probe.timeout = setTimeout(failProbe, Math.max(0, Math.min(PROBE_TIMEOUT, remaining)));
      }
      publish("loading");
      return;
    }
    const { type, status: state, seconds: loaded, targetSeconds } = event.data ?? {};
    if (type !== "yummy-buffer:next-status" || !Number.isFinite(loaded) || loaded < 0 ||
        !["ready", "loading", "partial", "failed"].includes(state)) return;
    const limit = extended ? EXTENDED_TARGET : TARGET_SECONDS;
    if (Number.isFinite(targetSeconds) && targetSeconds > 0 && targetSeconds <= limit) target = targetSeconds;
    seconds = Math.min(target, Math.max(seconds, loaded));
    if (state === "loading") {
      if (loaded > probe.observed) {
        probe.observed = loaded;
        clearTimeout(probe.timeout);
        probe.timeout = setTimeout(failProbe, PROBE_TIMEOUT);
      }
      publish(state);
    } else if (state === "ready" && loaded > 0 && loaded + 0.05 >= target) {
      stopProbe();
      retryOnPause = false;
      failureReason = "";
      ready = true;
      completeEpisode = event.data.completeEpisode === true || target < TARGET_SECONDS;
      seconds = target;
      refresh();
    } else failProbe(event.data.reason, event.data.requiredBytes);
  }, true);

  function refresh() {
    const page = readPage();
    if (player !== page.player || candidate?.source !== page.candidate?.source) {
      resetPreparation();
      player = page.player;
      candidate = page.candidate;
      playback = null;
    }
    if (!enabled || !candidate) {
      stopProbe();
      publish(enabled ? page.state : "off");
      return;
    }
    const remaining = Number.isFinite(playback?.duration) && Number.isFinite(playback?.time)
      ? Math.max(0, playback.duration - playback.time) : Infinity;
    const reserve = playback?.ahead || 0;
    const playing = playback?.confirmed && playback.playing && !playback.seeking && !playback.ended;
    const settledPause = hasPlayed && pausedAt !== null && Date.now() - pausedAt >= PAUSE_GRACE_MS;
    const idle = document.visibilityState === "visible" && playback?.confirmed && !playback.seeking && !playback.ended &&
      (playing || settledPause) && playback.networkBusy === false && playback.networkIdleMs >= NETWORK_IDLE_MS &&
      Date.now() - edgeChangedAt >= NETWORK_IDLE_MS;
    const canExtend = idle && reserve >= 1 && reserve + 1 >= Math.min(EXTENDED_RESERVE, remaining);
    const pausedWithReserve = !playing && hasPlayed && playback?.confirmed && !playback.seeking &&
      !playback.ended && document.visibilityState === "visible" && playback.networkBusy === false &&
      reserve >= 1 && reserve + 1 >= Math.min(EXTENDED_RESERVE, remaining);
    const canPrepare = playing || (pausedWithReserve && (retryOnPause || canExtend));
    if (ready) {
      if (extended || completeEpisode || !canExtend) {
        publish("ready");
        return;
      }
      extended = true;
      ready = false;
      failures = 0;
      target = EXTENDED_TARGET;
    }
    if (probe && (extended ? !canExtend : !canPrepare || reserve + 1 < Math.min(STOP_RESERVE, remaining))) {
      stopProbe();
    }
    if (probe) return;
    if (retryTimer !== null || failures > RETRY_DELAYS.length) {
      publish(seconds > 0 ? "partial" : retryTimer !== null ? "retrying" : "failed");
      return;
    }
    if (extended ? canExtend : canPrepare && reserve >= 1 && reserve + 1 >= Math.min(START_RESERVE, remaining)) {
      startProbe();
    } else publish(seconds > 0 ? "partial" : "waiting");
  }

  window.addEventListener("message", event => {
    // A WindowProxy can survive a same-origin iframe navigation. Verify the episode as well.
    if (!player || event.source !== player.contentWindow || event.origin !== candidate?.origin ||
        event.data?.episode !== candidate.episode) return;
    if (event.data.type === "yummy-buffer:cache-room") {
      if (failureReason === "cache-full" && neededCacheBytes > 0 &&
          Number.isSafeInteger(event.data.freeBytes) && event.data.freeBytes >= neededCacheBytes) {
        failures = 0;
        failureReason = "";
        neededCacheBytes = 0;
        refresh();
      }
      return;
    }
    if (event.data.type === "yummy-buffer:network-active") {
      if (playback) playback = { ...playback, networkBusy: true, networkIdleMs: 0 };
      edgeChangedAt = Date.now();
      refresh();
      return;
    }
    if (event.data.type !== "yummy-buffer:playback") return;
    playback = event.data;
    if (playback.playing) {
      hasPlayed = true;
      pausedAt = null;
    } else if (pausedAt === null) {
      pausedAt = Date.now();
    }
    const edge = playback.time + playback.ahead;
    if (lastEdge === null || !Number.isFinite(edge) || Math.abs(lastEdge - edge) > 0.5 ||
        playback.seeking) {
      lastEdge = edge;
      edgeChangedAt = Date.now();
    }
    refresh();
  });
  document.addEventListener("visibilitychange", () => {
    edgeChangedAt = Date.now();
    refresh();
  });
  new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      refresh();
    }, 50);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "class"] });
  chrome.storage.local.get({ prefetchNext: true }).then(({ prefetchNext }) => {
    enabled = prefetchNext !== false;
    refresh();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.prefetchNext) return;
    enabled = changes.prefetchNext.newValue !== false;
    if (!enabled) resetPreparation();
    refresh();
  });
  window.addEventListener("pagehide", () => {
    resetPreparation();
    playback = null;
  });
})();
