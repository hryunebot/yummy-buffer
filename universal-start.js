(() => {
  "use strict";
  // A player approved for its own tab can be embedded on unrelated sites.
  // Cross-origin use requires an exact document injection by the worker.
  const start = ybStartHlsV3;
  try { window.ybStartHlsV3 = undefined; } catch (_) {}
  try {
    for (let frame=window; frame!==frame.parent; frame=frame.parent) {
      if (frame.parent.location.origin!==location.origin) return;
    }
    if (Array.from(location.ancestorOrigins||[]).some(origin=>origin!==location.origin))return;
  } catch (_) {return;}
  start();
})();
