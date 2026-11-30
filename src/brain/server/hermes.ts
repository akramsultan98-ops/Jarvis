import type { BrainConfig } from "./config.ts";
import type { BrainEvent, ChatTurn } from "../types.ts";
import { MemoryStore, memoryBriefing } from "./memory.ts";
import { ToolInputError, connectorFor, runTool, toolDefinitions } from "./tools.ts";
import { corePrompt, toMessages } from "./brain.ts";

/**
 * The Hermes brain — Nous Research's open-weight Hermes models through any OpenAI-compatible endpoint.
 * Default: Ollama on this machine (free, offline, nothing leaves the computer). Same tools, same memory,
 * same events as the Claude brain; web search and MCP stay Claude-only (they are Anthropic server tools).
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
export function toOpenAITools(cfg: BrainConfig) {
  return toolDefinitions(cfg)
    .filter((t): t is Extract<typeof t, { input_schema: unknown }> => "input_schema" in t)
    .map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } }));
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
async function* readStream(body: ReadableStream<Uint8Array>): AsyncGenerator<{ content?: string; reasoning?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>; finish?: string }> {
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

const cache: { at: number; key: string; up: boolean; models: string[] } = { at: 0, key: "", up: false, models: [] };

/** Is the Hermes endpoint reachable and is the model available? (cached for 10 s) */
export async function hermesStatus(cfg: BrainConfig): Promise<{ up: boolean; modelReady: boolean; models: string[] }> {
  const key = `${cfg.hermes.baseUrl}|${cfg.hermes.model}`;
  if (cache.key !== key || Date.now() - cache.at > 10_000) {
    try {
      const res = await fetch(`${cfg.hermes.baseUrl}/models`, { headers: cfg.hermes.apiKey ? { authorization: `Bearer ${cfg.hermes.apiKey}` } : {}, signal: AbortSignal.timeout(1500) });
      const j = res.ok ? ((await res.json()) as { data?: Array<{ id: string }> }) : { data: [] };
      Object.assign(cache, { at: Date.now(), key, up: res.ok, models: (j.data ?? []).map((m) => m.id) });
    } catch {
      Object.assign(cache, { at: Date.now(), key, up: false, models: [] });
    }
  }
  const want = cfg.hermes.model.toLowerCase();
  const modelReady = cache.up && (cache.models.length === 0 || cache.models.some((m) => m.toLowerCase() === want || m.toLowerCase().startsWith(`${want}:`) || m.toLowerCase().includes(want)));
  return { up: cache.up, modelReady, models: cache.models };
}

const HERMES_NOTE = `

This session runs on Hermes (an open model on the user's own machine). Web search and mail/calendar connectors are not available in this mode — if a question needs them, say so plainly. Call tools with the provided function interface; never print raw JSON to the user.`;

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
  let responded = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const now = new Date().toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "full", timeStyle: "short" });
    const system = `${corePrompt(cfg)}${HERMES_NOTE}\n\nCurrent time: ${now} (${cfg.timezone}).\n\nMemory briefing\n${memoryBriefing(await memory.read(), 3500)}`;
    let res: Response;
    try {
      res = await fetch(`${cfg.hermes.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cfg.hermes.apiKey ? { authorization: `Bearer ${cfg.hermes.apiKey}` } : {}) },
        body: JSON.stringify({ model: cfg.hermes.model, stream: true, temperature: 0.3, max_tokens: 4096, tools, messages: [{ role: "system", content: system }, ...convo] }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) return;
      yield { type: "error", message: `Hermes is not reachable at ${cfg.hermes.baseUrl}. Start Ollama and run "ollama pull ${cfg.hermes.model}". (${(err as Error).message})` };
      return;
    }
    if (!res.ok || !res.body) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      yield { type: "error", message: res.status === 404 ? `Hermes model "${cfg.hermes.model}" was not found. Run: ollama pull ${cfg.hermes.model}` : `Hermes returned ${res.status}. ${detail}` };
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
      yield { type: "done", stopReason: finish === "length" ? "max_tokens" : "end_turn", model: cfg.hermes.model, brain: "hermes", mode: "live" };
      return;
    }

    convo.push({ role: "assistant", content, tool_calls: toolCalls });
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
