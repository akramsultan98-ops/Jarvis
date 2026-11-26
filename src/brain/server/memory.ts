import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * JARVIS long-term memory: facts, preferences, people, projects, corrections, tasks and answer feedback.
 * Stored as one JSON document in the data directory (written atomically). Corrections are what make the
 * brain more accurate over time — they are injected into every conversation and override older beliefs.
 */

export type MemoryKind = "fact" | "preference" | "person" | "project" | "correction";

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  text: string;
  tags: string[];
  createdAt: string;
  source: "user" | "assistant" | "feedback";
}

export interface Task {
  id: string;
  text: string;
  due: string | null;
  done: boolean;
  createdAt: string;
  doneAt: string | null;
}

export interface Feedback {
  id: string;
  rating: "up" | "down";
  question: string;
  answer: string;
  note: string;
  createdAt: string;
}

export interface MemoryDoc {
  version: 1;
  items: MemoryItem[];
  tasks: Task[];
  feedback: Feedback[];
}

const EMPTY: MemoryDoc = { version: 1, items: [], tasks: [], feedback: [] };
const LIMITS = { items: 5000, tasks: 2000, feedback: 5000, text: 2000 };

const STOP = new Set(
  "a an the and or of to in on for with at by from is are was were be been it this that these those i me my we our you your he she they them his her their what who when where how why do does did can could should would will just about please jarvis".split(
    " ",
  ),
);

/** Lower-case word tokens without stop words; keeps Arabic letters and digits. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
}

/**
 * Ranks texts against a query: token overlap weighted by rarity (IDF over the candidate set), with a prefix
 * match for word stems ("meeting" ~ "meetings") and a boost for exact phrase hits. Deterministic.
 */
export function rank<T>(query: string, items: T[], textOf: (item: T) => string, limit = 8): Array<{ item: T; score: number }> {
  const q = [...new Set(tokenize(query))];
  if (!q.length) return [];
  const docs = items.map((item) => ({ item, toks: tokenize(textOf(item)), raw: textOf(item).toLowerCase() }));
  const df = new Map<string, number>();
  for (const t of q) df.set(t, docs.filter((d) => d.toks.some((w) => w === t || (t.length > 3 && (w.startsWith(t) || t.startsWith(w)) && w.length > 3))).length);
  const N = docs.length;
  const phrase = query.toLowerCase().trim();
  return docs
    .map((d) => {
      let score = 0;
      for (const t of q) {
        const exact = d.toks.filter((w) => w === t).length;
        const stem = exact ? 0 : d.toks.filter((w) => t.length > 3 && w.length > 3 && (w.startsWith(t) || t.startsWith(w))).length;
        if (!exact && !stem) continue;
        const idf = Math.log(1 + N / (1 + (df.get(t) ?? 0)));
        score += idf * (Math.min(exact, 3) + 0.6 * Math.min(stem, 3));
      }
      if (score > 0 && phrase.length > 4 && d.raw.includes(phrase)) score *= 1.5;
      return { item: d.item, score: score / Math.sqrt(1 + d.toks.length / 40) };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, LIMITS.text);

export class MemoryStore {
  private file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "memory.json");
  }

  async read(): Promise<MemoryDoc> {
    try {
      const doc = JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<MemoryDoc>;
      return { version: 1, items: doc.items ?? [], tasks: doc.tasks ?? [], feedback: doc.feedback ?? [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(EMPTY);
      throw err;
    }
  }

  /** Serialised read-modify-write with an atomic rename, so concurrent requests never lose an update. */
  update<R>(fn: (doc: MemoryDoc) => R): Promise<R> {
    const run = this.queue.then(async () => {
      const doc = await this.read();
      const result = fn(doc);
      doc.items = doc.items.slice(-LIMITS.items);
      doc.tasks = doc.tasks.slice(-LIMITS.tasks);
      doc.feedback = doc.feedback.slice(-LIMITS.feedback);
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async remember(kind: MemoryKind, text: string, tags: string[] = [], source: MemoryItem["source"] = "assistant"): Promise<MemoryItem> {
    const body = clean(text);
    if (!body) throw new Error("Nothing to remember.");
    return this.update((doc) => {
      const dup = doc.items.find((i) => i.kind === kind && i.text.toLowerCase() === body.toLowerCase());
      if (dup) return dup;
      const item: MemoryItem = { id: `m_${randomUUID().slice(0, 8)}`, kind, text: body, tags: tags.map(clean).filter(Boolean).slice(0, 8), createdAt: new Date().toISOString(), source };
      doc.items.push(item);
      return item;
    });
  }

  async forget(id: string): Promise<boolean> {
    return this.update((doc) => {
      const n = doc.items.length;
      doc.items = doc.items.filter((i) => i.id !== id);
      return doc.items.length < n;
    });
  }

  async search(query: string, limit = 8): Promise<MemoryItem[]> {
    const doc = await this.read();
    return rank(query, doc.items, (i) => `${i.kind} ${i.text} ${i.tags.join(" ")}`, limit).map((r) => r.item);
  }

  async addTask(text: string, due: string | null): Promise<Task> {
    const body = clean(text);
    if (!body) throw new Error("A task needs a description.");
    return this.update((doc) => {
      const task: Task = { id: `t_${randomUUID().slice(0, 8)}`, text: body, due, done: false, createdAt: new Date().toISOString(), doneAt: null };
      doc.tasks.push(task);
      return task;
    });
  }

  async completeTask(idOrText: string): Promise<Task | null> {
    return this.update((doc) => {
      const open = doc.tasks.filter((t) => !t.done);
      const t = open.find((x) => x.id === idOrText) ?? rank(idOrText, open, (x) => x.text, 1)[0]?.item ?? null;
      if (t) {
        t.done = true;
        t.doneAt = new Date().toISOString();
      }
      return t;
    });
  }

  async addFeedback(f: Omit<Feedback, "id" | "createdAt">): Promise<{ feedback: Feedback; correction: MemoryItem | null }> {
    const feedback: Feedback = { ...f, question: clean(f.question), answer: clean(f.answer), note: clean(f.note), id: `f_${randomUUID().slice(0, 8)}`, createdAt: new Date().toISOString() };
    await this.update((doc) => void doc.feedback.push(feedback));
    let correction: MemoryItem | null = null;
    if (f.rating === "down" && feedback.note) {
      const q = feedback.question.slice(0, 200);
      correction = await this.remember("correction", `When asked "${q}", my answer was wrong. Correct information: ${feedback.note}`, ["feedback"], "feedback");
    }
    return { feedback, correction };
  }
}

/** The memory block placed in the system prompt: every correction (newest first) plus the most useful facts. */
export function memoryBriefing(doc: MemoryDoc, maxChars = 6000): string {
  const corrections = doc.items.filter((i) => i.kind === "correction").reverse();
  const known = doc.items.filter((i) => i.kind !== "correction").reverse();
  const open = doc.tasks.filter((t) => !t.done);
  const lines: string[] = [];
  if (corrections.length) {
    lines.push("Corrections the user has given you (these override anything you believed before):");
    for (const c of corrections) lines.push(`- [${c.id}] ${c.text}`);
  }
  if (known.length) {
    lines.push("", "What you know about the user (from memory — search memory for more):");
    for (const k of known) lines.push(`- [${k.id}] (${k.kind}) ${k.text}`);
  }
  if (open.length) {
    lines.push("", `Open tasks (${open.length}):`);
    for (const t of open.slice(-15)) lines.push(`- [${t.id}] ${t.text}${t.due ? ` (due ${t.due})` : ""}`);
  }
  let out = lines.join("\n");
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n… (more in memory — use memory_search)`;
  return out || "Memory is empty so far. Learn about the user as you go: save stable facts, preferences and corrections.";
}
