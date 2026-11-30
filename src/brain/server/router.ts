import type { BrainConfig } from "./config.ts";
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
 *    the same question is answered by Hermes, with a notice — the user is never left without an answer.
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
  hermesUp: (cfg: BrainConfig) => Promise<boolean>;
}

const defaultDeps: BrainDeps = { claude: think, hermes: thinkHermes, demo: demoThink, hermesUp: async (cfg) => (await hermesStatus(cfg)).up };

export async function* answer(history: ChatTurn[], cfg: BrainConfig, requested: BrainRequest, signal?: AbortSignal, deps: BrainDeps = defaultDeps): AsyncGenerator<BrainEvent> {
  const up = await deps.hermesUp(cfg);
  const brain = pickBrain(cfg, requested, up);
  if (requested !== "auto" && brain !== requested) {
    yield { type: "notice", text: requested === "claude" ? "Claude has no API key on the server — answering with Hermes." : "Hermes is not running — answering with Claude." };
  }
  if (brain === "demo") return yield* deps.demo(history, cfg);
  if (brain === "hermes") return yield* deps.hermes(history, cfg, signal);

  let said = false;
  for await (const e of deps.claude(history, cfg, signal)) {
    if (e.type === "text" || e.type === "tool") said = true;
    if (e.type === "error" && !said && up && !signal?.aborted) {
      yield { type: "notice", text: `Claude unavailable (${e.message}) — switching to Hermes.` };
      return yield* deps.hermes(history, cfg, signal);
    }
    yield e;
  }
}
