import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { BrainConfig } from "./config.ts";
import type { ConnectorInfo } from "../types.ts";
import { MemoryStore } from "./memory.ts";
import { loadKnowledge, searchKnowledge } from "./knowledge.ts";
import { GitHub } from "./connectors/github.ts";
import { Notion } from "./connectors/notion.ts";
import { Outlook } from "./connectors/outlook.ts";
import { N8n } from "./connectors/n8n.ts";
import { readMeeting, recentMeetings, searchMeetings } from "./connectors/meetings.ts";

/**
 * The brain's hands. Every tool is a deterministic function with a validated input — the model decides
 * WHAT to look up, these functions decide what is TRUE. Results are JSON strings the model reads back.
 */

export interface ToolContext {
  cfg: BrainConfig;
  memory: MemoryStore;
  emitAction: (url: string, label: string) => void;
}

const schemas = {
  memory_search: z.object({ query: z.string().min(1).max(500) }),
  memory_save: z.object({
    kind: z.enum(["fact", "preference", "person", "project", "correction"]),
    text: z.string().min(2).max(2000),
    tags: z.array(z.string().max(40)).max(8).optional(),
  }),
  memory_forget: z.object({ id: z.string().regex(/^m_[a-z0-9-]{4,}$/i) }),
  tasks: z.object({
    action: z.enum(["list", "add", "complete"]),
    text: z.string().max(500).optional(),
    due: z.string().max(40).optional(),
    include_done: z.boolean().optional(),
  }),
  knowledge_search: z.object({ query: z.string().min(1).max(500), limit: z.number().int().min(1).max(10).optional() }),
  connector_request: z.object({
    connector: z.string().min(2).max(32),
    path: z.string().min(1).max(500),
    query: z.record(z.string(), z.string().max(500)).optional(),
  }),
  system_status: z.object({}),
  open_link: z.object({ url: z.string().url().max(2000), label: z.string().min(1).max(80) }),
  github_repos: z.object({ limit: z.number().int().min(1).max(50).optional() }),
  github_repo_activity: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  github_search: z.object({ query: z.string().min(1).max(300), limit: z.number().int().min(1).max(30).optional() }),
  notion_search: z.object({ query: z.string().max(300), limit: z.number().int().min(1).max(25).optional() }),
  notion_read_page: z.object({ page: z.string().min(8).max(300) }),
  needs_attention: z.object({}),
  email_inbox: z.object({ limit: z.number().int().min(1).max(50).optional(), days: z.number().int().min(1).max(30).optional(), include_read: z.boolean().optional() }),
  email_search: z.object({ query: z.string().min(1).max(200), limit: z.number().int().min(1).max(50).optional() }),
  calendar_upcoming: z.object({ hours: z.number().int().min(1).max(168).optional() }),
  n8n_workflows: z.object({}),
  meetings_recent: z.object({ limit: z.number().int().min(1).max(30).optional() }),
  meeting_read: z.object({ meeting: z.string().min(1).max(300) }),
  meetings_search: z.object({ query: z.string().min(1).max(300), limit: z.number().int().min(1).max(10).optional() }),
  n8n_failures: z.object({ hours: z.number().int().min(1).max(168).optional() }),
} as const;

type ToolName = keyof typeof schemas;

const def = (name: ToolName, description: string, input_schema: Anthropic.Beta.BetaTool.InputSchema): Anthropic.Beta.BetaTool => ({
  name,
  description,
  input_schema,
  eager_input_streaming: true,
});

export function toolDefinitions(cfg: BrainConfig): Anthropic.Beta.BetaToolUnion[] {
  const tools: Anthropic.Beta.BetaToolUnion[] = [
    def("memory_search", "Search long-term memory about the user: facts, preferences, people, projects and past corrections. Use before answering anything personal you are not certain of.", {
      type: "object",
      properties: { query: { type: "string", description: "Keywords to look for" } },
      required: ["query"],
    }),
    def(
      "memory_save",
      "Save something worth remembering across conversations: a stable fact, preference, person, project, or a correction the user gave you. Save corrections whenever the user says you were wrong. Do not save secrets (passwords, card numbers, tokens).",
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "preference", "person", "project", "correction"] },
          text: { type: "string", description: "One self-contained sentence, written so it makes sense later without this conversation" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["kind", "text"],
      },
    ),
    def("memory_forget", "Delete one memory by id (ids look like m_ab12cd34) when the user asks you to forget it or it is outdated.", {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }),
    def("tasks", "The user's personal task list: list open tasks, add a task (optional due date, ISO format), or complete one by id or description.", {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "complete"] },
        text: { type: "string", description: "Task description (add) or task id / description (complete)" },
        due: { type: "string", description: "Due date, YYYY-MM-DD or ISO date-time" },
        include_done: { type: "boolean" },
      },
      required: ["action"],
    }),
    def("system_status", "Report which connectors are online, memory statistics, the current date and time, and the model in use.", { type: "object", properties: {} }),
    def("open_link", "Offer the user a link to open (a document, dashboard, map, search). Shown as a button; it is never opened automatically. Only offer links the user clearly asked for or that came from a tool result — never turn an unclear or fragmentary message (e.g. a stray domain or number) into a link; ask what they meant instead.", {
      type: "object",
      properties: { url: { type: "string" }, label: { type: "string", description: "Short button label" } },
      required: ["url", "label"],
    }),
  ];
  if (cfg.knowledgeDir) {
    tools.push(
      def("knowledge_search", "Search the user's own documents and notes (their knowledge folder). Returns passages with file names — quote and name the file you used.", {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } },
        required: ["query"],
      }),
    );
  }
  if (cfg.httpConnectors.length) {
    const list = cfg.httpConnectors.map((c) => `- ${c.id}: ${c.label}${c.description ? ` — ${c.description}` : ""}`).join("\n");
    tools.push(
      def("connector_request", `Read data from one of the user's connected work systems (HTTP GET, read-only). Available connectors:\n${list}`, {
        type: "object",
        properties: {
          connector: { type: "string", enum: cfg.httpConnectors.map((c) => c.id) },
          path: { type: "string", description: "Path on that system, starting with /" },
          query: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["connector", "path"],
      }),
    );
  }
  if (cfg.githubToken) {
    tools.push(
      def("github_repos", "List the user's GitHub repositories (their projects), most recently active first.", { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 } } }),
      def("github_repo_activity", "Recent commits, open pull requests and latest CI runs of one repository (owner/name).", { type: "object", properties: { repo: { type: "string", description: "owner/name" } }, required: ["repo"] }),
      def("github_search", "Search GitHub issues and pull requests with GitHub search syntax, e.g. 'is:open is:pr author:@me' or 'is:open is:issue assignee:@me repo:owner/name'.", {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 30 } },
        required: ["query"],
      }),
    );
  }
  if (cfg.notionToken) {
    tools.push(
      def("notion_search", "Search the user's Notion pages and databases (only those shared with JARVIS). Empty query lists recently edited ones.", {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 25 } },
        required: ["query"],
      }),
      def("notion_read_page", "Read one Notion page (properties and text) by id or link.", { type: "object", properties: { page: { type: "string", description: "Page id or notion.so link" } }, required: ["page"] }),
    );
  }
  if (cfg.outlook) {
    tools.push(
      def("email_inbox", "The user's company Outlook inbox (read-only): recent unread messages with sender, subject, importance, flag and a short preview. Set include_read to see read mail too.", {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 50 }, days: { type: "integer", minimum: 1, maximum: 30 }, include_read: { type: "boolean" } },
      }),
      def("email_search", "Search the user's Outlook mail (subject, sender, body) — e.g. a client name, an RFQ number, a hotel.", {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } },
        required: ["query"],
      }),
      def("calendar_upcoming", "The user's Outlook calendar for the next hours (default 24): meetings with time, place and organizer. Times are UTC — convert to the user's time zone.", {
        type: "object",
        properties: { hours: { type: "integer", minimum: 1, maximum: 168 } },
      }),
    );
  }
  if (cfg.meetingsDir) {
    tools.push(
      def("meetings_recent", "The user's recent meetings recorded by Cicada (Teams, Zoom or any call, in any language): title, start time, languages spoken, length, open action items.", {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 30 } },
      }),
      def("meeting_read", "Read one recorded meeting: its notes (summary, conclusions, action items) and the start of the transcript. Give the meeting's id, file name or part of its title.", {
        type: "object",
        properties: { meeting: { type: "string" } },
        required: ["meeting"],
      }),
      def("meetings_search", "Search all recorded meetings (notes and transcripts) for a topic, client, name or decision.", {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } },
        required: ["query"],
      }),
    );
  }
  if (cfg.n8n) {
    tools.push(
      def("n8n_workflows", "List the user's n8n automations and whether each is active.", { type: "object", properties: {} }),
      def("n8n_failures", "n8n automations that failed recently (default last 24 hours), with links to the failed runs.", { type: "object", properties: { hours: { type: "integer", minimum: 1, maximum: 168 } } }),
    );
  }
  tools.push(def("needs_attention", "What needs the user's attention right now across their tasks, GitHub and Notion: overdue or due tasks, review requests, failing CI, stale issues. Use for 'what am I missing', 'what should I do now', daily briefings.", { type: "object", properties: {} }));
  if (cfg.web) {
    tools.push({ type: "web_search_20260209", name: "web_search", max_uses: 5 });
    tools.push({ type: "web_fetch_20260209", name: "web_fetch", max_uses: 3 });
  }
  for (const s of cfg.mcpServers) tools.push({ type: "mcp_toolset", mcp_server_name: s.name });
  return tools;
}

/** Which orbiting node on the neural core lights up for a tool call. */
export function connectorFor(name: string, input: unknown): string {
  if (name.startsWith("memory_")) return "memory";
  if (name === "tasks") return "tasks";
  if (name === "knowledge_search") return "knowledge";
  if (name === "web_search" || name === "web_fetch") return "web";
  if (name === "connector_request" && typeof input === "object" && input && "connector" in input) return String((input as { connector: unknown }).connector);
  if (name.startsWith("github_")) return "github";
  if (name.startsWith("notion_")) return "notion";
  if (name.startsWith("email_") || name === "calendar_upcoming") return "mail";
  if (name.startsWith("n8n_")) return "n8n";
  if (name.startsWith("meeting")) return "meetings";
  if (name === "system_status" || name === "open_link" || name === "needs_attention") return "core";
  return name;
}

export async function connectorCatalog(cfg: BrainConfig): Promise<ConnectorInfo[]> {
  const list: ConnectorInfo[] = [
    { id: "memory", label: "Memory", kind: "memory", status: "online", detail: cfg.ephemeralStorage ? "Ephemeral on this host — set JARVIS_DATA_DIR" : "Long-term memory & corrections" },
    { id: "tasks", label: "Tasks", kind: "tasks", status: "online", detail: "Personal task list" },
  ];
  if (cfg.knowledgeDir) {
    try {
      const k = await loadKnowledge(cfg.knowledgeDir);
      list.push({ id: "knowledge", label: "Knowledge", kind: "knowledge", status: "online", detail: `${k.files} documents` });
    } catch {
      list.push({ id: "knowledge", label: "Knowledge", kind: "knowledge", status: "offline", detail: "Folder not readable" });
    }
  } else list.push({ id: "knowledge", label: "Knowledge", kind: "knowledge", status: "needs-setup", detail: "Set JARVIS_KNOWLEDGE_DIR" });
  list.push({ id: "web", label: "Web", kind: "web", status: cfg.web && cfg.live ? "online" : cfg.web ? "needs-setup" : "offline", detail: cfg.web ? "Search & fetch" : "Disabled (JARVIS_WEB=0)" });
  for (const c of cfg.httpConnectors) list.push({ id: c.id, label: c.label, kind: "http", status: "online", detail: c.description ?? new URL(c.baseUrl).host });
  list.push(cfg.githubToken ? { id: "github", label: "GitHub", kind: "http", status: "online", detail: "Projects, PRs, CI (read-only)" } : { id: "github", label: "GitHub", kind: "http", status: "needs-setup", detail: "Set GITHUB_TOKEN" });
  list.push(cfg.notionToken ? { id: "notion", label: "Notion", kind: "http", status: "online", detail: "Pages & databases (read-only)" } : { id: "notion", label: "Notion", kind: "http", status: "needs-setup", detail: "Set NOTION_TOKEN" });
  if (!cfg.httpConnectors.some((c) => c.id === "eventops")) list.push({ id: "eventops", label: "EventOps", kind: "http", status: "needs-setup", detail: "Add to JARVIS_HTTP_CONNECTORS" });
  for (const s of cfg.mcpServers) list.push({ id: s.name, label: s.name, kind: "mcp", status: cfg.live ? "online" : "needs-setup", detail: `MCP · ${new URL(s.url).host}` });
  list.push(cfg.outlook ? { id: "mail", label: "Outlook", kind: "http", status: "online", detail: "Mail & calendar via n8n (read-only)" } : { id: "mail", label: "Outlook", kind: "http", status: "needs-setup", detail: "Set N8N_OUTLOOK_URL + N8N_WEBHOOK_SECRET" });
  list.push(cfg.meetingsDir ? { id: "meetings", label: "Meetings", kind: "knowledge", status: "online", detail: "Cicada records (any language)" } : { id: "meetings", label: "Meetings", kind: "knowledge", status: "needs-setup", detail: "Set JARVIS_MEETINGS_DIR (Cicada › Save to folder)" });
  list.push(cfg.n8n ? { id: "n8n", label: "n8n", kind: "http", status: "online", detail: "Automations & failures" } : { id: "n8n", label: "n8n", kind: "http", status: "needs-setup", detail: "Set N8N_BASE_URL + N8N_API_KEY" });
  return list;
}

const MAX_RESULT = 12_000;
const json = (v: unknown) => {
  const s = JSON.stringify(v);
  return s.length > MAX_RESULT ? `${s.slice(0, MAX_RESULT)}…[truncated]` : s;
};

export class ToolInputError extends Error {}

/** Validates and runs one tool call. Throws ToolInputError for bad input; other errors are runtime failures. */
export async function runTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<{ content: string; summary: string }> {
  if (!(name in schemas)) throw new ToolInputError(`Unknown tool ${name}`);
  const parsed = schemas[name as ToolName].safeParse(rawInput ?? {});
  if (!parsed.success) throw new ToolInputError(`Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const { cfg, memory } = ctx;
  const input = parsed.data as Record<string, unknown>;

  switch (name as ToolName) {
    case "memory_search": {
      const hits = await memory.search(String(input.query));
      return { content: json({ results: hits }), summary: `${hits.length} memories` };
    }
    case "memory_save": {
      const i = schemas.memory_save.parse(input);
      const item = await memory.remember(i.kind, i.text, i.tags ?? []);
      return { content: json({ saved: item }), summary: `saved ${i.kind}` };
    }
    case "memory_forget": {
      const ok = await memory.forget(String(input.id));
      return { content: json({ deleted: ok }), summary: ok ? "forgotten" : "not found" };
    }
    case "tasks": {
      const i = schemas.tasks.parse(input);
      if (i.action === "add") {
        if (!i.text) throw new ToolInputError("tasks.add needs text");
        const t = await memory.addTask(i.text, i.due ?? null);
        return { content: json({ added: t }), summary: "task added" };
      }
      if (i.action === "complete") {
        if (!i.text) throw new ToolInputError("tasks.complete needs the task id or description in text");
        const t = await memory.completeTask(i.text);
        return { content: json(t ? { completed: t } : { error: "No matching open task" }), summary: t ? "task done" : "no match" };
      }
      const doc = await memory.read();
      const tasks = doc.tasks.filter((t) => i.include_done || !t.done);
      return { content: json({ tasks }), summary: `${tasks.length} tasks` };
    }
    case "knowledge_search": {
      if (!cfg.knowledgeDir) return { content: json({ error: "NOT_CONFIGURED", howTo: "Set JARVIS_KNOWLEDGE_DIR to a folder of notes" }), summary: "not configured" };
      const hits = await searchKnowledge(cfg.knowledgeDir, String(input.query), Number(input.limit ?? 5));
      return { content: json({ results: hits }), summary: `${hits.length} passages` };
    }
    case "connector_request": {
      const i = schemas.connector_request.parse(input);
      const c = cfg.httpConnectors.find((x) => x.id === i.connector);
      if (!c) return { content: json({ error: "NOT_CONFIGURED", connector: i.connector }), summary: "not configured" };
      if (!i.path.startsWith("/") || i.path.includes("..") || i.path.includes("://") || i.path.startsWith("//")) throw new ToolInputError("path must be a relative path starting with /");
      const url = new URL(c.baseUrl.replace(/\/$/, "") + i.path);
      for (const [k, v] of Object.entries(i.query ?? {})) url.searchParams.set(k, v);
      const res = await fetch(url, {
        method: "GET",
        redirect: "error", // never forward the bearer token to another host
        headers: { accept: "application/json, text/plain;q=0.8", ...(c.token ? { authorization: `Bearer ${c.token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.text()).slice(0, MAX_RESULT);
      return { content: json({ status: res.status, body }), summary: `${c.label} ${res.status}` };
    }
    case "system_status": {
      const doc = await memory.read();
      const connectors = await connectorCatalog(cfg);
      const now = new Date();
      return {
        content: json({
          now: now.toISOString(),
          local: now.toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "full", timeStyle: "short" }),
          timezone: cfg.timezone,
          model: cfg.model,
          connectors: connectors.map((c) => ({ id: c.id, status: c.status, detail: c.detail })),
          memory: { items: doc.items.length, corrections: doc.items.filter((x) => x.kind === "correction").length, openTasks: doc.tasks.filter((t) => !t.done).length },
        }),
        summary: "status",
      };
    }
    case "github_repos":
    case "github_repo_activity":
    case "github_search": {
      if (!cfg.githubToken) return { content: json({ error: "NOT_CONFIGURED", howTo: "Set GITHUB_TOKEN in .env.local (read-only fine-grained token)" }), summary: "not configured" };
      const gh = new GitHub(cfg.githubToken);
      if (name === "github_repos") {
        const r = await gh.repos(Number(input.limit ?? 15));
        return { content: json({ repos: r }), summary: `${r.length} repos` };
      }
      if (name === "github_repo_activity") {
        const r = await gh.repoActivity(String(input.repo));
        return { content: json(r), summary: `${r.openPullRequests.length} open PRs` };
      }
      const r = await gh.search(String(input.query), Number(input.limit ?? 10));
      return { content: json({ results: r }), summary: `${r.length} results` };
    }
    case "notion_search":
    case "notion_read_page": {
      if (!cfg.notionToken) return { content: json({ error: "NOT_CONFIGURED", howTo: "Set NOTION_TOKEN in .env.local and share pages with the integration" }), summary: "not configured" };
      const no = new Notion(cfg.notionToken);
      if (name === "notion_search") {
        const r = await no.search(String(input.query ?? ""), Number(input.limit ?? 10));
        return { content: json({ results: r }), summary: `${r.length} results` };
      }
      const r = await no.readPage(String(input.page));
      return { content: json(r), summary: r.title.slice(0, 40) };
    }
    case "email_inbox":
    case "email_search":
    case "calendar_upcoming": {
      if (!cfg.outlook) return { content: json({ error: "NOT_CONFIGURED", howTo: "Set N8N_OUTLOOK_URL and N8N_WEBHOOK_SECRET in .env.local" }), summary: "not configured" };
      const ol = new Outlook(cfg.outlook.url, cfg.outlook.secret);
      if (name === "email_inbox") {
        const r = await ol.inbox({ limit: Number(input.limit ?? 20), days: Number(input.days ?? 3), unreadOnly: !input.include_read });
        return { content: json({ messages: r }), summary: `${r.length} emails` };
      }
      if (name === "email_search") {
        const r = await ol.search(String(input.query), Number(input.limit ?? 15));
        return { content: json({ messages: r }), summary: `${r.length} emails` };
      }
      const r = await ol.calendar(Number(input.hours ?? 24));
      return { content: json({ timezoneOfTimes: "UTC", userTimezone: cfg.timezone, events: r }), summary: `${r.length} meetings` };
    }
    case "meetings_recent":
    case "meeting_read":
    case "meetings_search": {
      if (!cfg.meetingsDir) return { content: json({ error: "NOT_CONFIGURED", howTo: "Install Cicada, turn on Settings › General › Save to folder, and set JARVIS_MEETINGS_DIR to that folder" }), summary: "not configured" };
      if (name === "meetings_recent") {
        const r = await recentMeetings(cfg.meetingsDir, Number(input.limit ?? 10));
        return { content: json({ meetings: r }), summary: `${r.length} meetings` };
      }
      if (name === "meeting_read") {
        const r = await readMeeting(cfg.meetingsDir, String(input.meeting));
        return { content: json(r ?? { error: "No matching meeting" }), summary: r ? r.title.slice(0, 40) : "no match" };
      }
      const r = await searchMeetings(cfg.meetingsDir, String(input.query), Number(input.limit ?? 5));
      return { content: json({ results: r }), summary: `${r.length} meetings` };
    }
    case "n8n_workflows":
    case "n8n_failures": {
      if (!cfg.n8n) return { content: json({ error: "NOT_CONFIGURED", howTo: "Set N8N_BASE_URL and N8N_API_KEY in .env.local" }), summary: "not configured" };
      const n = new N8n(cfg.n8n.baseUrl, cfg.n8n.apiKey);
      if (name === "n8n_workflows") {
        const r = await n.workflows();
        return { content: json({ workflows: r }), summary: `${r.length} workflows` };
      }
      const local = (iso: string) => new Date(iso).toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "medium", timeStyle: "short" });
      const r = (await n.failures(Number(input.hours ?? 24))).map((f) => ({ ...f, lastAtLocal: `${local(f.lastAt)} (${cfg.timezone})` }));
      return { content: json({ note: "Only workflows still failing are listed (a later successful run means it recovered). Quote lastAtLocal, not lastAt.", failures: r }), summary: `${r.length} failing` };
    }
    case "needs_attention": {
      const { gatherAttention } = await import("./attention.ts");
      const a = await gatherAttention(cfg, memory);
      return { content: json(a), summary: `${a.items.length} items` };
    }
    case "open_link": {
      const i = schemas.open_link.parse(input);
      const u = new URL(i.url);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolInputError("Only http(s) links can be offered");
      ctx.emitAction(u.toString(), i.label);
      return { content: json({ offered: true }), summary: "link offered" };
    }
  }
}
