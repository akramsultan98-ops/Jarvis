import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CALIBRATION, type AirAction, type EngineSnapshot } from "../src/lib/gestures.ts";
import { DEFAULT_EVENT_GESTURES, EventController, type EventCommand } from "../src/event/controller.ts";

function snap(partial: Partial<EngineSnapshot> = {}): EngineSnapshot {
  return {
    handPresent: true,
    gate: "ready",
    gateProgress: 0,
    pose: "point",
    rawPose: "point",
    cursor: { x: 0.5, y: 0.5 },
    dragging: false,
    scrolling: 0,
    mode: "normal",
    status: "",
    progress: null,
    progressKind: null,
    swipeDir: 0,
    inTopZone: false,
    hand: null,
    aimBox: DEFAULT_CALIBRATION,
    cursorVelocity: { x: 0, y: 0 },
    cursorRaw: null,
    lowConfidence: false,
    holding: false,
    noise: 0.0015,
    ...partial,
  };
}

const settings = { ...DEFAULT_EVENT_GESTURES, acquireMs: 100, idleTimeoutMs: 1000 };

function feed(c: EventController, frames: Array<{ t: number; actions?: AirAction[]; s?: Partial<EngineSnapshot>; score?: number; size?: number }>) {
  const commands: EventCommand[] = [];
  let last;
  for (const f of frames) {
    last = c.update({ snapshot: snap(f.s), actions: f.actions ?? [], score: f.score ?? 0.95, handSize: f.size ?? 0.12, t: f.t });
    commands.push(...last.commands);
  }
  return { commands, pointer: last!.pointer };
}

test("commands are ignored until the hand has been acquired", () => {
  const c = new EventController(settings);
  const { commands } = feed(c, [
    { t: 0, actions: [{ type: "click", x: 0.5, y: 0.5 }] },
    { t: 50, actions: [{ type: "desktop", dir: "right" }] },
    { t: 150, actions: [{ type: "click", x: 0.5, y: 0.5 }] },
  ]);
  assert.deepEqual(commands, [{ type: "select", x: 0.5, y: 0.5 }]);
});

test("low confidence and far-away hands never trigger", () => {
  const c = new EventController(settings);
  const low = feed(c, [0, 200, 400].map((t) => ({ t, score: 0.3, actions: [{ type: "click", x: 0.5, y: 0.5 } as AirAction] })));
  assert.equal(low.commands.length, 0);
  assert.equal(low.pointer.engagement, "unsteady");
  const far = feed(c, [600, 800].map((t) => ({ t, size: 0.02, actions: [{ type: "click", x: 0.5, y: 0.5 } as AirAction] })));
  assert.equal(far.commands.length, 0);
  assert.equal(far.pointer.engagement, "far");
});

test("scene switches respect the cooldown", () => {
  const c = new EventController(settings);
  const swipe: AirAction = { type: "desktop", dir: "left" };
  const { commands } = feed(c, [
    { t: 0 },
    { t: 200, actions: [swipe] },
    { t: 700, actions: [swipe] },
    { t: 1700, actions: [swipe] },
  ]);
  assert.deepEqual(commands, [
    { type: "scene", dir: -1 },
    { type: "scene", dir: -1 },
  ]);
});

test("holding a thumb navigates once, then repeats", () => {
  const c = new EventController(settings);
  const frames = [{ t: 0 }, { t: 200 }];
  for (let t = 233; t <= 1700; t += 33) frames.push({ t, s: { scrolling: 1, pose: "thumbUp" } } as never);
  const { commands } = feed(c, frames);
  const steps = commands.filter((x) => x.type === "navigate");
  assert.equal(steps.length, 2);
  assert.ok(steps.every((x) => x.type === "navigate" && x.step === 1));
});

test("drag produces deltas and is released once the hand is lost past the grace period", () => {
  const c = new EventController(settings);
  const out = feed(c, [
    { t: 0 },
    { t: 200, actions: [{ type: "move", x: 0.4, y: 0.4 }, { type: "dragStart", x: 0.4, y: 0.4 }] },
    { t: 233, actions: [{ type: "move", x: 0.5, y: 0.45 }] },
    { t: 266, s: { handPresent: false, pose: "none" } },
    { t: 700, s: { handPresent: false, pose: "none" } },
  ]);
  const types = out.commands.map((x) => x.type);
  assert.deepEqual(types, ["dragStart", "dragMove", "dragEnd"]);
  const move = out.commands[1] as Extract<EventCommand, { type: "dragMove" }>;
  assert.ok(Math.abs(move.dx - 0.1) < 1e-9 && Math.abs(move.dy - 0.05) < 1e-9);
});

test("goes idle after the timeout with no hand", () => {
  const c = new EventController(settings);
  const { pointer } = feed(c, [
    { t: 0 },
    { t: 500, s: { handPresent: false } },
    { t: 1700, s: { handPresent: false } },
  ]);
  assert.equal(pointer.engagement, "idle");
});

test("an engaged guest survives brief dropouts and small confidence dips", () => {
  const c = new EventController(settings);
  const { pointer, commands } = feed(c, [
    { t: 0 },
    { t: 150 },
    { t: 183, s: { handPresent: false } },
    { t: 216, score: settings.minConfidence - 0.1 },
    { t: 250, actions: [{ type: "click", x: 0.5, y: 0.5 }] },
  ]);
  assert.equal(pointer.engagement, "active");
  assert.deepEqual(commands, [{ type: "select", x: 0.5, y: 0.5 }]);

  const lost = feed(c, [{ t: 300, s: { handPresent: false } }, { t: 700, s: { handPresent: false } }]);
  assert.notEqual(lost.pointer.engagement, "active");
});
