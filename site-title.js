(() => {
  "use strict";
  const list = globalThis.YummyAnimeList;
  const title = list.identity(location.href);
  if (!title?.site || window !== window.top) return;
  const key = "anime:progress:" + title.id;
  const prefs = {prefetchNext:true,cacheFullEpisode:true,compactMode:false};
  const status = document.createElement("div");
  status.id = "yb-series-state";
  status.style.cssText = "font:13px/1.5 system-ui;padding:6px 10px;background:#25272a;color:#e6eaed;text-align:left";
  const note = document.createElement("span");
  const retry = document.createElement("button");
  retry.textContent = "Повторити";
  retry.type = "button";
  retry.style.cssText = "margin-left:10px;padding:2px 7px;border:1px solid;border-radius:4px;cursor:pointer";
  status.append(note,retry);
  const selector = {tv:".inner-page__player",tube:".playlist-container",hub:'iframe[src^="https://fenixplay.xyz/embed/"]',vost:"#kinoplayer"}[title.site];
  const current = () => list.identity(location.href)?.id === title.id;
  function show(text, failed=false) {
    const block = document.querySelector(selector);
    if (!block || !current()) { status.remove(); return; }
    const anchor = title.site === "hub" ? block.parentElement.parentElement : block;
    if (status.previousElementSibling !== anchor) anchor.after(status);
    status.style.setProperty("display",!text || prefs.compactMode && !failed?"none":"block","important");
    if (note.textContent !== text) note.textContent = text;
    retry.hidden = !failed;
    retry.style.setProperty("display",failed?"inline-block":"none","important");
    status.hidden = !text || prefs.compactMode && !failed;
  }
  function active() {
    const block = document.querySelector(selector);
    if (!current()) return;
    if(title.site==="vost") {
      const frame=document.querySelector('iframe[src*="frame5.php"]');
      const url=URL.parse(frame?.src);
      if(frame?.contentWindow && url?.origin===location.origin && url.pathname==="/frame5.php")return {frame,url};
      return;
    }
    if(!block)return;
    const frames = block.localName === "iframe" ? [block] : [...block.querySelectorAll("iframe")];
    for (let frame of frames) {
      if (!frame.getClientRects().length || frame.clientWidth < 100) continue;
      if (title.site === "tv" && frame.contentDocument) frame = frame.contentDocument.querySelector("iframe");
      const url = URL.parse(frame?.src);
      if (!frame?.contentWindow || url?.protocol !== "https:") continue;
      if (title.site === "tv" && url.hostname !== "ceramet.net" && !/(^|\.)kodik(?:player\.com|\.biz|\.info)$/.test(url.hostname)) continue;
      if (title.site === "vost" && (url.origin !== location.origin || url.pathname !== "/frame5.php")) continue;
      if (title.site === "tube" && !["ashdi.vip","fenixplay.xyz"].includes(url.hostname)) continue;
      return {frame,url};
    }
  }
  const episodeNumber = el => parseInt(el?.textContent?.trim(),10);
  const tubeEpisodes = () => [...document.querySelectorAll(".playlists-videos li.pl-vis[data-file]")];
  function pageEpisode() {
    if (title.site === "tube") return episodeNumber(tubeEpisodes().find(x=>x.classList.contains("active")));
    if (title.site === "vost") return episodeNumber(document.querySelector(".epizode.active"));
    return 0;
  }
  let lastSave = 0, lastTime, pending, probe, failedKey, doneKey, lastSource, nextText = "", lastUpdate = 0;
  function stop() {
    if (probe) { clearTimeout(probe.timer); probe.frame.remove(); probe = null; }
    nextText = "";
  }
  let reason="",room;
  function fail(code) {
    reason=({network:"Помилка мережі",storage:"Помилка запису",quota:"Недостатньо місця","cache-full":"Кеш заповнений","unsupported-loader":"Формат не підтримується",voice:"Інша озвучка"})[code] || "Плеєр не відповів";
    failedKey = probe?.key;
    stop();
    show("Плеєр не підготував наступну серію",true);
  }
  retry.onclick = () => {
    failedKey = null;
    const a = active();
    a?.frame.contentWindow.postMessage({type:"yb:retry"},a.url.origin);
  };
  function nextFor(a,data,n) {
    const url = new URL(a.url);
    if (data.player === "Ashdi") {
      const episodes = tubeEpisodes();
      const idx = episodes.findIndex(el => el.classList.contains("active") && el.dataset.file === url.href);
      const sibling = episodes[idx+1];
      const next = URL.parse(sibling?.dataset.file);
      if (idx < 0 || episodeNumber(sibling) !== n+1 || next?.origin !== url.origin || !/^\/vod\/\d+$/.test(next.pathname)) return;
      return next;
    }
    if (data.next && title.site === "tv" && ["Kodik","YummyAnime"].includes(data.player)) return url;
  }
  function prepare(a,data,n,source) {
    const next = nextFor(a,data,n);
    if (!next || !prefs.cacheFullEpisode || !prefs.prefetchNext) { stop(); return ""; }
    if (doneKey === source) return "Серія "+(n+1)+" на диску";
    if (failedKey === source) return "Серія "+(n+1)+" · "+reason;
    if (!data.ready || document.hidden) {stop();return "";}
    if (!probe) {
      next.hash = "yb-next-"+(data.season||0)+"-"+(n+1);
      const frame = document.createElement("iframe");
      frame.tabIndex = -1;
      frame.setAttribute("aria-hidden","true");
      if(data.player==="Kodik"){ next.searchParams.set("start_from","0"); next.searchParams.set("hide_resume_button","true"); }
      frame.setAttribute("allow","autoplay");
      frame.setAttribute("sandbox","allow-scripts allow-same-origin");
      frame.style.cssText="position:fixed;left:-10000px;top:0;width:640px;height:360px;border:0;pointer-events:none";
      // Kodik reloads /serial/ on a selection and strips the fragment.
      frame.name = next.hash.slice(1);
      frame.src = next.href;
      probe = {frame,key:source,origin:next.origin,timer:setTimeout(fail,35000),last:-1,voice:data.voice};
      document.body.append(frame);
    }
    return "Готується серія "+(n+1)+nextText;
  }
  function restorePage(saved) {
    if (!current() || !saved || list.identity(saved.url)?.id !== title.id) return;
    pending = {...saved,until:Date.now()+60000};
    let tries = 0;
    const timer = setInterval(() => {
      if (!pending || ++tries > 30 || !current()) return clearInterval(timer);
      if (title.site === "tv") {
        const tab = document.querySelectorAll(".inner-page__player .tabs-block__select > span")[saved.player==="Kodik"?1:0];
        if (!tab || !active()) return;
        if (saved.player==="Kodik" && /kodik/i.test(tab.textContent)) tab.click();
      } else if (title.site === "hub") {
        const trigger=[...document.querySelectorAll("button[aria-haspopup]")].find(x=>/^\d+ серія$/i.test(x.innerText.trim()));
        if(!trigger)return;
        if(episodeNumber(trigger)!==saved.episode){
          if(trigger.getAttribute("aria-expanded")!=="true")trigger.click();
          const target=[...document.querySelectorAll('button,[role="option"]')].find(el=>el!==trigger && el.innerText.trim()===saved.episode+" серія");
          if(!target)return;
          target.click();
        }
      } else if (title.site === "tube" || title.site === "vost") {
        const nodes = title.site === "tube" ? tubeEpisodes() : [...document.querySelectorAll(".epizode")];
        const choice = nodes.find(x=>episodeNumber(x)===saved.episode);
        if (!choice) return;
        if (pageEpisode()!==saved.episode) choice.click();
      }
      clearInterval(timer);
    },350);
  }
  chrome.storage.local.get({...prefs,[key]:null}).then(data=>{
    for (const k of Object.keys(prefs)) prefs[k]=data[k];
    if (new URL(location.href).searchParams.get("ybResume")==="1") restorePage(data[key]);
  });
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area!=="local")return;
    for(const k of Object.keys(prefs))if(changes[k])prefs[k]=changes[k].newValue;
    if (!prefs.prefetchNext || !prefs.cacheFullEpisode) stop();
  });
  window.addEventListener("message",event=>{
    const data = event.data;
    if (probe && event.source === probe.frame.contentWindow && event.origin === probe.origin) {
      if (data?.type !== "yb:stage") return;
      if (data.state==="failed" || data.state==="unsupported" || (data.voice && probe.voice && data.voice!==probe.voice)) return fail(data.reason || (data.voice!==probe.voice ? "voice":""));
      if (data.state==="ready") { doneKey=probe.key;stop();return; }
      if (Number.isFinite(data.seconds) && data.seconds>probe.last) {
        probe.last=data.seconds;
        clearTimeout(probe.timer);
        probe.timer=setTimeout(fail,35000);
        nextText=" · "+Math.floor(data.seconds)+" с";
      }
      return;
    }
    if (data?.type !== "yb:watch" || !current()) return;
    const a=active();
    if (!a || a.frame.contentWindow!==event.source || event.origin!==a.url.origin) return;
    const reply = obj=>event.source.postMessage(obj,event.origin);
    const n=pageEpisode()||data.episode||1;
    if (!Number.isSafeInteger(n) || n<1 || n>100000 || typeof data.player!=="string") return;
    lastUpdate=Date.now();
    const source=[a.url.href,n,data.season,data.voice].join("|");
    if(lastSource!==source){stop();lastSource=source;lastTime=undefined;lastSave=0;doneKey=failedKey=null;}
    if (pending && Date.now()>pending.until) pending=null;
    if(pending && pending.player===data.player && (title.site==="tv" || n===pending.episode)) {
      reply({type:"yb:restore",episode:pending.episode,season:pending.season,voice:pending.voice,
        time:pending.time,duration:pending.duration});
      if (data.restored) pending=null;
    }
    if (!data.duration || !Number.isFinite(data.time) || !Number.isFinite(data.duration) || data.duration<45) return;
    if(room!==data.room && failedKey===source && reason==="Кеш заповнений")failedKey=null;
    room=data.room;
    const next=prepare(a,data,n,source);
    const fields=[data.disk,next].filter(Boolean);
    show(fields.join(" · "),data.failed || failedKey===source);
    if (pending || data.seeking || !data.started || data.time<1 || data.time>data.duration || data.time===lastTime ||
        (Date.now()-lastSave<4000 && !data.paused && !data.ended)) return;
    lastTime=data.time; lastSave=Date.now();
    const record={title:(document.querySelector("h1")?.textContent.trim()||document.title).slice(0,180),
      url:title.url,origin:location.origin,episode:n,season:data.season,voice:data.voice,player:data.player,
      time:data.ended?0:data.time,duration:data.duration,updated:Date.now()};
    chrome.storage.local.set({[key]:record}).catch(()=>{});
  });
  document.addEventListener("keydown",e=>{
    if (e.altKey && e.code==="KeyZ" && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat &&
        !e.defaultPrevented && !e.target.closest?.("input,textarea,select,[contenteditable]")) {
      const a=active();
      if(a){e.preventDefault();a.frame.contentWindow.postMessage({type:"yb:undo"},a.url.origin);}
    }
  });
  setInterval(()=>{if(Date.now()-lastUpdate>3000 || !current()){stop();status.remove();}},1200);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)stop();});
  window.addEventListener("pagehide",stop);
})();
