import { test } from "node:test";
import assert from "node:assert/strict";
import { GestureEngine, effectiveAimBox, type AirAction, type Landmark } from "../src/lib/gestures.ts";
import { applyQualityLevel } from "../src/event/quality.ts";
import { LOW_LATENCY_FLOOR } from "../src/event/quality.ts";
import { hand, repeat, settings } from "./hands.ts";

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

/** Cursor gain in display pixels per camera pixel of hand movement, per axis. */
function gains(displayAspect: number) {
  const s = { ...settings(), displayAspect, cameraAspect: 16 / 9 };
  const box = effectiveAimBox(s);
  const camW = 1280;
  const camH = 720;
  const dispH = 1000;
  const dispW = dispH * displayAspect;
  return { gx: dispW / ((box.x1 - box.x0) * camW), gy: dispH / ((box.y1 - box.y0) * camH) };
}

test("uniform gain: equal horizontal and vertical cursor speed on 16:9, ultra-wide and portrait walls", () => {
  for (const aspect of [16 / 9, 32 / 9, 9 / 16]) {
    const { gx, gy } = gains(aspect);
    assert.ok(Math.abs(gx / gy - 1) < 0.02, `aspect ${aspect.toFixed(2)}: gx ${gx.toFixed(3)} gy ${gy.toFixed(3)}`);
  }
});

test("strict click protection needs a longer fist hold", () => {
  const clickDelay = (clickConfirmMs?: number) => {
    const e = new GestureEngine({ ...settings(), clickConfirmMs });
    const warm = run(e, repeat(hand("point"), 15));
    let t = warm.t;
    for (let i = 0; i < 30; i++, t += 33) if (e.update(hand("fist"), t).actions.some((a) => a.type === "click")) return i * 33;
    return -1;
  };
  const normal = clickDelay();
  const strict = clickDelay(320);
  assert.ok(normal > 0 && strict > normal, `normal ${normal} ms strict ${strict} ms`);
  assert.ok(strict >= 320 && strict <= 420, `strict ${strict} ms`);
});

test("a fist released before strict confirmation never clicks", () => {
  const e = new GestureEngine({ ...settings(), clickConfirmMs: 320 });
  const warm = run(e, repeat(hand("point"), 15));
  const { actions } = run(e, [...repeat(hand("fist"), 7), ...repeat(hand("point"), 10)], warm.t);
  assert.equal(actions.filter((a) => a.type === "click").length, 0);
});

test("low-latency mode floor caps visual cost", () => {
  assert.deepEqual(applyQualityLevel(LOW_LATENCY_FLOOR, "high", 1), { quality: "low", renderScale: 0.6 });
});
