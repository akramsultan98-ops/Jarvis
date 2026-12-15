import { test } from "node:test";
import assert from "node:assert/strict";
import { LANGUAGE_SWITCH_LINE, extractCommand, isArabic, languageCommand } from "../src/brain/client/speech.ts";

test("asking for Arabic switches to Arabic, in what either recogniser writes", () => {
  for (const s of [
    "Arabic",
    "Arabic please",
    "Arabic, please.",
    "speak Arabic",
    "talk to me in Arabic",
    "switch to Arabic",
    "kallimni arabi", // the English recogniser hearing "كلمني عربي"
    "kalemni bel 3arabi",
    "كلمني عربي",
    "كلمني بالعربي",
    "بالعربي لو سمحت",
    "عربي",
  ])
    assert.equal(languageCommand(s), "ar", s);
});

test("asking for English switches back to English, in what either recogniser writes", () => {
  for (const s of [
    "English",
    "English please",
    "In English please",
    "switch to English",
    "go back to English",
    "speak with me in English",
    "رجعني انجليزي",
    "رجعني إنجليزي",
    "انجلش", // the Arabic recogniser hearing "English"
    "كلمني بالانجليزي",
  ])
    assert.equal(languageCommand(s), "en", s);
});

test("the wake word in front of the command is ignored", () => {
  assert.equal(languageCommand("Jarvis, Arabic"), "ar");
  assert.equal(languageCommand("hey Jarvis, English please"), "en");
  assert.equal(languageCommand("جارفيس كلمني عربي"), "ar");
  assert.equal(languageCommand("جارفيس انجلش"), "en");
  assert.equal(languageCommand("Jarvis"), null);
});

test("requests that only mention a language are not switches", () => {
  for (const s of [
    "say hello in Arabic",
    "translate this to English",
    "what is Arabic for hello",
    "Arabic food near me",
    "talk to me about Arabic music",
    "ترجم دي للانجليزي",
    "",
  ])
    assert.equal(languageCommand(s), null, s);
});

test("the command reaches the brain page from both recognisers", () => {
  // wake-word mode: the command follows "Jarvis", in Latin or Arabic script
  assert.equal(languageCommand(extractCommand("Jarvis, Arabic", "wake") ?? ""), "ar");
  assert.equal(languageCommand(extractCommand("جارفيس رجعني انجليزي", "wake") ?? ""), "en");
  // conversation mode: a one-word "English" / "عربي" counts, though other one-word noise doesn't
  assert.equal(extractCommand("English", "open"), "English");
  assert.equal(extractCommand("عربي", "open"), "عربي");
  assert.equal(extractCommand("hmm", "open"), null);
});

test("the confirmation is one short line in the new language, so the matching voice says it", () => {
  assert.ok(isArabic(LANGUAGE_SWITCH_LINE.ar), "Arabic line → Shakir");
  assert.ok(!isArabic(LANGUAGE_SWITCH_LINE.en), "English line → Ryan");
  for (const line of Object.values(LANGUAGE_SWITCH_LINE)) assert.ok(line.split(/\s+/).length <= 5, line);
});
