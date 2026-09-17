import type { Quality } from "./settings";

/**
 * Adaptive quality governor for Event Mode.
 *
 * Hand detection and the visual scenes share one GPU. On integrated graphics a heavy scene can double detection
 * time (measured on an Intel UHD 620: ~38 ms → ~120 ms per frame), which makes the cursor feel laggy. The
 * governor watches tracking FPS and render frame time and steps visual cost down (scene quality first, then
 * render resolution) until tracking is healthy again, and steps back up when there is headroom. The operator's
 * saved settings are the ceiling and are never modified.
 */

export const MAX_QUALITY_LEVEL = 5;

const QUALITY_ORDER: Quality[] = ["low", "medium", "high"];
const minQuality = (a: Quality, b: Quality) => QUALITY_ORDER[Math.min(QUALITY_ORDER.indexOf(a), QUALITY_ORDER.indexOf(b))];

/** Effective quality/resolution for a governor level (0 = operator settings unchanged). */
export function applyQualityLevel(level: number, quality: Quality, renderScale: number): { quality: Quality; renderScale: number } {
  const caps: Array<{ quality: Quality; scale: number }> = [
    { quality: "high", scale: 1 },
    { quality: "medium", scale: 1 },
    { quality: "low", scale: 1 },
    { quality: "low", scale: 0.75 },
    { quality: "low", scale: 0.6 },
    { quality: "low", scale: 0.5 },
  ];
  const cap = caps[Math.max(0, Math.min(MAX_QUALITY_LEVEL, level))];
  return { quality: minQuality(quality, cap.quality), renderScale: Math.min(renderScale, cap.scale) };
}

/** Low-latency performance mode starts from this governor level (low quality, 60% resolution). */
export const LOW_LATENCY_FLOOR = 4;

export interface GovernorInput {
  trackingFps: number;
  renderFrameP95: number;
  now: number;
}

export class QualityGovernor {
  level = 0;
  private lastChange = -Infinity;
  private healthySince: number | null = null;

  /** Minimum tracking FPS considered healthy, and render frame p95 (ms) considered smooth. */
  private readonly minTrackingFps: number;
  private readonly maxFrameMs: number;

  constructor(minTrackingFps = 18, maxFrameMs = 34) {
    this.minTrackingFps = minTrackingFps;
    this.maxFrameMs = maxFrameMs;
  }

  reset() {
    this.level = 0;
    this.lastChange = -Infinity;
    this.healthySince = null;
  }

  /** Returns true when the level changed. */
  update({ trackingFps, renderFrameP95, now }: GovernorInput): boolean {
    if (trackingFps <= 0) return false; // no tracking data yet
    if (now - this.lastChange < 3000) return false; // let metrics settle after a change

    const struggling = trackingFps < this.minTrackingFps || renderFrameP95 > this.maxFrameMs;
    const roomy = trackingFps > this.minTrackingFps + 6 && renderFrameP95 < 20;

    if (struggling) {
      this.healthySince = null;
      if (this.level < MAX_QUALITY_LEVEL) {
        this.level++;
        this.lastChange = now;
        return true;
      }
      return false;
    }
    if (roomy && this.level > 0) {
      this.healthySince ??= now;
      if (now - this.healthySince > 8000) {
        this.level--;
        this.lastChange = now;
        this.healthySince = null;
        return true;
      }
    } else {
      this.healthySince = null;
    }
    return false;
  }
}
