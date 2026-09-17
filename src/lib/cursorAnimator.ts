/**
 * Display-rate cursor animation.
 *
 * Hand tracking delivers positions at the camera/detection rate (typically 15–30 Hz) while screens refresh at
 * 60 Hz+. Drawing each sample as it arrives produces visible stepping. The animator instead renders every
 * display frame:
 *
 * - bounded prediction: position = last sample + velocity × min(sample age, predictMs). This removes part of
 *   the pipeline delay during motion; prediction stops as soon as samples go stale, so a stopped hand does
 *   not drift;
 * - continuity easing: when a new sample arrives, the difference between where the cursor was drawn and the
 *   new estimate is eased out over ~35 ms instead of snapping, so corrections are invisible.
 */

export interface CursorSample {
  x: number;
  y: number;
  /** Velocity in screen units per second. */
  vx: number;
  vy: number;
  /** When the sample was produced (performance.now ms). */
  t: number;
  /** Camera capture time of the frame it came from (performance.now ms). */
  captureT: number;
  /**
   * Latest raw (unfiltered) measurement. When given, prediction never runs past it along the direction of
   * motion — the filtered cursor may catch up with the hand but not overshoot where the hand actually is.
   */
  rx?: number;
  ry?: number;
}

export interface CursorAnimatorOptions {
  predictMs?: number;
  /** Clock override (tests). */
  now?: () => number;
  /** If true, the owner calls step() from its own render loop instead of the animator running rAF. */
  external?: boolean;
  /**
   * How far prediction may run past the latest raw measurement, as a fraction of the prediction distance.
   * 0 = never beyond the measured hand position (no overshoot); higher = less lag, some overshoot on stops.
   */
  overshootAllowance?: number;
}

const STALE_MS = 120;
const EASE_MS = 35;
const IDLE_STOP_MS = 600;

export class CursorAnimator {
  predictMs: number;
  overshootAllowance: number;
  private sample: CursorSample | null = null;
  private receivedAt = 0;
  private rendered: { x: number; y: number } | null = null;
  private offset = { x: 0, y: 0 };
  private lastStep = 0;
  private raf = 0;
  private running = false;
  private readonly now: () => number;
  private readonly external: boolean;
  private readonly render: (x: number, y: number, sample: CursorSample, inAnimationFrame: boolean, fresh: boolean) => void;
  private renderedSample: CursorSample | null = null;

  constructor(
    /** `fresh` is true the first time a given sample is drawn (use it for latency measurement). */
    render: (x: number, y: number, sample: CursorSample, inAnimationFrame: boolean, fresh: boolean) => void,
    options: CursorAnimatorOptions = {},
  ) {
    this.render = render;
    this.predictMs = options.predictMs ?? 20;
    this.overshootAllowance = options.overshootAllowance ?? 0;
    this.now = options.now ?? (() => performance.now());
    this.external = options.external ?? false;
  }

  push(sample: CursorSample) {
    const now = this.now();
    if (this.rendered) {
      const predicted = this.predict(sample, 0);
      this.offset = { x: this.rendered.x - predicted.x, y: this.rendered.y - predicted.y };
      // A large discontinuity (re-anchor, teleport) should not be eased slowly.
      if (Math.hypot(this.offset.x, this.offset.y) > 0.08) this.offset = { x: 0, y: 0 };
    }
    this.sample = sample;
    this.receivedAt = now;
    if (this.external) return;
    if (typeof document !== "undefined" && document.hidden) {
      // Background tab: no animation frames; forward samples directly.
      this.rendered = { x: sample.x, y: sample.y };
      this.renderedSample = sample;
      this.render(sample.x, sample.y, sample, false, true);
      return;
    }
    if (!this.running) this.start();
  }

  /** Current display position. Call once per display frame when `external` is set. */
  step(): { x: number; y: number } | null {
    const s = this.sample;
    if (!s) return null;
    const now = this.now();
    const dt = this.lastStep ? Math.max(0, now - this.lastStep) : 16.7;
    this.lastStep = now;
    const age = now - this.receivedAt;
    const p = this.predict(s, age);
    const decay = Math.exp(-dt / EASE_MS);
    this.offset.x *= decay;
    this.offset.y *= decay;
    this.rendered = { x: clamp01(p.x + this.offset.x), y: clamp01(p.y + this.offset.y) };
    return this.rendered;
  }

  get current() {
    return this.sample;
  }

  clear() {
    this.sample = null;
    this.rendered = null;
    this.offset = { x: 0, y: 0 };
    this.stop();
  }

  private predict(s: CursorSample, ageMs: number) {
    const horizon = ageMs > STALE_MS ? 0 : Math.min(ageMs, this.predictMs) / 1000;
    const speed = Math.hypot(s.vx, s.vy);
    if (horizon === 0 || speed < 1e-6) return { x: s.x, y: s.y };
    let advance = speed * horizon;
    if (s.rx !== undefined && s.ry !== undefined) {
      const ux = s.vx / speed;
      const uy = s.vy / speed;
      const room = (s.rx - s.x) * ux + (s.ry - s.y) * uy;
      advance = Math.min(advance, Math.max(0, room) + advance * this.overshootAllowance);
    }
    return { x: s.x + (s.vx / speed) * advance, y: s.y + (s.vy / speed) * advance };
  }

  private start() {
    this.running = true;
    this.lastStep = 0;
    const loop = () => {
      if (!this.running) return;
      const pos = this.step();
      if (pos && this.sample) {
        const fresh = this.renderedSample !== this.sample;
        this.renderedSample = this.sample;
        this.render(pos.x, pos.y, this.sample, true, fresh);
      }
      if (!this.sample || this.now() - this.receivedAt > IDLE_STOP_MS) {
        this.running = false;
        return;
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  private stop() {
    this.running = false;
    if (this.raf && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(this.raf);
  }
}

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v));
}
