(() => {
  "use strict";
  // Yummy Buffer • Quest • manual session. No network requests or persistent settings.
  const key = Symbol.for("YummyBuffer.Quest.session");
  if (window[key]) { window[key](); return; }
  const root = document.createElement("div");
  root.id = "yb-quest";
  root.style.cssText = "position:fixed;z-index:2147483647;left:12px;top:12px;pointer-events:none;line-height:1";
  const shadow = root.attachShadow({mode:"open"});
  const box=document.createElement("div"), status=document.createElement("button"), bar=document.createElement("div");
  box.style.cssText="display:flex;gap:6px;align-items:center;padding:5px;max-width:calc(100vw - 24px);background:#101929e8;border-radius:15px";
  const fmt=t=>Math.floor(t/60)+":"+String(Math.floor(t)%60).padStart(2,"0");
  const button=(el,label,action)=>{
    el.type="button";el.textContent=label;
    el.style.cssText="font:600 17px system-ui,sans-serif;min-width:44px;min-height:44px;border:0;border-radius:10px;padding:7px 10px;color:#edf6ff;background:#26374f;cursor:pointer;pointer-events:auto";
    el.onclick=action; box.append(el);return el;
  };
  let counter=true, timeline=true, compact=false, current, oldPreload, tuned, saved;
  button(status,"YB",()=>{compact=!compact;update()});
  const counterButton=button(document.createElement("button"),"Час",()=>{counter=!counter;update()});
  const barButton=button(document.createElement("button"),"Шкала",()=>{timeline=!timeline;update()});
  const close=button(document.createElement("button"),"×",stop);
  status.title="Згорнути або розгорнути";close.title="Завершити сеанс";
  bar.style.cssText="position:fixed;pointer-events:none;height:7px;overflow:hidden;background:#172338bb";
  shadow.append(box,bar);
  function restore(){
    if (current && current.preload==="auto") {
      if (oldPreload===null)current.removeAttribute("preload");else current.setAttribute("preload",oldPreload);
    }
    if(tuned && saved)try{Object.assign(tuned,saved)}catch(_){}
    current=tuned=saved=null;
  }
  function stop(){
    clearInterval(timer);window.removeEventListener("pagehide",stop);
    root.remove();restore();delete window[key];
  }
  function tune(v){
    if (tuned || v.mediaKeys) return;
    try {
      const hls=[window.hls,window.player?.hls,v.closest(".video-js")?.player?.tech_?.hlsjs].find(x=>x && x.media===v);
      if(!hls?.config || hls.config.emeEnabled)return;
      const keys=["maxBufferLength","maxMaxBufferLength","backBufferLength"];
      if(!keys.every(k=>typeof hls.config[k]==="number"))return;
      saved=Object.fromEntries(keys.map(k=>[k,hls.config[k]]));tuned=hls.config;
      for(const k of keys)tuned[k]=600;
    } catch (_) {}
  }
  function update(){
    const full=document.fullscreenElement;
    const container=full && !(full instanceof HTMLVideoElement)?full:document.body;
    if(!container)return;
    if(root.parentNode!==container)container.append(root);
    const media=[...document.querySelectorAll("video")].filter(v=>{
      const r=v.getBoundingClientRect();
      return !v.mediaKeys && (Number.isFinite(v.duration) ? v.duration>=60 :
        v.matches("#oframeplayer video,#cdnplayer video,video#fenix-video,video#rootVideoEl_html5_api,.flowplayer video.hlsjs-engine")) && r.width>=160 && r.height>=80 &&
        r.bottom>0 && r.top<innerHeight && getComputedStyle(v).visibility==="visible" &&
        !v.closest(".vjs-ad-playing,.rmp-ad-vast-video-player,.fenix-ad-video,.v-player__video-vast,.trailer-video,[class*=preroll]");
    }).sort((a,b)=>Number(a.paused)-Number(b.paused)||b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight);
    const v=media[0];
    if(current!==v){restore();if(v){current=v;oldPreload=v.getAttribute("preload");v.preload="auto";}}
    for (const [el,on] of [[counterButton,counter],[barButton,timeline]]) {
      el.style.display=compact?"none":"block";el.style.color=on?"#85f1ce":"#9da9ba";el.setAttribute("aria-pressed",String(on));
    }
    bar.hidden=!timeline||!v||!Number.isFinite(v.duration);
    if(!v){status.textContent="YB · очікую відео";return;}
    tune(v);
    const r=v.getBoundingClientRect();
    root.style.left=Math.max(6,Math.min(innerWidth-box.offsetWidth-6,r.left+8))+"px";
    root.style.top=Math.max(8,Math.min(innerHeight-box.offsetHeight-6,r.top+13))+"px";
    bar.style.left=r.left+"px";bar.style.width=r.width+"px";bar.style.top=Math.max(0,r.top)+"px";
    if(!Number.isFinite(v.duration)){status.textContent="YB · очікую запуск";return;}
    let ahead=0,behind=0;
    const ranges=v.buffered;
    bar.replaceChildren();
    for(let i=0;i<ranges.length;i++){
      const a=Math.max(0,ranges.start(i)),b=Math.min(v.duration,ranges.end(i));
      if(a<=v.currentTime && b>=v.currentTime){ahead=b-v.currentTime;behind=v.currentTime-a;}
      if(timeline && b>a){
        const span=document.createElement("span");
        span.style.cssText="position:absolute;inset-block:0;background:#76f7cf;left:"+(100*a/v.duration)+"%;width:"+(100*(b-a)/v.duration)+"%";
        bar.append(span);
      }
    }
    status.textContent=counter?"← "+fmt(behind)+"   "+fmt(ahead)+" →":"YB";
  }
  const timer=setInterval(update,500);window[key]=stop;
  window.addEventListener("pagehide",stop,{once:true});update();
})();
