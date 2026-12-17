function ybStartHlsV3() {
  "use strict";
  // MAIN world, registered only on origins chosen in the extension. No extension
  // API, URL messages, cross-origin permission or custom network transport here.
  const token = Symbol.for("yb.universal.hls.v3");
  if (window[token] || location.protocol !== "https:" || location.port) return;
  window[token] = true;
  const MAX_SEGMENT = 24 * 1024 * 1024;
  function cacheLimit(video) {
    const value=video.dataset.ybCacheMiB;
    const mib=["512","1024","2048","4096","8192"].includes(value)?Number(value):2048;
    return mib * 1024 * 1024;
  }
  const limits = { maxBufferLength:600, maxMaxBufferLength:600, backBufferLength:600, maxBufferSize:200000000 };
  const known = new WeakMap(), patched = new Map(), protectedVideo = new WeakSet();
  const attrs = ["ybDiskState","ybDiskSeconds","ybDiskTarget","ybDiskReason","ybCacheHits"];
  const clearDisk = v => { for (const k of attrs) delete v.dataset[k]; };
  let disabled = false, current, dbPromise;
  // A third-party frame may expose Web Locks but reject its operations.
  const foreignFrame = window.top && window.top!==window && (!location.ancestorOrigins?.length ||
    Array.from(location.ancestorOrigins).some(origin=>origin!==location.origin));
  const alive = s => !disabled && current === s && s.hls.media === s.video &&
    s.hls.url===s.url && detailsOf(s.hls)===s.details && suitable(s.video,s.hls);
  const valid = job => {
    const s=job.session;
    return alive(s) && s.video.dataset.ybDisk==="on" &&
      (job.next ? s.next===job && s.job?.state==="ready" && s.video.dataset.ybNext==="on" &&
        nextUrl(s)===job.url : s.job===job);
  };

  // No raw resource URL is persisted. Byte ranges, rendition and the full request
  // URL (including any query) must all match before a fragment can be reused.
  async function digest(value) {
    const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
    return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
  }
  function database() {
    if (dbPromise) return dbPromise;
    const opening = new Promise((resolve,reject)=>{
      const request=indexedDB.open("yummy-buffer-universal",1);
      request.onupgradeneeded=()=>{
        if(disabled || dbPromise!==opening){request.transaction.abort();return;}
        const db=request.result;
        db.createObjectStore("content");
        db.createObjectStore("entries").createIndex("time","time");
        db.createObjectStore("state");
      };
      request.onsuccess=()=>{
        const db=request.result;
        // A previously blocked open may finish after a manual retry.
        if (disabled || dbPromise!==opening) {db.close();reject(new Error("closed"));return;}
        db.onversionchange=db.onclose=()=>{db.close();if(dbPromise===opening)dbPromise=null;};
        resolve(db);
      };
      request.onerror=request.onblocked=()=>reject(new Error("storage"));
    });
    dbPromise=opening;
    opening.catch(()=>{if(dbPromise===opening)dbPromise=null;});
    return opening;
  }
  async function read(key) {
    const db=await database();
    return new Promise((resolve,reject)=>{
      const q=db.transaction("content").objectStore("content").get(key);
      q.onsuccess=()=>resolve(q.result);
      q.onerror=()=>reject(q.error);
    });
  }
  async function inventory(job) {
    const db=await database();
    if (!valid(job)) return [];
    return new Promise((resolve,reject)=>{
      const tx=db.transaction("content"), store=tx.objectStore("content");
      const keys=job.items.map(item=>store.getKey(item.key));
      tx.oncomplete=()=>resolve(keys.map(q=>q.result!==undefined));
      tx.onabort=()=>reject(tx.error);
    });
  }
  // Eviction, size accounting and insertion form one transaction across tabs.
  // Walk only metadata. Never copy payloads just to locate an eviction victim.
  async function write(job,item,data) {
    const db=await database();
    if (!valid(job)) return;
    const own=new Set([job.id,job.session.job?.id,job.session.next?.id]);
    const pinned=new Set(own), blocked=new Set();
    try {
      const locks=await navigator.locks?.query();
      if(foreignFrame && (!locks || !job.release)) throw new Error("storage");
      for(const l of locks?.held||[]) if(l.name.startsWith("yb3:")) pinned.add(l.name.slice(4));
    } catch (error) { if(foreignFrame)throw error; }
    if (!valid(job)) return;
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(["content","entries","state"],"readwrite");
      const content=tx.objectStore("content"), meta=tx.objectStore("entries"), state=tx.objectStore("state");
      const exists=content.getKey(item.key), usage=state.get("bytes");
      let reason, foreignBytes=0;
      usage.onsuccess=()=>{
        if(exists.result!==undefined || !valid(job)) return;
        // Changing the preference never deletes existing entries on its own.
        // Apply the new cap only when a new fragment actually needs space.
        const limit=cacheLimit(job.session.video);
        let bytes=Number(usage.result)||0;
        const save=()=>{
          content.put(data,item.key);
          meta.put({time:Date.now(),size:data.byteLength,id:job.id},item.key);
          state.put(bytes+data.byteLength,"bytes");
        };
        if(bytes+data.byteLength<=limit) return save();
        const cursor=meta.index("time").openCursor();
        cursor.onsuccess=()=>{
          const row=cursor.result;
          if(!valid(job)){tx.abort();return;}
          if(!row){
            reason=new Error("cache-full");
            // Keep one fragment for a larger limit or manual retry. Poll
            // locks only if other tabs releasing theirs would create room.
            const waitForRelease=foreignBytes && bytes-foreignBytes+data.byteLength<=limit;
            reason.pending={blocked:waitForRelease?blocked:null,item,data,limit};
            tx.abort();return;
          }
          if(!pinned.has(row.value.id)) {
            content.delete(row.primaryKey);
            bytes-=row.value.size;
            row.delete();
          } else if (!own.has(row.value.id)) {
            foreignBytes+=row.value.size;
            blocked.add(row.value.id);
          }
          if(bytes+data.byteLength>limit)row.continue();
          else save();
        };
      };
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(reason||tx.error);
    });
  }
  function publish(job,state,reason="") {
    if (!valid(job)) return;
    job.state=state;
    job.reason=reason;
    const data=job.session.video.dataset;
    const key=job.next?"ybNext":"ybDisk";
    data[key+"Target"]=String(job.duration||0);
    data[key+"Seconds"]=String(Math.min(job.duration||0,job.seconds));
    data[key+"Reason"]=reason;
    data[key+"State"]=state;
  }
  const slow = s => s.video.dataset.ybSlow==="on";
  const backoff = [1000,2000,4000];

  // Keep the player's retry rules, level and global settings intact. Only the
  // detached background transfers use our bounded, interruptible retry queue.
  function slowOptions(options,background) {
    const floor=background?120000:60000;
    const copy={...options,timeout:Math.max(options.timeout||0,floor)};
    if(options.loadPolicy){
      const p=options.loadPolicy;
      copy.loadPolicy={...p,
        maxTimeToFirstByteMs:Math.max(p.maxTimeToFirstByteMs||0,background?30000:20000),
        maxLoadTimeMs:Math.max(p.maxLoadTimeMs||0,floor)};
      if(background)Object.assign(copy.loadPolicy,{errorRetry:null,timeoutRetry:null});
    }
    if(background)copy.maxRetry=0;
    return copy;
  }
  function transferError(response,details,timeout=false) {
    const status=Number(response?.code||details?.status||0);
    const error=new Error("network");
    // Unknown failures (including CORS denials) and client errors are final.
    error.transient=!(status>=400 && status<500) &&
      (timeout || (status>=500 && status<600) || (!status && navigator.onLine===false));
    return error;
  }
  function fail(job,error) {
    if (!valid(job)) return;
    pause(job);
    if(error?.transient && slow(job.session)){
      if(navigator.onLine===false)return publish(job,"waiting","offline");
      const attempt=job.retries||0;
      if(attempt<backoff.length){
        job.retries=attempt+1;
        job.retryAt=performance.now()+backoff[attempt];
        return publish(job,"waiting","retrying");
      }
    }
    job.retryAt=0;
    job.pending=error?.pending;
    job.pollAt=performance.now()+1800;
    const reason=error?.name==="QuotaExceededError"?"quota":
      ["cache-full","network","unsupported"].includes(error?.message)?error.message:"storage";
    publish(job,"failed",reason);
  }
  function pause(job) {
    if(!job)return;
    const task=job.task;
    job.task=null;
    try{task?.abort();}catch(_){}
    if(job.state==="loading")publish(job,"waiting");
  }
  function cancelNext(s) {
    const job=s.next;
    if(!job)return;
    s.next=null;
    job.pending=null;
    job.release?.();
    pause(job);
    for(const k of ["State","Seconds","Target","Reason"])delete s.video.dataset["ybNext"+k];
  }
  function cancel(s) {
    cancelNext(s);
    const job=s.job;
    if (!job)return;
    s.job=null;
    job.pending=null;
    job.release?.();
    pause(job);
    clearDisk(s.video);
  }
  function mediaKey(url,from,to) {
    return JSON.stringify([url,from||0,to||0]);
  }
  function plan(details) {
    if(details.live!==false || !Array.isArray(details.fragments) || !details.fragments.length ||
       details.fragments.length>10000 || !Number.isFinite(details.totalduration))return;
    const resources=new Map(), items=[];
    let elapsed=0;
    function add(frag,duration) {
      if(frag.type!=="main" || frag.encrypted || frag.gap || frag.decryptdata?.method ||
         !Number.isFinite(duration) || duration<0) return false;
      const url=new URL(frag.url);
      if(url.protocol!=="https:" || url.username || url.password)return false;
      const end=Number.isFinite(frag.byteRangeEndOffset)?frag.byteRangeEndOffset:0;
      const start=end ? frag.byteRangeStartOffset : 0;
      if (end && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || end<=start || end-start>MAX_SEGMENT))return false;
      const raw=mediaKey(url.href,start,end);
      const previous=resources.get(raw);
      if(previous) {
        if (duration) previous.duration+=duration;
      } else {
        const context={frag,part:null,responseType:"arraybuffer",url:url.href,headers:{},rangeStart:start,rangeEnd:end};
        const item={context,duration,raw};
        resources.set(raw,item);
        items.push(item);
      }
      elapsed+=duration;
      return true;
    }
    for(const frag of details.fragments){
      if(!frag || (frag.initSegment && !add(frag.initSegment,0)) || !add(frag,frag.duration))return;
    }
    if(Math.abs(elapsed-details.totalduration)>0.5)return;
    return {items,resources,duration:elapsed};
  }

  function acceptable(item,data) {
    const {rangeStart,rangeEnd}=item.context;
    return data instanceof ArrayBuffer && data.byteLength>0 && data.byteLength<=MAX_SEGMENT &&
           (!rangeEnd || data.byteLength===rangeEnd-rangeStart);
  }
  function cacheable(details) {
    try {
      const control=details?.getResponseHeader?.("Cache-Control") || details?.headers?.get?.("Cache-Control");
      return !/\bno-store\b/i.test(control||"");
    } catch (_) {return false;}
  }
  function mark(job,item) {
    if (!valid(job) || item.done) return;
    item.done=true;
    if(job.pending?.item===item)job.pending=null;
    job.seconds+=item.duration;
    job.count++;
    if (job.count===job.items.length) publish(job,"ready");
    else if(job.state!=="failed")publish(job,job.state,job.reason);
  }
  async function prepare(job) {
    const s=job.session;
    const keys=job.items.map(i=>[i.raw,i.duration,i.context.frag.sn]);
    job.id=await digest(JSON.stringify([job.url||s.url,job.duration,keys]));
    if (!valid(job)) return;
    if(foreignFrame){
      // Wait for both permission to inspect pins and our own pin before
      // exposing keys to the foreground loader or opening persistent storage.
      const locks=navigator.locks;
      if(!locks?.request || !locks.query)throw new Error("storage");
      await locks.query();
      if(!valid(job))return;
      await new Promise((resolve,reject)=>{
        locks.request("yb3:"+job.id,{mode:"shared",ifAvailable:true},lock=>{
          if(!lock)throw new Error("storage");
          if(!valid(job))return;
          return new Promise(release=>{job.release=release;resolve();});
        }).then(resolve,reject);
      });
      if(!valid(job))return;
    } else navigator.locks?.request("yb3:"+job.id,{mode:"shared"},()=>
      valid(job)?new Promise(resolve=>job.release=resolve):undefined).catch(()=>{});
    await Promise.all(job.items.map(async item=>{item.key=await digest(job.id+item.raw);}));
    if (!valid(job))return;
    const saved=await inventory(job);
    if (!valid(job))return;
    for(let i=0;i<saved.length;i++) if(saved[i])mark(job,job.items[i]);
    job.prepared=true;
  }
  // Use the player's own fragment transport. Never append
  // prefetched bytes to MSE; the player itself chooses which bytes to append.
  function download(job,item,signal) {
    const s=job.session, config=s.config, loader=new config.loader(config);
    const settings={...s.options,loadPolicy:config.fragLoadPolicy?.default,
      timeout:config.fragLoadingTimeOut||20000,maxRetry:0,retryDelay:0,maxRetryDelay:0,highWaterMark:Infinity};
    let abort;
    return new Promise((resolve,reject)=>{
      const failed=()=>reject(new Error("network"));
      abort=()=>{try{loader.abort();}finally{failed();}};
      signal.addEventListener("abort",abort,{once:true});
      loader.load({...item.context,headers:{}},slow(s)?slowOptions(settings,true):settings,{
        onSuccess(response,stats,context,details) {
          if(!cacheable(details) || (job.next && response?.url!==item.context.url) ||
             !acceptable(item,response?.data))failed();
          else resolve(response.data);
        },
        onError:(error,ctx,details)=>reject(transferError(error,details)),
        onTimeout:(stats,ctx,details)=>reject(transferError(null,details,true)),onAbort:failed
      });
    }).finally(()=>{signal.removeEventListener("abort",abort);loader.destroy();});
  }
  function idle(s) {
    const v=s.video;
    return !(slow(s) && navigator.onLine===false) && !document.hidden && !s.busy && !v.seeking && !v.ended && !v.error && v.readyState>=2 &&
      v.dataset.ybRun==="1" && performance.now()-s.last>400;
  }
  async function fill(job) {
    const s=job.session, task=job.task=new AbortController();
    publish(job,"loading");
    try {
      for (const item of job.items) {
        if (item.done)continue;
        if(!valid(job) || task.signal.aborted || !idle(s))return;
        const data=job.pending?.item===item ? job.pending.data : await download(job,item,task.signal);
        if(!valid(job) || task.signal.aborted)return;
        job.retries=0;
        await write(job,item,data);
        if(job.pending?.item===item)job.pending=null;
        mark(job,item);
      }
    } catch(error){if(!task.signal.aborted)fail(job,error);}
    finally {if(job.task===task)pause(job);}
  }

  // This class is installed on this one hls.config.fLoader only. A slow
  // IndexedDB read falls through to the original loader, as does any miss.
  function wrapper(s) {
    return class YBFragmentLoader {
      constructor(config) {
        this.delegate=new config.loader(config);
        this.stats=this.delegate.stats;
      }
      getCacheAge(){return this.delegate.getCacheAge?.()??null;}
      getResponseHeader(name){return this.delegate.getResponseHeader?.(name)??null;}
      abort(){
        if(this.stopRead){
          this.stopRead();
          this.stats.aborted=true;
          this.callbacks.onAbort?.(this.stats,this.context,null);
        }else this.delegate.abort();
        this.end?.();
      }
      destroy(){
        this.stopRead?.();
        this.end?.();
        this.delegate.destroy();
        this.callbacks=this.context=null;
      }
      load(context,options,callbacks){
        this.context=context;
        this.callbacks=callbacks;
        const job=s.job, frag=context.frag;
        const item=job && valid(job) && frag?.type==="main" && !context.part && !frag.encrypted &&
          context.responseType==="arraybuffer" && !Object.keys(context.headers||{}).length &&
          job.resources.get(mediaKey(context.url,context.rangeStart,context.rangeEnd));
        if(!item)return this.delegate.load(context,options,callbacks);
        s.options=options;
        s.busy++;
        pause(job);
        pause(s.next);
        const done=this.end=()=>{
          if(this.end){this.end=null;s.busy--;s.last=performance.now();}
        };
        const network=()=>{
          const forwarded={...callbacks,
            onSuccess(response,stats,ctx,details,...rest){
              done();
              const data=response.data;
              if(item.key && !item.done && valid(job) && job.state!=="failed" &&
                acceptable(item,data) && cacheable(details)){
                // hls.js may transfer its ArrayBuffer immediately to a worker.
                write(job,item,data.slice(0)).then(()=>mark(job,item),error=>fail(job,error));
              }
              callbacks.onSuccess(response,stats,ctx,details,...rest);
            }
          };
          for(const name of ["onAbort","onError","onTimeout"])if(callbacks[name])
            forwarded[name]=(...args)=>{done();callbacks[name](...args);};
          try{this.delegate.load(context,valid(job) && slow(s)?slowOptions(options,false):options,forwarded);}
          catch(e){done();throw e;}
        };
        if(!item.key || (job.prepared && !item.done) ||
           (foreignFrame && (!job.release || (!job.prepared && job.state==="failed"))))return network();
        const finish=data=>{
          if(!this.stopRead)return;
          this.stopRead();
          if(!valid(job) || !acceptable(item,data))return network();
          done();
          mark(job,item);
          const end=performance.now(), start=Math.max(0,end-100);
          const stats=this.stats;
          Object.assign(stats,{loaded:data.byteLength,total:data.byteLength,aborted:false,
            trequest:start,tfirst:start,tload:end});
          if(stats.loading)Object.assign(stats.loading,{start,first:start,end});
          s.video.dataset.ybCacheHits=String(++s.hits);
          callbacks.onSuccess({url:context.url,data},stats,context,null);
        };
        // Match the site adapters. No delay on a completed miss or error.
        const timer=setTimeout(finish,navigator.onLine===false?3000:slow(s)?650:120);
        this.stopRead=()=>{clearTimeout(timer);this.stopRead=null;};
        read(item.key).then(finish,()=>finish());
      }
    };
  }

  const adSelector=".vjs-ad-playing,.vjs-ad-loading,.ad-showing,.ima-ad-container,.jw-flag-ads,.preroll,.vast-ad,.advertisement,.ad-container,.ad-player,.vjs-ad-available,.ad-video,[data-ad-playing='true'],[data-ad],[data-ad-slot]";
  function suitable(v,h) {
    if (!v || !v.isConnected || v.dataset.ybMain!=="1" || v.mediaKeys || v.srcObject ||
        protectedVideo.has(v) || v.closest(adSelector) || !h || h.media!==v || !h.config || !h.url ||
        h.config.emeEnabled || h.config.widevineLicenseUrl || h.config.drmSystems?.["com.widevine.alpha"] ||
        (v.currentSrc && !v.currentSrc.startsWith("blob:")) ||
        !Object.keys(limits).every(k=>typeof h.config[k]==="number") ||
        typeof h.attachMedia!=="function" || typeof h.on!=="function")return false;
    return true;
  }
  function detailsOf(h) {
    const levels=h.levels;
    if(!levels?.length)return;
    return (levels[h.loadLevel] || levels[h.currentLevel] || (levels.length===1 && levels[0]))?.details;
  }
  function apply(s,k,value) {
    if(!Object.hasOwn(s.initial,k))s.initial[k]=Object.getOwnPropertyDescriptor(s.config,k);
    s.config[k]=value;
    s.applied[k]=value;
  }
  function restore(s,k) {
    if(!Object.hasOwn(s.applied,k))return;
    try {
      if(s.config[k]===s.applied[k]){
        if(s.initial[k])Object.defineProperty(s.config,k,s.initial[k]);
        else delete s.config[k];
      }
    }catch(_){}
    delete s.applied[k];
    delete s.initial[k];
  }
  function detach() {
    const s=current;
    if(!s)return;
    current=null;
    cancel(s);
    for(const key of Object.keys(s.applied))restore(s,key);
    delete s.video.dataset.ybHlsTarget;
  }
  function mayCache(s) {
    const h=s.hls, c=s.config;
    return s.video.dataset.ybDisk==="on" && !c.progressive && !c.xhrSetup && !c.fetchSetup &&
      !h.userConfig?.loader && !h.userConfig?.fLoader && (!c.fLoader || c.fLoader===s.applied.fLoader) &&
      typeof c.loader==="function" && !h.audioTracks?.some(a=>a.url) &&
      (!h.constructor?.DefaultConfig?.loader || c.loader===h.constructor.DefaultConfig.loader);
  }
  function update(v,h,d) {
    if (current && (current.video!==v || current.hls!==h || current.url!==h?.url ||
        current.details!==d || !suitable(v,h)))detach();
    if (!current) {
      if(!suitable(v,h) || !d || d.totalduration<60 || d.dateRanges && Object.keys(d.dateRanges).some(k=>
          /interstitial|advert|scte|preroll|midroll/i.test(k+" "+d.dateRanges[k]?.class)))return;
      const media=plan(d);
      if(!media)return;
      current={video:v,hls:h,url:h.url,details:d,media,config:h.config,initial:{},applied:{},
        busy:0,last:performance.now(),hits:0};
      for(const [key,value] of Object.entries(limits))apply(current,key,value);
      v.dataset.ybHlsTarget="600";
    }
    const s=current;
    if(!mayCache(s)){
      cancel(s);
      restore(s,"fLoader");
      return;
    }
    if(!s.job){
      const job=s.job={...s.media,session:s,seconds:0,count:0};
      for(const item of job.items){item.done=false;delete item.key;}
      s.hits=0;
      apply(s,"fLoader",wrapper(s));
      publish(job,"waiting");
      prepare(job).catch(error=>fail(job,error));
    }
    const job=s.job;
    drive(job);
    const url=job.state==="ready" && s.video.dataset.ybNext==="on" && nextUrl(s);
    if(s.next && s.next.url!==url)cancelNext(s);
    if(!url)return;
    if(!s.next && idle(s)) {
      s.next={next:true,session:s,url,seconds:0,count:0};
      publish(s.next,"waiting");
    }
    if(s.next)drive(s.next);
  }


  function nextUrl(s) {
    try {
      const links=document.querySelectorAll('link[rel~="next" i][href],a[rel~="next" i][href]');
      const urls=new Set();
      for(const link of links){
        if(link.hasAttribute("download") || link.closest(adSelector))return;
        const url=new URL(link.href);
        if(url.origin!==location.origin || url.username || url.password ||
           !/\.m3u8$/i.test(url.pathname) || /(?:^|[./_-])(?:ads?|vast|preroll|midroll)(?:[./_-]|$)/i.test(url.pathname))return;
        url.hash="";
        urls.add(url.href);
      }
      if(urls.size!==1 || urls.has(s.url.split("#")[0]))return;
      return urls.values().next().value;
    } catch(_){}
  }

  // The detached parser gets one ordinary media playlist, never a master,
  // key, alternate track, live stream or advertising directive. Allow only
  // the simple VOD subset, before hls.js can process any secondary URI.
  function plainPlaylist(raw) {
    if(typeof raw!=="string" || raw.length>2000000 || !/^#EXTM3U\s/.test(raw) ||
       !/^#EXT-X-ENDLIST\s*$/m.test(raw) || !/^#EXTINF:/m.test(raw))return false;
    return raw.split(/\r?\n/).every(row=>{
      row=row.trim();
      return !row.startsWith("#") ||
        /^#(?:EXTM3U$|EXTINF:|EXT-X-(?:ENDLIST$|INDEPENDENT-SEGMENTS$|PLAYLIST-TYPE:VOD$|(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|MAP|BYTERANGE|PROGRAM-DATE-TIME):))/.test(row);
    });
  }
  async function parseNext(job) {
    const s=job.session, Hls=window.Hls, c=s.config;
    const unsupported=new Error("unsupported"), network=new Error("network");
    if(typeof Hls!=="function" || s.hls.constructor!==Hls || !Hls.Events?.MANIFEST_LOADED ||
       !mayCache(s) || c.pLoader || c.cmcd ||
       !Hls.DefaultConfig || c.loader!==Hls.DefaultConfig.loader || Hls.DefaultConfig.fLoader ||
       Hls.DefaultConfig.pLoader || Hls.DefaultConfig.xhrSetup || Hls.DefaultConfig.fetchSetup ||
       Hls.DefaultConfig.emeEnabled || !navigator.locks?.request)throw unsupported;
    const task=job.task=new AbortController();
    let parser, timer;
    publish(job,"loading");
    try {
      const media=await new Promise((resolve,reject)=>{
        let requested=false;
        class OnePlaylist extends c.loader {
          load(ctx,opts,cb) {
            if(requested || ctx.type!=="manifest" || ctx.url!==job.url || !valid(job))return reject(unsupported);
            requested=true;
            super.load(ctx,slow(s)?slowOptions(opts,true):opts,{...cb,
              onError:(error,ctx,details)=>reject(transferError(error,details)),
              onTimeout:(stats,ctx,details)=>reject(transferError(null,details,true)),
              onSuccess(response,stats,context,details,...args){
                if(!valid(job) || task.signal.aborted || response.url!==job.url ||
                   !cacheable(details) || !plainPlaylist(response.data))return reject(unsupported);
                cb.onSuccess(response,stats,context,details,...args);
              }
            });
          }
        }
        parser=new Hls({autoStartLoad:false,enableWorker:false,enableInterstitialPlayback:false,
          startFragPrefetch:false,enableWebVTT:false,pLoader:OnePlaylist});
        timer=setTimeout(()=>reject(transferError(null,null,true)),slow(s)?125000:15000);
        task.signal.addEventListener("abort",()=>reject(network),{once:true});
        parser.on(Hls.Events.ERROR,()=>reject(network));
        parser.on(Hls.Events.MANIFEST_LOADED,(_,data)=>{
          try{
            const d=data.levels?.length===1 && data.levels[0].details;
            if(!d || d.totalduration<60 || data.sessionKeys?.length || data.audioTracks?.length ||
               data.subtitles?.length || Object.keys(d.dateRanges||{}).length)return reject(unsupported);
            const media=plan(d);
            if(!media || media.items.some(i=>{
              const url=new URL(i.context.url);
              return url.origin!==location.origin ||
                /(?:^|[./_-])(?:ads?|vast|preroll|midroll)(?:[./_-]|$)/i.test(url.pathname);
            }))return reject(unsupported);
            resolve(media);
          }catch(_){reject(unsupported);}
        });
        parser.loadSource(job.url);
      });
      if(task.signal.aborted || !valid(job))return;
      job.retries=0;
      Object.assign(job,media);
      publish(job,"waiting");
      await prepare(job);
    } catch(e){if(!task.signal.aborted)fail(job,e);}
    finally{
      clearTimeout(timer);
      try{parser?.destroy();}catch(_){}
      if(job.task===task)pause(job);
    }
  }
  async function checkSpace(job) {
    job.pollAt=performance.now()+2000;
    const pending=job.pending;
    try{
      const locks=await navigator.locks.query();
      const held=new Set(locks.held.map(l=>l.name));
      if(valid(job) && job.pending===pending && job.state==="failed" &&
          [...pending.blocked].some(id=>!held.has("yb3:"+id)))publish(job,"waiting");
    }catch(error){
      if(foreignFrame && job.pending===pending && job.state==="failed")fail(job,error);
    }
  }
  function drive(job) {
    // The same scheduler drives first attempts and retries. No delayed
    // callbacks can restart a cancelled job or compete with active playback.
    if(job.state==="ready"){job.retryAt=0;return;}
    if(job.retryAt && !slow(job.session))return fail(job,new Error("network"));
    if(slow(job.session) && navigator.onLine===false){
      pause(job);
      if(job.state==="waiting" && job.reason!=="offline")publish(job,"waiting","offline");
      return;
    }
    if(job.reason==="offline"){
      job.retryAt=0;
      publish(job,"waiting");
    }
    if(job.retryAt && performance.now()<job.retryAt)return;
    job.retryAt=0;
    if(job.state==="failed" && job.pending && cacheLimit(job.session.video)>job.pending.limit)
      publish(job,"waiting");
    if(!idle(job.session)){pause(job);return;}
    if(job.state==="failed" && job.pending?.blocked && performance.now()>=job.pollAt)checkSpace(job);
    if(job.task || job.starting || job.state!=="waiting" || performance.now()<job.delayUntil)return;
    if(job.next && !job.items){parseNext(job).catch(e=>fail(job,e));return;}
    if(!job.prepared)return;
    if(!foreignFrame && !navigator.locks?.request){fill(job);return;}
    // One background fill per media identity across tabs. A waiting tab
    // checks the index again after acquiring the lock, without redownloading.
    job.starting=true;
    startFill(job).catch(e=>fail(job,e)).finally(()=>{job.starting=false;});
  }
  async function startFill(job) {
    return navigator.locks.request("yb3-fill:"+job.id,{ifAvailable:true},async lock=>{
      if(!valid(job))return;
      if(!lock){job.delayUntil=performance.now()+1500;job.rescan=true;return;}
      if(job.rescan) {
        const saved=await inventory(job);
        if(!valid(job))return;
        for(let i=0;i<saved.length;i++)if(saved[i])mark(job,job.items[i]);
        job.rescan=false;
      }
      if(valid(job) && job.state==="waiting" && idle(job.session))await fill(job);
    });
  }

  function patch(Hls) {
    const proto=Hls?.prototype;
    if(!proto || typeof Hls.isSupported!=="function" || patched.has(proto) || typeof proto.attachMedia!=="function")return;
    const original=proto.attachMedia;
    function attached(...args) {
      const result=Reflect.apply(original,this,args);
      if(!disabled){
        const v=this.media || args[0]?.media || args[0];
        if(v instanceof HTMLVideoElement) {
          known.set(v,this);
          queueMicrotask(refresh);
        }
      }
      return result;
    }
    try {proto.attachMedia=attached;patched.set(proto,{original,attached});}catch(_){}
  }
  function lookup(v) {
    if(!v)return;
    const test=get=>{try{const h=get();if(h?.media===v)return h;}catch(_){}};
    return test(()=>known.get(v)) || test(()=>v.hls) || test(()=>v._hls) ||
      test(()=>window.hls) || test(()=>window.engine) || test(()=>window.hlsInstance) || test(()=>window.player?.hls) ||
      test(()=>window.player?.hlsjs) || test(()=>window.player?.tech_?.hlsjs) ||
      test(()=>v.closest(".video-js")?.player?.tech_?.hlsjs);
  }
  function refresh() {
    if(disabled)return;
    try{
      const v=document.querySelector('video[data-yb-main="1"]');
      patch(window.Hls);
      const h=lookup(v);
      update(v,h,h&&detailsOf(h));
    }catch(_){detach();}
  }
  // Observe a late UMD Hls export so synchronous attachMedia calls made by
  // page startup scripts can be remembered before the video is selected.
  let assigned, getter, setter;
  if(!("Hls" in window)) {
    getter=()=>assigned;
    setter=value=>{assigned=value;try{patch(value);}catch(_){}};
    try{Object.defineProperty(window,"Hls",{configurable:true,enumerable:true,get:getter,set:setter});}catch(_){}
  }
  function protection(e) {
    if(!(e.target instanceof HTMLVideoElement))return;
    if(e.type==="encrypted")protectedVideo.add(e.target);
    else protectedVideo.delete(e.target);
    refresh();
  }
  function retry() {
    const s=current;
    if(!s)return;
    const job=s.job?.state==="failed"?s.job:s.next;
    if(job?.state!=="failed")return;
    if(job.pending)publish(job,"waiting");
    else if(job.next)cancelNext(s);
    else cancel(s);
    refresh();
  }
  function stop() {
    disabled=true;
    clearInterval(timer);
    observer.disconnect();
    for(const [target,name,fn] of listeners)target.removeEventListener(name,fn,true);
    detach();
    for(const [proto,{original,attached}] of patched) {
      try{if(proto.attachMedia===attached)proto.attachMedia=original;}catch(_){}
    }
    const desc=Object.getOwnPropertyDescriptor(window,"Hls");
    if(getter && desc?.get===getter && desc?.set===setter) {
      if(assigned===undefined)delete window.Hls;
      else Object.defineProperty(window,"Hls",{configurable:true,enumerable:true,writable:true,value:assigned});
    }
    dbPromise?.then(db=>db.close(),()=>{});
    delete window[token];
  }
  const listeners=[
    [document,"yb-universal-off",stop],[document,"yb-universal-retry",retry],
    [document,"visibilitychange",refresh],[document,"seeking",refresh],
    [document,"encrypted",protection],[document,"emptied",protection],[document,"loadedmetadata",refresh],
    [window,"online",refresh],[window,"offline",refresh],
    [window,"pagehide",detach],[window,"pageshow",refresh]
  ];
  for(const [target,name,fn] of listeners)target.addEventListener(name,fn,true);
  const observer=new MutationObserver(refresh);
  observer.observe(document,{subtree:true,attributes:true,attributeFilter:["data-yb-main","data-yb-disk","data-yb-run","data-yb-next","data-yb-cache-mi-b","data-yb-slow"]});
  const timer=setInterval(refresh,250);
  refresh();
}
