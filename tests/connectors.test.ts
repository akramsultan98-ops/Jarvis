import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GitHub } from "../src/brain/server/connectors/github.ts";
import { blocksToText, propertiesOf, rowAttention, titleOf, Notion } from "../src/brain/server/connectors/notion.ts";
import { briefing, gatherAttention, taskAttention, todayIn } from "../src/brain/server/attention.ts";
import { loadConfig } from "../src/brain/server/config.ts";
import { MemoryStore, type Task } from "../src/brain/server/memory.ts";
import { runTool, toolDefinitions } from "../src/brain/server/tools.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "jarvis-conn-"));
const NOW = Date.parse("2026-12-01T10:00:00Z");

/** A fake fetch that answers by URL prefix and records what was called (and with which headers). */
function fakeFetch(routes: Array<[RegExp, unknown]>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: init?.headers as Record<string, string>, body: init?.body as string | undefined });
    const hit = routes.find(([re]) => re.test(url));
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(hit[1]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fn, calls };
}

test("GitHub attention: review requests, failing CI on the default branch, stale assigned issues", async () => {
  const f = fakeFetch([
    [/\/user$/, { login: "akram" }],
    [/review-requested%3Aakram/, { items: [{ title: "Add booth pricing", html_url: "https://github.com/a/b/pull/7", repository_url: "https://api.github.com/repos/a/b", state: "open", updated_at: "2026-11-30T10:00:00Z", pull_request: {}, number: 7 }] }],
    [/assignee%3Aakram/, { items: [
      { title: "Old bug", html_url: "https://github.com/a/b/issues/3", repository_url: "https://api.github.com/repos/a/b", state: "open", updated_at: "2026-11-01T10:00:00Z", number: 3 },
      { title: "Fresh bug", html_url: "https://github.com/a/b/issues/4", repository_url: "https://api.github.com/repos/a/b", state: "open", updated_at: "2026-11-30T10:00:00Z", number: 4 },
    ] }],
    [/\/user\/repos/, [{ full_name: "a/b", description: null, pushed_at: "2026-11-30T10:00:00Z", open_issues_count: 2, private: true, html_url: "https://github.com/a/b", default_branch: "main", language: "TypeScript" }]],
    [/actions\/runs\?branch=main/, { workflow_runs: [{ name: "CI", head_branch: "main", conclusion: "failure", html_url: "https://github.com/a/b/actions/runs/1", created_at: "2026-11-30T09:00:00Z" }] }],
  ]);
  const items = await new GitHub("ghp_test", { fetchFn: f.fn }).attention(NOW);
  const kinds = items.map((i) => i.kind).sort();
  assert.deepEqual(kinds, ["ci", "issue", "review"], "the fresh issue is not flagged");
  assert.ok(items.find((i) => i.kind === "issue")!.detail.includes("30 days"));
  assert.equal(f.calls[0].headers.authorization, "Bearer ghp_test");
  assert.ok(f.calls.every((c) => c.url.startsWith("https://api.github.com/")), "only GitHub's API is contacted");
  await assert.rejects(new GitHub("x", { fetchFn: f.fn }).repoActivity("../../etc"), /owner\/name/);
});

test("Notion helpers: titles, properties, page text, and which rows need attention", () => {
  const row = (props: Record<string, unknown>) => ({ id: "p1", url: "https://notion.so/p1", properties: { Name: { type: "title", title: [{ plain_text: "Send Aswan quote" }] }, ...props } });
  assert.equal(titleOf(row({})), "Send Aswan quote");
  const due = (d: string) => ({ Due: { type: "date", date: { start: d } } });
  assert.equal(rowAttention(row({ ...due("2026-11-28") }), "2026-12-01")?.overdueDays, 3);
  assert.equal(rowAttention(row({ ...due("2026-12-01") }), "2026-12-01")?.detail, "due today");
  assert.equal(rowAttention(row({ ...due("2026-12-05") }), "2026-12-01"), null, "future work is not flagged");
  assert.equal(rowAttention(row({ ...due("2026-11-28"), Status: { type: "status", status: { name: "Done" } } }), "2026-12-01"), null);
  assert.equal(rowAttention(row({ ...due("2026-11-28"), Done: { type: "checkbox", checkbox: true } }), "2026-12-01"), null);
  assert.equal(rowAttention(row({}), "2026-12-01"), null, "undated rows are not flagged");
  assert.deepEqual(propertiesOf(row({ ...due("2026-11-28"), Tags: { type: "multi_select", multi_select: [{ name: "client" }, { name: "urgent" }] } })), { Name: "Send Aswan quote", Due: "2026-11-28", Tags: "client, urgent" });
  assert.equal(
    blocksToText([
      { type: "heading_2", heading_2: { rich_text: [{ plain_text: "Plan" }] } },
      { type: "to_do", to_do: { rich_text: [{ plain_text: "Book venue" }], checked: true } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: "Stage 6x4" }] } },
    ]),
    "## Plan\n[x] Book venue\n- Stage 6x4",
  );
});

test("Notion client sends the integration secret and API version; page links are accepted", async () => {
  const f = fakeFetch([
    [/\/pages\//, { id: "x", url: "https://notion.so/x", properties: { Name: { type: "title", title: [{ plain_text: "Ops" }] } } }],
    [/\/blocks\//, { results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Hello" }] } }] }],
  ]);
  const page = await new Notion("secret_x", { fetchFn: f.fn }).readPage("https://www.notion.so/Ops-0123456789abcdef0123456789abcdef");
  assert.deepEqual(page, { title: "Ops", url: "https://notion.so/x", properties: { Name: "Ops" }, content: "Hello" });
  assert.equal(f.calls[0].headers.authorization, "Bearer secret_x");
  assert.equal(f.calls[0].headers["notion-version"], "2022-06-28");
  assert.ok(f.calls[0].url.endsWith("/pages/0123456789abcdef0123456789abcdef"));
  await assert.rejects(new Notion("s", { fetchFn: f.fn }).readPage("not-a-page"), /page id/);
});

test("tasks: overdue first, then due today and tomorrow, plus long-open undated tasks", () => {
  const t = (id: string, text: string, due: string | null, createdAt = "2026-11-28T00:00:00Z"): Task => ({ id, text, due, done: false, createdAt, doneAt: null });
  const items = taskAttention([t("1", "Quote", "2026-11-29"), t("2", "Call venue", "2026-12-01"), t("3", "Prep deck", "2026-12-02"), t("4", "Old idea", null, "2026-11-01T00:00:00Z"), t("5", "Next week", "2026-12-09"), { ...t("6", "Done", "2026-11-20"), done: true }], "2026-12-01");
  assert.deepEqual(items.map((i) => [i.title, i.detail]), [["Quote", "overdue by 2 days"], ["Call venue", "due today"], ["Prep deck", "due tomorrow"], ["Old idea", "open for 30 days"]]);
  assert.equal(todayIn("Africa/Cairo", new Date("2026-11-30T23:30:00Z")), "2026-12-01", "today is the user's local day");
});

test("attention report merges sources, ranks by urgency, survives a failing source, and briefs in two languages", async () => {
  const dataDir = tmp();
  const memory = new MemoryStore(dataDir);
  await memory.addTask("Call the venue", "2026-12-01");
  const cfg = loadConfig({ JARVIS_DATA_DIR: dataDir, GITHUB_TOKEN: "g", NOTION_TOKEN: "n" });
  const r = await gatherAttention(cfg, memory, {
    fresh: true,
    now: new Date(NOW),
    deps: {
      github: () => ({ attention: async () => [{ id: "gh-review", kind: "review", title: "Review requested: pricing", detail: "a/b #7", url: "https://github.com/a/b/pull/7", ageDays: 1 }] }),
      notion: () => ({ attention: async () => { throw new Error("Notion 401: unauthorized"); } }),
    },
  });
  assert.deepEqual(r.items.map((i) => i.source), ["github", "tasks"]);
  assert.deepEqual(r.sources.find((s) => s.name === "notion"), { name: "notion", ok: false, error: "Notion 401: unauthorized" });
  assert.match(r.briefing.en, /^2 things need your attention\. First: Review requested: pricing/);
  assert.match(r.briefing.ar, /حاجات محتاجينك/);
  assert.equal(briefing([]).en, "Nothing urgent needs you right now.");
});

test("work tools appear only when their token is set, and say how to connect otherwise", async () => {
  const names = (env: Record<string, string>) => toolDefinitions(loadConfig(env)).map((t) => ("name" in t ? t.name : t.type));
  assert.ok(!names({}).includes("github_repos"));
  assert.ok(names({ GITHUB_TOKEN: "g" }).includes("github_repo_activity"));
  assert.ok(names({ NOTION_TOKEN: "n" }).includes("notion_search"));
  assert.ok(names({}).includes("needs_attention"));
  const ctx = { cfg: loadConfig({ JARVIS_DATA_DIR: tmp() }), memory: new MemoryStore(tmp()), emitAction: () => undefined };
  assert.match((await runTool("github_repos", {}, ctx)).content, /GITHUB_TOKEN/);
  assert.match((await runTool("notion_search", { query: "x" }, ctx)).content, /NOTION_TOKEN/);
});
