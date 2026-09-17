import type { EventPointer } from "./controller";
import { hsl } from "./scenes/types";

export type FeedbackKind = "select" | "grab" | "drop" | "next" | "prev" | "back";

export interface HudFeedback {
  kind: FeedbackKind;
  x: number;
  y: number;
  /** seconds */
  born: number;
}

export interface HudState {
  pointer: EventPointer;
  /** Smoothed pointer in canvas pixels. */
  px: number;
  py: number;
  hue: number;
  t: number;
  selectPulse: number;
  /** Cursor / feedback size multiplier (large displays). */
  cursorScale?: number;
  feedback?: HudFeedback[];
}

export const FEEDBACK_SECONDS = 0.7;

const FEEDBACK_LABEL: Record<FeedbackKind, string> = {
  select: "SELECT",
  grab: "GRAB",
  drop: "DROP",
  next: "NEXT",
  prev: "PREVIOUS",
  back: "BACK",
};

/** Clear, large confirmation that an action actually executed. */
function drawFeedback(ctx: CanvasRenderingContext2D, fb: HudFeedback, t: number, scale: number, hue: number) {
  const age = (t - fb.born) / FEEDBACK_SECONDS;
  if (age < 0 || age > 1) return;
  const ease = 1 - Math.pow(1 - age, 3);
  const alpha = 1 - age;
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const r0 = 34 * scale;
  switch (fb.kind) {
    case "select":
    case "back": {
      ctx.strokeStyle = hsl(hue, 100, 80, alpha);
      ctx.lineWidth = 7 * scale * (1 - age * 0.6);
      ctx.beginPath();
      ctx.arc(fb.x, fb.y, r0 + ease * 120 * scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = hsl(hue, 100, 85, alpha * 0.35);
      ctx.beginPath();
      ctx.arc(fb.x, fb.y, r0 * (1 - ease * 0.5), 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "grab":
    case "drop": {
      const grab = fb.kind === "grab";
      const size = (grab ? r0 * 2.6 - ease * r0 * 1.2 : r0 * 1.2 + ease * r0 * 1.8);
      ctx.strokeStyle = hsl(hue + 60, 100, 75, alpha);
      ctx.lineWidth = 6 * scale;
      const c = size * 0.35;
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ]) {
        ctx.beginPath();
        ctx.moveTo(fb.x + sx * size, fb.y + sy * (size - c));
        ctx.lineTo(fb.x + sx * size, fb.y + sy * size);
        ctx.lineTo(fb.x + sx * (size - c), fb.y + sy * size);
        ctx.stroke();
      }
      break;
    }
    case "next":
    case "prev": {
      const dir = fb.kind === "next" ? -1 : 1;
      ctx.strokeStyle = hsl(hue, 100, 82, alpha);
      ctx.lineWidth = 8 * scale;
      for (let k = 0; k < 2; k++) {
        const y = fb.y + dir * (r0 * 1.6 + ease * 70 * scale + k * 26 * scale);
        ctx.beginPath();
        ctx.moveTo(fb.x - 28 * scale, y - dir * 18 * scale);
        ctx.lineTo(fb.x, y);
        ctx.lineTo(fb.x + 28 * scale, y - dir * 18 * scale);
        ctx.stroke();
      }
      break;
    }
  }
  ctx.font = `700 ${Math.round(22 * scale)}px ui-sans-serif, system-ui, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = `rgba(255,255,255,${alpha})`;
  ctx.shadowColor = "rgba(0,0,0,0.8)";
  ctx.shadowBlur = 8 * scale;
  ctx.fillText(FEEDBACK_LABEL[fb.kind], fb.x, fb.y + r0 * 2.6 + ease * 10 * scale);
  ctx.restore();
}

/** Draws the public-facing interaction layer: spotlight cursor, acquire ring, swipe & menu indicators. */
export function drawHud(ctx: CanvasRenderingContext2D, w: number, h: number, s: HudState) {
  const { pointer: p, hue, t } = s;
  const scale = (Math.min(w, h) / 1080) * (s.cursorScale ?? 1);
  ctx.save();
  ctx.globalCompositeOperation = "lighter";

  const hasPos = p.x !== null && p.y !== null;
  const cx = hasPos ? s.px : w / 2;
  const cy = hasPos ? s.py : h / 2;

  if (p.engagement === "acquiring") {
    ctx.strokeStyle = hsl(hue, 100, 75, 0.25);
    ctx.lineWidth = 3 * scale;
    ctx.beginPath();
    ctx.arc(cx, cy, 46 * scale, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = hsl(hue, 100, 75, 0.95);
    ctx.lineWidth = 5 * scale;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx, cy, 46 * scale, -Math.PI / 2, -Math.PI / 2 + p.acquire * Math.PI * 2);
    ctx.stroke();
  }

  if (p.engagement === "active") {
    // Menu hold ring at the top.
    if (p.progressKind === "windows") {
      const mx = w / 2;
      const my = 110 * scale;
      const prog = p.progress ?? 0;
      ctx.strokeStyle = hsl(hue, 100, 70, 0.25);
      ctx.lineWidth = 4 * scale;
      ctx.beginPath();
      ctx.arc(mx, my, 44 * scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = hsl(hue, 100, 75, 1);
      ctx.lineWidth = 6 * scale;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(mx, my, 44 * scale, -Math.PI / 2, -Math.PI / 2 + prog * Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = hsl(hue, 100, 85, 0.9);
      for (let i = 0; i < 3; i++) {
        ctx.fillRect(mx - 16 * scale, my - 11 * scale + i * 10 * scale, 32 * scale, 3 * scale);
      }
    }

    // Swipe edge chevrons.
    if (p.progressKind === "swipe" && p.swipeDir !== 0 && (p.progress ?? 0) > 0.05) {
      const prog = p.progress ?? 0;
      const right = p.swipeDir > 0;
      const ex = right ? w - 80 * scale : 80 * scale;
      const g = ctx.createLinearGradient(right ? w : 0, 0, right ? w - 360 * scale : 360 * scale, 0);
      g.addColorStop(0, hsl(hue, 100, 60, 0.28 * prog));
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fillRect(right ? w - 360 * scale : 0, 0, 360 * scale, h);
      ctx.strokeStyle = hsl(hue, 100, 80, 0.3 + prog * 0.7);
      ctx.lineWidth = 6 * scale;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let k = 0; k < 3; k++) {
        const off = (right ? -1 : 1) * k * 34 * scale;
        const a = Math.max(0, Math.min(1, prog * 3 - k));
        if (a <= 0) continue;
        ctx.globalAlpha = a;
        const d = right ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(ex + off - d * 18 * scale, h / 2 - 34 * scale);
        ctx.lineTo(ex + off + d * 18 * scale, h / 2);
        ctx.lineTo(ex + off - d * 18 * scale, h / 2 + 34 * scale);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    if (hasPos) {
      // Spotlight
      const sr = 240 * scale;
      const spot = ctx.createRadialGradient(cx, cy, 0, cx, cy, sr);
      spot.addColorStop(0, hsl(hue, 100, 70, 0.16));
      spot.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = spot;
      ctx.fillRect(cx - sr, cy - sr, sr * 2, sr * 2);

      ctx.globalCompositeOperation = "source-over";
      const pulse = s.selectPulse;
      const base = 30 * scale;
      ctx.lineCap = "round";
      switch (p.pose) {
        case "pinch": {
          ctx.fillStyle = hsl(hue, 100, 70, 0.35);
          ctx.beginPath();
          ctx.arc(cx, cy, base * 0.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = hsl(hue, 100, 80, 0.95);
          ctx.lineWidth = 3 * scale;
          ctx.setLineDash([10 * scale, 8 * scale]);
          ctx.lineDashOffset = -t * 40 * scale;
          ctx.beginPath();
          ctx.arc(cx, cy, base * 1.3, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
          break;
        }
        case "fist":
          ctx.fillStyle = hsl(hue, 100, 80, 0.85);
          ctx.beginPath();
          ctx.arc(cx, cy, base * 0.55, 0, Math.PI * 2);
          ctx.fill();
          break;
        case "palm":
          ctx.strokeStyle = "rgba(255,255,255,0.55)";
          ctx.lineWidth = 2 * scale;
          ctx.beginPath();
          ctx.arc(cx, cy, base * 1.6, 0, Math.PI * 2);
          ctx.stroke();
          break;
        case "thumbUp":
        case "thumbDown": {
          const d = p.pose === "thumbUp" ? -1 : 1;
          ctx.strokeStyle = hsl(hue, 100, 85, 1);
          ctx.lineWidth = 5 * scale;
          ctx.beginPath();
          ctx.arc(cx, cy, base, 0, Math.PI * 2);
          ctx.stroke();
          const bob = Math.sin(t * 8) * 6 * scale;
          ctx.beginPath();
          ctx.moveTo(cx - 16 * scale, cy + d * (base + 30 * scale) - d * 12 * scale + d * bob);
          ctx.lineTo(cx, cy + d * (base + 30 * scale) + d * bob);
          ctx.lineTo(cx + 16 * scale, cy + d * (base + 30 * scale) - d * 12 * scale + d * bob);
          ctx.stroke();
          break;
        }
        default:
          ctx.strokeStyle = "rgba(255,255,255,0.95)";
          ctx.lineWidth = 3 * scale;
          ctx.beginPath();
          ctx.arc(cx, cy, base, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillStyle = hsl(hue, 100, 80, 1);
          ctx.beginPath();
          ctx.arc(cx, cy, 6 * scale, 0, Math.PI * 2);
          ctx.fill();
      }
      if (pulse > 0) {
        ctx.strokeStyle = hsl(hue, 100, 80, pulse);
        ctx.lineWidth = 4 * scale * pulse;
        ctx.beginPath();
        ctx.arc(cx, cy, base + (1 - pulse) * 90 * scale, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }
  ctx.restore();
  if (s.feedback) for (const fb of s.feedback) drawFeedback(ctx, fb, t, scale, hue);
}
