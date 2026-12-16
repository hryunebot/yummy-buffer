(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const {host, builtin, pattern, valid, clean, key} = YBUniversal;
  const $ = id => document.getElementById("yb-"+id);
  const notify = s => { $("result").textContent = s; };
  let tab, site, list = [], temporary = false, busy = false;
  function button(label, handler, id) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label;
    if (id) b.id = "yb-" + id;
    b.addEventListener("click",handler);
    return b;
  }
  function row(h, allowed, frame) {
    const d = document.createElement("div");
    d.className = "yb-row";
    const name = document.createElement("span");
    name.textContent = (frame ? "Фрейм · " : "") + h;
    d.append(name, button(allowed ? "Вимкнути" : "Дозволити", () => change(h, allowed ? "off" : "on")));
    return d;
  }
  async function change(h, mode) {
    if (busy) return;
    if (!valid(h)) return notify(builtin(h) ? "Вже є вбудована підтримка." : "Вкажіть точний домен HTTPS без маски, порту та облікових даних.");
    busy = true;
    try {
      if (mode === "on" && !await ybApi.permissions.request({origins:[pattern(h)]})) return notify("Доступ не надано.");
      const result = await ybApi.runtime.sendMessage({type:"yb3:change", host:h, mode, tabId:site === h ? tab.id : null});
      if (!result?.ok) throw Error();
      $("address").value = "";
      notify(result.permissionKept ? "Режим вимкнено. Браузер залишив дозвіл на домен." : mode === "off" ? "Вимкнено." : mode === "once" ? "Увімкнено до перезавантаження." :
        (result.reload || h !== site) ? "Дозволено. Оновіть сторінку з відео." : "Увімкнено. Для вже відкритого HLS або фреймів оновіть сторінку.");
      await draw();
    } catch { await draw().catch(()=>{}); notify("Не вдалося змінити доступ. Відкрийте меню на вкладці з відео й повторіть."); }
    finally { busy = false; }
  }
  async function draw() {
    const data = await ybApi.storage.local.get([key,"yb3:remember"]);
    list = clean(data[key]);
    $("remember").checked = data["yb3:remember"] !== false;
    $("list").replaceChildren(...list.map(h => row(h,true,false)));
    $("host").textContent = site || "Оберіть сторінку HTTPS";
    const on = list.includes(site);
    const builtinHere = site && builtin(site);
    let info;
    if (site && !builtinHere) {
      try {
        [info] = await ybApi.scripting.executeScript({target:{tabId:tab.id},func:() => ({
          once:globalThis.__yb3session?.once === true,
          frames:[...document.querySelectorAll("iframe[src]")].filter(f => f.clientWidth >= 240 && f.clientHeight >= 130)
            .slice(0,16).map(f => { try { return new URL(f.src).origin; } catch { return ""; } })
        })});
      } catch {}
    }
    temporary = !!info?.result?.once;
    $("actions").replaceChildren();
    $("frames").replaceChildren();
    $("mode").textContent = builtinHere ? "Вбудовано" : on ? "Увімкнено" : temporary ? "Разово" : "Вимкнено";
    $("tip").textContent = builtinHere ? "Працює профіль сайту. Налаштування відтворення нижче." :
      !site ? "Можна також додати домен у керуванні сайтами." :
      on ? "Запустіть відео. Для сумісного HLS мета буфера ±10 хв. Для MP4 обсяг визначає браузер." :
      "Разовий доступ діє до оновлення сторінки, без збереження позиції та кешу на диску.";
    if (!site || builtinHere) return;
    if (on) $("actions").append(button("Вимкнути на сайті",() => change(site,"off"),"disable"));
    else {
      $("actions").append(button("Увімкнути на сайті",() => change(site,"on"),"enable"));
      if (temporary) $("actions").append(button("Зупинити",async () => {
        await ybApi.tabs.sendMessage(tab.id,{type:"yb3:stop"},{frameId:0}).catch(() => {});
        await draw();
      },"stop"));
      else $("actions").append(button("Лише зараз",() => change(site,"once"),"once"));
    }
    const frames = clean((info?.result?.frames || []).map(host)).filter(h => h !== site);
    if (on) for (const h of frames) $("frames").append(row(h,list.includes(h),true));
  }
  $("add").addEventListener("submit",e => {
    e.preventDefault();
    const text = $("address").value.trim();
    change(host(text.includes("://") ? text : "https://"+text),"on");
  });
  $("remember").addEventListener("change",() => ybApi.storage.local.set({"yb3:remember":$("remember").checked}));
  $("forget").addEventListener("click", async () => {
    const keys = Object.keys(await ybApi.storage.local.get(null)).filter(k => k.startsWith("yb3:pos:"));
    await ybApi.storage.local.remove(keys);
    notify("Збережені позиції Universal очищено.");
  });
  (async () => {
    const q = new URLSearchParams(location.search).get("tab");
    tab = q && /^\d+$/.test(q) ? await ybApi.tabs.get(+q) : (await ybApi.tabs.query({active:true,currentWindow:true}))[0];
    site = host(tab?.url);
    if (Number.isInteger(tab?.id) && (!site || builtin(site))) {
      const url = await globalThis.YBPopupTitle(tab.id).catch(() => null);
      if (!site && url) site = host(url);
    }
    await draw();
  })().catch(() => notify("Не вдалося визначити вкладку."));
})();
