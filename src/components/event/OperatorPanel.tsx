"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { DEFAULT_EVENT_SETTINGS, type EventSettings, type Quality } from "@/event/settings";
import type { EventGestureSettings } from "@/event/controller";
import { perf, type PerfStats } from "@/lib/perf";

export interface OperatorStats {
  trackerFps: number;
  perf: PerfStats;
  qualityLevel: number;
  /** Level actually applied (governor level or the low-latency floor, whichever is higher). */
  appliedLevel: number;
  appliedQuality: Quality;
  /** Stage canvas size in device pixels, and interaction-area size in CSS pixels. */
  canvas: string;
  area: string;
  distanceReference: boolean;
  calibrationRequired: boolean;
  gate: string;
  renderFps: number;
  score: number;
  handSize: number;
  handCount: number;
  engagement: string;
  pose: string;
  lastCommand: string;
  trackerState: string;
}

interface Props {
  settings: EventSettings;
  onChange: (patch: Partial<EventSettings>) => void;
  getStats: () => OperatorStats;
  sceneTitles: string[];
  sceneIndex: number;
  live: boolean;
  fullscreen: boolean;
  gesturesPaused: boolean;
  cameraRunning: boolean;
  onGoScene: (i: number) => void;
  onToggleOverview: () => void;
  onToggleFullscreen: () => void;
  onToggleGestures: () => void;
  onToggleCamera: () => void;
  onCalibrate: () => void;
  onResetTracking: () => void;
  onDisplayCalibration: () => void;
  onStart: () => void;
  onExit: () => void;
  onClose: () => void;
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format?: (v: number) => string;
  onChange: (v: number) => void;
}) {
  return (
    <label className="op-field">
      <span className="op-label">
        {label}
        <b>{format ? format(value) : value}</b>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="op-toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="op-switch" aria-hidden />
      {label}
    </label>
  );
}

const ms = (v: number) => `${(v / 1000).toFixed(v < 1000 ? 2 : 1)}s`;

function gpuRenderer(): string {
  try {
    const gl = document.createElement("canvas").getContext("webgl2") ?? document.createElement("canvas").getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    return ext && gl ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "unknown";
  } catch {
    return "unknown";
  }
}

function cameraInfo(): Record<string, unknown> {
  const video = document.querySelector(".ev-preview video") as HTMLVideoElement | null;
  const track = (video?.srcObject as MediaStream | null)?.getVideoTracks()[0];
  if (!track) return { running: false };
  const s = track.getSettings();
  return { running: true, label: track.label, width: s.width, height: s.height, frameRate: s.frameRate };
}
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Hidden operator control panel (Alt+Shift+O, or triple-click the top-left corner). */
export default function OperatorPanel(p: Props) {
  const { settings: s, onChange } = p;
  const [stats, setStats] = useState<OperatorStats>(p.getStats());
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const g = (patch: Partial<EventGestureSettings>) => onChange({ gestures: { ...s.gestures, ...patch } });

  const getStats = useRef(p.getStats);
  useEffect(() => {
    getStats.current = p.getStats;
  });
  useEffect(() => {
    const id = setInterval(() => setStats(getStats.current()), 300);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const load = () =>
      navigator.mediaDevices
        ?.enumerateDevices()
        .then((d) => setDevices(d.filter((x) => x.kind === "videoinput")))
        .catch(() => setDevices([]));
    load();
    navigator.mediaDevices?.addEventListener?.("devicechange", load);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", load);
  }, [p.cameraRunning]);

  return (
    <aside className="op" role="dialog" aria-label="Operator panel">
      <header className="op-head">
        <div>
          <span className="op-kicker">Operator</span>
          <h2>Control panel</h2>
        </div>
        <button className="op-icon" onClick={p.onClose} aria-label="Close operator panel">
          ✕
        </button>
      </header>

      <ValidationSection stats={stats} settings={s} />

      <section className="op-stats" aria-label="Live status">
        <div>
          <b>{Math.round(stats.trackerFps)}</b>
          <span>camera fps</span>
        </div>
        <div>
          <b>{Math.round(stats.renderFps)}</b>
          <span>render fps</span>
        </div>
        <div>
          <b>{pct(stats.score)}</b>
          <span>confidence</span>
        </div>
        <div>
          <b>{(stats.handSize * 100).toFixed(1)}</b>
          <span>hand size</span>
        </div>
        <div>
          <b>{stats.perf.detectMs.avg.toFixed(0)}</b>
          <span>detect ms</span>
        </div>
        <div>
          <b>{stats.perf.cursorLatencyMs.avg.toFixed(0)}</b>
          <span>latency ms</span>
        </div>
        <div>
          <b>{stats.perf.cursorLatencyMs.p95.toFixed(0)}</b>
          <span>p95 latency</span>
        </div>
        <div>
          <b>{stats.perf.renderFrameMs.p95.toFixed(0)}</b>
          <span>p95 frame ms</span>
        </div>
        <div className="op-wide">
          <span>
            {stats.perf.backend} · {stats.trackerState} · {stats.handCount} hand{stats.handCount === 1 ? "" : "s"} · {stats.engagement} · {stats.pose}
          </span>
          <span>last: {stats.lastCommand || "—"}</span>
        </div>
      </section>

      <section className="op-section">
        <h3>Session</h3>
        <div className="op-grid">
          {p.live ? (
            <button className="op-btn danger" onClick={p.onExit}>
              Exit experience
            </button>
          ) : (
            <button className="op-btn primary" onClick={p.onStart}>
              Start experience
            </button>
          )}
          <button className="op-btn" onClick={p.onToggleFullscreen}>
            {p.fullscreen ? "Exit fullscreen" : "Fullscreen"}
          </button>
          <button className="op-btn" onClick={p.onCalibrate}>
            Calibrate camera
          </button>
          <button
            className="op-btn warn"
            onClick={p.onResetTracking}
            title="Clears runtime tracking state and requires a fresh calibration. Settings are kept."
          >
            Reset tracking
          </button>
          <button className="op-btn" onClick={p.onToggleCamera}>
            {p.cameraRunning ? "Restart camera" : "Start camera"}
          </button>
          <button className={`op-btn ${p.gesturesPaused ? "warn" : ""}`} onClick={p.onToggleGestures}>
            {p.gesturesPaused ? "Resume gestures" : "Pause gestures"}
          </button>
          <button className="op-btn" onClick={p.onToggleOverview} disabled={!p.live}>
            Toggle menu
          </button>
        </div>
        <Link className="op-link" href="/air">
          Switch to PC Control Mode →
        </Link>
      </section>

      <section className="op-section">
        <h3>Scenes</h3>
        <div className="op-scenes">
          {p.sceneTitles.map((t, i) => (
            <button key={t} className={`op-scene ${i === p.sceneIndex ? "is-current" : ""}`} onClick={() => p.onGoScene(i)}>
              <span>{String(i + 1).padStart(2, "0")}</span>
              {t}
            </button>
          ))}
        </div>
        <label className="op-field">
          <span className="op-label">Start scene</span>
          <select value={s.startScene} onChange={(e) => onChange({ startScene: Number(e.target.value) })}>
            {p.sceneTitles.map((t, i) => (
              <option key={t} value={i}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <Toggle label="Attract loop when idle (cycle scenes)" checked={s.autoAttract} onChange={(v) => onChange({ autoAttract: v })} />
        <Slider label="Attract interval" value={s.attractIntervalMs} min={6000} max={60000} step={1000} format={ms} onChange={(v) => onChange({ attractIntervalMs: v })} />
      </section>

      <section className="op-section">
        <h3>Camera & tracking</h3>
        <label className="op-field">
          <span className="op-label">Camera</span>
          <select value={s.deviceId} onChange={(e) => onChange({ deviceId: e.target.value })}>
            <option value="">Default (front camera)</option>
            {devices.map((d, i) => (
              <option key={d.deviceId || i} value={d.deviceId}>
                {d.label || `Camera ${i + 1}`}
              </option>
            ))}
          </select>
        </label>
        <label className="op-field">
          <span className="op-label">Hand</span>
          <select value={s.hand} onChange={(e) => onChange({ hand: e.target.value as EventSettings["hand"] })}>
            <option value="either">Either</option>
            <option value="right">Right only</option>
            <option value="left">Left only</option>
          </select>
        </label>
        <Toggle label="Mirror camera (camera faces the guest)" checked={s.mirror} onChange={(v) => onChange({ mirror: v })} />
        <Toggle label="Follow the nearest person (uses more GPU)" checked={s.followNearest} onChange={(v) => onChange({ followNearest: v })} />
        <Slider label="Pointer sensitivity" value={s.sensitivity} min={0} max={1} step={0.01} format={pct} onChange={(v) => onChange({ sensitivity: v })} />
        <Slider label="Thumb speed" value={s.scrollSpeed} min={0} max={1} step={0.01} format={pct} onChange={(v) => onChange({ scrollSpeed: v })} />
        <Slider label="Detection confidence" value={s.detectionConfidence} min={0.3} max={0.95} step={0.01} format={pct} onChange={(v) => onChange({ detectionConfidence: v })} />
        <Slider label="Tracking confidence" value={s.trackingConfidence} min={0.3} max={0.95} step={0.01} format={pct} onChange={(v) => onChange({ trackingConfidence: v })} />
        <Slider label="Gesture confidence threshold" value={s.gestures.minConfidence} min={0.3} max={0.98} step={0.01} format={pct} onChange={(v) => g({ minConfidence: v })} />
        <Slider label="Far-guest filter (min hand size)" value={s.gestures.minHandSize} min={0} max={0.2} step={0.005} format={(v) => (v * 100).toFixed(1)} onChange={(v) => g({ minHandSize: v })} />
        <p className="op-note">
          Calibration: {s.calibrated ? "done" : "not calibrated"} · aim box {s.calibration.x0.toFixed(2)}–{s.calibration.x1.toFixed(2)} ×{" "}
          {s.calibration.y0.toFixed(2)}–{s.calibration.y1.toFixed(2)}
        </p>
      </section>

      <section className="op-section">
        <h3>Timing & safety</h3>
        <Slider label="Hand acquire delay" value={s.gestures.acquireMs} min={0} max={1500} step={50} format={ms} onChange={(v) => g({ acquireMs: v })} />
        <Slider label="Scene switch cooldown" value={s.gestures.sceneCooldownMs} min={400} max={4000} step={100} format={ms} onChange={(v) => g({ sceneCooldownMs: v })} />
        <Slider label="Select cooldown" value={s.gestures.selectCooldownMs} min={150} max={2000} step={50} format={ms} onChange={(v) => g({ selectCooldownMs: v })} />
        <Slider label="Menu cooldown" value={s.gestures.overviewCooldownMs} min={400} max={4000} step={100} format={ms} onChange={(v) => g({ overviewCooldownMs: v })} />
        <Slider label="Thumb repeat" value={s.gestures.navigateRepeatMs} min={250} max={2000} step={50} format={ms} onChange={(v) => g({ navigateRepeatMs: v })} />
        <Slider label="Idle timeout" value={s.gestures.idleTimeoutMs} min={2000} max={60000} step={1000} format={ms} onChange={(v) => g({ idleTimeoutMs: v })} />
      </section>

      <section className="op-section">
        <h3>Large display (LED wall)</h3>
        <button className="op-btn" onClick={p.onDisplayCalibration}>
          Display calibration · test pattern, area, cursor, latency
        </button>
        <label className="op-field">
          <span className="op-label">Performance mode</span>
          <select value={s.performanceMode} onChange={(e) => onChange({ performanceMode: e.target.value as EventSettings["performanceMode"] })}>
            <option value="balanced">Balanced (full visuals, adaptive)</option>
            <option value="low-latency">Low latency (tracking first, lighter visuals)</option>
          </select>
        </label>
        <Slider label="Cursor size" value={s.cursorScale} min={0.5} max={3} step={0.05} format={(v) => `${v.toFixed(2)}×`} onChange={(v) => onChange({ cursorScale: v })} />
        <Toggle label="Uniform cursor gain for any wall aspect ratio" checked={s.uniformGain} onChange={(v) => onChange({ uniformGain: v })} />
        <Toggle label="Strict click protection (longer fist hold)" checked={s.strictClicks} onChange={(v) => onChange({ strictClicks: v })} />
        <Toggle label="Action confirmation (select / grab / drop / next)" checked={s.actionFeedback} onChange={(v) => onChange({ actionFeedback: v })} />
        <p className="op-note">
          Area insets L{s.displayArea.left}% R{s.displayArea.right}% T{s.displayArea.top}% B{s.displayArea.bottom}% · display latency{" "}
          {s.displayLatencyMs === null ? "not measured" : `${s.displayLatencyMs} ms`}
        </p>
      </section>

      <section className="op-section">
        <h3>Display & brand</h3>
        <label className="op-field">
          <span className="op-label">Title</span>
          <input type="text" value={s.brandTitle} maxLength={40} onChange={(e) => onChange({ brandTitle: e.target.value })} />
        </label>
        <label className="op-field">
          <span className="op-label">Tagline</span>
          <input type="text" value={s.tagline} maxLength={90} onChange={(e) => onChange({ tagline: e.target.value })} />
        </label>
        <Slider label="Accent hue" value={s.accentHue} min={0} max={359} step={1} format={(v) => `${v}°`} onChange={(v) => onChange({ accentHue: v })} />
        <div className="op-hue" style={{ background: `hsl(${s.accentHue} 95% 60%)` }} aria-hidden />
        <label className="op-field">
          <span className="op-label">Visual quality</span>
          <select value={s.quality} onChange={(e) => onChange({ quality: e.target.value as Quality })}>
            <option value="high">High (dedicated GPU)</option>
            <option value="medium">Medium</option>
            <option value="low">Low (laptop / integrated)</option>
          </select>
        </label>
        <Slider label="Render resolution" value={s.renderScale} min={0.4} max={1} step={0.05} format={pct} onChange={(v) => onChange({ renderScale: v })} />
        <Toggle
          label={`Adaptive quality (protects tracking speed)${s.adaptiveQuality && stats.qualityLevel > 0 ? ` · reduced ${stats.qualityLevel}/5` : ""}`}
          checked={s.adaptiveQuality}
          onChange={(v) => onChange({ adaptiveQuality: v })}
        />
        <Toggle label="Show camera preview" checked={s.showCameraPreview} onChange={(v) => onChange({ showCameraPreview: v })} />
        <Toggle label="Show gesture status" checked={s.showStatus} onChange={(v) => onChange({ showStatus: v })} />
        <Toggle label="Show gesture hints" checked={s.showHints} onChange={(v) => onChange({ showHints: v })} />
        <Toggle label="Hide mouse cursor when idle" checked={s.hideSystemCursor} onChange={(v) => onChange({ hideSystemCursor: v })} />
      </section>

      <section className="op-section">
        <h3>Shortcuts</h3>
        <dl className="op-keys">
          <dt>Alt+Shift+O</dt>
          <dd>Operator panel</dd>
          <dt>Alt+Shift+F</dt>
          <dd>Fullscreen</dd>
          <dt>Alt+Shift+R</dt>
          <dd>Reset tracking session (keeps settings)</dd>
          <dt>Alt+Shift+D</dt>
          <dd>Display calibration</dd>
          <dt>Alt+Shift+K</dt>
          <dd>Calibrate</dd>
          <dt>Alt+Shift+M</dt>
          <dd>Menu / overview</dd>
          <dt>Alt+Shift+P</dt>
          <dd>Pause gestures</dd>
          <dt>Alt+Shift+Q · hold Esc</dt>
          <dd>Exit experience</dd>
          <dt>← → · PgUp PgDn</dt>
          <dd>Previous / next scene (presenter clickers)</dd>
        </dl>
        <button className="op-btn ghost" onClick={() => onChange({ ...DEFAULT_EVENT_SETTINGS })}>
          Reset all settings
        </button>
      </section>
    </aside>
  );
}

/**
 * Target-hardware validation readout: the numbers to record for each test step, plus a JSON report that
 * captures them together with the hardware, camera, display and calibration context.
 */
function ValidationSection({ stats, settings: s }: { stats: OperatorStats; settings: EventSettings }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [report, setReport] = useState<string | null>(null);
  const f = stats.perf;
  const n = (v: number) => (v > 0 ? v.toFixed(0) : "—");
  const cameraStatus = stats.calibrationRequired
    ? "required (tracking was reset)"
    : s.calibrated
      ? stats.distanceReference
        ? "calibrated · distance reference active"
        : "calibrated · no distance reference"
      : "not calibrated";
  const insets = s.displayArea;
  const displayStatus = `insets L${insets.left} R${insets.right} T${insets.top} B${insets.bottom}% · cursor ${s.cursorScale.toFixed(2)}× · latency ${
    s.displayLatencyMs === null ? "not measured" : `${s.displayLatencyMs} ms`
  }`;

  const rows: Array<[string, string]> = [
    ["Tracking FPS", f.trackingFps > 0 ? f.trackingFps.toFixed(1) : "—"],
    ["Detection avg / p95", `${n(f.detectMs.avg)} / ${n(f.detectMs.p95)} ms`],
    ["Cursor latency avg / p95", `${n(f.cursorLatencyMs.avg)} / ${n(f.cursorLatencyMs.p95)} ms`],
    ["Frame time p95", `${n(f.renderFrameMs.p95)} ms`],
    ["Long tasks", String(f.longTasks)],
    ["Governor level", `${stats.qualityLevel}/5 (applied ${stats.appliedLevel}/5 · ${stats.appliedQuality})${s.adaptiveQuality ? "" : " · adaptive off"}`],
    ["Render resolution", `${stats.canvas} px (area ${stats.area} CSS px)`],
    ["Performance mode", s.performanceMode === "low-latency" ? "Low latency" : "Balanced"],
    ["Pipeline", `${f.backend} · ${stats.trackerState} · gate ${stats.gate}`],
    ["Camera calibration", cameraStatus],
    ["Display calibration", displayStatus],
  ];

  const buildReport = () =>
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        userAgent: navigator.userAgent,
        gpu: gpuRenderer(),
        output: {
          screen: `${window.screen.width}x${window.screen.height}`,
          dpr: window.devicePixelRatio,
          fullscreen: !!document.fullscreenElement,
          area: stats.area,
          canvas: stats.canvas,
        },
        camera: cameraInfo(),
        metrics: {
          trackingFps: +f.trackingFps.toFixed(1),
          detectMs: { avg: +f.detectMs.avg.toFixed(1), p95: +f.detectMs.p95.toFixed(1) },
          frameAgeMs: { avg: +f.frameAgeMs.avg.toFixed(1), p95: +f.frameAgeMs.p95.toFixed(1) },
          cursorLatencyMs: { avg: +f.cursorLatencyMs.avg.toFixed(1), p95: +f.cursorLatencyMs.p95.toFixed(1) },
          renderFrameMsP95: +f.renderFrameMs.p95.toFixed(1),
          longTasks: f.longTasks,
          frames: f.frames,
          backend: f.backend,
        },
        quality: { governorLevel: stats.qualityLevel, appliedLevel: stats.appliedLevel, appliedQuality: stats.appliedQuality, adaptive: s.adaptiveQuality },
        performanceMode: s.performanceMode,
        calibration: {
          camera: cameraStatus,
          aimBox: s.calibration,
          display: { insets, cursorScale: s.cursorScale, latencyMs: s.displayLatencyMs },
        },
        tracking: {
          sensitivity: s.sensitivity,
          strictClicks: s.strictClicks,
          uniformGain: s.uniformGain,
          followNearest: s.followNearest,
          gestures: s.gestures,
        },
      },
      null,
      2,
    );

  const copy = async () => {
    const text = buildReport();
    try {
      await navigator.clipboard.writeText(text);
      setCopied("Report copied to clipboard");
      setReport(null);
    } catch {
      setCopied("Clipboard unavailable — select the report below");
      setReport(text);
    }
    setTimeout(() => setCopied(null), 3000);
  };

  return (
    <section className="op-section op-validation" aria-label="Validation metrics">
      <h3>Validation</h3>
      <dl className="op-keys">
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <div className="op-grid">
        <button className="op-btn" onClick={() => perf.reset()} title="Start a fresh measurement window for the next test step">
          Reset metrics
        </button>
        <button className="op-btn" onClick={() => void copy()}>
          Copy report
        </button>
      </div>
      {copied && <p className="op-note">{copied}</p>}
      {report && <textarea className="op-report" readOnly value={report} rows={10} />}
    </section>
  );
}
