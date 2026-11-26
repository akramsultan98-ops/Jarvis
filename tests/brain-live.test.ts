import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/brain/server/config.ts";
import { MemoryStore } from "../src/brain/server/memory.ts";
import { think } from "../src/brain/server/brain.ts";
import type { BrainEvent } from "../src/brain/types.ts";

/**
 * Runs the LIVE brain loop against a local stand-in for the Messages API (real SDK, real streaming parser,
 * real tools): turn 1 thinks and calls memory_save, turn 2 answers. Verifies the request shape too.
 */

type Json = Record<string, unknown>;
const sse = (events: Json[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const msgStart = (id: string) => ({ type: "message_start", message: { id, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });

const TURN1 = sse([
  msgStart("msg_1"),
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "User states a preference; save it." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "memory_save", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"kind":"preference","te' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'xt":"The user takes coffee black."}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 30 } },
  { type: "message_stop" },
]);
const TURN2 = sse([
  msgStart("msg_2"),
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Noted — black, " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "no sugar." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
  { type: "message_stop" },
]);

test("live loop: streams thinking, runs a tool, feeds the result back and answers", async () => {
  const requests: Array<{ headers: http.IncomingHttpHeaders; body: Json }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ headers: req.headers, body: JSON.parse(raw) as Json });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(requests.length === 1 ? TURN1 : TURN2);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const saved = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_BASE_URL = base;
  process.env.ANTHROPIC_API_KEY = "test-key";
  try {
    const dataDir = mkdtempSync(path.join(tmpdir(), "jarvis-live-"));
    const cfg = loadConfig({ ANTHROPIC_API_KEY: "test-key", JARVIS_DATA_DIR: dataDir, JARVIS_WEB: "1" });
    const events: BrainEvent[] = [];
    for await (const e of think([{ role: "user", content: "Remember I take my coffee black" }], cfg)) events.push(e);

    // event stream the UI sees
    assert.ok(events.some((e) => e.type === "thinking" && /preference/.test(e.text)));
    const tools = events.filter((e) => e.type === "tool");
    assert.deepEqual(tools.map((e) => [e.connector, e.status]), [["memory", "start"], ["memory", "done"]]);
    assert.equal(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join(""), "Noted — black, no sugar.");
    assert.deepEqual(events.filter((e) => e.type === "stage").map((e) => (e as { stage: string }).stage), ["classify", "route", "process", "classify", "respond"]);
    assert.equal(events.at(-1)?.type, "done");

    // the tool really ran
    assert.equal((await new MemoryStore(dataDir).read()).items[0].text, "The user takes coffee black.");

    // request shape
    const [r1, r2] = requests;
    assert.match(String(r1.headers["anthropic-beta"]), /server-side-fallback-2026-07-01/);
    assert.equal(r1.body.model, "claude-opus-5-5");
    assert.equal(r1.body.fallbacks, "default");
    assert.equal(r1.body.stream, true);
    assert.deepEqual(r1.body.thinking, { type: "adaptive", display: "summarized" });
    assert.deepEqual(r1.body.output_config, { effort: "medium" });
    const system = r1.body.system as Array<{ cache_control?: unknown; text: string }>;
    assert.deepEqual(system[0].cache_control, { type: "ephemeral" }, "stable prompt is cached");
    assert.equal(system[1].cache_control, undefined, "volatile memory/time block is after the breakpoint");
    const toolDefs = r1.body.tools as Array<Json>;
    assert.ok(toolDefs.find((t) => t.name === "memory_save")?.eager_input_streaming === true);
    assert.ok(toolDefs.some((t) => t.type === "web_search_20260209"));
    // turn 2 carries the assistant turn (with its thinking block) and ONE user message of tool results
    const msgs = r2.body.messages as Array<{ role: string; content: unknown }>;
    assert.equal(msgs.length, 3);
    const assistant = msgs[1].content as Array<Json>;
    assert.deepEqual(assistant.map((b) => b.type), ["thinking", "tool_use"]);
    const results = msgs[2].content as Array<Json>;
    assert.equal(results[0].type, "tool_result");
    assert.equal(results[0].tool_use_id, "toolu_1");
    assert.match(String((r2.body.system as Array<{ text: string }>)[1].text), /coffee black/, "memory saved mid-turn is in the next step's briefing");
  } finally {
    server.close();
    if (saved.url === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = saved.url;
    if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved.key;
  }
});
