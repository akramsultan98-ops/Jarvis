import path from "node:path";
import { timingSafeEqual } from "node:crypto";

/**
 * Runtime configuration, read from the environment on every request so a restart is never needed to rotate
 * a key. Nothing here is sent to the browser except what `publicStatus()` deliberately exposes.
 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface HttpConnector {
  id: string;
  label: string;
  baseUrl: string;
  token?: string;
  description?: string;
}

export interface McpServer {
  name: string;
  url: string;
  authorization_token?: string;
}

export type BrainId = "claude" | "hermes";

export interface HermesConfig {
  /** OpenAI-compatible endpoint: Ollama (default, local & free), LM Studio, OpenRouter, Nous API… */
  baseUrl: string;
  /** Accuracy core: executes — calls tools, checks facts, writes the answer. */
  model: string;
  /** Reasoning core: plans only — never calls tools, never answers the user. */
  thinkModel: string;
  /** Run the reasoning core before the accuracy core (HERMES_THINK=off to skip it). */
  think: boolean;
  apiKey: string | null;
}

export interface BrainConfig {
  /** Claude credentials are configured. */
  live: boolean;
  /** Which brain answers when the user has not picked one (default hermes; auto = Claude if configured, else Hermes). */
  provider: "auto" | BrainId;
  hermes: HermesConfig;
  model: string;
  effort: Effort;
  dataDir: string;
  ephemeralStorage: boolean;
  knowledgeDir: string | null;
  web: boolean;
  httpConnectors: HttpConnector[];
  mcpServers: McpServer[];
  accessToken: string | null;
  allowPublic: boolean;
  userName: string | null;
  timezone: string;
}

type Env = Record<string, string | undefined>;

function parseJsonArray<T>(raw: string | undefined, name: string, valid: (x: unknown) => x is T): T[] {
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    return parsed.filter(valid);
  } catch (err) {
    console.warn(`[jarvis] ignoring ${name}: ${(err as Error).message}`);
    return [];
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const isHttpsUrl = (u: unknown): u is string => {
  if (typeof u !== "string") return false;
  try {
    const p = new URL(u);
    return p.protocol === "https:" || (p.protocol === "http:" && ["localhost", "127.0.0.1"].includes(p.hostname));
  } catch {
    return false;
  }
};

export function loadConfig(env: Env = process.env): BrainConfig {
  const onVercel = Boolean(env.VERCEL);
  const dataDir = env.JARVIS_DATA_DIR ? path.resolve(env.JARVIS_DATA_DIR) : onVercel ? "/tmp/jarvis" : path.resolve(".jarvis");
  const effort = (EFFORTS as readonly string[]).includes(env.JARVIS_EFFORT ?? "") ? (env.JARVIS_EFFORT as Effort) : "medium";
  return {
    live: Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN),
    provider: env.JARVIS_PROVIDER === "claude" || env.JARVIS_PROVIDER === "auto" ? env.JARVIS_PROVIDER : "hermes",
    hermes: {
      baseUrl: (isHttpsUrl(env.HERMES_BASE_URL) ? env.HERMES_BASE_URL : "http://127.0.0.1:11434/v1").replace(/\/+$/, ""),
      model: env.HERMES_MODEL?.trim() || "hermes3",
      thinkModel: env.HERMES_THINK_MODEL?.trim() || env.HERMES_MODEL?.trim() || "hermes3",
      think: env.HERMES_THINK !== "off" && env.HERMES_THINK !== "0",
      apiKey: env.HERMES_API_KEY?.trim() || null,
    },
    model: env.JARVIS_MODEL?.trim() || "claude-opus-5-5",
    effort,
    dataDir,
    ephemeralStorage: onVercel && !env.JARVIS_DATA_DIR,
    knowledgeDir: env.JARVIS_KNOWLEDGE_DIR ? path.resolve(env.JARVIS_KNOWLEDGE_DIR) : null,
    web: env.JARVIS_WEB !== "0",
    httpConnectors: parseJsonArray<HttpConnector>(
      env.JARVIS_HTTP_CONNECTORS,
      "JARVIS_HTTP_CONNECTORS",
      (x): x is HttpConnector =>
        isRecord(x) && typeof x.id === "string" && /^[a-z0-9_-]{2,32}$/.test(x.id) && typeof x.label === "string" && isHttpsUrl(x.baseUrl),
    ),
    mcpServers: parseJsonArray<McpServer>(
      env.JARVIS_MCP_SERVERS,
      "JARVIS_MCP_SERVERS",
      (x): x is McpServer => isRecord(x) && typeof x.name === "string" && /^[a-zA-Z0-9_-]{2,64}$/.test(x.name) && isHttpsUrl(x.url),
    ),
    accessToken: env.JARVIS_ACCESS_TOKEN?.trim() || null,
    allowPublic: env.JARVIS_ALLOW_PUBLIC === "1",
    userName: env.JARVIS_USER_NAME?.trim() || null,
    timezone: env.JARVIS_TIMEZONE?.trim() || "Africa/Cairo",
  };
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Who may talk to the brain. It can read your memory and spend your API credits, so:
 *  - with JARVIS_ACCESS_TOKEN set, every request must carry it (header `x-jarvis-key`), compared in constant time;
 *  - without it, only requests addressed to localhost are served (a deployed copy refuses everyone)
 *    unless JARVIS_ALLOW_PUBLIC=1 says otherwise.
 */
export function checkAccess(cfg: BrainConfig, headers: Headers): { ok: true } | { ok: false; status: 401 | 403; reason: string } {
  if (cfg.accessToken) {
    const given = headers.get("x-jarvis-key") ?? "";
    const a = Buffer.from(given);
    const b = Buffer.from(cfg.accessToken);
    if (a.length === b.length && timingSafeEqual(a, b)) return { ok: true };
    return { ok: false, status: 401, reason: "Access key required." };
  }
  if (cfg.allowPublic) return { ok: true };
  const host = (headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (LOCAL_HOSTS.has(host)) return { ok: true };
  return { ok: false, status: 403, reason: "This JARVIS is not configured for remote access. Set JARVIS_ACCESS_TOKEN on the server." };
}
