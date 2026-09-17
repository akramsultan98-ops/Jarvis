"use client";

import { useEffect, useRef, useState } from "react";
import type { DisplayArea, EventSettings } from "@/event/settings";

interface Props {
  settings: EventSettings;
  onChange: (patch: Partial<EventSettings>) => void;
  /** Tracking camera (for the optional display-latency measurement). */
  video: HTMLVideoElement | null;
  cameraRunning: boolean;
  onClose: () => void;
}

interface DisplayInfo {
  cssW: number;
  cssH: number;
  dpr: number;
  screenW: number;
  screenH: number;
  refreshHz: number;
  fullscreen: boolean;
}

type LatencyState =
  | { phase: "idle" }
  | { phase: "running"; flash: number; total: number }
  | { phase: "done"; medianMs: number; samples: number }
  | { phase: "failed"; reason: string };

const FLASHES = 6;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Display calibration for LED walls and projectors.
 *
 * - Test pattern: edges, corners, grid, centre, 1-px lines and a motion bar to check scaling, cropping and judder
 *   introduced by the LED processor.
 * - Interaction area: insets that match the part of the output actually visible on the wall. The whole experience
 *   (visuals, cursor mapping and menus) is placed inside it.
 * - Cursor size preview for the viewing distance.
 * - Display + camera latency measurement: point the camera at the wall; the screen flashes and the delay until the
 *   camera sees the flash is measured from camera capture timestamps.
 */
export default function DisplayCalibration({ settings, onChange, video, cameraRunning, onClose }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const [info, setInfo] = useState<DisplayInfo | null>(null);
  const [latency, setLatency] = useState<LatencyState>({ phase: "idle" });
  const area = settings.displayArea;

  // Test pattern + refresh-rate estimate.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let frames = 0;
    let lastInfo = performance.now();
    const intervals: number[] = [];
    let last = 0;
    const draw = (now: number) => {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(canvas.clientWidth * dpr);
      const h = Math.round(canvas.clientHeight * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      if (last) intervals.push(now - last);
      if (intervals.length > 120) intervals.shift();
      last = now;
      frames++;

      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      // Grid every 10%
      ctx.strokeStyle = "rgba(255,255,255,0.25)";
      ctx.lineWidth = 1;
      for (let i = 1; i < 10; i++) {
        const x = Math.round((w * i) / 10) + 0.5;
        const y = Math.round((h * i) / 10) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      // Edge border (must be fully visible on the wall)
      const edge = Math.max(2, Math.round(4 * dpr));
      ctx.strokeStyle = "#ff3b3b";
      ctx.lineWidth = edge;
      ctx.strokeRect(edge / 2, edge / 2, w - edge, h - edge);
      // Corner markers
      const m = Math.min(w, h) * 0.08;
      ctx.fillStyle = "#46e0ff";
      for (const [cx, cy, sx, sy] of [
        [0, 0, 1, 1],
        [w, 0, -1, 1],
        [0, h, 1, -1],
        [w, h, -1, -1],
      ]) {
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + sx * m, cy);
        ctx.lineTo(cx, cy + sy * m);
        ctx.closePath();
        ctx.fill();
      }
      // Centre crosshair + circle (circle must look round: checks aspect / pixel scaling)
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(1, dpr);
      const r = Math.min(w, h) * 0.18;
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, r, 0, Math.PI * 2);
      ctx.moveTo(w / 2 - r * 1.2, h / 2);
      ctx.lineTo(w / 2 + r * 1.2, h / 2);
      ctx.moveTo(w / 2, h / 2 - r * 1.2);
      ctx.lineTo(w / 2, h / 2 + r * 1.2);
      ctx.stroke();
      // 1-px line pairs (reveal scaling blur)
      for (let i = 0; i < 12; i++) {
        ctx.fillStyle = i % 2 ? "#000" : "#fff";
        ctx.fillRect(Math.round(w * 0.06) + i, Math.round(h * 0.45), 1, Math.round(h * 0.1));
      }
      // Motion bar: constant speed, reveals dropped/duplicated frames on the processor
      const period = 4000;
      const bx = ((now % period) / period) * w;
      ctx.fillStyle = "#7cff96";
      ctx.fillRect(bx, h * 0.9, Math.max(4, w * 0.004), h * 0.08);
      // Colour bars
      const bars = ["#fff", "#ff0", "#0ff", "#0f0", "#f0f", "#f00", "#00f", "#000"];
      bars.forEach((c, i) => {
        ctx.fillStyle = c;
        ctx.fillRect(w * 0.3 + (i * w * 0.4) / bars.length, h * 0.06, (w * 0.4) / bars.length, h * 0.05);
      });

      if (now - lastInfo > 500) {
        lastInfo = now;
        const sorted = [...intervals].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)] || 16.7;
        setInfo({
          cssW: canvas.clientWidth,
          cssH: canvas.clientHeight,
          dpr,
          screenW: window.screen.width,
          screenH: window.screen.height,
          refreshHz: 1000 / median,
          fullscreen: !!document.fullscreenElement,
        });
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const setArea = (patch: Partial<DisplayArea>) => {
    const next = { ...area, ...patch };
    // Keep at least 40% of each dimension usable.
    if (next.left + next.right > 60 || next.top + next.bottom > 60) return;
    onChange({ displayArea: next });
  };

  const measureLatency = async () => {
    const el = video;
    const flash = flashRef.current;
    if (!el || !cameraRunning || !flash || !("requestVideoFrameCallback" in el)) {
      setLatency({ phase: "failed", reason: "Start the camera first (Chrome/Edge required)." });
      return;
    }
    const sampler = document.createElement("canvas");
    sampler.width = 32;
    sampler.height = 18;
    const sctx = sampler.getContext("2d", { willReadFrequently: true })!;
    const frames: Array<{ t: number; luma: number }> = [];
    let running = true;
    const rvfc = el as HTMLVideoElement & {
      requestVideoFrameCallback: (cb: (now: number, meta: { captureTime?: number; expectedDisplayTime: number }) => void) => void;
    };
    const onFrame = (now: number, meta: { captureTime?: number }) => {
      if (!running) return;
      sctx.drawImage(el, 0, 0, 32, 18);
      const d = sctx.getImageData(0, 0, 32, 18).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722;
      frames.push({ t: meta.captureTime ?? now, luma: sum / (d.length / 4) });
      rvfc.requestVideoFrameCallback(onFrame);
    };
    rvfc.requestVideoFrameCallback(onFrame);

    const onsets: number[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < FLASHES; i++) {
      setLatency({ phase: "running", flash: i + 1, total: FLASHES });
      flash.style.opacity = "0";
      await wait(700);
      // Flash starts at the next painted frame.
      const onset = await new Promise<number>((resolve) =>
        requestAnimationFrame(() => {
          flash.style.opacity = "1";
          requestAnimationFrame((t) => resolve(t));
        }),
      );
      onsets.push(onset);
      await wait(600);
    }
    flash.style.opacity = "0";
    await wait(300);
    running = false;

    const delays: number[] = [];
    for (const onset of onsets) {
      const before = frames.filter((f) => f.t < onset && f.t > onset - 400);
      const after = frames.filter((f) => f.t >= onset && f.t < onset + 500);
      if (!before.length || !after.length) continue;
      const base = before.reduce((s, f) => s + f.luma, 0) / before.length;
      const peak = Math.max(...after.map((f) => f.luma));
      if (peak - base < 12) continue; // camera didn't see the flash
      const threshold = base + (peak - base) / 2;
      const hit = after.find((f) => f.luma >= threshold);
      if (hit) delays.push(hit.t - onset);
    }
    if (delays.length < 3) {
      setLatency({ phase: "failed", reason: "The camera did not see the flashes. Point it at the screen and dim the room lights." });
      return;
    }
    delays.sort((a, b) => a - b);
    const medianMs = Math.round(delays[Math.floor(delays.length / 2)]);
    setLatency({ phase: "done", medianMs, samples: delays.length });
    onChange({ displayLatencyMs: medianMs });
  };

  const aspect = info ? info.cssW / info.cssH : 0;

  return (
    <div className="ev-display" role="dialog" aria-label="Display calibration">
      <canvas ref={canvasRef} className="ev-display-pattern" aria-hidden />
      <div ref={flashRef} className="ev-display-flash" aria-hidden />

      <div
        className="ev-display-cursor"
        style={{ width: `${60 * settings.cursorScale}px`, height: `${60 * settings.cursorScale}px` }}
        aria-hidden
      />

      <aside className="ev-display-panel">
        <header>
          <span className="ev-eyebrow">Display calibration</span>
          <button className="op-icon" onClick={onClose} aria-label="Close display calibration">
            ✕
          </button>
        </header>

        <p className="ev-small">
          Red border and blue corners must be fully visible on the wall. The circle must look round. The green bar must move
          smoothly.
        </p>

        {info && (
          <dl className="op-keys">
            <dt>Area</dt>
            <dd>
              {Math.round(info.cssW)} × {Math.round(info.cssH)} CSS px · {Math.round(info.cssW * info.dpr)} ×{" "}
              {Math.round(info.cssH * info.dpr)} device px
            </dd>
            <dt>Aspect</dt>
            <dd>{aspect.toFixed(3)} : 1</dd>
            <dt>Output</dt>
            <dd>
              {info.screenW} × {info.screenH} · DPR {info.dpr.toFixed(2)} · {info.fullscreen ? "fullscreen" : "windowed"}
            </dd>
            <dt>Refresh</dt>
            <dd>{info.refreshHz.toFixed(0)} Hz (browser frame rate)</dd>
          </dl>
        )}

        <h3>Interaction area (inset %)</h3>
        {(["left", "right", "top", "bottom"] as const).map((side) => (
          <label className="op-field" key={side}>
            <span className="op-label">
              {side}
              <b>{area[side].toFixed(1)}%</b>
            </span>
            <input
              type="range"
              min={0}
              max={30}
              step={0.5}
              value={area[side]}
              onChange={(e) => setArea({ [side]: clamp(Number(e.target.value), 0, 30) })}
            />
          </label>
        ))}
        <button className="op-btn" onClick={() => onChange({ displayArea: { left: 0, top: 0, right: 0, bottom: 0 } })}>
          Use full output
        </button>

        <h3>Cursor size</h3>
        <label className="op-field">
          <span className="op-label">
            Scale <b>{settings.cursorScale.toFixed(2)}×</b>
          </span>
          <input type="range" min={0.5} max={3} step={0.05} value={settings.cursorScale} onChange={(e) => onChange({ cursorScale: Number(e.target.value) })} />
        </label>

        <h3>Display + camera latency</h3>
        <p className="ev-small">Point the camera at the wall, then measure. Includes browser, LED processor, panel and camera delay.</p>
        <button className="op-btn" onClick={() => void measureLatency()} disabled={latency.phase === "running"}>
          {latency.phase === "running" ? `Flash ${latency.flash}/${latency.total}…` : "Measure latency"}
        </button>
        {latency.phase === "done" && (
          <p className="ev-small">
            ≈ <b>{latency.medianMs} ms</b> median over {latency.samples} flashes
          </p>
        )}
        {latency.phase === "failed" && <p className="ev-small">{latency.reason}</p>}
        {latency.phase === "idle" && settings.displayLatencyMs !== null && <p className="ev-small">Last measured: {settings.displayLatencyMs} ms</p>}
      </aside>
    </div>
  );
}
