import { test } from "node:test";
import assert from "node:assert/strict";
import { JARVIS_VOICE, escapeXml, speakableText, ssmlRate } from "../src/brain/server/tts.ts";
import { NeuralMouth, trimSilence } from "../src/brain/client/neuralVoice.ts";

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

function fakeBuffer(channels: number, len: number, rate: number, level = 0) {
  const data = Array.from({ length: channels }, () => new Float32Array(len).fill(level));
  return { numberOfChannels: channels, length: len, sampleRate: rate, duration: len / rate, getChannelData: (c: number) => data[c] };
}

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
    createBuffer = (c: number, len: number, rate = 8000) => fakeBuffer(c, len, rate);
    createBufferSource = () => ({ ...node(), start: () => {}, stop: () => {}, onended: null });
    resume = async () => {};
    decodeAudioData = async () => fakeBuffer(1, 8000, 8000, 0.5);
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

test("text that arrives while JARVIS's first sentence is being voiced is read as one passage, not word by word", async () => {
  fakeAudio();
  const asked: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const mouth = new NeuralMouth(async (text) => {
    asked.push(text);
    if (asked.length === 1) await gate;
    return new ArrayBuffer(8);
  }, { onStart() {}, onIdle() {}, fallback() {} });
  mouth.say("صباح الخير.", true);
  mouth.say("كله تمام وجاهز.", true);
  mouth.say("قولي محتاج إيه؟", true);
  assert.deepEqual(asked, ["صباح الخير."], "only the first sentence is sent at once");
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, ["صباح الخير.", "كله تمام وجاهز. قولي محتاج إيه؟"]);
});

test("English and Arabic are never joined (each language has its own voice)", async () => {
  fakeAudio();
  const asked: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const mouth = new NeuralMouth(async (text, lang) => {
    asked.push(`${lang}:${text}`);
    if (asked.length === 1) await gate;
    return new ArrayBuffer(8);
  }, { onStart() {}, onIdle() {}, fallback() {} });
  mouth.say("One.", false);
  mouth.say("اتنين.", true);
  mouth.say("Three.", false);
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, ["en:One.", "ar:اتنين.", "en:Three."]);
});

test("the silence the voice service adds around each piece is trimmed, keeping a little air", () => {
  const rate = 1000;
  const buf = fakeBuffer(1, 1000, rate);
  buf.getChannelData(0).fill(0.3, 400, 600); // speech in the middle of padding
  const ctx = { createBuffer: (c: number, len: number, r: number) => fakeBuffer(c, len, r) } as unknown as BaseAudioContext;
  const out = trimSilence(ctx, buf as unknown as AudioBuffer);
  assert.equal(out.length, 20 + 200 + 60, "20 ms before, the speech, 60 ms after");
  assert.ok(Math.abs(out.getChannelData(0)[20] - 0.3) < 1e-6, "speech starts right after the kept lead-in");
  const silent = fakeBuffer(1, 100, rate);
  assert.equal(trimSilence(ctx, silent as unknown as AudioBuffer), silent, "pure silence is left alone");
});
