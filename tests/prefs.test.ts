import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LANG, DEFAULT_PREFS, PREFS_VERSION, loadPrefs, nextListenLang, savePrefs } from "../src/brain/client/prefs.ts";
import { greeting } from "../src/brain/client/greeting.ts";

test("a first visit starts in English with the JARVIS voice", () => {
  assert.equal(DEFAULT_LANG, "en-US");
  for (const raw of [null, "", "not json", "null", "42"]) {
    const p = loadPrefs(raw);
    assert.equal(p.lang, "en-US", `lang for ${JSON.stringify(raw)}`);
    assert.equal(p.voice.jarvis, true, `voice engine for ${JSON.stringify(raw)}`);
  }
  assert.deepEqual(loadPrefs(null), DEFAULT_PREFS);
});

test("old saved settings (Arabic default, browser voice) don't override the new defaults", () => {
  const v2 = JSON.stringify({ v: 2, mode: "open", lang: "ar-EG", muted: true, brain: "hermes", voice: { en: "Microsoft Ryan", ar: "Microsoft Shakir", rate: 1.2, jarvis: false } });
  const p = loadPrefs(v2);
  assert.equal(p.lang, "en-US", "the saved ar-EG is dropped");
  assert.equal(p.voice.jarvis, true, "the JARVIS voice is the engine again");
  // everything else the user chose is kept
  assert.equal(p.mode, "open");
  assert.equal(p.muted, true);
  assert.equal(p.brain, "hermes");
  assert.equal(p.voice.en, "Microsoft Ryan");
  assert.equal(p.voice.ar, "Microsoft Shakir");
  assert.equal(p.voice.rate, 1.2);
  assert.equal(loadPrefs(JSON.stringify({ lang: "ar-EG" })).lang, "en-US", "unversioned settings too");
});

test("settings saved by this version are kept, including a manual switch to Arabic or the browser voice", () => {
  const saved = savePrefs({ ...DEFAULT_PREFS, lang: "ar-EG", voice: { ...DEFAULT_PREFS.voice, jarvis: false } });
  assert.equal(JSON.parse(saved).v, PREFS_VERSION);
  const p = loadPrefs(saved);
  assert.equal(p.lang, "ar-EG");
  assert.equal(p.voice.jarvis, false);
  assert.deepEqual(loadPrefs(savePrefs(DEFAULT_PREFS)), DEFAULT_PREFS, "round trip");
});

test("unknown or broken saved values fall back to the defaults", () => {
  const p = loadPrefs(JSON.stringify({ v: PREFS_VERSION, lang: "fr-FR", mode: "x", brain: "gpt", voice: { rate: "fast", en: 3 } }));
  assert.equal(p.lang, "en-US");
  assert.equal(p.mode, "wake");
  assert.equal(p.brain, "auto");
  assert.equal(p.voice.rate, DEFAULT_PREFS.voice.rate);
  assert.equal(p.voice.en, null);
  assert.equal(p.voice.jarvis, true);
});

test("the microphone switches to Arabic only on clear Arabic, and back to English on English", () => {
  assert.equal(nextListenLang("en-US", "ازيك يا جارفيس، إيه أخبار الإيميلات؟"), "ar-EG");
  assert.equal(nextListenLang("ar-EG", "what are my unread emails?"), "en-US");
  assert.equal(nextListenLang("ar-EG", "hi Jarvis"), "en-US");
  assert.equal(nextListenLang("en-GB", "what's on today?"), "en-GB", "a British setting stays British");
  assert.equal(nextListenLang("en-US", "what's on today?"), "en-US");
  assert.equal(nextListenLang("ar-EG", "تمام كده"), "ar-EG");
});

test("unclear input keeps the current listening language", () => {
  // Franco is typed Arabic in Latin letters: JARVIS still answers in Arabic, but the microphone isn't switched.
  assert.equal(nextListenLang("en-US", "ezayak ya jarvis, 3ayz a3raf el emails"), "en-US");
  assert.equal(nextListenLang("ar-EG", "ezayak ya jarvis, 3ayz a3raf el emails"), "ar-EG");
  // A lone English word (e.g. "OK" misheard by the Arabic recogniser) is not enough to switch.
  assert.equal(nextListenLang("ar-EG", "OK"), "ar-EG");
  assert.equal(nextListenLang("ar-EG", "  "), "ar-EG");
});

test("the greeting is in English by default and in Arabic only when listening in Arabic", () => {
  const isAr = (s: string) => /[؀-ۿ]/.test(s);
  const user = { name: "Akram", nameAr: "أكرم" };
  const en = greeting(loadPrefs(null).lang, false, user, () => 0);
  assert.ok(!isAr(en), en);
  assert.match(en, /^Good (morning|afternoon|evening), Akram\. /);
  assert.match(greeting(DEFAULT_LANG, true, null, () => 0), /demo mode/);
  assert.ok(isAr(greeting("ar-EG", false, user, () => 0)));
});

test("the voice starts listening in English and speaks with the JARVIS voice, the browser voice only as fallback", async () => {
  const { VoiceIO } = await import("../src/brain/client/voice.ts");
  const { JARVIS_VOICE } = await import("../src/brain/server/tts.ts");
  const v = new VoiceIO({} as ConstructorParameters<typeof VoiceIO>[0], { fetchAudio: async () => new ArrayBuffer(0) });
  assert.equal(v.lang, "en-US");
  assert.equal(v.useNeural, true);
  assert.equal(JARVIS_VOICE.en.name, "en-GB-RyanNeural", "English is spoken by Ryan");
  assert.equal(DEFAULT_PREFS.voice.jarvis, true);
});
