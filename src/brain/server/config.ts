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
  /** Reasoning core: plans only — never calls tools, never answers the user. May live on another endpoint. */
  thinkModel: string;
  thinkBaseUrl: string;
  thinkApiKey: string | null;
  /** Local Ollama used when a cloud endpoint (OpenRouter…) fails; null when the primary is already local. */
  localFallback: { baseUrl: string; model: string } | null;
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
    hermes: hermesFrom(env),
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

export const OLLAMA_URL = "http://127.0.0.1:11434/v1";
export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "nousresearch/hermes-4-405b";
export const isOpenRouter = (url: string) => /^https:\/\/openrouter\.ai\//.test(url);
export const isLocalUrl = (url: string) => {
  try {
    return ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

/**
 * Hermes endpoints. Zero-config paths:
 *  - nothing set → both cores on local Ollama (hermes3), free;
 *  - OPENROUTER_API_KEY set → both cores on OpenRouter (Hermes 4 405B), local Ollama as automatic fallback.
 * Every part can be overridden: HERMES_BASE_URL / HERMES_MODEL / HERMES_API_KEY for the accuracy core,
 * HERMES_THINK_BASE_URL / HERMES_THINK_MODEL / HERMES_THINK_API_KEY for the reasoning core.
 */
function hermesFrom(env: Env): HermesConfig {
  const orKey = env.OPENROUTER_API_KEY?.trim() || null;
  const trim = (u: string) => u.replace(/\/+$/, "");
  const keyFor = (url: string, explicit: string | undefined) => explicit?.trim() || (isOpenRouter(url) ? orKey : null);
  const modelFor = (url: string) => (isOpenRouter(url) ? OPENROUTER_DEFAULT_MODEL : "hermes3");
  const baseUrl = trim(isHttpsUrl(env.HERMES_BASE_URL) ? env.HERMES_BASE_URL : orKey ? OPENROUTER_URL : OLLAMA_URL);
  const model = env.HERMES_MODEL?.trim() || modelFor(baseUrl);
  const thinkBaseUrl = trim(isHttpsUrl(env.HERMES_THINK_BASE_URL) ? env.HERMES_THINK_BASE_URL : baseUrl);
  const thinkModel = env.HERMES_THINK_MODEL?.trim() || (thinkBaseUrl === baseUrl ? model : modelFor(thinkBaseUrl));
  const anyCloud = !isLocalUrl(baseUrl) || !isLocalUrl(thinkBaseUrl);
  return {
    baseUrl,
    model,
    apiKey: keyFor(baseUrl, env.HERMES_API_KEY),
    thinkBaseUrl,
    thinkModel,
    thinkApiKey: keyFor(thinkBaseUrl, env.HERMES_THINK_API_KEY ?? (thinkBaseUrl === baseUrl ? env.HERMES_API_KEY : undefined)),
    think: env.HERMES_THINK !== "off" && env.HERMES_THINK !== "0",
    localFallback: anyCloud && env.HERMES_LOCAL_FALLBACK !== "off" ? { baseUrl: OLLAMA_URL, model: env.HERMES_LOCAL_MODEL?.trim() || "hermes3" } : null,
  };
}

/** The same configuration with both cores on the local fallback model (used when the cloud is down). */
export function withLocalHermes(cfg: BrainConfig): BrainConfig {
  const fb = cfg.hermes.localFallback;
  if (!fb) return cfg;
  return { ...cfg, hermes: { ...cfg.hermes, baseUrl: fb.baseUrl, model: fb.model, apiKey: null, thinkBaseUrl: fb.baseUrl, thinkModel: fb.model, thinkApiKey: null, localFallback: null } };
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
