import { test } from "node:test";
import assert from "node:assert/strict";
import { JARVIS_VOICE, escapeXml, speakableText, ssmlRate } from "../src/brain/server/tts.ts";
import { NeuralMouth } from "../src/brain/client/neuralVoice.ts";

test("JARVIS speaks with a British voice in English and an Egyptian voice in Arabic", () => {
  assert.equal(JARVIS_VOICE.en.name, "en-GB-RyanNeural");
  assert.equal(JARVIS_VOICE.ar.name, "ar-EG-ShakirNeural");
});

test("text cannot inject markup into the voice request", () => {
  assert.equal(escapeXml(`<speak a="b">Tom & 'Jerry'</speak>`), "&lt;speak a=&quot;b&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/speak&gt;");
});

test("the voice reads words, not markdown symbols or long links", () => {
  assert.equal(speakableText("**Done.** See https://example.com/a/b?c=1 for `details`"), "Done. See link for details");
  assert.equal(speakableText("تمام يا أكرم، **خلصت**"), "تمام يا أكرم، خلصت");
  assert.equal(speakableText("a".repeat(900)).length, 600);
});

test("the speed setting shifts the voice's own rate and stays in range", () => {
  assert.equal(ssmlRate("+2%", 1), "+2%");
  assert.equal(ssmlRate("+2%", 1.1), "+12%");
  assert.equal(ssmlRate("+0%", 0.9), "-10%");
  assert.equal(ssmlRate("+0%", 5), "+30%");
  assert.equal(ssmlRate("+0%", 0.1), "-20%");
});

/** Just enough of the Web Audio API for the mouth to build its chain. */
function fakeAudio() {
  const param = () => ({ value: 0 });
  const node = (): Record<string, unknown> => {
    const n: Record<string, unknown> = {
      frequency: param(), gain: param(), Q: param(), threshold: param(), ratio: param(), attack: param(),
      release: param(), delayTime: param(), fftSize: 512, buffer: null,
      getByteTimeDomainData: () => {},
    };
    n.connect = (to: unknown) => to;
    return n;
  };
  class Ctx {
    sampleRate = 8000;
    currentTime = 0;
    destination = node();
    createBiquadFilter = node; createDynamicsCompressor = node; createGain = node; createDelay = node;
    createConvolver = node; createAnalyser = node;
    createBuffer = (_c: number, len: number) => ({ getChannelData: () => new Float32Array(len) });
    resume = async () => {};
    decodeAudioData = async () => ({ duration: 1 });
  }
  (globalThis as Record<string, unknown>).AudioContext = Ctx;
  (globalThis as Record<string, unknown>).window = globalThis;
}

test("if JARVIS's voice service fails, the browser voice says the words instead and the service rests", async () => {
  fakeAudio();
  const said: string[] = [];
  const mouth = new NeuralMouth(async () => { throw new Error("offline"); }, { onStart() {}, onIdle() {}, fallback: (t) => said.push(t) });
  assert.equal(mouth.available, true);
  mouth.say("First piece.", false);
  mouth.say("القطعة التانية.", true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(said, ["First piece.", "القطعة التانية."], "nothing is lost and order is kept");
  assert.equal(mouth.available, false, "stops calling a failing service for a while");
});

test("stopping (the user talks over JARVIS) drops everything still queued", async () => {
  fakeAudio();
  const said: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const mouth = new NeuralMouth(async () => { await gate; throw new Error("late"); }, { onStart() {}, onIdle() {}, fallback: (t) => said.push(t) });
  mouth.say("Something long.", false);
  mouth.stop();
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(said, []);
  assert.equal(mouth.busy, false);
});
