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
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, "$2")
    .replace(/\|/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Takes complete sentences off the front of a streaming buffer so speech can start before the answer is
 * finished. Short fragments wait for more text (avoids choppy prosody); `final` flushes everything.
 */
export function takeSpeakable(buffer: string, final = false, minChars = 28): { chunks: string[]; rest: string } {
  const chunks: string[] = [];
  let rest = buffer;
  const boundary = /[.!?؟…]+["')\]]?(?=\s)|\n+/g;
  let start = 0;
  let m: RegExpExecArray | null;
  let pending = "";
  while ((m = boundary.exec(buffer))) {
    const end = m.index + m[0].length;
    pending += buffer.slice(start, end);
    start = end;
    if (pending.trim().length >= minChars) {
      chunks.push(pending.trim());
      pending = "";
    }
  }
  rest = pending + buffer.slice(start);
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
    return looksIntentional(text) ? text : null;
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
  if (lang === "en") return "The user's latest message is in English. Reply in English.";
  return lang === "ar"
    ? "The user's latest message is in Arabic. Reply in Egyptian Arabic (Arabic script), naturally and briefly."
    : "The user's latest message is Egyptian Arabic written in Latin letters (Franco). Reply in Egyptian Arabic using Arabic script — not in English and not in Franco.";
}
