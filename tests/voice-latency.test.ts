import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/brain/server/config.ts";
import { EXEC_SETTINGS, execBody, hasFirstToken, isSmallTalk, needsPlan, postChain, resetCooldowns, thinkHermes, toOpenAITools } from "../src/brain/server/hermes.ts";
import { ackFor, openerOf, styleNote } from "../src/brain/server/style.ts";
import { corePrompt, contextPrompt } from "../src/brain/server/brain.ts";
import { languageInstruction, takeSpeakable, toSpeech } from "../src/brain/client/speech.ts";
import { nextReveal } from "../src/brain/client/reveal.ts";
import { Timeline, formatTable, median, summarize } from "../src/brain/server/latency.ts";
import type { BrainEvent } from "../src/brain/types.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "jarvis-voice-"));
type Json = Record<string, unknown>;
const chunk = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const collect = async (gen: AsyncGenerator<BrainEvent>) => {
  const out: BrainEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
};
const textOf = (ev: BrainEvent[]) => ev.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("");

/** A model server: per model name, either answers, stalls before its first token, or refuses. */
async function fakeModels(behaviour: Record<string, "ok" | "stall" | "busy">, script: Record<string, string[]> = {}) {
  const seen: string[] = [];
  const bodies: Json[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as Json;
      const model = String(body.model);
      seen.push(model);
      bodies.push(body);
      const how = behaviour[model] ?? "ok";
      if (how === "busy") {
        res.writeHead(429, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "rate limited" } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (how === "stall") {
        // headers and keep-alive comments arrive, a token never does (a free model stuck in a queue)
        res.write(": OPENROUTER PROCESSING\n\n");
        res.write(chunk({ role: "assistant", content: "" }));
        const t = setInterval(() => res.write(": OPENROUTER PROCESSING\n\n"), 50);
        req.on("close", () => clearInterval(t));
        res.on("close", () => clearInterval(t));
        return;
      }
      const next = script[model]?.shift();
      res.end((next ?? chunk({ content: `answer from ${model}` }, "stop")) + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { seen, bodies, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

// ── speed ────────────────────────────────────────────────────────────────

test("planner: only planning/comparing/analysing requests use it; chat, why/how and plain tool questions go straight", () => {
  for (const q of ["ازيك يا جارفيس، عامل ايه النهارده؟", "why is the build red?", "ليه الإيميل ده مهم؟", "ازاي أوصل للعميل؟", "summarize my unread email", "what's on my calendar tomorrow?", "إيه المهام اللي عندي؟", "how do I reset the router?"])
    assert.equal(needsPlan(q), false, q);
  for (const q of ["plan my week", "رتبلي يومي بكرة على حسب المهام اللي عندي", "compare the two venue quotes", "prioritize my tasks for today", "what's due today? and what's overdue?"]) assert.equal(needsPlan(q), true, q);
});

test("small talk is recognised in Arabic, Franco and English — and real requests are not", () => {
  for (const q of ["ازيك يا جارفيس، عامل ايه النهارده؟", "ezayak ya jarvis", "hey Jarvis, how's it going?", "thanks!", "تمام يا باشا", "صباح الخير"]) assert.ok(isSmallTalk(q), q);
  for (const q of ["remember I take my coffee black", "إيه المهام اللي عندي؟", "what's on my calendar?", "thanks, now add a task to call the venue", "how are you doing on the venue contract?"]) assert.ok(!isSmallTalk(q), q);
  assert.ok(!isSmallTalk("تمام", "أضيفها للمهام؟"), "a yes to JARVIS's question keeps the tools");
  assert.ok(!isSmallTalk("ok", "Shall I add it to your list?"));
  assert.ok(isSmallTalk("تمام، شكرا", "خلصت المهمة."));
});

test("accuracy core settings: no reasoning delay, short spoken replies, no tools for small talk, warmer wording after tools", () => {
  const cfg = loadConfig({ OPENROUTER_API_KEY: "k" });
  const tools = toOpenAITools(cfg);
  const chat = execBody(cfg, "sys", [{ role: "user", content: "hi" }], tools, "chat");
  const act = execBody(cfg, "sys", [{ role: "user", content: "tasks?" }], tools, "act");
  const reply = execBody(cfg, "sys", [{ role: "user", content: "tasks?" }], tools, "reply");
  assert.deepEqual(act.reasoning, { enabled: false }, "the answer model does not deliberate before speaking");
  assert.equal(chat.tools, undefined, "small talk carries no tool list");
  assert.ok(Array.isArray(act.tools) && Array.isArray(reply.tools));
  assert.ok((chat.temperature as number) > (reply.temperature as number) && (reply.temperature as number) > (act.temperature as number), "precise when choosing tools, livelier when talking");
  for (const s of Object.values(EXEC_SETTINGS)) assert.ok(s.max_tokens <= 1500, "spoken replies stay short");
  assert.equal(execBody(loadConfig({}), "sys", [], tools, "act").reasoning, undefined, "no OpenRouter-only fields for local Ollama");
});

test("first token detection ignores keep-alives and empty role chunks", () => {
  assert.equal(hasFirstToken(": OPENROUTER PROCESSING\n\n" + chunk({ role: "assistant", content: "" })), false);
  assert.equal(hasFirstToken(chunk({ content: "Hi" })), true);
  assert.equal(hasFirstToken(chunk({ reasoning: "thinking" })), true);
  assert.equal(hasFirstToken(chunk({ tool_calls: [{ index: 0 }] })), true);
  assert.equal(hasFirstToken('data: {"error":{"message":"x"}}\n\n'), true);
  assert.equal(hasFirstToken("data: [DONE]\n\n"), true);
});

test("a free model stuck before its first token is abandoned for the next free model — never for a paid one", async () => {
  resetCooldowns();
  const f = await fakeModels({ "stuck:free": "stall" });
  try {
    const t0 = performance.now();
    const r = await postChain(f.base, null, ["stuck:free", "good:free"], { stream: true }, undefined, { firstTokenMs: 300 });
    assert.equal(r.model, "good:free");
    assert.ok(performance.now() - t0 < 3000, "handed over quickly");
    assert.match(r.skipped.join(), /stuck:free no first token/);
    const text = await r.res.text();
    assert.match(text, /answer from good:free/, "the primed stream still carries the whole answer");
    // the stuck model now rests: the next turn goes straight to the good one
    f.seen.length = 0;
    await (await postChain(f.base, null, ["stuck:free", "good:free"], { stream: true }, undefined, { firstTokenMs: 300 })).res.text();
    assert.deepEqual(f.seen, ["good:free"]);
    // free → paid is never decided by a timer: the slow free model is kept and waited for
    resetCooldowns();
    f.seen.length = 0;
    const ac = new AbortController();
    const kept = await postChain(f.base, null, ["stuck:free", "paid-model"], { stream: true }, ac.signal, { firstTokenMs: 300 });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(kept.model, "stuck:free");
    assert.deepEqual(f.seen, ["stuck:free"], "the paid model was not called");
    ac.abort();
  } finally {
    f.server.closeAllConnections();
    f.server.close();
    resetCooldowns();
  }
});

test("a model that answered 429 rests for a while instead of costing a round trip on every turn", async () => {
  resetCooldowns();
  const f = await fakeModels({ "busy:free": "busy" });
  try {
    await (await postChain(f.base, null, ["busy:free", "good:free"], { stream: true })).res.text();
    assert.deepEqual(f.seen, ["busy:free", "good:free"]);
    f.seen.length = 0;
    const r = await postChain(f.base, null, ["busy:free", "good:free"], { stream: true });
    await r.res.text();
    assert.deepEqual(f.seen, ["good:free"]);
    assert.match(r.skipped.join(), /busy:free resting/);
  } finally {
    f.server.close();
    resetCooldowns();
  }
});

test("a slow reasoning core never holds up the answer: after its time budget the accuracy core answers", async () => {
  resetCooldowns();
  const f = await fakeModels({ thinker: "stall" });
  try {
    const cfg = loadConfig({ JARVIS_DATA_DIR: tmp(), HERMES_BASE_URL: f.base, HERMES_MODEL: "doer", HERMES_THINK_MODEL: "thinker", HERMES_PLAN_BUDGET_MS: "400" });
    const t0 = performance.now();
    const ev = await collect(thinkHermes([{ role: "user", content: "plan my week" }], cfg));
    assert.ok(performance.now() - t0 < 4000);
    assert.equal(textOf(ev), "answer from doer");
    assert.match(ev.filter((e) => e.type === "thinking").map((e) => (e as { text: string }).text).join(""), /too slow|time is up/);
  } finally {
    f.server.closeAllConnections();
    f.server.close();
    resetCooldowns();
  }
});

test("while tools run JARVIS says a short natural acknowledgement, in the user's language; small talk sends no tools", async () => {
  resetCooldowns();
  const call = chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "tasks", arguments: '{"action":"list"}' } }] }, "tool_calls");
  const f = await fakeModels({}, { doer: [call, chunk({ content: "مفيش مهام مفتوحة دلوقتي." }, "stop"), chunk({ content: "الحمد لله يا أكرم." }, "stop")] });
  try {
    const cfg = loadConfig({ JARVIS_DATA_DIR: tmp(), HERMES_BASE_URL: f.base, HERMES_MODEL: "doer", HERMES_THINK: "off" });
    const ev = await collect(thinkHermes([{ role: "user", content: "إيه المهام اللي عندي؟" }], cfg));
    const ack = ev.find((e) => e.type === "ack") as { text: string } | undefined;
    assert.ok(ack && /[؀-ۿ]/.test(ack.text), "an Arabic acknowledgement");
    assert.ok(ev.findIndex((e) => e.type === "ack") < ev.findIndex((e) => e.type === "text"));
    assert.equal(textOf(ev), "مفيش مهام مفتوحة دلوقتي.", "the acknowledgement is not part of the answer text");
    const [first, second] = f.bodies;
    assert.equal(first.temperature, EXEC_SETTINGS.act.temperature);
    assert.equal(second.temperature, EXEC_SETTINGS.reply.temperature);
    await collect(thinkHermes([{ role: "user", content: "ازيك يا جارفيس" }], cfg));
    assert.equal(f.bodies[2].tools, undefined);
    assert.equal(f.bodies[2].temperature, EXEC_SETTINGS.chat.temperature);
  } finally {
    f.server.close();
    resetCooldowns();
  }
});

// ── humanity ─────────────────────────────────────────────────────────────

test("acknowledgements fit the tool, follow the language and never repeat back to back", () => {
  const seq = [0, 0.99, 0.5];
  let i = 0;
  const rand = () => seq[i++ % seq.length];
  const a = ackFor(["calendar_upcoming"], "what's on tomorrow?", null, rand)!;
  assert.match(a, /calendar|schedule|diary/i);
  const b = ackFor(["calendar_upcoming"], "what's on tomorrow?", a, () => 0)!;
  assert.notEqual(a, b);
  assert.match(ackFor(["email_unread"], "3ayz a3raf el emails", null, () => 0)!, /[؀-ۿ]/, "Franco gets Arabic");
  assert.equal(ackFor(["memory_save"], "remember I like tea"), null, "nothing to say for instant tools");
  assert.match(ackFor(["tasks", "calendar_upcoming"], "plan my day", null, () => 0)!, /sec|moment|checking|look|on it/i, "several tools → a general phrase");
});

test("style: the next reply is told to open differently, and to match the user's energy", () => {
  assert.equal(openerOf("تمام يا أكرم، بص: عندك اجتماعين."), "تمام يا أكرم");
  assert.equal(openerOf("Right, here's the thing."), "right");
  assert.match(styleNote("and tomorrow?", "تمام يا أكرم، بص…"), /opened with "تمام يا أكرم"/);
  assert.match(styleNote("ok"), /brief/);
  assert.match(styleNote("هههههه حلو قوي"), /humour/);
  assert.match(styleNote("I need the venue contract ASAP, the client is waiting"), /calm, direct/);
  // an ordinary request gets only the standing "keep it short and spoken" note
  assert.match(styleNote("Could you tell me what is on my calendar for the rest of the week please"), /^Keep it to at most three short spoken sentences[^]*conversation, not a briefing\.$/);
  assert.match(contextPrompt(loadConfig({}), "(none)", "ezayak ya jarvis, 3amel eh?", "Right, here's the thing."), /Egyptian[\s\S]*open this one differently/);
});

test("the core prompt sounds human but keeps every accuracy rule", () => {
  const p = corePrompt(loadConfig({ JARVIS_USER_NAME: "Akram", JARVIS_USER_NAME_AR: "أكرم" }));
  assert.match(p, /As an AI/, "it is told never to say it");
  assert.match(p, /never the same opener twice/);
  assert.match(p, /دلوقتي/);
  assert.match(p, /User: ازيك يا جارفيس/);
  assert.match(p, /User: 3ayz/);
  assert.match(p, /User: what's left on my list\?/);
  assert.match(p, /invented; never reuse them/);
  assert.match(p, /never guess/);
  assert.match(p, /connector is missing/);
  assert.match(p, /say so plainly/);
  assert.match(languageInstruction("ازيك"), /عامية مصرية/);
  assert.match(languageInstruction("ezayak ya jarvis, 3ayz a3raf el emails"), /not فصحى/);
  assert.match(languageInstruction("hello there"), /contractions/);
});

// ── voice smoothness ─────────────────────────────────────────────────────

test("speech starts at the first natural clause of an answer; later text waits for whole sentences", () => {
  const first = takeSpeakable("تمام يا أكرم، بص عندك اجتماعين بكرة", false, { first: true });
  assert.deepEqual(first.chunks, ["تمام يا أكرم،"]);
  assert.equal(first.rest.trim(), "بص عندك اجتماعين بكرة");
  assert.deepEqual(takeSpeakable("Right, here's the thing", false, { first: true }).chunks, [], "too short a clause");
  assert.deepEqual(takeSpeakable("Right, so here's the thing, you have two", false, { first: true }).chunks, ["Right, so here's the thing,"]);
  assert.deepEqual(takeSpeakable("Sure. ", false, { first: true }).chunks, [], "a tiny sentence still waits for company");
  assert.deepEqual(takeSpeakable("Good news, Akram. ", false, { first: true }).chunks, ["Good news, Akram."]);
  assert.deepEqual(takeSpeakable("Right, here's the thing, you have two", false).chunks, [], "not the first piece: wait for the sentence");
  assert.deepEqual(takeSpeakable("1,000 pounds", false, { first: true }).chunks, [], "a thousands separator is not a pause");
  const long = "You have the venue call at ten, then the budget review with finance right after lunch, then the supplier follow-up, then the gala walkthrough at five, and after that";
  const l = takeSpeakable(long, false);
  assert.equal(l.chunks.length, 1, "a run-on sentence is split at a clause so the voice never stalls");
  assert.ok(l.chunks[0].endsWith(","));
  assert.equal(toSpeech("1. Call the venue\n2. Send the quote"), "Call the venue Send the quote", "numbered lists are not read out as numbers");
});

test("transcript reveal: steady, catches up, never splits a word, never goes back, completes when done", () => {
  const full = "تمام يا أكرم، بص عندك اجتماعين بكرة الصبح";
  let shown = 0;
  const seen: number[] = [];
  for (let i = 0; i < 200 && shown < full.length; i++) {
    const next = nextReveal(full, shown, 16, i > 20);
    assert.ok(next >= shown, "never backwards");
    assert.ok(next === full.length || /\s/.test(full[next]) || next === shown, `stops on a word boundary (${next})`);
    shown = next;
    seen.push(shown);
  }
  assert.equal(shown, full.length);
  // a big burst is caught up within about half a second
  const burst = "word ".repeat(200);
  let s = 0;
  for (let ms = 0; ms < 700; ms += 16) s = nextReveal(burst, s, 16, false);
  assert.ok(s > burst.length * 0.6, `caught up (${s}/${burst.length})`);
  // still streaming and mid-word: hold at the last whole word
  assert.equal(nextReveal("hello wor", 0, 1000, false), 5);
  assert.equal(nextReveal("hello wor", 0, 1000, true), 9);
});

test("latency timeline: first token, first speakable piece (or acknowledgement) and total", () => {
  let now = 0;
  const tl = new Timeline(() => now);
  now = 400;
  tl.token();
  now = 900;
  tl.text("Good news, Akram");
  now = 1300;
  tl.text(". You're free all afternoon.");
  now = 2000;
  const s = tl.end(true);
  assert.deepEqual([s.firstToken, s.firstText, s.firstSpeech, s.total], [400, 900, 1300, 2000]);
  now = 0;
  const t2 = new Timeline(() => now);
  now = 700;
  t2.speech("ثانية أبص على المهام…");
  now = 3000;
  t2.text("مفيش مهام.");
  assert.equal(t2.end(true).firstSpeech, 700, "the acknowledgement is when the voice starts");
  assert.equal(median([3, null, 1, 2]), 2);
  const sum = summarize({ subject: "path", question: "chat", samples: [s, { ...s, total: 4000 }, { firstToken: null, firstText: null, firstSpeech: null, total: 9000, ok: false, note: "429" }] });
  assert.equal(sum.total, 3000);
  assert.equal(sum.ok, 2);
  assert.match(formatTable([sum], [{ ...sum, total: 5000 }]), /3\.0s \(−2\.0s\)/);
});
