"use client";

import type { HandPreference } from "@/lib/settings";
import type { TrackerState } from "@/hooks/useHandTracker";

interface Props {
  /** Rendered FPS value (a small store-subscribed component, so the bar doesn't re-render per frame). */
  fps: React.ReactNode;
  modeLabel: string;
  feedback: string;
  feedbackTone: "ok" | "warn" | "bad" | "idle";
  trackerState: TrackerState;
  controlMode: boolean;
  controlLabel: string;
  controlAvailable: boolean;
  paused: boolean;
  tryOpen: boolean;
  previewOpen: boolean;
  previewSupported: boolean;
  isMac: boolean;
  hand: HandPreference;
  sensitivity: number;
  scrollSpeed: number;
  calibrating: boolean;
  onDesktop: (dir: "left" | "right") => void;
  onWindows: () => void;
  onReturn: () => void;
  onToggleCamera: () => void;
  onToggleMode: () => void;
  onTogglePause: () => void;
  onToggleTry: () => void;
  onCheck: () => void;
  onTogglePreview: () => void;
  onPermissions: () => void;
  onHand: (h: HandPreference) => void;
  onSensitivity: (v: number) => void;
  onScrollSpeed: (v: number) => void;
  onCalibrate: () => void;
  onResetTracking: () => void;
  onShortcuts: () => void;
}

export default function ControlBar(p: Props) {
  const cameraOn = p.trackerState === "running" || p.trackerState === "loading" || p.trackerState === "requesting";
  return (
    <div className="controlbar">
      <div className="cb-meta mono">
        <span>{p.trackerState === "running" ? <>{p.fps} FPS</> : "— FPS"}</span>
        <span className="sep">/</span>
        <span>ON DEVICE</span>
        <span className="sep">/</span>
        <span className={p.controlMode ? "accent" : ""}>{p.modeLabel}</span>
      </div>

      <div className="cb-row">
        <button className="btn" onClick={() => p.onDesktop("left")}>
          Desktop ←
        </button>
        <button className="btn" onClick={() => p.onDesktop("right")}>
          Desktop →
        </button>
        <button className="btn" onClick={p.onWindows}>
          Windows ↑
        </button>
        <button className="btn" onClick={p.onReturn}>
          Return ↓
        </button>
        <span className={`cb-feedback tone-${p.feedbackTone}`} role="status" aria-live="polite">
          {p.feedback}
        </span>
      </div>

      <div className="cb-row">
        <button className={`btn ${cameraOn ? "" : "btn-primary"}`} onClick={p.onToggleCamera}>
          {cameraOn ? "Stop camera" : "Start camera"}
        </button>
        <button
          className={`btn ${p.controlMode ? "btn-active" : ""}`}
          onClick={p.onToggleMode}
          disabled={!p.controlMode && !p.controlAvailable}
          title={p.controlAvailable ? undefined : "Computer control needs a desktop browser and the local agent"}
        >
          {p.controlMode ? "Return to Practice" : `Control this ${p.controlLabel}`}
        </button>
        <button className={`btn ${p.paused ? "btn-warn" : ""}`} onClick={p.onTogglePause} aria-pressed={p.paused}>
          {p.paused ? "Resume" : "Pause"}
        </button>
        <button className={`btn ${p.tryOpen ? "btn-active" : ""}`} onClick={p.onToggleTry} aria-pressed={p.tryOpen}>
          Try controls
        </button>
        <button className="btn" onClick={p.onCheck}>
          Check actions
        </button>
        <button
          className={`btn ${p.previewOpen ? "btn-active" : ""}`}
          onClick={p.onTogglePreview}
          disabled={!p.previewSupported}
          aria-pressed={p.previewOpen}
          title={p.previewSupported ? undefined : "Floating preview is not supported in this browser"}
        >
          Floating preview
        </button>
        <button className="btn" onClick={p.onPermissions}>
          Permissions
        </button>
      </div>

      <div className="cb-row cb-settings">
        <label className="field">
          <span>Hand</span>
          <select className="select" value={p.hand} onChange={(e) => p.onHand(e.target.value as HandPreference)}>
            <option value="either">Either</option>
            <option value="left">Left</option>
            <option value="right">Right</option>
          </select>
        </label>
        <label className="field">
          <span title="Controls cursor speed, smoothing strength and how easily gestures trigger">Sensitivity</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={p.sensitivity}
            onChange={(e) => p.onSensitivity(Number(e.target.value))}
            style={{ "--val": `${p.sensitivity * 100}%` } as React.CSSProperties}
          />
        </label>
        <label className="field">
          <span>Scroll speed</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={p.scrollSpeed}
            onChange={(e) => p.onScrollSpeed(Number(e.target.value))}
            style={{ "--val": `${p.scrollSpeed * 100}%` } as React.CSSProperties}
          />
        </label>
        <button className={`btn ${p.calibrating ? "btn-active" : ""}`} onClick={p.onCalibrate}>
          {p.calibrating ? "Cancel" : "Calibrate"}
        </button>
        <button
          className="btn"
          onClick={p.onResetTracking}
          title="Clear runtime tracking state (filters, pending clicks/drags, calibration reference). Settings are kept."
        >
          Reset tracking
        </button>
        <button className="btn" onClick={p.onShortcuts}>
          Shortcuts
        </button>
      </div>

      <ul className="cb-legend">
        <li>
          <b>Point</b> → aim
        </li>
        <li>
          <b>Close hand</b> → click
        </li>
        <li>
          <b>Pinch</b> → drag
        </li>
        <li>
          <b>Thumb ↑/↓</b> → scroll; <b>tuck thumb</b> → stop
        </li>
      </ul>
      <ul className="cb-legend">
        <li>
          <b>Palm ←/→</b> → desktops
        </li>
        <li>
          <b>Palm in top zone 1s</b> → windows
        </li>
        <li>
          <b>Close hand</b> → return
        </li>
      </ul>
      <p className="cb-foot">
        Pause: {p.isMac ? "⌃⌥⌘P" : "Ctrl+Alt+P"} or the Pause button · Practice mode never moves the real cursor
      </p>
    </div>
  );
}
