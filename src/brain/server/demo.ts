import type { BrainConfig } from "./config.ts";
import type { BrainEvent, ChatTurn } from "../types.ts";
import { MemoryStore } from "./memory.ts";
import { runTool } from "./tools.ts";

/**
 * Demo brain — runs when no Anthropic credentials are configured. It understands a handful of intents with
 * plain pattern matching and uses the REAL local tools (memory, tasks, status), so the whole neural core —
 * voice, pipeline, connector pulses — can be tried end to end. It says plainly that it is in demo mode.
 */

export type Intent =
  | { kind: "greet" }
  | { kind: "time" }
  | { kind: "remember"; text: string }
  | { kind: "recall"; query: string }
  | { kind: "addTask"; text: string }
  | { kind: "listTasks" }
  | { kind: "status" }
  | { kind: "unknown" };

export function classify(text: string): Intent {
  const t = text.trim().replace(/^(hey|hi|ok|okay)?\s*,?\s*jarvis[,.!\s]*/i, "").trim();
  const l = t.toLowerCase();
  let m: RegExpMatchArray | null;
  if (/^(hi|hello|hey|good (morning|afternoon|evening)|yo)\b/.test(l) || l === "") return { kind: "greet" };
  if (/\b(what time|what's the time|what day|today's date|what is the date)\b/.test(l)) return { kind: "time" };
  if ((m = t.match(/^(?:please\s+)?remember(?: that)?\s+(.+)/i))) return { kind: "remember", text: m[1] };
  if ((m = t.match(/^(?:please\s+)?(?:add (?:a )?task|remind me to|add to my (?:list|tasks))[:\s]+(.+)/i))) return { kind: "addTask", text: m[1] };
  if (/\b(my tasks|task list|to-?do|what do i have to do)\b/.test(l)) return { kind: "listTasks" };
  if (/\b(status|systems?|connectors?|what are you connected|diagnostic)/.test(l)) return { kind: "status" };
  if ((m = t.match(/(?:what do you know about|do you remember|recall|who is|what is my)\s+(.+?)\??$/i))) return { kind: "recall", query: m[1] };
  return { kind: "unknown" };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function* say(text: string): AsyncGenerator<BrainEvent> {
  yield { type: "stage", stage: "respond" };
  for (const word of text.split(/(?<=\s)/)) {
    yield { type: "text", text: word };
    await pause(18);
  }
}

export async function* demoThink(history: ChatTurn[], cfg: BrainConfig, opts: { fast?: boolean } = {}): AsyncGenerator<BrainEvent> {
  const last = [...history].reverse().find((t) => t.role === "user")?.content ?? "";
  const memory = new MemoryStore(cfg.dataDir);
  const ctx = { cfg, memory, emitAction: () => undefined };
  const wait = (ms: number) => (opts.fast ? Promise.resolve() : pause(ms));
  const intent = classify(last);

  yield { type: "stage", stage: "classify" };
  yield { type: "thinking", text: `Demo core: intent "${intent.kind}".` };
  await wait(350);

  async function* tool(name: string, input: unknown, connector: string): AsyncGenerator<BrainEvent, string> {
    const id = `demo_${Math.random().toString(36).slice(2, 8)}`;
    yield { type: "stage", stage: "route" };
    yield { type: "tool", id, name, connector, status: "start" };
    await wait(300);
    yield { type: "stage", stage: "process" };
    const r = await runTool(name, input, ctx);
    await wait(250);
    yield { type: "tool", id, name, connector, status: "done", summary: r.summary };
    return r.content;
  }

  let reply: string;
  switch (intent.kind) {
    case "greet":
      reply = `Hello${cfg.userName ? `, ${cfg.userName}` : ""}. Neural core online in demo mode. I can remember things, keep your task list and report system status. Connect OpenRouter or start Hermes in Ollama and I'll think for real.`;
      break;
    case "time": {
      const now = new Date().toLocaleString("en-GB", { timeZone: cfg.timezone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
      reply = `It's ${now}.`;
      break;
    }
    case "remember":
      yield* tool("memory_save", { kind: "fact", text: intent.text }, "memory");
      reply = "Noted. I'll remember that.";
      break;
    case "recall": {
      const out = JSON.parse(yield* tool("memory_search", { query: intent.query }, "memory")) as { results: Array<{ text: string }> };
      reply = out.results.length ? `From memory: ${out.results.slice(0, 3).map((r) => r.text).join(". ")}.` : `I have nothing in memory about ${intent.query} yet.`;
      break;
    }
    case "addTask":
      yield* tool("tasks", { action: "add", text: intent.text }, "tasks");
      reply = `Added to your tasks: ${intent.text}.`;
      break;
    case "listTasks": {
      const out = JSON.parse(yield* tool("tasks", { action: "list" }, "tasks")) as { tasks: Array<{ text: string }> };
      reply = out.tasks.length ? `You have ${out.tasks.length} open: ${out.tasks.slice(0, 5).map((t) => t.text).join("; ")}.` : "Your task list is clear.";
      break;
    }
    case "status": {
      const out = JSON.parse(yield* tool("system_status", {}, "core")) as { connectors: Array<{ id: string; status: string }>; memory: { items: number; openTasks: number } };
      const online = out.connectors.filter((c) => c.status === "online").map((c) => c.id);
      reply = `Demo mode. Online: ${online.join(", ")}. ${out.memory.items} memories, ${out.memory.openTasks} open tasks. Everything else is waiting for setup.`;
      break;
    }
    default:
      reply = "I'm running in demo mode, so I can only remember facts, manage tasks and report status. My brain is not connected: put a working OPENROUTER_API_KEY in .env.local, or start Hermes in Ollama, then restart me.";
  }
  yield* say(reply);
  yield { type: "done", stopReason: "end_turn", brain: "demo", mode: "demo" };
}
