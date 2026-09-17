import {
  clamp,
  createSceneCanvas,
  flowNoise,
  hsl,
  qualityFactor,
  type Scene,
  type SceneCaption,
  type SceneCommand,
  type ScenePointer,
  type SceneTheme,
} from "./types";

const BUCKETS = 6;

interface Shockwave {
  x: number;
  y: number;
  r: number;
  life: number;
}

/**
 * Particle Genesis — a living particle field that flows around the guest's hand.
 * Point: particles gather in a spotlight · Fist: shockwave · Pinch: vortex you can drag · Thumb: energy.
 */
export class GenesisScene implements Scene {
  readonly id = "genesis";
  readonly title = "Genesis";
  readonly subtitle = "A particle field that follows your hand";
  readonly hint = "Point to gather · Fist to ignite · Pinch to swirl · Thumb for energy";
  readonly canvas = createSceneCanvas();

  private ctx = this.canvas.getContext("2d")!;
  private theme: SceneTheme = { hue: 188, brandTitle: "", tagline: "", quality: "high" };
  private w = 2;
  private h = 2;
  private n = 0;
  private px = new Float32Array(0);
  private py = new Float32Array(0);
  private vx = new Float32Array(0);
  private vy = new Float32Array(0);
  private bucket = new Uint8Array(0);
  private energy = 3;
  private waves: Shockwave[] = [];
  private flash = 0;
  private vortex = { x: 0, y: 0, strength: 0 };
  private needsClear = true;

  setTheme(theme: SceneTheme) {
    const qualityChanged = theme.quality !== this.theme.quality;
    this.theme = theme;
    if (qualityChanged) this.allocate();
  }

  setActive(active: boolean) {
    if (active) this.needsClear = true;
  }

  resize(width: number, height: number) {
    if (width === this.w && height === this.h) return;
    this.w = this.canvas.width = width;
    this.h = this.canvas.height = height;
    this.allocate();
  }

  private allocate() {
    const area = (this.w * this.h) / (1920 * 1080);
    const n = Math.round(clamp(6500 * qualityFactor(this.theme.quality) * Math.sqrt(area), 900, 14000));
    this.n = n;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.bucket = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.px[i] = Math.random() * this.w;
      this.py[i] = Math.random() * this.h;
      this.bucket[i] = Math.floor(Math.random() * BUCKETS);
    }
    this.needsClear = true;
  }

  command(cmd: SceneCommand) {
    switch (cmd.type) {
      case "select":
        this.waves.push({ x: cmd.x, y: cmd.y, r: 0, life: 1 });
        this.flash = 1;
        break;
      case "dragStart":
      case "dragMove":
        this.vortex.x = cmd.x;
        this.vortex.y = cmd.y;
        break;
      case "navigate":
        this.energy = clamp(this.energy + cmd.step, 1, 5);
        break;
    }
  }

  back() {
    return false;
  }

  caption(): SceneCaption {
    return {
      eyebrow: "Genesis",
      title: this.theme.brandTitle,
      body: this.theme.tagline,
      value: `Energy ${"●".repeat(this.energy)}${"○".repeat(5 - this.energy)}`,
    };
  }

  frame(dt: number, t: number, p: ScenePointer) {
    const { ctx, w, h, n, px, py, vx, vy } = this;
    const scale = Math.min(w, h) / 1080;
    const hue = this.theme.hue;
    const speed = (0.35 + this.energy * 0.22) * scale * 60 * dt;

    // Vortex follows the pinch point and fades out after release.
    this.vortex.strength = clamp(this.vortex.strength + (p.dragging ? 3 : -2) * dt, 0, 1);
    if (p.dragging) {
      this.vortex.x = p.x;
      this.vortex.y = p.y;
    }
    const attract = p.visible && p.active && (p.pose === "point" || p.pose === "pinch");
    const R = 260 * scale;
    const R2 = R * R;
    const VR = 420 * scale;
    const VR2 = VR * VR;
    const damping = Math.pow(0.9, dt * 60);

    for (const wave of this.waves) {
      wave.r += 1400 * scale * dt;
      wave.life -= dt * 0.8;
    }
    this.waves = this.waves.filter((wv) => wv.life > 0);

    const inv = 1 / (360 * scale);
    // Respawn a small share each frame so the flow field never collapses into a few strands.
    const respawn = Math.min(n, Math.ceil(n * 0.35 * dt));
    for (let k = 0; k < respawn; k++) {
      const i = (Math.random() * n) | 0;
      px[i] = Math.random() * w;
      py[i] = Math.random() * h;
      vx[i] = 0;
      vy[i] = 0;
    }
    for (let i = 0; i < n; i++) {
      let x = px[i];
      let y = py[i];
      const a = flowNoise(x * inv, y * inv, t * 0.6) * Math.PI * 2;
      let ax = Math.cos(a) * speed * 0.18;
      let ay = Math.sin(a) * speed * 0.18;

      if (attract) {
        const dx = p.x - x;
        const dy = p.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < R2 * 4) {
          const d = Math.sqrt(d2) + 1;
          const f = (1 - Math.min(1, d / (R * 2))) * 0.9 * scale * 60 * dt;
          ax += (dx / d) * f + (-dy / d) * f * 0.8;
          ay += (dy / d) * f + (dx / d) * f * 0.8;
        }
      }
      if (this.vortex.strength > 0) {
        const dx = this.vortex.x - x;
        const dy = this.vortex.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < VR2) {
          const d = Math.sqrt(d2) + 1;
          const f = (1 - d / VR) * 2.4 * this.vortex.strength * scale * 60 * dt;
          ax += (-dy / d) * f + (dx / d) * f * 0.35;
          ay += (dx / d) * f + (dy / d) * f * 0.35;
        }
      }
      for (const wave of this.waves) {
        const dx = x - wave.x;
        const dy = y - wave.y;
        const d = Math.sqrt(dx * dx + dy * dy) + 1;
        const band = Math.abs(d - wave.r);
        if (band < 90 * scale) {
          const f = (1 - band / (90 * scale)) * 9 * wave.life * scale * 60 * dt;
          ax += (dx / d) * f;
          ay += (dy / d) * f;
        }
      }

      vx[i] = vx[i] * damping + ax;
      vy[i] = vy[i] * damping + ay;
      x += vx[i];
      y += vy[i];
      if (x < 0) x += w;
      else if (x >= w) x -= w;
      if (y < 0) y += h;
      else if (y >= h) y -= h;
      px[i] = x;
      py[i] = y;
    }

    // Draw with motion trails.
    ctx.globalCompositeOperation = "source-over";
    if (this.needsClear) {
      ctx.fillStyle = "#010306";
      ctx.fillRect(0, 0, w, h);
      this.needsClear = false;
    }
    ctx.fillStyle = `rgba(1, 3, 7, ${clamp(10 * dt, 0.08, 0.4)})`;
    ctx.fillRect(0, 0, w, h);

    // Breathing core glow.
    const breathe = 0.5 + 0.5 * Math.sin(t * 0.8);
    const core = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.45);
    core.addColorStop(0, hsl(hue, 90, 50, 0.05 + 0.03 * breathe));
    core.addColorStop(1, "rgba(0,0,0,0)");
    ctx.globalCompositeOperation = "lighter";
    ctx.fillStyle = core;
    ctx.fillRect(0, 0, w, h);

    const size = Math.max(1.2, 2 * scale);
    for (let b = 0; b < BUCKETS; b++) {
      const bh = hue + (b - BUCKETS / 2) * 14 + (b === BUCKETS - 1 ? 150 : 0);
      ctx.fillStyle = hsl(bh, 95, 58 + b * 3, b === BUCKETS - 1 ? 0.5 : 0.62);
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        if (this.bucket[i] !== b) continue;
        const sp = Math.abs(vx[i]) + Math.abs(vy[i]);
        const s = size * (1 + Math.min(1.6, sp * 0.25));
        ctx.rect(px[i], py[i], s, s);
      }
      ctx.fill();
    }

    for (const wave of this.waves) {
      ctx.strokeStyle = hsl(hue + 30, 100, 70, wave.life * 0.6);
      ctx.lineWidth = 6 * scale * wave.life;
      ctx.beginPath();
      ctx.arc(wave.x, wave.y, wave.r, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (this.flash > 0) {
      ctx.fillStyle = hsl(hue, 100, 70, this.flash * 0.12);
      ctx.fillRect(0, 0, w, h);
      this.flash = Math.max(0, this.flash - dt * 3);
    }
    ctx.globalCompositeOperation = "source-over";
  }
}
