import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig, withLocalHermes, type BrainConfig } from "../src/brain/server/config.ts";
import { MemoryStore } from "../src/brain/server/memory.ts";
import { TagSplitter, hermesStatus, parseTextToolCall, postChain, thinkHermes, toOpenAITools } from "../src/brain/server/hermes.ts";
import { answer, pickBrain, type BrainDeps } from "../src/brain/server/router.ts";
import type { BrainEvent } from "../src/brain/types.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "jarvis-hermes-"));
type Json = Record<string, unknown>;
const chunk = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** Stand-in for Ollama's OpenAI-compatible API: serves scripted streams in order and records requests. */
async function fakeOllama(streams: string[], models = ["hermes3:latest"]) {
  const requests: Json[] = [];
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as Json;
      requests.push(body);
      if (body.model === "not-installed") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "model not found" } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end((streams.shift() ?? chunk({ content: "?" }, "stop")) + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { requests, server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const collect = async (gen: AsyncGenerator<BrainEvent>) => {
  const out: BrainEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
};
const textOf = (ev: BrainEvent[]) => ev.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("");

test("tag splitter separates answer, <think> and <tool_call> even when tags are split across chunks", () => {
  const s = new TagSplitter();
  const parts = ["Hel", "lo <thi", "nk>plan it</th", "ink> world <tool", '_call>{"name":"tasks",', '"arguments":{"action":"list"}}</tool_', "call> bye"];
  let text = "";
  let thinking = "";
  for (const p of parts) {
    const o = s.push(p);
    text += o.text;
    thinking += o.thinking;
  }
  const e = s.end();
  text += e.text;
  assert.equal(text, "Hello  world  bye");
  assert.equal(thinking, "plan it");
  assert.deepEqual(s.toolCallTexts, ['{"name":"tasks","arguments":{"action":"list"}}']);
  assert.equal(new TagSplitter().push("a < b").text, "a < b", "a lone < is not held forever");
});

test("Hermes text tool calls are parsed (object or string arguments) and junk is ignored", () => {
  assert.deepEqual(parseTextToolCall('{"name":"tasks","arguments":{"action":"list"}}', "c1"), { id: "c1", type: "function", function: { name: "tasks", arguments: '{"action":"list"}' } });
  assert.equal(parseTextToolCall('{"name":"x","arguments":"{\\"a\\":1}"}', "c2")?.function.arguments, '{"a":1}');
  assert.equal(parseTextToolCall("not json", "c3"), null);
});

test("Hermes gets the local tools only (no Anthropic server tools)", () => {
  const names = toOpenAITools(loadConfig({ JARVIS_WEB: "1" })).map((t) => t.function.name);
  assert.ok(names.includes("memory_save") && names.includes("tasks"));
  assert.ok(!names.includes("web_search"));
});

test("brain choice: Hermes is the default; Claude only when chosen; demo when nothing is reachable", () => {
  const claude = loadConfig({ ANTHROPIC_API_KEY: "k" });
  const none = loadConfig({});
  assert.equal(pickBrain(none, "auto", true), "hermes");
  assert.equal(pickBrain(claude, "auto", true), "hermes", "Hermes stays primary even when a Claude key exists");
  assert.equal(pickBrain(none, "auto", false), "demo");
  assert.equal(pickBrain(claude, "auto", false), "claude", "Claude covers when Ollama is down");
  assert.equal(pickBrain(claude, "claude", true), "claude");
  assert.equal(pickBrain(none, "claude", true), "hermes");
  const claudeFirst = loadConfig({ ANTHROPIC_API_KEY: "k", JARVIS_PROVIDER: "auto" });
  assert.equal(pickBrain(claudeFirst, "auto", true), "claude");
  assert.equal(pickBrain(loadConfig({ JARVIS_PROVIDER: "auto" }), "auto", true), "hermes");
  assert.equal(loadConfig({}).hermes.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(loadConfig({ HERMES_BASE_URL: "http://evil.example.com/v1" }).hermes.baseUrl, "http://127.0.0.1:11434/v1", "plain http only to this machine");
});

test("when Claude fails before answering (rejected key), Hermes answers the same question", async () => {
  const cfg = loadConfig({ ANTHROPIC_API_KEY: "bad", JARVIS_PROVIDER: "auto", JARVIS_DATA_DIR: tmp() });
  const deps: BrainDeps = {
    claude: async function* () {
      yield { type: "stage", stage: "classify" };
      yield { type: "error", message: "Claude rejected the API key." };
    },
    hermes: async function* () {
      yield { type: "text", text: "Hermes here." };
      yield { type: "done", stopReason: "end_turn", brain: "hermes", mode: "live" };
    },
    demo: async function* () {},
    hermesUp: async () => ({ primary: true, local: false }),
  };
  const ev = await collect(answer([{ role: "user", content: "hi" }], cfg, "auto", undefined, deps));
  assert.ok(ev.some((e) => e.type === "notice" && /switching to Hermes/.test(e.text)));
  assert.equal(textOf(ev), "Hermes here.");
  assert.ok(!ev.some((e) => e.type === "error"));
  // …but not when Hermes is down: the real error reaches the user
  const ev2 = await collect(answer([{ role: "user", content: "hi" }], cfg, "auto", undefined, { ...deps, hermesUp: async () => ({ primary: false, local: false }) }));
  assert.ok(ev2.some((e) => e.type === "error"));
});

test("Hermes loop: streamed tool call runs the real tool, result goes back, answer streams (with <think>)", async () => {
  const turn1 =
    chunk({ role: "assistant", content: "" }) +
    chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "memory_save", arguments: '{"kind":"preference",' } }] }) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"text":"The user takes coffee black."}' } }] }) +
    chunk({}, "tool_calls");
  const turn2 = chunk({ content: "<think>saved; confirm</think>Noted, " }) + chunk({ content: "black coffee." }, "stop");
  const o = await fakeOllama([turn1, turn2]);
  try {
    const dataDir = tmp();
    const cfg: BrainConfig = loadConfig({ JARVIS_DATA_DIR: dataDir, HERMES_BASE_URL: o.baseUrl, HERMES_THINK: "off" });
    const ev = await collect(thinkHermes([{ role: "user", content: "Remember I take my coffee black" }], cfg));
    assert.equal(textOf(ev), "Noted, black coffee.");
    assert.ok(ev.some((e) => e.type === "thinking" && e.text === "saved; confirm"));
    assert.deepEqual(ev.filter((e) => e.type === "tool").map((e) => (e as { status: string }).status), ["start", "done"]);
    assert.equal(ev.at(-1)?.type, "done");
    assert.equal((ev.at(-1) as { brain?: string }).brain, "hermes");
    assert.equal((await new MemoryStore(dataDir).read()).items[0].text, "The user takes coffee black.");
    const [r1, r2] = o.requests;
    assert.equal(r1.model, "hermes3");
    assert.equal(r1.stream, true);
    assert.ok((r1.tools as Array<{ function: { name: string } }>).some((t) => t.function.name === "memory_save"));
    const m2 = r2.messages as Array<Json>;
    assert.equal(m2.at(-2)?.role, "assistant");
    assert.equal(m2.at(-1)?.role, "tool");
    assert.equal(m2.at(-1)?.tool_call_id, "call_a");
    assert.match(String(m2[0].content), /coffee black/, "next step's briefing includes the new memory");
  } finally {
    o.server.close();
  }
});

test("Hermes loop: <tool_call> written as text is executed and never spoken", async () => {
  const turn1 = chunk({ content: 'One moment. <tool_call>{"name": "tasks", "arguments": {"action": "add", "text": "Call the venue"}}' }) + chunk({ content: "</tool_call>" }, "stop");
  const turn2 = chunk({ content: "Added: call the venue." }, "stop");
  const o = await fakeOllama([turn1, turn2]);
  try {
    const dataDir = tmp();
    const ev = await collect(thinkHermes([{ role: "user", content: "add a task to call the venue" }], loadConfig({ JARVIS_DATA_DIR: dataDir, HERMES_BASE_URL: o.baseUrl, HERMES_THINK: "off" })));
    assert.doesNotMatch(textOf(ev), /tool_call|"name"/);
    assert.match(textOf(ev), /Added: call the venue/);
    assert.equal((await new MemoryStore(dataDir).read()).tasks[0].text, "Call the venue");
  } finally {
    o.server.close();
  }
});

test("Hermes status and helpful errors when Ollama is down or the model is missing", async () => {
  const o = await fakeOllama([], ["llama3:latest"]);
  try {
    const st = await hermesStatus(loadConfig({ HERMES_BASE_URL: o.baseUrl }));
    assert.equal(st.up, true);
    assert.equal(st.modelReady, false, "hermes3 has not been pulled");
  } finally {
    o.server.close();
  }
  const down = loadConfig({ HERMES_BASE_URL: "http://127.0.0.1:9/v1", JARVIS_DATA_DIR: tmp() });
  assert.equal((await hermesStatus(down)).up, false);
  const ev = await collect(thinkHermes([{ role: "user", content: "hi" }], down));
  assert.match((ev.at(-1) as { message: string }).message, /ollama pull hermes3/);
});

test("dual core: the reasoning model plans without tools, the accuracy model executes with the plan as guidance", async () => {
  const plan = chunk({ content: "<think>The user states a preference.</think>Goal: store the preference. Steps: memory_save kind=preference. Answer: confirm briefly." }, "stop");
  const exec1 = chunk({ tool_calls: [{ index: 0, id: "call_p", type: "function", function: { name: "memory_save", arguments: '{"kind":"preference","text":"The user prefers tea."}' } }] }, "tool_calls");
  const exec2 = chunk({ content: "Noted — tea it is." }, "stop");
  const o = await fakeOllama([plan, exec1, exec2]);
  try {
    const dataDir = tmp();
    const cfg = loadConfig({ JARVIS_DATA_DIR: dataDir, HERMES_BASE_URL: o.baseUrl, HERMES_MODEL: "hermes3", HERMES_THINK_MODEL: "hermes-4.3-36b" });
    const ev = await collect(thinkHermes([{ role: "user", content: "Plan my week, and remember that I prefer tea over coffee" }], cfg));
    const [thinker, executor] = o.requests;
    assert.equal(thinker.model, "hermes-4.3-36b");
    assert.equal(thinker.tools, undefined, "the reasoning core cannot act");
    assert.equal(executor.model, "hermes3");
    assert.ok(Array.isArray(executor.tools));
    const sys = String((executor.messages as Array<Json>)[0].content);
    assert.match(sys, /Plan from your reasoning core[\s\S]*memory_save kind=preference/);
    const thought = ev.filter((e) => e.type === "thinking").map((e) => (e as { text: string }).text).join("");
    assert.match(thought, /reasoning core · hermes-4.3-36b/);
    assert.match(thought, /The user states a preference/);
    assert.equal(textOf(ev), "Noted — tea it is.", "the plan is never spoken");
    assert.equal((await new MemoryStore(dataDir).read()).items[0].text, "The user prefers tea.");
  } finally {
    o.server.close();
  }
});

test("dual core: greetings skip planning; a missing reasoning model never blocks the answer", async () => {
  const o = await fakeOllama([chunk({ content: "Hello." }, "stop"), chunk({ content: "Still here." }, "stop")]);
  try {
    const base = { JARVIS_DATA_DIR: tmp(), HERMES_BASE_URL: o.baseUrl };
    const hi = await collect(thinkHermes([{ role: "user", content: "hello" }], loadConfig(base)));
    assert.equal(o.requests.length, 1);
    assert.equal(o.requests[0].model, "hermes3");
    assert.equal(textOf(hi), "Hello.");
    const ev = await collect(thinkHermes([{ role: "user", content: "how should I prepare for tomorrow?" }], loadConfig({ ...base, HERMES_THINK_MODEL: "not-installed" })));
    assert.match(ev.filter((e) => e.type === "thinking").map((e) => (e as { text: string }).text).join(""), /ollama pull not-installed/);
    assert.equal(textOf(ev), "Still here.");
  } finally {
    o.server.close();
  }
});

test("OpenRouter: one key → free models first, paid Hermes 4 405B last, local Ollama as fallback", () => {
  const c = loadConfig({ OPENROUTER_API_KEY: "or-key" }).hermes;
  assert.equal(c.baseUrl, "https://openrouter.ai/api/v1");
  assert.deepEqual(c.models, ["nvidia/nemotron-3-ultra-550b-a55b:free", "google/gemma-4-31b-it:free", "nousresearch/hermes-4-405b"], "the model that answered fastest in measurements executes");
  assert.deepEqual(c.thinkModels, ["nvidia/nemotron-3-ultra-550b-a55b:free", "google/gemma-4-31b-it:free", "nousresearch/hermes-4-405b"], "big reasoning model thinks");
  assert.ok(loadConfig({ OPENROUTER_API_KEY: "k", HERMES_PAID_FALLBACK: "off" }).hermes.models.every((m) => m.endsWith(":free")), "never pay when paid fallback is off");
  assert.deepEqual(loadConfig({ OPENROUTER_API_KEY: "k", HERMES_MODEL: "a/x:free, b/y" }).hermes.models, ["a/x:free", "b/y"]);
  assert.equal(c.apiKey, "or-key");
  assert.equal(c.thinkApiKey, "or-key");
  assert.deepEqual(c.localFallback, { baseUrl: "http://127.0.0.1:11434/v1", model: "hermes3" });
  // no key: everything local, no fallback needed, and no key is ever sent to Ollama
  const l = loadConfig({}).hermes;
  assert.equal(l.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(l.apiKey, null);
  assert.equal(l.localFallback, null);
  // mixed: think in the cloud, execute locally for free; the key only goes to OpenRouter
  const m = loadConfig({ OPENROUTER_API_KEY: "or-key", HERMES_BASE_URL: "http://127.0.0.1:11434/v1", HERMES_THINK_BASE_URL: "https://openrouter.ai/api/v1" }).hermes;
  assert.equal(m.model, "hermes3");
  assert.equal(m.apiKey, null);
  assert.equal(m.thinkModel, "nvidia/nemotron-3-ultra-550b-a55b:free");
  assert.equal(m.thinkApiKey, "or-key");
  const local = withLocalHermes(loadConfig({ OPENROUTER_API_KEY: "or-key" }));
  assert.equal(local.hermes.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(local.hermes.apiKey, null, "the OpenRouter key never reaches the local fallback");
});

test("cloud Hermes failing (no credit) hands the question to local Hermes; cloud down goes straight to local", async () => {
  const cfg = loadConfig({ OPENROUTER_API_KEY: "or-key", JARVIS_DATA_DIR: tmp() });
  const seen: string[] = [];
  const deps: BrainDeps = {
    claude: async function* () {},
    hermes: async function* (_h, c) {
      seen.push(c.hermes.baseUrl);
      if (c.hermes.baseUrl.includes("openrouter")) {
        yield { type: "error", message: "OpenRouter says the credit has run out." };
        return;
      }
      yield { type: "text", text: "Local answer." };
    },
    demo: async function* () {},
    hermesUp: async () => ({ primary: true, local: true }),
  };
  const ev = await collect(answer([{ role: "user", content: "hi" }], cfg, "auto", undefined, deps));
  assert.deepEqual(seen, ["https://openrouter.ai/api/v1", "http://127.0.0.1:11434/v1"]);
  assert.ok(ev.some((e) => e.type === "notice" && /local Hermes/.test(e.text)));
  assert.equal(textOf(ev), "Local answer.");
  seen.length = 0;
  await collect(answer([{ role: "user", content: "hi" }], cfg, "auto", undefined, { ...deps, hermesUp: async () => ({ primary: false, local: true }) }));
  assert.deepEqual(seen, ["http://127.0.0.1:11434/v1"]);
});

test("model chain: a busy or rate-limited model hands over to the next; a refused key stops at once", async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const model = (JSON.parse(raw) as { model: string }).model;
      seen.push(model);
      if (model === "busy:free") {
        res.writeHead(429, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-day" } }));
      }
      if (model === "gone:free") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "No endpoints found" } }));
      }
      if (model === "badkey") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "User not found." } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chunk({ content: `answer from ${model}` }, "stop") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try {
    const r = await postChain(base, null, ["busy:free", "gone:free", "good:free", "paid"], { stream: true });
    assert.equal(r.model, "good:free");
    assert.equal(r.res.status, 200);
    assert.deepEqual(seen, ["busy:free", "gone:free", "good:free"], "the paid model was never called");
    assert.equal(r.skipped.length, 2);
    seen.length = 0;
    const k = await postChain(base, null, ["badkey", "good:free"], {});
    assert.equal(k.res.status, 401, "a rejected key is reported, not hidden by trying other models");
    assert.deepEqual(seen, ["badkey"]);
    const allBusy = await postChain(base, null, ["busy:free", "busy:free"], {});
    assert.equal(allBusy.res.status, 429, "the last model's error is returned when every model is busy");

    // end to end: the answer comes from the first free model that is available, and says which one served it
    const cfg = loadConfig({ JARVIS_DATA_DIR: tmp(), HERMES_BASE_URL: base, HERMES_MODEL: "busy:free,good:free", HERMES_THINK: "off" });
    const ev = await collect(thinkHermes([{ role: "user", content: "what's on my list?" }], cfg));
    assert.equal(textOf(ev), "answer from good:free");
    const done = ev.at(-1) as { type: string; model?: string; servedBy?: string };
    assert.equal(done.model, "good:free");
    assert.equal(done.servedBy, "good:free");
  } finally {
    server.close();
  }
});

test("the reasoning core runs only for open-ended or multi-part requests", async () => {
  const { needsPlan } = await import("../src/brain/server/hermes.ts");
  for (const q of ["hello", "thanks", "what time is it?", "add a task: call the venue", "what do you know about me?", "افتكر إني بشرب شاي"]) assert.equal(needsPlan(q), false, q);
  for (const q of ["plan my week", "compare these two venues", "why did the budget go up?", "how should I prepare for the client meeting?", "رتب لي يومي", "what's due today? and what's overdue?"]) assert.equal(needsPlan(q), true, q);
});

test("provider format errors: schemas are made portable, and a 400 moves to the next free model but never to paid", async () => {
  const { portableSchema, toOpenAITools } = await import("../src/brain/server/hermes.ts");
  assert.deepEqual(portableSchema({ type: "object", properties: { q: { type: "object", additionalProperties: { type: "string" } } } }), { type: "object", properties: { q: { type: "object" } } });
  const tools = toOpenAITools(loadConfig({}));
  const status = tools.find((t) => t.function.name === "system_status")!;
  assert.equal("parameters" in status.function, false, "a tool without inputs has no parameters object");
  assert.ok("parameters" in tools.find((t) => t.function.name === "memory_save")!.function);

  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const model = (JSON.parse(raw) as { model: string }).model;
      seen.push(model);
      if (model.startsWith("picky")) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Provider returned error", code: 400, metadata: { provider_name: "Google", raw: "Unknown name additionalProperties" } } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chunk({ content: `answer from ${model}` }, "stop") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try {
    const ok = await postChain(base, null, ["picky:free", "good:free", "paid"], { stream: true });
    assert.equal(ok.model, "good:free");
    seen.length = 0;
    const stop = await postChain(base, null, ["picky:free", "paid"], { stream: true });
    assert.equal(stop.res.status, 400);
    assert.deepEqual(seen, ["picky:free"], "a format error is never retried on a paid model");
    const ev = await collect(thinkHermes([{ role: "user", content: "hello there friend" }], loadConfig({ JARVIS_DATA_DIR: tmp(), HERMES_BASE_URL: base, HERMES_MODEL: "picky:free", HERMES_THINK: "off" })));
    assert.match((ev.at(-1) as { message: string }).message, /Google: Unknown name additionalProperties/, "the provider's real reason is shown");
  } finally {
    server.close();
  }
});
