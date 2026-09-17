"use client";

import { useEffect, useRef, useState } from "react";
import { drawOverlay } from "@/lib/drawOverlay";
import { aimAnchor, type Calibration, type EngineSnapshot, type Pose } from "@/lib/gestures";
import type { TrackerFrame, TrackerState } from "@/hooks/useHandTracker";
import type { EventSettings } from "@/event/settings";

export interface LatestFrame {
  snapshot: EngineSnapshot;
  frame: TrackerFrame;
}

interface Props {
  video: HTMLVideoElement | null;
  latest: React.RefObject<LatestFrame | null>;
  trackerState: TrackerState;
  settings: EventSettings;
  onComplete: (patch: Partial<EventSettings>) => void;
  /** Fresh calibration required (after a tracking reset): the reach step cannot be skipped. */
  required?: boolean;
  onCancel: () => void;
}

type Step = 0 | 1 | 2;

const TESTS: Array<{ pose: Pose; label: string }> = [
  { pose: "point", label: "Point" },
  { pose: "fist", label: "Fist" },
  { pose: "pinch", label: "Pinch" },
  { pose: "thumbUp", label: "Thumb up" },
  { pose: "thumbDown", label: "Thumb down" },
  { pose: "palm", label: "Open palm" },
];

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
const pct = (v: number[], p: number) => {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)))];
};
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

interface Lighting {
  mean: number;
  contrast: number;
}

function lightingVerdict(l: Lighting | null): { tone: "ok" | "warn" | "bad"; text: string } {
  if (!l) return { tone: "warn", text: "Measuring light…" };
  if (l.mean < 45) return { tone: "bad", text: "Too dark — add soft front lighting on the guest" };
  if (l.mean < 75) return { tone: "warn", text: "A little dark — tracking may be less stable" };
  if (l.mean > 215) return { tone: "bad", text: "Overexposed — avoid lights or LED walls behind the guest" };
  if (l.contrast < 22) return { tone: "warn", text: "Flat image — use a background that contrasts with skin" };
  return { tone: "ok", text: "Lighting looks good" };
}

/**
 * Three-step camera calibration for a venue:
 * 1. Position & lighting — measures hand size / detection confidence where guests will stand.
 * 2. Reach — traces the comfortable pointing area, mapped to the whole screen.
 * 3. Gesture check — confirms each gesture is recognised.
 */
export default function EventCalibration({ video, latest, trackerState, settings, onComplete, onCancel, required }: Props) {
  const [step, setStep] = useState<Step>(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [lighting, setLighting] = useState<Lighting | null>(null);
  const [handInfo, setHandInfo] = useState<{ present: boolean; size: number; score: number; pose: Pose }>({ present: false, size: 0, score: 0, pose: "none" });
  const [capture, setCapture] = useState<{ progress: number; minHandSize?: number; minConfidence?: number; handSize?: number }>({ progress: 0 });
  const [reach, setReach] = useState<{ progress: number; box?: Calibration }>({ progress: 0 });
  const [tested, setTested] = useState<Set<Pose>>(new Set());

  const sizeSamples = useRef<number[]>([]);
  const scoreSamples = useRef<number[]>([]);
  const reachSamples = useRef<Array<{ x: number; y: number }>>([]);
  const reachMs = useRef(0);
  // First second of pointing is a "hold still" sample: measures this camera's jitter for the adaptive dead-zone.
  const stillSamples = useRef<Array<{ x: number; y: number }>>([]);
  const STILL_MS = 1000;
  const poseSince = useRef<{ pose: Pose; t: number }>({ pose: "none", t: 0 });
  const stepRef = useRef(step);
  useEffect(() => {
    stepRef.current = step;
  }, [step]);

  // Mirror the tracking stream into the large calibration preview.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !video) return;
    const sync = () => {
      if (el.srcObject !== video.srcObject) {
        el.srcObject = video.srcObject;
        void el.play().catch(() => {});
      }
    };
    sync();
    const id = setInterval(sync, 500);
    return () => clearInterval(id);
  }, [video, trackerState]);

  // Lighting sampler.
  useEffect(() => {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 36;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    const id = setInterval(() => {
      const el = videoRef.current;
      if (!ctx || !el || el.readyState < 2) return;
      ctx.drawImage(el, 0, 0, 64, 36);
      const data = ctx.getImageData(0, 0, 64, 36).data;
      let sum = 0;
      let sq = 0;
      const n = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        const y = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        sum += y;
        sq += y * y;
      }
      const mean = sum / n;
      setLighting({ mean, contrast: Math.sqrt(Math.max(0, sq / n - mean * mean)) });
    }, 400);
    return () => clearInterval(id);
  }, []);

  // Per-frame analysis loop.
  useEffect(() => {
    let raf = 0;
    let lastT = performance.now();
    let lastUi = 0;
    const loop = (now: number) => {
      const dt = now - lastT;
      lastT = now;
      const l = latest.current;
      const canvas = canvasRef.current;
      const el = videoRef.current;
      if (l && canvas && el && el.videoWidth) {
        if (canvas.width !== el.videoWidth) {
          canvas.width = el.videoWidth;
          canvas.height = el.videoHeight;
        }
        drawOverlay(canvas, l.snapshot, { paused: false, labels: { topZone: "MENU", swipe: "SCENE" } });
        const ctx = canvas.getContext("2d")!;
        if (stepRef.current === 1) {
          ctx.fillStyle = "rgba(124,255,150,0.9)";
          for (const s of reachSamples.current) ctx.fillRect(s.x * canvas.width - 3, s.y * canvas.height - 3, 6, 6);
        }
      }
      if (l) {
        const snap = l.snapshot;
        const present = snap.handPresent;
        const s = stepRef.current;

        if (s === 0) {
          if (present && (snap.pose === "palm" || snap.rawPose === "palm")) {
            sizeSamples.current.push(l.frame.handSize);
            scoreSamples.current.push(l.frame.score);
          } else if (!present) {
            sizeSamples.current = [];
            scoreSamples.current = [];
          }
          const progress = Math.min(1, sizeSamples.current.length / 45);
          if (progress >= 1 && now - lastUi > 150) {
            const minHandSize = clamp(median(sizeSamples.current) * 0.55, 0.025, 0.15);
            const minConfidence = clamp(median(scoreSamples.current) - 0.12, 0.5, 0.92);
            setCapture({ progress: 1, minHandSize, minConfidence, handSize: median(sizeSamples.current) });
            sizeSamples.current = sizeSamples.current.slice(-45);
            scoreSamples.current = scoreSamples.current.slice(-45);
          } else if (progress < 1 && now - lastUi > 80) {
            setCapture((c) => (c.minHandSize ? c : { progress }));
          }
        } else if (s === 1 && present && snap.pose === "point" && snap.hand && reachMs.current < STILL_MS + 5000) {
          const anchor = aimAnchor(snap.hand);
          reachMs.current += dt;
          if (reachMs.current <= STILL_MS) stillSamples.current.push(anchor);
          else reachSamples.current.push(anchor);
          const progress = Math.min(1, reachMs.current / (STILL_MS + 5000));
          if (progress >= 1) {
            const xs = reachSamples.current.map((p) => p.x);
            const ys = reachSamples.current.map((p) => p.y);
            let x0 = pct(xs, 0.04);
            let x1 = pct(xs, 0.96);
            let y0 = pct(ys, 0.04);
            let y1 = pct(ys, 0.96);
            const padX = Math.max(0, 0.3 - (x1 - x0)) / 2;
            const padY = Math.max(0, 0.24 - (y1 - y0)) / 2;
            x0 = clamp(x0 - padX, 0, 1);
            x1 = clamp(x1 + padX, 0, 1);
            y0 = clamp(y0 - padY, 0, 1);
            y1 = clamp(y1 + padY, 0, 1);
            const still = stillSamples.current;
            let noise: number | undefined;
            if (still.length >= 10) {
              const mx = still.reduce((a, p) => a + p.x, 0) / still.length;
              const my = still.reduce((a, p) => a + p.y, 0) / still.length;
              const sdFrame = Math.sqrt(still.reduce((a, p) => a + (p.x - mx) ** 2 + (p.y - my) ** 2, 0) / still.length);
              noise = Math.min(0.006, sdFrame / Math.max(0.1, x1 - x0));
            }
            setReach({ progress: 1, box: { x0, y0, x1, y1, noise } });
          } else if (now - lastUi > 80) {
            setReach({ progress });
          }
        } else if (s === 2 && present) {
          if (snap.pose !== poseSince.current.pose) poseSince.current = { pose: snap.pose, t: now };
          else if (now - poseSince.current.t > 250 && snap.pose !== "none" && snap.pose !== "other") {
            const pose = snap.pose;
            setTested((prev) => (prev.has(pose) ? prev : new Set(prev).add(pose)));
          }
        }

        if (now - lastUi > 150) {
          lastUi = now;
          setHandInfo({ present, size: l.frame.handSize, score: l.frame.score, pose: snap.pose });
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [latest]);

  const light = lightingVerdict(lighting);
  const restartReach = () => {
    reachSamples.current = [];
    stillSamples.current = [];
    reachMs.current = 0;
    setReach({ progress: 0 });
  };

  const finish = () => {
    const patch: Partial<EventSettings> = { calibrated: true };
    if (reach.box) {
      // handSize enables distance compensation: guests closer/farther than calibration keep the same reach.
      patch.calibration = { ...reach.box, handSize: capture.handSize };
      patch.sensitivity = 0.5;
    }
    if (capture.minHandSize && capture.minConfidence) {
      patch.gestures = { ...settings.gestures, minHandSize: capture.minHandSize, minConfidence: capture.minConfidence };
    }
    onComplete(patch);
  };

  const cameraNotReady = trackerState !== "running";

  return (
    <div className="ev-calib" role="dialog" aria-label="Camera calibration">
      <div className="ev-calib-head">
        <span className="ev-eyebrow">{required ? "Tracking reset · fresh calibration required" : "Calibration"}</span>
        <ol className="ev-calib-steps">
          {["Position & light", "Reach", "Gesture check"].map((label, i) => (
            <li key={label} className={i === step ? "is-current" : i < step ? "is-done" : ""}>
              <span>{i + 1}</span>
              {label}
            </li>
          ))}
        </ol>
        <button className="ev-btn ev-btn-ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>

      <div className="ev-calib-body">
        <div className={`ev-calib-preview ${settings.mirror ? "is-mirrored" : ""}`}>
          <video ref={videoRef} muted playsInline aria-label="Calibration camera preview" />
          <canvas ref={canvasRef} aria-hidden />
          {cameraNotReady && (
            <div className="ev-calib-wait">
              <span className="ev-spinner" aria-hidden />
              {trackerState === "error" ? "Camera unavailable" : "Starting camera…"}
            </div>
          )}
        </div>

        <div className="ev-calib-panel">
          {step === 0 && (
            <>
              <h2>Stand where guests will stand</h2>
              <p>Face the camera from the interaction spot and hold up an open palm for a moment.</p>
              <ul className="ev-checks">
                <li className={`tone-${light.tone}`}>
                  <i /> {light.text}
                  {lighting && <small> · brightness {Math.round(lighting.mean)} · contrast {Math.round(lighting.contrast)}</small>}
                </li>
                <li className={`tone-${handInfo.present ? "ok" : "warn"}`}>
                  <i /> {handInfo.present ? `Hand detected · ${Math.round(handInfo.score * 100)}% confidence` : "No hand detected yet"}
                </li>
                <li className={`tone-${capture.minHandSize ? "ok" : "warn"}`}>
                  <i />
                  {capture.minHandSize
                    ? `Captured · far-guest filter ${(capture.minHandSize * 100).toFixed(1)} · confidence ≥ ${Math.round((capture.minConfidence ?? 0) * 100)}%`
                    : `Hold an open palm · ${Math.round(capture.progress * 100)}%`}
                </li>
              </ul>
              <div className="ev-meter">
                <span style={{ width: `${capture.progress * 100}%` }} />
              </div>
              <div className="ev-calib-actions">
                <button className="ev-btn ev-btn-ghost" onClick={() => setStep(1)}>
                  Skip
                </button>
                <button className="ev-btn ev-btn-primary" onClick={() => setStep(1)} disabled={!capture.minHandSize}>
                  Next
                </button>
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <h2>{reach.progress < 1 / 6 ? "Point and hold still" : "Trace your comfortable reach"}</h2>
              <p>Point with your index finger and move it to every corner you want to reach on the screen. Recording advances only while you point.</p>
              <div className="ev-meter">
                <span style={{ width: `${reach.progress * 100}%` }} />
              </div>
              <p className="ev-small">{reach.box ? "Reach captured — the traced area now maps to the full screen." : `${Math.round(reach.progress * 100)}% recorded`}</p>
              <div className="ev-calib-actions">
                <button className="ev-btn ev-btn-ghost" onClick={restartReach}>
                  Restart
                </button>
                {!required && (
                  <button className="ev-btn ev-btn-ghost" onClick={() => setStep(2)}>
                    Skip
                  </button>
                )}
                <button className="ev-btn ev-btn-primary" onClick={() => setStep(2)} disabled={!reach.box}>
                  Next
                </button>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <h2>Check each gesture</h2>
              <p>Hold each gesture briefly. Any that don’t tick may need better light or a closer position.</p>
              <ul className="ev-test-grid">
                {TESTS.map((tst) => (
                  <li key={tst.pose} className={tested.has(tst.pose) ? "is-done" : handInfo.pose === tst.pose ? "is-live" : ""}>
                    <span>{tested.has(tst.pose) ? "✓" : ""}</span>
                    {tst.label}
                  </li>
                ))}
              </ul>
              <div className="ev-calib-actions">
                <button className="ev-btn ev-btn-ghost" onClick={() => setStep(1)}>
                  Back
                </button>
                <button className="ev-btn ev-btn-primary" onClick={finish} disabled={required && !reach.box}>
                  Finish calibration
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
