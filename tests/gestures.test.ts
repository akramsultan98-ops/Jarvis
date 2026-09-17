import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GestureEngine,
  DEFAULT_CALIBRATION,
  analyzeHand,
  classifyPose,
  mirrorLandmarks,
  type AirAction,
  type Landmark,
} from "../src/lib/gestures.ts";

type Shape = "point" | "palm" | "fist" | "thumbUp" | "thumbDown" | "pinch";

/** Builds a synthetic 21-point hand in selfie (mirrored) space, then un-mirrors it like a raw camera frame. */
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

  const ext =
    shape === "palm" ? [true, true, true, true] : shape === "point" ? [true, false, false, false] : [false, false, false, false];

  let thumb: Landmark[];
  if (shape === "palm") thumb = [P(-0.03, -0.02), P(-0.055, -0.04), P(-0.075, -0.06), P(-0.1, -0.085)];
  else if (shape === "thumbUp") thumb = [P(-0.03, -0.02), P(-0.05, -0.05), P(-0.05, -0.12), P(-0.05, -0.17)];
  else if (shape === "thumbDown") thumb = [P(-0.03, -0.02), P(-0.05, 0.0), P(-0.05, 0.07), P(-0.05, 0.12)];
  else if (shape === "pinch") thumb = [P(-0.03, -0.02), P(-0.05, -0.05), P(-0.055, -0.1), P(-0.052, -0.148)];
  else thumb = [P(-0.03, -0.02), P(-0.045, -0.04), P(-0.04, -0.06), P(0.0, -0.08)];

  let fingers = mcps.flatMap((m, i) => finger(m, ext[i]));
  if (shape === "pinch") {
    const [mx, my] = mcps[0];
    fingers = [P(mx, my), P(mx, my - 0.04), P(mx - 0.012, my - 0.055), P(mx - 0.02, my - 0.06)].concat(fingers.slice(4));
  }
  const selfie = [P(0, 0), ...thumb, ...fingers];
  return mirrorLandmarks(selfie);
}

const settings = () => ({ sensitivity: 0.5, scrollSpeed: 0.5, calibration: { ...DEFAULT_CALIBRATION } });

function run(engine: GestureEngine, frames: Array<Landmark[] | null>, start = 0, step = 33) {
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

const repeat = <T,>(v: T, n: number) => Array.from({ length: n }, () => v);

test("classifies basic poses", () => {
  for (const shape of ["point", "palm", "fist", "thumbUp", "thumbDown", "pinch"] as Shape[]) {
    const f = analyzeHand(mirrorLandmarks(hand(shape)));
    assert.equal(classifyPose(f, "none"), shape, shape);
  }
});

test("pointing moves the cursor and closing the hand clicks once", () => {
  const e = new GestureEngine(settings());
  const { actions } = run(e, [...repeat(hand("point"), 6), ...repeat(hand("fist"), 8)]);
  assert.ok(actions.some((a) => a.type === "move"));
  assert.equal(actions.filter((a) => a.type === "click").length, 1);
});

test("pinch drags and releasing ends the drag", () => {
  const e = new GestureEngine(settings());
  const { actions } = run(e, [...repeat(hand("point"), 5), ...repeat(hand("pinch"), 5), ...repeat(hand("point"), 5)]);
  const types = actions.map((a) => a.type);
  assert.ok(types.indexOf("dragStart") >= 0);
  assert.ok(types.indexOf("dragEnd") > types.indexOf("dragStart"));
  assert.equal(types.filter((x) => x === "click").length, 0);
});

test("thumb up scrolls up, thumb down scrolls down, tucking thumb stops without clicking", () => {
  const e = new GestureEngine(settings());
  const { actions } = run(e, [
    ...repeat(hand("point"), 4),
    ...repeat(hand("thumbUp"), 10),
    ...repeat(hand("fist"), 6),
    ...repeat(hand("thumbDown"), 10),
  ]);
  const scrolls = actions.filter((a): a is Extract<AirAction, { type: "scroll" }> => a.type === "scroll");
  assert.ok(scrolls.some((s) => s.dy < 0));
  assert.ok(scrolls.some((s) => s.dy > 0));
  assert.equal(actions.filter((a) => a.type === "click").length, 0);
});

test("palm swipe right switches desktop, reverse swipe returns", () => {
  const e = new GestureEngine(settings());
  const frames: Landmark[][] = [...repeat(hand("palm", 0.5, 0.65), 4)];
  for (let i = 0; i <= 8; i++) frames.push(hand("palm", 0.4 + i * 0.04, 0.65));
  const first = run(e, frames);
  const desktops = first.actions.filter((a) => a.type === "desktop");
  assert.equal(desktops.length, 1);
  assert.deepEqual(desktops[0], { type: "desktop", dir: "right" });
  assert.equal(first.last.snapshot.mode, "desktopSent");

  const back: Landmark[][] = repeat(hand("palm", 0.72, 0.65), 32);
  for (let i = 0; i <= 8; i++) back.push(hand("palm", 0.72 - i * 0.04, 0.65));
  const second = run(e, back, first.t);
  assert.deepEqual(second.actions.filter((a) => a.type === "desktop"), [{ type: "desktop", dir: "left" }]);
  assert.equal(second.last.snapshot.mode, "normal");
});

test("palm held still in the top zone shows windows, closing hand returns", () => {
  const e = new GestureEngine(settings());
  const { actions, t, last } = run(e, repeat(hand("palm", 0.5, 0.2), 40));
  assert.equal(actions.filter((a) => a.type === "windows").length, 1);
  assert.equal(last.snapshot.mode, "windows");
  const r = run(e, repeat(hand("fist", 0.5, 0.6), 12), t);
  assert.deepEqual(r.actions.filter((a) => a.type === "return"), [{ type: "return" }]);
  assert.equal(r.last.snapshot.mode, "normal");
});

test("losing the hand ends a drag and reports guidance", () => {
  const e = new GestureEngine(settings());
  const { actions, last } = run(e, [...repeat(hand("pinch"), 5), null]);
  assert.ok(actions.some((a) => a.type === "dragEnd"));
  assert.match(last.snapshot.status, /bring it into the guide/);
});
