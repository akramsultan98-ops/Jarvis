import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GestureEngine,
  DEFAULT_CALIBRATION,
  DEADZONE_LEAK,
  DEADZONE_NOISE_FACTOR,
  mirrorLandmarks,
  trackingProfile,
  type AirAction,
  type Landmark,
} from "../src/lib/gestures.ts";
import { OneEuroFilter, PointerFilter } from "../src/lib/oneEuro.ts";
import { CursorAnimator } from "../src/lib/cursorAnimator.ts";

// ---------------------------------------------------------------------------------------------------
// Synthetic hands (selfie space, un-mirrored like a raw camera frame)
// ---------------------------------------------------------------------------------------------------

type Shape = "point" | "palm" | "fist" | "thumbUp" | "pinch";

function hand(shape: Shape, cx = 0.5, cy = 0.6, scale = 1): Landmark[] {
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
function rng(seed: number) {
  let x = seed >>> 0;
  const uniform = () => (x = (x * 1664525 + 1013904223) >>> 0) / 4294967296;
  return () => Math.sqrt(-2 * Math.log(uniform() + 1e-12)) * Math.cos(2 * Math.PI * uniform());
}
const jitter = (lms: Landmark[], sigma: number, g: () => number) => lms.map((p) => ({ x: p.x + g() * sigma, y: p.y + g() * sigma }));
const blend = (a: Landmark[], b: Landmark[], k: number) => a.map((p, i) => ({ x: p.x + (b[i].x - p.x) * k, y: p.y + (b[i].y - p.y) * k }));
const repeat = <T,>(v: T, n: number) => Array.from({ length: n }, () => v);
const settings = (sensitivity = 0.5) => ({ sensitivity, scrollSpeed: 0.5, calibration: { ...DEFAULT_CALIBRATION } });
const SCREEN_W = 1920;

function run(engine: GestureEngine, frames: Landmark[][], start = 0, step = 33) {
  const actions: AirAction[] = [];
  let t = start;
  let last;
  for (const f of frames) {
    last = engine.update(f, t);
    actions.push(...last.actions);
    t += step;
  }
  return { actions, last: last!, t };
}
type Move = Extract<AirAction, { type: "move" }>;
const moves = (actions: AirAction[]) => actions.filter((a): a is Move => a.type === "move");
const sd = (pts: Array<{ x: number; y: number }>) => {
  const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const my = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  return Math.sqrt(pts.reduce((s, p) => s + (p.x - mx) ** 2 + (p.y - my) ** 2, 0) / pts.length);
};

// ---------------------------------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------------------------------

test("pointer filter: less stationary jitter AND less motion lag than the previous per-axis filter", () => {
  const g = rng(3);
  const dt = 1 / 30;
  // Stationary with sensor noise (screen units).
  const legacyX = new OneEuroFilter(1.2, 3);
  const legacyY = new OneEuroFilter(1.2, 3);
  // Same parameters the engine uses at sensitivity 0.5 once its jitter estimate has converged (|noise| ≈ σ√2).
  const prof = trackingProfile(0.5);
  const params = {
    minCutoff: prof.minCutoff,
    beta: prof.beta,
    dCutoff: 1.2,
    deadzone: 0.002 * Math.SQRT2 * DEADZONE_NOISE_FACTOR,
    deadzoneLeak: DEADZONE_LEAK,
  };
  const pf = new PointerFilter(params);
  const a: Array<{ x: number; y: number }> = [];
  const b: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < 300; i++) {
    const x = 0.5 + g() * 0.002;
    const y = 0.5 + g() * 0.002;
    a.push({ x: legacyX.filter(x, dt), y: legacyY.filter(y, dt) });
    const o = pf.filter(x, y, i * dt);
    b.push({ x: o.x, y: o.y });
  }
  const legacyJitter = sd(a.slice(60)) * SCREEN_W;
  const newJitter = sd(b.slice(60)) * SCREEN_W;
  // Measured: 1.75 px → 1.10 px.
  assert.ok(newJitter < legacyJitter * 0.7, `jitter legacy ${legacyJitter.toFixed(2)}px new ${newJitter.toFixed(2)}px`);

  // Constant-velocity sweep of 1 screen/second: steady-state lag.
  legacyX.reset();
  const pf2 = new PointerFilter(params);
  let lx = 0;
  let nx = 0;
  for (let i = 0; i < 60; i++) {
    const x = i * dt;
    lx = legacyX.filter(x, dt);
    nx = pf2.filter(x, 0.5, i * dt).x;
  }
  const truth = 59 * dt;
  const legacyLagMs = ((truth - lx) / 1) * 1000;
  const newLagMs = ((truth - nx) / 1) * 1000;
  // Measured: 24.8 ms → 8.6 ms.
  assert.ok(newLagMs < legacyLagMs * 0.5, `lag legacy ${legacyLagMs.toFixed(1)}ms new ${newLagMs.toFixed(1)}ms`);
});

test("cursor animator: display-rate output without overshooting a stop", () => {
  let now = 0;
  const rendered: number[] = [];
  const anim = new CursorAnimator(() => undefined, { now: () => now, predictMs: 25, external: true });
  const prof = trackingProfile(0.5);
  const filter = new PointerFilter({ minCutoff: prof.minCutoff, beta: prof.beta, dCutoff: 1.2, deadzone: 0.002 });
  // 30 Hz measurements moving at 1 screen/s, then stopping dead at x = 0.5.
  for (let f = 0; f <= 60; f++) {
    const t = f * 33.3;
    const o = filter.filter(Math.min(0.5, t / 1000), 0.5, t / 1000);
    anim.push({ ...o, t, captureT: t });
    for (let k = 0; k < 2; k++) {
      now = t + k * 16.7;
      const p = anim.step();
      if (p) rendered.push(p.x);
    }
  }
  const overshootPx = (Math.max(...rendered) - 0.5) * SCREEN_W;
  assert.ok(overshootPx < 4, `overshoot ${overshootPx.toFixed(1)} px`);
  assert.ok(Math.abs(rendered[rendered.length - 1] - 0.5) < 1e-3, "settles on the target");
  // Frames between samples carry distinct positions (60 Hz motion, not 30 Hz steps).
  const distinct = new Set(rendered.slice(0, 30).map((v) => v.toFixed(4))).size;
  assert.ok(distinct > 25, `distinct positions ${distinct}`);
});

// ---------------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------------

test("a still, noisy pointing hand gives a steady cursor", () => {
  const e = new GestureEngine(settings());
  const g = rng(7);
  const pts = moves(run(e, Array.from({ length: 150 }, () => jitter(hand("point"), 0.0015, g))).actions).slice(30);
  const px = sd(pts) * SCREEN_W;
  assert.ok(px < 1.5, `cursor spread ${px.toFixed(2)} px`);
});

test("fast movement is followed closely", () => {
  const e = new GestureEngine(settings());
  const frames: Landmark[][] = [];
  for (let i = 0; i < 45; i++) frames.push(hand("point", 0.3 + i * 0.008, 0.6));
  const { last } = run(e, frames);
  const ideal = new GestureEngine(settings());
  const target = run(ideal, repeat(hand("point", 0.3 + 44 * 0.008, 0.6), 60)).last.snapshot.cursor!;
  const lagPx = Math.abs(last.snapshot.cursor!.x - target.x) * SCREEN_W;
  assert.ok(lagPx < 60, `lag ${lagPx.toFixed(1)} px while sweeping ~0.4 screen widths/s`);
});

test("a click lands where the user was pointing, even as the finger curls", () => {
  const e = new GestureEngine(settings());
  const warm = run(e, repeat(hand("point"), 20));
  const before = warm.last.snapshot.cursor!;
  const curl = Array.from({ length: 6 }, (_, i) => blend(hand("point"), hand("fist"), (i + 1) / 6));
  const { actions } = run(e, [...curl, ...repeat(hand("fist"), 8)], warm.t);
  const clicks = actions.filter((a): a is Extract<AirAction, { type: "click" }> => a.type === "click");
  assert.equal(clicks.length, 1);
  const offPx = Math.hypot(clicks[0].x - before.x, clicks[0].y - before.y) * SCREEN_W;
  assert.ok(offPx < 12, `click landed ${offPx.toFixed(1)} px away`);
});

test("pinching starts a drag without the cursor jumping", () => {
  const e = new GestureEngine(settings());
  const warm = run(e, repeat(hand("point"), 20));
  const before = warm.last.snapshot.cursor!;
  const close = Array.from({ length: 4 }, (_, i) => blend(hand("point"), hand("pinch"), (i + 1) / 4));
  const { actions } = run(e, [...close, ...repeat(hand("pinch"), 8)], warm.t);
  assert.ok(actions.some((a) => a.type === "dragStart"), "drag started");
  const worst = Math.max(...moves(actions).map((m) => Math.hypot(m.x - before.x, m.y - before.y) * SCREEN_W));
  assert.ok(worst < 15, `max cursor displacement ${worst.toFixed(1)} px`);
});

test("sensitivity changes movement gain and smoothing", () => {
  const travel = (s: number) => {
    const e = new GestureEngine(settings(s));
    const a = run(e, repeat(hand("point", 0.45, 0.6), 20)).last.snapshot.cursor!;
    const b = run(e, repeat(hand("point", 0.52, 0.6), 40), 20 * 33).last.snapshot.cursor!;
    return Math.abs(b.x - a.x);
  };
  assert.ok(travel(0.9) > travel(0.1) * 1.5, "higher sensitivity moves further for the same hand motion");

  const spread = (s: number) => {
    const e = new GestureEngine(settings(s));
    const g = rng(11);
    return sd(moves(run(e, Array.from({ length: 150 }, () => jitter(hand("point"), 0.004, g))).actions).slice(40));
  };
  assert.ok(spread(0.1) < spread(0.9), "lower sensitivity smooths harder");
});

test("the natural return stroke after a swipe does not switch back", () => {
  const e = new GestureEngine(settings());
  const frames: Landmark[][] = [...repeat(hand("palm", 0.5, 0.65), 8)];
  for (let i = 1; i <= 6; i++) frames.push(hand("palm", 0.5 + i * 0.05, 0.65));
  for (let i = 1; i <= 6; i++) frames.push(hand("palm", 0.8 - i * 0.05, 0.65));
  const { actions } = run(e, frames);
  assert.deepEqual(
    actions.filter((a) => a.type === "desktop"),
    [{ type: "desktop", dir: "right" }],
  );
});

test("a hand entering the frame mid-swipe does not switch desktops", () => {
  const e = new GestureEngine(settings());
  const frames: Landmark[][] = [];
  for (let i = 0; i < 8; i++) frames.push(hand("palm", 0.3 + i * 0.05, 0.65));
  const { actions } = run(e, [...repeat(null as unknown as Landmark[], 1).filter(Boolean), ...frames]);
  assert.equal(actions.filter((a) => a.type === "desktop").length, 0);
});

test("low-confidence frames never click", () => {
  const e = new GestureEngine(settings());
  let t = 0;
  const actions: AirAction[] = [];
  for (let i = 0; i < 10; i++, t += 33) actions.push(...e.update(hand("point"), t, { score: 0.9 }).actions);
  for (let i = 0; i < 12; i++, t += 33) actions.push(...e.update(hand("fist"), t, { score: 0.2 }).actions);
  assert.equal(actions.filter((a) => a.type === "click").length, 0);
});

test("scrolling ramps in, and a brief accidental thumb does not scroll", () => {
  const e = new GestureEngine(settings());
  const blip = run(e, [...repeat(hand("point"), 5), ...repeat(hand("thumbUp"), 2), ...repeat(hand("point"), 5)]);
  assert.equal(blip.actions.filter((a) => a.type === "scroll").length, 0);
  const held = run(e, repeat(hand("thumbUp"), 20), blip.t).actions.filter(
    (a): a is Extract<AirAction, { type: "scroll" }> => a.type === "scroll",
  );
  assert.ok(held.length > 5);
  assert.ok(Math.abs(held[0].dy) < Math.abs(held[held.length - 1].dy), "speed ramps up");
});

test("distance compensation keeps the same reach when the user steps back", () => {
  const calibration = { ...DEFAULT_CALIBRATION, handSize: 0.1 };
  const reach = (scale: number) => {
    const e = new GestureEngine({ sensitivity: 0.5, scrollSpeed: 0.5, calibration });
    const a = run(e, repeat(hand("point", 0.5, 0.6, scale), 60)).last.snapshot.cursor!;
    const b = run(e, repeat(hand("point", 0.5 + 0.06 * scale, 0.6, scale), 60), 60 * 33).last.snapshot.cursor!;
    return b.x - a.x;
  };
  const near = reach(1);
  const far = reach(0.7);
  assert.ok(Math.abs(far - near) / Math.abs(near) < 0.2, `near ${near.toFixed(3)} far ${far.toFixed(3)}`);
});

test("moving from pointing to a thumbs-down through a brief fist does not click", () => {
  const e = new GestureEngine(settings());
  const warm = run(e, repeat(hand("point"), 15));
  // ~130 ms of fist while the thumb comes out, then thumbs-down.
  const transition = [...repeat(hand("fist"), 4), ...repeat(hand("thumbUp"), 1).map(() => blend(hand("fist"), hand("thumbUp"), 0.6)), ...repeat(hand("thumbUp"), 15)];
  const { actions } = run(e, transition, warm.t);
  assert.equal(actions.filter((a) => a.type === "click").length, 0);
  assert.ok(actions.some((a) => a.type === "scroll"), "the thumb gesture still works");
});

test("a deliberate fist still clicks quickly", () => {
  const e = new GestureEngine(settings());
  const warm = run(e, repeat(hand("point"), 15));
  const { actions } = run(e, repeat(hand("fist"), 12), warm.t);
  const clickIndex = actions.findIndex((a) => a.type === "click");
  assert.ok(clickIndex >= 0, "clicked");
  // Clicked within ~300 ms of making the fist.
  let t = warm.t;
  const e2 = new GestureEngine(settings());
  run(e2, repeat(hand("point"), 15));
  let clickedAt = -1;
  for (let i = 0; i < 12; i++, t += 33) if (e2.update(hand("fist"), t).actions.some((a) => a.type === "click")) { clickedAt = i * 33; break; }
  assert.ok(clickedAt >= 0 && clickedAt <= 300, `click latency ${clickedAt} ms`);
});
