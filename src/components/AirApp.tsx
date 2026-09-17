"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ControlBar from "./ControlBar";
import PracticeDesk, { DESKTOPS, type PracticeDeskHandle } from "./PracticeDesk";
import { ConnectAgentDialog, PermissionsDialog, ShortcutsDialog } from "./Dialogs";
import { useHandTracker, type TrackerFrame } from "@/hooks/useHandTracker";
import { GestureEngine, aimAnchor, isUsableCalibration, trackingProfile, type AirAction, type Calibration, type EngineSnapshot } from "@/lib/gestures";
import { CursorAnimator } from "@/lib/cursorAnimator";
import { createStore, useStoreValue, type Store } from "@/lib/liveStore";
import { drawOverlay } from "@/lib/drawOverlay";
import { perf } from "@/lib/perf";
import { PracticeInput } from "@/lib/practiceInput";
import { AgentClient, type AgentAck } from "@/lib/agentClient";
import { floatingPreviewSupported, openFloatingPreview, type FloatingPreviewHandle } from "@/lib/floatingPreview";
import {
  DEFAULT_SETTINGS,
  detectPlatform,
  loadAgentToken,
  loadSettings,
  saveAgentToken,
  saveSettings,
  type StoredSettings,
} from "@/lib/settings";

type Dialog = "shortcuts" | "permissions" | "connect" | null;
type Tone = "ok" | "warn" | "bad" | "idle";

const TRY_STEPS = [
  { id: "aim", label: "Point to aim", hint: "Raise your index finger inside the guide" },
  { id: "click", label: "Close hand to click", hint: "Make a fist over a button" },
  { id: "drag", label: "Pinch to drag", hint: "Pinch a note on Board and move it" },
  { id: "scrollDown", label: "Thumb down to scroll", hint: "Thumb down on AirTube" },
  { id: "scrollUp", label: "Thumb up to scroll back", hint: "Tuck your thumb to stop" },
  { id: "desktop", label: "Palm swipe for desktops", hint: "Open palm, sweep left or right" },
  { id: "windows", label: "Palm in top zone for windows", hint: "Hold an open palm still at the top for 1s" },
  { id: "return", label: "Close hand to return", hint: "Make a fist while windows are shown" },
] as const;
type TryStep = (typeof TRY_STEPS)[number]["id"];

const CALIBRATE_MS = 4000;

function stepFor(action: AirAction): TryStep | null {
  switch (action.type) {
    case "move":
      return "aim";
    case "click":
      return "click";
    case "dragEnd":
      return "drag";
    case "scroll":
      return action.dy > 0 ? "scrollDown" : "scrollUp";
    case "desktop":
      return "desktop";
    case "windows":
      return "windows";
    case "return":
      return "return";
    default:
      return null;
  }
}

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))];
}

export default function AirApp() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const deskRef = useRef<PracticeDeskHandle>(null);

  const [settings, setSettings] = useState<StoredSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [platform, setPlatform] = useState<ReturnType<typeof detectPlatform>>({ os: "other", label: "Computer" });
  const [controlMode, setControlMode] = useState(false);
  const [paused, setPaused] = useState(false);
  // Tracking-rate values live in an external store so only tiny leaf components re-render.
  const live = useMemo(() => createStore<LiveState>({ status: "", handPresent: false, fps: 0 }), []);
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone }>({ text: "READY · practice mode", tone: "idle" });
  const [desktop, setDesktop] = useState(0);
  const [overview, setOverview] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [tryOpen, setTryOpen] = useState(false);
  const [tryDone, setTryDone] = useState<Set<TryStep>>(new Set());
  const [calibration, setCalibration] = useState<{ phase: "countdown" | "still" | "recording"; startedAt: number; progress: number } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewSupported, setPreviewSupported] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Refs mirror state for the per-frame loop (which must not re-subscribe every render).
  const settingsRef = useRef(settings);
  const controlModeRef = useRef(controlMode);
  const pausedRef = useRef(paused);
  const desktopRef = useRef(desktop);
  const tryDoneRef = useRef(tryDone);
  const calibrationRef = useRef(calibration);
  const calibrationSamples = useRef<Array<{ x: number; y: number }>>([]);
  const stillSamples = useRef<Array<{ x: number; y: number; size: number }>>([]);
  // Reset Tracking Session: a fresh calibration is required before gestures act again.
  const [calibrationRequired, setCalibrationRequired] = useState(false);
  const calibrationRequiredRef = useRef(false);
  /** Incremented on reset so in-flight async sequences (e.g. Check actions) stop. */
  const sessionToken = useRef(0);
  const snapshotRef = useRef<EngineSnapshot | null>(null);
  const lastFpsUpdate = useRef(0);
  const previewRef = useRef<FloatingPreviewHandle | null>(null);
  useEffect(() => {
    settingsRef.current = settings;
    controlModeRef.current = controlMode;
    pausedRef.current = paused;
    desktopRef.current = desktop;
    tryDoneRef.current = tryDone;
    calibrationRef.current = calibration;
  });

  const engine = useMemo(() => new GestureEngine({ ...DEFAULT_SETTINGS }), []);
  const agent = useMemo(() => new AgentClient(), []);
  const practice = useMemo(
    () =>
      new PracticeInput(
        (c) => deskRef.current?.setCursor(c),
        (x, y) => deskRef.current?.ripple(x, y),
      ),
    [],
  );

  // Display-rate cursor: tracking samples in, smooth 60 Hz cursor out (practice cursor or real cursor via agent).
  const cursorAnim = useMemo(
    () =>
      new CursorAnimator((x, y, sample, inAnimationFrame, fresh) => {
        if (controlModeRef.current) agent.send({ type: "move", x, y });
        else practice.pointer(x, y);
        if (fresh) perf.cursorWritten(sample.captureT, inAnimationFrame);
      }),
    [agent, practice],
  );

  const agentStatus = useSyncExternalStore(
    (cb) => agent.subscribe(cb),
    () => agent.status,
    () => "disconnected" as const,
  );

  // ---------------------------------------------------------------------------------------------
  // Boot: settings + platform
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    // Browser-only values (localStorage, user agent, PiP support) are read after hydration.
    setSettings(loadSettings());
    setPlatform(detectPlatform());
    setPreviewSupported(floatingPreviewSupported());
    setHydrated(true);
  }, []);

  useEffect(() => {
    engine.settings = settings;
    cursorAnim.predictMs = trackingProfile(settings.sensitivity).predictMs;
    if (hydrated) saveSettings(settings);
  }, [settings, engine, hydrated, cursorAnim]);

  const modeLabel = controlMode
    ? platform.os === "mac"
      ? "MAC CONTROL"
      : `${platform.label.toUpperCase()} CONTROL`
    : "PRACTICE";
  const osTarget = agent.info?.os ?? (platform.os === "mac" ? "macOS" : platform.os === "windows" ? "Windows" : "computer");

  const flashFeedback = useCallback((text: string, tone: Tone = "ok") => setFeedback({ text, tone }), []);

  // ---------------------------------------------------------------------------------------------
  // Action routing
  // ---------------------------------------------------------------------------------------------
  const markTry = useCallback((action: AirAction) => {
    const step = stepFor(action);
    if (!step || tryDoneRef.current.has(step)) return;
    const next = new Set(tryDoneRef.current);
    next.add(step);
    tryDoneRef.current = next;
    setTryDone(next);
  }, []);

  const goDesktop = useCallback((dir: "left" | "right") => {
    const delta = dir === "right" ? 1 : -1;
    const next = desktopRef.current + delta;
    if (next < 0 || next >= DESKTOPS.length) {
      deskRef.current?.bounce(delta as 1 | -1);
      return false;
    }
    desktopRef.current = next;
    setDesktop(next);
    return true;
  }, []);

  const dispatch = useCallback(
    (action: AirAction, fromGesture: boolean) => {
      if (fromGesture) markTry(action);
      else engine.notifyExternal(action, performance.now());

      if (action.type === "move") return; // rendered by the cursor animator at display rate

      if (controlModeRef.current) {
        const id = agent.send(action);
        if (id === null && action.type !== "scroll") {
          flashFeedback("AGENT OFFLINE · reconnecting", "bad");
        }
        return;
      }

      switch (action.type) {
        case "dragStart":
          // Start the drag exactly where the user was pointing when the pinch began.
          cursorAnim.clear();
          practice.pointer(action.x, action.y);
          practice.handle(action);
          break;
        case "click":
        case "dragEnd":
        case "scroll":
          practice.handle(action);
          break;
        case "desktop": {
          const moved = goDesktop(action.dir);
          flashFeedback(moved ? `DESKTOP ${action.dir === "right" ? "→" : "←"} APPLIED · practice` : "NO MORE DESKTOPS · practice", moved ? "ok" : "warn");
          break;
        }
        case "windows":
          setOverview(true);
          flashFeedback("WINDOWS APPLIED · practice");
          break;
        case "return":
          setOverview(false);
          flashFeedback("RETURN APPLIED · practice");
          break;
      }
      if (action.type === "click") flashFeedback("CLICK APPLIED · practice");
      if (action.type === "dragEnd") flashFeedback("DRAG APPLIED · practice");
    },
    [agent, cursorAnim, engine, flashFeedback, goDesktop, markTry, practice],
  );

  useEffect(
    () =>
      agent.onAck((ack: AgentAck) => {
        if (ack.action === "dragStart") return;
        if (ack.ok) flashFeedback(`${ack.detail.toUpperCase()} · ${ack.os} confirmed`, "ok");
        else flashFeedback(`${ack.action.toUpperCase()} FAILED · ${ack.detail}`, "bad");
      }),
    [agent, flashFeedback],
  );

  // Leave control mode if the agent reports a pairing error.
  useEffect(() => {
    if (controlMode && agentStatus === "error" && (agent.lastError?.code === "bad-token" || agent.lastError?.code === "locked")) {
      setControlMode(false);
      flashFeedback("AGENT REJECTED PAIRING · back to practice", "bad");
    } else if (controlMode && agentStatus === "connecting") {
      flashFeedback("AGENT RECONNECTING…", "warn");
    }
  }, [agent, agentStatus, controlMode, flashFeedback]);

  // ---------------------------------------------------------------------------------------------
  // Per-frame
  // ---------------------------------------------------------------------------------------------
  const finishCalibration = useCallback(() => {
    const samples = calibrationSamples.current;
    calibrationSamples.current = [];
    setCalibration(null);
    if (samples.length < 20) {
      setNotice("Calibration needs your pointing hand in view. Try again.");
      return;
    }
    const xs = samples.map((s) => s.x);
    const ys = samples.map((s) => s.y);
    let x0 = percentile(xs, 0.05);
    let x1 = percentile(xs, 0.95);
    let y0 = percentile(ys, 0.05);
    let y1 = percentile(ys, 0.95);
    const padX = Math.max(0, 0.3 - (x1 - x0)) / 2 + (x1 - x0) * 0.04;
    const padY = Math.max(0, 0.24 - (y1 - y0)) / 2 + (y1 - y0) * 0.04;
    x0 = Math.max(0, x0 + padX * -1);
    x1 = Math.min(1, x1 + padX);
    y0 = Math.max(0, y0 - padY);
    y1 = Math.min(1, y1 + padY);
    // Hand size and jitter measured while holding still: enable distance compensation and seed the dead-zone.
    const still = stillSamples.current;
    stillSamples.current = [];
    const cal: Calibration = { x0, y0, x1, y1 };
    if (still.length >= 10) {
      const sizes = still.map((p) => p.size).sort((a, b) => a - b);
      cal.handSize = sizes[Math.floor(sizes.length / 2)];
      const mx = still.reduce((a, p) => a + p.x, 0) / still.length;
      const my = still.reduce((a, p) => a + p.y, 0) / still.length;
      const sdFrame = Math.sqrt(still.reduce((a, p) => a + (p.x - mx) ** 2 + (p.y - my) ** 2, 0) / still.length);
      cal.noise = Math.min(0.006, sdFrame / Math.max(0.1, x1 - x0));
    }
    engine.reset();
    calibrationRequiredRef.current = false;
    setCalibrationRequired(false);
    setSettings((s) => ({ ...s, calibration: cal, sensitivity: 0.5 }));
    setNotice("Calibrated · the corners of your traced area now reach the corners of the screen.");
  }, [engine]);

  const onFrame = useCallback(
    (frame: TrackerFrame) => {
      const pipelineStart = performance.now();
      const { snapshot: snap, actions } = engine.update(frame.landmarks, frame.t, { score: frame.score });
      const cal = calibrationRef.current;
      let shown = snap;

      if (cal) {
        const elapsed = frame.t - cal.startedAt;
        if (cal.phase === "countdown" && elapsed >= 2000) {
          const next = { phase: "still" as const, startedAt: frame.t, progress: 0 };
          calibrationRef.current = next;
          stillSamples.current = [];
          setCalibration(next);
        } else if (cal.phase === "still") {
          if (snap.hand && snap.pose === "point") {
            const a = aimAnchor(snap.hand);
            stillSamples.current.push({ x: a.x, y: a.y, size: frame.handSize });
          }
          if (elapsed >= 1500) {
            const next = { phase: "recording" as const, startedAt: frame.t, progress: 0 };
            calibrationRef.current = next;
            setCalibration(next);
          }
        } else if (cal.phase === "recording") {
          if (snap.hand) {
            const a = aimAnchor(snap.hand);
            calibrationSamples.current.push({ x: a.x, y: a.y });
          }
          const progress = Math.min(1, elapsed / CALIBRATE_MS);
          if (progress >= 1) finishCalibration();
          else if (progress - cal.progress > 0.02) setCalibration({ ...cal, progress });
        }
        shown = {
          ...snap,
          status:
            cal.phase === "countdown"
              ? "Calibrate · get ready to point"
              : cal.phase === "still"
                ? "Calibrate · hold your pointing hand still"
                : "Calibrate · trace your comfortable range",
        };
      } else if (pausedRef.current) {
        shown = { ...snap, status: "Paused · gestures are ignored" };
      } else if (calibrationRequiredRef.current) {
        shown = { ...snap, status: "Tracking reset · calibrate to continue" };
      } else {
        for (const action of actions) dispatch(action, true);
        if (snap.cursor && actions.some((a) => a.type === "move")) {
          cursorAnim.push({
            x: snap.cursor.x,
            y: snap.cursor.y,
            vx: snap.cursorVelocity.x,
            vy: snap.cursorVelocity.y,
            rx: snap.cursorRaw?.x,
            ry: snap.cursorRaw?.y,
            t: performance.now(),
            captureT: frame.captureT,
          });
        }
        if (!snap.handPresent) {
          cursorAnim.clear();
          if (!controlModeRef.current) practice.hide();
        }
      }

      if (frame.otherHandOnly && !snap.handPresent) {
        shown = { ...shown, status: `Only your ${settingsRef.current.hand === "left" ? "right" : "left"} hand is visible · Hand is set to ${settingsRef.current.hand}` };
      }

      snapshotRef.current = shown;
      const canvas = canvasRef.current;
      const video = videoRef.current;
      if (canvas && video && video.videoWidth) {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        drawOverlay(canvas, shown, { paused: pausedRef.current });
      }

      live.set({ status: shown.status, handPresent: shown.handPresent });
      if (frame.readyT - lastFpsUpdate.current > 500) {
        lastFpsUpdate.current = frame.readyT;
        live.set({ fps: Math.round(frame.fps) });
      }
      perf.pipelineTime(performance.now() - pipelineStart);
    },
    [cursorAnim, dispatch, engine, finishCalibration, live, practice],
  );

  const tracker = useHandTracker({ videoRef, handPreference: settings.hand, onFrame });

  useEffect(() => {
    practice.attach(deskRef.current?.stage ?? null);
  });

  useEffect(() => {
    if (tracker.state !== "running") {
      engine.reset();
      practice.hide();
      cursorAnim.clear();
      snapshotRef.current = null;
      live.set({ status: "", handPresent: false, fps: 0 });
      if (canvasRef.current) drawOverlay(canvasRef.current, null, { paused: false });
    }
  }, [tracker.state, engine, practice, cursorAnim, live]);

  // ---------------------------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------------------------
  const toggleCamera = useCallback(() => {
    if (tracker.state === "idle" || tracker.state === "error") void tracker.start();
    else tracker.stop();
  }, [tracker]);

  const enterControl = useCallback(async () => {
    if (platform.os === "mobile") {
      setNotice("Computer control needs a desktop browser with the local agent.");
      return;
    }
    const token = loadAgentToken();
    if (token) {
      try {
        await agent.connect(token);
        practice.hide();
        setOverview(false);
        setControlMode(true);
        flashFeedback(`CONNECTED · ${agent.info?.os ?? "agent"} ready`, "ok");
        return;
      } catch {
        /* fall through to dialog */
      }
    }
    setDialog("connect");
  }, [agent, flashFeedback, platform.os, practice]);

  const toggleMode = useCallback(() => {
    if (controlModeRef.current) {
      agent.disconnect();
      setControlMode(false);
      flashFeedback("RETURNED TO PRACTICE", "idle");
    } else {
      void enterControl();
    }
  }, [agent, enterControl, flashFeedback]);

  const togglePause = useCallback(() => {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    if (next && controlModeRef.current) agent.send({ type: "release" });
    if (next) {
      practice.hide();
      cursorAnim.clear();
    }
    flashFeedback(next ? "PAUSED" : "RESUMED", next ? "warn" : "ok");
  }, [agent, cursorAnim, flashFeedback, practice]);

  const checkActions = useCallback(async () => {
    if (controlModeRef.current) {
      if (agent.send({ type: "check" }) === null) flashFeedback("AGENT OFFLINE · reconnecting", "bad");
      else flashFeedback("CHECKING ACTIONS…", "warn");
      return;
    }
    // Practice self-test: run each desktop action on the sandbox. Stops if tracking is reset meanwhile.
    const token = sessionToken.current;
    const wait = async (ms: number) => {
      await new Promise((r) => setTimeout(r, ms));
      if (token !== sessionToken.current) throw new Error("reset");
    };
    const start = desktopRef.current;
    const dir = start < DESKTOPS.length - 1 ? "right" : "left";
    const back = dir === "right" ? "left" : "right";
    flashFeedback("CHECKING ACTIONS · practice", "warn");
    try {
      dispatch({ type: "desktop", dir }, false);
      await wait(650);
      dispatch({ type: "desktop", dir: back }, false);
      await wait(650);
      dispatch({ type: "windows" }, false);
      await wait(900);
      dispatch({ type: "return" }, false);
      await wait(400);
      flashFeedback("ACTIONS VERIFIED · practice", "ok");
    } catch {
      /* tracking was reset during the check */
    }
  }, [agent, dispatch, flashFeedback]);

  const togglePreview = useCallback(async () => {
    if (previewRef.current) {
      previewRef.current.close();
      previewRef.current = null;
      setPreviewOpen(false);
      return;
    }
    const video = videoRef.current;
    const overlay = canvasRef.current;
    if (!video || !overlay) return;
    if (tracker.state !== "running") {
      setNotice("Start the camera first, then open the floating preview.");
      return;
    }
    try {
      previewRef.current = await openFloatingPreview({
        video,
        overlay,
        getStatus: () => `${controlModeRef.current ? "LIVE" : "PRACTICE"} · ${snapshotRef.current?.status ?? "starting"}`,
        onClose: () => {
          previewRef.current = null;
          setPreviewOpen(false);
        },
      });
      setPreviewOpen(true);
    } catch (err) {
      setNotice(`Floating preview failed: ${(err as Error).message}`);
    }
  }, [tracker.state]);

  const toggleCalibrate = useCallback(() => {
    if (calibrationRef.current) {
      calibrationSamples.current = [];
      setCalibration(null);
      return;
    }
    if (tracker.state !== "running") {
      void tracker.start();
      setNotice("Camera starting — press Calibrate again once your hand is visible.");
      return;
    }
    calibrationSamples.current = [];
    setCalibration({ phase: "countdown", startedAt: performance.now(), progress: 0 });
  }, [tracker]);

  /**
   * Reset Tracking Session — runtime state only (filters, landmarks, prediction, cursor anchor, pending
   * click/drag/scroll, debounce, calibration reference). Settings and saved configuration are untouched.
   */
  const resetTracking = useCallback(() => {
    sessionToken.current++;
    engine.resetSession();
    cursorAnim.clear();
    practice.hide(); // ends a practice drag without clicking
    if (controlModeRef.current) agent.send({ type: "reset" }); // agent drops queued actions and releases the button
    calibrationSamples.current = [];
    stillSamples.current = [];
    calibrationRef.current = null;
    setCalibration(null);
    setOverview(false);
    calibrationRequiredRef.current = true;
    setCalibrationRequired(true);
    live.set({ status: "Point and hold still", handPresent: false });
    flashFeedback("TRACKING RESET · point and hold still", "warn");
    if (tracker.state === "running") {
      const next = { phase: "countdown" as const, startedAt: performance.now(), progress: 0 };
      calibrationRef.current = next;
      setCalibration(next);
    } else {
      setNotice("Tracking reset. Start the camera, then calibrate.");
    }
  }, [agent, cursorAnim, engine, flashFeedback, live, practice, tracker.state]);

  const useSavedCalibration = useCallback(() => {
    // Restores the saved hand-size/noise reference (distance compensation). The hold-still gate stays closed.
    if (!engine.restoreSavedCalibration()) {
      setNotice("No usable saved calibration (hand-size reference missing or invalid). Please run Calibrate.");
      return;
    }
    calibrationRequiredRef.current = false;
    setCalibrationRequired(false);
    setNotice("Saved calibration restored. Point and hold still to start.");
  }, [engine]);

  // Close the preview & agent on unmount.
  useEffect(
    () => () => {
      previewRef.current?.close();
      agent.disconnect();
    },
    [agent],
  );

  // Auto-dismiss notices.
  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(id);
  }, [notice]);

  // ---------------------------------------------------------------------------------------------
  // Keyboard shortcuts: ⌃⌥⌘ on Mac, Ctrl+Alt elsewhere
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const combo = e.ctrlKey && e.altKey && (platform.os === "mac" ? e.metaKey : true);
      if (!combo) return;
      const key = e.code;
      const handlers: Record<string, () => void> = {
        KeyP: togglePause,
        KeyC: toggleCamera,
        KeyM: toggleMode,
        KeyF: () => void togglePreview(),
        KeyK: toggleCalibrate,
        KeyR: resetTracking,
        ArrowLeft: () => dispatch({ type: "desktop", dir: "left" }, false),
        ArrowRight: () => dispatch({ type: "desktop", dir: "right" }, false),
        ArrowUp: () => dispatch({ type: "windows" }, false),
        ArrowDown: () => dispatch({ type: "return" }, false),
      };
      const handler = handlers[key];
      if (handler) {
        e.preventDefault();
        handler();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dispatch, platform.os, resetTracking, toggleCalibrate, toggleCamera, toggleMode, togglePause, togglePreview]);

  // ---------------------------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------------------------
  const running = tracker.state === "running";
  const idleStatus =
    tracker.state === "requesting"
      ? "Requesting camera…"
      : tracker.state === "loading"
        ? "Loading hand tracking…"
        : tracker.state === "error"
          ? "Camera unavailable"
          : "Camera off · press Start camera";
  const liveStatus = running ? <LiveStatus store={live} /> : idleStatus;
  const liveTag = paused ? "PAUSED" : controlMode ? "LIVE" : "PRACTICE";

  return (
    <div className="air">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <i />
          </span>
          <span>
            <b>JARVIS</b> Air
          </span>
          <span className="muted"> · on-device gesture control</span>
        </div>
        <div className="topbar-chips">
          <Link className="chip-status chip-link" href="/event" title="Fullscreen gesture experiences for LED screens and events">
            Event Experience Mode →
          </Link>
          <span className={`chip-status ${controlMode ? "is-live" : ""}`}>{modeLabel}</span>
          <span className={`chip-status agent-${agentStatus}`} title={agent.lastError?.message}>
            <i /> Agent {agentStatus === "connected" ? `· ${agent.info?.os}` : agentStatus}
          </span>
        </div>
      </header>

      <section className="hero">
        <h1 className="hero-title">
          AIR<span className="hero-dot">.</span>
        </h1>
        <p className="hero-sub">Your hands. Your interface.</p>
        <p className="hero-status mono" aria-live="polite">
          <span className="prompt">&gt;</span> {liveStatus}
          <span className="caret" aria-hidden />
        </p>
      </section>

      <main className="layout">
        <section className="panel camera-panel" aria-label="Camera and controls">
          <CameraFrame store={live} running={running}>
            <video ref={videoRef} className="camera-video" playsInline muted aria-label="Camera preview" />
            <canvas ref={canvasRef} className="camera-overlay" aria-hidden />

            {running && (
              <div className={`live-pill ${paused ? "is-paused" : ""}`}>
                <span className="live-dot" aria-hidden />
                <b>{liveTag}</b> · {liveStatus}
              </div>
            )}

            {!running && (
              <div className="camera-empty">
                {tracker.state === "requesting" || tracker.state === "loading" ? (
                  <>
                    <span className="spinner" aria-hidden />
                    <p>{tracker.state === "requesting" ? "Waiting for camera permission…" : "Loading on-device hand tracking…"}</p>
                  </>
                ) : tracker.state === "error" && tracker.error ? (
                  <>
                    <span className="empty-icon bad" aria-hidden>
                      !
                    </span>
                    <p className="empty-title">Camera unavailable</p>
                    <p className="muted">{tracker.error.message}</p>
                    <div className="empty-actions">
                      {tracker.error.kind !== "insecure" && tracker.error.kind !== "unsupported" && (
                        <button className="btn btn-primary" onClick={() => void tracker.start()}>
                          Try again
                        </button>
                      )}
                      <button className="btn" onClick={() => setDialog("permissions")}>
                        Permissions
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="empty-ring" aria-hidden>
                      <i />
                    </span>
                    <p className="empty-title">Start the camera to use your hands</p>
                    <p className="muted">Hand tracking runs entirely on this device. Video is never uploaded.</p>
                    <button className="btn btn-primary" onClick={() => void tracker.start()}>
                      Start camera
                    </button>
                  </>
                )}
              </div>
            )}

            {calibration && (
              <div className="calibrate">
                {calibration.phase === "countdown" ? (
                  <>
                    <p className="calibrate-title">Calibrate</p>
                    <p>Point with your index finger. First hold it still, then trace the full area you can comfortably reach.</p>
                  </>
                ) : calibration.phase === "still" ? (
                  <>
                    <p className="calibrate-title">Hold still</p>
                    <p>Keep your pointing hand still for a moment. This measures your distance and the camera noise.</p>
                  </>
                ) : (
                  <>
                    <p className="calibrate-title">Trace your range</p>
                    <p>Move your fingertip to every corner you want to reach.</p>
                    <div className="calibrate-bar">
                      <span style={{ width: `${calibration.progress * 100}%` }} />
                    </div>
                  </>
                )}
              </div>
            )}
            {calibrationRequired && !calibration && (
              <div className="calibrate is-required" role="alert">
                <p className="calibrate-title">Tracking reset</p>
                <p>Point and hold still, then run a fresh calibration.</p>
                <div className="calibrate-actions">
                  <button className="btn btn-primary" onClick={toggleCalibrate}>
                    Calibrate now
                  </button>
                  <button
                    className="btn"
                    onClick={useSavedCalibration}
                    disabled={!isUsableCalibration(settings.calibration)}
                    title={isUsableCalibration(settings.calibration) ? undefined : "No usable saved calibration — please calibrate"}
                  >
                    Skip · use saved
                  </button>
                </div>
              </div>
            )}
          </CameraFrame>

          <ControlBar
            fps={<FpsValue store={live} />}
            modeLabel={modeLabel}
            feedback={feedback.text}
            feedbackTone={feedback.tone}
            trackerState={tracker.state}
            controlMode={controlMode}
            controlLabel={platform.label}
            controlAvailable={platform.os !== "mobile"}
            paused={paused}
            tryOpen={tryOpen}
            previewOpen={previewOpen}
            previewSupported={previewSupported}
            isMac={platform.os === "mac"}
            hand={settings.hand}
            sensitivity={settings.sensitivity}
            scrollSpeed={settings.scrollSpeed}
            calibrating={!!calibration}
            onDesktop={(dir) => dispatch({ type: "desktop", dir }, false)}
            onWindows={() => dispatch({ type: "windows" }, false)}
            onReturn={() => dispatch({ type: "return" }, false)}
            onToggleCamera={toggleCamera}
            onToggleMode={toggleMode}
            onTogglePause={togglePause}
            onToggleTry={() => setTryOpen((o) => !o)}
            onCheck={() => void checkActions()}
            onTogglePreview={() => void togglePreview()}
            onPermissions={() => setDialog("permissions")}
            onHand={(hand) => setSettings((s) => ({ ...s, hand }))}
            onSensitivity={(sensitivity) => setSettings((s) => ({ ...s, sensitivity }))}
            onScrollSpeed={(scrollSpeed) => setSettings((s) => ({ ...s, scrollSpeed }))}
            onCalibrate={toggleCalibrate}
            onResetTracking={resetTracking}
            onShortcuts={() => setDialog("shortcuts")}
          />
        </section>

        <PracticeDesk
          ref={deskRef}
          desktop={desktop}
          overview={overview}
          controlMode={controlMode}
          controlLabel={platform.label}
          onSelectDesktop={(i) => {
            desktopRef.current = i;
            setDesktop(i);
          }}
          onCloseOverview={() => {
            setOverview(false);
            engine.notifyExternal({ type: "return" }, performance.now());
          }}
        >
          {tryOpen && (
            <aside className="try" aria-label="Try controls">
              <div className="try-head">
                <strong>Try controls</strong>
                <span className="muted small">
                  {tryDone.size}/{TRY_STEPS.length}
                </span>
                <button className="icon-btn" onClick={() => setTryOpen(false)} aria-label="Close try controls">
                  ✕
                </button>
              </div>
              <ol className="try-list">
                {TRY_STEPS.map((s) => (
                  <li key={s.id} className={tryDone.has(s.id) ? "is-done" : ""}>
                    <span className="try-check" aria-hidden>
                      {tryDone.has(s.id) ? "✓" : ""}
                    </span>
                    <span>
                      <b>{s.label}</b>
                      <small>{s.hint}</small>
                    </span>
                  </li>
                ))}
              </ol>
              {tryDone.size === TRY_STEPS.length ? (
                <p className="try-done">All controls learned — you’re ready to control your {platform.label}.</p>
              ) : (
                !running && (
                  <button className="btn btn-primary" onClick={() => void tracker.start()}>
                    Start camera
                  </button>
                )
              )}
              <button className="link-btn" onClick={() => setTryDone(new Set())}>
                Reset progress
              </button>
            </aside>
          )}
        </PracticeDesk>
      </main>

      {notice && (
        <div className="toast" role="status">
          {notice}
          <button className="icon-btn" onClick={() => setNotice(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      {dialog === "shortcuts" && <ShortcutsDialog onClose={() => setDialog(null)} isMac={platform.os === "mac"} />}
      {dialog === "permissions" && (
        <PermissionsDialog
          onClose={() => setDialog(null)}
          onRequestCamera={() => {
            setDialog(null);
            void tracker.start();
          }}
          agentStatus={agentStatus}
          agentAccessibility={agent.info?.accessibility}
          agentOs={agent.info?.os}
          platformOs={platform.os}
        />
      )}
      {dialog === "connect" && (
        <ConnectAgentDialog
          onClose={() => setDialog(null)}
          agent={agent}
          initialToken={loadAgentToken()}
          controlLabel={platform.label}
          onConnected={(token) => {
            saveAgentToken(token);
            setDialog(null);
            practice.hide();
            setOverview(false);
            setControlMode(true);
            flashFeedback(`CONNECTED · ${agent.info?.os ?? osTarget} ready`, "ok");
            if (agent.info?.os === "macOS" && agent.info.accessibility === false) setDialog("permissions");
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// Leaf components subscribed to tracking-rate values
// ---------------------------------------------------------------------------------------------------

interface LiveState {
  status: string;
  handPresent: boolean;
  fps: number;
}

function LiveStatus({ store }: { store: Store<LiveState> }) {
  const status = useStoreValue(store, (s) => s.status);
  return <>{status || "Starting…"}</>;
}

function FpsValue({ store }: { store: Store<LiveState> }) {
  return <>{useStoreValue(store, (s) => s.fps)}</>;
}

function CameraFrame({ store, running, children }: { store: Store<LiveState>; running: boolean; children: React.ReactNode }) {
  const hand = useStoreValue(store, (s) => s.handPresent);
  return <div className={`camera ${running ? "is-running" : ""} ${hand ? "has-hand" : ""}`}>{children}</div>;
}
