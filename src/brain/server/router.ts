import { withLocalHermes, type BrainConfig } from "./config.ts";
import type { BrainEvent, BrainKind, ChatTurn } from "../types.ts";
import { think } from "./brain.ts";
import { hermesStatus, thinkHermes } from "./hermes.ts";
import { demoThink } from "./demo.ts";

/**
 * Chooses the brain for a request and fails over:
 *  - "claude" (most accurate) when Anthropic credentials exist, "hermes" (free, local) when Ollama serves it;
 *  - "auto" follows JARVIS_PROVIDER (default: Hermes — free and local); provider "auto" means Claude first,
 *    then Hermes; with no brain reachable the scripted demo answers;
 *  - if Claude fails before saying anything (rejected key, network down, rate limit) and Hermes is up,
 *    the same question is answered by Hermes, with a notice — the user is never left without an answer;
 *  - likewise, when Hermes runs in the cloud (OpenRouter) and fails or is out of credit, local Ollama
 *    Hermes takes over.
 */

export type BrainRequest = "auto" | "claude" | "hermes";

export function pickBrain(cfg: BrainConfig, requested: BrainRequest, hermesUp: boolean): BrainKind {
  const want = requested === "auto" ? cfg.provider : requested;
  if (want === "hermes") return hermesUp ? "hermes" : cfg.live ? "claude" : "demo";
  if (want === "claude") return cfg.live ? "claude" : hermesUp ? "hermes" : "demo";
  return cfg.live ? "claude" : hermesUp ? "hermes" : "demo";
}

export interface BrainDeps {
  claude: typeof think;
  hermes: typeof thinkHermes;
  demo: typeof demoThink;
  /** primary = the configured Hermes endpoint; local = the Ollama fallback (only when the primary is in the cloud). */
  hermesUp: (cfg: BrainConfig) => Promise<{ primary: boolean; local: boolean }>;
}

const defaultDeps: BrainDeps = {
  claude: think,
  hermes: thinkHermes,
  demo: demoThink,
  hermesUp: async (cfg) => {
    const h = await hermesStatus(cfg);
    return { primary: h.up, local: h.localReady };
  },
};

/** Runs a brain; if it fails before saying anything and a backup exists, the backup answers instead. */
async function* withFailover(run: AsyncGenerator<BrainEvent>, backup: (() => AsyncGenerator<BrainEvent>) | null, label: string, signal?: AbortSignal): AsyncGenerator<BrainEvent> {
  let said = false;
  for await (const e of run) {
    if (e.type === "text" || e.type === "tool") said = true;
    if (e.type === "error" && !said && backup && !signal?.aborted) {
      yield { type: "notice", text: `${label} (${e.message})` };
      return yield* backup();
    }
    yield e;
  }
}

export async function* answer(history: ChatTurn[], cfg: BrainConfig, requested: BrainRequest, signal?: AbortSignal, deps: BrainDeps = defaultDeps): AsyncGenerator<BrainEvent> {
  const health = await deps.hermesUp(cfg);
  const up = health.primary || health.local;
  const brain = pickBrain(cfg, requested, up);
  if (requested !== "auto" && brain !== requested) {
    yield { type: "notice", text: requested === "claude" ? "Claude has no API key on the server — answering with Hermes." : "Hermes is not running — answering with Claude." };
  }
  if (brain === "demo") return yield* deps.demo(history, cfg);
  const local = withLocalHermes(cfg);
  const localRun = health.local && local !== cfg ? () => deps.hermes(history, local, signal) : null;
  if (brain === "hermes") {
    if (!health.primary && localRun) {
      yield { type: "notice", text: "Cloud Hermes is unreachable — answering with local Hermes." };
      return yield* localRun();
    }
    return yield* withFailover(deps.hermes(history, cfg, signal), localRun, "Cloud Hermes failed — switching to local Hermes", signal);
  }
  const hermesRun = health.primary ? () => withFailover(deps.hermes(history, cfg, signal), localRun, "Cloud Hermes failed — switching to local Hermes", signal) : localRun;
  yield* withFailover(deps.claude(history, cfg, signal), hermesRun, "Claude unavailable — switching to Hermes", signal);
}
