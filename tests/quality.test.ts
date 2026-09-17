import { test } from "node:test";
import assert from "node:assert/strict";
import { QualityGovernor, applyQualityLevel, MAX_QUALITY_LEVEL } from "../src/event/quality.ts";

test("quality levels never exceed the operator's settings", () => {
  assert.deepEqual(applyQualityLevel(0, "medium", 0.8), { quality: "medium", renderScale: 0.8 });
  assert.deepEqual(applyQualityLevel(2, "high", 1), { quality: "low", renderScale: 1 });
  assert.deepEqual(applyQualityLevel(MAX_QUALITY_LEVEL, "high", 1), { quality: "low", renderScale: 0.5 });
  assert.deepEqual(applyQualityLevel(4, "low", 0.4), { quality: "low", renderScale: 0.4 });
});

test("governor steps down while tracking struggles, with settling time between steps", () => {
  const g = new QualityGovernor();
  assert.equal(g.update({ trackingFps: 11, renderFrameP95: 50, now: 0 }), true);
  assert.equal(g.level, 1);
  assert.equal(g.update({ trackingFps: 11, renderFrameP95: 50, now: 1000 }), false, "waits for metrics to settle");
  g.update({ trackingFps: 11, renderFrameP95: 50, now: 3500 });
  assert.equal(g.level, 2);
});

test("governor recovers only after sustained headroom", () => {
  const g = new QualityGovernor();
  g.update({ trackingFps: 10, renderFrameP95: 40, now: 0 });
  g.update({ trackingFps: 10, renderFrameP95: 40, now: 3500 });
  assert.equal(g.level, 2);
  for (let t = 7000; t < 15000; t += 1000) g.update({ trackingFps: 29, renderFrameP95: 17, now: t });
  assert.equal(g.level, 2, "not yet: needs 8 s of headroom");
  g.update({ trackingFps: 29, renderFrameP95: 17, now: 15500 });
  assert.equal(g.level, 1);
});
