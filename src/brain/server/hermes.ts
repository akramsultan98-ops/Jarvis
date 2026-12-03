import { isFreeModel, isLocalUrl, isOpenRouter, type BrainConfig } from "./config.ts";
import type { BrainEvent, ChatTurn } from "../types.ts";
import { MemoryStore, memoryBriefing } from "./memory.ts";
import { ToolInputError, connectorFor, runTool, toolDefinitions } from "./tools.ts";
import { corePrompt, toMessages } from "./brain.ts";
import { languageInstruction } from "../client/speech.ts";
import { ackFor, styleNote } from "./style.ts";

/**
 * The Hermes brain — Nous Research's open-weight Hermes models through any OpenAI-compatible endpoint.
 * Default: Ollama on this machine (free, offline, nothing leaves the computer). Same tools, same memory,
 * same events as the Claude brain; web search and MCP stay Claude-only (they are Anthropic server tools).
 *
 * Dual core:
 *   1. reasoning core (HERMES_THINK_MODEL) — thinks and writes a plan; it has no tools and never answers;
 *   2. accuracy core (HERMES_MODEL) — follows the plan, calls the tools, verifies, and writes the reply.
 * Splitting them lets a reasoning-tuned model plan while a tool-reliable model executes; the plan is
 * treated as guidance, never as fact.
 */

const MAX_STEPS = 8;
const MAX_TURNS = 24;

interface OAToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
type OAMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: OAToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** Anthropic-style custom tools → OpenAI `tools` (server tools such as web_search are dropped). */
/**
 * JSON Schema the strictest providers accept (Google's Gemma/Gemini reject `additionalProperties` and objects
 * with no properties): those keys are removed, and a tool without inputs is sent without `parameters`.
 */
export function portableSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(portableSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = portableSchema(v);
  }
  return out;
}

export function toOpenAITools(cfg: BrainConfig) {
  return toolDefinitions(cfg)
    .filter((t): t is Extract<typeof t, { input_schema: unknown }> => "input_schema" in t)
    .map((t) => {
      const schema = t.input_schema as { properties?: Record<string, unknown> };
      const hasInputs = Boolean(schema.properties && Object.keys(schema.properties).length);
      return { type: "function" as const, function: { name: t.name, description: t.description ?? "", ...(hasInputs ? { parameters: portableSchema(schema) as Record<string, unknown> } : {}) } };
    });
}

/**
 * Streaming splitter for Hermes' inline tags. Text inside <think>…</think> becomes reasoning, text inside
 * <tool_call>…</tool_call> is captured as a tool call (Hermes' native format when the server does not parse
 * it), everything else is the spoken answer. Tags split across chunks are held back until complete.
 */
export class TagSplitter {
  toolCallTexts: string[] = [];
  private buf = "";
  private mode: "text" | "think" | "tool" = "text";
  private toolBuf = "";

  push(delta: string): { text: string; thinking: string } {
    this.buf += delta;
    let text = "";
    let thinking = "";
    for (;;) {
      if (this.mode === "text") {
        const i = this.buf.search(/<think>|<tool_call>/);
        if (i < 0) {
          const keep = partialTagLength(this.buf, ["<think>", "<tool_call>"]);
          text += this.buf.slice(0, this.buf.length - keep);
          this.buf = this.buf.slice(this.buf.length - keep);
          break;
        }
        text += this.buf.slice(0, i);
        const tool = this.buf.startsWith("<tool_call>", i);
        this.buf = this.buf.slice(i + (tool ? 11 : 7));
        this.mode = tool ? "tool" : "think";
      } else {
        const close = this.mode === "think" ? "</think>" : "</tool_call>";
        const i = this.buf.indexOf(close);
        if (i < 0) {
          const keep = partialTagLength(this.buf, [close]);
          const chunk = this.buf.slice(0, this.buf.length - keep);
          if (this.mode === "think") thinking += chunk;
          else this.toolBuf += chunk;
          this.buf = this.buf.slice(this.buf.length - keep);
          break;
        }
        if (this.mode === "think") thinking += this.buf.slice(0, i);
        else {
          this.toolCallTexts.push(this.toolBuf + this.buf.slice(0, i));
          this.toolBuf = "";
        }
        this.buf = this.buf.slice(i + close.length);
        this.mode = "text";
      }
    }
    return { text, thinking };
  }

  /** End of stream: an unterminated <tool_call> still counts; held-back text is released. */
  end(): { text: string; thinking: string } {
    const rest = this.buf;
    this.buf = "";
    if (this.mode === "tool") {
      this.toolCallTexts.push(this.toolBuf + rest);
      return { text: "", thinking: "" };
    }
    return this.mode === "think" ? { text: "", thinking: rest } : { text: rest, thinking: "" };
  }
}

function partialTagLength(s: string, tags: string[]): number {
  let best = 0;
  for (const tag of tags) for (let n = Math.min(tag.length - 1, s.length); n > best; n--) if (s.endsWith(tag.slice(0, n))) best = n;
  return best;
}

/** Hermes' text tool-call format: {"name": "...", "arguments": {...}} (arguments may also be a JSON string). */
export function parseTextToolCall(raw: string, id: string): OAToolCall | null {
  try {
    const j = JSON.parse(raw.trim()) as { name?: unknown; arguments?: unknown; parameters?: unknown };
    if (typeof j.name !== "string") return null;
    const args = j.arguments ?? j.parameters ?? {};
    return { id, type: "function", function: { name: j.name, arguments: typeof args === "string" ? args : JSON.stringify(args) } };
  } catch {
    return null;
  }
}

/** Parses an OpenAI-style chat-completions SSE stream into deltas. */
export async function* readStream(body: ReadableStream<Uint8Array>): AsyncGenerator<{ content?: string; reasoning?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>; finish?: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const j = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null; tool_calls?: [] }; finish_reason?: string | null }>; error?: { message?: string } };
        if (j.error) throw new Error(j.error.message ?? "model error");
        const c = j.choices?.[0];
        if (!c) continue;
        yield { content: c.delta?.content ?? undefined, reasoning: c.delta?.reasoning ?? c.delta?.reasoning_content ?? undefined, tool_calls: c.delta?.tool_calls, finish: c.finish_reason ?? undefined };
      } catch (err) {
        if (err instanceof SyntaxError) continue;
        throw err;
      }
    }
  }
}

interface Probe {
  at: number;
  up: boolean;
  models: string[];
  credits: number | null;
}
const probes = new Map<string, Probe>();

/**
 * Reachability of one endpoint. Every question waits for this check, so a good answer is remembered for a minute
 * (a failing request reports its own reason anyway); a refusal is re-checked after 10 s.
 * OpenRouter: the key check (also reports remaining credit).
 */
async function probe(baseUrl: string, apiKey: string | null): Promise<Probe> {
  const id = `${baseUrl}|${apiKey ?? ""}`;
  const hit = probes.get(id);
  if (hit && Date.now() - hit.at < (hit.up ? 60_000 : 10_000)) return hit;
  let p: Probe = { at: Date.now(), up: false, models: [], credits: null };
  try {
    if (isOpenRouter(baseUrl)) {
      if (apiKey) {
        // A slow or flaky network must not flip JARVIS into demo mode: only an explicit refusal counts as down;
        // the real request then reports the exact reason.
        try {
          const res = await fetch(`${baseUrl}/key`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000) });
          const j = res.ok ? ((await res.json()) as { data?: { limit_remaining?: number | null } }) : {};
          p = { at: Date.now(), up: res.ok || ![401, 403].includes(res.status), models: [], credits: typeof j.data?.limit_remaining === "number" ? j.data.limit_remaining : null };
        } catch {
          p = { at: Date.now(), up: true, models: [], credits: null };
        }
      }
    } else {
      const res = await fetch(`${baseUrl}/models`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(1500) });
      const j = res.ok ? ((await res.json()) as { data?: Array<{ id: string }> }) : { data: [] };
      p = { at: Date.now(), up: res.ok, models: (j.data ?? []).map((m) => m.id), credits: null };
    }
  } catch {
    /* down */
  }
  probes.set(id, p);
  return p;
}

const hasModel = (p: Probe, name: string) => {
  const want = name.toLowerCase();
  return p.up && (p.models.length === 0 || p.models.some((m) => m.toLowerCase() === want || m.toLowerCase().startsWith(`${want}:`) || (!want.includes(":") && m.toLowerCase().split(":")[0] === want)));
};

export interface HermesHealth {
  up: boolean;
  modelReady: boolean;
  thinkReady: boolean;
  models: string[];
  credits: number | null;
  /** Local Ollama fallback is ready (only probed when the primary endpoint is in the cloud). */
  localReady: boolean;
}

/** Are the accuracy core, the reasoning core and the local fallback available? */
export async function hermesStatus(cfg: BrainConfig): Promise<HermesHealth> {
  const h = cfg.hermes;
  const main = await probe(h.baseUrl, h.apiKey);
  const think = h.thinkBaseUrl === h.baseUrl && h.thinkApiKey === h.apiKey ? main : await probe(h.thinkBaseUrl, h.thinkApiKey);
  const local = h.localFallback ? await probe(h.localFallback.baseUrl, null) : null;
  return {
    up: main.up,
    modelReady: hasModel(main, h.model),
    thinkReady: hasModel(think, h.thinkModel),
    models: main.models,
    credits: main.credits ?? think.credits,
    localReady: Boolean(local && h.localFallback && hasModel(local, h.localFallback.model)),
  };
}

const HERMES_NOTE = `

This session runs on Hermes (an open model by Nous Research). Web search is not available in this mode — if a question needs it, say so plainly. Use only the tools listed; if a connector the question needs is not among them, say it is not connected yet. Call tools with the provided function interface; never print raw JSON to the user.`;

const PLANNER = `You are the reasoning core of JARVIS, a personal AI system. You think; you never act and you never talk to the user. A second model, the accuracy core, will execute your plan with tools and write the reply.

Write a short plan, at most 5 lines, no preamble:
Goal: what the user really wants, and the language to reply in.
Facts: each fact needed and where it must come from (a named tool or the memory briefing). Facts about the user, their work, people, dates and numbers come from tools or memory, never from assumption.
Steps: the tool calls to make, in order, with their key arguments ("no tools" if none).
Checks: what to say if data is missing or a connector is not set up.
Reply: what to lead with, in one or two warm spoken sentences (no lists).

Do not write the reply itself. Be quick: the user is waiting.`;

/** Words that make up greetings, thanks and "how are you" — in English, Franco and Egyptian Arabic. */
const SMALL_TALK_WORDS = new Set(
  (
    "hi hello hey heya hiya yo morning afternoon evening night good thanks thank thx ty you cheers ok okay cool great nice perfect awesome " +
    "how how's hows are is it its it's going doing doin what's whats up sup there jarvis sir today mate buddy " +
    "ezayak ezayek izzayak ezay 3amel 3amla eh ahlan sabah masa2 el 5eer kheir nour shokran merci tamam mashy ma4y ya habibi basha " +
    "مرحبا اهلا أهلا هاي هلا شكرا شكراً متشكر متشكرين تسلم تسلمي تمام ماشي حلو جميل السلام عليكم صباح مساء الخير النور الفل " +
    "ازيك إزيك ازيكم عامل عاملة ايه إيه اخبارك أخبارك الأخبار الاخبار انت إنت وانت وإنت فين يا جارفيس جارڤيس باشا معلم حبيبي النهارده كده"
  ).split(" "),
);

/**
 * Greetings, thanks and small talk: no tools, no plan, a livelier temperature, and a short reply.
 * A short "ok"/"تمام" that answers a question JARVIS just asked is NOT small talk — it may confirm an action.
 */
export function isSmallTalk(text: string, lastAssistant = ""): boolean {
  const t = text.trim();
  if (!t || t.length > 80 || /[?؟]\s*$/.test(lastAssistant.trim())) return false;
  const words = t.toLowerCase().split(/[\s,،!.?؟…]+/).filter(Boolean);
  return words.length > 0 && words.length <= 8 && words.every((w) => SMALL_TALK_WORDS.has(w));
}

const COMPLEX =
  /\b(plan|planning|compare|comparison|analy[sz]e|analysis|strategy|step by step|prepare|budget|estimate|decide|pros and cons|propose|organi[sz]e|prioriti[sz]e)\b|خطة|خطط|قارن|حلل|تحليل|رتب|جهز|ميزانية|اقترح|نظم|أولويات|اولويات/i;

/**
 * The reasoning core only runs when it earns its time: planning, comparing, analysing, or several questions in
 * one breath. Chat, "why/how" questions and plain tool questions (summaries, "what's on my calendar") go
 * straight to the accuracy core — one model call instead of two.
 */
export function needsPlan(text: string): boolean {
  const t = text.trim();
  if (!t || isSmallTalk(t)) return false;
  if (COMPLEX.test(t)) return true;
  if (t.length > 220) return true;
  return (t.match(/[?؟]/g) ?? []).length > 1;
}

function post(baseUrl: string, apiKey: string | null, body: unknown, signal?: AbortSignal) {
  return fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(isOpenRouter(baseUrl) ? { "x-title": "JARVIS" } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
}

/** Statuses that mean "this model can't serve right now" — the next model in the chain is tried. */
const NEXT_MODEL = new Set([400, 402, 404, 408, 409, 422, 429, 500, 502, 503, 504]);
const short = (m: string) => m.split("/").pop()!;

/**
 * Models that just said "busy" (429), "gone" (404), failed (5xx) or never started streaming are rested for a
 * minute: free models stay rate-limited for a while, and asking again first costs a round trip on every turn
 * (measured: Gemma answered 429 on every request for hours). When every model is resting, all are tried anyway.
 */
const COOLDOWN_MS = 60_000;
const COOL_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504]);
const resting = new Map<string, number>();
export function resetCooldowns() {
  resting.clear();
}

/** True once an OpenAI-style SSE text holds a real token (text, reasoning, tool call), the end, or an error. */
export function hasFirstToken(sse: string): boolean {
  for (const raw of sse.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return true;
    try {
      const j = JSON.parse(data) as { error?: unknown; choices?: Array<{ delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null; tool_calls?: unknown[] }; finish_reason?: string | null }> };
      if (j.error) return true;
      const c = j.choices?.[0];
      if (c?.finish_reason || c?.delta?.content || c?.delta?.reasoning || c?.delta?.reasoning_content || c?.delta?.tool_calls?.length) return true;
    } catch {
      /* partial line */
    }
  }
  return false;
}

/** Reads a stream until its first real token, then hands back an equivalent stream (nothing is lost). */
async function primeStream(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const held: Uint8Array[] = [];
  let seen = "";
  let ended = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    held.push(value);
    seen += decoder.decode(value, { stream: true });
    if (hasFirstToken(seen)) break;
  }
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const h of held) c.enqueue(h);
      if (ended) c.close();
    },
    async pull(c) {
      const { value, done } = await reader.read();
      if (done) c.close();
      else c.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

class FirstTokenTimeout extends Error {}

/**
 * Sends the request to each model of the chain in turn until one accepts it. Free models are often busy or
 * rate-limited; the chain keeps JARVIS answering. A refused key (401/403) or a bad request stops at once.
 * `firstTokenMs`: a streaming model that has not produced its first token by then is abandoned for the next one
 * (free models sometimes sit in a queue). Never used to escalate to a paid model, and never on the last model.
 */
export async function postChain(
  baseUrl: string,
  apiKey: string | null,
  models: string[],
  body: Record<string, unknown>,
  signal?: AbortSignal,
  opts: { firstTokenMs?: number } = {},
): Promise<{ res: Response; model: string; skipped: string[] }> {
  const skipped: string[] = [];
  const key = (m: string) => `${baseUrl}|${m}`;
  const rest = (m: string) => resting.set(key(m), Date.now() + COOLDOWN_MS);
  const awake = models.filter((m) => (resting.get(key(m)) ?? 0) <= Date.now());
  const order = awake.length ? awake : models;
  if (awake.length) for (const m of models) if (!awake.includes(m)) skipped.push(`${short(m)} resting after a recent refusal`);
  let lastErr: unknown = null;
  for (let i = 0; i < order.length; i++) {
    const model = order[i];
    const last = i === order.length - 1;
    // the first-token guard only hands over to another FREE (or local) model, never to a paid one
    const wait = body.stream && opts.firstTokenMs && !last && (isFreeModel(order[i + 1]) || !isFreeModel(model)) ? opts.firstTokenMs : 0;
    const guard = new AbortController();
    const timer = wait ? setTimeout(() => guard.abort(new FirstTokenTimeout()), wait) : undefined;
    const sig = wait ? (signal ? AbortSignal.any([signal, guard.signal]) : guard.signal) : signal;
    try {
      const res = await post(baseUrl, apiKey, { ...body, model }, sig);
      if (res.ok && wait && res.body) {
        const primed = await primeStream(res.body);
        clearTimeout(timer);
        resting.delete(key(model));
        return { res: new Response(primed, { status: res.status, headers: res.headers }), model, skipped };
      }
      clearTimeout(timer);
      if (res.ok) resting.delete(key(model));
      if (res.ok || last || !NEXT_MODEL.has(res.status)) return { res, model, skipped };
      // A provider rejecting the request format (400) is tried on the next FREE model only — never escalated to paid.
      if ((res.status === 400 || res.status === 422) && isFreeModel(model) && !isFreeModel(order[i + 1])) return { res, model, skipped };
      if (COOL_STATUSES.has(res.status)) rest(model);
      skipped.push(`${short(model)} ${res.status === 429 ? "busy/limit reached" : res.status}`);
      await res.body?.cancel().catch(() => undefined);
    } catch (err) {
      clearTimeout(timer);
      if (signal?.aborted) throw err;
      lastErr = err;
      rest(model);
      skipped.push(guard.signal.aborted ? `${short(model)} no first token in ${Math.round(wait / 1000)}s` : `${short(model)} unreachable`);
      if (last) throw err;
    }
  }
  throw lastErr ?? new Error("no model available");
}

/** Human-readable name of where a core runs, for error messages. */
const where = (url: string) => (isOpenRouter(url) ? "OpenRouter" : isLocalUrl(url) ? "Ollama" : new URL(url).host);

/** Reasoning core: streams its thinking to the HUD and returns the plan (empty if it is unavailable). */
async function* reason(convo: OAMessage[], cfg: BrainConfig, briefing: string, tools: ReturnType<typeof toOpenAITools>, signal?: AbortSignal): AsyncGenerator<BrainEvent, string> {
  const toolList = tools.map((t) => `- ${t.function.name}: ${t.function.description.split("\n")[0]}`).join("\n");
  const now = new Date().toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "full", timeStyle: "short" });
  const system = `${PLANNER}\n\nTools the accuracy core can use:\n${toolList}\nNot available in this mode: web search.\n\nCurrent time: ${now} (${cfg.timezone}).\n\nMemory briefing\n${briefing}`;
  const turns = convo.filter((m): m is { role: "user" | "assistant"; content: string } => m.role === "user" || m.role === "assistant").slice(-8);
  // The plan has a time budget: a free reasoning model can think for minutes. When it runs out, whatever was
  // planned so far is used, or none at all — the answer never waits on the planner.
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), cfg.hermes.planBudgetMs);
  const planSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
  let res: Response;
  let usedModel = cfg.hermes.thinkModel;
  try {
    const r = await postChain(
      cfg.hermes.thinkBaseUrl,
      cfg.hermes.thinkApiKey,
      cfg.hermes.thinkModels,
      {
        stream: true,
        temperature: 0.4,
        max_tokens: 700,
        // Short deliberate thinking only: unlimited reasoning took minutes on free models (measured).
        ...(isOpenRouter(cfg.hermes.thinkBaseUrl) ? { reasoning: { effort: "low" } } : {}),
        messages: [{ role: "system", content: system }, ...turns.map((m) => ({ role: m.role, content: m.content }))],
      },
      planSignal,
      { firstTokenMs: cfg.hermes.firstTokenMs },
    );
    res = r.res;
    usedModel = r.model;
    if (r.skipped.length) yield { type: "thinking", text: `(skipped: ${r.skipped.join(", ")})\n` };
    yield { type: "thinking", text: `[reasoning core · ${short(usedModel)}]\n` };
  } catch {
    clearTimeout(timer);
    if (!signal?.aborted) yield { type: "thinking", text: budget.signal.aborted ? "(reasoning core too slow — answering directly)\n" : "(reasoning core unreachable — answering directly)\n" };
    return "";
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    const local = isLocalUrl(cfg.hermes.thinkBaseUrl);
    yield {
      type: "thinking",
      text:
        res.status === 404 && local
          ? `(reasoning model "${usedModel}" not installed — run: ollama pull ${usedModel})\n`
          : res.status === 402
            ? "(reasoning core: no OpenRouter credit left — answering directly)\n"
            : `(reasoning core: ${where(cfg.hermes.thinkBaseUrl)} returned ${res.status} — answering directly)\n`,
    };
    return "";
  }
  const split = new TagSplitter();
  let planText = "";
  let thought = "";
  try {
    for await (const d of readStream(res.body)) {
      if (d.reasoning) {
        thought += d.reasoning;
        yield { type: "thinking", text: d.reasoning };
      }
      if (d.content) {
        const o = split.push(d.content);
        const both = o.thinking + o.text;
        thought += o.thinking;
        planText += o.text;
        if (both) yield { type: "thinking", text: both };
      }
    }
    const o = split.end();
    planText += o.text;
    thought += o.thinking;
  } catch {
    if (signal?.aborted) return "";
    // budget used up: keep what was planned so far
    if (budget.signal.aborted) yield { type: "thinking", text: "\n(planning time is up — going with what I have)" };
  } finally {
    clearTimeout(timer);
  }
  yield { type: "thinking", text: "\n[accuracy core · executing]\n" };
  return (planText.trim() || thought.trim().slice(-1500)).slice(0, 3000);
}

/** System prompt of the accuracy core for one step. */
export function execSystem(cfg: BrainConfig, briefing: string, lastUser: string, planBlock = "", lastAssistant = ""): string {
  const now = new Date().toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "full", timeStyle: "short" });
  const style = styleNote(lastUser, lastAssistant);
  return `${corePrompt(cfg)}${HERMES_NOTE}\n\nCurrent time: ${now} (${cfg.timezone}).\n\nMemory briefing\n${briefing}${planBlock}\n\n${languageInstruction(lastUser)}${style ? ` ${style}` : ""}`;
}

/** What kind of step the accuracy core is taking — it sets temperature, length and tools. */
export type ExecTurn = "chat" | "act" | "reply";

/**
 * Settings per step, tuned for speech and measured on the free models:
 *  - chat (greetings, small talk): no tools, livelier wording, short;
 *  - act (first step of a real request): precise tool choice;
 *  - reply (after tool results): natural wording of facts that are already on the table.
 * Spoken replies are short, so the token cap is low (a cap also stops a rambling free model early).
 */
export const EXEC_SETTINGS: Record<ExecTurn, { temperature: number; max_tokens: number; tools: boolean }> = {
  chat: { temperature: 0.8, max_tokens: 350, tools: false },
  act: { temperature: 0.35, max_tokens: 1500, tools: true },
  reply: { temperature: 0.6, max_tokens: 1500, tools: true },
};

/** Request body of the accuracy core (the model is added by postChain). */
export function execBody(cfg: BrainConfig, system: string, convo: OAMessage[], tools: ReturnType<typeof toOpenAITools>, turn: ExecTurn = "act"): Record<string, unknown> {
  const s = EXEC_SETTINGS[turn];
  return {
    stream: true,
    temperature: s.temperature,
    max_tokens: s.max_tokens,
    // The accuracy core acts and talks; it does not deliberate (the planner does that when needed). Measured on
    // Nemotron: first words in ~1.2 s with reasoning off vs ~3 s with reasoning "low", same answers.
    ...(isOpenRouter(cfg.hermes.baseUrl) ? { reasoning: { enabled: false } } : {}),
    ...(s.tools && tools.length ? { tools } : {}),
    messages: [{ role: "system", content: system }, ...convo],
  };
}

export type { OAMessage };

/** The last acknowledgement spoken (process-wide), so the next one is different. */
let lastAck: string | null = null;

export async function* thinkHermes(history: ChatTurn[], cfg: BrainConfig, signal?: AbortSignal): AsyncGenerator<BrainEvent> {
  const memory = new MemoryStore(cfg.dataDir);
  const ctx = { cfg, memory, emitAction: (url: string, label: string) => pendingActions.push({ type: "action", kind: "open", url, label }) };
  const pendingActions: BrainEvent[] = [];
  const tools = toOpenAITools(cfg);
  const convo: OAMessage[] = toMessages(history.slice(-MAX_TURNS)).map((m) => ({ role: m.role, content: m.content as string }));
  if (!convo.length || convo[convo.length - 1].role !== "user") {
    yield { type: "error", message: "Nothing to answer." };
    return;
  }

  yield { type: "stage", stage: "classify" };
  const lastUser = String(convo[convo.length - 1].content);
  const lastAssistant = String([...convo].reverse().find((m) => m.role === "assistant")?.content ?? "");
  const chat = isSmallTalk(lastUser, lastAssistant);
  const plan = cfg.hermes.think && needsPlan(lastUser) ? yield* reason(convo, cfg, memoryBriefing(await memory.read(), 2500), tools, signal) : "";
  if (signal?.aborted) return;
  const planBlock = plan ? `\n\nPlan from your reasoning core (guidance only — it may be wrong; get facts from tools and memory, and never read the plan out to the user):\n${plan}` : "";
  let responded = false;
  // Once a model answers, later steps of this turn start with it (one voice per answer).
  let chain = cfg.hermes.models;
  let usedModel = chain[0];
  let paidNoticed = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const system = execSystem(cfg, memoryBriefing(await memory.read(), 3500), lastUser, planBlock, lastAssistant);
    const turn: ExecTurn = step > 0 ? "reply" : chat ? "chat" : "act";
    let res: Response;
    try {
      const r = await postChain(cfg.hermes.baseUrl, cfg.hermes.apiKey, chain, execBody(cfg, system, convo, tools, turn), signal, { firstTokenMs: cfg.hermes.firstTokenMs });
      res = r.res;
      usedModel = r.model;
      chain = chain.slice(chain.indexOf(r.model));
      if (r.skipped.length) yield { type: "thinking", text: `(accuracy core skipped: ${r.skipped.join(", ")})\n` };
      if (res.ok && isOpenRouter(cfg.hermes.baseUrl) && !isFreeModel(usedModel) && !paidNoticed) {
        paidNoticed = true;
        yield { type: "notice", text: `Free models are busy — this answer uses paid credit (${short(usedModel)}).` };
      }
    } catch (err) {
      if (signal?.aborted) return;
      yield {
        type: "error",
        message: isLocalUrl(cfg.hermes.baseUrl)
          ? `Hermes is not reachable at ${cfg.hermes.baseUrl}. Start Ollama and run "ollama pull ${cfg.hermes.model}". (${(err as Error).message})`
          : `${where(cfg.hermes.baseUrl)} is not reachable (${(err as Error).message}).`,
      };
      return;
    }
    if (!res.ok || !res.body) {
      const raw = (await res.text().catch(() => "")).slice(0, 600);
      // OpenRouter / Ollama return {"error":{"message":"…"}} — show the provider's own reason.
      let detail = raw;
      try {
        const j = JSON.parse(raw) as { error?: { message?: string; metadata?: { raw?: unknown; provider_name?: string } } | string };
        detail = (typeof j.error === "string" ? j.error : j.error?.message) ?? raw;
        // OpenRouter hides the provider's own reason in metadata.raw ("Provider returned error" alone says nothing)
        const meta = typeof j.error === "object" ? j.error?.metadata : undefined;
        if (meta?.raw) detail += ` — ${meta.provider_name ? `${meta.provider_name}: ` : ""}${String(typeof meta.raw === "string" ? meta.raw : JSON.stringify(meta.raw)).replace(/\s+/g, " ").slice(0, 220)}`;
      } catch {
        /* not JSON */
      }
      detail = detail.slice(0, 320);
      const local = isLocalUrl(cfg.hermes.baseUrl);
      yield {
        type: "error",
        message:
          res.status === 404 && local
            ? `Hermes model "${usedModel}" was not found. Run: ollama pull ${usedModel}`
            : res.status === 401 || res.status === 403
              ? `${where(cfg.hermes.baseUrl)} rejected the API key (${res.status}: ${detail || "no reason given"}). Check OPENROUTER_API_KEY in .env.local is a normal API key from openrouter.ai/keys.`
              : res.status === 402
                ? `${where(cfg.hermes.baseUrl)} says there is not enough credit (${detail || "402"}). Top up or raise the key limit, or run Hermes locally with Ollama.`
                : res.status === 429
                  ? `Every model is busy or today's free limit is used up (${detail || "429"}). Try again later, or add credit on OpenRouter.`
                  : `${where(cfg.hermes.baseUrl)} returned ${res.status}. ${detail}`,
      };
      return;
    }

    const split = new TagSplitter();
    let content = "";
    const calls = new Map<number, OAToolCall>();
    let finish = "stop";
    const emit = function* (out: { text: string; thinking: string }): Generator<BrainEvent> {
      if (out.thinking) yield { type: "thinking", text: out.thinking };
      if (out.text) {
        if (!responded && out.text.trim()) {
          responded = true;
          yield { type: "stage", stage: "respond" };
        }
        content += out.text;
        yield { type: "text", text: out.text };
      }
    };
    try {
      for await (const d of readStream(res.body)) {
        if (d.reasoning) yield { type: "thinking", text: d.reasoning };
        if (d.content) yield* emit(split.push(d.content));
        for (const tc of d.tool_calls ?? []) {
          const idx = tc.index ?? calls.size;
          const cur = calls.get(idx) ?? { id: tc.id || `call_${step}_${idx}`, type: "function" as const, function: { name: "", arguments: "" } };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          if (!calls.has(idx)) {
            calls.set(idx, cur);
            if (cur.function.name) yield { type: "stage", stage: "route" };
          }
        }
        if (d.finish) finish = d.finish;
      }
      yield* emit(split.end());
    } catch (err) {
      if (signal?.aborted) return;
      yield { type: "error", message: `Hermes stream failed: ${(err as Error).message}` };
      return;
    }

    const toolCalls = [...calls.values()].filter((c) => c.function.name);
    split.toolCallTexts.forEach((raw, i) => {
      const c = parseTextToolCall(raw, `call_${step}_t${i}`);
      if (c) toolCalls.push(c);
    });
    if (!toolCalls.length) {
      for (const a of pendingActions.splice(0)) yield a;
      if (!responded) yield { type: "text", text: "I don't have an answer for that." };
      yield { type: "done", stopReason: finish === "length" ? "max_tokens" : "end_turn", model: usedModel, servedBy: usedModel !== cfg.hermes.model ? short(usedModel) : undefined, brain: "hermes", mode: "live" };
      return;
    }

    convo.push({ role: "assistant", content, tool_calls: toolCalls });
    // Say something human while the tools and the next model call run — unless the model already did.
    if (!content.trim()) {
      const ack = ackFor(toolCalls.map((c) => c.function.name), lastUser, lastAck);
      if (ack) {
        lastAck = ack;
        yield { type: "ack", text: ack };
      }
    }
    yield { type: "stage", stage: "route" };
    for (const c of toolCalls) {
      let input: unknown = {};
      try {
        input = c.function.arguments.trim() ? JSON.parse(c.function.arguments) : {};
      } catch {
        input = null;
      }
      yield { type: "tool", id: c.id, name: c.function.name, connector: connectorFor(c.function.name, input), status: "start" };
    }
    yield { type: "stage", stage: "process" };
    for (const c of toolCalls) {
      const connector = connectorFor(c.function.name, null);
      let out: string;
      try {
        const input = c.function.arguments.trim() ? JSON.parse(c.function.arguments) : {};
        const r = await runTool(c.function.name, input, ctx);
        out = r.content;
        yield { type: "tool", id: c.id, name: c.function.name, connector: connectorFor(c.function.name, input), status: "done", summary: r.summary };
      } catch (err) {
        out = JSON.stringify({ error: err instanceof ToolInputError || err instanceof SyntaxError ? `INVALID_INPUT: ${(err as Error).message}` : `Tool failed: ${(err as Error).message}` });
        yield { type: "tool", id: c.id, name: c.function.name, connector, status: "error", summary: "error" };
      }
      convo.push({ role: "tool", tool_call_id: c.id, content: out });
    }
    yield { type: "stage", stage: "classify" };
  }
  yield { type: "error", message: "That took too many steps. Try breaking the request down." };
}
