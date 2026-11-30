/**
 * JARVIS accuracy evals — `npm run eval:brain -- --brain claude|hermes`.
 * Claude needs ANTHROPIC_API_KEY (every case is a real, billed call); Hermes needs Ollama running (free).
 * Run both and compare the scores to decide which brain to trust for what.
 * Options: --brain <claude|hermes>  --no-think (Hermes without its reasoning core)  --only <id>  --repeat <n>  --effort <low|…|max>
 * Each case gets a fresh temporary memory, so evals never touch your real .jarvis data.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/brain/server/config.ts";
import { MemoryStore, type MemoryKind } from "../src/brain/server/memory.ts";
import { think } from "../src/brain/server/brain.ts";
import { hermesStatus, thinkHermes } from "../src/brain/server/hermes.ts";
import type { ChatTurn } from "../src/brain/types.ts";

interface Case {
  id: string;
  memory?: Array<{ kind: MemoryKind; text: string }>;
  turns: string[];
  mustMatch?: string[];
  mustNotMatch?: string[];
  expectConnectors?: string[];
  expectMemory?: string[];
  maxChars?: number;
}

const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const brain = opt("--brain") === "claude" ? "claude" : "hermes";
if (brain === "claude" && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  console.error("Set ANTHROPIC_API_KEY to evaluate Claude (real, billed calls), or run with --brain hermes.");
  process.exit(2);
}
if (brain === "hermes" && !(await hermesStatus(loadConfig(process.env))).modelReady) {
  console.error(`Hermes is not ready. Start Ollama and run: ollama pull ${loadConfig(process.env).hermes.model}`);
  process.exit(2);
}
console.log(`Evaluating the ${brain} brain${brain === "hermes" ? (args.includes("--no-think") ? " (accuracy core only)" : " (reasoning core + accuracy core)") : ""}\n`);
const file = path.resolve("evals/brain-cases.json");
const cases = (JSON.parse(readFileSync(file, "utf8")) as { cases: Case[] }).cases.filter((c) => !opt("--only") || c.id === opt("--only"));
const repeat = Number(opt("--repeat") ?? 1);

let passed = 0;
let total = 0;
for (const c of cases) {
  for (let r = 0; r < repeat; r++) {
    total++;
    const dataDir = mkdtempSync(path.join(tmpdir(), "jarvis-eval-"));
    const cfg = loadConfig({ ...process.env, JARVIS_DATA_DIR: dataDir, JARVIS_WEB: "0", JARVIS_KNOWLEDGE_DIR: "", JARVIS_HTTP_CONNECTORS: "", JARVIS_MCP_SERVERS: "", ...(opt("--effort") ? { JARVIS_EFFORT: opt("--effort") } : {}), ...(args.includes("--no-think") ? { HERMES_THINK: "off" } : {}) });
    const memory = new MemoryStore(dataDir);
    for (const m of c.memory ?? []) await memory.remember(m.kind, m.text, [], "user");
    const history: ChatTurn[] = [];
    const connectors = new Set<string>();
    let answer = "";
    let error = "";
    const t0 = Date.now();
    for (const turn of c.turns) {
      history.push({ role: "user", content: turn });
      answer = "";
      for await (const e of brain === "hermes" ? thinkHermes(history, cfg) : think(history, cfg)) {
        if (e.type === "text") answer += e.text;
        if (e.type === "tool" && e.status === "done") connectors.add(e.connector);
        if (e.type === "error") error = e.message;
      }
      history.push({ role: "assistant", content: answer });
    }
    const fails: string[] = [];
    if (error) fails.push(`error: ${error}`);
    for (const re of c.mustMatch ?? []) if (!new RegExp(re, "im").test(answer)) fails.push(`missing /${re}/`);
    for (const re of c.mustNotMatch ?? []) if (new RegExp(re, "im").test(answer)) fails.push(`forbidden /${re}/`);
    for (const k of c.expectConnectors ?? []) if (!connectors.has(k)) fails.push(`did not use ${k}`);
    if (c.expectMemory?.length) {
      const saved = (await memory.read()).items.map((i) => i.text).join("\n");
      for (const s of c.expectMemory) if (!saved.toLowerCase().includes(s.toLowerCase())) fails.push(`memory lacks "${s}"`);
    }
    if (c.maxChars && answer.length > c.maxChars) fails.push(`too long (${answer.length} > ${c.maxChars})`);
    const ok = fails.length === 0;
    if (ok) passed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${c.id}${repeat > 1 ? ` #${r + 1}` : ""}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    if (!ok) console.log(`      ${fails.join("; ")}\n      answer: ${answer.replace(/\s+/g, " ").slice(0, 300)}`);
  }
}
console.log(`\n[${brain}] ${passed}/${total} passed (${Math.round((passed / Math.max(1, total)) * 100)}%)`);
process.exit(passed === total ? 0 : 1);
