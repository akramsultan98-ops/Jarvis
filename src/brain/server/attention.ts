import type { BrainConfig } from "./config.ts";
import type { MemoryStore, Task } from "./memory.ts";
import { GitHub } from "./connectors/github.ts";
import { Notion } from "./connectors/notion.ts";
import { Outlook } from "./connectors/outlook.ts";
import { N8n } from "./connectors/n8n.ts";
import { meetingAttention } from "./connectors/meetings.ts";

/**
 * The attention engine — JARVIS watching your back. It checks your task list, GitHub and Notion for what needs
 * you (overdue and due work, review requests, failing CI, stale issues) and ranks it. Deterministic rules only:
 * no model calls, so it costs nothing and never invents an item. JARVIS speaks the top items when you engage
 * and refreshes them in the background.
 */

export interface AttentionItem {
  id: string;
  source: "tasks" | "github" | "notion" | "mail" | "n8n" | "meetings";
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
  outlook?: (url: string, secret: string) => { attention(now?: number): Promise<{ items: Array<{ id: string; kind: string; title: string; detail: string; url: string; priority: number }>; problems: string[] }> };
  n8n?: (base: string, key: string) => { failures(hours?: number, now?: number): Promise<Array<{ workflowId: string; workflow: string; failures: number; lastAt: string; url: string }>> };
}

export async function gatherAttention(cfg: BrainConfig, memory: MemoryStore, opts: { fresh?: boolean; deps?: AttentionDeps; now?: Date } = {}): Promise<AttentionReport> {
  const key = `${cfg.dataDir}|${cfg.githubToken ? 1 : 0}|${cfg.notionToken ? 1 : 0}|${cfg.outlook ? 1 : 0}|${cfg.n8n ? 1 : 0}|${cfg.meetingsDir ? 1 : 0}`;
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
  if (cfg.outlook) {
    const ol = (opts.deps?.outlook ?? ((u: string, s: string) => new Outlook(u, s)))(cfg.outlook.url, cfg.outlook.secret);
    jobs.push(
      ol.attention(now.getTime()).then(
        ({ items: list, problems }) => {
          for (const m of list)
            items.push({
              id: m.id,
              source: "mail",
              title: m.title,
              detail: m.detail,
              url: m.url,
              priority: m.priority,
              ask: m.kind === "meeting" ? `Brief me for this meeting: ${m.title} (${m.detail}). What do I need to know or prepare?` : `Summarise this email and suggest a reply I can review (do not send anything): ${m.title}`,
            });
          sources.push(problems.length ? { name: "mail", ok: false, error: problems.join(" · ").slice(0, 200) } : { name: "mail", ok: true });
        },
        (err: Error) => void sources.push({ name: "mail", ok: false, error: err.message.slice(0, 160) }),
      ),
    );
  }
  if (cfg.n8n) {
    const n = (opts.deps?.n8n ?? ((b: string, k: string) => new N8n(b, k)))(cfg.n8n.baseUrl, cfg.n8n.apiKey);
    jobs.push(
      n.failures(24, now.getTime()).then(
        (list) => {
          for (const f of list)
            items.push({ id: `n8n-${f.workflowId}`, source: "n8n", title: `Automation failing: ${f.workflow}`, detail: `${f.failures} failed run${f.failures === 1 ? "" : "s"} in 24h · last ${new Date(f.lastAt).toLocaleTimeString("en-GB", { timeZone: cfg.timezone, hour: "2-digit", minute: "2-digit" })}`, url: f.url, priority: Math.min(80, 66 + f.failures * 2), ask: `My n8n workflow "${f.workflow}" failed ${f.failures} time(s) today. What should I check first?` });
          sources.push({ name: "n8n", ok: true });
        },
        (err: Error) => void sources.push({ name: "n8n", ok: false, error: err.message.slice(0, 160) }),
      ),
    );
  }
  if (cfg.meetingsDir) {
    jobs.push(
      meetingAttention(cfg.meetingsDir, now.getTime()).then(
        (list) => {
          for (const t of list) items.push({ id: t.id, source: "meetings", title: t.title, detail: t.detail, priority: t.priority, ask: `Help me with this action item from the meeting "${t.meeting}": ${t.title}` });
          sources.push({ name: "meetings", ok: true });
        },
        (err: Error) => void sources.push({ name: "meetings", ok: false, error: err.message.slice(0, 160) }),
      ),
    );
  }
  await Promise.all(jobs);

  items.sort((a, b) => b.priority - a.priority || a.title.localeCompare(b.title));
  const report: AttentionReport = { generatedAt: now.toISOString(), items: items.slice(0, 20), sources, briefing: briefing(items) };
  cache = { at: Date.now(), key, report };
  return report;
}
