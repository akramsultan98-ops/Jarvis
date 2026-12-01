import type { BrainConfig } from "./config.ts";
import type { MemoryStore, Task } from "./memory.ts";
import { GitHub } from "./connectors/github.ts";
import { Notion } from "./connectors/notion.ts";

/**
 * The attention engine — JARVIS watching your back. It checks your task list, GitHub and Notion for what needs
 * you (overdue and due work, review requests, failing CI, stale issues) and ranks it. Deterministic rules only:
 * no model calls, so it costs nothing and never invents an item. JARVIS speaks the top items when you engage
 * and refreshes them in the background.
 */

export interface AttentionItem {
  id: string;
  source: "tasks" | "github" | "notion";
  title: string;
  detail: string;
  url?: string;
  /** 0–100; higher first. */
  priority: number;
  /** What JARVIS can do about it with one click. */
  ask: string;
}

export interface AttentionReport {
  generatedAt: string;
  items: AttentionItem[];
  sources: Array<{ name: string; ok: boolean; error?: string }>;
  briefing: { en: string; ar: string };
}

/** Today's date (YYYY-MM-DD) in the user's timezone. */
export function todayIn(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from.slice(0, 10))) / 86_400_000);

/** Overdue and due-today tasks, plus undated tasks left open for two weeks. */
export function taskAttention(tasks: Task[], today: string): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const t of tasks) {
    if (t.done) continue;
    if (t.due) {
      const late = days(t.due, today);
      if (late > 0) out.push({ id: `task-${t.id}`, source: "tasks", title: t.text, detail: `overdue by ${late} day${late === 1 ? "" : "s"}`, priority: Math.min(95, 85 + late), ask: `Help me finish this overdue task: ${t.text}` });
      else if (late === 0) out.push({ id: `task-${t.id}`, source: "tasks", title: t.text, detail: "due today", priority: 80, ask: `Help me get this done today: ${t.text}` });
      else if (late === -1) out.push({ id: `task-${t.id}`, source: "tasks", title: t.text, detail: "due tomorrow", priority: 55, ask: `Help me prepare for: ${t.text}` });
    } else {
      const open = days(t.createdAt, today);
      if (open >= 14) out.push({ id: `task-${t.id}`, source: "tasks", title: t.text, detail: `open for ${open} days`, priority: 30, ask: `This task has been open for ${open} days: "${t.text}". Should I break it down or drop it?` });
    }
  }
  return out;
}

/** Spoken briefing for the top items (no model involved). */
export function briefing(items: AttentionItem[]): { en: string; ar: string } {
  if (!items.length) return { en: "Nothing urgent needs you right now.", ar: "مفيش حاجة مستعجلة محتاجاك دلوقتي." };
  const top = items.slice(0, 3);
  const n = items.length;
  const en = `${n === 1 ? "One thing needs" : `${n} things need`} your attention. ${top.map((i, k) => `${["First", "Then", "And"][k] ?? "Also"}: ${i.title}, ${i.detail}.`).join(" ")}`;
  const ar = `${n === 1 ? "فيه حاجة واحدة محتاجاك" : `فيه ${n} حاجات محتاجينك`}. ${top.map((i, k) => `${["أولاً", "بعدها", "وكمان"][k] ?? "كمان"}: ${i.title}.`).join(" ")}`;
  return { en, ar };
}

let cache: { at: number; key: string; report: AttentionReport } | null = null;

export interface AttentionDeps {
  github?: (token: string) => { attention(now?: number): Promise<Array<{ id: string; kind: string; title: string; detail: string; url: string; ageDays: number }>> };
  notion?: (token: string) => { attention(today?: string): Promise<Array<{ id: string; title: string; detail: string; url: string; overdueDays: number }>> };
}

export async function gatherAttention(cfg: BrainConfig, memory: MemoryStore, opts: { fresh?: boolean; deps?: AttentionDeps; now?: Date } = {}): Promise<AttentionReport> {
  const key = `${cfg.dataDir}|${cfg.githubToken ? 1 : 0}|${cfg.notionToken ? 1 : 0}`;
  if (!opts.fresh && cache && cache.key === key && Date.now() - cache.at < 5 * 60_000) return cache.report;
  const now = opts.now ?? new Date();
  const today = todayIn(cfg.timezone, now);
  const sources: AttentionReport["sources"] = [];
  const items: AttentionItem[] = [];

  const doc = await memory.read();
  items.push(...taskAttention(doc.tasks, today));
  sources.push({ name: "tasks", ok: true });

  const jobs: Array<Promise<void>> = [];
  if (cfg.githubToken) {
    const gh = (opts.deps?.github ?? ((t: string) => new GitHub(t)))(cfg.githubToken);
    jobs.push(
      gh.attention(now.getTime()).then(
        (list) => {
          for (const g of list)
            items.push({
              id: g.id,
              source: "github",
              title: g.title,
              detail: g.detail,
              url: g.url,
              priority: g.kind === "review" ? 82 : g.kind === "ci" ? 78 : Math.min(60, 40 + g.ageDays),
              ask: g.kind === "review" ? `Summarise this pull request so I can review it: ${g.url}` : g.kind === "ci" ? `Why is CI failing here and what should I check first? ${g.url}` : `What is the status of this issue and what's the next step? ${g.url}`,
            });
          sources.push({ name: "github", ok: true });
        },
        (err: Error) => void sources.push({ name: "github", ok: false, error: err.message.slice(0, 160) }),
      ),
    );
  }
  if (cfg.notionToken) {
    const no = (opts.deps?.notion ?? ((t: string) => new Notion(t)))(cfg.notionToken);
    jobs.push(
      no.attention(today).then(
        (list) => {
          for (const x of list) items.push({ id: x.id, source: "notion", title: x.title, detail: x.detail, url: x.url, priority: x.overdueDays > 0 ? Math.min(92, 84 + x.overdueDays) : 76, ask: `Help me with this Notion item: ${x.title} (${x.detail}). ${x.url}` });
          sources.push({ name: "notion", ok: true });
        },
        (err: Error) => void sources.push({ name: "notion", ok: false, error: err.message.slice(0, 160) }),
      ),
    );
  }
  await Promise.all(jobs);

  items.sort((a, b) => b.priority - a.priority || a.title.localeCompare(b.title));
  const report: AttentionReport = { generatedAt: now.toISOString(), items: items.slice(0, 20), sources, briefing: briefing(items) };
  cache = { at: Date.now(), key, report };
  return report;
}
