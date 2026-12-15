/** Pure text helpers for the voice loop (no browser APIs — unit tested). */

/** Removes Markdown and URLs so the speech synthesiser reads natural sentences. */
export function toSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " (code shown on screen) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "the link on screen")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/^\s*\d{1,2}[.)]\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, "$2")
    .replace(/\|/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SpeakableOptions {
  /** Shortest sentence spoken on its own; shorter ones wait to join the next (default 28). */
  minChars?: number;
  /**
   * Nothing of this answer has been spoken yet: start at the first natural pause — a short sentence or a clause
   * ending in a comma ("تمام يا أكرم،", "Right, here's the thing,") — so the voice starts as early as possible.
   */
  first?: boolean;
  /** A run-on sentence longer than this is split at its last clause boundary, so speech never stalls (default 160). */
  maxChars?: number;
}

const FIRST_MIN = 12;
const CLAUSE = /[,،;؛:—–](?=\s)/g;

/**
 * Takes speakable pieces off the front of a streaming buffer so speech can start before the answer is finished:
 * whole sentences, the first clause of an answer, or a clause of a very long sentence. Short fragments wait for
 * more text (avoids choppy prosody); `final` flushes everything.
 */
export function takeSpeakable(buffer: string, final = false, options: number | SpeakableOptions = {}): { chunks: string[]; rest: string } {
  const o: SpeakableOptions = typeof options === "number" ? { minChars: options } : options;
  const first = Boolean(o.first);
  const minChars = first ? FIRST_MIN : (o.minChars ?? 28);
  const maxChars = o.maxChars ?? 160;
  const chunks: string[] = [];
  const boundary = /[.!?؟…]+["')\]]?(?=\s)|\n+/g;
  let start = 0;
  let m: RegExpExecArray | null;
  let pending = "";
  while ((m = boundary.exec(buffer))) {
    const end = m.index + m[0].length;
    pending += buffer.slice(start, end);
    start = end;
    if (pending.trim().length >= (chunks.length ? (o.minChars ?? 28) : minChars)) {
      chunks.push(pending.trim());
      pending = "";
    }
  }
  let rest = pending + buffer.slice(start);
  if (!final) {
    // no sentence end yet: the first clause of an answer, or a clause of a run-on sentence
    const need = first && !chunks.length ? FIRST_MIN : rest.trim().length > maxChars ? 40 : 0;
    if (need) {
      let cut = -1;
      CLAUSE.lastIndex = 0;
      while ((m = CLAUSE.exec(rest))) {
        if (rest.slice(0, m.index + 1).trim().length < need) continue;
        cut = m.index + 1;
        if (first && !chunks.length) break; // earliest pause for the first words; latest pause for a long sentence
      }
      if (cut > 0) {
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut);
      }
    }
  }
  if (final && rest.trim()) {
    chunks.push(rest.trim());
    rest = "";
  }
  return { chunks: chunks.map(toSpeech).filter(Boolean), rest };
}

const WAKE_STRIP = /^.*?(?:\b(?:hey|ok|okay)\s+)?(?:\bjarvis\b|\bjervis\b|جارفيس|جارڤيس)[\s,.:!?،]*/i;

/**
 * Decides whether a recognised utterance is meant for JARVIS.
 * - "open" mode: everything the user says is a command.
 * - "wake" mode: only utterances containing the wake word, unless a follow-up window is open.
 * While JARVIS is speaking, only the wake word counts (the microphone also hears the speaker).
 */
const SHORT_REPLY = /^(yes|yeah|yep|no|nope|ok|okay|sure|thanks|thank you|stop|cancel|continue|go on|more|again|repeat|أيوه|ايوه|اه|لا|تمام|ماشي|شكرا|كمل|كفاية|وقف|تاني)[.!?؟]*$/i;

/**
 * Without the wake word, only speech that reads like a request counts: two or more real words, or a short
 * reply ("yes", "stop", "تمام"). Background noise that recognition turns into "54.75.com", "uh" or a lone
 * number is ignored instead of being sent to the brain.
 */
export function looksIntentional(text: string): boolean {
  const t = text.trim();
  if (SHORT_REPLY.test(t)) return true;
  const words = t.split(/\s+/).filter((w) => /[\p{L}]{2,}/u.test(w) && !/^[\w-]+(\.[\w-]+)+$/.test(w));
  return words.length >= 2;
}

export function extractCommand(transcript: string, mode: "wake" | "open", opts: { followUp?: boolean; speaking?: boolean } = {}): string | null {
  const text = transcript.trim();
  if (!text) return null;
  const hasWake = /\bjarvis\b|\bjervis\b|جارفيس|جارڤيس/i.test(text);
  if (opts.speaking) return hasWake ? text.replace(WAKE_STRIP, "").trim() || "" : null;
  if (mode === "open" || opts.followUp) {
    if (hasWake) return text.replace(WAKE_STRIP, "").trim() || text;
    return looksIntentional(text) || languageCommand(text) ? text : null; // a bare "English" / "عربي" counts too
  }
  if (!hasWake) return null;
  return text.replace(WAKE_STRIP, "").trim();
}

/** True when a chunk is mostly Arabic script — it must be read by an Arabic voice, English by an English one. */
export function isArabic(text: string): boolean {
  const ar = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return ar > 0 && ar >= latin;
}

export interface VoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
}

const MALE = /\b(ryan|thomas|george|oliver|alfie|elliot|andrew|brian|christopher|eric|guy|roger|steffan|davis|tony|jason|daniel|arthur|david|mark|james|william|liam|shakir|hamed|naayf|male)\b/i;
const FEMALE = /\b(sonia|libby|maisie|abbi|bella|hollie|olivia|aria|ava|emma|jenny|michelle|ana|nancy|sara|jane|zira|hazel|susan|catherine|salma|zariyah|hoda|amira|female|samantha|karen|moira|tessa|serena)\b/i;

/**
 * Scores a speech-synthesis voice for JARVIS — a calm British male, like the films. Neural voices
 * ("Natural"/"Neural"/"Online", e.g. Microsoft Edge's Ryan or Thomas, Shakir for Egyptian Arabic) sound human;
 * classic local voices sound robotic. Returns null for a voice in the wrong language.
 */
export function scoreVoice(v: VoiceLike, lang: "en" | "ar"): number | null {
  const l = v.lang.toLowerCase().replace("_", "-");
  if (!l.startsWith(lang)) return null;
  let score = 0;
  if (/natural|neural/i.test(v.name)) score += 100;
  if (/online/i.test(v.name)) score += 40;
  if (/google/i.test(v.name)) score += 15;
  if (MALE.test(v.name)) score += 60;
  if (FEMALE.test(v.name)) score -= 80;
  if (lang === "ar") {
    if (l === "ar-eg") score += 30;
    if (/shakir/i.test(v.name)) score += 10;
  } else {
    if (l === "en-gb") score += 25; // British, like JARVIS
    if (/ryan/i.test(v.name)) score += 20;
    if (/thomas/i.test(v.name)) score += 12;
    if (l === "en-us") score += 5;
  }
  return score;
}

export function pickBestVoice<T extends VoiceLike>(voices: T[], lang: "en" | "ar"): T | null {
  return rankVoices(voices, lang)[0] ?? null;
}

/** All voices of a language, best first (for the voice picker). */
export function rankVoices<T extends VoiceLike>(voices: T[], lang: "en" | "ar"): T[] {
  return voices
    .map((v) => ({ v, s: scoreVoice(v, lang) }))
    .filter((x): x is { v: T; s: number } => x.s !== null)
    .sort((a, b) => b.s - a.s || a.v.name.localeCompare(b.v.name))
    .map((x) => x.v);
}

export const isNaturalVoice = (name: string) => /natural|neural|online/i.test(name);
export const isMaleVoice = (name: string) => MALE.test(name) && !FEMALE.test(name);

const FRANCO_WORDS = new Set(
  "ana enta enty inta inty ezay ezayak ezayek eh eih leh keda kda msh mesh mish 3ayz 3ayez 3awz 3awez delwa2ty dlw2ty bta3 bta3ty bta3y 3shan 3ashan ma3a ma3aya feh fih momkn mumkin tamam aho ahu bs bas kman kaman 7aga 2oly 2olly 2ool ya3ny ya3ni lesa lessa 5alas khalas yalla emta fen feen meen min 3and 3ndy 3andi ba2a howa heya e7na ento"
    .split(" "),
);

/**
 * The language of a message: Arabic script, Egyptian Arabic written in Latin letters ("Franco": ezayak, 3ayz,
 * delwa2ty) or English. JARVIS answers Arabic and Franco in Egyptian Arabic (Arabic script, so the voice can
 * read it) and English in English.
 */
export function detectLanguage(text: string): "ar" | "franco" | "en" {
  if (isArabic(text)) return "ar";
  const words = text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const digitWords = words.filter((w) => /[a-z]/.test(w) && /[2356789]/.test(w)).length;
  const known = new Set(words.filter((w) => FRANCO_WORDS.has(w))).size;
  return digitWords >= 1 || known >= 2 ? "franco" : "en";
}

/** One line for the model: which language to answer in, decided by code rather than left to the model. */
export function languageInstruction(text: string): string {
  const lang = detectLanguage(text);
  if (lang === "en") return "The user's latest message is in English. Reply in English — relaxed and conversational, with contractions.";
  const how = "Egyptian colloquial Arabic the way people in Cairo talk (عامية مصرية: دلوقتي، عايز، مفيش، إزاي) — not فصحى and not English translated word for word";
  return lang === "ar"
    ? `The user's latest message is in Arabic. Reply in ${how}, in Arabic script, naturally and briefly.`
    : `The user's latest message is Egyptian Arabic written in Latin letters (Franco). Reply in Egyptian Arabic using Arabic script — ${how}. Not in English and not in Franco.`;
}

/**
 * Decides when the user has finished talking. Browser recognition marks a phrase "final" at every short
 * pause, so sending each final phrase cut the user off mid-sentence. Final phrases are collected instead,
 * and the whole utterance is released only after a real pause with no new speech.
 */
export class Endpointer {
  private text = "";
  private due = 0;
  private silenceMs: number;
  constructor(silenceMs = 1400) {
    this.silenceMs = silenceMs;
  }

  get pending(): boolean {
    return this.text.length > 0;
  }

  /** What has been collected so far (shown as a live caption). */
  get current(): string {
    return this.text;
  }

  /** A finished phrase was recognised. */
  final(phrase: string, now: number) {
    const p = phrase.trim();
    if (!p) return;
    this.text = this.text ? `${this.text} ${p}` : p;
    // A question usually means they are done; still wait a little in case they go on.
    this.due = now + (/[?؟]$/.test(p) ? Math.round(this.silenceMs * 0.7) : this.silenceMs);
  }

  /** The user is still talking (interim words arrived): keep waiting. */
  heard(now: number) {
    if (this.text) this.due = Math.max(this.due, now + this.silenceMs);
  }

  /** The complete utterance once the pause is long enough, otherwise null. */
  take(now: number): string | null {
    if (!this.text || now < this.due) return null;
    const t = this.text;
    this.text = "";
    return t;
  }

  clear() {
    this.text = "";
  }
}

/**
 * "Jarvis, Arabic" / "Arabic please" / "كلمني عربي" → "ar"; "Jarvis, English" / "رجعني انجليزي" → "en"; else null.
 * The English recogniser can't write Arabic script (it hears "kallimni arabi"), and the Arabic one may write
 * "English" as "انجلش", so each command is matched in English, Arabic script and Franco. Only a whole utterance
 * that is just the command counts: "say hello in Arabic" or "translate this to English" are normal requests.
 */
export function languageCommand(text: string): "ar" | "en" | null {
  const t = text
    .toLowerCase()
    .replace(/[ً-ْـ]/g, "") // harakat, tatweel
    .replace(/[إأآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/[.,!?؟،:;"'()…-]+/g, " ")
    .replace(/\b(?:hey|ok|okay)\s+(?=jarvis|jervis)/g, " ")
    .replace(/\b(?:jarvis|jervis)\b|جارفيس|جارڤيس|جارفس/g, " ")
    .replace(/\b(?:please|pls|plz|now|ya)\b|لو سمحت|من فضلك|دلوقتي|^\s*يا\s/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  const enVerb = "(?:(?:speak|talk|reply|answer|switch|change|go|come|get|back|use|listen|be)(?: (?:to me in|with me in|me in|back to|back in|to|in|back))? )?(?:(?:in|to) )?";
  const arVerb = "(?:(?:كلمني|كلمنى|اتكلم|اتكلمي|نتكلم|كلم|رد|ردي|حول|حولني|رجعني|رجع|ارجع|خليك|خلينا|يلا|اسمعني) )?(?:(?:ب|بال|ال|على|علي) ?)?";
  const fVerb = "(?:(?:kalemni|kallemni|kalimni|kallimni|kalemny|kallimny|etkalem|itkalim|etkallem|rag3ni|raga3ni|ragga3ni|raggaani|7awel|hawel) )?(?:(?:b|bel|bil|bl|el|al) ?)?";
  const AR = "(?:arabic|arabi|araby|3arabi|3araby|egyptian arabic|masry|masri)";
  const EN = "(?:english|engelizy|engelizi|englizi|ingilizi|inglizi)";
  const ARw = "(?:عربي|العربي|مصري|المصري)";
  const ENw = "(?:انجليزي|انجلش|انجليش|انقليزي|انكليزي|الانجليزي)";
  const tail = "(?: (?:mode|language|please))?";
  if (new RegExp(`^${enVerb}${AR}${tail}$`).test(t) || new RegExp(`^${fVerb}${AR}$`).test(t) || new RegExp(`^${arVerb}${ARw}$`).test(t)) return "ar";
  if (new RegExp(`^${enVerb}${EN}${tail}$`).test(t) || new RegExp(`^${fVerb}${EN}$`).test(t) || new RegExp(`^${arVerb}${ENw}$`).test(t)) return "en";
  return null;
}

/** What JARVIS says after switching — short, in the new language, so the matching voice (Shakir or Ryan) says it. */
export const LANGUAGE_SWITCH_LINE = { ar: "تمام، هكلمك عربي.", en: "Sure, English it is." } as const;
