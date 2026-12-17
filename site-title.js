(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const list = globalThis.YummyAnimeList;
  const title = list.identity(location.href);
  if (!title?.site || window !== window.top) return;
  const key = "anime:progress:" + title.id;
  const prefs = {slowNetwork:true,prefetchNext:true,prefetchCount:1,cacheFullEpisode:true,compactMode:false};
  const probeTimeout = () => prefs.slowNetwork ? 125000 : 35000;
  const status = document.createElement("div");
  status.id = "yb-series-state";
  status.style.cssText = "all:initial!important;position:fixed!important;z-index:2147483645!important;pointer-events:none!important;box-sizing:border-box!important;overflow:hidden!important;border-radius:7px!important;padding:5px 8px!important;background:rgba(15,18,25,.89)!important;color:#f3f5fa!important;font:12px/1.4 system-ui,sans-serif!important;";
  const note = document.createElement("span");
  note.style.cssText = "all:unset;display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none";
  const retry = document.createElement("button");
  retry.textContent = "Повторити";
  retry.type = "button";
  retry.style.cssText = "all:unset;pointer-events:auto!important;flex:none;margin-left:8px;padding:2px 6px;border:1px solid;border-radius:4px;cursor:pointer;color:#ffcf99";
  status.append(note,retry);
  const selector = {tv:".inner-page__player",tube:".playlist-container",hub:'iframe[src^="https://fenixplay.xyz/embed/"]',vost:"#kinoplayer"}[title.site];
  const current = () => list.identity(location.href)?.id === title.id;
  // Avoid inserting siblings into a site grid, tab list or framework subtree.
  // Only the explicitly requested retry action can take a pointer event.
  let layoutFrame = 0;
  function positionStatus() {
    layoutFrame = 0;
    if (!status.isConnected) return;
    const block = current() && document.querySelector(selector);
    if (!block) { status.remove(); return; }
    const frame = block.localName === "iframe" ? block :
      [...block.querySelectorAll("iframe")].find(el => el.clientWidth > 100 && el.getClientRects().length);
    if (!frame) { status.remove(); return; }
    const rect = frame.getBoundingClientRect();
    const narrow = rect.width < 600;
    const top = Math.round(rect.top + (narrow ? 48 : 10));
    const right = Math.max(0,innerWidth-rect.right)+8;
    const width = Math.min(rect.width - (narrow ? 16 : 235),innerWidth-right-8,470);
    const visible = width >= 140 && rect.right > 0 && top >= 0 && top+30 < Math.min(innerHeight,rect.bottom);
    for (const [k,v] of Object.entries({top:top+"px",right:right+"px","max-width":width+"px",display:visible?"flex":"none"})) {
      if (status.style.getPropertyValue(k)!==v) status.style.setProperty(k,v,"important");
    }
  }
  function scheduleLayout() {
    if (!layoutFrame && status.isConnected) layoutFrame=requestAnimationFrame(positionStatus);
  }
  window.addEventListener("scroll",scheduleLayout,{capture:true,passive:true});
  window.addEventListener("resize",scheduleLayout,{passive:true});
  function show(text, failed=false) {
    if (!text || !current() || (prefs.compactMode && !failed)) { status.remove(); return; }
    if (note.textContent !== text) note.textContent = text;
    retry.hidden = !failed;
    retry.style.setProperty("display",failed?"inline-block":"none","important");
    if (!status.isConnected) document.body.append(status);
    positionStatus();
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
  let lastSave = 0, lastTime, pending, probe, queue, lastUpdate = 0, prefsReady = false;
  const depth = () => !prefsReady || !prefs.prefetchNext || !prefs.cacheFullEpisode ? 0 :
    Number.isInteger(prefs.prefetchCount) && prefs.prefetchCount >= 1 && prefs.prefetchCount <= 5 ? prefs.prefetchCount : 1;
  function stop() {
    if (!probe) return;
    clearTimeout(probe.timer);
    probe.frame.remove();
    probe = null;
  }
  function keep() {
    if (!queue) return;
    const {a,done} = queue;
    a.frame.contentWindow?.postMessage({type:"yb:keep",ids:done.map(item=>item.id).filter(Boolean)},a.url.origin);
  }
  function reset() {
    stop();
    if (queue) { queue.done.length = 0; keep(); queue = null; }
    status.remove();
  }
  function stillCurrent() {
    if (!queue || Date.now()-lastUpdate > 3000) return false;
    const a=active();
    return a?.frame===queue.a.frame && a.url.href===queue.a.url.href &&
      (title.site!=="tube" || pageEpisode()===queue.n);
  }
  const reasons={network:"Помилка мережі",storage:"Помилка запису",quota:"Недостатньо місця",
    "cache-full":"Кеш заповнений","unsupported-loader":"Формат не підтримується",voice:"Інша озвучка",
    mismatch:"Інша серія або сезон",identity:"Не вдалося перевірити серію"};
  function fail(code) {
    if (!probe) return;
    queue.failed = {code, number:probe.number, href:probe.href};
    stop();
    render();
  }
  retry.onclick = () => {
    if (!stillCurrent()) return reset();
    queue.failed = null;
    queue.a.frame.contentWindow.postMessage({type:"yb:retry"},queue.a.url.origin);
  };
  // Keep a prefix of the exact options provided by the current player. Never
  // advance by editing a provider's path, or skip a gap in a playlist.
  function choices() {
    const {a,data,n}=queue;
    const limit=Math.min(depth(),100000-n);
    const urls=[];
    if (!limit || a.url.username || a.url.password || a.url.port) return urls;
    if (title.site==="tube" && data.player==="Ashdi" && a.url.hostname==="ashdi.vip") {
      const episodes=tubeEpisodes();
      const idx=episodes.findIndex(el=>el.classList.contains("active") && el.dataset.file===a.url.href);
      const first=episodes[idx];
      if (!first || episodeNumber(first)!==n) return urls;
      const seen=new Set([a.url.pathname]);
      for(let i=1;i<=limit;i++) {
        const el=episodes[idx+i], url=URL.parse(el?.dataset.file);
        if (!el || el.parentElement!==first.parentElement || episodeNumber(el)!==n+i ||
            el.matches(".disabled,[disabled],[aria-disabled=true]") ||
            el.dataset.season!==first.dataset.season || el.dataset.voice!==first.dataset.voice ||
            url?.origin!==a.url.origin || url.username || url.password || !/^\/vod\/\d+$/.test(url.pathname) ||
            seen.has(url.pathname)) break;
        seen.add(url.pathname);
        urls.push(url.href);
      }
    } else if (title.site==="tv" && data.next===true &&
        ((data.player==="YummyAnime" && a.url.hostname==="ceramet.net" && /^\/bil\/\d+\/?$/.test(a.url.pathname)) ||
         (data.player==="Kodik" && /(^|\.)kodik(?:player\.com|\.biz|\.info)$/.test(a.url.hostname) &&
          /^\/(?:serial|season|video)\//.test(a.url.pathname)))) {
      const count=data.available===undefined ? 1 : data.available;
      if (Number.isInteger(count) && count>=0 && count<=5) {
        while(urls.length<Math.min(limit,count)) urls.push(a.url.href);
      }
    }
    return urls;
  }
  function reconcile(reduced=false) {
    const options=choices();
    if(queue.data.player==="Ashdi") queue.a.frame.contentWindow?.postMessage({
      type:"yb:successor", href:options[0]||"", source:queue.a.url.href
    },queue.a.url.origin);
    const {done,failed}=queue;
    let i=0;
    while(i<done.length && done[i].href===options[i]) i++;
    if (i<done.length) {
      done.length=i;
      stop();
      keep();
    } else if (reduced) keep();
    if (probe && (probe.href!==options[i] || probe.number!==queue.n+i+1)) stop();
    if (failed && (failed.href!==options[i] || failed.number!==queue.n+i+1)) queue.failed=null;
    return options[i];
  }
  function canStart() {
    const {data}=queue;
    return data.ready===true && !data.failed && !data.seeking && !data.ended && !pending && !document.hidden &&
      navigator.onLine!==false;
  }
  function render() {
    if (!queue) return;
    const {data,failed,done,n}=queue;
    let text="";
    if (failed) text="Серія "+failed.number+" · "+(reasons[failed.code] || "Плеєр не відповів");
    else if (probe) text="Готується серія "+probe.number+(probe.last>=0?" · "+Math.floor(probe.last)+" с":"");
    else if (done.length===1) text="Серія "+(n+1)+" на диску";
    else if (done.length>1) text="Серії "+(n+1)+"–"+(n+done.length)+" на диску";
    show([data.disk,text].filter(Boolean).join(" · "),!!data.failed || !!failed);
  }
  function prepare() {
    const href=reconcile();
    const {data,n,done,failed}=queue;
    if (!canStart()) stop();
    else if (href && !failed && !probe && done.every(item=>item.id)) {
      const number=n+done.length+1;
      const next=new URL(href);
      next.hash="yb-next-"+(data.season||0)+"-"+number;
      const frame=document.createElement("iframe");
      frame.tabIndex=-1;
      frame.setAttribute("aria-hidden","true");
      if(data.player==="Kodik"){ next.searchParams.set("start_from","0"); next.searchParams.set("hide_resume_button","true"); }
      frame.setAttribute("allow","autoplay");
      frame.setAttribute("sandbox","allow-scripts allow-same-origin");
      frame.style.cssText="position:fixed;left:-10000px;top:0;width:640px;height:360px;border:0;pointer-events:none";
      // Kodik reloads /serial/ on a selection and strips the fragment.
      frame.name=next.hash.slice(1);
      frame.src=next.href;
      probe={frame,number,href,origin:next.origin,timer:setTimeout(fail,probeTimeout()),last:-1};
      document.body.append(frame);
    }
    render();
  }
  function stage(data) {
    if (!stillCurrent()) return reset();
    reconcile();
    if (!probe || !canStart()) {stop();render();return;}
    const voice=queue.data.voice || queue.done[0]?.voice;
    const season=queue.data.season || queue.done[0]?.season;
    if ((data.season && (!Number.isSafeInteger(data.season) || data.season<1)) ||
        data.episode!==probe.number || (season && data.season!==season)) return fail("mismatch");
    if ((data.voice && typeof data.voice!=="string") || (voice && data.voice!==voice)) return fail("voice");
    if (data.state==="failed" || data.state==="unsupported") return fail(data.reason);
    if (data.state==="ready") {
      const id=data.diskId;
      if (id && (typeof id!=="string" || !/^[a-f0-9]{64}$/.test(id) || queue.done.some(item=>item.id===id))) return fail("identity");
      queue.done.push({id,href:probe.href,voice:data.voice,season:data.season});
      keep();
      stop();
      // Only a fresh foreground report may authorize the next request.
      render();
      return;
    }
    if (data.state!=="waiting" && data.state!=="loading") return fail("identity");
    if (prefs.slowNetwork && data.reason==="retry-network" && Number.isInteger(data.attempt) &&
        data.attempt>=1 && data.attempt<=4 && data.attempt>(probe.attempt||0)) {
      probe.attempt=data.attempt;
      clearTimeout(probe.timer);
      probe.timer=setTimeout(fail,probeTimeout());
    }
    if (Number.isFinite(data.seconds) && data.seconds>=0 && data.seconds>probe.last) {
      probe.attempt=0;
      probe.last=data.seconds;
      clearTimeout(probe.timer);
      probe.timer=setTimeout(fail,probeTimeout());
      render();
    }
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
  ybApi.storage.local.get({...prefs,[key]:null}).then(data=>{
    for (const k of Object.keys(prefs)) prefs[k]=data[k];
    prefsReady=true;
    if (new URL(location.href).searchParams.get("ybResume")==="1") restorePage(data[key]);
  });
  ybApi.storage.onChanged.addListener((changes,area)=>{
    if(area!=="local")return;
    const oldDepth=depth();
    for(const k of Object.keys(prefs))if(changes[k])prefs[k]=changes[k].newValue;
    if (queue) {
      if (!stillCurrent()) return reset();
      reconcile(depth()<oldDepth);
      render();
    }
  });
  window.addEventListener("message",event=>{
    const data = event.data;
    if (probe && event.source === probe.frame.contentWindow) {
      if (event.origin!==probe.origin) return fail("identity");
      if (data?.type==="yb:stage") stage(data);
      return;
    }
    if (data?.type !== "yb:watch" || !current()) return;
    const a=active();
    if (!a || a.frame.contentWindow!==event.source || event.origin!==a.url.origin) return;
    // WindowProxy survives iframe navigation. Ignore reports from the old
    // document while AniTube changes the selected row and the iframe URL.
    if (title.site==="tube" && a.url.hostname==="ashdi.vip") {
      const row = tubeEpisodes().find(x=>x.classList.contains("active"));
      const chosen = URL.parse(row?.dataset.file,location.href);
      const path = a.url.pathname.replace(/\/$/,"");
      if (data.player!=="Ashdi" || typeof data.vodPath!=="string" ||
          data.vodPath.replace(/\/$/,"")!==path ||
          (chosen?.hostname==="ashdi.vip" && chosen.pathname.replace(/\/$/,"")!==path)) return;
    }
    const reply = obj=>event.source.postMessage(obj,event.origin);
    const n=pageEpisode()||data.episode||1;
    if (!Number.isSafeInteger(n) || n<1 || n>100000 || typeof data.player!=="string" ||
        (data.season && (!Number.isSafeInteger(data.season) || data.season<1)) ||
        (data.voice && typeof data.voice!=="string")) return reset();
    lastUpdate=Date.now();
    const source=JSON.stringify([a.url.href,n,data.player,data.season||0,data.voice||""]);
    if (queue?.source!==source || queue.a.frame!==a.frame) {
      reset();
      queue={source,a,n,data,done:[]};
      lastTime=undefined;
      lastSave=0;
    }
    if (pending && Date.now()>pending.until) pending=null;
    if(pending && pending.player===data.player && (title.site==="tv" || n===pending.episode)) {
      reply({type:"yb:restore",episode:pending.episode,season:pending.season,voice:pending.voice,
        time:pending.time,duration:pending.duration});
      if (data.restored) pending=null;
    }
    if (!Number.isFinite(data.time) || !Number.isFinite(data.duration) || data.duration<45 ||
        data.time<0 || data.time>data.duration) return reset();
    if (queue.failed?.code==="cache-full" && data.room!==queue.data.room) queue.failed=null;
    queue.data=data;
    prepare();
    if (pending || data.seeking || !data.started || data.time<1 || data.time>data.duration || data.time===lastTime ||
        (Date.now()-lastSave<4000 && !data.paused && !data.ended)) return;
    lastTime=data.time; lastSave=Date.now();
    const record={title:(document.querySelector("h1")?.textContent.trim()||document.title).slice(0,180),
      url:title.url,origin:location.origin,episode:n,season:data.season,voice:data.voice,player:data.player,
      time:data.ended?0:data.time,duration:data.duration,updated:Date.now()};
    ybApi.storage.local.set({[key]:record}).catch(()=>{});
  });
  document.addEventListener("keydown",e=>{
    if (e.altKey && e.code==="KeyZ" && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat &&
        !e.defaultPrevented && !e.target.closest?.("input,textarea,select,[contenteditable]")) {
      const a=active();
      if(a){e.preventDefault();a.frame.contentWindow.postMessage({type:"yb:undo"},a.url.origin);}
    }
  });
  setInterval(()=>{if(queue && !stillCurrent()) reset();},1000);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)stop();});
  window.addEventListener("offline",stop);
  window.addEventListener("pagehide",reset);
})();
