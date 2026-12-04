import { test } from "node:test";
import assert from "node:assert/strict";
import { Endpointer, extractCommand } from "../src/brain/client/speech.ts";
import { styleNote } from "../src/brain/server/style.ts";

test("waits for a real pause instead of sending each phrase (no cutting the user off)", () => {
  const e = new Endpointer(1400);
  e.final("عايز أعرف", 0);
  assert.equal(e.take(600), null, "a short breath is not the end");
  e.heard(900); // still talking
  e.final("عندي اجتماعات بكرة ولا لأ", 1500);
  assert.equal(e.take(2500), null);
  assert.equal(e.take(2900), "عايز أعرف عندي اجتماعات بكرة ولا لأ");
  assert.equal(e.pending, false);
});

test("a question ends sooner, but still not instantly", () => {
  const e = new Endpointer(1400);
  e.final("what's on my calendar tomorrow?", 0);
  assert.equal(e.take(500), null);
  assert.equal(e.take(1000), "what's on my calendar tomorrow?");
});

test("interim speech keeps the utterance open", () => {
  const e = new Endpointer(1000);
  e.final("send me", 0);
  for (let t = 200; t <= 3000; t += 200) e.heard(t);
  assert.equal(e.take(3500), null);
  assert.equal(e.take(4000), "send me");
});

test("the rest of a started command needs no wake word", () => {
  assert.equal(extractCommand("وكمان الإيميلات", "wake", { followUp: true }), "وكمان الإيميلات");
  assert.equal(extractCommand("وكمان الإيميلات", "wake", {}), null);
});

test("every reply is asked to stay short and spoken", () => {
  assert.match(styleNote("who are you and what can you do"), /three short spoken sentences/);
});
