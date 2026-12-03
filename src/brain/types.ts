/** Wire protocol between the JARVIS brain (server) and the neural-core UI (browser). */

export type Stage = "capture" | "classify" | "route" | "process" | "respond" | "gate";

export type CoreState = "idle" | "listening" | "thinking" | "speaking";

/** Which brain answered: Claude (most accurate), Hermes (free, local) or the scripted demo. */
export type BrainKind = "claude" | "hermes" | "demo";

export type BrainEvent =
  | { type: "stage"; stage: Stage }
  | { type: "thinking"; text: string }
  | { type: "tool"; id: string; name: string; connector: string; status: "start" | "done" | "error"; summary?: string }
  | { type: "text"; text: string }
  /** A short spoken acknowledgement while tools run ("تمام، ثانية أشوف…"). Spoken and captioned, not part of the answer. */
  | { type: "ack"; text: string }
  | { type: "action"; kind: "open"; url: string; label: string }
  | { type: "notice"; text: string }
  | { type: "done"; stopReason: string; model?: string; servedBy?: string; brain?: BrainKind; mode: "live" | "demo" }
  | { type: "error"; message: string };

/** What the browser sends: plain-text history. Tool traffic of earlier turns stays on the server side. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ConnectorInfo {
  id: string;
  label: string;
  kind: "memory" | "tasks" | "knowledge" | "web" | "http" | "mcp" | "module";
  status: "online" | "offline" | "needs-setup";
  detail: string;
}

export interface BrainStatus {
  mode: "live" | "demo";
  model: string;
  /** The brain used when the user picks "Auto". */
  defaultBrain: BrainKind;
  brains: {
    claude: { available: boolean; model: string };
    hermes: { available: boolean; reachable: boolean; model: string; endpoint: string; local: boolean; thinkModel: string; thinkReady: boolean; thinking: boolean;
      /** "OpenRouter" when the cores run in the cloud; credits = remaining key limit when the key has one. */
      cloud: string | null; credits: number | null; localFallback: { model: string; ready: boolean } | null };
  };
  effort: string;
  connectors: ConnectorInfo[];
  memory: { facts: number; corrections: number; tasks: number; feedback: number };
  storage: "persistent" | "ephemeral";
  user: { name: string | null; nameAr: string | null };
  protected: boolean;
}
