/**
 * Notion connector (read-only). Uses an internal integration secret (NOTION_TOKEN). Create it at
 * notion.so/profile/integrations, then share the pages/databases JARVIS may read with that integration
 * (page ⋯ → Connections). Nothing here writes to Notion.
 */

const API = "https://api.notion.com/v1";
const VERSION = "2022-06-28";

type Fetch = typeof fetch;

/** The service's own error message ("Bad credentials", "Could not find page…"), not the raw JSON. */
async function reason(res: Response): Promise<string> {
  const raw = await res.text().catch(() => "");
  try {
    const j = JSON.parse(raw) as { message?: string };
    if (j.message) return j.message.slice(0, 160);
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 160) || res.statusText;
}
type Json = Record<string, unknown>;

export interface NotionAttention {
  id: string;
  title: string;
  detail: string;
  url: string;
  due: string;
  overdueDays: number;
}

const DONE = /^(done|complete(d)?|finished|closed|archived|cancel(l)?ed|shipped|مكتمل|تم|منتهي)$/i;

/** Plain text of a Notion rich-text array. */
const plain = (rt: unknown): string => (Array.isArray(rt) ? rt.map((t) => (t as { plain_text?: string }).plain_text ?? "").join("") : "");

/** The title of a page or database object, whatever its title property is called. */
export function titleOf(obj: Json): string {
  if (Array.isArray(obj.title)) return plain(obj.title) || "Untitled";
  const props = (obj.properties ?? {}) as Record<string, { type?: string; title?: unknown }>;
  for (const p of Object.values(props)) if (p.type === "title") return plain(p.title) || "Untitled";
  return "Untitled";
}

/** Readable summary of a page's properties (status, dates, people, selects…). */
export function propertiesOf(page: Json): Record<string, string> {
  const out: Record<string, string> = {};
  const props = (page.properties ?? {}) as Record<string, Json>;
  for (const [name, p] of Object.entries(props)) {
    const t = p.type as string;
    const v = p[t] as unknown;
    let s = "";
    if (t === "title" || t === "rich_text") s = plain(v);
    else if (t === "status" || t === "select") s = (v as { name?: string } | null)?.name ?? "";
    else if (t === "multi_select") s = ((v as Array<{ name: string }>) ?? []).map((x) => x.name).join(", ");
    else if (t === "date") s = [(v as { start?: string } | null)?.start, (v as { end?: string } | null)?.end].filter(Boolean).join(" → ");
    else if (t === "checkbox") s = v ? "yes" : "no";
    else if (t === "number") s = v == null ? "" : String(v);
    else if (t === "people") s = ((v as Array<{ name?: string }>) ?? []).map((x) => x.name ?? "").join(", ");
    else if (t === "url" || t === "email" || t === "phone_number") s = String(v ?? "");
    if (s) out[name] = s.slice(0, 200);
  }
  return out;
}

/** Text content of blocks (paragraphs, headings, lists, to-dos…). */
export function blocksToText(blocks: Json[]): string {
  return blocks
    .map((b) => {
      const t = b.type as string;
      const v = (b[t] ?? {}) as { rich_text?: unknown; checked?: boolean };
      const text = plain(v.rich_text);
      if (!text) return "";
      if (t.startsWith("heading")) return `\n## ${text}`;
      if (t === "to_do") return `${v.checked ? "[x]" : "[ ]"} ${text}`;
      if (t.includes("list_item")) return `- ${text}`;
      return text;
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

/**
 * Finds open, dated items in a database row: a date property in the past or due today, and no "done" status
 * or checked "done" checkbox. Returns null when the row does not need attention.
 */
export function rowAttention(page: Json, today: string): NotionAttention | null {
  const props = (page.properties ?? {}) as Record<string, Json>;
  let due: string | null = null;
  let done = false;
  for (const [name, p] of Object.entries(props)) {
    const t = p.type as string;
    if (t === "date" && /due|deadline|date|موعد|تاريخ/i.test(name) && !due) due = ((p.date as { start?: string } | null)?.start ?? null)?.slice(0, 10) ?? null;
    if ((t === "status" || t === "select") && /status|state|الحالة/i.test(name) && DONE.test(((p[t] as { name?: string } | null)?.name ?? "").trim())) done = true;
    if (t === "checkbox" && /done|complete|تم/i.test(name) && p.checkbox === true) done = true;
  }
  if (!due || done || due > today) return null;
  const overdueDays = Math.round((Date.parse(today) - Date.parse(due)) / 86_400_000);
  return {
    id: `notion-${page.id as string}`,
    title: titleOf(page),
    detail: overdueDays > 0 ? `overdue ${overdueDays} day${overdueDays === 1 ? "" : "s"} (due ${due})` : "due today",
    url: (page.url as string) ?? "",
    due,
    overdueDays,
  };
}

export class Notion {
  private token: string;
  private fetchFn: Fetch;
  private base: string;

  constructor(token: string, opts: { fetchFn?: Fetch; baseUrl?: string } = {}) {
    this.token = token;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.base = opts.baseUrl ?? API;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "notion-version": VERSION, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`Notion ${res.status}: ${await reason(res)}`);
    return (await res.json()) as T;
  }

  /** Search pages and databases shared with the integration. */
  async search(query: string, limit = 10) {
    const r = await this.call<{ results: Json[] }>("POST", "/search", { query, page_size: Math.min(limit, 25), sort: { direction: "descending", timestamp: "last_edited_time" } });
    return r.results.map((o) => ({ id: o.id as string, type: o.object as string, title: titleOf(o), url: o.url as string, edited: o.last_edited_time as string, properties: o.object === "page" ? propertiesOf(o) : undefined }));
  }

  /** A page's properties and its text content (first ~100 blocks). */
  async readPage(id: string) {
    const clean = id.replace(/^https?:\/\/[^\s]*?([0-9a-f]{32})(\?.*)?$/i, "$1").replace(/-/g, "");
    if (!/^[0-9a-f]{32}$/i.test(clean)) throw new Error("Give a Notion page id or link");
    const [page, blocks] = await Promise.all([this.call<Json>("GET", `/pages/${clean}`), this.call<{ results: Json[] }>("GET", `/blocks/${clean}/children?page_size=100`)]);
    return { title: titleOf(page), url: page.url as string, properties: propertiesOf(page), content: blocksToText(blocks.results).slice(0, 8000) };
  }

  /** Rows of every shared database whose due date has arrived and which are not done. */
  async attention(today = new Date().toISOString().slice(0, 10)): Promise<NotionAttention[]> {
    const dbs = await this.call<{ results: Json[] }>("POST", "/search", { filter: { property: "object", value: "database" }, page_size: 10 });
    const out: NotionAttention[] = [];
    await Promise.all(
      dbs.results.map(async (db) => {
        const rows = await this.call<{ results: Json[] }>("POST", `/databases/${db.id as string}/query`, { page_size: 50, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] }).catch(() => ({ results: [] as Json[] }));
        for (const row of rows.results) {
          const a = rowAttention(row, today);
          if (a) out.push({ ...a, detail: `${titleOf(db)} · ${a.detail}` });
        }
      }),
    );
    return out;
  }
}
