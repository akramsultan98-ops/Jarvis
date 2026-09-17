/**
 * Lightweight rolling performance metrics for the tracking pipeline.
 *
 * Timeline of one camera frame:
 *   captureT (camera timestamp) → detection start → landmarks ready → gesture pipeline → cursor on screen
 *
 * - detectMs:        time spent inside MediaPipe detectForVideo
 * - frameAgeMs:      captureT → landmarks ready (queueing + detection)
 * - pipelineMs:      gesture engine + output routing + overlay drawing on the main thread
 * - cursorLatencyMs: captureT → the animation frame in which the cursor derived from that frame is drawn
 * - renderFrameMs:   main-thread animation frame interval (jank indicator; 16.7 ms at 60 Hz is ideal)
 */

class Rolling {
  private values: number[] = [];
  private readonly size: number;
  constructor(size = 180) {
    this.size = size;
  }
  push(v: number) {
    if (!Number.isFinite(v)) return;
    this.values.push(v);
    if (this.values.length > this.size) this.values.shift();
  }
  clear() {
    this.values = [];
  }
  get count() {
    return this.values.length;
  }
  stats() {
    if (!this.values.length) return { avg: 0, p50: 0, p95: 0, max: 0 };
    const sorted = [...this.values].sort((a, b) => a - b);
    const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
    return {
      avg: sorted.reduce((s, v) => s + v, 0) / sorted.length,
      p50: at(0.5),
      p95: at(0.95),
      max: sorted[sorted.length - 1],
    };
  }
}

export interface PerfStats {
  trackingFps: number;
  detectMs: ReturnType<Rolling["stats"]>;
  frameAgeMs: ReturnType<Rolling["stats"]>;
  pipelineMs: ReturnType<Rolling["stats"]>;
  cursorLatencyMs: ReturnType<Rolling["stats"]>;
  renderFrameMs: ReturnType<Rolling["stats"]>;
  longTasks: number;
  frames: number;
  backend: string;
}

export class PerfMonitor {
  backend = "main-thread";
  private detect = new Rolling();
  private frameAge = new Rolling();
  private pipeline = new Rolling();
  private cursor = new Rolling();
  private renderFrame = new Rolling(240);
  private frameTimes: number[] = [];
  private pendingCursor: number[] = [];
  private longTaskCount = 0;
  private frames = 0;
  private started = false;

  private start() {
    if (this.started || typeof window === "undefined") return;
    this.started = true;
    let last = 0;
    const loop = () => {
      // Use the real callback time: the rAF timestamp is the frame's *start* and goes stale when the main thread is blocked.
      const now = performance.now();
      if (last) this.renderFrame.push(now - last);
      last = now;
      // Cursor writes made outside an animation frame become visible in this frame.
      if (this.pendingCursor.length) {
        for (const captureT of this.pendingCursor) this.cursor.push(now - captureT);
        this.pendingCursor = [];
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    try {
      new PerformanceObserver((list) => {
        this.longTaskCount += list.getEntries().length;
      }).observe({ type: "longtask", buffered: false });
    } catch {
      /* longtask observer unsupported */
    }
  }

  /** A camera frame finished detection. */
  frame(captureT: number, detectMs: number, readyT: number) {
    this.start();
    this.frames++;
    this.detect.push(detectMs);
    this.frameAge.push(readyT - captureT);
    this.frameTimes.push(readyT);
    while (this.frameTimes.length > 1 && readyT - this.frameTimes[0] > 2000) this.frameTimes.shift();
  }

  pipelineTime(ms: number) {
    this.pipeline.push(ms);
  }

  /**
   * The cursor derived from the frame captured at `captureT` was written.
   * `inAnimationFrame` = the write happened inside a requestAnimationFrame callback (visible this frame).
   */
  cursorWritten(captureT: number, inAnimationFrame: boolean) {
    this.start();
    if (inAnimationFrame) this.cursor.push(performance.now() - captureT);
    else if (this.pendingCursor.length < 8) this.pendingCursor.push(captureT);
  }

  reset() {
    for (const r of [this.detect, this.frameAge, this.pipeline, this.cursor, this.renderFrame]) r.clear();
    this.frameTimes = [];
    this.longTaskCount = 0;
    this.frames = 0;
  }

  stats(): PerfStats {
    const ft = this.frameTimes;
    const span = ft.length > 1 ? ft[ft.length - 1] - ft[0] : 0;
    return {
      trackingFps: span > 0 ? ((ft.length - 1) * 1000) / span : 0,
      detectMs: this.detect.stats(),
      frameAgeMs: this.frameAge.stats(),
      pipelineMs: this.pipeline.stats(),
      cursorLatencyMs: this.cursor.stats(),
      renderFrameMs: this.renderFrame.stats(),
      longTasks: this.longTaskCount,
      frames: this.frames,
      backend: this.backend,
    };
  }
}

export const perf = new PerfMonitor();

if (typeof window !== "undefined") {
  (window as unknown as { __jarvisPerf: PerfMonitor }).__jarvisPerf = perf;
}
