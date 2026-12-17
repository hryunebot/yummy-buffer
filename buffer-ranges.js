((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YummyBufferRanges = api;
})(globalThis, () => {
  "use strict";

  const MAX_COUNTER_GAP_SECONDS = 0.1;
  const SEAM_MARGIN_SECONDS = 0.05;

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
    if (ranges.length === 0) return { ahead: 0, behind: 0 };

    let [start, end] = ranges[0];
    for (let index = 1; index < ranges.length; index++) {
      const [nextStart, nextEnd] = ranges[index];
      if (nextStart <= end + MAX_COUNTER_GAP_SECONDS) {
        end = Math.max(end, nextEnd);
        continue;
      }
      if (position <= end) break;
      start = nextStart;
      end = nextEnd;
    }

    if (start <= position && position <= end) {
      return { ahead: end - position, behind: position - start };
    }
    return { ahead: 0, behind: 0 };
  }

  function seamTarget(ranges, position) {
    for (let index = 1; index < ranges.length; index++) {
      const [previousStart, previousEnd] = ranges[index - 1];
      const [nextStart, nextEnd] = ranges[index];
      if (position < previousStart || position < previousEnd - SEAM_MARGIN_SECONDS) break;
      // After a seek the clock can land on the first sample of the new
      // range and stall there. Only the watchdog calls this after a stall.
      if (position > nextStart + SEAM_MARGIN_SECONDS / 2 || nextStart <= previousEnd) continue;
      const target = nextStart + SEAM_MARGIN_SECONDS;
      if (nextStart <= previousEnd + MAX_COUNTER_GAP_SECONDS && target < nextEnd) return target;
      break;
    }
    return null;
  }

  // Combine coverage only for the timeline. The playback counter and recovery
  // logic still need the actual media buffer, including its gaps.
  function merge(memory, disk) {
    if (!disk.length) return memory;
    const result = [];
    for (const [start, end] of [...memory, ...disk].sort((a, b) => a[0] - b[0])) {
      const last = result[result.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else result.push([start, end]);
    }
    return result;
  }

  function percentages(ranges, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    return ranges.map(([start, end]) => ({
      left: 100 * start / duration,
      width: 100 * (end - start) / duration,
    }));
  }

  return Object.freeze({ read, around, seamTarget, merge, percentages });
});
