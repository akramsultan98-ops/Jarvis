import { detectLanguage } from "./speech.ts";
import type { VoiceLang } from "./voice.ts";

/**
 * Saved settings for the JARVIS page (kept in localStorage). JARVIS starts in English with its own neural
 * voice (Ryan, studio tone); the browser voice is only a fallback or a manual choice.
 *
 * v3: English is the default listening language and the JARVIS voice the default engine. Settings saved by
 * older versions (when Arabic was the default) keep their mode, brain, mute and chosen voices, but not
 * their language or voice engine — otherwise an old "ar-EG" would override the new default for ever.
 */
export const PREFS_VERSION = 3;
export const DEFAULT_LANG: VoiceLang = "en-US";

export interface VoicePrefs {
  en: string | null;
  ar: string | null;
  rate: number;
  /** true (default) = JARVIS's own neural voice; false = the browser's voices. */
  jarvis?: boolean;
}

export interface Prefs {
  mode: "wake" | "open";
  lang: VoiceLang;
  muted: boolean;
  brain: "auto" | "claude" | "hermes";
  voice: VoicePrefs;
}

export const DEFAULT_VOICE: VoicePrefs = { en: null, ar: null, rate: 1.05, jarvis: true };
export const DEFAULT_PREFS: Prefs = { mode: "wake", lang: DEFAULT_LANG, muted: false, brain: "auto", voice: DEFAULT_VOICE };

const LANGS: VoiceLang[] = ["en-US", "en-GB", "ar-EG"];

/** Saved settings → the settings to use; anything missing, unknown or from an older version falls back to the defaults. */
export function loadPrefs(raw: string | null): Prefs {
  let p: Partial<Prefs> & { v?: number };
  try {
    p = JSON.parse(raw ?? "{}") ?? {};
  } catch {
    return { ...DEFAULT_PREFS };
  }
  if (typeof p !== "object") return { ...DEFAULT_PREFS };
  const current = p.v === PREFS_VERSION;
  const v = p.voice && typeof p.voice === "object" ? p.voice : null;
  return {
    mode: p.mode === "open" ? "open" : "wake",
    lang: current && p.lang && LANGS.includes(p.lang) ? p.lang : DEFAULT_LANG,
    muted: p.muted === true,
    brain: p.brain === "claude" || p.brain === "hermes" ? p.brain : "auto",
    voice: v
      ? {
          en: typeof v.en === "string" ? v.en : null,
          ar: typeof v.ar === "string" ? v.ar : null,
          rate: typeof v.rate === "number" && Number.isFinite(v.rate) ? v.rate : DEFAULT_VOICE.rate,
          // Older settings may have the browser voice selected; v3 starts everyone on the JARVIS voice again.
          jarvis: current ? v.jarvis !== false : true,
        }
      : { ...DEFAULT_VOICE },
  };
}

export function savePrefs(p: Prefs): string {
  return JSON.stringify({ v: PREFS_VERSION, ...p });
}

/**
 * The language the microphone should listen in after the user said or typed `text`.
 * Arabic script → Egyptian Arabic; English → English (keeping a British setting); anything unclear — Franco,
 * or too little text to tell, e.g. a lone "ok" misheard by the Arabic recogniser — keeps the current language.
 */
export function nextListenLang(current: VoiceLang, text: string): VoiceLang {
  const said = detectLanguage(text);
  if (said === "ar") return "ar-EG";
  if (said === "en" && (text.match(/[A-Za-z]{2,}/g) ?? []).length >= 2) return current.startsWith("en") ? current : DEFAULT_LANG;
  return current;
}
