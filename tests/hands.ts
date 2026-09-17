import { DEFAULT_CALIBRATION, mirrorLandmarks, type Landmark } from "../src/lib/gestures.ts";

/** Synthetic hands shared by tests (selfie space, un-mirrored like a raw camera frame). */
export type Shape = "point" | "palm" | "fist" | "thumbUp" | "pinch";

export function hand(shape: Shape, cx = 0.5, cy = 0.6, scale = 1): Landmark[] {
  const P = (x: number, y: number): Landmark => ({ x: cx + x * scale, y: cy + y * scale });
  const mcps: Array<[number, number]> = [
    [-0.03, -0.09],
    [0, -0.1],
    [0.025, -0.095],
    [0.05, -0.08],
  ];
  const finger = ([mx, my]: [number, number], ext: boolean) =>
    ext
      ? [P(mx, my), P(mx, my - 0.04), P(mx, my - 0.065), P(mx, my - 0.085)]
      : [P(mx, my), P(mx, my - 0.03), P(mx, my - 0.01), P(mx, my + 0.01)];
  const ext = shape === "palm" ? [true, true, true, true] : shape === "point" ? [true, false, false, false] : [false, false, false, false];
  let thumb: Landmark[];
  if (shape === "palm") thumb = [P(-0.03, -0.02), P(-0.055, -0.04), P(-0.075, -0.06), P(-0.1, -0.085)];
  else if (shape === "thumbUp") thumb = [P(-0.03, -0.02), P(-0.05, -0.05), P(-0.05, -0.12), P(-0.05, -0.17)];
  else if (shape === "pinch") thumb = [P(-0.03, -0.02), P(-0.05, -0.05), P(-0.055, -0.1), P(-0.052, -0.148)];
  else thumb = [P(-0.03, -0.02), P(-0.045, -0.04), P(-0.04, -0.06), P(0.0, -0.08)];
  let fingers = mcps.flatMap((m, i) => finger(m, ext[i]));
  if (shape === "pinch") {
    const [mx, my] = mcps[0];
    fingers = [P(mx, my), P(mx, my - 0.04), P(mx - 0.012, my - 0.055), P(mx - 0.02, my - 0.06)].concat(fingers.slice(4));
  }
  return mirrorLandmarks([P(0, 0), ...thumb, ...fingers]);
}

/** Deterministic gaussian noise. */
export function rng(seed: number) {
  let x = seed >>> 0;
  const uniform = () => (x = (x * 1664525 + 1013904223) >>> 0) / 4294967296;
  return () => Math.sqrt(-2 * Math.log(uniform() + 1e-12)) * Math.cos(2 * Math.PI * uniform());
}
export const jitter = (lms: Landmark[], sigma: number, g: () => number) => lms.map((p) => ({ x: p.x + g() * sigma, y: p.y + g() * sigma }));
export const blend = (a: Landmark[], b: Landmark[], k: number) => a.map((p, i) => ({ x: p.x + (b[i].x - p.x) * k, y: p.y + (b[i].y - p.y) * k }));
export const repeat = <T,>(v: T, n: number) => Array.from({ length: n }, () => v);
export const settings = (sensitivity = 0.5) => ({ sensitivity, scrollSpeed: 0.5, calibration: { ...DEFAULT_CALIBRATION } });
