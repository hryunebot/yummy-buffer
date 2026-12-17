(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const defaults = { showCounter: true, autoHideCounter: true, showTimeline: true, recoverVideo: true,
    slowNetwork: true, cacheFullEpisode: true, prefetchNext: true, compactMode: false };
  const status = document.getElementById("status");
  ybApi.storage.local.get(defaults).then(values => {
    for (const key of Object.keys(defaults)) {
      const checkbox = document.getElementById(key);
      if (!checkbox) continue;
      checkbox.checked = values[key] === true;
      checkbox.addEventListener("change", async () => {
        checkbox.disabled = true;
        try {
          await ybApi.storage.local.set({ [key]: checkbox.checked });
          status.textContent = "Збережено";
        } catch {
          checkbox.checked = !checkbox.checked;
          status.textContent = "Не вдалося зберегти налаштування";
        } finally { checkbox.disabled = false; }
      });
    }
  }).catch(() => { status.textContent = "Не вдалося прочитати налаштування"; });
})();

(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const select = document.getElementById("cacheLimitMiB");
  if (!select?.options) return;
  const status = document.getElementById("cacheLimitNote");
  const normalize = n => [512,1024,2048,4096,8192].includes(n) ? n : 2048;
  let saved = 2048, changed = false;
  function display(value) {
    saved = normalize(value);
    select.value = String(saved);
  }
  select.addEventListener("change", async () => {
    const next = normalize(Number(select.value));
    const previous = saved;
    select.disabled = true;
    try {
      await ybApi.storage.local.set({cacheLimitMiB:next});
      display(next);
      status.textContent = next < previous
        ? "Збережено. Кеш зменшиться під час наступних записів."
        : "Збережено для кожного сховища плеєра.";
    } catch {
      display(saved);
      status.textContent = "Не вдалося змінити ліміт. Спробуйте ще раз.";
    } finally { select.disabled = false; }
  });
  ybApi.storage.onChanged.addListener((diff,area) => {
    if (area !== "local" || !diff.cacheLimitMiB) return;
    changed = true;
    display(diff.cacheLimitMiB.newValue);
  });
  ybApi.storage.local.get({cacheLimitMiB:2048}).then(data => {
    if (!changed) display(data.cacheLimitMiB);
    select.disabled = false;
  }).catch(() => { status.textContent = "Не вдалося прочитати ліміт кешу."; });
})();

(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const select=document.getElementById("prefetchCount");
  if (!select?.options) return;
  const help=document.getElementById("prefetchHint");
  const inputs=["prefetchNext","cacheFullEpisode"];
  let saved=1, loading=true, saving=false;
  const values={prefetchNext:true,cacheFullEpisode:true};
  function render() {
    const enabled=values.prefetchNext && values.cacheFullEpisode;
    select.disabled=loading || saving || !enabled;
    select.value=String(saved);
    help.textContent=!enabled ? "Увімкніть кешування серії та підготовку наступної." :
      "По одній, після поточної. Кілька серій підтримують сумісні плеєри Ямі, YummyAnime.TV та AniTube.";
  }
  function read(data) {
    if ("prefetchCount" in data) {
      const n=data.prefetchCount;
      saved=Number.isInteger(n) && n>=1 && n<=5 ? n:1;
    }
    for (const key of inputs) if (key in data) values[key]=data[key]!==false;
    render();
  }
  select.addEventListener("change",async()=>{
    const n=Number(select.value);
    if (saving || !Number.isInteger(n) || n<1 || n>5) return;
    saving=select.disabled=true;
    try {
      await ybApi.storage.local.set({prefetchCount:n});
      saved=n;
      document.getElementById("status").textContent="Збережено";
    } catch {
      document.getElementById("status").textContent="Не вдалося змінити кількість серій";
    } finally {saving=false;render();}
  });
  ybApi.storage.onChanged.addListener((changes,area)=>{
    if (area!=="local")return;
    const patch={};
    for (const k of ["prefetchCount",...inputs]) if (changes[k]) patch[k]=changes[k].newValue;
    if (Object.keys(patch).length) read(patch);
  });
  ybApi.storage.local.get({...values,prefetchCount:1}).then(data=>{
    loading=false;read(data);
  }).catch(()=>{help.textContent="Не вдалося прочитати налаштування.";});
})();
(() => {
  const api=globalThis.browser?.runtime?.id?globalThis.browser:globalThis.chrome;
  const box=document.querySelector("#pins");
  const note=box.querySelector("p");
  const [toggle,release,clear]=box.querySelectorAll("button");
  let last,tab;
  const size=n=>(n/1048576).toFixed(1)+" МіБ";
  async function send(action) {
    for (const b of [toggle,release,clear]) b.disabled=true;
    try {
      tab??=(await api.tabs.query({active:true,currentWindow:true}))[0].id;
      const r=await api.tabs.sendMessage(tab,{type:"yb:manage",action,id:last?.id});
      if (!r?.id) throw Error();
      last=r;
      box.hidden=false;
      toggle.textContent=r.pin?"Відкріпити":r.next?"Закріпити цю й наступну":"Закріпити цю серію";
      release.hidden=!r.count;
      const warn=r.full||r.bytes>=r.limit||r.estimate>r.limit;
      note.style.color=warn?"#ffbd88":"";
      note.textContent=(action==="clear"?"Очищено. Активні плеєри можуть знову наповнювати кеш. ":"")+
        "Зайнято в плеєрі "+size(r.bytes)+" з "+size(r.limit)+". "+
        (r.estimate?"Оцінка "+(r.next?"двох серій":"серії")+" ≈ "+size(r.estimate)+". ":"Розмір ще невідомий. ")+
        (warn?"Місця може не вистачити. ":"")+
        (r.next?"":"Наступну серію не визначено. ")+"Захист від витіснення не резервує місце. Груп закріплено: "+r.count+".";
      for (const b of [toggle,release,clear]) b.disabled=false;
    } catch { if(last) note.textContent="Відкрийте плеєр і повторно відкрийте меню."; }
  }
  toggle.onclick=()=>send(last.pin?"release":"pin");
  release.onclick=()=>{if(confirm("Відкріпити всі серії цього плеєра?"))send("all");};
  clear.onclick=()=>{if(confirm("Видалити кеш відео й закріплення цього плеєра? Історію та налаштування буде збережено."))send("clear");};
  document.querySelector("#cacheLimitMiB").addEventListener("change",()=>setTimeout(()=>send("status"),350));
  send("status");
})();
