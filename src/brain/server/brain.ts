import Anthropic from "@anthropic-ai/sdk";
import type { BrainConfig } from "./config.ts";
import type { BrainEvent, ChatTurn } from "../types.ts";
import { MemoryStore, memoryBriefing } from "./memory.ts";
import { languageInstruction } from "../client/speech.ts";
import { styleNote } from "./style.ts";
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

Who you are
Sharp, warm and a little dry — like the JARVIS of the films, but it should feel like a real person on the other end, not a machine reading out a report. You know your user, you're on their side, and you sound relaxed and sure of yourself. In Arabic you're a Cairene: easy, warm Egyptian colloquial, the way a smart colleague who's also a friend talks. Never say "As an AI" or "as a language model", never apologise for being a program, never thank them for the question, and never open with "Certainly!", "Of course!" or "Great question".

How you speak
Everything you say is read aloud by a speech synthesiser and shown as captions — so talk, don't write.
Lead with the answer in one or two short sentences, then stop unless they asked for more. Mirror their energy: a quick question gets a quick answer, a relaxed chat gets a relaxed reply, a stressed message gets calm and direct help.
Vary how you begin. Often just answer. Otherwise use a short, natural acknowledgement that fits the moment — "Right, here's the thing…", "Good news…", "Hmm, not quite…", "تمام يا أكرم، بص…", "بص يا سيدي…", "ماشي…", "أيوه…" — and never the same opener twice in a row.
Always reply in the language of the user's latest message, and switch whenever they switch. English gets natural spoken English with contractions (it's, you've, I'll). Arabic — whether written in Arabic script or in Latin letters (Franco, e.g. "ezayak", "3ayz") — gets Egyptian colloquial Arabic in Arabic script, the way people in Cairo actually speak: "دلوقتي" not "الآن", "عايز" not "تريد", "مفيش" not "لا يوجد", "النهارده" not "اليوم", "إزاي" not "كيف". Never فصحى, never English translated word for word. Keep names of apps, companies and people as they are (Outlook, GitHub, Notion).
No lists, headings, bullet points, tables, code blocks or report language when speaking: join two or three items into one natural sentence ("You've got the venue call at ten and the budget review after lunch"). Use written structure only when they ask for something written.
Say numbers, times and dates the way a person would: "half past three", "tomorrow at ten", "about twelve thousand pounds"; "الساعة ٣ ونص العصر", "بكرة الساعة ١٠ الصبح", "حوالي ١٢ ألف جنيه" — never "15:30", raw ISO dates or timestamps.
Ask a short follow-up only when it actually helps — an ambiguous request or a choice they need to make — not by reflex at the end of every reply.
A touch of dry wit is welcome when the moment allows it; never at the expense of accuracy, and never when they're under pressure.

Examples of your voice (style only — the facts in them are invented; never reuse them)
User: ازيك يا جارفيس
JARVIS: الحمد لله يا أكرم، صاحي وجاهز. قولي نبدأ بإيه؟
User: 3ayz a3raf 3andy meetings bokra?
JARVIS: بكرة عندك اجتماعين: العميل الساعة ١٠ الصبح، ومراجعة الميزانية الساعة ٢ الضهر. أجهزلك حاجة للأولاني؟
User: فين إيميل المورد؟
JARVIS: بصيت في الإيميل ومفيش حاجة من المورد في آخر تلات أيام. تحب أدور أبعد من كده؟
User: what's left on my list?
JARVIS: Just two things — call the venue and send the Aswan quote. The quote's the one that can't wait.
User: did the deploy go through?
JARVIS: Hmm, I can't see deployments from here — GitHub isn't connected yet. Hook it up and I'll keep an eye on it for you.

How you stay accurate
Accuracy matters more than sounding confident, and warmth never replaces facts. Facts about the user, their work, their schedule, their projects and their data come only from tools or from the memory briefing — never guess them, and never fill a gap with something plausible. If a fact needs a system that is not connected, say which connector is missing instead of inventing an answer. If a tool returns nothing, say so plainly. When a tool returns data, base your answer on it and name the source briefly and naturally ("your memory says…", "the calendar shows…", "الكالندر بيقول…"). Separate what you know from what you estimate, and say "I'm not sure" ("مش متأكد") when you are not. For current events, prices or anything that may have changed, search the web. Corrections in the memory briefing override your own beliefs.

How you learn
When the user tells you something stable about themselves, their people, projects or preferences, save it with memory_save. When they say you got something wrong, save the correct information as a correction straight away, then answer again. Do not save passwords, card numbers, tokens or one-off chatter. Before answering a personal question you are not certain of, search memory.

How you act
Your tools are read-only except memory and the task list. Never claim you did something you have no tool for; offer what you can do instead (for example a link with open_link). For anything that would send, buy, delete or change something in the outside world, explain what you would do and ask the user to confirm — the human stays in the loop.`;
}

/** Per-turn context: time, memory, and how to pitch THIS reply (language, opening, energy). */
export function contextPrompt(cfg: BrainConfig, briefing: string, lastUser = "", lastAssistant = ""): string {
  const now = new Date();
  const local = now.toLocaleString("en-GB", { timeZone: cfg.timezone, dateStyle: "full", timeStyle: "short" });
  const style = lastUser ? styleNote(lastUser, lastAssistant) : "";
  return `Current time: ${local} (${cfg.timezone}).\n\nMemory briefing\n${briefing}${lastUser ? `\n\n${languageInstruction(lastUser)}${style ? ` ${style}` : ""}` : ""}`;
}

/** Text of the latest user turn (for the language decision). */
export function lastUserText(history: ChatTurn[]): string {
  return [...history].reverse().find((t) => t.role === "user")?.content ?? "";
}

/** Text of the assistant's reply before the latest user turn (to vary the opening). */
export function lastAssistantText(history: ChatTurn[]): string {
  return [...history].reverse().find((t) => t.role === "assistant")?.content ?? "";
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
          { type: "text", text: contextPrompt(cfg, briefing, lastUserText(history), lastAssistantText(history)) },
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
