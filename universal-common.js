(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  const known = [...new Set(ybApi.runtime.getManifest().content_scripts.flatMap(s => s.matches.map(m => m.split("/")[2])))];
  function host(url) {
    try {
      const u = new URL(url);
      if (u.protocol === "https:" && !u.username && !u.password && !u.port && u.hostname.length <= 253 &&
          u.hostname.split(".").every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x))) return u.hostname;
    } catch {}
    return "";
  }
  const builtin = h => known.some(k => k === h || (k.startsWith("*.") && h.endsWith(k.slice(1))));
  const pattern = h => "https://" + h + "/*";
  const valid = h => !!h && typeof h === "string" && host(pattern(h)) === h && !builtin(h);
  const clean = a => Array.isArray(a) ? [...new Set(a.filter(valid))].sort() : [];
  globalThis.YBUniversal = {host, builtin, pattern, valid, clean, key: "yb3:domains"};
})();
