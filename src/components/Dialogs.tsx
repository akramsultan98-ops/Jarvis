"use client";

import { useEffect, useRef, useState } from "react";
import type { AgentClient, AgentStatus } from "@/lib/agentClient";
import { DEFAULT_AGENT_URL } from "@/lib/agentClient";
import { floatingPreviewSupported } from "@/lib/floatingPreview";

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function ShortcutsDialog({ onClose, isMac }: { onClose: () => void; isMac: boolean }) {
  const mod = isMac ? "⌃⌥⌘" : "Ctrl+Alt+";
  const keys: Array<[string, string]> = [
    [`${mod}P`, "Pause / resume gesture control"],
    [`${mod}C`, "Start / stop camera"],
    [`${mod}M`, "Switch Practice ↔ computer control"],
    [`${mod}F`, "Floating preview"],
    [`${mod}K`, "Calibrate"],
    [`${mod}R`, "Reset tracking session (keeps settings)"],
    [`${mod}←  /  ${mod}→`, "Desktop left / right"],
    [`${mod}↑`, "Show windows"],
    [`${mod}↓`, "Return"],
    ["Esc", "Close dialogs"],
  ];
  const gestures: Array<[string, string]> = [
    ["☝️ Point", "Aim the cursor with your index finger"],
    ["✊ Close hand", "Click (or return from windows)"],
    ["🤏 Pinch", "Press and drag; open fingers to drop"],
    ["👍 / 👎 Thumb", "Scroll up / down — tuck thumb to stop"],
    ["🖐️ Palm ← / →", "Swipe to switch desktops; swipe back to return"],
    ["🖐️ Palm in top zone 1s", "Show all windows"],
  ];
  return (
    <Modal title="Shortcuts" onClose={onClose}>
      <h3 className="modal-sub">Keyboard</h3>
      <dl className="kv">
        {keys.map(([k, v]) => (
          <div key={k}>
            <dt>
              <kbd>{k}</kbd>
            </dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <h3 className="modal-sub">Gestures</h3>
      <dl className="kv">
        {gestures.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}

type PermState = "granted" | "denied" | "prompt" | "unknown";

export function PermissionsDialog({
  onClose,
  onRequestCamera,
  agentStatus,
  agentAccessibility,
  agentOs,
  platformOs,
}: {
  onClose: () => void;
  onRequestCamera: () => void;
  agentStatus: AgentStatus;
  agentAccessibility: boolean | null | undefined;
  agentOs: string | undefined;
  platformOs: string;
}) {
  const [camera, setCamera] = useState<PermState>("unknown");
  useEffect(() => {
    let status: PermissionStatus | null = null;
    navigator.permissions
      ?.query({ name: "camera" as PermissionName })
      .then((s) => {
        status = s;
        setCamera(s.state as PermState);
        s.onchange = () => setCamera(s.state as PermState);
      })
      .catch(() => setCamera("unknown"));
    return () => {
      if (status) status.onchange = null;
    };
  }, []);

  const secure = typeof window !== "undefined" && window.isSecureContext;
  const pip = floatingPreviewSupported();
  const Row = ({ ok, label, detail, action }: { ok: boolean | null; label: string; detail: string; action?: React.ReactNode }) => (
    <div className="perm-row">
      <span className={`perm-dot ${ok === true ? "ok" : ok === false ? "bad" : "warn"}`} aria-hidden />
      <div className="perm-text">
        <strong>{label}</strong>
        <span>{detail}</span>
      </div>
      {action}
    </div>
  );

  return (
    <Modal title="Permissions" onClose={onClose}>
      <Row ok={secure} label="Secure connection" detail={secure ? "HTTPS / localhost — camera allowed" : "Open over https:// to use the camera"} />
      <Row
        ok={camera === "granted" ? true : camera === "denied" ? false : null}
        label="Camera"
        detail={
          camera === "granted"
            ? "Allowed. Video is processed on this device and never uploaded."
            : camera === "denied"
              ? "Blocked. Click the camera icon in the address bar → Allow, then reload."
              : "Not decided yet — you will be asked when the camera starts."
        }
        action={
          camera !== "granted" && (
            <button className="pill-btn" onClick={onRequestCamera}>
              Request
            </button>
          )
        }
      />
      <Row ok={pip ? true : null} label="Floating preview" detail={pip ? "Supported in this browser" : "Not supported here (use Chrome or Edge)"} />
      <Row
        ok={agentStatus === "connected" ? true : agentStatus === "error" ? false : null}
        label="Computer control agent"
        detail={
          agentStatus === "connected"
            ? `Connected · ${agentOs ?? ""}`
            : agentStatus === "connecting"
              ? "Connecting…"
              : "Not connected — only needed to move the real cursor"
        }
      />
      {agentStatus === "connected" && agentOs === "macOS" && (
        <Row
          ok={agentAccessibility ?? null}
          label="macOS Accessibility"
          detail={
            agentAccessibility
              ? "Granted — clicks and shortcuts will be delivered"
              : "Grant it: System Settings → Privacy & Security → Accessibility → enable the terminal running the agent"
          }
        />
      )}
      {platformOs === "mac" && (
        <p className="muted small">
          Desktop swipes use Control+←/→ and windows uses Control+↑ (Mission Control). Enable them in System Settings → Keyboard →
          Keyboard Shortcuts → Mission Control.
        </p>
      )}
      {platformOs === "windows" && (
        <p className="muted small">Desktop swipes use Ctrl+Win+←/→ and windows uses Win+Tab (Task View).</p>
      )}
    </Modal>
  );
}

export function ConnectAgentDialog({
  onClose,
  agent,
  initialToken,
  onConnected,
  controlLabel,
}: {
  onClose: () => void;
  agent: AgentClient;
  initialToken: string;
  onConnected: (token: string) => void;
  controlLabel: string;
}) {
  const [token, setToken] = useState(initialToken);
  const [url, setUrl] = useState(DEFAULT_AGENT_URL);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const isLocal = /localhost|127\.0\.0\.1/.test(origin);
  const startCmd = isLocal ? "npm run agent" : `npm run agent -- --origin ${origin}`;

  const connect = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!token.trim()) {
      setError("Enter the pairing code printed by the agent.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await agent.connect(token, url);
      onConnected(token.trim().toUpperCase());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Control this ${controlLabel}`} onClose={onClose} wide>
      <p className="muted">
        Browsers can’t move your system cursor, so JARVIS Air uses a tiny local agent. Hand tracking still runs in this tab; only
        actions like <em>move · click · scroll · desktop</em> are sent to <code>127.0.0.1</code>.
      </p>
      <ol className="steps">
        <li>
          In the project folder, install the agent once:
          <pre>
            <code>npm run agent:install</code>
          </pre>
        </li>
        <li>
          From the same folder, start it{isLocal ? "" : " and allow this site"}:
          <pre>
            <code>{startCmd}</code>
          </pre>
        </li>
        <li>Enter the pairing code it prints:</li>
      </ol>
      <form className="connect-form" onSubmit={connect}>
        <input
          className="code-input"
          value={token}
          onChange={(e) => setToken(e.target.value.toUpperCase())}
          placeholder="PAIRING CODE"
          aria-label="Pairing code"
          autoComplete="off"
          spellCheck={false}
          maxLength={32}
          autoFocus
        />
        <button className="pill-btn primary" type="submit" disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
      </form>
      <details className="advanced">
        <summary>Agent address</summary>
        <input className="text-input" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Agent WebSocket URL" />
      </details>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <p className="muted small">
        macOS: allow Accessibility for your terminal. Chrome may ask to let this site access devices on your local network — allow it.
      </p>
    </Modal>
  );
}
