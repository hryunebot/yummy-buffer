(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const site=globalThis.YummySite, list=globalThis.YummyAnimeList;
  if(!site?.inline || !list) return;
  const title=list.identity(top.location.href);
  if (!title) return;
  const key="anime:progress:"+title.id;
  let ready=false, pending=null, tried=false, previous=0, last=0, changed="", current=null, until=0;
  ybApi.storage.local.get(key).then(data=>{
    const saved=data[key];
    if (new URL(top.location.href).searchParams.get("ybResume")==="1" && saved?.player===site.name &&
        list.identity(saved.url)?.id===title.id && Number.isFinite(saved.time) && saved.time>=0) {
      pending=saved;
      until=Date.now()+120000;
    }
  }).finally(()=>{ready=true;});
  function report(v,flush=false) {
    if (!ready || !ybApi.runtime?.id || !v?.isConnected || !site.eligible(v) ||
        list.identity(top.location.href)?.id!==title.id) return;
    current=v;
    const {season,episode,voice}=site.selection();
    const now=Date.now();
    if (pending && now>=until) pending=null;
    if (pending && (episode!==pending.episode || season!==pending.season)) {
      if(!tried && !v.played.length && episode) {
        tried=site.choose(pending.season,pending.episode);
        if(tried)return;
      }
      // Never apply a time from a different episode. Respect a manual choice.
      if(v.played.length && v.currentTime>3)pending=null;
      else return;
    }
    if (!episode || !Number.isFinite(v.duration) || v.duration<60 || v.error || v.seeking || v.readyState<1) return;
    if(pending) {
      if (Math.abs(pending.duration-v.duration)>2 || (pending.voice && pending.voice!==voice)) return;
      const seek=pending.time;
      pending=null;
      if (seek>0 && seek<v.duration-1 && Math.abs(v.currentTime-seek)>1) {v.currentTime=seek;return;}
    }
    if(!v.played.length || !Number.isFinite(v.currentTime) || v.currentTime<1)return;
    const id=[season,episode,voice].join("|");
    if (changed===id && ((now-last<4000 && !flush && !v.paused && !v.ended) || previous===v.currentTime))return;
    changed=id;
    last=now;
    previous=v.currentTime;
    const heading=top.document.querySelector('h1,[itemprop="name"]')?.textContent.trim();
    ybApi.storage.local.set({[key]:{title:(heading||top.document.title).slice(0,180),url:title.url,
      origin:location.origin,episode,season,voice,player:site.name,time:v.ended?0:v.currentTime,
      duration:v.duration,updated:now}}).catch(()=>{});
  }
  window.addEventListener("pagehide",()=>report(current,true));
  globalThis.YummyCinemaProgress=report;
})();
