import { test } from "node:test";
import assert from "node:assert/strict";
import { GestureEngine, DEFAULT_CALIBRATION, isUsableCalibration, type AirAction, type Landmark } from "../src/lib/gestures.ts";
import { EventController, DEFAULT_EVENT_GESTURES } from "../src/event/controller.ts";
import { hand, repeat, settings } from "./hands.ts";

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
const count = (actions: AirAction[], type: AirAction["type"]) => actions.filter((a) => a.type === type).length;

test("reset during active tracking clears cursor and shows the hold-still prompt", () => {
  const e = new GestureEngine(settings());
  const warm = run(e, repeat(hand("point"), 20));
  assert.ok(warm.last.snapshot.cursor);
  e.resetSession();
  const after = e.update(hand("point"), warm.t);
  assert.equal(after.snapshot.gate, "hold-still");
  assert.match(after.snapshot.status, /Point and hold still/);
  assert.equal(after.snapshot.cursor, null, "cursor anchor cleared");
  assert.equal(after.actions.length, 0);
});

test("a fist that was forming before reset never clicks afterwards", () => {
  const e = new GestureEngine(settings());
  const warm = run(e, repeat(hand("point"), 15));
  // Fist formed and about to be confirmed …
  const mid = run(e, repeat(hand("fist"), 4), warm.t);
  assert.equal(count(mid.actions, "click"), 0, "not yet confirmed");
  e.resetSession();
  // … keeps being held after the reset: no click, no stale action at all.
  const held = run(e, repeat(hand("fist"), 30), mid.t);
  assert.equal(held.actions.length, 0);
  // Point & hold still → ready; a fist that was already closed must not click on release of the gate.
  const ready = run(e, repeat(hand("point"), 30), held.t);
  assert.equal(ready.last.snapshot.gate, "ready");
  assert.equal(count(ready.actions, "click"), 0);
  // A new, deliberate fist clicks exactly once.
  const click = run(e, repeat(hand("fist"), 14), ready.t);
  assert.equal(count(click.actions, "click"), 1);
});

test("a drag in progress is not continued after reset", () => {
  const e = new GestureEngine(settings());
  const d = run(e, [...repeat(hand("point"), 10), ...repeat(hand("pinch"), 8)]);
  assert.equal(d.last.snapshot.dragging, true);
  e.resetSession();
  const after = run(e, repeat(hand("pinch"), 20), d.t);
  assert.equal(after.actions.length, 0);
  assert.equal(after.last.snapshot.dragging, false);
});

test("scroll, swipe and windows are blocked until the gate opens", () => {
  const e = new GestureEngine(settings());
  e.resetSession();
  const frames: Landmark[][] = [...repeat(hand("thumbUp"), 15), ...repeat(hand("palm", 0.5, 0.2), 45)];
  for (let i = 0; i < 10; i++) frames.push(hand("palm", 0.3 + i * 0.05, 0.65));
  const { actions } = run(e, frames);
  assert.equal(actions.length, 0);
});

test("reset distrusts the old calibration's hand-size reference until a new calibration is set", () => {
  const calibration = { ...DEFAULT_CALIBRATION, handSize: 0.2 };
  const e = new GestureEngine({ ...settings(), calibration });
  const before = run(e, repeat(hand("point"), 20)).last.snapshot.aimBox;
  e.resetSession();
  const gated = run(e, repeat(hand("point"), 40), 1000).last.snapshot.aimBox;
  assert.ok(gated.x1 - gated.x0 > before.x1 - before.x0, "no distance scaling from the stale reference");
  e.settings = { ...e.settings, calibration: { ...DEFAULT_CALIBRATION, handSize: 0.2 } };
  const fresh = run(e, repeat(hand("point"), 40), 3000).last.snapshot.aimBox;
  assert.ok(Math.abs(fresh.x1 - fresh.x0 - (before.x1 - before.x0)) < 0.02, "new calibration reference applies");
});

test("event controller reset releases a drag and blocks commands while gated", () => {
  const c = new EventController({ ...DEFAULT_EVENT_GESTURES, acquireMs: 0 });
  const e = new GestureEngine(settings());
  let t = 0;
  let dragStarted = false;
  for (const f of [...repeat(hand("point"), 10), ...repeat(hand("pinch"), 8)]) {
    const r = e.update(f, t);
    const out = c.update({ snapshot: r.snapshot, actions: r.actions, score: 0.95, handSize: 0.12, t });
    if (out.commands.some((x) => x.type === "dragStart")) dragStarted = true;
    t += 33;
  }
  assert.ok(dragStarted);
  const release = c.resetSession();
  assert.deepEqual(release.map((x) => x.type), ["dragEnd"]);
  e.resetSession();
  const commands = [];
  for (const f of [...repeat(hand("thumbUp"), 20), ...repeat(hand("fist"), 15)]) {
    const r = e.update(f, t);
    const out = c.update({ snapshot: r.snapshot, actions: r.actions, score: 0.95, handSize: 0.12, t });
    commands.push(...out.commands);
    assert.match(out.pointer.label, /Point and hold still/);
    t += 33;
  }
  assert.equal(commands.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// "Skip · use saved" after reset
// ---------------------------------------------------------------------------------------------------

test("using the saved calibration after reset restores distance compensation", () => {
  const calibration = { ...DEFAULT_CALIBRATION, handSize: 0.2, noise: 0.001 };
  const e = new GestureEngine({ ...settings(), calibration });
  const calibratedBox = run(e, repeat(hand("point"), 40)).last.snapshot.aimBox;
  assert.equal(e.hasDistanceReference(), true);

  e.resetSession();
  assert.equal(e.hasDistanceReference(), false, "reset distrusts the reference");
  assert.equal(e.restoreSavedCalibration(), true);
  assert.equal(e.hasDistanceReference(), true, "saved reference restored");

  // Same hand at the same distance → same aim box as before the reset (distance compensation active).
  const restoredBox = run(e, repeat(hand("point"), 60), 5000).last.snapshot.aimBox;
  assert.ok(Math.abs(restoredBox.x1 - restoredBox.x0 - (calibratedBox.x1 - calibratedBox.x0)) < 0.01);
});

test("restoring the saved calibration keeps the hold-still gate and never clicks", () => {
  const e = new GestureEngine({ ...settings(), calibration: { ...DEFAULT_CALIBRATION, handSize: 0.1 } });
  const warm = run(e, [...repeat(hand("point"), 15), ...repeat(hand("fist"), 4)]); // fist forming at reset time
  e.resetSession();
  assert.equal(e.restoreSavedCalibration(), true);
  assert.equal(e.getGate(), "hold-still", "restore does not open the gate");
  const held = run(e, repeat(hand("fist"), 20), warm.t);
  assert.equal(held.actions.length, 0);
  assert.match(held.last.snapshot.status, /Point and hold still/);
  const ready = run(e, repeat(hand("point"), 30), held.t);
  assert.equal(ready.last.snapshot.gate, "ready");
  assert.equal(count(ready.actions, "click"), 0);
});

test("a missing or invalid saved calibration keeps the user blocked", () => {
  const cases = [
    { ...DEFAULT_CALIBRATION }, // never calibrated: no hand-size reference
    { ...DEFAULT_CALIBRATION, handSize: Number.NaN },
    { ...DEFAULT_CALIBRATION, handSize: 5 },
    { x0: 0.6, y0: 0.2, x1: 0.4, y1: 0.7, handSize: 0.1 }, // inverted box
    { x0: -0.4, y0: 0.2, x1: 0.4, y1: 0.7, handSize: 0.1 }, // outside the frame
  ];
  for (const calibration of cases) {
    const e = new GestureEngine({ ...settings(), calibration });
    e.resetSession();
    assert.equal(e.restoreSavedCalibration(), false, JSON.stringify(calibration));
    assert.equal(e.hasDistanceReference(), false);
    assert.equal(e.getGate(), "hold-still");
    assert.equal(isUsableCalibration(calibration), false);
  }
});
