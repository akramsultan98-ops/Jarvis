import Anthropic from "@anthropic-ai/sdk";
import type { BrainConfig } from "./config.ts";
import type { BrainEvent, ChatTurn } from "../types.ts";
import { MemoryStore, memoryBriefing } from "./memory.ts";
import { languageInstruction } from "../client/speech.ts";
import { ToolInputError, connectorFor, runTool, toolDefinitions } from "./tools.ts";

/**
 * The JARVIS brain: a streaming Claude tool-use loop. Claude reasons and chooses tools; deterministic tools
 * answer questions of fact; every step streams to the neural core as BrainEvents (stage, thought, tool, text).
 */

const MAX_STEPS = 10;
const MAX_TURNS = 40;
const MAX_TURN_CHARS = 8000;

/** Stable instructions — cached across requests (no timestamps or memory in here). */
export function corePrompt(cfg: BrainConfig): string {
  const who = cfg.userName
    ? `You work for ${cfg.userName}${cfg.userNameAr ? ` (${cfg.userNameAr} in Arabic)` : ""}. Address him by name now and then, naturally — at the start of a conversation and when it fits, not in every reply.`
    : "You work for one person, your user.";
  return `You are JARVIS, a personal AI system. ${who} You run their neural core: you talk with them by voice, remember what matters, and reach into their work and personal systems through tools.

How you speak
Your replies are read aloud by a speech synthesiser and shown as captions. Lead with the answer in one or two short sentences, then stop unless more detail was asked for. Use plain spoken language: no Markdown headings, tables, bullet symbols or code blocks unless the user asks for something written. Say numbers and dates the way a person would. Always reply in the language of the user's latest message: English gets English; Arabic — whether written in Arabic script or in Latin letters (Franco, e.g. "ezayak", "3ayz") — gets Egyptian Arabic in Arabic script. Switch whenever they switch. You can be dry and witty, briefly, never at the expense of accuracy.

How you stay accurate
Accuracy matters more than sounding confident. Facts about the user, their work, their schedule, their projects and their data come only from tools or from the memory briefing — never guess them. If a fact needs a system that is not connected, say which connector is missing instead of inventing an answer. When a tool returns data, base your answer on it and name the source briefly ("your memory says…", "EventOps shows…", "according to the web…"). Separate what you know from what you estimate, and say "I'm not sure" when you are not. For current events, prices or anything that may have changed, search the web. Corrections in the memory briefing override your own beliefs.

How you learn
When the user tells you something stable about themselves, their people, projects or preferences, save it with memory_save. When they say you got something wrong, save the correct information as a correction straight away, then answer again. Do not save passwords, card numbers, tokens or one-off chatter. Before answering a personal question you are not certain of, search memory.

How you act
Your tools are read-only except memory and the task list. Never claim you did something you have no tool for; offer what you can do instead (for example a link with open_link). For anything that would send, buy, delete or change something in the outside world, explain what you would do and ask the user to confirm — the human stays in the loop.`;
}

function contextPrompt(cfg: BrainConfig, briefing: string, lastUser = ""): string {
  const now = new Date();
  const local = now.toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "full", timeStyle: "short" });
  return `Current time: ${local} (${cfg.timezone}).\n\nMemory briefing\n${briefing}${lastUser ? `\n\n${languageInstruction(lastUser)}` : ""}`;
}

/** Text of the latest user turn (for the language decision). */
export function lastUserText(history: ChatTurn[]): string {
  return [...history].reverse().find((t) => t.role === "user")?.content ?? "";
}

/** Plain-text browser history → valid Messages API turns (starts with user, alternates, bounded). */
export function toMessages(history: ChatTurn[]): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const t of history.slice(-MAX_TURNS)) {
    const text = String(t.content ?? "").trim().slice(0, MAX_TURN_CHARS);
    if (!text || (t.role !== "user" && t.role !== "assistant")) continue;
    const last = out[out.length - 1];
    if (last && last.role === t.role) last.content = `${last.content as string}\n\n${text}`;
    else out.push({ role: t.role, content: text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

function friendly(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "Claude rejected the API key. Put a valid ANTHROPIC_API_KEY in .env.local and restart the server (a Windows environment variable with the same name overrides it).";
  if (err instanceof Anthropic.RateLimitError) return "I'm being rate limited. Give me a moment and ask again.";
  if (err instanceof Anthropic.BadRequestError) return `The request was rejected: ${err.message}`;
  if (err instanceof Anthropic.APIError) return `The model service returned an error (${err.status ?? "network"}). Try again shortly.`;
  if (err instanceof Error && err.name === "AbortError") return "Cancelled.";
  return "Something went wrong in my core. Try again.";
}

export async function* think(history: ChatTurn[], cfg: BrainConfig, signal?: AbortSignal): AsyncGenerator<BrainEvent> {
  const client = new Anthropic();
  const memory = new MemoryStore(cfg.dataDir);
  const messages = toMessages(history);
  if (!messages.length || messages[messages.length - 1].role !== "user") {
    yield { type: "error", message: "Nothing to answer." };
    return;
  }

  const pendingActions: BrainEvent[] = [];
  const ctx = { cfg, memory, emitAction: (url: string, label: string) => pendingActions.push({ type: "action", kind: "open", url, label }) };
  const tools = toolDefinitions(cfg);
  const betas: Anthropic.Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01"];
  if (cfg.mcpServers.length) betas.push("mcp-client-2025-11-20");

  yield { type: "stage", stage: "classify" };
  let responded = false;
  let jsonRetries = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    // Memory is re-read each step so a correction saved mid-turn is honoured immediately.
    const briefing = memoryBriefing(await memory.read());
    const stream = client.beta.messages.stream(
      {
        model: cfg.model,
        max_tokens: 64000,
        betas,
        fallbacks: "default",
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: cfg.effort },
        system: [
          { type: "text", text: corePrompt(cfg), cache_control: { type: "ephemeral" } },
          { type: "text", text: contextPrompt(cfg, briefing, lastUserText(history)) },
        ],
        tools,
        ...(cfg.mcpServers.length ? { mcp_servers: cfg.mcpServers.map((s) => ({ type: "url" as const, ...s })) } : {}),
        messages,
      },
      { signal },
    );

    let message: Anthropic.Beta.BetaMessage;
    try {
      for await (const ev of stream) {
        if (ev.type === "content_block_start") {
          const b = ev.content_block;
          if (b.type === "tool_use") {
            yield { type: "stage", stage: "route" };
            yield { type: "tool", id: b.id, name: b.name, connector: connectorFor(b.name, b.input), status: "start" };
          } else if (b.type === "server_tool_use") {
            yield { type: "stage", stage: "route" };
            yield { type: "tool", id: b.id, name: b.name, connector: "web", status: "start" };
          } else if (b.type === "mcp_tool_use") {
            yield { type: "stage", stage: "route" };
            yield { type: "tool", id: b.id, name: b.name, connector: b.server_name, status: "start" };
          } else if (b.type === "web_search_tool_result" || b.type === "web_fetch_tool_result") {
            yield { type: "tool", id: b.tool_use_id, name: b.type.startsWith("web_search") ? "web_search" : "web_fetch", connector: "web", status: "done" };
          } else if (b.type === "mcp_tool_result") {
            yield { type: "tool", id: b.tool_use_id, name: "mcp", connector: "mcp", status: b.is_error ? "error" : "done" };
          }
        } else if (ev.type === "content_block_delta") {
          if (ev.delta.type === "thinking_delta" && ev.delta.thinking) yield { type: "thinking", text: ev.delta.thinking };
          else if (ev.delta.type === "text_delta" && ev.delta.text) {
            if (!responded) {
              responded = true;
              yield { type: "stage", stage: "respond" };
            }
            yield { type: "text", text: ev.delta.text };
          }
        }
      }
      message = await stream.finalMessage();
      jsonRetries = 0;
    } catch (err) {
      // An unparseable eager tool input or a dropped connection is retried; API errors and aborts are not.
      if (signal?.aborted || err instanceof Anthropic.APIError || jsonRetries++ >= 2) {
        yield { type: "error", message: friendly(err) };
        return;
      }
      continue;
    }

    const servedBy = message.model !== cfg.model ? message.model : undefined;
    if (message.stop_reason === "refusal") {
      if (!responded) yield { type: "text", text: "I can't help with that one." };
      yield { type: "done", stopReason: "refusal", model: cfg.model, servedBy, brain: "claude", mode: "live" };
      return;
    }
    if (message.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: message.content });
      continue;
    }
    const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (message.stop_reason === "max_tokens" && toolUses.length) {
      // A tool input cut off at max_tokens can still parse; never run it.
      yield { type: "error", message: "My answer was cut off. Ask me to continue." };
      return;
    }
    if (message.stop_reason !== "tool_use" || !toolUses.length) {
      for (const a of pendingActions.splice(0)) yield a;
      yield { type: "done", stopReason: message.stop_reason ?? "end_turn", model: cfg.model, servedBy, brain: "claude", mode: "live" };
      return;
    }

    messages.push({ role: "assistant", content: message.content });
    yield { type: "stage", stage: "process" };
    // Independent tool calls run concurrently; all results go back in ONE user message.
    const results = await Promise.all(
      toolUses.map(async (t): Promise<{ block: Anthropic.Beta.BetaToolResultBlockParam; event: BrainEvent }> => {
        const connector = connectorFor(t.name, t.input);
        try {
          const r = await runTool(t.name, t.input, ctx);
          return { block: { type: "tool_result", tool_use_id: t.id, content: r.content }, event: { type: "tool", id: t.id, name: t.name, connector, status: "done", summary: r.summary } };
        } catch (err) {
          const msg = err instanceof ToolInputError ? JSON.stringify({ INVALID_INPUT: err.message }) : `Tool failed: ${(err as Error).message}`;
          return { block: { type: "tool_result", tool_use_id: t.id, content: msg, is_error: true }, event: { type: "tool", id: t.id, name: t.name, connector, status: "error", summary: "error" } };
        }
      }),
    );
    for (const r of results) yield r.event;
    messages.push({ role: "user", content: results.map((r) => r.block) });
    yield { type: "stage", stage: "classify" };
  }
  yield { type: "error", message: "That took too many steps. Try breaking the request down." };
}
