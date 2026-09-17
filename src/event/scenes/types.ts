import type { Pose } from "../../lib/gestures";
import type { Quality } from "../settings";

export interface SceneTheme {
  hue: number;
  brandTitle: string;
  tagline: string;
  quality: Quality;
}

/** Pointer in scene pixel coordinates. */
export interface ScenePointer {
  x: number;
  y: number;
  visible: boolean;
  active: boolean;
  pose: Pose;
  dragging: boolean;
}

export type SceneCommand =
  | { type: "select"; x: number; y: number }
  | { type: "dragStart"; x: number; y: number }
  | { type: "dragMove"; x: number; y: number; dx: number; dy: number }
  | { type: "dragEnd"; x: number; y: number }
  | { type: "navigate"; step: 1 | -1 };

export interface SceneCaption {
  eyebrow: string;
  title: string;
  body?: string;
  value?: string;
}

export interface Scene {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  /** Gesture hint shown to guests. */
  readonly hint: string;
  readonly canvas: HTMLCanvasElement;
  setTheme(theme: SceneTheme): void;
  resize(width: number, height: number): void;
  /** Advance simulation and draw into `canvas`. `dt` in seconds, `t` in seconds. */
  frame(dt: number, t: number, pointer: ScenePointer): void;
  command(cmd: SceneCommand): void;
  /** Handles "back" (close hand while nothing is open). Returns true if something was closed. */
  back(): boolean;
  caption(): SceneCaption;
  /** Scene became visible (activate) / hidden. */
  setActive(active: boolean): void;
}

export const hsl = (h: number, s: number, l: number, a = 1) => `hsla(${((h % 360) + 360) % 360}, ${s}%, ${l}%, ${a})`;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Frame-rate independent exponential smoothing factor. */
export const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);

/** Cheap smooth pseudo-noise in [-1, 1]. */
export function flowNoise(x: number, y: number, t: number): number {
  return (
    Math.sin(x * 1.7 + t * 0.31 + Math.sin(y * 1.3 - t * 0.17)) * 0.5 +
    Math.sin(y * 2.3 - t * 0.23 + Math.sin(x * 0.9 + t * 0.13)) * 0.35 +
    Math.sin((x + y) * 3.1 + t * 0.41) * 0.15
  );
}

export function createSceneCanvas(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 2;
  c.height = 2;
  return c;
}

export function qualityFactor(q: Quality) {
  return q === "low" ? 0.45 : q === "medium" ? 0.75 : 1;
}

/** Soft vignette + base fill used by several scenes. */
export function paintBackdrop(ctx: CanvasRenderingContext2D, w: number, h: number, hue: number, alpha = 1) {
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = alpha;
  const g = ctx.createRadialGradient(w * 0.5, h * 0.45, 0, w * 0.5, h * 0.5, Math.hypot(w, h) * 0.62);
  g.addColorStop(0, hsl(hue + 20, 45, 7));
  g.addColorStop(0.55, hsl(hue + 40, 50, 3.2));
  g.addColorStop(1, "#010205");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.globalAlpha = 1;
}
