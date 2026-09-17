import {
  createSceneCanvas,
  hsl,
  type Scene,
  type SceneCaption,
  type SceneCommand,
  type ScenePointer,
  type SceneTheme,
} from "./types";

interface StrokePoint {
  x: number;
  y: number;
  t: number;
}

interface Stroke {
  hue: number;
  points: StrokePoint[];
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  hue: number;
}

const STROKE_LIFETIME = 16;

/**
 * Light Canvas — paint with light in mid-air.
 * Point: paint · Thumb: change colour · Pinch drag: move the artwork · Fist: release it as fireworks.
 */
export class LightCanvasScene implements Scene {
  readonly id = "light";
  readonly title = "Light Canvas";
  readonly subtitle = "Paint with light in mid-air";
  readonly hint = "Point to paint · Thumb ↑↓ colour · Pinch to move · Fist to release";
  readonly canvas = createSceneCanvas();

  private ctx = this.canvas.getContext("2d")!;
  private theme: SceneTheme = { hue: 188, brandTitle: "", tagline: "", quality: "high" };
  private w = 2;
  private h = 2;
  private strokes: Stroke[] = [];
  private current: Stroke | null = null;
  private sparks: Spark[] = [];
  private hueOffset = 0;
  private released = 0;
  private flash = 0;
  private now = 0;
  private releasedAt = -100;

  setTheme(theme: SceneTheme) {
    this.theme = theme;
  }

  setActive(active: boolean) {
    if (!active) this.current = null;
  }

  resize(width: number, height: number) {
    if (this.w > 2) {
      const sx = width / this.w;
      const sy = height / this.h;
      for (const s of this.strokes) for (const p of s.points) {
        p.x *= sx;
        p.y *= sy;
      }
    }
    this.w = this.canvas.width = width;
    this.h = this.canvas.height = height;
  }

  command(cmd: SceneCommand) {
    switch (cmd.type) {
      case "navigate":
        this.hueOffset += cmd.step * 40;
        break;
      case "dragMove": {
        const dx = cmd.dx * this.w;
        const dy = cmd.dy * this.h;
        for (const s of this.strokes) for (const p of s.points) {
          p.x += dx;
          p.y += dy;
        }
        break;
      }
      case "select":
        this.release();
        break;
    }
  }

  private release() {
    let count = 0;
    for (const s of this.strokes) {
      for (let i = 0; i < s.points.length; i += 2) {
        const p = s.points[i];
        const a = Math.random() * Math.PI * 2;
        const v = 2 + Math.random() * 9;
        this.sparks.push({ x: p.x, y: p.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 2, life: 1, hue: s.hue });
        count++;
      }
    }
    if (count > 0) {
      this.released++;
      this.releasedAt = this.now;
      this.flash = 1;
    }
    this.strokes = [];
    this.current = null;
    if (this.sparks.length > 9000) this.sparks.splice(0, this.sparks.length - 9000);
  }

  back() {
    return false;
  }

  caption(): SceneCaption {
    const empty = this.strokes.length === 0;
    return {
      eyebrow: "Light Canvas",
      title: this.now - this.releasedAt < 3 ? "Artwork released" : empty ? "Paint with light" : "Keep painting",
      body: empty ? "Point your finger and draw in the air." : "Close your hand to release it into the sky.",
      value: `Colour ${Math.round((((this.theme.hue + this.hueOffset) % 360) + 360) % 360)}°`,
    };
  }

  frame(dt: number, t: number, p: ScenePointer) {
    this.now = t;
    const { ctx, w, h } = this;
    const scale = Math.min(w, h) / 1080;
    const hue = this.theme.hue + this.hueOffset;

    // Paint
    const painting = p.visible && p.active && p.pose === "point";
    if (painting) {
      if (!this.current) {
        this.current = { hue: hue + Math.random() * 20, points: [] };
        this.strokes.push(this.current);
      }
      const pts = this.current.points;
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(last.x - p.x, last.y - p.y) > 3 * scale) {
        pts.push({ x: p.x, y: p.y, t });
        if (Math.random() < 0.6)
          this.sparks.push({ x: p.x, y: p.y, vx: (Math.random() - 0.5) * 3, vy: (Math.random() - 0.5) * 3, life: 0.6, hue });
      }
    } else {
      this.current = null;
    }

    // Age out
    for (const s of this.strokes) s.points = s.points.filter((pt) => t - pt.t < STROKE_LIFETIME);
    this.strokes = this.strokes.filter((s) => s.points.length > 0 || s === this.current);

    // Background with gentle trails
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "rgba(2, 3, 8, 0.35)";
    ctx.fillRect(0, 0, w, h);

    // Subtle dot grid
    ctx.fillStyle = "rgba(255,255,255,0.05)";
    const gap = 60 * scale;
    ctx.beginPath();
    for (let x = gap / 2; x < w; x += gap) for (let y = gap / 2; y < h; y += gap) ctx.rect(x, y, 1.5 * scale, 1.5 * scale);
    ctx.fill();

    ctx.globalCompositeOperation = "lighter";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const s of this.strokes) {
      if (s.points.length < 2) continue;
      const passes: Array<[number, number, number]> = [
        [34 * scale, 0.06, 55],
        [14 * scale, 0.22, 60],
        [4 * scale, 0.9, 85],
      ];
      for (const [width, alpha, light] of passes) {
        ctx.lineWidth = width;
        let seg = 0;
        // Draw in chunks so the fade over time is visible along the stroke.
        while (seg < s.points.length - 1) {
          const end = Math.min(s.points.length - 1, seg + 8);
          const age = (t - s.points[seg].t) / STROKE_LIFETIME;
          ctx.strokeStyle = hsl(s.hue + seg * 0.8, 100, light, alpha * (1 - age * age));
          ctx.beginPath();
          ctx.moveTo(s.points[seg].x, s.points[seg].y);
          for (let i = seg + 1; i <= end; i++) {
            const a = s.points[i - 1];
            const b = s.points[i];
            ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
          }
          ctx.lineTo(s.points[end].x, s.points[end].y);
          ctx.stroke();
          seg = end;
        }
      }
    }

    // Sparks
    const g = 5 * scale;
    for (const sp of this.sparks) {
      sp.vx *= Math.pow(0.96, dt * 60);
      sp.vy = sp.vy * Math.pow(0.96, dt * 60) + g * dt;
      sp.x += sp.vx * scale * dt * 60;
      sp.y += sp.vy * scale * dt * 60;
      sp.life -= dt * 0.45;
    }
    this.sparks = this.sparks.filter((sp) => sp.life > 0);
    for (let b = 0; b < 4; b++) {
      ctx.beginPath();
      let any = false;
      let bucketHue = hue;
      for (let i = b; i < this.sparks.length; i += 4) {
        const sp = this.sparks[i];
        bucketHue = sp.hue;
        const r = 3 * scale * sp.life;
        ctx.rect(sp.x - r / 2, sp.y - r / 2, r, r);
        any = true;
      }
      if (any) {
        ctx.fillStyle = hsl(bucketHue + b * 25, 100, 70, 0.9);
        ctx.fill();
      }
    }

    // Brush head
    if (painting) {
      const rg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 60 * scale);
      rg.addColorStop(0, hsl(hue, 100, 80, 0.8));
      rg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = rg;
      ctx.fillRect(p.x - 60 * scale, p.y - 60 * scale, 120 * scale, 120 * scale);
    }

    if (this.flash > 0) {
      ctx.fillStyle = hsl(hue, 100, 75, this.flash * 0.15);
      ctx.fillRect(0, 0, w, h);
      this.flash = Math.max(0, this.flash - dt * 2.5);
    }
    ctx.globalCompositeOperation = "source-over";
  }
}
