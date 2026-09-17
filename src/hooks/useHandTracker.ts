"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { HandLandmarker } from "@mediapipe/tasks-vision";
import { perf } from "@/lib/perf";
import type { Landmark } from "@/lib/gestures";
import type { HandPreference } from "@/lib/settings";
import { WorkerTracker, sharedWorkerTracker } from "@/lib/tracking/workerTracker";

export type TrackerState = "idle" | "requesting" | "loading" | "running" | "error";

export type TrackerErrorKind = "insecure" | "unsupported" | "denied" | "not-found" | "in-use" | "model" | "unknown";

export interface TrackerError {
  kind: TrackerErrorKind;
  message: string;
}

export interface TrackerFrame {
  /** Raw (un-mirrored) landmarks of the selected hand, or null. */
  landmarks: Landmark[] | null;
  /** The user's actual hand ("left" | "right"), corrected for the un-mirrored camera frame. */
  handedness: "left" | "right" | null;
  /** Hands detected but filtered out by the hand preference. */
  otherHandOnly: boolean;
  /** Timestamp for gesture timing (ms, performance.now timebase) — the frame's capture time. */
  t: number;
  fps: number;
  /** Handedness classification score of the chosen hand (0..1), a proxy for detection quality. */
  score: number;
  /** Wrist → middle-finger knuckle distance, normalized to frame height. Larger = closer to the camera. */
  handSize: number;
  /** Number of hands visible in the frame. */
  handCount: number;
  /** Camera capture timestamp (performance.now timebase) of the frame these landmarks came from. */
  captureT: number;
  /** When the landmarks became available on the main thread. */
  readyT: number;
}

export interface TrackerConfidence {
  detection: number;
  presence: number;
  tracking: number;
}

export const DEFAULT_CONFIDENCE: TrackerConfidence = { detection: 0.6, presence: 0.55, tracking: 0.5 };

export type TrackerBackend = "auto" | "main";

const LOCAL_WASM = "/mediapipe";
const LOCAL_MODEL = "/models/hand_landmarker.task";
const CDN_WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/wasm";
const CDN_MODEL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

let landmarkerPromise: Promise<HandLandmarker> | null = null;

async function createLandmarker(numHands: number): Promise<HandLandmarker> {
  const { FilesetResolver, HandLandmarker } = await import("@mediapipe/tasks-vision");
  const attempt = async (wasm: string, model: string, delegate: "GPU" | "CPU") => {
    const fileset = await FilesetResolver.forVisionTasks(wasm);
    return HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: model, delegate },
      runningMode: "VIDEO",
      numHands,
      minHandDetectionConfidence: DEFAULT_CONFIDENCE.detection,
      minHandPresenceConfidence: DEFAULT_CONFIDENCE.presence,
      minTrackingConfidence: DEFAULT_CONFIDENCE.tracking,
    });
  };
  const localOk = await fetch(LOCAL_MODEL, { method: "HEAD" })
    .then((r) => r.ok)
    .catch(() => false);
  const [wasm, model] = localOk ? [LOCAL_WASM, LOCAL_MODEL] : [CDN_WASM, CDN_MODEL];
  try {
    return await attempt(wasm, model, "GPU");
  } catch {
    return attempt(wasm, model, "CPU");
  }
}

function getLandmarker(numHands: number) {
  landmarkerPromise ??= createLandmarker(numHands).catch((err) => {
    landmarkerPromise = null;
    throw err;
  });
  return landmarkerPromise;
}

/**
 * Tracking a second hand makes MediaPipe run its palm detector on every frame (measured: ~69 ms vs ~42 ms per
 * frame on an Intel UHD 620). Only ask for two hands when a choice between hands is actually needed.
 */
export function handsNeeded(preference: HandPreference, selection: "stable" | "largest"): number {
  return preference !== "either" || selection === "largest" ? 2 : 1;
}

function describeCameraError(err: unknown): TrackerError {
  const name = (err as DOMException)?.name;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return {
        kind: "denied",
        message: "Camera access was blocked. Allow the camera for this site in your browser's address bar, then try again.",
      };
    case "NotFoundError":
    case "OverconstrainedError":
      return { kind: "not-found", message: "No camera was found. Connect a camera and try again." };
    case "NotReadableError":
    case "AbortError":
      return { kind: "in-use", message: "The camera is busy in another app. Close it there and try again." };
    default:
      return { kind: "unknown", message: (err as Error)?.message || "The camera could not be started." };
  }
}

/** A worker-based ticker keeps main-thread tracking alive when the tab is in the background (rAF pauses there). */
function createBackgroundTicker(): { tick: (ms: number, cb: () => void) => void; dispose: () => void } | null {
  if (typeof Worker === "undefined") return null;
  try {
    const src = "onmessage=function(e){setTimeout(function(){postMessage(0)},e.data)}";
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    let pending: (() => void) | null = null;
    worker.onmessage = () => {
      const cb = pending;
      pending = null;
      cb?.();
    };
    return {
      tick: (ms, cb) => {
        pending = cb;
        worker.postMessage(ms);
      },
      dispose: () => worker.terminate(),
    };
  } catch {
    return null;
  }
}

interface Candidate {
  lm: Landmark[];
  handedness: "left" | "right" | null;
  score: number;
}

export function useHandTracker(options: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  handPreference: HandPreference;
  onFrame: (frame: TrackerFrame) => void;
  /** Specific camera (e.g. an external USB camera at an event). Defaults to the front/user camera. */
  deviceId?: string;
  /** "stable" follows the previously tracked hand; "largest" follows the person closest to the camera. */
  selection?: "stable" | "largest";
  confidence?: TrackerConfidence;
  /** "auto" runs detection in a Web Worker when supported, else on the main thread. */
  backend?: TrackerBackend;
}) {
  const { videoRef } = options;
  const [state, setState] = useState<TrackerState>("idle");
  const [error, setError] = useState<TrackerError | null>(null);
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const selection = options.selection ?? "stable";
  const numHands = handsNeeded(options.handPreference, selection);

  const onFrameRef = useRef(options.onFrame);
  const handRef = useRef(options.handPreference);
  const deviceIdRef = useRef(options.deviceId);
  const selectionRef = useRef(selection);
  const backendRef = useRef<TrackerBackend>(options.backend ?? "auto");
  const confidenceRef = useRef(confidence);
  const numHandsRef = useRef(numHands);
  const landmarkerRef = useRef<HandLandmarker | null>(null);
  const workerRef = useRef<WorkerTracker | null>(null);
  useEffect(() => {
    onFrameRef.current = options.onFrame;
    handRef.current = options.handPreference;
    deviceIdRef.current = options.deviceId;
    selectionRef.current = selection;
    backendRef.current = options.backend ?? "auto";
  });

  // The landmarker is shared across pages, so options are (re)applied whenever they change.
  const applyOptions = useCallback((c: TrackerConfidence, hands: number) => {
    confidenceRef.current = c;
    numHandsRef.current = hands;
    void landmarkerRef.current
      ?.setOptions({
        numHands: hands,
        minHandDetectionConfidence: c.detection,
        minHandPresenceConfidence: c.presence,
        minTrackingConfidence: c.tracking,
      })
      .catch(() => {});
    workerRef.current?.setOptions(hands, c);
  }, []);
  useEffect(() => {
    applyOptions({ detection: confidence.detection, presence: confidence.presence, tracking: confidence.tracking }, numHands);
  }, [applyOptions, confidence.detection, confidence.presence, confidence.tracking, numHands]);

  const streamRef = useRef<MediaStream | null>(null);
  const runningRef = useRef(false);
  const sessionRef = useRef(0);

  // Hand choice + frame emission, shared by both backends. Allocation-light: runs at camera rate.
  const prevWristRef = useRef<Landmark | null>(null);
  const emit = useCallback((candidates: Candidate[], captureT: number, readyT: number, fps: number) => {
    const pref = handRef.current;
    const allowed = pref === "either" ? candidates : candidates.filter((c) => c.handedness === pref);
    let chosen = allowed[0] ?? null;
    if (allowed.length > 1) {
      const size = (lm: Landmark[]) => Math.hypot(lm[0].x - lm[9].x, lm[0].y - lm[9].y);
      const prevWrist = prevWristRef.current;
      chosen = allowed.reduce((best, c) => {
        if (prevWrist && selectionRef.current === "stable") {
          const d = (x: Candidate) => Math.hypot(x.lm[0].x - prevWrist.x, x.lm[0].y - prevWrist.y);
          return d(c) < d(best) ? c : best;
        }
        return size(c.lm) > size(best.lm) ? c : best;
      });
    }
    prevWristRef.current = chosen ? chosen.lm[0] : null;
    onFrameRef.current({
      landmarks: chosen?.lm ?? null,
      handedness: chosen?.handedness ?? null,
      otherHandOnly: !chosen && candidates.length > 0,
      t: captureT,
      fps,
      score: chosen?.score ?? 0,
      handSize: chosen ? Math.hypot(chosen.lm[0].x - chosen.lm[9].x, chosen.lm[0].y - chosen.lm[9].y) : 0,
      handCount: candidates.length,
      captureT,
      readyT,
    });
  }, []);

  const stop = useCallback(() => {
    sessionRef.current++;
    runningRef.current = false;
    workerRef.current?.stop();
    workerRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    const video = videoRef.current;
    if (video) video.srcObject = null;
    setState("idle");
  }, [videoRef]);

  const start = useCallback(async () => {
    const session = ++sessionRef.current;
    workerRef.current?.stop();
    workerRef.current = null;
    setError(null);

    if (typeof window !== "undefined" && !window.isSecureContext) {
      setError({ kind: "insecure", message: "Camera access needs HTTPS. Open this app over https:// or on localhost." });
      setState("error");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setError({ kind: "unsupported", message: "This browser does not support camera access. Try Chrome, Edge, Safari or Firefox." });
      setState("error");
      return;
    }

    setState("requesting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(deviceIdRef.current ? { deviceId: { exact: deviceIdRef.current } } : { facingMode: "user" }),
          width: { ideal: 1280 },
          height: { ideal: 720 },
          // 60 fps cameras halve capture latency; the tracker processes the newest frame and skips the rest.
          frameRate: { ideal: 60, max: 60 },
        },
      });
    } catch (err) {
      if (session !== sessionRef.current) return;
      setError(describeCameraError(err));
      setState("error");
      return;
    }
    if (session !== sessionRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    streamRef.current = stream;
    const track = stream.getVideoTracks()[0];
    const onTrackEnded = () => {
      if (session !== sessionRef.current) return;
      runningRef.current = false;
      workerRef.current?.stop();
      setError({ kind: "in-use", message: "The camera was disconnected." });
      setState("error");
    };
    track?.addEventListener("ended", onTrackEnded);

    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    try {
      await video.play();
    } catch {
      /* autoplay with a user gesture normally succeeds; frames still flow */
    }

    setState("loading");

    // ---- Preferred: detection in a Web Worker ------------------------------------------------------------
    if (backendRef.current === "auto" && WorkerTracker.supported() && track) {
      const wt = sharedWorkerTracker();
      try {
        const origin = window.location.origin;
        await wt.init(
          {
            bundleUrl: `${origin}${LOCAL_WASM}/vision_bundle.mjs`,
            fallbackBundleUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/vision_bundle.mjs",
            wasmBase: `${origin}${LOCAL_WASM}`,
            modelUrl: `${origin}${LOCAL_MODEL}`,
            fallbackWasmBase: CDN_WASM,
            fallbackModelUrl: CDN_MODEL,
          },
          numHandsRef.current,
          confidenceRef.current,
        );
        if (session !== sessionRef.current) return;
        wt.setOptions(numHandsRef.current, confidenceRef.current);
        workerRef.current = wt;
        perf.backend = `worker · ${wt.delegate}`;
        runningRef.current = true;
        setState("running");
        let fps = 0;
        let lastReady = 0;
        wt.start(
          track,
          (msg) => {
            if (session !== sessionRef.current) return;
            const readyT = performance.now();
            const captureT = msg.captureEpoch - performance.timeOrigin;
            if (lastReady) {
              const inst = 1000 / Math.max(1, readyT - lastReady);
              fps = fps ? fps * 0.9 + inst * 0.1 : inst;
            }
            lastReady = readyT;
            perf.frame(captureT, msg.detectMs, readyT);
            const candidates: Candidate[] = msg.landmarks.map((lm, i) => {
              const h = msg.handedness[i];
              // MediaPipe labels handedness as if the image were mirrored; camera frames are not.
              const handedness = h?.label === "Left" ? "right" : h?.label === "Right" ? "left" : null;
              return { lm, handedness, score: h?.score ?? 0 };
            });
            emit(candidates, captureT, readyT, fps);
          },
          onTrackEnded,
        );
        return;
      } catch (err) {
        console.warn("[tracking] Worker backend unavailable, using the main thread:", (err as Error)?.message);
        if (session !== sessionRef.current) return;
      }
    }

    // ---- Fallback: main-thread detection -----------------------------------------------------------------
    let landmarker: HandLandmarker;
    try {
      landmarker = await getLandmarker(numHandsRef.current);
    } catch (err) {
      if (session !== sessionRef.current) return;
      setError({
        kind: "model",
        message: `Hand tracking could not load (${(err as Error)?.message ?? "unknown error"}). Check your connection and retry.`,
      });
      setState("error");
      return;
    }
    if (session !== sessionRef.current) return;
    landmarkerRef.current = landmarker;
    applyOptions(confidenceRef.current, numHandsRef.current);
    perf.backend = "main-thread";

    runningRef.current = true;
    setState("running");

    const ticker = createBackgroundTicker();
    let lastVideoTime = -1;
    let lastTs = 0;
    let fps = 0;
    let lastFrameAt = performance.now();
    let frameMeta: { captureTime?: number } | null = null;

    const loop = () => {
      if (!runningRef.current || session !== sessionRef.current) {
        ticker?.dispose();
        return;
      }
      if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        const now = performance.now();
        const captureT = frameMeta?.captureTime ?? now;
        const ts = Math.max(now, lastTs + 1);
        lastTs = ts;
        const dt = now - lastFrameAt;
        lastFrameAt = now;
        if (dt > 0) fps = fps ? fps * 0.9 + (1000 / dt) * 0.1 : 1000 / dt;

        let result;
        const detectStart = performance.now();
        try {
          result = landmarker.detectForVideo(video, ts);
        } catch {
          result = null;
        }
        const readyT = performance.now();
        perf.frame(captureT, readyT - detectStart, readyT);

        const candidates: Candidate[] = (result?.landmarks ?? []).map((lm, i) => {
          const label = result?.handedness?.[i]?.[0]?.categoryName;
          const handedness: "left" | "right" | null = label === "Left" ? "right" : label === "Right" ? "left" : null;
          return { lm: lm as Landmark[], handedness, score: result?.handedness?.[i]?.[0]?.score ?? 0 };
        });
        emit(candidates, captureT, readyT, fps);
      }
      schedule();
    };

    // Each schedule() supersedes older pending callbacks so only one loop chain is ever alive.
    let generation = 0;
    const schedule = () => {
      const g = ++generation;
      const run = (_now?: number, meta?: { captureTime?: number }) => {
        frameMeta = meta ?? null;
        if (g === generation) loop();
      };
      if (document.hidden && ticker) ticker.tick(33, run);
      else if ("requestVideoFrameCallback" in video)
        (
          video as HTMLVideoElement & {
            requestVideoFrameCallback: (cb: (now: number, meta: { captureTime?: number }) => void) => void;
          }
        ).requestVideoFrameCallback(run);
      else requestAnimationFrame(() => run());
    };

    // rVFC stops firing while hidden; hop onto the worker ticker when visibility changes.
    const onVisibility = () => {
      if (runningRef.current && session === sessionRef.current) schedule();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const guard = setInterval(() => {
      if (session !== sessionRef.current) {
        document.removeEventListener("visibilitychange", onVisibility);
        clearInterval(guard);
      }
    }, 1000);

    schedule();
  }, [videoRef, applyOptions, emit]);

  useEffect(() => () => stop(), [stop]);

  return { state, error, start, stop };
}
