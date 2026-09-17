import {
  clamp,
  createSceneCanvas,
  damp,
  hsl,
  paintBackdrop,
  type Scene,
  type SceneCaption,
  type SceneCommand,
  type ScenePointer,
  type SceneTheme,
} from "./types";

interface Product {
  name: string;
  tagline: string;
  specs: string[];
  hueShift: number;
  rings: number;
}

const PRODUCTS: Product[] = [
  { name: "AIR ONE", tagline: "The display that listens to your hands.", specs: ["8K micro-LED", "0.9 mm pixel pitch", "120 Hz"], hueShift: 0, rings: 3 },
  { name: "AIR HALO", tagline: "Spatial audio, shaped around the room.", specs: ["360° field", "48 drivers", "Adaptive tuning"], hueShift: 40, rings: 4 },
  { name: "AIR PULSE", tagline: "Real-time presence sensing.", specs: ["On-device vision", "12 m range", "Privacy-first"], hueShift: 140, rings: 2 },
  { name: "AIR CORE", tagline: "The engine behind every experience.", specs: ["Neural compute", "4 ms latency", "Fanless"], hueShift: 260, rings: 5 },
  { name: "AIR VISION", tagline: "See the invisible, beautifully.", specs: ["HDR 4000 nits", "Holo-glass", "Ultra-wide"], hueShift: 200, rings: 3 },
];

/**
 * Product Showcase — a cinematic 3D carousel of hero products.
 * Thumb: browse · Point: highlight · Fist: open / close details · Pinch drag: rotate & zoom.
 */
export class ShowcaseScene implements Scene {
  readonly id = "showcase";
  readonly title = "Showcase";
  readonly subtitle = "Explore the product line in 3D";
  readonly hint = "Thumb ↑↓ browse · Fist to open · Pinch & drag to rotate and zoom";
  readonly canvas = createSceneCanvas();

  private ctx = this.canvas.getContext("2d")!;
  private theme: SceneTheme = { hue: 188, brandTitle: "", tagline: "", quality: "high" };
  private w = 2;
  private h = 2;
  private target = 0;
  private current = 0;
  private detail = false;
  private detailT = 0;
  private spin = 0;
  private spinVel = 0;
  private zoom = 1;
  private zoomTarget = 1;
  private hovered = -1;
  private dragAccum = 0;
  private positions: Array<{ i: number; x: number; y: number; r: number }> = [];
  private pulse = 0;

  setTheme(theme: SceneTheme) {
    this.theme = theme;
  }

  setActive() {}

  resize(width: number, height: number) {
    this.w = this.canvas.width = width;
    this.h = this.canvas.height = height;
  }

  private index() {
    const n = PRODUCTS.length;
    return ((Math.round(this.target) % n) + n) % n;
  }

  command(cmd: SceneCommand) {
    switch (cmd.type) {
      case "navigate":
        this.target += cmd.step;
        this.spinVel += cmd.step * 2;
        break;
      case "select": {
        const hit = this.hitTest(cmd.x, cmd.y);
        if (hit === -1) return;
        if (hit === this.index()) {
          this.detail = !this.detail;
          this.zoomTarget = 1;
        } else {
          const n = PRODUCTS.length;
          let delta = hit - this.index();
          if (delta > n / 2) delta -= n;
          if (delta < -n / 2) delta += n;
          this.target = Math.round(this.target) + delta;
        }
        this.pulse = 1;
        break;
      }
      case "dragStart":
        this.dragAccum = 0;
        break;
      case "dragMove":
        if (this.detail) {
          this.spinVel = 0;
          this.spin += cmd.dx * 9;
          this.zoomTarget = clamp(this.zoomTarget - cmd.dy * 3, 0.7, 1.9);
        } else {
          this.target -= cmd.dx * 3.2;
          this.dragAccum += cmd.dx;
          this.zoomTarget = clamp(this.zoomTarget - cmd.dy * 2, 0.75, 1.5);
        }
        break;
      case "dragEnd":
        if (!this.detail) this.target = Math.round(this.target);
        break;
    }
  }

  back() {
    if (!this.detail) return false;
    this.detail = false;
    this.zoomTarget = 1;
    return true;
  }

  caption(): SceneCaption {
    const p = PRODUCTS[this.index()];
    return {
      eyebrow: `Showcase · ${String(this.index() + 1).padStart(2, "0")} / ${String(PRODUCTS.length).padStart(2, "0")}`,
      title: p.name,
      body: this.detail ? p.specs.join("  ·  ") : p.tagline,
      value: this.detail ? "Pinch to rotate · Fist to close" : "Fist to explore",
    };
  }

  private hitTest(x: number, y: number) {
    let best = -1;
    let bestR = Infinity;
    for (const pos of this.positions) {
      const d = Math.hypot(pos.x - x, pos.y - y);
      if (d < pos.r * 1.25 && d / pos.r < bestR) {
        bestR = d / pos.r;
        best = pos.i;
      }
    }
    return best;
  }

  frame(dt: number, t: number, p: ScenePointer) {
    const { ctx, w, h } = this;
    const hue = this.theme.hue;
    const scale = Math.min(w, h) / 1080;
    const n = PRODUCTS.length;

    this.current += (this.target - this.current) * damp(6, dt);
    this.detailT += ((this.detail ? 1 : 0) - this.detailT) * damp(5, dt);
    this.zoom += (this.zoomTarget - this.zoom) * damp(6, dt);
    this.spinVel *= Math.pow(0.2, dt);
    this.spin += (0.35 + this.spinVel) * dt;
    this.pulse = Math.max(0, this.pulse - dt * 1.8);

    paintBackdrop(ctx, w, h, hue);

    // Perspective floor grid.
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const horizon = h * 0.64;
    ctx.strokeStyle = hsl(hue, 80, 55, 0.08);
    ctx.lineWidth = 1 * scale;
    for (let i = -14; i <= 14; i++) {
      ctx.beginPath();
      ctx.moveTo(w / 2 + i * 40 * scale, horizon);
      ctx.lineTo(w / 2 + i * 260 * scale, h);
      ctx.stroke();
    }
    const offset = (t * 0.25) % 1;
    for (let j = 0; j < 9; j++) {
      const k = (j + offset) / 9;
      const y = horizon + (h - horizon) * k * k;
      ctx.globalAlpha = k;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.restore();

    // Carousel layout.
    const cx = w / 2;
    const cy = h * 0.5;
    const radiusX = w * 0.34 * (1 - this.detailT * 0.3);
    const baseR = 190 * scale * this.zoom;
    const items = PRODUCTS.map((prod, i) => {
      const angle = ((i - this.current) / n) * Math.PI * 2;
      const z = Math.cos(angle);
      const depth = (z + 1) / 2;
      const focus = i === this.index() ? this.detailT : 0;
      return {
        prod,
        i,
        x: cx + Math.sin(angle) * radiusX,
        y: cy - (1 - depth) * 60 * scale,
        z,
        s: (0.42 + depth * 0.58) * (1 + focus * 0.6),
        fade: this.detailT > 0.01 && i !== this.index() ? 1 - this.detailT * 0.85 : 1,
      };
    }).sort((a, b) => a.z - b.z);

    this.positions = items.map((it) => ({ i: it.i, x: it.x, y: it.y, r: baseR * it.s }));
    this.hovered = p.visible && p.active ? this.hitTest(p.x, p.y) : -1;

    for (const it of items) {
      const depth = (it.z + 1) / 2;
      const alpha = (0.25 + depth * 0.75) * it.fade;
      this.drawProduct(it.x, it.y, baseR * it.s, hue + it.prod.hueShift, alpha, it.prod.rings, t, it.i === this.hovered, it.i === this.index());
    }

    // Detail spec rays.
    if (this.detailT > 0.02) {
      const prod = PRODUCTS[this.index()];
      const front = items.find((it) => it.i === this.index())!;
      ctx.save();
      ctx.globalAlpha = this.detailT;
      ctx.font = `300 ${Math.round(26 * scale)}px ui-sans-serif, system-ui, "Segoe UI", sans-serif`;
      ctx.textBaseline = "middle";
      prod.specs.forEach((spec, k) => {
        const a = -Math.PI / 2 + ((k - (prod.specs.length - 1) / 2) * Math.PI) / 3.2 + Math.PI / 2;
        const side = k % 2 === 0 ? 1 : -1;
        const r0 = baseR * front.s * 1.1;
        const sx = front.x + Math.cos(a) * r0 * side;
        const sy = front.y + (k - 1) * 90 * scale;
        const ex = front.x + side * (baseR * front.s + 220 * scale);
        ctx.strokeStyle = hsl(hue, 90, 70, 0.6);
        ctx.lineWidth = 1.5 * scale;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(ex, sy);
        ctx.stroke();
        ctx.fillStyle = hsl(hue, 90, 75);
        ctx.beginPath();
        ctx.arc(ex, sy, 4 * scale, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "rgba(240,248,255,0.92)";
        ctx.textAlign = side > 0 ? "left" : "right";
        ctx.fillText(spec, ex + side * 16 * scale, sy);
      });
      ctx.restore();
    }
  }

  private drawProduct(x: number, y: number, r: number, hue: number, alpha: number, rings: number, t: number, hovered: boolean, front: boolean) {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.globalCompositeOperation = "lighter";

    // Halo
    const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 2.2);
    glow.addColorStop(0, hsl(hue, 100, 60, hovered ? 0.35 : 0.2 + (front ? this.pulse * 0.3 : 0)));
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(x - r * 2.2, y - r * 2.2, r * 4.4, r * 4.4);

    // Reflection
    const ry = y + r * 1.55;
    const refl = ctx.createRadialGradient(x, ry, 0, x, ry, r * 1.2);
    refl.addColorStop(0, hsl(hue, 100, 60, 0.18));
    refl.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = refl;
    ctx.beginPath();
    ctx.ellipse(x, ry, r * 1.2, r * 0.18, 0, 0, Math.PI * 2);
    ctx.fill();

    // Core sphere
    ctx.globalCompositeOperation = "source-over";
    const core = ctx.createRadialGradient(x - r * 0.25, y - r * 0.3, r * 0.05, x, y, r * 0.62);
    core.addColorStop(0, hsl(hue, 60, 92));
    core.addColorStop(0.35, hsl(hue, 85, 55));
    core.addColorStop(1, hsl(hue + 30, 90, 12));
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.58, 0, Math.PI * 2);
    ctx.fill();

    // Orbital rings
    ctx.globalCompositeOperation = "lighter";
    for (let k = 0; k < rings; k++) {
      const tilt = 0.25 + k * 0.22;
      const rot = this.spin * (k % 2 ? -1 : 1) * (0.6 + k * 0.2) + k;
      ctx.strokeStyle = hsl(hue + k * 12, 100, 70, 0.55);
      ctx.lineWidth = Math.max(1, r * 0.018);
      ctx.beginPath();
      ctx.ellipse(x, y, r * (0.85 + k * 0.12), r * (0.85 + k * 0.12) * tilt, rot * 0.3, 0, Math.PI * 2);
      ctx.stroke();
      const a = rot * 2;
      const ox = x + Math.cos(a) * r * (0.85 + k * 0.12) * Math.cos(rot * 0.3) - Math.sin(a) * r * (0.85 + k * 0.12) * tilt * Math.sin(rot * 0.3);
      const oy = y + Math.cos(a) * r * (0.85 + k * 0.12) * Math.sin(rot * 0.3) + Math.sin(a) * r * (0.85 + k * 0.12) * tilt * Math.cos(rot * 0.3);
      ctx.fillStyle = hsl(hue + k * 12, 100, 85);
      ctx.beginPath();
      ctx.arc(ox, oy, Math.max(2, r * 0.035), 0, Math.PI * 2);
      ctx.fill();
    }

    if (hovered) {
      ctx.strokeStyle = hsl(hue, 100, 80, 0.8 + 0.2 * Math.sin(t * 6));
      ctx.lineWidth = Math.max(2, r * 0.02);
      ctx.beginPath();
      ctx.arc(x, y, r * 1.35, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
}
