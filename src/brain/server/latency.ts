import { takeSpeakable } from "../client/speech.ts";

/**
 * Timing helpers for `npm run latency`: one Timeline per request records when the first token arrived, when
 * the voice could start (the first chunk takeSpeakable releases — the same function the browser uses) and
 * when the answer was complete. Pure code, no network — unit tested.
 */

export interface Sample {
  /** ms from request start to the first streamed byte of any kind (text, reasoning or tool call). */
  firstToken: number | null;
  /** ms to the first answer text the user sees. */
  firstText: number | null;
  /** ms to the first chunk the voice can start speaking. */
  firstSpeech: number | null;
  /** ms to the end of the answer. */
  total: number | null;
  ok: boolean;
  note?: string;
}

export class Timeline {
  private t0: number;
  private now: () => number;
  private buf = "";
  private s: Sample = { firstToken: null, firstText: null, firstSpeech: null, total: null, ok: false };

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
    this.t0 = now();
  }

  private at() {
    return Math.round(this.now() - this.t0);
  }

  /** Any streamed sign of life (reasoning, tool call, text). */
  token() {
    this.s.firstToken ??= this.at();
  }

  /** Answer text as it streams. */
  text(delta: string) {
    if (!delta) return;
    this.token();
    if (delta.trim()) this.s.firstText ??= this.at();
    if (this.s.firstSpeech !== null) return;
    this.buf += delta;
    const { chunks, rest } = takeSpeakable(this.buf, false, { first: true });
    this.buf = rest;
    if (chunks.length) this.s.firstSpeech = this.at();
  }

  /** Something spoken before the answer (an acknowledgement while tools run): the voice starts here. */
  speech(text: string) {
    if (!text.trim()) return;
    this.token();
    this.s.firstSpeech ??= this.at();
  }

  end(ok: boolean, note?: string): Sample {
    // A short answer is spoken when the stream ends (takeSpeakable's final flush).
    if (ok && this.s.firstSpeech === null && this.buf.trim()) this.s.firstSpeech = this.at();
    this.s.total = this.at();
    this.s.ok = ok;
    if (note) this.s.note = note;
    return { ...this.s };
  }
}

export function median(xs: Array<number | null>): number | null {
  const v = xs.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}

export interface Row {
  /** e.g. "model gemma-4-31b-it:free" or "path JARVIS" */
  subject: string;
  question: string;
  samples: Sample[];
}

export interface Summary {
  subject: string;
  question: string;
  firstToken: number | null;
  firstText: number | null;
  firstSpeech: number | null;
  total: number | null;
  ok: number;
  runs: number;
  notes: string[];
}

export function summarize(r: Row): Summary {
  return {
    subject: r.subject,
    question: r.question,
    firstToken: median(r.samples.map((s) => s.firstToken)),
    firstText: median(r.samples.filter((s) => s.ok).map((s) => s.firstText)),
    firstSpeech: median(r.samples.filter((s) => s.ok).map((s) => s.firstSpeech)),
    total: median(r.samples.filter((s) => s.ok).map((s) => s.total)),
    ok: r.samples.filter((s) => s.ok).length,
    runs: r.samples.length,
    notes: [...new Set(r.samples.map((s) => s.note).filter((n): n is string => Boolean(n)))],
  };
}

export const secs = (ms: number | null) => (ms === null ? "—" : `${(ms / 1000).toFixed(1)}s`);

/** Plain-text table, one line per subject × question. */
export function formatTable(rows: Summary[], previous: Summary[] = []): string {
  const key = (s: Summary) => `${s.subject}|${s.question}`;
  const before = new Map(previous.map((p) => [key(p), p]));
  const delta = (now: number | null, then: number | null | undefined) => (now === null || then === null || then === undefined ? "" : ` (${now <= then ? "−" : "+"}${secs(Math.abs(now - then))})`);
  const lines = [`${"subject".padEnd(34)} ${"question".padEnd(8)} ${"1st token".padEnd(18)} ${"1st speech".padEnd(18)} ${"total".padEnd(18)} ok`];
  for (const s of rows) {
    const p = before.get(key(s));
    lines.push(
      `${s.subject.slice(0, 34).padEnd(34)} ${s.question.padEnd(8)} ${(secs(s.firstToken) + delta(s.firstToken, p?.firstToken)).padEnd(18)} ${(secs(s.firstSpeech) + delta(s.firstSpeech, p?.firstSpeech)).padEnd(18)} ${(secs(s.total) + delta(s.total, p?.total)).padEnd(18)} ${s.ok}/${s.runs}${s.notes.length ? `  ${s.notes.join("; ").slice(0, 80)}` : ""}`,
    );
  }
  return lines.join("\n");
}
