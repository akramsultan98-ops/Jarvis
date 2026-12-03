/**
 * JARVIS latency — `npm run latency` (Windows: `npm.cmd run latency`).
 * Measures, with the settings in .env.local, how fast JARVIS answers:
 *   1. per model: each free model alone, with the real system prompt and tools;
 *   2. per path: the whole brain as the app runs it (router → planner if needed → tools → answer).
 * For a short chat question, a question that needs one tool, and a complex question. Reports time to first
 * token, time to the first sentence the voice can speak, and total time (median of --runs).
 * Only free (":free") models are ever called — the paid fallback is switched off for this run.
 * Never prints a key; prints no personal content (only timings, model names and tool names).
 * Results are saved in .jarvis/latency/ and the next run shows the difference.
 *
 * Options: --runs 2   --lang ar|en   --only models|path   --models a:free,b:free   --label before
 * Cost: about 12 free requests with the defaults (× --runs). OpenRouter's free limit is 50 requests a day
 * (1000 once $10 of credit was ever bought) and JARVIS shares it — run this once, not in a loop.
 * If the daily limit is hit, the script stops sending requests at once.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "./doctor.ts";
import { isFreeModel, loadConfig } from "../src/brain/server/config.ts";
import { execBody, execSystem, postChain, readStream, toOpenAITools } from "../src/brain/server/hermes.ts";
import { answer } from "../src/brain/server/router.ts";
import { MemoryStore, memoryBriefing } from "../src/brain/server/memory.ts";
import { Timeline, formatTable, summarize, type Row, type Sample, type Summary } from "../src/brain/server/latency.ts";

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const runs = Math.max(1, Math.min(5, Number(opt("runs", "1")) || 1));
const lang = opt("lang", "ar") === "en" ? "en" : "ar";
const only = opt("only", "all");
const label = opt("label", "");

const QUESTIONS = {
  ar: {
    chat: "ازيك يا جارفيس، عامل ايه النهارده؟",
    tool: "إيه المهام اللي عندي؟",
    complex: "رتبلي يومي بكرة على حسب المهام اللي عندي، وقولي أبدأ بإيه وليه",
  },
  en: {
    chat: "Hey Jarvis, how's it going today?",
    tool: "What's on my task list?",
    complex: "Plan my day tomorrow around my open tasks and tell me what to start with and why",
  },
}[lang];

const fileEnv = Object.assign({}, ...[".env", ".env.local"].filter((f) => existsSync(f)).map((f) => parseEnv(readFileSync(f, "utf8"))));
const cfg = loadConfig({ ...fileEnv, ...process.env, HERMES_PAID_FALLBACK: "off" });
const memory = new MemoryStore(cfg.dataDir);
const tools = toOpenAITools(cfg);
const TIMEOUT = 120_000;

const explicit = opt("models", "").split(",").map((m) => m.trim()).filter(Boolean);
const models = (explicit.length ? explicit : [...new Set([...cfg.hermes.models, ...cfg.hermes.thinkModels])]).filter(isFreeModel);

const short = (m: string) => m.split("/").pop()!;
const detailOf = async (res: Response) => {
  const raw = (await res.text().catch(() => "")).slice(0, 400);
  try {
    const j = JSON.parse(raw) as { error?: { message?: string; metadata?: { raw?: unknown } } };
    const why = j.error?.metadata?.raw ? String(j.error.metadata.raw) : j.error?.message;
    return (why ?? raw).replace(/\s+/g, " ").slice(0, 70);
  } catch {
    return raw.slice(0, 80);
  }
};

/** Set when OpenRouter says the account's free daily limit is used up: every later request is skipped. */
let outOfQuota = false;
const QUOTA = /free-models-per-day|daily free limit/i;
const watch = (s: Sample) => {
  if (s.note && QUOTA.test(s.note)) outOfQuota = true;
  return s;
};
const skippedSample = (): Sample => ({ firstToken: null, firstText: null, firstSpeech: null, total: null, ok: false, note: "skipped — free daily limit reached" });

/** One model alone, one request (the first step of the accuracy core). */
async function oneModel(model: string, q: string): Promise<Sample> {
  const system = execSystem(cfg, memoryBriefing(await memory.read(), 3500), q);
  const tl = new Timeline();
  try {
    const { res } = await postChain(cfg.hermes.baseUrl, cfg.hermes.apiKey, [model], execBody(cfg, system, [{ role: "user", content: q }], tools), AbortSignal.timeout(TIMEOUT));
    if (!res.ok || !res.body) return tl.end(false, `${res.status} ${await detailOf(res)}`);
    let toolCall = "";
    for await (const d of readStream(res.body)) {
      if (d.reasoning) tl.token();
      if (d.tool_calls?.length) {
        tl.token();
        toolCall ||= d.tool_calls.find((c) => c.function?.name)?.function?.name ?? "";
      }
      if (d.content) tl.text(d.content);
    }
    return tl.end(true, toolCall ? `→ ${toolCall}` : undefined);
  } catch (err) {
    return tl.end(false, (err as Error).name === "TimeoutError" ? "timeout" : (err as Error).message.slice(0, 80));
  }
}

/** The whole brain, exactly as the app calls it. Counts the model calls it makes. */
async function wholePath(q: string): Promise<Sample> {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/chat/completions")) calls++;
    return realFetch(input, init);
  }) as typeof fetch;
  const tl = new Timeline();
  let planned = false;
  const used = new Set<string>();
  let model = "";
  let done = false;
  try {
    for await (const e of answer([{ role: "user", content: q }], cfg, "hermes", AbortSignal.timeout(TIMEOUT))) {
      if (e.type === "done") done = true;
      if (e.type === "thinking") {
        tl.token();
        if (e.text.includes("[reasoning core")) planned = true;
      } else if (e.type === "tool") {
        tl.token();
        used.add(e.name);
      } else if (e.type === "ack") tl.speech(e.text);
      else if (e.type === "text") tl.text(e.text);
      else if (e.type === "done") model = e.model ?? "";
      else if (e.type === "error") return tl.end(false, e.message.slice(0, 80));
    }
    if (!done) return tl.end(false, `no answer within ${TIMEOUT / 1000}s · ${calls} call${calls === 1 ? "" : "s"}${planned ? " · planner" : ""}`);
    return tl.end(true, `${model ? short(model) : "?"} · ${calls} call${calls === 1 ? "" : "s"}${planned ? " · planner" : ""}${used.size ? ` · ${[...used].join("+")}` : ""}`);
  } catch (err) {
    return tl.end(false, (err as Error).message.slice(0, 80));
  } finally {
    globalThis.fetch = realFetch;
  }
}

if (!cfg.hermes.apiKey && !/127\.0\.0\.1|localhost/.test(cfg.hermes.baseUrl)) {
  console.log("No OPENROUTER_API_KEY in .env.local — nothing to measure.");
  process.exit(1);
}

console.log(`\nJARVIS latency — ${runs} run(s) each, questions in ${lang === "ar" ? "Arabic" : "English"}, free models only\n`);
const rows: Row[] = [];
const kinds = Object.entries(QUESTIONS) as Array<[string, string]>;
if (only !== "path") {
  for (const m of models) {
    for (const [kind, q] of kinds) {
      const row: Row = { subject: `model ${short(m)}`, question: kind, samples: [] };
      for (let i = 0; i < runs; i++) row.samples.push(outOfQuota ? skippedSample() : watch(await oneModel(m, q)));
      rows.push(row);
      process.stdout.write(".");
    }
  }
}
if (only !== "models") {
  for (const [kind, q] of kinds) {
    const row: Row = { subject: "path JARVIS (as the app runs)", question: kind, samples: [] };
    for (let i = 0; i < runs; i++) row.samples.push(outOfQuota ? skippedSample() : watch(await wholePath(q)));
    rows.push(row);
    process.stdout.write(".");
  }
}
const summary = rows.map(summarize);

const dir = path.join(cfg.dataDir, "latency");
mkdirSync(dir, { recursive: true });
const previousFile = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().pop();
const previous: Summary[] = previousFile ? ((JSON.parse(readFileSync(path.join(dir, previousFile), "utf8")) as { summary: Summary[] }).summary ?? []) : [];
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(path.join(dir, `${stamp}${label ? `-${label.replace(/[^\w-]/g, "")}` : ""}.json`), JSON.stringify({ at: new Date().toISOString(), lang, runs, summary }, null, 2));

console.log(`\n\n${formatTable(summary, previous)}\n`);
console.log("1st token = first sign of life (reasoning, tool call or text) · 1st speech = when the voice can start · total = answer complete");
if (previousFile) console.log(`(±) = difference from the previous run (${previousFile})`);
if (outOfQuota) console.log("⚠ OpenRouter's free daily limit is used up — the rest was skipped. It resets at 00:00 UTC (2 am Cairo).");
console.log(`Saved in ${path.relative(process.cwd(), dir)}\n`);
