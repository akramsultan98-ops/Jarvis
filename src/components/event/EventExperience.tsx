"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHandTracker, type TrackerFrame } from "@/hooks/useHandTracker";
import { GestureEngine, trackingProfile, type Landmark } from "@/lib/gestures";
import { perf } from "@/lib/perf";
import { LOW_LATENCY_FLOOR, QualityGovernor, applyQualityLevel } from "@/event/quality";
import DisplayCalibration from "./DisplayCalibration";
import { drawOverlay } from "@/lib/drawOverlay";
import { EventController, type EngagementState, type EventCommand } from "@/event/controller";
import { StageRenderer, IDLE_POINTER } from "@/event/stage";
import { createScenes, type SceneCaption } from "@/event/scenes";
import {
  DEFAULT_EVENT_SETTINGS,
  STRICT_CLICK_CONFIRM_MS,
  loadEventSettings,
  saveEventSettings,
  type EventSettings,
} from "@/event/settings";
import EventCalibration, { type LatestFrame } from "./EventCalibration";
import OperatorPanel, { type OperatorStats } from "./OperatorPanel";

type Phase = "landing" | "calibrating" | "live";

const ESC_HOLD_MS = 1500;
const EVENT_OVERLAY_LABELS = { topZone: "MENU", swipe: "SCENE" };
const RETRY_SECONDS = 5;

interface PointerView {
  label: string;
  engagement: EngagementState;
  pose: string;
}

export default function EventExperience() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /** Quality actually applied to the stage (governor level after the low-latency floor). */
  const effectiveRef = useRef({ level: 0, quality: DEFAULT_EVENT_SETTINGS.quality, renderScale: 1 });
  /** Interaction-area aspect ratio (width / height), for uniform cursor gain on any wall shape. */
  const displayAspectRef = useRef(16 / 9);
  const [displayCalibOpen, setDisplayCalibOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const overviewCardsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const stageRef = useRef<StageRenderer | null>(null);

  const [settings, setSettings] = useState<EventSettings>(DEFAULT_EVENT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [phase, setPhase] = useState<Phase>("landing");
  const [sceneIndex, setSceneIndex] = useState(0);
  const [caption, setCaption] = useState<SceneCaption | null>(null);
  const [pointerView, setPointerView] = useState<PointerView>({ label: "", engagement: "searching", pose: "none" });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [operatorOpen, setOperatorOpen] = useState(false);
  const [exitConfirm, setExitConfirm] = useState(false);
  const [gesturesPaused, setGesturesPaused] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [escHold, setEscHold] = useState(0);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const [cursorHidden, setCursorHidden] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [qualityLevel, setQualityLevel] = useState(0);
  const governor = useMemo(() => new QualityGovernor(), []);

  const engine = useMemo(() => new GestureEngine({ ...DEFAULT_EVENT_SETTINGS }), []);
  const controller = useMemo(() => new EventController(DEFAULT_EVENT_SETTINGS.gestures), []);
  const scenes = useMemo(() => (typeof window === "undefined" ? [] : createScenes()), []);
  const sceneTitles = useMemo(() => ["Genesis", "Showcase", "Global Pulse", "Light Canvas"], []);

  // Refs for the per-frame loop.
  const settingsRef = useRef(settings);
  const phaseRef = useRef(phase);
  const overviewRef = useRef(overviewOpen);
  const highlightRef = useRef(highlight);
  const pausedRef = useRef(gesturesPaused);
  const latestRef = useRef<LatestFrame | null>(null);
  const lastHoverRef = useRef<{ x: number; y: number } | null>(null);
  /** Set by Reset Tracking: a fresh calibration must complete before the experience responds again. */
  const calibrationRequiredRef = useRef(false);
  const pointerViewRef = useRef(pointerView);
  const statsRef = useRef({ trackerFps: 0, score: 0, handSize: 0, handCount: 0, lastCommand: "" });
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  useEffect(() => {
    settingsRef.current = settings;
    phaseRef.current = phase;
    overviewRef.current = overviewOpen;
    highlightRef.current = highlight;
    pausedRef.current = gesturesPaused;
  });

  const notify = useCallback((text: string) => setToast(text), []);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(id);
  }, [toast]);

  // ---------------------------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    const loaded = loadEventSettings();
    setSettings(loaded);
    setHydrated(true);
  }, []);

  const updateSettings = useCallback((patch: Partial<EventSettings>) => {
    setSettings((s) => ({ ...s, ...patch }));
  }, []);

  useEffect(() => {
    const lowLatency = settings.performanceMode === "low-latency";
    engine.settings = {
      sensitivity: settings.sensitivity,
      scrollSpeed: settings.scrollSpeed,
      calibration: settings.calibration,
      clickConfirmMs: settings.strictClicks ? STRICT_CLICK_CONFIRM_MS : undefined,
    };
    // Low latency: maximum (still overshoot-bounded) prediction and a shorter hand-acquire delay.
    stageRef.current?.setPrediction(trackingProfile(lowLatency ? 1 : settings.sensitivity).predictMs);
    controller.settings = lowLatency
      ? { ...settings.gestures, acquireMs: Math.min(settings.gestures.acquireMs, 150) }
      : settings.gestures;
    const stage = stageRef.current;
    if (stage) {
      const level = Math.max(lowLatency ? LOW_LATENCY_FLOOR : 0, settings.adaptiveQuality ? qualityLevel : 0);
      const effective = applyQualityLevel(level, settings.quality, settings.renderScale);
      effectiveRef.current = { level, ...effective };
      stage.setTheme({ hue: settings.accentHue, brandTitle: settings.brandTitle, tagline: settings.tagline, quality: effective.quality });
      stage.setRenderScale(effective.renderScale);
      stage.setCursorScale(settings.cursorScale);
      stage.setActionFeedback(settings.actionFeedback);
      stage.setTransitionMs(lowLatency ? 450 : 950);
    }
    if (hydrated) saveEventSettings(settings);
  }, [settings, engine, controller, hydrated, qualityLevel]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) displayAspectRef.current = r.width / r.height;
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Adaptive quality: keep hand tracking responsive when scenes and detection compete for the GPU.
  useEffect(() => {
    if (phase !== "live" || !settings.adaptiveQuality) {
      governor.reset();
      setQualityLevel(0);
      return;
    }
    const id = setInterval(() => {
      if (trackerRef.current.state !== "running") return;
      const st = perf.stats();
      if (governor.update({ trackingFps: st.trackingFps, renderFrameP95: st.renderFrameMs.p95, now: performance.now() })) {
        setQualityLevel(governor.level);
      }
    }, 1500);
    return () => clearInterval(id);
  }, [phase, settings.adaptiveQuality, governor]);

  // ---------------------------------------------------------------------------------------------
  // Stage
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !hydrated || stageRef.current) return;
    const s = settingsRef.current;
    const stage = new StageRenderer(
      canvas,
      scenes,
      { hue: s.accentHue, brandTitle: s.brandTitle, tagline: s.tagline, quality: s.quality },
      (i) => setSceneIndex(i),
    );
    stage.setRenderScale(s.renderScale);
    stage.index = Math.min(scenes.length - 1, Math.max(0, s.startScene));
    setSceneIndex(stage.index);
    stage.start();
    stageRef.current = stage;
    return () => {
      stage.stop();
      stageRef.current = null;
    };
  }, [hydrated, scenes]);

  // Caption polling (cheap; captions change on commands and over time).
  useEffect(() => {
    let last = "";
    const id = setInterval(() => {
      const stage = stageRef.current;
      if (!stage) return;
      const c = stage.scenes[stage.index].caption();
      const key = JSON.stringify(c);
      if (key !== last) {
        last = key;
        setCaption(c);
      }
    }, 200);
    return () => clearInterval(id);
  }, []);

  // ---------------------------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------------------------
  const closeOverview = useCallback(() => {
    overviewRef.current = false;
    setOverviewOpen(false);
    setHighlight(-1);
    engine.notifyExternal({ type: "return" }, performance.now());
  }, [engine]);

  const openOverview = useCallback(() => {
    const stage = stageRef.current;
    overviewRef.current = true;
    setOverviewOpen(true);
    const current = stage?.index ?? 0;
    highlightRef.current = current;
    lastHoverRef.current = null;
    setHighlight(current);
    engine.notifyExternal({ type: "windows" }, performance.now());
  }, [engine]);

  const goScene = useCallback(
    (i: number, dir?: 1 | -1) => {
      stageRef.current?.goTo(i, dir);
      engine.notifyExternal({ type: "return" }, performance.now());
    },
    [engine],
  );

  const handleCommand = useCallback(
    (cmd: EventCommand) => {
      const stage = stageRef.current;
      if (!stage) return;
      statsRef.current.lastCommand = cmd.type + ("dir" in cmd ? ` ${cmd.dir}` : "step" in cmd ? ` ${cmd.step}` : "");

      if (overviewRef.current) {
        switch (cmd.type) {
          case "select":
          case "back": {
            const h = highlightRef.current;
            if (h >= 0) {
              goScene(h);
              closeOverview();
            } else if (cmd.type === "back") closeOverview();
            break;
          }
          case "navigate": {
            const n = stage.scenes.length;
            const next = ((highlightRef.current < 0 ? stage.index : highlightRef.current) + cmd.step + n) % n;
            highlightRef.current = next;
            setHighlight(next);
            break;
          }
          case "scene":
            closeOverview();
            stage.step(cmd.dir);
            break;
        }
        return;
      }

      switch (cmd.type) {
        case "scene":
          stage.step(cmd.dir);
          engine.notifyExternal({ type: "return" }, performance.now());
          break;
        case "overview":
          openOverview();
          break;
        case "back":
          stage.back();
          break;
        default:
          stage.send(cmd);
      }
    },
    [closeOverview, engine, goScene, openOverview],
  );

  // ---------------------------------------------------------------------------------------------
  // Tracking
  // ---------------------------------------------------------------------------------------------
  const onFrame = useCallback(
    (frame: TrackerFrame) => {
      const s = settingsRef.current;
      let landmarks: Landmark[] | null = frame.landmarks;
      // The engine mirrors (selfie view). For a non-mirrored install, pre-flip so the two cancel out.
      if (landmarks && !s.mirror) landmarks = landmarks.map((p) => ({ x: 1 - p.x, y: p.y, z: p.z }));

      const pipelineStart = performance.now();
      if (s.uniformGain && videoRef.current?.videoWidth) {
        engine.settings.displayAspect = displayAspectRef.current;
        engine.settings.cameraAspect = videoRef.current.videoWidth / videoRef.current.videoHeight;
      } else {
        engine.settings.displayAspect = undefined;
      }
      const { snapshot, actions } = engine.update(landmarks, frame.t, { score: frame.score });
      latestRef.current = { snapshot, frame };
      statsRef.current.trackerFps = frame.fps;
      statsRef.current.score = frame.score;
      statsRef.current.handSize = frame.handSize;
      statsRef.current.handCount = frame.handCount;

      const stage = stageRef.current;
      const live = phaseRef.current === "live";
      if (live && stage) {
        const out = controller.update({
          snapshot,
          actions: pausedRef.current ? [] : actions,
          score: frame.score,
          handSize: frame.handSize,
          t: frame.t,
        });
        stage.setCaptureTime(frame.captureT);
        stage.pointer = out.pointer;
        for (const cmd of out.commands) handleCommand(cmd);

        // Overview hover.
        if (overviewRef.current && out.pointer.x !== null && out.pointer.y !== null && out.pointer.engagement === "active") {
          // Hover only overrides the (thumb-driven) highlight when the pointer actually moves.
          const last = lastHoverRef.current;
          if (!last || Math.hypot(out.pointer.x - last.x, out.pointer.y - last.y) > 0.012) {
            lastHoverRef.current = { x: out.pointer.x, y: out.pointer.y };
            const area = rootRef.current?.getBoundingClientRect();
            const px = (area?.left ?? 0) + out.pointer.x * (area?.width ?? window.innerWidth);
            const py = (area?.top ?? 0) + out.pointer.y * (area?.height ?? window.innerHeight);
            const hit = overviewCardsRef.current.findIndex((el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              return px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
            });
            if (hit !== highlightRef.current) {
              highlightRef.current = hit;
              setHighlight(hit);
            }
          }
        }

        const label = pausedRef.current ? "Gestures paused by operator" : out.pointer.label;
        const prev = pointerViewRef.current;
        if (prev.label !== label || prev.engagement !== out.pointer.engagement || prev.pose !== out.pointer.pose) {
          const next = { label, engagement: out.pointer.engagement, pose: out.pointer.pose };
          pointerViewRef.current = next;
          setPointerView(next);
        }
      }

      const preview = previewCanvasRef.current;
      const video = videoRef.current;
      // Low-latency mode skips the preview overlay drawing to keep the main thread and GPU free.
      if (preview && video && video.videoWidth && s.showCameraPreview && live && s.performanceMode !== "low-latency") {
        if (preview.width !== video.videoWidth) {
          preview.width = video.videoWidth;
          preview.height = video.videoHeight;
        }
        drawOverlay(preview, snapshot, { paused: pausedRef.current, labels: EVENT_OVERLAY_LABELS });
      }
      perf.pipelineTime(performance.now() - pipelineStart);
    },
    [controller, engine, handleCommand],
  );

  const tracker = useHandTracker({
    videoRef,
    handPreference: settings.hand,
    onFrame,
    deviceId: settings.deviceId || undefined,
    selection: settings.followNearest ? "largest" : "stable",
    confidence: {
      detection: settings.detectionConfidence,
      presence: Math.max(0.3, settings.detectionConfidence - 0.05),
      tracking: settings.trackingConfidence,
    },
  });
  const trackerRef = useRef(tracker);
  useEffect(() => {
    trackerRef.current = tracker;
  });

  // Restart the camera when the operator picks another device.
  const deviceRef = useRef(settings.deviceId);
  useEffect(() => {
    if (!hydrated || deviceRef.current === settings.deviceId) return;
    deviceRef.current = settings.deviceId;
    const t = trackerRef.current;
    if (t.state !== "idle") {
      t.stop();
      setTimeout(() => void trackerRef.current.start(), 50);
    }
  }, [settings.deviceId, hydrated]);

  // Auto-retry the camera during a live event.
  useEffect(() => {
    if (tracker.state !== "error" || phase === "landing") {
      setRetryIn(null);
      return;
    }
    const kind = tracker.error?.kind;
    if (kind === "insecure" || kind === "unsupported") return;
    let remaining = RETRY_SECONDS;
    setRetryIn(remaining);
    const id = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(id);
        setRetryIn(null);
        void trackerRef.current.start();
      } else setRetryIn(remaining);
    }, 1000);
    return () => clearInterval(id);
  }, [tracker.state, tracker.error, phase]);

  // Reset gesture state when tracking stops.
  useEffect(() => {
    if (tracker.state !== "running") {
      engine.reset();
      controller.reset();
      if (stageRef.current) stageRef.current.pointer = IDLE_POINTER;
    }
  }, [tracker.state, engine, controller]);

  // ---------------------------------------------------------------------------------------------
  // Session
  // ---------------------------------------------------------------------------------------------
  const requestWakeLock = useCallback(async () => {
    try {
      const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } };
      if (nav.wakeLock && !wakeLockRef.current) wakeLockRef.current = await nav.wakeLock.request("screen");
    } catch {
      /* not critical */
    }
  }, []);

  const enterFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen({ navigationUI: "hide" });
    } catch {
      notify("Fullscreen was blocked by the browser — press F11 or use the operator panel.");
    }
  }, [notify]);

  const exitFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
    } catch {
      /* ignore */
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void exitFullscreen();
    else void enterFullscreen();
  }, [enterFullscreen, exitFullscreen]);

  const startExperience = useCallback(async () => {
    void enterFullscreen();
    void requestWakeLock();
    engine.reset();
    controller.reset();
    const t = trackerRef.current;
    if (t.state !== "running") void t.start();
    setOverviewOpen(false);
    setExitConfirm(false);
    const s = settingsRef.current;
    stageRef.current?.goTo(s.startScene);
    // A tracking reset (even from the start screen) requires a fresh calibration before going live.
    setPhase(s.calibrated && !calibrationRequiredRef.current ? "live" : "calibrating");
  }, [controller, engine, enterFullscreen, requestWakeLock]);

  const startCalibration = useCallback(() => {
    const t = trackerRef.current;
    if (t.state !== "running") void t.start();
    setOverviewOpen(false);
    setOperatorOpen(false);
    setPhase("calibrating");
  }, []);

  const exitExperience = useCallback(() => {
    setExitConfirm(false);
    setOverviewOpen(false);
    overviewRef.current = false;
    setOperatorOpen(false);
    setPhase("landing");
    trackerRef.current.stop();
    void exitFullscreen();
    void wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
    if (stageRef.current) stageRef.current.pointer = IDLE_POINTER;
  }, [exitFullscreen]);

  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    const onVis = () => {
      if (document.visibilityState === "visible" && phaseRef.current !== "landing") {
        wakeLockRef.current = null;
        void requestWakeLock();
      }
    };
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [requestWakeLock]);

  /**
   * Reset Tracking Session — runtime state only: filters, landmarks, prediction, cursor anchor, pending
   * select/drag/navigate, debounce, cooldowns and the calibration's hand-size reference. Saved settings stay.
   */
  const resetTracking = useCallback(() => {
    engine.resetSession();
    const stage = stageRef.current;
    for (const cmd of controller.resetSession()) stage?.send(cmd); // releases a drag in the scene, never selects
    if (stage) stage.pointer = IDLE_POINTER;
    latestRef.current = null;
    lastHoverRef.current = null;
    if (overviewRef.current) {
      overviewRef.current = false;
      setOverviewOpen(false);
      setHighlight(-1);
    }
    statsRef.current.lastCommand = "reset";
    calibrationRequiredRef.current = true;
    const next = { label: "Point and hold still", engagement: "searching" as EngagementState, pose: "none" };
    pointerViewRef.current = next;
    setPointerView(next);
    notify("Tracking reset · point and hold still");
    if (phaseRef.current !== "landing") {
      setOperatorOpen(false);
      if (trackerRef.current.state !== "running") void trackerRef.current.start();
      setPhase("calibrating");
    }
  }, [controller, engine, notify]);

  // Attract loop: cycle scenes while nobody is interacting.
  const idle = phase === "live" && pointerView.engagement === "idle";
  useEffect(() => {
    if (!idle) return;
    if (overviewRef.current) closeOverview();
    if (!settings.autoAttract) return;
    const id = setInterval(() => stageRef.current?.step(1), settings.attractIntervalMs);
    return () => clearInterval(id);
  }, [idle, settings.autoAttract, settings.attractIntervalMs, closeOverview]);

  // ---------------------------------------------------------------------------------------------
  // Operator keyboard, hold-Esc exit, hot corner, cursor hiding
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    let escStart = 0;
    let escRaf = 0;
    const tickEsc = () => {
      const p = Math.min(1, (performance.now() - escStart) / ESC_HOLD_MS);
      setEscHold(p);
      if (p >= 1) {
        escStart = 0;
        setEscHold(0);
        exitExperience();
        return;
      }
      escRaf = requestAnimationFrame(tickEsc);
    };
    const onDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA");
      if (e.altKey && e.shiftKey) {
        const map: Record<string, () => void> = {
          KeyO: () => setOperatorOpen((o) => !o),
          KeyF: toggleFullscreen,
          KeyK: startCalibration,
          KeyD: () => setDisplayCalibOpen((o) => !o),
          KeyM: () => (overviewRef.current ? closeOverview() : phaseRef.current === "live" && openOverview()),
          KeyP: () => setGesturesPaused((p) => !p),
          KeyQ: () => phaseRef.current !== "landing" && setExitConfirm(true),
          KeyR: resetTracking,
        };
        const fn = map[e.code];
        if (fn) {
          e.preventDefault();
          fn();
        }
        return;
      }
      if (typing) return;
      if (e.key === "Escape") {
        if (e.repeat) return;
        if (exitConfirmRef.current) return setExitConfirm(false);
        if (operatorOpenRef.current) return setOperatorOpen(false);
        if (overviewRef.current) return closeOverview();
        if (phaseRef.current !== "landing") {
          escStart = performance.now();
          escRaf = requestAnimationFrame(tickEsc);
        }
        return;
      }
      if (phaseRef.current !== "live") return;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        stageRef.current?.step(1);
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        stageRef.current?.step(-1);
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === "Escape" && escStart) {
        escStart = 0;
        cancelAnimationFrame(escRaf);
        setEscHold(0);
      }
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      cancelAnimationFrame(escRaf);
    };
  }, [closeOverview, exitExperience, openOverview, resetTracking, startCalibration, toggleFullscreen]);

  const exitConfirmRef = useRef(exitConfirm);
  const operatorOpenRef = useRef(operatorOpen);
  useEffect(() => {
    exitConfirmRef.current = exitConfirm;
    operatorOpenRef.current = operatorOpen;
  });

  // Exit confirmation auto-cancels so a stray key press can't leave the screen blocked.
  useEffect(() => {
    if (!exitConfirm) return;
    const id = setTimeout(() => setExitConfirm(false), 8000);
    return () => clearTimeout(id);
  }, [exitConfirm]);

  const cornerClicks = useRef<number[]>([]);
  const onHotCorner = () => {
    const now = performance.now();
    cornerClicks.current = [...cornerClicks.current.filter((t) => now - t < 1200), now];
    if (cornerClicks.current.length >= 3) {
      cornerClicks.current = [];
      setOperatorOpen((o) => !o);
    }
  };

  useEffect(() => {
    if (phase !== "live" || !settings.hideSystemCursor || operatorOpen) {
      setCursorHidden(false);
      return;
    }
    let timer = setTimeout(() => setCursorHidden(true), 2500);
    const onMove = () => {
      setCursorHidden(false);
      clearTimeout(timer);
      timer = setTimeout(() => setCursorHidden(true), 2500);
    };
    window.addEventListener("mousemove", onMove);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("mousemove", onMove);
    };
  }, [phase, settings.hideSystemCursor, operatorOpen]);

  const getStats = useCallback((): OperatorStats => {
    const st = statsRef.current;
    return {
      // Windowed rate from the perf monitor (the per-frame EMA spikes when worker results arrive in bursts).
      trackerFps: trackerRef.current.state === "running" ? perf.stats().trackingFps : 0,
      perf: perf.stats(),
      qualityLevel: governor.level,
      appliedLevel: effectiveRef.current.level,
      appliedQuality: effectiveRef.current.quality,
      canvas: canvasRef.current ? `${canvasRef.current.width}×${canvasRef.current.height}` : "—",
      area: rootRef.current
        ? `${Math.round(rootRef.current.getBoundingClientRect().width)}×${Math.round(rootRef.current.getBoundingClientRect().height)}`
        : "—",
      distanceReference: engine.hasDistanceReference(),
      calibrationRequired: calibrationRequiredRef.current,
      gate: engine.getGate(),
      renderFps: stageRef.current?.renderFps ?? 0,
      score: st.score,
      handSize: st.handSize,
      handCount: st.handCount,
      engagement: pointerViewRef.current.engagement,
      pose: pointerViewRef.current.pose,
      lastCommand: st.lastCommand,
      trackerState: trackerRef.current.state,
    };
  }, [engine]);

  // ---------------------------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------------------------
  const live = phase === "live";
  const cameraBusy = tracker.state === "requesting" || tracker.state === "loading";
  const cameraError = tracker.state === "error" && tracker.error;
  const engaged = pointerView.engagement === "active" || pointerView.engagement === "acquiring";
  const scene = scenes[sceneIndex];
  const hue = settings.accentHue;

  return (
    <div
      ref={rootRef}
      className={`ev ${cursorHidden ? "is-cursor-hidden" : ""} ${live ? "is-live" : ""}`}
      style={
        {
          "--ev-hue": hue,
          top: `${settings.displayArea.top}%`,
          left: `${settings.displayArea.left}%`,
          right: `${settings.displayArea.right}%`,
          bottom: `${settings.displayArea.bottom}%`,
        } as React.CSSProperties
      }
    >
      <canvas ref={canvasRef} className="ev-stage" aria-label="Interactive experience" />

      {/* Tracking video (also the small camera preview). */}
      <div className={`ev-preview ${live && settings.showCameraPreview && tracker.state === "running" ? "is-visible" : ""} ${settings.mirror ? "is-mirrored" : ""}`}>
        <video ref={videoRef} muted playsInline aria-hidden />
        <canvas ref={previewCanvasRef} aria-hidden />
      </div>

      <button className="ev-hotcorner" onClick={onHotCorner} aria-label="Operator panel (triple-click)" tabIndex={-1} />

      {phase === "landing" && (
        <section className="ev-landing">
          <div className="ev-landing-top">
            <span className="ev-mark" aria-hidden />
            <span className="ev-eyebrow">Event Experience Mode</span>
          </div>
          <div className="ev-landing-center">
            <h1 className="ev-title">{settings.brandTitle || "JARVIS AIR"}</h1>
            <p className="ev-tagline">{settings.tagline}</p>
            <button className="ev-start" onClick={() => void startExperience()}>
              <span className="ev-start-ring" aria-hidden />
              Start Experience
            </button>
            <div className="ev-landing-actions">
              <button className="ev-btn ev-btn-ghost" onClick={startCalibration}>
                {settings.calibrated ? "Recalibrate camera" : "Calibrate camera"}
              </button>
              <button className="ev-btn ev-btn-ghost" onClick={() => setOperatorOpen(true)}>
                Operator panel
              </button>
              <Link className="ev-btn ev-btn-ghost" href="/air">
                PC Control Mode
              </Link>
            </div>
          </div>
          <p className="ev-landing-foot">
            Chrome recommended · Operator panel <kbd>Alt+Shift+O</kbd> · Exit <kbd>hold Esc</kbd> or <kbd>Alt+Shift+Q</kbd> · Scenes <kbd>←</kbd>
            <kbd>→</kbd> or a presenter clicker · The experience never moves the system cursor
          </p>
        </section>
      )}

      {phase === "calibrating" && (
        <EventCalibration
          video={videoRef.current}
          latest={latestRef}
          trackerState={tracker.state}
          settings={settings}
          required={calibrationRequiredRef.current}
          onCancel={() => {
            // After a tracking reset a fresh calibration is required: cancelling leaves the experience.
            if (settingsRef.current.calibrated && !calibrationRequiredRef.current) setPhase("live");
            else exitExperience();
          }}
          onComplete={(patch) => {
            updateSettings(patch);
            engine.reset();
            controller.reset();
            calibrationRequiredRef.current = false;
            setPhase("live");
            notify("Calibration saved · point and hold still");
          }}
        />
      )}

      {live && (
        <>
          <header className={`ev-top ${idle ? "is-dim" : ""}`}>
            <span className="ev-brand">
              <span className="ev-mark" aria-hidden /> {settings.brandTitle}
            </span>
            <span className="ev-scene-index">
              <b>{String(sceneIndex + 1).padStart(2, "0")}</b> / {String(scenes.length).padStart(2, "0")} · {scene?.title}
            </span>
            <span className="ev-dots" aria-hidden>
              {scenes.map((s, i) => (
                <i key={s.id} className={i === sceneIndex ? "is-active" : ""} />
              ))}
            </span>
          </header>

          {caption && !overviewOpen && (
            <div className={`ev-caption ${idle ? "is-dim" : ""}`} key={`${sceneIndex}-${caption.title}`}>
              <span className="ev-eyebrow">{caption.eyebrow}</span>
              <h2>{caption.title}</h2>
              {caption.body && <p>{caption.body}</p>}
              {caption.value && <span className="ev-value">{caption.value}</span>}
            </div>
          )}

          {settings.showStatus && !idle && (
            <div className={`ev-status ${engaged ? "is-engaged" : ""} ${gesturesPaused ? "is-paused" : ""}`} role="status" aria-live="polite">
              <span className="ev-status-dot" aria-hidden />
              {pointerView.label}
            </div>
          )}
          {settings.showHints && !idle && scene && !overviewOpen && <p className="ev-hint">{scene.hint} · Palm swipe for scenes · Palm at top for menu</p>}

          {idle && (
            <div className="ev-attract">
              <div className="ev-attract-hand" aria-hidden>
                <svg viewBox="0 0 64 64">
                  <path d="M22 34V14a4 4 0 0 1 8 0v16M30 30V10a4 4 0 0 1 8 0v20M38 30V14a4 4 0 0 1 8 0v22M46 26a4 4 0 0 1 8 0v14c0 12-8 20-20 20-8 0-12-3-16-9l-8-12a4 4 0 0 1 6-5l6 6" />
                </svg>
              </div>
              <h2>{settings.brandTitle}</h2>
              <p>Raise your hand to begin</p>
            </div>
          )}

          {overviewOpen && (
            <div className="ev-overview" role="dialog" aria-label="Scene menu">
              <span className="ev-eyebrow">Menu</span>
              <h2>Choose an experience</h2>
              <div className="ev-overview-grid">
                {scenes.map((s, i) => (
                  <button
                    key={s.id}
                    ref={(el) => {
                      overviewCardsRef.current[i] = el;
                    }}
                    className={`ev-card ${i === highlight ? "is-highlight" : ""} ${i === sceneIndex ? "is-current" : ""}`}
                    onClick={() => {
                      goScene(i);
                      closeOverview();
                    }}
                  >
                    <span className={`ev-card-art art-${i}`} aria-hidden />
                    <span className="ev-card-num">{String(i + 1).padStart(2, "0")}</span>
                    <span className="ev-card-title">{s.title}</span>
                    <span className="ev-card-sub">{s.subtitle}</span>
                  </button>
                ))}
              </div>
              <p className="ev-overview-hint">Point at a scene · Fist to open · Thumb ↑↓ to move · Fist on empty space to close</p>
            </div>
          )}
        </>
      )}

      {phase !== "landing" && (cameraBusy || cameraError) && phase !== "calibrating" && (
        <div className={`ev-camera-state ${cameraError ? "is-error" : ""}`} role="alert">
          {cameraError ? (
            <>
              <span className="ev-eyebrow">Camera unavailable</span>
              <h2>We lost the camera</h2>
              <p>{tracker.error?.message}</p>
              {retryIn !== null && <p className="ev-small">Retrying automatically in {retryIn}s…</p>}
              <div className="ev-landing-actions">
                <button className="ev-btn ev-btn-primary" onClick={() => void tracker.start()}>
                  Retry now
                </button>
                <button className="ev-btn ev-btn-ghost" onClick={() => setOperatorOpen(true)}>
                  Operator panel
                </button>
                <button className="ev-btn ev-btn-ghost" onClick={exitExperience}>
                  Exit experience
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="ev-spinner" aria-hidden />
              <p>{tracker.state === "requesting" ? "Waiting for camera permission…" : "Loading hand tracking…"}</p>
            </>
          )}
        </div>
      )}

      {escHold > 0 && (
        <div className="ev-esc" role="status">
          <svg viewBox="0 0 48 48" aria-hidden>
            <circle cx="24" cy="24" r="20" className="bg" />
            <circle cx="24" cy="24" r="20" className="fg" style={{ strokeDashoffset: 125.6 * (1 - escHold) }} />
          </svg>
          Keep holding Esc to exit
        </div>
      )}

      {exitConfirm && (
        <div className="ev-modal" role="alertdialog" aria-label="Exit experience?">
          <div className="ev-modal-card">
            <h2>Exit the experience?</h2>
            <p>The camera stops and the screen returns to the start page.</p>
            <div className="ev-landing-actions">
              <button className="ev-btn ev-btn-ghost" onClick={() => setExitConfirm(false)} autoFocus>
                Cancel
              </button>
              <button className="ev-btn ev-btn-danger" onClick={exitExperience}>
                Exit experience
              </button>
            </div>
          </div>
        </div>
      )}

      {displayCalibOpen && (
        <DisplayCalibration
          settings={settings}
          onChange={updateSettings}
          video={videoRef.current}
          cameraRunning={tracker.state === "running"}
          onClose={() => setDisplayCalibOpen(false)}
        />
      )}

      {operatorOpen && (
        <OperatorPanel
          settings={settings}
          onChange={updateSettings}
          getStats={getStats}
          sceneTitles={sceneTitles}
          sceneIndex={sceneIndex}
          live={phase !== "landing"}
          fullscreen={fullscreen}
          gesturesPaused={gesturesPaused}
          cameraRunning={tracker.state === "running"}
          onGoScene={(i) => goScene(i)}
          onToggleOverview={() => (overviewRef.current ? closeOverview() : openOverview())}
          onToggleFullscreen={toggleFullscreen}
          onToggleGestures={() => setGesturesPaused((p) => !p)}
          onToggleCamera={() => {
            tracker.stop();
            setTimeout(() => void trackerRef.current.start(), 50);
          }}
          onCalibrate={startCalibration}
          onResetTracking={resetTracking}
          onDisplayCalibration={() => {
            setOperatorOpen(false);
            setDisplayCalibOpen(true);
          }}
          onStart={() => {
            setOperatorOpen(false);
            void startExperience();
          }}
          onExit={exitExperience}
          onClose={() => setOperatorOpen(false)}
        />
      )}

      {toast && (
        <div className="ev-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
