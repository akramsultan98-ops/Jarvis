/**
 * Smoothing benchmark: simulates the real pipeline timing and compares cursor pipelines.
 *
 *   camera 30 Hz → detection delay → filter → display 60 Hz
 *
 * Run: npm run bench:smoothing
 *
 * Metrics (1920 px wide screen):
 *   still jitter  — SD of the drawn cursor while the hand is still (sensor noise only)
 *   sweep lag     — how far (ms) the drawn cursor trails a 1 screen/s movement, including detection delay
 *   stop overshoot— how far past the stopping point the cursor goes after an abrupt stop
 *   settle        — time after the stop until the cursor's running mean is within 2 px of the target
 *   steady error  — average distance from the target 1–2 s after stopping (pointing accuracy)
 *   fine lag      — lag during a slow 0.05 screen/s precision move
 */
import { OneEuroFilter, PointerFilter } from "../src/lib/oneEuro.ts";
import { CursorAnimator, type CursorSample } from "../src/lib/cursorAnimator.ts";
import { DEADZONE_LEAK, DEADZONE_NOISE_FACTOR, trackingProfile } from "../src/lib/gestures.ts";

const W = 1920;
const CAMERA_HZ = 30;
const DISPLAY_HZ = 60;

function rng(seed: number) {
  let x = seed >>> 0;
  const u = () => (x = (x * 1664525 + 1013904223) >>> 0) / 4294967296;
  return () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
}

interface Pipeline {
  name: string;
  /** Called when a detection result is ready (ms). Returns nothing; pipeline stores state. */
  sample(x: number, y: number, captureT: number, readyT: number): void;
  /** Position drawn in the display frame at time t (ms). */
  draw(t: number): number;
}

function legacy(): Pipeline {
  const fx = new OneEuroFilter(1.2, 3);
  const fy = new OneEuroFilter(1.2, 3);
  let last = 0;
  let lastT: number | null = null;
  let pos = 0.5;
  return {
    name: "previous: per-axis 1€ (1.2, 3), draw on arrival",
    sample(x, y, _c, readyT) {
      const dt = lastT === null ? 1 / 30 : (readyT - lastT) / 1000;
      lastT = readyT;
      last = fx.filter(x, dt);
      fy.filter(y, dt);
      pos = last;
    },
    draw: () => pos,
  };
}

export function modern(sensitivity: number, noise: number, predict: boolean, override: Partial<ReturnType<typeof trackingProfile>> & { dzFactor?: number; allowance?: number; leak?: number } = {}): Pipeline {
  const prof = { ...trackingProfile(sensitivity), ...override };
  // Engine: dead-zone = max(profile, 1.8 × online noise estimate); the estimate converges to ≈ |noise vector|.
  const deadzone = Math.min(0.008, Math.max(prof.deadzone, noise * Math.SQRT2 * (override.dzFactor ?? DEADZONE_NOISE_FACTOR)));
  const f = new PointerFilter({ minCutoff: prof.minCutoff, beta: prof.beta, dCutoff: 1.2, deadzone, deadzoneLeak: override.leak ?? DEADZONE_LEAK });
  let now = 0;
  const anim = new CursorAnimator(() => undefined, { external: true, now: () => now, predictMs: predict ? prof.predictMs : 0, overshootAllowance: override.allowance ?? 0 });
  return {
    name: `new: 2D adaptive filter + ${predict ? `animator (predict ≤${prof.predictMs.toFixed(0)} ms)` : "animator (no prediction)"} · s=${sensitivity}`,
    sample(x, y, captureT, readyT) {
      now = readyT;
      const o = f.filter(x, y, captureT / 1000);
      const s: CursorSample = { x: o.x, y: o.y, vx: o.vx, vy: o.vy, rx: o.rx, ry: o.ry, t: readyT, captureT };
      anim.push(s);
    },
    draw(t) {
      now = t;
      return anim.step()?.x ?? 0.5;
    },
  };
}

type Scenario = (t: number) => number;

function simulate(p: Pipeline, path: Scenario, durationMs: number, noise: number, delayMs: number, seed = 1) {
  const g = rng(seed);
  const out: Array<{ t: number; x: number; truth: number }> = [];
  const events: Array<{ t: number; kind: "sample" | "draw"; captureT?: number; x?: number; y?: number }> = [];
  for (let c = 0; c < durationMs; c += 1000 / CAMERA_HZ) {
    events.push({ t: c + delayMs, kind: "sample", captureT: c, x: path(c) + g() * noise, y: 0.5 + g() * noise });
  }
  for (let d = 0; d < durationMs + delayMs; d += 1000 / DISPLAY_HZ) events.push({ t: d, kind: "draw" });
  events.sort((a, b) => a.t - b.t || (a.kind === "sample" ? -1 : 1));
  for (const e of events) {
    if (e.kind === "sample") p.sample(e.x!, e.y!, e.captureT!, e.t);
    else out.push({ t: e.t, x: p.draw(e.t), truth: path(e.t) });
  }
  return out;
}

const sd = (v: number[]) => {
  const m = v.reduce((s, x) => s + x, 0) / v.length;
  return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length);
};

export function evaluate(make: () => Pipeline, noise: number, delayMs: number) {
  const name = make().name;
  // Still
  const still = simulate(make(), () => 0.5, 6000, noise, delayMs, 2).filter((s) => s.t > 1500);
  const jitter = sd(still.map((s) => s.x)) * W;
  // Sweep 1 screen/s
  const v = 1 / 1000;
  const sweep = simulate(make(), (t) => 0.1 + v * t, 800, noise, delayMs, 3).filter((s) => s.t > 400 && s.t < 800);
  const lag = sweep.reduce((s, x) => s + (x.truth - x.x), 0) / sweep.length / v;
  // Abrupt stop at 0.6
  const stopAt = 500;
  const stopPath: Scenario = (t) => (t < stopAt ? 0.1 + v * t : 0.1 + v * stopAt);
  const stop = simulate(make(), stopPath, 2000, noise, delayMs, 4);
  const target = 0.1 + v * stopAt;
  const overshoot = Math.max(0, ...stop.filter((s) => s.t > stopAt).map((s) => s.x - target)) * W;
  const after = stop.filter((s) => s.t > stopAt);
  let settle = NaN;
  for (let i = 0; i < after.length; i++) {
    const win = after.slice(i, i + 12); // 200 ms running mean
    if (win.length < 12) break;
    const mean = win.reduce((s, x) => s + x.x, 0) / win.length;
    if (Math.abs(mean - target) * W < 2) {
      settle = after[i].t - stopAt;
      break;
    }
  }
  const tail = after.filter((s) => s.t > stopAt + 1000);
  const steadyError = (tail.reduce((s, x) => s + Math.abs(x.x - target), 0) / tail.length) * W;
  // Fine precision move 0.05 screen/s
  const fv = 0.05 / 1000;
  const fine = simulate(make(), (t) => 0.4 + fv * t, 3000, noise, delayMs, 5).filter((s) => s.t > 1500);
  const fineLag = fine.reduce((s, x) => s + (x.truth - x.x), 0) / fine.length / fv;
  return { name, jitter, lag, overshoot, settle, steadyError, fineLag };
}

export const DELAY_MS = 45;
if (process.env.BENCH_SWEEP) {
  const results = [];
  for (const minCutoff of [0.5, 0.7, 1.07])
    for (const beta of [10, 18])
      for (const dzFactor of [1.0, 1.4, 1.8, 2.4])
        for (const leak of [0.06, 0.15, 0.3])
          for (const predictMs of [21]) {
          const o = { minCutoff, beta, dzFactor, predictMs, leak };
          const a = evaluate(() => modern(0.5, 0.0015, true, o), 0.0015, DELAY_MS);
          const b = evaluate(() => modern(0.5, 0.003, true, o), 0.003, DELAY_MS);
          results.push({ ...o, j1: +a.jitter.toFixed(2), j2: +b.jitter.toFixed(2), lag: +a.lag.toFixed(0), os: +Math.max(a.overshoot, b.overshoot).toFixed(1), err2: +b.steadyError.toFixed(2), fine: +a.fineLag.toFixed(0) });
        }
  console.table(results.sort((x, y) => x.err2 - y.err2).slice(0, 15));
  process.exit(0);
} // measured detection + pipeline delay on the test laptop (worker backend)
for (const noise of [0.0015, 0.003]) {
  console.log(`\nSensor noise σ = ${noise} screen (${(noise * W).toFixed(1)} px), detection delay ${DELAY_MS} ms, camera ${CAMERA_HZ} Hz → display ${DISPLAY_HZ} Hz`);
  const rows = [
    evaluate(() => legacy(), noise, DELAY_MS),
    evaluate(() => modern(0.5, noise, false), noise, DELAY_MS),
    evaluate(() => modern(0.5, noise, true), noise, DELAY_MS),
    evaluate(() => modern(0.2, noise, true), noise, DELAY_MS),
    evaluate(() => modern(0.8, noise, true), noise, DELAY_MS),
  ];
  console.table(
    rows.map((r) => ({
      pipeline: r.name,
      "still jitter px": +r.jitter.toFixed(2),
      "sweep lag ms": +r.lag.toFixed(0),
      "stop overshoot px": +r.overshoot.toFixed(1),
      "settle ms": +r.settle.toFixed(0),
      "steady error px": +r.steadyError.toFixed(2),
      "fine lag ms": +r.fineLag.toFixed(0),
    })),
  );
}
