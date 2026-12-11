((root, factory) => {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./buffer-ranges.js"));
  } else {
    root.YummyFrameWatchdog = factory(root.YummyBufferRanges);
  }
})(globalThis, (bufferRanges) => {
  "use strict";

  const EDGE_MARGIN = 0.05;
  const MAX_SEAM_GAP = 0.25;

  function recoveryTarget(ranges, position, step) {
    let edge = position;
    for (const [start, end] of ranges) {
      if (end <= position) continue;
      if (start <= position) {
        const target = Math.min(position + step, end - EDGE_MARGIN);
        if (target - position >= EDGE_MARGIN) return target;
        edge = end;
        continue;
      }
      if (start - edge <= MAX_SEAM_GAP && end - start >= step + EDGE_MARGIN) {
        return start + step;
      }
      break;
    }
    return null;
  }

  class FrameWatchdog {
    constructor() { this.reset(); }

    reset() {
      this.hasFrame = false;
      this.lastFrameAt = 0;
      this.framePosition = 0;
      this.lastPosition = null;
      this.lastProgressAt = 0;
      this.seekAt = -Infinity;
      this.lastRecoveryAt = -Infinity;
      this.attempts = 0;
    }

    frame(now, position) {
      this.hasFrame = true;
      this.lastFrameAt = now;
      this.framePosition = position;
      this.attempts = 0;
    }

    seek(now, position) {
      this.seekAt = now;
      this.lastFrameAt = now;
      this.framePosition = position;
      this.lastPosition = position;
      this.lastProgressAt = now;
    }

    check(sample) {
      const { now, position, duration, paused, seeking, visible, readyState, ranges } = sample;
      if (!Number.isFinite(now) || !Number.isFinite(position)) return null;
      const previous = this.lastPosition;
      this.lastPosition = position;
      if (position !== previous) this.lastProgressAt = now;
      if (paused || seeking || !visible) {
        this.lastProgressAt = now;
        this.lastFrameAt = now;
        this.framePosition = position;
        return null;
      }
      // Normal playback must have rendered frames before we can call it frozen.
      if (!this.hasFrame || previous === null || position < previous) return null;
      if (Number.isFinite(duration) && duration - position < 0.2) return null;
      if (now - this.seekAt < 1500 || now - this.lastFrameAt < 1200) return null;
      const stalled = position === previous;
      if (stalled && now - this.lastProgressAt < 1200) return null;
      if (!stalled && (readyState < 2 || position - this.framePosition < 0.5)) return null;
      // Two attempts at most until a newly presented frame confirms recovery.
      if (this.attempts >= 2 || now - this.lastRecoveryAt < 10000) return null;
      const target = stalled
        ? bufferRanges.seamTarget(ranges, position)
        : recoveryTarget(ranges, position, this.attempts === 0 ? 0.15 : 0.35);
      if (target === null) return null;
      this.attempts++;
      this.lastRecoveryAt = now;
      this.lastFrameAt = now;
      this.framePosition = position;
      return target;
    }
  }

  return Object.freeze({ FrameWatchdog });
});
