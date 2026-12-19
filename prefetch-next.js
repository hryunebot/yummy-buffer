(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;

  const START_RESERVE = 30;
  const STOP_RESERVE = 12;
  const PROBE_TIMEOUT = 25000;
  const STARTUP_TIMEOUT = 45000;
  // A slow HLS fetch can run for 90 s after up to 16 s of retry backoff.
  const SLOW_PROBE_TIMEOUT = 125000;
  const SLOW_STARTUP_TIMEOUT = 150000;
  const MAX_FRAGMENT_RETRIES = 4;
  const TARGET_SECONDS = 20;
  const EXTENDED_TARGET = 600;
  const EXTENDED_RESERVE = 90;
  const NETWORK_IDLE_MS = 8000;
  const PREVIEW_IDLE_MS = 1200;
  const PAUSE_GRACE_MS = 12000;
  const RETRY_DELAYS = [4000, 8000];
  const kodikHost = /^(?:[a-z0-9-]+\.)*(?:kodik\.info|kodik\.biz|kodikplayer\.com)$/i;
  const labels = {
    waiting: "чекаю запасу поточної серії",
    offline: "чекаю на з’єднання",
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
    "cache-full": "кеш заповнений. Збільште ліміт у меню Yummy Buffer або закрийте інші вкладки плеєра",
    "episode-limit": "досягнуто ліміту кешу для наступної серії",
    capacity: "досягнуто ліміту кешу",
    quota: "браузеру бракує місця для відеокешу",
    storage: "браузер не зміг відкрити або записати відеокеш",
    "unsupported-loader": "цей режим плеєра не підтримує кешування",
    network: "не вдалося завантажити фрагмент відео",
    blocked: "браузер призупинив запуск фонового плеєра",
    "media-error": "фоновий плеєр повідомив про помилку відео",
    opening: "фоновий плеєр Kodik не відповів",
    starting: "Kodik не почав завантажувати відео вчасно",
    fragment: "перші фрагменти відео не вдалося зберегти вчасно",
    offset: "Kodik почав завантаження із середини серії",
  };

  let enabled = false;
  const depth = value => Number.isInteger(value) && value >= 1 && value <= 5 ? value : 1;
  let prefetchCount = 1;
  let stage = 0;
  let available = 0;
  const completed = [];
  let slowNetwork = true;
  const offline = () => globalThis.navigator?.onLine === false;
  let needPlaybackUpdate = offline();
  let previewNeedsReport = false;
  let compact = false;
  let following = [];
  const indicators = new Map();
  let player = null;
  let candidate = null;
  let playback = null;
  let probe = null;
  let ready = false;
  let extended = false;
  let full = false;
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
    if (playback?.diskState === "failed" && candidate && player) {
      player.contentWindow.postMessage({ type: "yummy-buffer:retry-disk", episode: candidate.episode }, candidate.origin);
      return;
    }
    failures = 0;
    failureReason = "";
    neededCacheBytes = 0;
    retryOnPause = true;
    refresh();
  });

  function clock(seconds, duration = target) {
    const tenths = duration < 10 ? Math.floor(seconds * 10) % 10 : 0;
    return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0") +
      (tenths ? "," + tenths : "");
  }

  // The catalogue is a checked snapshot of this player, independent of
  // which episode happens to be playing. A reply from an old iframe or
  // selection must never mark another title as ready.
  let ticket;
  let catalog = new Map();
  function inspectQueue() {
    if (!enabled || !player?.contentWindow || !candidate || ticket) return;
    ticket=crypto.randomUUID();
    player.contentWindow.postMessage({type:"yb:inspect",episode:candidate.episode,token:ticket},candidate.origin);
  }

  function receiveInventory(message) {
    if (!ticket || message.token!==ticket || !Array.isArray(message.results) || message.results.length>16) return;
    const fresh=new Map();
    for(const row of message.results) {
      if(!Number.isSafeInteger(row?.n) || row.n<1 || row.n===candidate.episode ||
          typeof row.id!=="string" || !/^[a-f0-9]{64}$/.test(row.id) ||
          !Number.isFinite(row.duration) || !Number.isFinite(row.seconds) ||
          row.seconds<=0 || row.seconds>row.duration) continue;
      fresh.set(row.n,{id:row.id,seconds:row.seconds,duration:row.duration,
        complete:row.complete===true && row.seconds===row.duration});
    }
    catalog=fresh;
    const hole=completed.findIndex((item,i)=>{
      const checked=catalog.get(candidate.episode+1+i);
      return !checked?.complete || checked.id!==item.id;
    });
    if (hole>=0) {
      clearStage();
      completed.length=hole;
      stage=hole;
      full=extended=true;
      target=0;
      pinCompleted();
    }
    refresh();
  }

  function restorePrefix() {
    // Only skip probes for a consecutive, verified prefix. Later episodes
    // may stay visible while the first incomplete episode is repaired.
    const start=completed.length;
    while(completed.length<available) {
      const item=catalog.get(candidate.episode+completed.length+1);
      if (!item?.complete || completed.some(saved=>saved.id===item.id)) break;
      completed.push({id:item.id,seconds:item.seconds});
    }
    if (completed.length>start) {
      clearStage();
      full=extended=true;
      stage=-1;
      pinCompleted();
    }
  }

  // Each verified episode owns a full bar. Only the current probe owns a
  // moving one. Reconcile by DOM node because the site can replace the strip.
  function restoreButton(button, item) {
    if (button.title === item.tooltip) {
      if (item.title === null) button.removeAttribute("title");
      else button.title = item.title;
    }
    if (item.position !== undefined && button.style.position === "relative") {
      button.style.position = item.position;
    }
  }

  function paintNextButtons(text) {
    const wanted = new Map();
    if (enabled && candidate && catalog.size) {
      const strip=document.querySelector("#video.active .Yqy0 > .Y56k.pQCG")?.parentElement;
      for (const button of strip?.querySelectorAll(":scope > .Y56k")||[]) {
        const n=Number(button.textContent.trim());
        const item=catalog.get(n);
        if (!item || button.disabled || button.hidden || button.getAttribute("aria-disabled")==="true") continue;
        const label=item.complete?"серія повністю в кеші":"частково в кеші";
        wanted.set(button,{fraction:item.seconds/item.duration,
          label:`Серія ${n} · ${label} · ${clock(item.seconds,item.duration)} / ${clock(item.duration,item.duration)}`});
      }
    }
    if (text && enabled && candidate?.next) {
      for (const [index, item] of completed.entries()) {
        const button = following[index];
        if (!button) continue;
        const number = candidate.episode + index + 1;
        const duration = clock(item.seconds, item.seconds);
        wanted.set(button, { fraction: 1,
          label: `Серія ${number} · серія повністю в кеші · ${duration} / ${duration}` });
      }
      const current = following[stage];
      if (current && (!wanted.has(current) || seconds>0 || ready)) {
        wanted.set(current,{fraction:target ? Math.min(seconds/target,1):0,label:text});
      }
    }

    // A DOM clone includes our decorations but has a different identity.
    // Restore the site's own tooltip before adopting its new buttons.
    for (const bar of document.querySelectorAll("#video .Y56k > [data-yb-next-bar]")) {
      const button = bar.parentElement;
      if (indicators.get(button)?.bar === bar) continue;
      const original = [...indicators.values()].find(item => item.tooltip === button.title);
      if (original && !indicators.has(button)) restoreButton(button, original);
      bar.remove();
    }
    for (const [button, item] of indicators) {
      if (wanted.has(button) && item.bar.parentNode === button && item.fill.parentNode === item.bar) continue;
      item.bar.remove();
      restoreButton(button, item);
      indicators.delete(button);
    }
    for (const [button, {fraction, label}] of wanted) {
      let item = indicators.get(button);
      if (!item) {
        const bar = document.createElement("i");
        bar.setAttribute("aria-hidden", "true");
        bar.setAttribute("data-yb-next-bar", "");
        bar.style.cssText = "position:absolute;inset:auto 4px 3px;height:3px;border-radius:2px;pointer-events:none;background:#fff3;overflow:hidden";
        const fill = document.createElement("i");
        fill.style.cssText = "display:block;height:100%;background:#57dcac;transform-origin:left;transition:transform .2s";
        bar.append(fill);
        item = { title: button.getAttribute("title"), bar, fill };
        if (getComputedStyle(button).position === "static") {
          item.position = button.style.position;
          button.style.position = "relative";
        }
        indicators.set(button, item);
        button.append(bar);
      } else if (button.title !== item.tooltip) {
        item.title = button.getAttribute("title");
      }
      item.fill.style.transform = "scaleX(" + fraction + ")";
      const tooltip = [item.title, label].filter(Boolean).join("\n");
      if (button.title !== tooltip) button.title = tooltip;
      item.tooltip = tooltip;
    }
  }

  function publish(state) {
    const data = document.documentElement.dataset;
    const queued = enabled && candidate?.next && state !== "disk" ? candidate.episode + 1 + stage : 0;
    data.ybNextEpisode = queued ? String(queued) : "";
    data.ybNextCompleted = String(completed.length);
    data.ybNextState = state;
    document.documentElement.dataset.ybNextSeconds = String(Math.floor(seconds));
    const selectors = document.querySelector("#video .selectors");
    if (selectors && selectors.nextElementSibling !== status) selectors.after(status);
    const exhausted = failures > RETRY_DELAYS.length;
    const problem = (state === "failed" || (exhausted && state === "partial")) && failureLabels[failureReason];
    const label = problem || (full && state === "ready" ? "серія повністю в кеші" :
      extended && state === "loading" ? "завантажую наступну серію" :
      full && state === "partial" ? "завантаження призупинено" : labels[state]);
    status.hidden = !label || (compact && !exhausted);
    document.documentElement.dataset.ybNextPhase = phase;
    const showProgress = seconds > 0 && ["partial", "loading", "ready", "offline"].includes(state);
    const detail = showProgress ? ` · ${clock(seconds)} / ${clock(target)}`
      : state === "loading" && phases[phase] ? ` (${phases[phase]})` : "";
    const index = full && available > 1 ? " · " + (stage + 1) + "/" + available : "";
    const name = queued ? "Серія " + queued + index : "Наступна серія";
    const text = label ? name + " · " + label + detail : "";
    if (state === "disk") {
      const { diskSeconds, diskTarget, diskState, diskReason } = playback;
      const failed = diskState === "failed";
      const title = failed ? failureLabels[diskReason] || "запис у кеш зупинено" :
        diskState === "ready" ? "серія повністю в кеші" :
        diskState === "loading" ? "зберігаю серію на диск" : "чекаю запасу відео";
      const progress = diskSeconds > 0 ? " · " + clock(diskSeconds) + " / " + clock(diskTarget) : "";
      const message = "Поточна серія · " + title + progress;
      if (description.textContent !== message) description.textContent = message;
      retryButton.hidden = !failed;
      status.hidden = compact && !failed;
      paintNextButtons("");
      return;
    }
    if (description.textContent !== text) description.textContent = text;
    paintNextButtons(text);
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
    // Follow only consecutive choices in the active episode strip. Never
    // manufacture missing episodes or continue into a second season strip.
    const following = [];
    const start = buttons.indexOf(selected);
    for (let n = 1; n <= prefetchCount; n++) {
      const button = buttons[start + n];
      if (!button || button.parentElement !== selected.parentElement || button.disabled || button.hidden ||
          button.getAttribute("aria-disabled") === "true" || button.classList.contains("pQCG") ||
          button.textContent.trim() !== String(episode + n)) break;
      following.push(button);
    }
    if (!following.length) {
      return { state: "last", candidate: { source: current.href, origin: current.origin, episode }, player: activeFrame };
    }

    const next = new URL(current);
    next.searchParams.set("episode", String(episode + 1));
    next.searchParams.delete("skip_button");
    next.searchParams.set("start_from", "0");
    next.searchParams.delete("hide_resume_button");
    next.hash = "yummy-buffer-next";
    const choices = [...(document.querySelectorAll?.('#video .selectors [role="combobox"]') || [])]
      .map(input => input.parentElement?.previousElementSibling?.textContent?.trim() || "");
    return { candidate: { source: current.href, origin: current.origin, episode, next: next.href,
      choices: JSON.stringify(choices) }, player: activeFrame, following };
  }

  function stopProbe() {
    if (!probe) return;
    clearTimeout(probe.timeout);
    probe.frame.remove();
    probe = null;
  }

  function clearStage() {
    stopProbe();
    clearTimeout(retryTimer);
    retryTimer = null;
    ready = false;
    extended = false;
    full = false;
    completeEpisode = false;
    failures = 0;
    failureReason = "";
    neededCacheBytes = 0;
    retryOnPause = false;
    seconds = 0;
    target = TARGET_SECONDS;
    phase = "";
  }

  function pinCompleted() {
    if (!candidate || !player?.contentWindow) return;
    player.contentWindow.postMessage?.({ type: "yb:keep", ids: completed.map(item => item.id) }, candidate.origin);
  }

  function resetNext() {
    clearStage();
    stage = 0;
    if (completed.length) {
      completed.length = 0;
      pinCompleted();
    }
  }

  function chooseStage() {
    if (completed.length > available) {
      completed.length = available;
      pinCompleted();
    }
    // A reduction may leave the requested last episode already cached.
    const index = Math.min(completed.length, available - 1);
    if (index === stage) return;
    clearStage();
    stage = index;
    full = extended = true;
    target = completed[index]?.seconds || 0;
    if (target > 0) {
      ready = completeEpisode = true;
      seconds = target;
    }
  }

  function resetPreparation() {
    ticket=undefined;
    catalog.clear();
    resetNext();
    lastEdge = null;
    edgeChangedAt = 0;
    hasPlayed = false;
    pausedAt = null;
  }

  function armProbeTimeout() {
    const idle = slowNetwork ? SLOW_PROBE_TIMEOUT : PROBE_TIMEOUT;
    const startup = slowNetwork ? SLOW_STARTUP_TIMEOUT : STARTUP_TIMEOUT;
    let deadline = probe.activityAt + idle;
    if (!probe.observed && !probe.attempt) deadline = Math.min(deadline, probe.started + startup);
    clearTimeout(probe.timeout);
    probe.timeout = setTimeout(failProbe, Math.max(0, deadline - Date.now()));
  }

  function setSlowNetwork(value) {
    slowNetwork = value !== false;
    if (probe) armProbeTimeout();
  }

  function failProbe(reason, requiredBytes) {
    // The network event can arrive just after the request fails.
    if (offline() && (!reason || reason === "network" || reason === "media-error")) {
      stopProbe();
      needPlaybackUpdate = true;
      refresh();
      return;
    }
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
    // Let size-capped players see the same viewport as the visible episode.
    if (player.clientWidth > 0 && player.clientHeight > 0) {
      frame.style.width = player.clientWidth + "px";
      frame.style.height = player.clientHeight + "px";
    }
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("allow", "autoplay");
    const referrerPolicy = player.getAttribute("referrerpolicy");
    if (referrerPolicy) frame.setAttribute("referrerpolicy", referrerPolicy);
    const url = new URL(candidate.next);
    if (full) {
      url.searchParams.set("episode", String(candidate.episode + 1 + stage));
      url.hash = "yummy-buffer-next-full";
    }
    else if (extended) url.hash = "yummy-buffer-next-extended";
    frame.src = url.href;
    phase = "";
    const now = Date.now();
    probe = {
      frame, origin: candidate.origin, observed: 0, phases: new Set(), started: now,
      activityAt: now, attempt: 0, timeout: null,
    };
    armProbeTimeout();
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
      if (!probe.phases.has(event.data.phase) && probe.observed === 0 && !probe.attempt) {
        probe.phases.add(event.data.phase);
        probe.activityAt = Date.now();
        armProbeTimeout();
      }
      publish("loading");
      return;
    }
    const { type, status: state, seconds: loaded, targetSeconds } = event.data ?? {};
    if (type !== "yummy-buffer:next-status" || !Number.isFinite(loaded) || loaded < 0 ||
        !["ready", "loading", "partial", "failed"].includes(state)) return;
    const expected = candidate.episode + 1 + stage;
    if (full && event.data.episode != null && event.data.episode !== expected) return;
    const limit = full ? Infinity : extended ? EXTENDED_TARGET : TARGET_SECONDS;
    if (Number.isFinite(targetSeconds) && targetSeconds > 0 && targetSeconds <= limit) target = targetSeconds;
    // A new full probe rechecks the exact playlist on disk, including any evictions.
    seconds = Math.min(target, full ? loaded : Math.max(seconds, loaded));
    if (state === "loading") {
      // Accept each retry at most once for the current coverage. A stalled
      // frame sending the same heartbeat must eventually time out.
      const { reason, attempt } = event.data;
      const progressed = loaded > probe.observed;
      if (progressed) {
        probe.observed = loaded;
        probe.attempt = 0;
      }
      const retry = slowNetwork && loaded === probe.observed && reason === "retry-network" &&
        Number.isInteger(attempt) && attempt > probe.attempt && attempt <= MAX_FRAGMENT_RETRIES;
      if (retry) probe.attempt = attempt;
      if (progressed || retry) {
        probe.activityAt = Date.now();
        armProbeTimeout();
      }
      publish(state);
    } else if (state === "ready" && loaded > 0 && loaded + 0.05 >= target &&
        (!full || (target > 0 && event.data.completeEpisode === true))) {
      stopProbe();
      retryOnPause = false;
      failureReason = "";
      ready = true;
      completeEpisode = event.data.completeEpisode === true || target < TARGET_SECONDS;
      seconds = target;
      const { diskId, episode } = event.data;
      // A ready episode without a reliable cache identity may be displayed,
      // but a farther download must never evict that nearer episode.
      if (full && episode === expected && typeof diskId === "string" && /^[0-9a-f]{64}$/.test(diskId) &&
          !completed.some(item => item.id === diskId)) {
        completed.push({ id: diskId, seconds: target });
        pinCompleted();
      }
      refresh();
    } else failProbe(event.data.reason, event.data.requiredBytes);
  }, true);

  function refresh() {
    const page = readPage();
    available = page.following?.length || 0;
    following = page.following || [];
    if (player !== page.player || candidate?.source !== page.candidate?.source ||
        candidate?.choices !== page.candidate?.choices || candidate?.next !== page.candidate?.next) {
      resetPreparation();
      player = page.player;
      candidate = page.candidate;
      playback = null;
    }
    if (playback?.diskState && (playback.diskState !== "ready" || !enabled || !candidate?.next)) {
      stopProbe();
      publish("disk");
      return;
    }
    if (!enabled || !candidate?.next) {
      stopProbe();
      publish(enabled ? page.state : "off");
      return;
    }
    if (playback?.diskState === "ready" && !full) {
      resetNext();
      full = true;
      extended = true;
      target = 0;
    }
    if (full) { restorePrefix(); chooseStage(); }
    const remaining = Number.isFinite(playback?.duration) && Number.isFinite(playback?.time)
      ? Math.max(0, playback.duration - playback.time) : Infinity;
    const reserve = playback?.ahead || 0;
    const playing = playback?.confirmed && playback.playing && !playback.seeking && !playback.ended;
    const settledPause = (hasPlayed || full) && pausedAt !== null && Date.now() - pausedAt >= PAUSE_GRACE_MS;
    // Once the whole episode is on disk, reading it into the player also moves the buffer edge.
    const idle = document.visibilityState === "visible" && playback?.confirmed && !playback.seeking && !playback.ended &&
      (playing || settledPause) && playback.networkBusy === false && playback.networkIdleMs >= NETWORK_IDLE_MS &&
      (full || Date.now() - edgeChangedAt >= NETWORK_IDLE_MS);
    const disconnected = offline();
    if (disconnected) needPlaybackUpdate = true;
    // A paused player with the complete current episode on disk can have a
    // lower memory cap than EXTENDED_RESERVE. Keep the usual playback guard.
    const pausedOnDisk = full && settledPause && !playing && reserve >= STOP_RESERVE;
    const canExtend = !needPlaybackUpdate && idle && reserve >= 1 &&
      (pausedOnDisk || reserve + 1 >= Math.min(EXTENDED_RESERVE, remaining));
    const pausedWithReserve = !playing && hasPlayed && playback?.confirmed && !playback.seeking &&
      !playback.ended && document.visibilityState === "visible" && playback.networkBusy === false &&
      reserve >= 1 && reserve + 1 >= Math.min(EXTENDED_RESERVE, remaining);
    // A short preview also shares the connection with foreground playback.
    // Older players can omit network telemetry, so apply the quiet interval
    // only to measured idle time. A real request always takes priority.
    const previewAllowed = !slowNetwork || (!previewNeedsReport && document.visibilityState === "visible" &&
      playback?.networkBusy !== true && (playback?.networkBusy !== false ||
        !Number.isFinite(playback.networkIdleMs) || playback.networkIdleMs >= PREVIEW_IDLE_MS));
    const canPrepare = !needPlaybackUpdate && previewAllowed &&
      (playing || (pausedWithReserve && (retryOnPause || canExtend)));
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
    if (probe) {
      publish("loading");
      return;
    }
    if (disconnected && failures <= RETRY_DELAYS.length) {
      publish("offline");
      return;
    }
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
    if (event.data.type === "yb:inventory") return receiveInventory(event.data);
    if (event.data.type === "yb:cleared" && ticket && event.data.token === ticket) {
      resetPreparation();
      playback=null;
      needPlaybackUpdate=true;
      refresh();
      return;
    }
    if (event.data.type === "yummy-buffer:cache-released" && failureReason === "cache-full") {
      failures = 0; failureReason = ""; neededCacheBytes = 0; retryOnPause = true; refresh(); return;
    }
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
    if (playback?.diskRevision !== event.data.diskRevision ||
        (full && event.data.diskState !== "ready")) resetNext();
    playback = event.data;
    if (playback.diskState) inspectQueue();
    previewNeedsReport = document.visibilityState !== "visible";
    if (!offline() && playback.confirmed && !playback.seeking && !playback.ended && playback.networkBusy !== true) {
      needPlaybackUpdate = false;
    }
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
  window.addEventListener("offline", () => {
    // A suspended probe consumes no retry. Ignore pre-disconnect playback
    // reports until the current player confirms that playback is still safe.
    needPlaybackUpdate = true;
    stopProbe();
    refresh();
  });
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", () => {
    previewNeedsReport = true;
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
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "class", "disabled", "aria-disabled"] });
  ybApi.storage.local.get({ prefetchNext: true, prefetchCount: 1, compactMode: false, slowNetwork: true }).then(settings => {
    const { prefetchNext, compactMode } = settings;
    setSlowNetwork(settings.slowNetwork);
    prefetchCount = depth(settings.prefetchCount);
    enabled = prefetchNext !== false;
    compact = compactMode === true;
    refresh();
  });
  ybApi.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.prefetchNext && !changes.prefetchCount && !changes.compactMode && !changes.slowNetwork)) return;
    if (changes.prefetchCount) prefetchCount = depth(changes.prefetchCount.newValue);
    if (changes.slowNetwork) setSlowNetwork(changes.slowNetwork.newValue);
    if (changes.prefetchNext) enabled = changes.prefetchNext.newValue !== false;
    if (changes.compactMode) compact = changes.compactMode.newValue === true;
    if (!enabled) resetPreparation();
    refresh();
  });
  window.addEventListener("pagehide", () => {
    catalog.clear();
    paintNextButtons("");
    following = [];
    resetPreparation();
    playback = null;
  });
})();
