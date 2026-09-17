/**
 * Messages exchanged with the module worker in public/workers/hand-landmarker.js.
 * The worker is a static file because the MediaPipe ESM bundle uses import.meta, which bundled classic workers
 * cannot load.
 */
export interface WorkerConfidence {
  detection: number;
  presence: number;
  tracking: number;
}

export type WorkerRequest =
  | ({ type: "init"; numHands: number; confidence: WorkerConfidence } & WorkerTrackerAssets)
  | { type: "stream"; readable: ReadableStream<VideoFrame>; session: number }
  | { type: "options"; numHands: number; confidence: WorkerConfidence }
  | { type: "stop" };

export type WorkerResponse =
  | { type: "ready"; delegate: "GPU" | "CPU" }
  | { type: "error"; message: string }
  | {
      type: "result";
      session: number;
      landmarks: Array<Array<{ x: number; y: number; z: number }>>;
      handedness: Array<{ label: string; score: number }>;
      /** Epoch ms (performance.timeOrigin + now) so the main thread can convert to its own clock. */
      captureEpoch: number;
      readyEpoch: number;
      detectMs: number;
    }
  | { type: "ended"; session: number };

const WORKER_URL = "/workers/hand-landmarker.js";

type ResultMessage = Extract<WorkerResponse, { type: "result" }>;

export interface WorkerTrackerAssets {
  bundleUrl: string;
  fallbackBundleUrl: string;
  wasmBase: string;
  modelUrl: string;
  fallbackWasmBase: string;
  fallbackModelUrl: string;
}

/**
 * Main-thread handle for the hand landmark worker. One worker (and one loaded model) is kept for the page's
 * lifetime so restarting the camera is instant.
 */
export class WorkerTracker {
  static supported(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof Worker !== "undefined" &&
      "MediaStreamTrackProcessor" in window &&
      "VideoFrame" in window &&
      typeof OffscreenCanvas !== "undefined"
    );
  }

  delegate: "GPU" | "CPU" | null = null;
  private worker: Worker | null = null;
  private ready: Promise<"GPU" | "CPU"> | null = null;
  private session = 0;
  private onResult: ((msg: ResultMessage) => void) | null = null;
  private onEnded: (() => void) | null = null;
  private processorTrack: MediaStreamTrack | null = null;

  init(assets: WorkerTrackerAssets, numHands: number, confidence: WorkerConfidence): Promise<"GPU" | "CPU"> {
    if (this.ready) return this.ready;
    const ready = new Promise<"GPU" | "CPU">((resolve, reject) => {
      let worker: Worker;
      try {
        worker = new Worker(WORKER_URL, { type: "module", name: "hand-landmarker" });
      } catch (err) {
        reject(err);
        return;
      }
      this.worker = worker;
      const timeout = setTimeout(() => reject(new Error("Hand tracking worker timed out")), 30000);
      worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
        const msg = e.data;
        if (msg.type === "ready") {
          clearTimeout(timeout);
          this.delegate = msg.delegate;
          resolve(msg.delegate);
        } else if (msg.type === "error") {
          clearTimeout(timeout);
          reject(new Error(msg.message));
        } else if (msg.type === "result") {
          if (msg.session === this.session) this.onResult?.(msg);
        } else if (msg.type === "ended") {
          if (msg.session === this.session) this.onEnded?.();
        }
      };
      worker.onerror = (e) => {
        clearTimeout(timeout);
        reject(new Error(e.message || "Hand tracking worker failed to start"));
      };
      this.post({ type: "init", ...assets, numHands, confidence });
    }).catch((err: unknown) => {
      this.worker?.terminate();
      this.worker = null;
      this.ready = null;
      throw err;
    });
    this.ready = ready;
    return ready;
  }

  start(track: MediaStreamTrack, onResult: (msg: ResultMessage) => void, onEnded: () => void) {
    this.stop();
    const session = ++this.session;
    this.onResult = onResult;
    this.onEnded = onEnded;
    // A clone so the preview <video> and the processor don't compete for the same sink.
    const clone = track.clone();
    this.processorTrack = clone;
    const Processor = (window as unknown as {
      MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<VideoFrame> };
    }).MediaStreamTrackProcessor;
    const processor = new Processor({ track: clone, maxBufferSize: 1 });
    this.post({ type: "stream", readable: processor.readable, session }, [processor.readable as unknown as Transferable]);
  }

  setOptions(numHands: number, confidence: WorkerConfidence) {
    this.post({ type: "options", numHands, confidence });
  }

  stop() {
    this.session++;
    this.onResult = null;
    this.onEnded = null;
    if (this.worker) this.post({ type: "stop" });
    this.processorTrack?.stop();
    this.processorTrack = null;
  }

  private post(msg: WorkerRequest, transfer: Transferable[] = []) {
    this.worker?.postMessage(msg, transfer);
  }
}

let shared: WorkerTracker | null = null;
export function sharedWorkerTracker(): WorkerTracker {
  shared ??= new WorkerTracker();
  return shared;
}
