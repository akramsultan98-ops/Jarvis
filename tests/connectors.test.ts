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

test("Outlook bridge: sends the shared secret, reads mail and calendar, explains bridge problems", async () => {
  const { Outlook, outlookAttention, eventTime } = await import("../src/brain/server/connectors/outlook.ts");
  const seen: Array<{ body: string; key: string }> = [];
  const fn = (async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { action: string };
    seen.push({ body: body.action, key: (init?.headers as Record<string, string>)["x-jarvis-key"] });
    const items = body.action === "calendar" ? [{ id: "e1", subject: "Client call", start: "2026-12-01T10:30:00.0000000", end: "2026-12-01T11:00:00.0000000", timeZone: "UTC", location: "Teams", organizer: "Sara", online: true, joinUrl: "https://teams.example/join", link: "" }] : [{ id: "m1", from: "Sara", fromAddress: "s@x.com", subject: "RFQ", received: "2026-12-01T08:00:00Z", isRead: false, importance: "high", flagged: false, hasAttachments: true, preview: "please quote", link: "https://outlook/m1" }];
    return new Response(JSON.stringify({ ok: true, kind: body.action, count: items.length, items }), { status: 200 });
  }) as typeof fetch;
  const ol = new Outlook("https://n8n.example/webhook/jarvis-outlook", "s3cret", { fetchFn: fn });
  assert.equal((await ol.inbox()).length, 1);
  assert.equal((await ol.calendar(6))[0].subject, "Client call");
  assert.deepEqual(seen.map((s) => [s.body, s.key]), [["inbox", "s3cret"], ["calendar", "s3cret"]]);
  // calendar times without a zone are UTC
  assert.equal(eventTime("2026-12-01T10:30:00.0000000", "UTC"), Date.parse("2026-12-01T10:30:00Z"));
  const { items } = await ol.attention(NOW); // NOW = 10:00Z → meeting in 30 min
  assert.deepEqual(items.map((i) => [i.kind, i.detail.split(" ·")[0]]), [["mail", "unread"], ["meeting", "in 30 min"]]);
  assert.ok(items.find((i) => i.kind === "meeting")!.priority >= 86);
  // read mail, normal unflagged mail and far-away meetings are not flagged
  assert.equal(outlookAttention([{ id: "x", from: "a", fromAddress: "", subject: "s", received: "2026-12-01T08:00:00Z", isRead: false, importance: "normal", flagged: false, hasAttachments: false, preview: "", link: "" }], [], NOW).length, 0);
  const refused = new Outlook("https://n8n.example/x", "bad", { fetchFn: (async () => new Response("", { status: 401 })) as typeof fetch });
  await assert.rejects(refused.inbox(), /N8N_WEBHOOK_SECRET/);
  const expired = new Outlook("https://n8n.example/x", "k", { fetchFn: (async () => new Response(JSON.stringify({ ok: false, error: 'Outlook: The credential "Microsoft Outlook account" needs to be reconnected.' }), { status: 502 })) as typeof fetch });
  await assert.rejects(expired.inbox(), /Reconnect/);
  const inactive = new Outlook("https://n8n.example/x", "k", { fetchFn: (async () => new Response("", { status: 404 })) as typeof fetch });
  await assert.rejects(inactive.inbox(), /publish/);
});

test("n8n: failures in the last 24h grouped per workflow, with names and links", async () => {
  const { N8n } = await import("../src/brain/server/connectors/n8n.ts");
  const f = fakeFetch([
    [/\/executions\?status=error/, { data: [
      { id: "11", workflowId: "w1", startedAt: "2026-12-01T09:00:00Z" },
      { id: "10", workflowId: "w1", startedAt: "2026-12-01T07:00:00Z" },
      { id: "9", workflowId: "w2", startedAt: "2026-11-28T07:00:00Z" },
    ] }],
    [/\/executions\?workflowId=w1&status=success/, { data: [{ startedAt: "2026-12-01T08:00:00Z" }] }],
    [/\/workflows/, { data: [{ id: "w1", name: "Procurement Monitor", active: true, updatedAt: "2026-11-01T00:00:00Z" }] }],
  ]);
  const r = await new N8n("https://n8n.example/", "key", { fetchFn: f.fn }).failures(24, NOW);
  assert.deepEqual(r, [{ workflowId: "w1", workflow: "Procurement Monitor", failures: 2, lastAt: "2026-12-01T09:00:00Z", url: "https://n8n.example/workflow/w1/executions/11" }]);
  assert.equal(f.calls[0].headers["x-n8n-api-key"], "key");
});

test("mail and n8n show up in the attention report and as tools only when configured", async () => {
  const dataDir = tmp();
  const cfg = loadConfig({ JARVIS_DATA_DIR: dataDir, N8N_OUTLOOK_URL: "https://n8n.example/webhook/jarvis-outlook", N8N_WEBHOOK_SECRET: "k", N8N_BASE_URL: "https://n8n.example", N8N_API_KEY: "a" });
  const r = await gatherAttention(cfg, new MemoryStore(dataDir), {
    fresh: true,
    now: new Date(NOW),
    deps: {
      outlook: () => ({ attention: async () => ({ items: [{ id: "meeting-1", kind: "meeting", title: "Meeting: Client call", detail: "in 10 min", url: "https://teams", priority: 93 }], problems: [] }) }),
      n8n: () => ({ failures: async () => [{ workflowId: "w1", workflow: "Procurement Monitor", failures: 3, lastAt: "2026-12-01T09:00:00Z", url: "https://n8n/x" }] }),
    },
  });
  assert.deepEqual(r.items.map((i) => i.source), ["mail", "n8n"]);
  assert.match(r.items[0].ask, /Brief me for this meeting/);
  const names = toolDefinitions(cfg).map((t) => ("name" in t ? t.name : t.type));
  for (const n of ["email_inbox", "email_search", "calendar_upcoming", "n8n_workflows", "n8n_failures"]) assert.ok(names.includes(n), n);
  assert.ok(!toolDefinitions(loadConfig({})).some((t) => "name" in t && t.name === "email_inbox"));
  assert.equal(loadConfig({ N8N_OUTLOOK_URL: "http://evil.example/x", N8N_WEBHOOK_SECRET: "k" }).outlook, null, "the secret is never sent over plain http to another machine");
});

test("Outlook: a calendar without permission never hides mail, and the reason is explained", async () => {
  const { Outlook } = await import("../src/brain/server/connectors/outlook.ts");
  const fn = (async (_u: string | URL, init?: RequestInit) => {
    const { action } = JSON.parse(String(init?.body)) as { action: string };
    if (action === "calendar") return new Response(JSON.stringify({ ok: false, error: "Outlook: Forbidden - perhaps check your credentials?" }), { status: 502 });
    return new Response(JSON.stringify({ ok: true, items: [{ id: "m1", from: "Sara", fromAddress: "", subject: "RFQ", received: "2026-12-01T08:00:00Z", isRead: false, importance: "high", flagged: false, hasAttachments: false, preview: "", link: "" }] }), { status: 200 });
  }) as typeof fetch;
  const ol = new Outlook("https://n8n.example/x", "k", { fetchFn: fn });
  const r = await ol.attention(NOW);
  assert.equal(r.items.length, 1, "mail still arrives");
  assert.match(r.problems[0], /calendar access denied.*Calendars\.Read/);
  await assert.rejects(ol.calendar(), /Calendars\.Read/);
});

test("n8n: a workflow that ran successfully after its last failure has recovered and is not reported", async () => {
  const { N8n } = await import("../src/brain/server/connectors/n8n.ts");
  const f = fakeFetch([
    [/\/executions\?status=error/, { data: [{ id: "2151", workflowId: "b", startedAt: "2026-12-01T09:57:00Z" }] }],
    [/\/executions\?workflowId=b&status=success/, { data: [{ startedAt: "2026-12-01T09:59:00Z" }] }],
    [/\/workflows/, { data: [{ id: "b", name: "JARVIS · Outlook bridge", active: true, updatedAt: "2026-12-01T00:00:00Z" }] }],
  ]);
  assert.deepEqual(await new N8n("https://n8n.example", "k", { fetchFn: f.fn }).failures(24, NOW), []);
});

test("Cicada meetings: reads the official export format, lists, searches and turns open to-dos into attention", async () => {
  const { parseMeeting, openTodos, recentMeetings, readMeeting, searchMeetings, meetingAttention } = await import("../src/brain/server/connectors/meetings.ts");
  const { writeFileSync } = await import("node:fs");
  // frontmatter copied from Cicada's contract fixture (Tests/fixtures/folder-export/frontmatter.md)
  const official = '---\ncicada: 1\nid: "20261106-140000"\ntitle: "产品路线评审"\nstarted: "2026-11-06T14:00:00+08:00"\nended: "2026-11-06T14:48:12+08:00"\nminutes: 48\nlanguages: ["en", "zh"]\nsource: "meeting"\nnotes: "final"\ntags: ["cicada"]\n---\n';
  const m = parseMeeting("2026-11-06 1400 产品路线评审.md", official + "# x\n");
  assert.deepEqual([m?.id, m?.title, m?.minutes, m?.languages, m?.notes], ["20261106-140000", "产品路线评审", 48, ["en", "zh"], "final"]);
  assert.equal(parseMeeting("notes.md", "# Just a note\n"), null, "other Markdown files are ignored");

  const dir = tmp();
  const madrid = official.replace('"20261106-140000"', '"20261130-110000"').replace('"产品路线评审"', '"Madrid venue call"').replace('"2026-11-06T14:00:00+08:00"', '"2026-11-30T11:00:00+02:00"').replace('["en", "zh"]', '["es", "en"]');
  writeFileSync(path.join(dir, "2026-11-30 1100 Madrid venue call.md"), `${madrid}## Notes\n\nSummary: stage size agreed.\n\n### To-dos\n\n- [ ] Send the stage drawing to Carlos (Akram)\n- [x] Confirm dates\n\n## Transcript\n\n[11:02] Carlos: El escenario es de 12 metros.\n`);
  writeFileSync(path.join(dir, "2026-11-06 1400 产品路线评审.md"), `${official}## Notes\n\n### To-dos\n\n- [ ] Old item\n`);
  writeFileSync(path.join(dir, "readme.md"), "not a meeting");
  assert.deepEqual(openTodos(parseMeeting("x.md", `${madrid}- [ ] A\n- [x] B\n* [ ] C\n`)!), ["A", "C"]);
  const recent = await recentMeetings(dir);
  assert.deepEqual(recent.map((r) => r.title), ["Madrid venue call", "产品路线评审"]);
  assert.equal(recent[0].openTodos, 1);
  const read = await readMeeting(dir, "madrid");
  assert.deepEqual(read?.todos, ["Send the stage drawing to Carlos (Akram)"]);
  assert.match(read!.notes, /stage size agreed/);
  assert.doesNotMatch(read!.notes, /El escenario/, "notes stop where the transcript starts");
  assert.equal((await searchMeetings(dir, "escenario metros"))[0].title, "Madrid venue call");
  const att = await meetingAttention(dir, Date.parse("2026-12-01T10:00:00Z"));
  assert.deepEqual(att.map((a) => [a.title, a.detail]), [["Send the stage drawing to Carlos (Akram)", 'from "Madrid venue call" · yesterday']], "only last week's open items");
  const names = toolDefinitions(loadConfig({ JARVIS_MEETINGS_DIR: dir })).map((t) => ("name" in t ? t.name : t.type));
  assert.ok(names.includes("meetings_search") && names.includes("meeting_read"));
});

test("doctor: reads .env files like Next does and reports every feature without printing secrets", async () => {
  const { parseEnv, diagnose } = await import("../scripts/doctor.ts");
  assert.deepEqual(parseEnv('﻿# comment\nOPENROUTER_API_KEY=sk-or-v1-abc\r\nJARVIS_USER_NAME_AR="أكرم"\nEMPTY=\n bad line\n'), { OPENROUTER_API_KEY: "sk-or-v1-abc", JARVIS_USER_NAME_AR: "أكرم", EMPTY: "" });
  const results = await diagnose(loadConfig({ JARVIS_DATA_DIR: tmp(), HERMES_BASE_URL: "http://127.0.0.1:9/v1", GITHUB_TOKEN: "ghp_secretvalue" }));
  const by = Object.fromEntries(results.map((x) => [x.name, x.state]));
  assert.equal(by.Brain, "fail", "no brain reachable is reported");
  assert.equal(by.Memory, "ok");
  assert.equal(by["Outlook"], "off");
  assert.equal(by["Meetings (Cicada)"], "off");
  assert.ok(!JSON.stringify(results).includes("ghp_secretvalue"), "no secret in the report");
});
