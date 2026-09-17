import type { AirAction } from "./gestures";

export const DEFAULT_AGENT_URL = process.env.NEXT_PUBLIC_AIR_AGENT_URL || "ws://127.0.0.1:8765";

export type AgentStatus = "disconnected" | "connecting" | "connected" | "error";

export interface AgentInfo {
  version: string;
  os: string;
  screen: { width: number; height: number };
  accessibility: boolean | null;
}

export interface AgentAck {
  id: number;
  action: string;
  ok: boolean;
  detail: string;
  os: string;
}

export type AgentOutbound = AirAction | { type: "check" } | { type: "release" } | { type: "reset" };

export class AgentError extends Error {
  code: "unreachable" | "bad-token" | "locked" | "origin" | "closed";
  constructor(code: AgentError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

type Listener = () => void;

/**
 * WebSocket client for the local JARVIS Air agent, which performs real cursor and keyboard actions.
 * Reconnects automatically after an established session drops.
 */
export class AgentClient {
  status: AgentStatus = "disconnected";
  info: AgentInfo | null = null;
  lastError: AgentError | null = null;

  private socket: WebSocket | null = null;
  private nextId = 1;
  private listeners = new Set<Listener>();
  private ackListeners = new Set<(ack: AgentAck) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wantConnected = false;
  private url = DEFAULT_AGENT_URL;
  private token = "";

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onAck(listener: (ack: AgentAck) => void): () => void {
    this.ackListeners.add(listener);
    return () => this.ackListeners.delete(listener);
  }

  private setStatus(status: AgentStatus) {
    this.status = status;
    this.listeners.forEach((l) => l());
  }

  connect(token: string, url = DEFAULT_AGENT_URL): Promise<AgentInfo> {
    this.disconnect();
    this.wantConnected = true;
    this.url = url;
    this.token = token.trim().toUpperCase();
    return this.open();
  }

  private open(): Promise<AgentInfo> {
    this.setStatus("connecting");
    return new Promise<AgentInfo>((resolve, reject) => {
      let settled = false;
      let socket: WebSocket;
      try {
        socket = new WebSocket(this.url);
      } catch {
        const err = new AgentError("unreachable", `Invalid agent address ${this.url}`);
        this.fail(err);
        return reject(err);
      }
      this.socket = socket;

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.close();
        const err = new AgentError("unreachable", "The agent did not answer. Is it running?");
        this.fail(err);
        reject(err);
      }, 5000);

      socket.onopen = () => socket.send(JSON.stringify({ type: "hello", token: this.token, client: "jarvis-air-web" }));

      socket.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.type === "welcome") {
          clearTimeout(timeout);
          this.info = msg as unknown as AgentInfo;
          this.lastError = null;
          this.setStatus("connected");
          if (!settled) {
            settled = true;
            resolve(this.info);
          }
        } else if (msg.type === "error") {
          clearTimeout(timeout);
          const code = msg.code === "locked" ? "locked" : "bad-token";
          const err = new AgentError(code, String(msg.message ?? "Pairing failed"));
          this.wantConnected = false;
          this.fail(err);
          if (!settled) {
            settled = true;
            reject(err);
          }
        } else if (msg.type === "ack") {
          this.ackListeners.forEach((l) => l(msg as unknown as AgentAck));
        }
      };

      socket.onclose = (event) => {
        clearTimeout(timeout);
        if (this.socket === socket) this.socket = null;
        if (!settled) {
          settled = true;
          const err =
            event.code === 1006
              ? new AgentError(
                  "unreachable",
                  "Could not reach the agent. Start it with `npm run agent`, and allow this site's origin if it is not localhost.",
                )
              : new AgentError("closed", event.reason || "Connection closed");
          this.fail(err);
          reject(err);
          return;
        }
        if (this.status === "error") return;
        if (this.wantConnected) {
          this.setStatus("connecting");
          this.reconnectTimer = setTimeout(() => this.open().catch(() => this.scheduleRetry()), 1500);
        } else {
          this.setStatus("disconnected");
        }
      };
    });
  }

  private scheduleRetry() {
    if (!this.wantConnected || this.lastError?.code === "bad-token" || this.lastError?.code === "locked") return;
    this.reconnectTimer = setTimeout(() => this.open().catch(() => this.scheduleRetry()), 2500);
  }

  private fail(err: AgentError) {
    this.lastError = err;
    this.setStatus("error");
  }

  /** Sends an action. Returns the message id, or null when not connected. */
  send(action: AgentOutbound): number | null {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || this.status !== "connected") return null;
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ ...action, id }));
    return id;
  }

  disconnect(): void {
    this.wantConnected = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.socket) {
      try {
        if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "release", id: 0 }));
        this.socket.close(1000, "bye");
      } catch {
        /* ignore */
      }
    }
    this.socket = null;
    this.info = null;
    if (this.status !== "disconnected") this.setStatus("disconnected");
  }
}
