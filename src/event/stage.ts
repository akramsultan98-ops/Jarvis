import type { EventCommand, EventPointer } from "./controller";
import { drawHud, FEEDBACK_SECONDS, type FeedbackKind, type HudFeedback } from "./hud";
import { type Scene, type SceneTheme } from "./scenes/types";
import { CursorAnimator } from "../lib/cursorAnimator";
import { perf } from "../lib/perf";

const DEFAULT_TRANSITION_MS = 950;
const MAX_PIXELS_LONG_SIDE = 3840;

const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export const IDLE_POINTER: EventPointer = {
  x: null,
  y: null,
  vx: 0,
  vy: 0,
  rx: null,
  ry: null,
  sample: 0,
  engagement: "searching",
  acquire: 0,
  pose: "none",
  dragging: false,
  scrolling: 0,
  progress: null,
  progressKind: null,
  swipeDir: 0,
  label: "",
};

/**
 * Owns the fullscreen canvas: runs the active scene(s), cinematic transitions and the HUD at display
 * refresh rate, independent of the camera frame rate.
 */
export class StageRenderer {
  readonly scenes: Scene[];
  index = 0;
  renderFps = 0;
  private pointerState: EventPointer = IDLE_POINTER;
  private lastSample = -1;
  private captureT = 0;
  /** Display-rate cursor with bounded prediction (replaces a plain exponential chase, which added ~45 ms lag). */
  private animator = new CursorAnimator(() => undefined, { external: true, predictMs: 24 });
  private animatorFreshSample: number | null = null;

  get pointer(): EventPointer {
    return this.pointerState;
  }

  set pointer(p: EventPointer) {
    this.pointerState = p;
    if (p.x === null || p.y === null) {
      if (this.lastSample !== -1) this.animator.clear();
      this.lastSample = -1;
      return;
    }
    if (p.sample !== this.lastSample) {
      this.lastSample = p.sample;
      this.animator.push({
        x: p.x,
        y: p.y,
        vx: p.vx,
        vy: p.vy,
        rx: p.rx ?? undefined,
        ry: p.ry ?? undefined,
        t: performance.now(),
        captureT: this.captureT,
      });
      this.animatorFreshSample = p.sample;
    }
  }

  /** Capture time of the camera frame behind the next pointer update (for latency metrics). */
  setCaptureTime(t: number) {
    this.captureT = t;
  }

  setPrediction(ms: number) {
    this.animator.predictMs = ms;
  }

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private raf = 0;
  private running = false;
  private lastT = 0;
  private theme: SceneTheme;
  private renderScale = 1;
  private transition: { from: number; to: number; dir: 1 | -1; start: number } | null = null;
  private px = 0;
  private py = 0;
  private selectPulse = 0;
  private cursorScale = 1;
  private feedbackEnabled = true;
  private feedback: HudFeedback[] = [];
  private transitionMs = DEFAULT_TRANSITION_MS;
  private nowSeconds = 0;
  private onIndexChange: (index: number) => void;

  constructor(canvas: HTMLCanvasElement, scenes: Scene[], theme: SceneTheme, onIndexChange: (index: number) => void) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.scenes = scenes;
    this.theme = theme;
    this.onIndexChange = onIndexChange;
    scenes.forEach((s) => s.setTheme(theme));
  }

  setTheme(theme: SceneTheme) {
    this.theme = theme;
    this.scenes.forEach((s) => s.setTheme(theme));
  }

  setCursorScale(scale: number) {
    this.cursorScale = Math.min(3, Math.max(0.5, scale));
  }

  setActionFeedback(enabled: boolean) {
    this.feedbackEnabled = enabled;
    if (!enabled) this.feedback = [];
  }

  /** Shorter scene transitions in low-latency mode (fewer frames with two scenes rendering). */
  setTransitionMs(ms: number) {
    this.transitionMs = Math.max(200, ms);
  }

  private addFeedback(kind: FeedbackKind, nx: number | null, ny: number | null) {
    if (!this.feedbackEnabled) return;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const x = (nx ?? 0.5) * W;
    const y = (ny ?? 0.5) * H;
    this.feedback = this.feedback.filter((f) => this.nowSeconds - f.born < FEEDBACK_SECONDS);
    this.feedback.push({ kind, x: this.px || x, y: this.py || y, born: this.nowSeconds });
  }

  setRenderScale(scale: number) {
    this.renderScale = Math.min(1, Math.max(0.35, scale));
  }

  get transitioning() {
    return this.transition !== null;
  }

  goTo(index: number, dir?: 1 | -1) {
    const n = this.scenes.length;
    const to = ((index % n) + n) % n;
    if (to === this.index && !this.transition) return;
    const from = this.transition ? this.transition.to : this.index;
    if (to === from) return;
    const direction = dir ?? (to > from ? 1 : -1);
    this.scenes[to].setActive(true);
    this.transition = { from, to, dir: direction, start: performance.now() };
    this.index = to;
    this.onIndexChange(to);
  }

  step(dir: 1 | -1) {
    this.goTo(this.index + dir, dir);
  }

  /** Forwards a controller command to the active scene (x/y converted to pixels). */
  send(cmd: EventCommand) {
    const scene = this.scenes[this.index];
    const W = this.canvas.width;
    const H = this.canvas.height;
    switch (cmd.type) {
      case "select":
        this.selectPulse = 1;
        this.addFeedback("select", cmd.x, cmd.y);
        scene.command({ type: "select", x: cmd.x * W, y: cmd.y * H });
        break;
      case "dragStart":
      case "dragEnd":
        this.addFeedback(cmd.type === "dragStart" ? "grab" : "drop", cmd.x, cmd.y);
        scene.command({ type: cmd.type, x: cmd.x * W, y: cmd.y * H });
        break;
      case "dragMove":
        scene.command({ type: "dragMove", x: cmd.x * W, y: cmd.y * H, dx: cmd.dx, dy: cmd.dy });
        break;
      case "navigate":
        this.addFeedback(cmd.step > 0 ? "next" : "prev", null, null);
        scene.command(cmd);
        break;
    }
  }

  back(): boolean {
    this.selectPulse = 1;
    this.addFeedback("back", null, null);
    return this.scenes[this.index].back();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastT = performance.now();
    this.scenes[this.index].setActive(true);
    const loop = (now: number) => {
      if (!this.running) return;
      this.render(now);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  private resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Size to the canvas' own box: the interaction area can be inset from the window on LED walls.
    let w = (this.canvas.clientWidth || window.innerWidth) * dpr;
    let h = (this.canvas.clientHeight || window.innerHeight) * dpr;
    const long = Math.max(w, h);
    if (long > MAX_PIXELS_LONG_SIDE) {
      w *= MAX_PIXELS_LONG_SIDE / long;
      h *= MAX_PIXELS_LONG_SIDE / long;
    }
    w = Math.max(2, Math.round(w * this.renderScale));
    h = Math.max(2, Math.round(h * this.renderScale));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return { w, h };
  }

  private render(now: number) {
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastT) / 1000));
    this.lastT = now;
    this.renderFps = this.renderFps ? this.renderFps * 0.92 + (1 / dt) * 0.08 : 1 / dt;
    const t = now / 1000;
    this.nowSeconds = t;
    const { w, h } = this.resize();
    const ctx = this.ctx;

    // Smooth the ~30 Hz tracking pointer up to display refresh rate.
    const p = this.pointerState;
    const pos = p.x !== null ? this.animator.step() : null;
    if (pos) {
      this.px = pos.x * w;
      this.py = pos.y * h;
      if (this.animatorFreshSample !== null) {
        perf.cursorWritten(this.captureT, true);
        this.animatorFreshSample = null;
      }
    }
    const scenePointer = {
      x: this.px,
      y: this.py,
      visible: p.x !== null,
      active: p.engagement === "active",
      pose: p.pose,
      dragging: p.dragging,
    };
    const hiddenPointer = { ...scenePointer, visible: false, active: false, dragging: false };

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    if (this.transition) {
      const { from, to, dir, start } = this.transition;
      const raw = Math.min(1, (now - start) / this.transitionMs);
      const e = easeInOut(raw);
      const a = this.scenes[from];
      const b = this.scenes[to];
      for (const s of [a, b]) s.resize(w, h);
      a.frame(dt, t, hiddenPointer);
      b.frame(dt, t, hiddenPointer);

      ctx.fillStyle = "#010205";
      ctx.fillRect(0, 0, w, h);
      this.drawLayer(a.canvas, w, h, 1 - e, -dir * e * w * 0.22, 1 - e * 0.1);
      this.drawLayer(b.canvas, w, h, e, dir * (1 - e) * w * 0.22, 1.1 - e * 0.1);

      // Light sweep across the screen.
      const sweepX = dir > 0 ? w * (1.1 - e * 1.2) : w * (-0.1 + e * 1.2);
      const sweep = ctx.createLinearGradient(sweepX - w * 0.08, 0, sweepX + w * 0.08, 0);
      sweep.addColorStop(0, "rgba(0,0,0,0)");
      sweep.addColorStop(0.5, `hsla(${this.theme.hue}, 100%, 75%, ${0.35 * Math.sin(raw * Math.PI)})`);
      sweep.addColorStop(1, "rgba(0,0,0,0)");
      ctx.globalCompositeOperation = "lighter";
      ctx.fillStyle = sweep;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "source-over";

      if (raw >= 1) {
        a.setActive(false);
        this.transition = null;
      }
    } else {
      const scene = this.scenes[this.index];
      scene.resize(w, h);
      scene.frame(dt, t, scenePointer);
      ctx.drawImage(scene.canvas, 0, 0, w, h);
    }

    this.selectPulse = Math.max(0, this.selectPulse - dt * 2.2);
    if (this.feedback.length) this.feedback = this.feedback.filter((f) => t - f.born < FEEDBACK_SECONDS);
    drawHud(ctx, w, h, {
      pointer: p,
      px: this.px,
      py: this.py,
      hue: this.theme.hue,
      t,
      selectPulse: this.selectPulse,
      cursorScale: this.cursorScale,
      feedback: this.feedback,
    });
  }

  private drawLayer(src: HTMLCanvasElement, w: number, h: number, alpha: number, offsetX: number, scale: number) {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.translate(w / 2 + offsetX, h / 2);
    ctx.scale(scale, scale);
    ctx.drawImage(src, -w / 2, -h / 2, w, h);
    ctx.restore();
  }
}
