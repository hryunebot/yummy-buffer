(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const once = !!globalThis.__yb3once;
  delete globalThis.__yb3once;
  const {host,valid,clean,key} = YBUniversal;
  const here = host(location.href);
  const origins = Array.from(location.ancestorOrigins || []);
  const ancestors = origins.map(host);
  const old = globalThis.__yb3session;
  if (old) { old.sync(); return; }
  const mainOff = () => document.dispatchEvent(new Event("yb-universal-off"));
  if (!valid(here) || (once && top !== self) || (top !== self && !ancestors.length)) return mainOff();
  const allowed = list => [here,...ancestors].every(h => list.includes(h));
  const defaults = {slowNetwork:true,cacheLimitMiB:2048,showCounter:true,showTimeline:true,autoHideCounter:true,compactMode:false,
    cacheFullEpisode:true,prefetchNext:true,recoverVideo:true,"yb3:remember":true,[key]:[]};
  const life = new AbortController();
  const on = (el,type,fn) => el.addEventListener(type,fn,{capture:true,signal:life.signal});
  const session = globalThis.__yb3session = {once,sync};
  const protectedMedia = new WeakSet();
  const ranges = globalThis.YummyBufferRanges;
  const clock = value => {
    const s=Math.max(0,Math.floor(Number(value)||0));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2,"0");
  };
  let options, timer, state, lastMove = performance.now(), panel, badge, line, resume, info, retry;
  let revision = 0, videos = [], scanAt = -Infinity, nextFrame = 0;
  const positionEnabled = () => !!ybApi.runtime?.id && !session.once && options["yb3:remember"] && !ybApi.extension.inIncognitoContext;
  const visible = (v,r) => r.width >= 160 && r.height >= 90 && r.bottom > 0 && r.right > 0 &&
    r.left < innerWidth && r.top < innerHeight && v.checkVisibility?.({opacityProperty:true,visibilityProperty:true}) !== false;
  function scan() {
    videos = [...document.querySelectorAll("video")];
    // Walk open shadow roots on a slow cycle only, never in the playback loop.
    const roots = [document];
    for (const root of roots) {
      const nodes = document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT);
      let node, n=0;
      while ((node=nodes.nextNode()) && ++n < 3500) {
        if (node.shadowRoot && roots.length < 60) {
          roots.push(node.shadowRoot);
          videos.push(...node.shadowRoot.querySelectorAll("video"));
        }
      }
    }
    scanAt = performance.now();
  }
  function choose() {
    let best, score=0;
    if (performance.now() - scanAt > 1300) scan();
    for (const v of videos) {
      if (!v.isConnected || v.srcObject || v.mediaKeys || protectedMedia.has(v) || v.error ||
          !Number.isFinite(v.duration) || v.duration <= 0 || !v.videoWidth || v.loop && v.muted && !v.controls ||
          v.closest('.vjs-ad-playing,.ad-showing,.ima-ad-container,.ad-container,.v-player__video-vast,.fenix-ad-video,[data-ad],[data-advertisement],[aria-hidden="true"]') ||
          /(?:^|[\s_-])(ads?|preroll|midroll|vast|trailer|preview)(?:$|[\s_-])/i.test(v.className + " " + v.id)) continue;
      const box=v.getBoundingClientRect();
      if (!visible(v,box)) continue;
      const weight = box.width*box.height * (v.paused?1:12) * (v === state?.v?1.15:1) * (v.muted && !v.controls ? 0.8 : 1);
      if (weight>score) { score=weight; best=v; }
    }
    return best;
  }
  function elements() {
    const node=(name,parent,text) => {
      const el=document.createElement(name);
      if (text) el.textContent=text;
      parent.append(el);
      return el;
    };
    panel=document.createElement("div");
    panel.id="yb-universal";
    panel.style.cssText="position:fixed!important;z-index:2147483646!important;pointer-events:none!important;display:block!important;overflow:hidden!important;box-sizing:border-box!important;padding:0!important;border:none!important;margin:0!important";
    const root=panel.attachShadow({mode:"closed"});
    node("style",root,
      ":host{all:initial;color-scheme:dark} #box{display:flex;align-items:flex-start;flex-direction:column;gap:5px;margin:12px;font:600 13px/1.4 system-ui,sans-serif;color:#fff;direction:ltr;font-variant-numeric:tabular-nums}"+
      "button{border-radius:8px;border:1px solid #ffffff40;box-shadow:0 2px 7px #0004;background:#131a29e8;color:#fff;cursor:pointer;pointer-events:auto;padding:6px 9px;font:inherit;text-align:left}"+
      "button:hover,button:focus-visible{border-color:#ff979a;background:#20283c}button:focus-visible{outline:2px solid #fff}#resume{color:#14222c;background:#93f2ce}#retry{color:#ffcf99}"+
      "#details{border-radius:7px;padding:7px 10px;background:#101725ef;white-space:pre-line;font-size:12px;font-weight:500}"+
      "::slotted([hidden]),[hidden]{display:none!important}");
    const box=node("div",root);
    box.id="box";
    // Expose only visibility and media ranges, keep saved positions in the isolated world.
    const slot=node("slot",box);
    slot.name="badge";
    badge=node("button",panel);
    badge.type="button"; badge.slot="badge"; badge.id="yummy-buffer-status";
    badge.style.cssText="all:initial!important;box-sizing:border-box!important;max-width:100%!important;pointer-events:auto!important;background:#111827e8!important;color:#f6f8ff!important;border:1px solid #ffffff38!important;border-radius:8px!important;cursor:pointer!important;padding:5px 9px!important;font:600 13px/1.4 system-ui,sans-serif!important;font-variant-numeric:tabular-nums!important;direction:ltr!important";
    info=node("div",box);info.id="details";info.hidden=true;
    resume=node("button",box);resume.id="resume";resume.hidden=true;
    retry=node("button",box,"Повторити кешування");retry.id="retry";retry.hidden=true;
    node("slot",root).name="ranges";
    line=node("div",panel);
    line.className="yb-external-ranges";line.slot="ranges";
    line.style.cssText="all:initial!important;position:absolute!important;left:0!important;right:0!important;top:0!important;height:4px!important;background:#08111e99!important;pointer-events:none!important";
    badge.onclick=e=>{e.stopPropagation();if(e.isTrusted && state){state.expanded=!state.expanded; tick();}};
    retry.onclick=e=>{e.stopPropagation();if(e.isTrusted)document.dispatchEvent(new Event("yb-universal-retry"));};
    resume.onclick=e=>{e.stopPropagation();if(e.isTrusted && state?.resume) {move(state,state.resume);state.resume=null;tick();}};
  }
  async function position(s) {
    if (!positionEnabled()) return;
    const src=s.v.currentSrc;
    const raw=[...origins,s.url,src.startsWith("blob:")?"mse":src,Math.round(s.v.duration)].join("\n");
    const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(raw));
    const id="yb3:pos:"+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
    const item=(await ybApi.storage.local.get(id))[id];
    if (s!==state || !positionEnabled()) return;
    s.id=id;
    if (item && item.time > 5 && item.time < s.v.duration-5 && Math.abs(item.length-s.v.duration)<1 &&
        s.v.currentTime<5 && Math.abs(item.time-s.v.currentTime)>4) s.resume=item.time;
  }
  async function save(s,force=false) {
    if (!s?.id || !positionEnabled() || s.v.mediaKeys || protectedMedia.has(s.v) || s.v.seeking || s.resume || !s.started || s.src!==s.v.currentSrc) return;
    const now=Date.now(), time=s.v.currentTime, length=s.v.duration;
    if (!Number.isFinite(length) || !Number.isFinite(time) || !force && now-s.saved<10000) return;
    s.saved=now;
    if (Math.abs(s.length-length)>1) return;
    if (s.v.ended || length-time<5) return ybApi.storage.local.remove(s.id);
    if (time<5) return;
    await ybApi.storage.local.set({[s.id]:{time,length,updated:now}});
    if (s.trimmed) return;
    s.trimmed=true;
    const keys=ybApi.storage.local.getKeys ? (await ybApi.storage.local.getKeys()).filter(k=>k.startsWith("yb3:pos:")) : null;
    if (keys && keys.length<=80) return;
    const data=await ybApi.storage.local.get(keys);
    const stale=Object.keys(data).filter(k=>k.startsWith("yb3:pos:"))
      .sort((a,b)=>data[b].updated-data[a].updated).slice(80);
    if (stale.length) await ybApi.storage.local.remove(stale);
  }
  function move(s,t) {
    if (!Number.isFinite(t) || t<0 || t>=s.v.duration) return;
    s.internal=true;
    try { s.v.currentTime=t; } catch {s.internal=false;}
  }
  function bind(v) {
    const s=state={v,length:v.duration,url:location.href,src:v.currentSrc,preload:v.getAttribute("preload"),
      stable:v.currentTime,watch:new YummyFrameWatchdog.FrameWatchdog(),saved:0,started:false,life:new AbortController()};
    const listen=(event,fn)=>v.addEventListener(event,fn,{signal:s.life.signal});
    listen("seeking",()=>{
      if (!s.internal && !s.seeking && Math.abs(v.currentTime-s.stable)>1) s.undo=s.stable;
      s.seeking=true;s.resume=null;
      s.watch.seek(performance.now(),v.currentTime);
    });
    listen("seeked",()=>{
      s.seeking=false;s.internal=false;s.stable=v.currentTime;
      s.watch.seek(performance.now(),v.currentTime);lastMove=performance.now();
    });
    listen("pause",()=>save(s,true).catch(()=>{}));
    listen("ended",()=>save(s,true).catch(()=>{}));
    listen("encrypted",()=>{protectedMedia.add(v);tick();});
    const frame=now=>{
      if (s!==state) return;
      s.watch.frame(now,v.currentTime);
      s.frame=v.requestVideoFrameCallback(frame);
    };
    if (v.requestVideoFrameCallback) s.frame=v.requestVideoFrameCallback(frame);
    lastMove=performance.now();
    v.dataset.ybMain="1";
    elements();
    position(s).catch(()=>{});
  }
  function cancelNext(s) {
    if (!s.next) return;
    s.next.removeAttribute("src");s.next.load();s.next=null;
  }
  function unbind() {
    if (!state) return;
    const s=state,v=s.v;
    save(s,true).catch(()=>{});
    state=null;s.life.abort();cancelNext(s);
    if (s.frame!=null) v.cancelVideoFrameCallback(s.frame);
    delete v.dataset.ybMain;delete v.dataset.ybDisk;delete v.dataset.ybRun;delete v.dataset.ybNext;delete v.dataset.ybCacheMiB;delete v.dataset.ybSlow;
    if (s.changed && v.getAttribute("preload")==="auto") {
      if (s.preload==null) v.removeAttribute("preload"); else v.setAttribute("preload",s.preload);
    }
    panel.remove();panel=null;
  }
  function successor(s,disk) {
    // Only one explicit media successor on the same origin. No page traversal,
    // following pagination, or deriving URLs from numbers in the current one.
    if (!options.prefetchNext || session.once || !s.started || navigator.connection?.saveData ||
        ybApi.extension.inIncognitoContext) {
      s.checked=0;s.target=null;
    } else if (!s.checked || performance.now()-s.checked>=2500) {
      s.checked=performance.now();
      const urls=new Set();
      for (const a of document.querySelectorAll('a[rel~="next" i][href],link[rel~="next" i][href]')) {
        try {
          const url=new URL(a.href);
          url.hash="";
          if (url.origin!==location.origin || url.username || url.password || url.href===s.v.currentSrc.split("#")[0] ||
              !/\.(?:mp4|webm|ogv|m3u8)$/i.test(url.pathname) || a.hasAttribute("download") ||
              /(?:^|[./_-])(?:ads?|vast|preroll|midroll)(?:[./_-]|$)/i.test(url.pathname) ||
              a.closest(".ad-showing,.vjs-ad-playing,.ad-container,[data-ad],[data-advertisement]")) {
            urls.clear();break;
          }
          urls.add(url.href);
        } catch {urls.clear();break;}
      }
      s.target=urls.size===1 ? new URL([...urls][0]) : null;
    }
    if (s.next && s.next.src!==s.target?.href) cancelNext(s);
    const hls=s.target && /\.m3u8$/i.test(s.target.pathname);
    if (hls && disk) {
      if (s.v.dataset.ybNext!=="on") s.v.dataset.ybNext="on";
    } else delete s.v.dataset.ybNext;
    return !hls && s.target;
  }
  function prepareNext(s,ready,disk) {
    const url=successor(s,disk);
    if (document.hidden) return cancelNext(s);
    if (options.slowNetwork && (navigator.onLine===false || !ready || s.v.seeking || s.v.readyState<3)) return cancelNext(s);
    if (!url || s.next || !ready || s.v.seeking || s.v.readyState<3 || s.v.paused || s.v.ended) return;
    s.next=document.createElement("video");
    s.next.muted=true;s.next.preload="auto";s.next.src=url.href;
  }
  function nextStatus(s) {
    const d=s.v.dataset;
    if (d.ybNextState==="failed") return "Наступна · " + ({
      "cache-full":"бракує місця",quota:"квота браузера",network:"помилка мережі",storage:"помилка сховища",
      unsupported:"плейлист не підтримується"
    }[d.ybNextReason] || "помилка");
    if (d.ybNextReason==="offline") return "Наступна · чекаю на мережу";
    if (d.ybNextReason==="retrying") return "Наступна · повторюю запит";
    if (d.ybNextState==="ready") return "Наступна ✓";
    if (d.ybNextTarget>0) return "Наступна " + Math.floor(100*d.ybNextSeconds/d.ybNextTarget)+"%";
    if (s.next) return "Наступна · "+(s.next.error?"недоступна":s.next.buffered.length?clock(s.next.buffered.end(0)):"запитано");
    return "";
  }
  function setBox() {
    if (!state) return;
    const {v}=state,r=v.getBoundingClientRect();
    const fs=document.fullscreenElement;
    const parent=fs && fs!==v && fs.contains(v) ? fs : document.documentElement;
    if (panel.parentNode !== parent) parent.append(panel);
    for (const k of ["left","top","width","height"]) {
      const value=r[k]+"px";
      if (panel.style[k]!==value) panel.style.setProperty(k,value,"important");
    }
  }
  function disk(d) {
    const messages={quota:"Квота браузера","cache-full":"Кеш зайнятий",network:"Помилка мережі",storage:"Сховище недоступне"};
    if (d.ybDiskState==="failed") return messages[d.ybDiskReason] || "Помилка кешу";
    if (d.ybDiskReason==="offline") return "Кеш · чекаю на мережу";
    if (d.ybDiskReason==="retrying") return "Кеш · повторюю запит";
    if (d.ybDiskState==="ready") return "У кеші ✓";
    if (d.ybDiskTarget>0) return "Кеш "+ Math.floor(100*d.ybDiskSeconds/d.ybDiskTarget)+"%";
    return "";
  }
  function draw(s,buffered,around) {
    const v=s.v,d=v.dataset;
    setBox();
    const quiet=options.autoHideCounter && !v.paused && !v.seeking && !s.expanded && performance.now()-lastMove>=3000;
    badge.hidden=!options.showCounter || quiet;
    badge.style.setProperty("display",badge.hidden?"none":"block","important");
    const label="−"+clock(around.behind)+"  /  +"+clock(around.ahead) +
      (options.compactMode ? "" : "   ·   "+ (d.ybHlsTarget==="600"?"HLS":"HTML5") + (nextStatus(s) || disk(d) ? "   ·   "+(nextStatus(s) || disk(d)) : ""));
    if (badge.textContent!==label) badge.textContent=label;
    badge.title="Реальний запас позаду та попереду. Натисніть для деталей.";
    info.hidden=badge.hidden || !s.expanded;
    if (!info.hidden) info.textContent=(d.ybHlsTarget==="600"?"HLS · мета ±10 хв":"Буфер визначає браузер або плеєр")+
      (d.ybDiskTarget>0?"\nНа диску "+clock(d.ybDiskSeconds)+" / "+clock(d.ybDiskTarget):"")+
      (d.ybNextTarget>0?"\nНаступна "+clock(d.ybNextSeconds)+" / "+clock(d.ybNextTarget):nextStatus(s)?"\n"+nextStatus(s):"")+
      (v.playbackRate>0?"\nЗалишилось "+clock((v.duration-v.currentTime)/v.playbackRate):"")+
      (!v.paused && v.playbackRate>0?" · до "+new Date(Date.now()+(v.duration-v.currentTime)*1000/v.playbackRate).toLocaleTimeString("uk-UA",{hour:"2-digit",minute:"2-digit"}):"")+
      (s.undo!=null?"\nAlt + Z · назад до "+clock(s.undo):"");
    retry.hidden=badge.hidden || d.ybDiskState!=="failed" && (d.ybNextState!=="failed" || d.ybNextReason==="unsupported");
    resume.hidden=!s.resume || !options.showCounter;
    if (s.resume) resume.textContent="Продовжити з "+clock(s.resume);
    line.hidden=!options.showTimeline;
    line.style.setProperty("display",line.hidden?"none":"block","important");
    const signature=JSON.stringify(buffered);
    if (!line.hidden && (line.dataset.ranges!==signature || s.duration!==v.duration)) {
      line.dataset.ranges=signature;s.duration=v.duration;
      line.replaceChildren(...ranges.percentages(buffered,v.duration).map(({left,width})=>{
        const bar=document.createElement("span");
        bar.style.cssText="position:absolute!important;top:0!important;height:100%!important;background:#6aefca!important;left:"+left+"%!important;width:"+width+"%!important";
        return bar;
      }));
    }
  }
  function tick() {
    if (life.signal.aborted || !options) return;
    if (!ybApi.runtime?.id) return stop();
    const v=choose();
    if (state && (v!==state.v || state.url!==location.href || state.src!==v.currentSrc || Math.abs(state.length-v.duration)>1)) unbind();
    if (!v) return;
    if (!state) bind(v);
    const s=state;
    const buffered=ranges.read(v.buffered,v.duration), pos=v.currentTime, around=ranges.around(buffered,pos);
    if (!v.seeking) s.stable=pos;
    if (!v.paused && !v.ended && v.readyState>=2) {
      s.started=true;
      if (!s.changed && v.preload!=="auto" && !navigator.connection?.saveData) {v.preload="auto";s.changed=true;}
      if (pos>15) s.resume=null;
      save(s).catch(()=>{});
    }
    const disk=!session.once && options.cacheFullEpisode && !navigator.connection?.saveData && !ybApi.extension.inIncognitoContext;
    const full=pos+around.ahead >= v.duration-0.2;
    const gentle=options.slowNetwork !== false;
    const run=disk && !document.hidden && !v.seeking && s.started && !v.ended &&
      (!gentle || navigator.onLine !== false) && (around.ahead>=(gentle ? 150 : 90) || full);
    const data=v.dataset;
    if (data.ybSlow!==(gentle?"on":"off")) data.ybSlow=gentle?"on":"off";
    if (disk) {
      const mib=[512,1024,2048,4096,8192].includes(options.cacheLimitMiB)?options.cacheLimitMiB:2048;
      if (data.ybCacheMiB!==String(mib)) data.ybCacheMiB=String(mib);
    } else delete data.ybCacheMiB;
    if (data.ybDisk!==(disk?"on":"off")) data.ybDisk=disk?"on":"off";
    if (data.ybRun!==(run?"1":"0")) data.ybRun=run?"1":"0";
    prepareNext(s,(full || around.ahead>=(gentle ? 420 : 240)) && (!data.ybDiskTarget || data.ybDiskState==="ready"),disk);
    if (options.recoverVideo && !v.ended && v.playbackRate===1) {
      const target=s.watch.check({now:performance.now(),position:pos,duration:v.duration,paused:v.paused,
        seeking:v.seeking,visible:!document.hidden,readyState:v.readyState,ranges:buffered});
      if (target!==null) move(s,target);
    }
    draw(s,buffered,around);
  }
  function stop() {
    if (life.signal.aborted) return;
    life.abort();clearInterval(timer);cancelAnimationFrame(nextFrame);unbind();
    try { ybApi.storage.onChanged.removeListener(change); ybApi.runtime.onMessage.removeListener(message); } catch {}
    delete globalThis.__yb3session;
    mainOff();
  }
  function change(diff,area) {
    if (area!=="local") return;
    if (state?.id && diff[state.id] && !diff[state.id].newValue) state.resume=null;
    if (Object.keys(diff).some(k=>Object.hasOwn(defaults,k))) sync();
  }
  function message(m,sender,reply) {
    if (m?.type==="yb3:stop" && session.once && sender.id===ybApi.runtime.id) {stop();reply(true);}
    return false;
  }
  async function sync() {
    const n=++revision;
    try {
      const values=await ybApi.storage.local.get(defaults);
      if (n!==revision || life.signal.aborted) return;
      if (allowed(clean(values[key]))) session.once=false;
      else if (!session.once) return stop();
      options=values;
      if (!positionEnabled() && state) state.resume=null;
      if (timer) {
        if (state && positionEnabled() && !state.id) position(state).catch(()=>{});
        tick();return;
      }
      if (ancestors.some(h=>h!==here)) ybApi.runtime.sendMessage({type:"yb3:embed",parents:ancestors}).catch(()=>{});
      on(document,"encrypted",e=>{protectedMedia.add(e.target);tick();});
      on(document,"emptied",e=>{protectedMedia.delete(e.target);scanAt=-Infinity;});
      on(document,"loadedmetadata",()=>{scanAt=-Infinity;});
      on(document,"pointermove",()=>{lastMove=performance.now();});
      on(document,"pointerdown",()=>{lastMove=performance.now();});
      on(document,"keydown",e=>{
        lastMove=performance.now();
        if (!e.isTrusted || e.repeat || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.code!=="KeyZ" ||
            e.target?.closest?.('input,textarea,select,[contenteditable]') || state?.undo==null) return;
        e.preventDefault();move(state,state.undo);state.undo=null;
      });
      const layout=()=>{if(!nextFrame) nextFrame=requestAnimationFrame(()=>{nextFrame=0;setBox();});};
      on(window,"scroll",layout);on(window,"resize",layout);
      on(document,"fullscreenchange",layout);
      on(document,"visibilitychange",()=>{if(state && document.hidden) save(state,true).catch(()=>{});tick();});
      on(window,"pagehide",()=>{if (state) save(state,true).catch(()=>{});});
      on(window,"pageshow",sync);
      timer=setInterval(tick,350);tick();
    } catch {stop();}
  }
  ybApi.storage.onChanged.addListener(change);
  ybApi.runtime.onMessage.addListener(message);
  sync();
})();
