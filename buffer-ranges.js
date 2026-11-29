((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YummyBufferRanges = api;
})(globalThis, () => {
  "use strict";

  function read(buffered, duration = Infinity) {
    const limit = Number.isFinite(duration) && duration >= 0 ? duration : Infinity;
    const result = [];
    for (let i = 0; i < buffered.length; i++) {
      const start = Math.max(0, Math.min(limit, buffered.start(i)));
      const end = Math.max(0, Math.min(limit, buffered.end(i)));
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) result.push([start, end]);
    }
    return result;
  }

  function around(ranges, position) {
    for (const [start, end] of ranges) {
      if (start <= position && position <= end) {
        return { ahead: end - position, behind: position - start };
      }
    }
    return { ahead: 0, behind: 0 };
  }

  function percentages(ranges, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    return ranges.map(([start, end]) => ({
      left: 100 * start / duration,
      width: 100 * (end - start) / duration,
    }));
  }

  return Object.freeze({ read, around, percentages });
});
