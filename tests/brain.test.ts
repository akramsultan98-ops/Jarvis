import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MemoryStore, memoryBriefing, rank, tokenize } from "../src/brain/server/memory.ts";
import { chunkText, searchKnowledge } from "../src/brain/server/knowledge.ts";
import { checkAccess, loadConfig } from "../src/brain/server/config.ts";
import { ToolInputError, connectorFor, runTool, toolDefinitions } from "../src/brain/server/tools.ts";
import { toMessages, corePrompt } from "../src/brain/server/brain.ts";
import { classify, demoThink } from "../src/brain/server/demo.ts";
import { extractCommand, takeSpeakable, toSpeech } from "../src/brain/client/speech.ts";
import { createSSEParser } from "../src/brain/client/sse.ts";
import type { BrainEvent } from "../src/brain/types.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "jarvis-"));
const cfgFor = (dataDir: string, extra: Record<string, string> = {}) => loadConfig({ JARVIS_DATA_DIR: dataDir, ...extra });
const ctxFor = (dataDir: string, extra: Record<string, string> = {}) => {
  const cfg = cfgFor(dataDir, extra);
  const actions: Array<{ url: string; label: string }> = [];
  return { cfg, memory: new MemoryStore(cfg.dataDir), actions, emitAction: (url: string, label: string) => actions.push({ url, label }) };
};

// ── memory & ranking ───────────────────────────────────────────────────────

test("tokenize drops stop words and keeps Arabic", () => {
  assert.deepEqual(tokenize("What is my favourite client, Jarvis?"), ["favourite", "client"]);
  assert.deepEqual(tokenize("عميلي المفضل"), ["عميلي", "المفضل"]);
});

test("rank prefers rare, exact matches and handles stems", () => {
  const docs = ["Meeting with Red Sea Events on Sunday", "Weekly meetings are on Monday", "Buy milk"];
  const r = rank("red sea meeting", docs, (d) => d);
  assert.equal(r[0].item, docs[0]);
  assert.equal(rank("meetings", docs, (d) => d).length, 2); // stem match both ways
  assert.equal(rank("zzz", docs, (d) => d).length, 0);
});

test("memory saves, de-duplicates, searches and forgets", async () => {
  const m = new MemoryStore(tmp());
  const a = await m.remember("fact", "My favourite client is Red Sea Events");
  const b = await m.remember("fact", "my favourite client is red sea events");
  assert.equal(a.id, b.id, "duplicate facts are not stored twice");
  await m.remember("person", "Mona leads the logistics team");
  assert.equal((await m.search("who leads logistics"))[0].text, "Mona leads the logistics team");
  assert.equal(await m.forget(a.id), true);
  assert.equal((await m.read()).items.length, 1);
});

test("concurrent memory writes are all kept (serialised atomic writes)", async () => {
  const m = new MemoryStore(tmp());
  await Promise.all(Array.from({ length: 25 }, (_, i) => m.remember("fact", `fact number ${i}`)));
  assert.equal((await m.read()).items.length, 25);
});

test("tasks: add, list, complete by description", async () => {
  const dir = tmp();
  const ctx = ctxFor(dir);
  await runTool("tasks", { action: "add", text: "Send the Aswan quotation", due: "2026-12-01" }, ctx);
  await runTool("tasks", { action: "add", text: "Call the venue" }, ctx);
  const done = JSON.parse((await runTool("tasks", { action: "complete", text: "aswan quotation" }, ctx)).content);
  assert.equal(done.completed.text, "Send the Aswan quotation");
  const open = JSON.parse((await runTool("tasks", { action: "list" }, ctx)).content);
  assert.deepEqual(open.tasks.map((t: { text: string }) => t.text), ["Call the venue"]);
});

test("accuracy loop: a thumbs-down with a note becomes a correction that leads the briefing", async () => {
  const m = new MemoryStore(tmp());
  await m.remember("fact", "The user lives in Cairo");
  const r = await m.addFeedback({ rating: "down", question: "When is the Aswan event?", answer: "March 3rd", note: "It is on 27 March 2027" });
  assert.ok(r.correction);
  assert.match(r.correction.text, /27 March 2027/);
  const up = await m.addFeedback({ rating: "up", question: "q", answer: "a", note: "" });
  assert.equal(up.correction, null);
  const brief = memoryBriefing(await m.read());
  assert.ok(brief.indexOf("Corrections") < brief.indexOf("What you know"), "corrections come first");
  assert.match(brief, /override/);
  assert.equal((await m.read()).feedback.length, 2);
});

test("briefing is bounded", () => {
  const doc = { version: 1 as const, items: Array.from({ length: 400 }, (_, i) => ({ id: `m_${i}0000`, kind: "fact" as const, text: "x".repeat(100), tags: [], createdAt: "", source: "user" as const })), tasks: [], feedback: [] };
  assert.ok(memoryBriefing(doc, 2000).length < 2100);
});

// ── knowledge ─────────────────────────────────────────────────────────────

test("knowledge: chunks keep headings and search finds the right file", async () => {
  const root = tmp();
  mkdirSync(path.join(root, "clients"));
  writeFileSync(path.join(root, "clients", "red-sea.md"), "# Red Sea Events\n\nPreferred stage supplier is Nile Rigging.\n\nInvoices are paid in 30 days.");
  writeFileSync(path.join(root, "notes.txt"), "Gym on Tuesdays.");
  writeFileSync(path.join(root, ".secret.md"), "hidden files are skipped: stage supplier password");
  const chunks = chunkText("a.md", "# Title\n\npara one\n\n## Second\n\npara two");
  assert.equal(chunks.at(-1)?.heading, "Second");
  const hits = await searchKnowledge(root, "stage supplier");
  assert.equal(hits[0].file, path.join("clients", "red-sea.md"));
  assert.ok(hits.every((h) => !h.file.startsWith(".")));
});

// ── config & access ───────────────────────────────────────────────────────

test("access: localhost only by default; token required and checked when configured", () => {
  const open = loadConfig({});
  assert.equal(checkAccess(open, new Headers({ host: "localhost:3000" })).ok, true);
  assert.equal(checkAccess(open, new Headers({ host: "jarvis.example.com" })).ok, false);
  const locked = loadConfig({ JARVIS_ACCESS_TOKEN: "s3cret-key" });
  assert.equal(checkAccess(locked, new Headers({ host: "localhost" })).ok, false, "a token is required even on localhost once set");
  assert.equal(checkAccess(locked, new Headers({ host: "x", "x-jarvis-key": "s3cret-key" })).ok, true);
  assert.equal(checkAccess(locked, new Headers({ host: "x", "x-jarvis-key": "s3cret-keY" })).ok, false);
  assert.equal(checkAccess(loadConfig({ JARVIS_ALLOW_PUBLIC: "1" }), new Headers({ host: "a.b" })).ok, true);
});

test("config: live only with credentials, defaults to Opus 5.5, rejects malformed connectors", () => {
  assert.equal(loadConfig({}).live, false);
  assert.equal(loadConfig({ ANTHROPIC_API_KEY: "k" }).live, true);
  assert.equal(loadConfig({}).model, "claude-opus-5-5");
  assert.equal(loadConfig({ JARVIS_EFFORT: "turbo" }).effort, "medium");
  const c = loadConfig({
    JARVIS_HTTP_CONNECTORS: JSON.stringify([
      { id: "eventops", label: "EventOps", baseUrl: "https://ops.example.com" },
      { id: "bad", label: "Plain HTTP", baseUrl: "http://evil.example.com" },
      { id: "BAD ID", label: "x", baseUrl: "https://x.example.com" },
    ]),
    JARVIS_MCP_SERVERS: "not json",
  });
  assert.deepEqual(c.httpConnectors.map((x) => x.id), ["eventops"]);
  assert.deepEqual(c.mcpServers, []);
  assert.equal(loadConfig({ VERCEL: "1" }).ephemeralStorage, true);
});

// ── tools ─────────────────────────────────────────────────────────────────

test("tool inputs are validated before anything runs", async () => {
  const ctx = ctxFor(tmp());
  await assert.rejects(runTool("memory_save", { kind: "secret", text: "x" }, ctx), ToolInputError);
  await assert.rejects(runTool("memory_forget", { id: "../../etc" }, ctx), ToolInputError);
  await assert.rejects(runTool("rm_rf", {}, ctx), ToolInputError);
  await assert.rejects(runTool("open_link", { url: "javascript:alert(1)", label: "x" }, ctx));
  await runTool("open_link", { url: "https://maps.google.com/?q=Aswan", label: "Map" }, ctx);
  assert.equal(ctx.actions.length, 1);
});

test("tool set follows configuration (web, knowledge, connectors, MCP)", () => {
  const names = (env: Record<string, string>) => toolDefinitions(loadConfig(env)).map((t) => ("name" in t ? t.name : t.type));
  assert.ok(!names({}).includes("knowledge_search"));
  assert.ok(names({ JARVIS_KNOWLEDGE_DIR: "/tmp" }).includes("knowledge_search"));
  assert.ok(names({}).includes("web_search"));
  assert.ok(!names({ JARVIS_WEB: "0" }).includes("web_search"));
  assert.ok(names({ JARVIS_MCP_SERVERS: JSON.stringify([{ name: "gmail", url: "https://mcp.example.com/sse" }]) }).includes("mcp_toolset"));
  // custom tools stream their input eagerly; server tools must not carry the field
  for (const t of toolDefinitions(loadConfig({}))) {
    if ("input_schema" in t) assert.equal((t as { eager_input_streaming?: boolean }).eager_input_streaming, true);
    else assert.equal("eager_input_streaming" in t, false);
  }
  assert.equal(connectorFor("memory_search", {}), "memory");
  assert.equal(connectorFor("connector_request", { connector: "eventops" }), "eventops");
});

test("HTTP connectors: read-only GET with bearer token, no path escapes, never follow redirects", async () => {
  const seen: Array<{ method?: string; url?: string; auth?: string }> = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (req.url?.startsWith("/redirect")) {
      res.writeHead(302, { location: "https://attacker.example.com/steal" });
      return res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ projects: [{ code: "DEMO-HRG-2703" }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const ctx = ctxFor(tmp(), { JARVIS_HTTP_CONNECTORS: JSON.stringify([{ id: "eventops", label: "EventOps", baseUrl: `http://127.0.0.1:${port}`, token: "tok-123" }]) });
    const r = JSON.parse((await runTool("connector_request", { connector: "eventops", path: "/api/projects", query: { q: "aswan" } }, ctx)).content);
    assert.equal(r.status, 200);
    assert.match(r.body, /DEMO-HRG-2703/);
    assert.deepEqual(seen[0], { method: "GET", url: "/api/projects?q=aswan", auth: "Bearer tok-123" });
    await assert.rejects(runTool("connector_request", { connector: "eventops", path: "/../admin" }, ctx), ToolInputError);
    await assert.rejects(runTool("connector_request", { connector: "eventops", path: "//attacker.example.com/x" }, ctx), ToolInputError);
    await assert.rejects(runTool("connector_request", { connector: "eventops", path: "/redirect" }, ctx), /fetch failed|redirect/i);
    assert.equal(seen.length, 2, "the redirect target was never contacted");
    const missing = JSON.parse((await runTool("connector_request", { connector: "gmail", path: "/x" }, ctx)).content);
    assert.equal(missing.error, "NOT_CONFIGURED");
  } finally {
    server.close();
  }
});

// ── brain plumbing ────────────────────────────────────────────────────────

test("history becomes valid alternating turns starting with the user", () => {
  const m = toMessages([
    { role: "assistant", content: "Good evening." },
    { role: "user", content: "hi" },
    { role: "user", content: "are you there?" },
    { role: "assistant", content: "" },
    { role: "assistant", content: "Yes." },
    { role: "user", content: "x".repeat(20000) },
  ]);
  assert.deepEqual(m.map((x) => x.role), ["user", "assistant", "user"]);
  assert.equal(m[0].content, "hi\n\nare you there?");
  assert.equal((m[2].content as string).length, 8000);
});

test("core prompt is stable (cacheable) and carries the accuracy rules", () => {
  const cfg = loadConfig({ JARVIS_USER_NAME: "Akram" });
  assert.equal(corePrompt(cfg), corePrompt(cfg));
  assert.doesNotMatch(corePrompt(cfg), /\d{4}-\d{2}-\d{2}/, "no timestamps in the cached prefix");
  assert.match(corePrompt(cfg), /never guess/);
  assert.match(corePrompt(cfg), /correction/);
});

test("demo brain understands core intents and uses the real tools", async () => {
  assert.equal(classify("Jarvis, remember that I prefer morning meetings").kind, "remember");
  assert.equal(classify("hey jarvis add task: book flights").kind, "addTask");
  assert.equal(classify("what do you know about morning meetings?").kind, "recall");
  assert.equal(classify("system status").kind, "status");
  const cfg = cfgFor(tmp());
  const run = async (text: string) => {
    const events: BrainEvent[] = [];
    for await (const e of demoThink([{ role: "user", content: text }], cfg, { fast: true })) events.push(e);
    return events;
  };
  const saved = await run("Jarvis, remember that I prefer morning meetings");
  assert.deepEqual(saved.filter((e) => e.type === "tool").map((e) => (e as { status: string }).status), ["start", "done"]);
  const recall = await run("what do you know about morning meetings?");
  const text = recall.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("");
  assert.match(text, /prefer morning meetings/);
  assert.equal(recall.at(-1)?.type, "done");
});

// ── voice helpers ─────────────────────────────────────────────────────────

test("speech: complete sentences are released early, fragments wait, final flushes", () => {
  const a = takeSpeakable("Good evening, sir. The Aswan project is on schedule. Next");
  assert.deepEqual(a.chunks, ["Good evening, sir. The Aswan project is on schedule."]);
  assert.equal(a.rest.trim(), "Next");
  assert.deepEqual(takeSpeakable("Hi. ").chunks, [], "too short to speak alone");
  assert.deepEqual(takeSpeakable("Hi.", true).chunks, ["Hi."]);
  assert.equal(toSpeech("**Bold** see [docs](https://x.y) or https://a.b/c\n- item"), "Bold see docs or the link on screen item");
});

test("wake word: only addressed speech becomes a command; barge-in while speaking needs the wake word", () => {
  assert.equal(extractCommand("what's the weather", "wake"), null);
  assert.equal(extractCommand("hey Jarvis, what's the weather", "wake"), "what's the weather");
  assert.equal(extractCommand("Jarvis", "wake"), "", "wake word alone opens a follow-up window");
  assert.equal(extractCommand("and tomorrow?", "wake", { followUp: true }), "and tomorrow?");
  assert.equal(extractCommand("anything new today", "open"), "anything new today");
  assert.equal(extractCommand("the Aswan project is on schedule", "open", { speaking: true }), null, "its own voice is ignored");
  assert.equal(extractCommand("Jarvis stop", "open", { speaking: true }), "stop");
  assert.equal(extractCommand("جارفيس ما هي مهامي", "wake"), "ما هي مهامي");
});

test("SSE parser handles split frames, comments and bad JSON", () => {
  const got: BrainEvent[] = [];
  const push = createSSEParser((e) => got.push(e));
  push(': keep-alive\n\ndata: {"type":"te');
  push('xt","text":"Hel"}\n\ndata: {broken}\n\ndata: {"type":"stage","stage":"route"}\r\n\r\n');
  assert.deepEqual(got, [
    { type: "text", text: "Hel" },
    { type: "stage", stage: "route" },
  ]);
});

test("voices: each sentence uses its own language, and natural (neural) voices win over robotic ones", async () => {
  const { isArabic, pickBestVoice } = await import("../src/brain/client/speech.ts");
  assert.equal(isArabic("I'm running in demo mode."), false);
  assert.equal(isArabic("تمام، هفكرك بكره الساعة ١٠"), true);
  assert.equal(isArabic("EventOps: المشروع جاهز"), true);
  const voices = [
    { name: "Microsoft Hoda - Arabic (Egypt)", lang: "ar-EG", localService: true },
    { name: "Microsoft Salma Online (Natural) - Arabic (Egypt)", lang: "ar-EG" },
    { name: "Microsoft David - English (United States)", lang: "en-US", localService: true },
    { name: "Google US English", lang: "en-US" },
    { name: "Microsoft Andrew Online (Natural) - English (United States)", lang: "en-US" },
  ];
  assert.equal(pickBestVoice(voices, "en")?.name, "Microsoft Andrew Online (Natural) - English (United States)");
  assert.equal(pickBestVoice(voices, "ar")?.name, "Microsoft Salma Online (Natural) - Arabic (Egypt)", "a natural voice beats a robotic one");
  // JARVIS is a British man: Ryan beats Andrew, and male beats female when both are natural
  const edge = [
    ...voices,
    { name: "Microsoft Sonia Online (Natural) - English (United Kingdom)", lang: "en-GB" },
    { name: "Microsoft Ryan Online (Natural) - English (United Kingdom)", lang: "en-GB" },
    { name: "Microsoft Shakir Online (Natural) - Arabic (Egypt)", lang: "ar-EG" },
  ];
  assert.equal(pickBestVoice(edge, "en")?.name, "Microsoft Ryan Online (Natural) - English (United Kingdom)");
  assert.equal(pickBestVoice(edge, "ar")?.name, "Microsoft Shakir Online (Natural) - Arabic (Egypt)");
  const { rankVoices } = await import("../src/brain/client/speech.ts");
  assert.ok(rankVoices(edge, "en").findIndex((v) => /Sonia/.test(v.name)) > rankVoices(edge, "en").findIndex((v) => /Andrew/.test(v.name)), "female voices rank below male ones");
  assert.equal(pickBestVoice([{ name: "Microsoft Hoda - Arabic (Egypt)", lang: "ar-EG" }], "ar")?.name, "Microsoft Hoda - Arabic (Egypt)", "the only voice is still used");
  assert.equal(pickBestVoice(voices.slice(2, 4), "en")?.name, "Microsoft David - English (United States)", "a male voice is preferred when nothing natural exists");
  assert.equal(pickBestVoice([], "ar"), null);
});

test("room noise is not a command: stray domains, numbers and single words are ignored without the wake word", async () => {
  const { extractCommand, looksIntentional } = await import("../src/brain/client/speech.ts");
  for (const noise of ["54.75.com", "uh", "123", "google.com", "the"]) assert.equal(extractCommand(noise, "open"), null, noise);
  assert.equal(extractCommand("54.75.com", "wake", { followUp: true }), null);
  assert.equal(extractCommand("open google.com please", "open"), "open google.com please");
  assert.equal(extractCommand("yes", "wake", { followUp: true }), "yes");
  assert.equal(extractCommand("تمام", "open"), "تمام");
  assert.equal(extractCommand("Jarvis open 54.75.com", "wake"), "open 54.75.com", "with the wake word it is your call");
  assert.ok(looksIntentional("what is on my calendar"));
  assert.ok(!looksIntentional("hmm"));
});

test("language: Arabic script and Franco get Egyptian Arabic, English gets English", async () => {
  const { detectLanguage, languageInstruction } = await import("../src/brain/client/speech.ts");
  assert.equal(detectLanguage("ازيك يا جارفيس، إيه أخبار الإيميلات؟"), "ar");
  assert.equal(detectLanguage("ezayak ya jarvis, 3ayz a3raf el emails"), "franco");
  assert.equal(detectLanguage("momkn t2oly eh el mawa3eed bokra"), "franco");
  assert.equal(detectLanguage("what are my unread emails?"), "en");
  assert.equal(detectLanguage("hi Jarvis"), "en");
  assert.equal(detectLanguage("send the quote for the Aswan gala by 5"), "en", "a number in English text is not Franco");
  assert.match(languageInstruction("3ayz a3raf el emails"), /Egyptian Arabic using Arabic script/);
  assert.match(languageInstruction("hello"), /Reply in English/);
});

test("the core prompt knows the user's name in both languages", () => {
  const p = corePrompt(loadConfig({ JARVIS_USER_NAME: "Akram", JARVIS_USER_NAME_AR: "أكرم" }));
  assert.match(p, /You work for Akram \(أكرم in Arabic\)/);
  assert.match(p, /Franco/);
});
