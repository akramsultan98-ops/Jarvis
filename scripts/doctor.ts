/**
 * JARVIS doctor — `npm run doctor` (Windows: `npm.cmd run doctor`).
 * Checks every feature against the real services with the settings in .env.local and prints what works,
 * what is optional and not set, and how to fix what fails. Never prints a key or any personal content.
 * Cost: one tiny request to the first free model (counts as 1 of the free daily requests).
 */
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { loadConfig, isOpenRouter, type BrainConfig } from "../src/brain/server/config.ts";
import { hermesStatus, postChain } from "../src/brain/server/hermes.ts";
import { MemoryStore } from "../src/brain/server/memory.ts";
import { Outlook } from "../src/brain/server/connectors/outlook.ts";
import { N8n } from "../src/brain/server/connectors/n8n.ts";
import { GitHub } from "../src/brain/server/connectors/github.ts";
import { Notion } from "../src/brain/server/connectors/notion.ts";
import { loadMeetings } from "../src/brain/server/connectors/meetings.ts";
import { loadKnowledge } from "../src/brain/server/knowledge.ts";

/** Minimal .env parser (KEY=value, # comments, optional quotes). */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

type Result = { name: string; state: "ok" | "fail" | "off"; detail: string };

async function check(name: string, run: () => Promise<string>, hint: string): Promise<Result> {
  try {
    return { name, state: "ok", detail: await run() };
  } catch (err) {
    return { name, state: "fail", detail: `${(err as Error).message.slice(0, 160)} → ${hint}` };
  }
}

export async function diagnose(cfg: BrainConfig): Promise<Result[]> {
  const r: Result[] = [];
  const off = (name: string, detail: string) => r.push({ name, state: "off", detail });

  // brain
  const h = await hermesStatus(cfg);
  if (!h.up) r.push({ name: "Brain", state: "fail", detail: isOpenRouter(cfg.hermes.baseUrl) ? "OpenRouter refused the key → new key at openrouter.ai/keys into OPENROUTER_API_KEY" : "Ollama not running → install Ollama and `ollama pull hermes3`, or set OPENROUTER_API_KEY" });
  else
    r.push(
      await check(
        "Brain",
        async () => {
          const { res, model, skipped } = await postChain(cfg.hermes.baseUrl, cfg.hermes.apiKey, cfg.hermes.models, { max_tokens: 5, messages: [{ role: "user", content: "say ok" }] });
          if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 120)}`);
          return `${model} answered${skipped.length ? ` (skipped: ${skipped.join(", ")})` : ""}`;
        },
        "check the key and openrouter.ai/settings/privacy (allow free endpoints)",
      ),
    );
  if (cfg.live) r.push({ name: "Claude (optional)", state: "ok", detail: "key set — used only when chosen" });
  else off("Claude (optional)", "not set (not needed)");

  r.push(
    await check(
      "Memory",
      async () => {
        const doc = await new MemoryStore(cfg.dataDir).read();
        await fs.mkdir(cfg.dataDir, { recursive: true });
        await fs.access(cfg.dataDir, (await import("node:fs")).constants.W_OK);
        return `${doc.items.length} memories, ${doc.tasks.filter((t) => !t.done).length} open tasks (${cfg.dataDir})`;
      },
      "make sure the folder is writable",
    ),
  );
  if (cfg.userName) r.push({ name: "Your name", state: "ok", detail: `${cfg.userName}${cfg.userNameAr ? ` / ${cfg.userNameAr}` : ""}` });
  else off("Your name", "set JARVIS_USER_NAME and JARVIS_USER_NAME_AR");

  // work connectors
  if (cfg.outlook) {
    const ol = new Outlook(cfg.outlook.url, cfg.outlook.secret);
    r.push(await check("Outlook mail", async () => `${(await ol.inbox({ limit: 5, days: 3 })).length} unread in 3 days`, "see the message; in n8n reconnect the Outlook credential"));
    r.push(await check("Outlook calendar", async () => `${(await ol.calendar(24)).length} meetings in 24h`, "add Calendars.Read to the Azure app, then Reconnect in n8n"));
  } else off("Outlook", "set N8N_OUTLOOK_URL + N8N_WEBHOOK_SECRET");
  if (cfg.n8n) {
    const n = new N8n(cfg.n8n.baseUrl, cfg.n8n.apiKey);
    r.push(await check("n8n", async () => `${(await n.workflows()).length} workflows`, "new key: n8n › Settings › n8n API, into N8N_API_KEY"));
  } else off("n8n (optional)", "set N8N_BASE_URL + N8N_API_KEY");
  if (cfg.githubToken) r.push(await check("GitHub", async () => `signed in as ${await new GitHub(cfg.githubToken!).me()}`, "new fine-grained read-only token into GITHUB_TOKEN"));
  else off("GitHub (optional)", "set GITHUB_TOKEN");
  if (cfg.notionToken) r.push(await check("Notion", async () => `${(await new Notion(cfg.notionToken!).search("", 5)).length} shared pages/databases`, "check NOTION_TOKEN and share pages with the integration"));
  else off("Notion (optional)", "set NOTION_TOKEN");
  if (cfg.meetingsDir) r.push(await check("Meetings (Cicada)", async () => `${(await loadMeetings(cfg.meetingsDir!)).length} meetings in ${cfg.meetingsDir}`, "Cicada › Settings › General › Save to folder must point to this folder"));
  else off("Meetings (Cicada)", "set JARVIS_MEETINGS_DIR to Cicada's Save-to-folder");
  if (cfg.knowledgeDir) r.push(await check("Knowledge folder", async () => `${(await loadKnowledge(cfg.knowledgeDir!)).files} documents`, "check JARVIS_KNOWLEDGE_DIR"));
  else off("Knowledge folder (optional)", "set JARVIS_KNOWLEDGE_DIR to a folder of notes");
  return r;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join("scripts", "doctor.ts"));
if (isMain) {
  const fileEnv = Object.assign({}, ...[".env", ".env.local"].filter((f) => existsSync(f)).map((f) => parseEnv(readFileSync(f, "utf8"))));
  const cfg = loadConfig({ ...fileEnv, ...process.env });
  const results = await diagnose(cfg);
  const icon = { ok: "✅", fail: "❌", off: "➖" } as const;
  console.log("\nJARVIS doctor\n");
  for (const x of results) console.log(`${icon[x.state]}  ${x.name.padEnd(28)} ${x.detail}`);
  const fails = results.filter((x) => x.state === "fail").length;
  console.log(`\n${fails ? `${fails} problem(s) to fix.` : "Everything that is configured works."}  (➖ = optional, not set)\n`);
  process.exit(fails ? 1 : 0);
}
