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
export function extractCommand(transcript: string, mode: "wake" | "open", opts: { followUp?: boolean; speaking?: boolean } = {}): string | null {
  const text = transcript.trim();
  if (!text) return null;
  const hasWake = /\bjarvis\b|\bjervis\b|جارفيس|جارڤيس/i.test(text);
  if (opts.speaking) return hasWake ? text.replace(WAKE_STRIP, "").trim() || "" : null;
  if (mode === "open" || opts.followUp) return hasWake ? text.replace(WAKE_STRIP, "").trim() || text : text;
  if (!hasWake) return null;
  return text.replace(WAKE_STRIP, "").trim();
}
