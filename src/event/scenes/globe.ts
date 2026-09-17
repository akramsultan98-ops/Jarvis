import {
  clamp,
  createSceneCanvas,
  damp,
  hsl,
  paintBackdrop,
  qualityFactor,
  type Scene,
  type SceneCaption,
  type SceneCommand,
  type ScenePointer,
  type SceneTheme,
} from "./types";

interface City {
  name: string;
  lat: number;
  lon: number;
  base: number;
}

const CITIES: City[] = [
  { name: "New York", lat: 40.7, lon: -74, base: 3.1 },
  { name: "São Paulo", lat: -23.5, lon: -46.6, base: 1.8 },
  { name: "London", lat: 51.5, lon: -0.1, base: 2.9 },
  { name: "Cairo", lat: 30, lon: 31.2, base: 1.6 },
  { name: "Dubai", lat: 25.2, lon: 55.3, base: 2.4 },
  { name: "Singapore", lat: 1.35, lon: 103.8, base: 2.2 },
  { name: "Tokyo", lat: 35.7, lon: 139.7, base: 3.0 },
  { name: "Sydney", lat: -33.9, lon: 151.2, base: 1.4 },
];

const PAIRS: Array<[number, number]> = [
  [0, 2], [2, 4], [4, 5], [5, 6], [0, 1], [2, 3], [3, 4], [6, 7],
  [0, 6], [1, 3], [5, 7], [0, 4], [2, 6], [1, 2], [3, 5], [4, 6],
  [0, 3], [1, 7], [2, 5], [4, 7], [0, 5],
];

const YEARS = [2024, 2025, 2026, 2027, 2028, 2029, 2030];

type V3 = [number, number, number];

function toVec(lat: number, lon: number): V3 {
  const la = (lat * Math.PI) / 180;
  const lo = (lon * Math.PI) / 180;
  return [Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo)];
}

/**
 * Global Pulse — an interactive data globe with live connections.
 * Pinch drag: rotate · Point + Fist on a city: details · Thumb: change year.
 */
export class GlobeScene implements Scene {
  readonly id = "globe";
  readonly title = "Global Pulse";
  readonly subtitle = "A connected world, in your hands";
  readonly hint = "Pinch & drag to spin · Fist on a city · Thumb ↑↓ to change year";
  readonly canvas = createSceneCanvas();

  private ctx = this.canvas.getContext("2d")!;
  private theme: SceneTheme = { hue: 188, brandTitle: "", tagline: "", quality: "high" };
  private w = 2;
  private h = 2;
  private points: V3[] = [];
  private cities = CITIES.map((c) => toVec(c.lat, c.lon));
  private yaw = -0.6;
  private pitch = 0.35;
  private yawVel = 0;
  private lastDragT = -10;
  private now = 0;
  private year = 2;
  private selected = -1;
  private hovered = -1;
  private projected: Array<{ x: number; y: number; z: number }> = [];

  setTheme(theme: SceneTheme) {
    const changed = theme.quality !== this.theme.quality || this.points.length === 0;
    this.theme = theme;
    if (changed) this.buildPoints();
  }

  setActive() {}

  resize(width: number, height: number) {
    this.w = this.canvas.width = width;
    this.h = this.canvas.height = height;
    if (!this.points.length) this.buildPoints();
  }

  private buildPoints() {
    const total = Math.round(5200 * qualityFactor(this.theme.quality));
    const pts: V3[] = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < total; i++) {
      const y = 1 - (i / (total - 1)) * 2;
      const r = Math.sqrt(1 - y * y);
      const th = golden * i;
      const x = Math.cos(th) * r;
      const z = Math.sin(th) * r;
      // Blobby "continents" so the globe reads as a planet.
      const lat = Math.asin(y);
      const lon = Math.atan2(x, z);
      const land =
        Math.sin(lon * 2.1 + 0.6) * Math.cos(lat * 3.2) +
        Math.sin(lon * 4.7 - lat * 2.3) * 0.45 +
        Math.cos(lat * 7 + lon * 1.3) * 0.2;
      if (land > 0.18 || i % 9 === 0) pts.push([x, y, z]);
    }
    this.points = pts;
  }

  command(cmd: SceneCommand) {
    switch (cmd.type) {
      case "navigate":
        this.year = clamp(this.year + cmd.step, 0, YEARS.length - 1);
        break;
      case "select": {
        const hit = this.hitTest(cmd.x, cmd.y);
        this.selected = hit === this.selected ? -1 : hit;
        if (hit !== -1) this.lastDragT = this.now;
        break;
      }
      case "dragStart":
        this.yawVel = 0;
        this.lastDragT = this.now;
        break;
      case "dragMove":
        this.yaw += cmd.dx * Math.PI * 1.6;
        this.pitch = clamp(this.pitch + cmd.dy * Math.PI * 1.2, -1.1, 1.1);
        this.yawVel = (cmd.dx * Math.PI * 1.6) / (1 / 30);
        this.lastDragT = this.now;
        break;
      case "dragEnd":
        this.lastDragT = this.now;
        break;
    }
  }

  back() {
    if (this.selected === -1) return false;
    this.selected = -1;
    return true;
  }

  private stat(i: number) {
    return CITIES[i].base * Math.pow(1.34, this.year);
  }

  caption(): SceneCaption {
    const y = YEARS[this.year];
    if (this.selected >= 0) {
      const c = CITIES[this.selected];
      return {
        eyebrow: `Global Pulse · ${y}`,
        title: c.name,
        body: `${this.stat(this.selected).toFixed(1)}M live interactions · ${PAIRS.filter(([a, b]) => a === this.selected || b === this.selected).length} connected hubs`,
        value: "Fist again to close",
      };
    }
    const total = CITIES.reduce((s, _, i) => s + this.stat(i), 0);
    return {
      eyebrow: "Global Pulse",
      title: `${total.toFixed(1)}M interactions`,
      body: "One experience, connected across every continent.",
      value: `Year ${y}  ·  Thumb ↑↓`,
    };
  }

  private hitTest(x: number, y: number) {
    const scale = Math.min(this.w, this.h) / 1080;
    let best = -1;
    let bestD = 90 * scale;
    this.projected.forEach((p, i) => {
      if (p.z < 0) return;
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  private project(v: V3, cx: number, cy: number, R: number) {
    const cyw = Math.cos(this.yaw);
    const syw = Math.sin(this.yaw);
    const x1 = v[0] * cyw + v[2] * syw;
    const z1 = -v[0] * syw + v[2] * cyw;
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const y2 = v[1] * cp - z1 * sp;
    const z2 = v[1] * sp + z1 * cp;
    const persp = 1 / (1 - z2 * 0.18);
    return { x: cx + x1 * R * persp, y: cy - y2 * R * persp, z: z2 };
  }

  frame(dt: number, t: number, p: ScenePointer) {
    this.now = t;
    const { ctx, w, h } = this;
    const hue = this.theme.hue;
    const scale = Math.min(w, h) / 1080;
    const cx = w * 0.58;
    const cy = h * 0.5;
    const R = Math.min(w, h) * 0.36;

    const idle = t - this.lastDragT > 2.5;
    this.yawVel += ((idle ? 0.12 : 0) - this.yawVel) * damp(idle ? 1.2 : 3, dt);
    if (!p.dragging) this.yaw += this.yawVel * dt;

    paintBackdrop(ctx, w, h, hue + 20);

    // Stars
    ctx.fillStyle = "rgba(255,255,255,0.5)";
    for (let i = 0; i < 160; i++) {
      const sx = ((i * 7919) % 1000) / 1000;
      const sy = ((i * 104729) % 1000) / 1000;
      const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 0.7 + i));
      ctx.globalAlpha = tw * 0.5;
      ctx.fillRect(sx * w, sy * h, 1.5 * scale, 1.5 * scale);
    }
    ctx.globalAlpha = 1;

    // Atmosphere
    ctx.globalCompositeOperation = "lighter";
    const atm = ctx.createRadialGradient(cx, cy, R * 0.9, cx, cy, R * 1.35);
    atm.addColorStop(0, hsl(hue, 100, 55, 0.22));
    atm.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = atm;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.35, 0, Math.PI * 2);
    ctx.fill();

    // Dots (front brighter, back faint).
    const dot = Math.max(1.2, 2.3 * scale);
    ctx.fillStyle = hsl(hue, 90, 65, 0.85);
    ctx.beginPath();
    const back: Array<{ x: number; y: number }> = [];
    for (const v of this.points) {
      const q = this.project(v, cx, cy, R);
      if (q.z >= 0) ctx.rect(q.x, q.y, dot * (0.6 + q.z * 0.6), dot * (0.6 + q.z * 0.6));
      else back.push(q);
    }
    ctx.fill();
    ctx.fillStyle = hsl(hue, 70, 45, 0.18);
    ctx.beginPath();
    for (const q of back) ctx.rect(q.x, q.y, dot * 0.6, dot * 0.6);
    ctx.fill();

    // Arcs
    this.projected = this.cities.map((v) => this.project(v, cx, cy, R));
    const arcCount = Math.min(PAIRS.length, 5 + this.year * 3);
    ctx.lineWidth = Math.max(1, 1.8 * scale);
    for (let k = 0; k < arcCount; k++) {
      const [a, b] = PAIRS[k];
      const va = this.cities[a];
      const vb = this.cities[b];
      const dotAB = clamp(va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2], -1, 1);
      const omega = Math.acos(dotAB);
      const so = Math.sin(omega) || 1;
      const highlight = this.selected === a || this.selected === b;
      const pts: Array<{ x: number; y: number; z: number }> = [];
      for (let s = 0; s <= 40; s++) {
        const u = s / 40;
        const ka = Math.sin((1 - u) * omega) / so;
        const kb = Math.sin(u * omega) / so;
        const lift = 1 + Math.sin(Math.PI * u) * (0.12 + omega * 0.08);
        pts.push(this.project([(va[0] * ka + vb[0] * kb) * lift, (va[1] * ka + vb[1] * kb) * lift, (va[2] * ka + vb[2] * kb) * lift], cx, cy, R));
      }
      ctx.strokeStyle = highlight ? hsl(hue + 150, 100, 70, 0.9) : hsl(hue + 30, 100, 65, this.selected >= 0 ? 0.15 : 0.45);
      ctx.beginPath();
      let pen = false;
      for (const q of pts) {
        if (q.z < -0.15) {
          pen = false;
          continue;
        }
        if (pen) ctx.lineTo(q.x, q.y);
        else ctx.moveTo(q.x, q.y);
        pen = true;
      }
      ctx.stroke();
      const u = (t * 0.35 + k * 0.137) % 1;
      const q = pts[Math.floor(u * 40)];
      if (q.z > -0.15) {
        ctx.fillStyle = hsl(hue + 150, 100, 85, 0.95);
        ctx.beginPath();
        ctx.arc(q.x, q.y, 3.5 * scale, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Cities
    this.hovered = p.visible && p.active ? this.hitTest(p.x, p.y) : -1;
    ctx.font = `500 ${Math.round(20 * scale)}px ui-sans-serif, system-ui, "Segoe UI", sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    this.projected.forEach((q, i) => {
      if (q.z < 0) return;
      const pulse = (t * 0.8 + i * 0.3) % 1;
      const active = i === this.selected || i === this.hovered;
      const size = (6 + this.stat(i) * 0.6) * scale;
      ctx.strokeStyle = hsl(hue + 150, 100, 70, (1 - pulse) * 0.8);
      ctx.lineWidth = 2 * scale;
      ctx.beginPath();
      ctx.arc(q.x, q.y, size + pulse * 28 * scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = active ? "#ffffff" : hsl(hue + 150, 100, 75);
      ctx.beginPath();
      ctx.arc(q.x, q.y, active ? size * 1.4 : size, 0, Math.PI * 2);
      ctx.fill();
      if (active || q.z > 0.55) {
        ctx.fillStyle = `rgba(235,245,255,${active ? 1 : (q.z - 0.55) * 1.6})`;
        ctx.fillText(CITIES[i].name, q.x + size + 12 * scale, q.y);
      }
    });
    ctx.globalCompositeOperation = "source-over";
  }
}
