import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig, type BrainConfig } from "../src/brain/server/config.ts";
import { MemoryStore } from "../src/brain/server/memory.ts";
import { TagSplitter, hermesStatus, parseTextToolCall, thinkHermes, toOpenAITools } from "../src/brain/server/hermes.ts";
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
      requests.push(JSON.parse(raw) as Json);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end((streams[requests.length - 1] ?? chunk({ content: "?" }, "stop")) + "data: [DONE]\n\n");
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

test("brain choice: auto prefers Claude, falls back to Hermes, then demo; explicit choices are honoured", () => {
  const claude = loadConfig({ ANTHROPIC_API_KEY: "k" });
  const none = loadConfig({});
  assert.equal(pickBrain(claude, "auto", true), "claude");
  assert.equal(pickBrain(none, "auto", true), "hermes");
  assert.equal(pickBrain(none, "auto", false), "demo");
  assert.equal(pickBrain(claude, "hermes", true), "hermes");
  assert.equal(pickBrain(claude, "hermes", false), "claude");
  assert.equal(pickBrain(none, "claude", true), "hermes");
  assert.equal(pickBrain(loadConfig({ ANTHROPIC_API_KEY: "k", JARVIS_PROVIDER: "hermes" }), "auto", true), "hermes");
  assert.equal(loadConfig({}).hermes.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(loadConfig({ HERMES_BASE_URL: "http://evil.example.com/v1" }).hermes.baseUrl, "http://127.0.0.1:11434/v1", "plain http only to this machine");
});

test("when Claude fails before answering (rejected key), Hermes answers the same question", async () => {
  const cfg = loadConfig({ ANTHROPIC_API_KEY: "bad", JARVIS_DATA_DIR: tmp() });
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
    hermesUp: async () => true,
  };
  const ev = await collect(answer([{ role: "user", content: "hi" }], cfg, "auto", undefined, deps));
  assert.ok(ev.some((e) => e.type === "notice" && /switching to Hermes/.test(e.text)));
  assert.equal(textOf(ev), "Hermes here.");
  assert.ok(!ev.some((e) => e.type === "error"));
  // …but not when Hermes is down: the real error reaches the user
  const ev2 = await collect(answer([{ role: "user", content: "hi" }], cfg, "auto", undefined, { ...deps, hermesUp: async () => false }));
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
    const cfg: BrainConfig = loadConfig({ JARVIS_DATA_DIR: dataDir, HERMES_BASE_URL: o.baseUrl });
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
    const ev = await collect(thinkHermes([{ role: "user", content: "add a task to call the venue" }], loadConfig({ JARVIS_DATA_DIR: dataDir, HERMES_BASE_URL: o.baseUrl })));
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
