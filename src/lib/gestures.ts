import { PointerFilter } from "./oneEuro.ts";

/**
 * Air gesture engine.
 *
 * Turns MediaPipe hand landmarks into computer actions:
 *   Point → aim · Close hand → click · Pinch → drag
 *   Thumb ↑/↓ → scroll; tuck thumb → stop
 *   Palm ←/→ → desktops · Palm in top zone 1s → windows · Close hand → return
 *
 * Pure logic (no DOM) so it can be unit tested and reused by any output target.
 *
 * Stability & latency design:
 * - Aim point is a blend of the index knuckle and fingertip: stable like the palm, precise like the finger.
 * - A 2D adaptive One Euro filter with a noise-aware dead-zone removes jitter without lagging fast moves.
 * - "Intent hold": while fingers are visibly closing into a fist or pinch, the cursor is held so clicks and
 *   drags land where the user was pointing, and pose hand-offs never make the cursor jump.
 * - Pose changes are debounced by time (not frames), per-finger thresholds use hysteresis, and actions are
 *   suppressed while tracking confidence is low.
 * - Distance compensation scales the aim box with apparent hand size relative to the calibrated size.
 * - Sensitivity drives movement gain, smoothing, dead-zone, prediction and gesture thresholds together.
 */

export type Landmark = { x: number; y: number; z?: number };

export type Pose = "none" | "point" | "pinch" | "fist" | "palm" | "thumbUp" | "thumbDown" | "other";

export type Direction = "left" | "right";

export type AirAction =
  | { type: "move"; x: number; y: number }
  | { type: "click"; x: number; y: number }
  | { type: "dragStart"; x: number; y: number }
  | { type: "dragEnd"; x: number; y: number }
  | { type: "scroll"; dy: number }
  | { type: "desktop"; dir: Direction }
  | { type: "windows" }
  | { type: "return" };

export interface Calibration {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Hand size (wrist → middle knuckle, frame units) while calibrating. Enables distance compensation. */
  handSize?: number;
  /** Measured aim jitter (screen units) with the hand held still. Seeds the adaptive dead-zone. */
  noise?: number;
}

export const DEFAULT_CALIBRATION: Calibration = { x0: 0.2, y0: 0.14, x1: 0.8, y1: 0.7 };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * A saved calibration that can be trusted after a tracking reset: a sane aim box inside the camera frame and a
 * plausible hand-size reference (required for distance compensation).
 */
export function isUsableCalibration(c: Calibration | null | undefined): c is Calibration & { handSize: number } {
  if (!c) return false;
  const { x0, y0, x1, y1, handSize } = c;
  if (![x0, y0, x1, y1].every(finite)) return false;
  if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1) return false;
  if (x1 - x0 < 0.05 || y1 - y0 < 0.05) return false;
  return finite(handSize) && handSize >= 0.01 && handSize <= 0.6;
}

/** Saved jitter estimate, if plausible. */
function usableNoise(c: Calibration): number | undefined {
  return finite(c.noise) && c.noise > 0 && c.noise < 0.01 ? c.noise : undefined;
}

export interface EngineSettings {
  /** 0..1 — see `trackingProfile`. */
  sensitivity: number;
  /** 0..1 */
  scrollSpeed: number;
  calibration: Calibration;
  /** Frames with a hand score below this are treated as unreliable (no new actions). Default 0.5. */
  minScore?: number;
  /**
   * Minimum time a fist must be held before it clicks (ms). The profile value is used when larger.
   * Public installations raise this for stronger protection against accidental clicks.
   */
  clickConfirmMs?: number;
  /**
   * Output aspect ratio (width / height) and camera aspect ratio. When both are set, the aim box is shaped so a
   * hand movement gives the same cursor speed horizontally and vertically — important on ultra-wide or portrait
   * LED walls, where a camera-shaped box would stretch one axis.
   */
  displayAspect?: number;
  cameraAspect?: number;
}

export interface FrameMeta {
  /** MediaPipe hand score 0..1 for this frame. */
  score?: number;
}

export type EngineMode = "normal" | "windows" | "desktopSent";

/** "hold-still": after a tracking-session reset, no actions run until the user points and holds still. */
export type SessionGate = "ready" | "hold-still";

export interface EngineSnapshot {
  handPresent: boolean;
  gate: SessionGate;
  /** 0..1 progress of the hold-still check while gated. */
  gateProgress: number;
  pose: Pose;
  rawPose: Pose;
  cursor: { x: number; y: number } | null;
  /** Filtered cursor velocity (screen units / second) — used for display-rate prediction. */
  cursorVelocity: { x: number; y: number };
  /** Unfiltered cursor measurement for this frame (bounds prediction so it never overshoots the hand). */
  cursorRaw: { x: number; y: number } | null;
  dragging: boolean;
  scrolling: -1 | 0 | 1;
  mode: EngineMode;
  status: string;
  progress: number | null;
  progressKind: "swipe" | "windows" | null;
  swipeDir: -1 | 0 | 1;
  inTopZone: boolean;
  /** Mirrored (selfie view) landmarks, normalized to the camera frame. */
  hand: Landmark[] | null;
  aimBox: Calibration;
  lowConfidence: boolean;
  /** Cursor held because a click/pinch is forming. */
  holding: boolean;
  /** Current adaptive jitter estimate (screen units). */
  noise: number;
}

export interface EngineResult {
  snapshot: EngineSnapshot;
  actions: AirAction[];
}

/** Palm centre above this (normalized, 0 = top of frame) is the "show windows" zone. */
export const TOP_ZONE = 0.28;
const WINDOWS_HOLD_MS = 1000;
const SWIPE_WINDOW_MS = 450;
const SWIPE_COOLDOWN_MS = 900;
const CLICK_COOLDOWN_MS = 380;
const DESKTOP_SENT_TIMEOUT_MS = 4000;
const FLASH_MS = 900;
/** Fraction of the way from index knuckle (5) to fingertip (8) used as the aim point. */
const AIM_TIP_WEIGHT = 0.5;

/** The point on the hand that drives the cursor (also used by calibration so both agree). */
export function aimAnchor(hand: Landmark[]): Landmark {
  return { x: lerp(hand[5].x, hand[8].x, AIM_TIP_WEIGHT), y: lerp(hand[5].y, hand[8].y, AIM_TIP_WEIGHT) };
}
const INTENT_HOLD_MAX_MS = 260;
/** Dead-zone radius relative to the online jitter estimate, and its leak (see PointerFilter). Tuned with scripts/bench-smoothing.ts. */
export const DEADZONE_NOISE_FACTOR = 2.2;
export const DEADZONE_LEAK = 0.15;
/** Hand-sizes per second above which a fist is not treated as a click (yet). */
const FIST_MAX_SPEED = 6;
/** A pending fist is dropped if it cannot be confirmed within this time. */
const FIST_SETTLE_MS = 500;
/** After a session reset, pointing still for this long re-enables actions. */
const GATE_HOLD_MS = 600;
const GATE_MAX_SPEED = 1.2;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const dist = (a: Landmark, b: Landmark) => Math.hypot(a.x - b.x, a.y - b.y);

// ---------------------------------------------------------------------------------------------------
// Sensitivity profile
// ---------------------------------------------------------------------------------------------------

export interface TrackingProfile {
  /** Aim box scale (smaller box = more cursor travel per hand movement). */
  boxScale: number;
  minCutoff: number;
  beta: number;
  deadzone: number;
  /** Max display-rate prediction (ms) used by the cursor animator. */
  predictMs: number;
  /** Pose must be held this long before it takes effect. */
  poseStableMs: number;
  /**
   * A fist only clicks after being held this long (from when it formed) with the thumb tucked. Moving from
   * pointing to a thumbs-up/down passes through a brief fist; this stops those transitions from clicking.
   */
  clickConfirmMs: number;
  pinchStableMs: number;
  pinchEnter: number;
  pinchExit: number;
  /** Palm travel for a swipe, in hand sizes. */
  swipeHands: number;
}

/**
 * One slider, consistent behaviour. Low sensitivity = calm, heavily smoothed, needs bigger movements.
 * High sensitivity = fast, light smoothing, small movements and gestures register.
 */
export function trackingProfile(sensitivity: number): TrackingProfile {
  const s = clamp01(sensitivity);
  return {
    boxScale: lerp(1.3, 0.7, s),
    minCutoff: lerp(0.4, 1.2, s),
    beta: lerp(8, 20, s),
    deadzone: lerp(0.0032, 0.0012, s),
    predictMs: lerp(16, 30, s),
    poseStableMs: lerp(130, 70, s),
    clickConfirmMs: lerp(230, 150, s),
    pinchStableMs: lerp(90, 45, s),
    pinchEnter: lerp(0.26, 0.34, s),
    pinchExit: lerp(0.4, 0.48, s),
    swipeHands: lerp(2.5, 1.3, s),
  };
}

// ---------------------------------------------------------------------------------------------------
// Hand analysis
// ---------------------------------------------------------------------------------------------------

export function mirrorLandmarks(landmarks: Landmark[]): Landmark[] {
  return landmarks.map((p) => ({ x: 1 - p.x, y: p.y, z: p.z }));
}

export interface HandFeatures {
  handSize: number;
  ratios: number[];
  extended: boolean[];
  curled: boolean[];
  thumbOut: boolean;
  thumbDir: -1 | 0 | 1;
  pinchRatio: number;
  palm: Landmark;
}

const FINGERS: Array<[pip: number, tip: number]> = [
  [6, 8],
  [10, 12],
  [14, 16],
  [18, 20],
];

/** @param prev previous frame's features, for hysteresis (optional). */
export function analyzeHand(l: Landmark[], prev?: HandFeatures | null): HandFeatures {
  const wrist = l[0];
  const handSize = Math.max(dist(wrist, l[9]), 1e-4);
  const ratios = FINGERS.map(([pip, tip]) => dist(wrist, l[tip]) / Math.max(dist(wrist, l[pip]), 1e-4));
  const extended = ratios.map((r, i) => r > (prev?.extended[i] ? 1.15 : 1.24));
  const curled = ratios.map((r, i) => r < (prev?.curled[i] ? 1.13 : 1.06));

  const thumbReach = dist(l[4], l[5]) / handSize;
  const thumbOut = thumbReach > (prev?.thumbOut ? 0.54 : 0.62) && dist(l[4], l[17]) > dist(l[3], l[17]);
  const tdx = l[4].x - l[2].x;
  const tdy = l[4].y - l[2].y;
  // Real thumbs-up/down are often angled; accept up to ~48° from vertical.
  const vertical = Math.abs(tdy) > (prev?.thumbDir ? 0.3 : 0.4) * handSize && Math.abs(tdy) > 0.9 * Math.abs(tdx);
  const thumbDir: -1 | 0 | 1 = vertical ? (tdy < 0 ? 1 : -1) : 0;

  const palmIdx = [0, 5, 9, 13, 17];
  const palm = {
    x: palmIdx.reduce((s, i) => s + l[i].x, 0) / palmIdx.length,
    y: palmIdx.reduce((s, i) => s + l[i].y, 0) / palmIdx.length,
  };

  return { handSize, ratios, extended, curled, thumbOut, thumbDir, pinchRatio: dist(l[4], l[8]) / handSize, palm };
}

export function classifyPose(
  f: HandFeatures,
  previous: Pose,
  thresholds: { pinchEnter: number; pinchExit: number } = { pinchEnter: 0.3, pinchExit: 0.45 },
): Pose {
  const nExtended = f.extended.filter(Boolean).length;
  const nCurled = f.curled.filter(Boolean).length;

  const pinchThreshold = previous === "pinch" ? thresholds.pinchExit : thresholds.pinchEnter;
  if (f.pinchRatio < pinchThreshold && !f.curled[0]) return "pinch";

  if (nCurled >= 3 && nExtended === 0) {
    if (f.thumbOut && f.thumbDir !== 0) return f.thumbDir > 0 ? "thumbUp" : "thumbDown";
    return "fist";
  }
  if (f.extended[0] && !f.extended[2] && !f.extended[3]) return "point";
  if (nExtended === 4 || (nExtended === 3 && f.thumbOut)) return "palm";
  return "other";
}

/** Maps a point inside the (sensitivity- and distance-scaled) calibration box to 0..1 screen space. */
export function mapToScreen(p: Landmark, settings: EngineSettings, distanceScale = 1): { x: number; y: number } {
  const box = effectiveAimBox(settings, distanceScale);
  return {
    x: clamp01((p.x - box.x0) / (box.x1 - box.x0)),
    y: clamp01((p.y - box.y0) / (box.y1 - box.y0)),
  };
}

export function effectiveAimBox(settings: EngineSettings, distanceScale = 1): Calibration {
  const c = settings.calibration;
  const scale = trackingProfile(settings.sensitivity).boxScale * distanceScale;
  const cx = (c.x0 + c.x1) / 2;
  const cy = (c.y0 + c.y1) / 2;
  let hw = Math.max(0.05, ((c.x1 - c.x0) / 2) * scale);
  let hh = Math.max(0.05, ((c.y1 - c.y0) / 2) * scale);
  if (settings.displayAspect && settings.cameraAspect) {
    // Equal gain on both axes: box width/height in camera pixels must match the display's aspect ratio.
    const area = hw * hh;
    const ratio = settings.cameraAspect / settings.displayAspect; // hh / hw for uniform gain
    hw = Math.sqrt(area / ratio);
    hh = hw * ratio;
    if (hh > 0.5) {
      hh = 0.5;
      hw = hh / ratio;
    }
    if (hw > 0.5) {
      hw = 0.5;
      hh = hw * ratio;
    }
    hw = Math.max(0.04, hw);
    hh = Math.max(0.04, hh);
  }
  return { x0: cx - hw, y0: cy - hh, x1: cx + hw, y1: cy + hh };
}

// ---------------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------------

export class GestureEngine {
  settings: EngineSettings;

  private stable: Pose = "none";
  private candidate: Pose = "none";
  private candidateSince = 0;
  private candidateFrames = 0;
  private lastT: number | null = null;
  private prevFeatures: HandFeatures | null = null;
  private prevPalm: Landmark | null = null;
  private palmSpeed = 0;

  private filter = new PointerFilter({ minCutoff: 1, beta: 8, dCutoff: 1.2, deadzone: 0.002 });
  private cursor: { x: number; y: number } | null = null;
  private velocity = { x: 0, y: 0 };
  private raw: { x: number; y: number } | null = null;
  private offset = { x: 0, y: 0 };
  private offsetLocked = false;
  private aimWasActive = false;
  private history: Array<{ t: number; x: number; y: number }> = [];
  private noise = 0.0015;
  private noiseSeeded = false;
  private sizeEma = 0;

  private holdStart: number | null = null;
  private holdPos: { x: number; y: number } | null = null;
  private lowConfidenceSince: number | null = null;
  private pendingFist: number | null = null;
  /** Consecutive frames the raw pose has not been a fist while a click is pending. */
  private pendingFistBreaks = 0;

  private dragging = false;
  private clickArmed = true;
  private lastClickT = -Infinity;
  private scrollStart: number | null = null;
  private mode: EngineMode = "normal";
  private modeT = 0;
  private lastDesktopDir: Direction | null = null;
  private palmHistory: Array<{ t: number; x: number; y: number }> = [];
  private palmSince: number | null = null;
  private swipeArmed = true;
  private settleSince: number | null = null;
  private topHoldStart: number | null = null;
  private lastSwipeT = -Infinity;
  private flash: { text: string; until: number } | null = null;

  private gate: SessionGate = "ready";
  private gateSince: number | null = null;
  private gateProgress = 0;
  /** Calibration object in use when the session was reset: its hand-size/noise reference is not trusted. */
  private staleCalibration: Calibration | null = null;

  constructor(settings: EngineSettings) {
    this.settings = settings;
  }

  getMode(): EngineMode {
    return this.mode;
  }

  /** Keep the engine's view of the world in sync with actions triggered outside of gestures (buttons, keys). */
  notifyExternal(action: AirAction, t: number): void {
    if (action.type === "windows") this.setMode("windows", t);
    else if (action.type === "return") this.setMode("normal", t);
    else if (action.type === "desktop") {
      this.lastDesktopDir = action.dir;
      this.setMode("desktopSent", t);
    }
  }

  /** Soft reset (camera restart, calibration finished): clears poses, filters and every pending action. */
  reset(): void {
    this.stable = "none";
    this.candidate = "none";
    this.candidateSince = 0;
    this.candidateFrames = 0;
    this.lastT = null;
    this.prevFeatures = null;
    this.prevPalm = null;
    this.palmSpeed = 0;
    this.filter.reset();
    this.velocity = { x: 0, y: 0 };
    this.raw = null;
    this.offset = { x: 0, y: 0 };
    this.offsetLocked = false;
    this.aimWasActive = false;
    this.history = [];
    this.holdStart = null;
    this.holdPos = null;
    this.lowConfidenceSince = null;
    this.pendingFist = null;
    this.dragging = false;
    this.clickArmed = true;
    this.scrollStart = null;
    this.mode = "normal";
    this.palmHistory = [];
    this.palmSince = null;
    this.swipeArmed = true;
    this.settleSince = null;
    this.topHoldStart = null;
    this.flash = null;
    this.noiseSeeded = false;
    this.sizeEma = 0;
    this.gateSince = null;
    this.gateProgress = 0;
  }

  /**
   * Reset Tracking Session: clears all runtime tracking state (filters, landmarks, velocity/prediction, cursor
   * anchor, pending fist/click/drag/scroll, debounce and hysteresis, cooldowns) and distrusts the current
   * calibration's hand-size and noise reference. No action can run until the user points and holds still.
   * Persistent settings are not touched.
   */
  resetSession(): void {
    this.reset();
    this.cursor = null;
    this.noise = 0.0015;
    this.noiseSeeded = true;
    this.lastClickT = -Infinity;
    this.lastSwipeT = -Infinity;
    this.lastDesktopDir = null;
    this.modeT = 0;
    this.staleCalibration = this.settings.calibration;
    this.gate = "hold-still";
  }

  getGate(): SessionGate {
    return this.gate;
  }

  /**
   * "Use saved calibration" after a reset: trusts the saved calibration's hand-size and noise reference again,
   * re-enabling distance compensation. The session gate is NOT opened — the user must still point and hold
   * still before any action runs. Returns false (and changes nothing) if the saved calibration is unusable.
   */
  restoreSavedCalibration(): boolean {
    if (!isUsableCalibration(this.settings.calibration)) return false;
    this.staleCalibration = null;
    this.sizeEma = 0;
    this.noiseSeeded = false;
    return true;
  }

  /** True when distance compensation is active (a trusted hand-size reference exists). */
  hasDistanceReference(): boolean {
    return this.referenceHandSize() !== undefined;
  }

  /** The calibration's hand-size reference, unless the session was reset since that calibration was made. */
  private referenceHandSize(): number | undefined {
    if (this.settings.calibration === this.staleCalibration) return undefined;
    const size = this.settings.calibration.handSize;
    return finite(size) && size >= 0.01 && size <= 0.6 ? size : undefined;
  }

  /**
   * @param rawLandmarks landmarks straight from MediaPipe for the un-mirrored camera frame, or null when no hand.
   * @param t timestamp in milliseconds.
   */
  update(rawLandmarks: Landmark[] | null, t: number, meta: FrameMeta = {}): EngineResult {
    const actions: AirAction[] = [];
    const dt = this.lastT === null ? 1 / 30 : Math.min(Math.max((t - this.lastT) / 1000, 1e-3), 0.1);
    this.lastT = t;
    const profile = trackingProfile(this.settings.sensitivity);
    if (!this.noiseSeeded) {
      this.noise = (this.settings.calibration === this.staleCalibration ? undefined : usableNoise(this.settings.calibration)) ?? 0.0015;
      this.noiseSeeded = true;
    }

    if (this.mode === "desktopSent" && t - this.modeT > DESKTOP_SENT_TIMEOUT_MS) this.setMode("normal", t);

    if (!rawLandmarks || rawLandmarks.length < 21) {
      if (this.dragging && this.cursor) actions.push({ type: "dragEnd", ...this.cursor });
      this.dragging = false;
      this.stable = "none";
      this.candidate = "none";
      this.candidateFrames = 0;
      this.clickArmed = true;
      this.palmHistory = [];
      this.palmSince = null;
      this.topHoldStart = null;
      this.scrollStart = null;
      this.prevFeatures = null;
      this.prevPalm = null;
      this.holdStart = null;
      this.holdPos = null;
      this.aimWasActive = false;
      this.offsetLocked = false;
      this.filter.reset();
      this.velocity = { x: 0, y: 0 };
      this.pendingFist = null;
      this.gateSince = null;
      this.gateProgress = 0;
      return {
        actions: this.gate === "ready" ? actions : [],
        snapshot: this.snapshot(t, {
          handPresent: false,
          rawPose: "none",
          hand: null,
          progress: null,
          progressKind: null,
          swipeDir: 0,
          inTopZone: false,
          scrolling: 0,
          lowConfidence: false,
        }),
      };
    }

    const hand = mirrorLandmarks(rawLandmarks);
    const prev = this.prevFeatures;
    const f = analyzeHand(hand, prev);
    this.prevFeatures = f;

    // Palm speed in hand-sizes per second: distance-independent motion measure.
    if (this.prevPalm) {
      const v = dist(f.palm, this.prevPalm) / f.handSize / dt;
      this.palmSpeed += (v - this.palmSpeed) * Math.min(1, dt * 12);
    }
    this.prevPalm = f.palm;
    this.sizeEma = this.sizeEma ? this.sizeEma + (f.handSize - this.sizeEma) * Math.min(1, dt * 2) : f.handSize;

    // Confidence gating.
    const lowConfidence = (meta.score ?? 1) < (this.settings.minScore ?? 0.5);
    if (lowConfidence) this.lowConfidenceSince ??= t;
    else this.lowConfidenceSince = null;

    let raw = classifyPose(f, this.stable, profile);
    if (lowConfidence) raw = this.stable;

    // Time-based debounce.
    if (raw === this.candidate) this.candidateFrames++;
    else {
      this.candidate = raw;
      this.candidateSince = t;
      this.candidateFrames = 1;
    }
    const need = raw === "pinch" || this.stable === "pinch" ? profile.pinchStableMs : profile.poseStableMs;
    if (this.candidate !== this.stable && this.candidateFrames >= 2 && t - this.candidateSince >= need) {
      const previous = this.stable;
      this.stable = this.candidate;
      this.onPoseChange(previous, this.stable, t, actions);
    }
    if (this.pendingFist !== null) {
      // A clicking fist has the thumb tucked; a fist with the thumb out is a thumb gesture forming.
      const thumbComingOut = f.thumbOut;
      // The hand opened again (raw pose, not the debounced one): the fist was released before confirmation.
      this.pendingFistBreaks = raw === "fist" ? 0 : this.pendingFistBreaks + 1;
      const released = this.pendingFistBreaks >= 2;
      if (
        released ||
        this.stable !== "fist" ||
        thumbComingOut ||
        raw === "thumbUp" ||
        raw === "thumbDown" ||
        t - this.pendingFist > FIST_SETTLE_MS
      ) {
        this.pendingFist = null;
      } else if (
        t - this.pendingFist >= Math.max(profile.clickConfirmMs, this.settings.clickConfirmMs ?? 0) &&
        this.palmSpeed <= FIST_MAX_SPEED &&
        !lowConfidence
      ) {
        this.fireFist(t, actions);
      }
    }
    if (lowConfidence && this.dragging && t - (this.lowConfidenceSince ?? t) > 400) {
      this.dragging = false;
      if (this.cursor) actions.push({ type: "dragEnd", ...this.cursor });
    }

    // Intent hold: fingers closing quickly (towards a fist or pinch) while the hand isn't travelling.
    if (prev && (this.stable === "point" || this.stable === "pinch")) {
      const indexClosing = (f.ratios[0] - prev.ratios[0]) / dt < -1.6 && f.ratios[0] < 1.55;
      const pinchClosing = this.stable === "point" && (f.pinchRatio - prev.pinchRatio) / dt < -2.2 && f.pinchRatio < 0.75;
      if ((indexClosing || pinchClosing) && this.palmSpeed < 3.5 && this.cursor) {
        if (this.holdStart === null) {
          this.holdStart = t;
          this.holdPos = this.positionBefore(t - 40) ?? { ...this.cursor };
        }
      }
    }
    if (this.holdStart !== null && t - this.holdStart > INTENT_HOLD_MAX_MS) {
      this.holdStart = null;
      this.holdPos = null;
    }
    const holding = this.holdStart !== null;

    // Aim.
    const aimPose = (p: Pose) => p === "point" || p === "pinch";
    const aiming = aimPose(raw) && aimPose(this.stable) && !lowConfidence;
    const refSize = this.referenceHandSize();
    const distanceScale = refSize ? clamp(this.sizeEma / refSize, 0.6, 1.6) : 1;
    if (aiming && !holding) {
      const anchor = aimAnchor(hand);
      const mapped = mapToScreen(anchor, this.settings, distanceScale);
      this.filter.params = {
        minCutoff: profile.minCutoff,
        beta: profile.beta,
        dCutoff: 1.2,
        deadzone: clamp(Math.max(profile.deadzone, this.noise * DEADZONE_NOISE_FACTOR), 0.0008, 0.008),
        deadzoneLeak: DEADZONE_LEAK,
      };
      if (!this.aimWasActive) {
        // Resuming (after a hold, other pose or lost hand): continue from where the cursor is, no jump.
        this.filter.reset();
        this.offset = this.cursor ? { x: this.cursor.x - mapped.x, y: this.cursor.y - mapped.y } : { x: 0, y: 0 };
        this.offsetLocked = this.stable === "pinch";
      }
      const out = this.filter.filter(mapped.x, mapped.y, t / 1000);
      if (!this.offsetLocked) {
        const decay = Math.exp(-dt / 0.22);
        this.offset.x *= decay;
        this.offset.y *= decay;
      }
      // Online jitter estimate while the hand is still: adapts the dead-zone to camera noise and lighting.
      if (this.palmSpeed < 0.35 && this.aimWasActive) {
        const residual = Math.hypot(mapped.x - out.x, mapped.y - out.y);
        this.noise += (clamp(residual, 0, 0.01) - this.noise) * 0.04;
      }
      this.cursor = { x: clamp01(out.x + this.offset.x), y: clamp01(out.y + this.offset.y) };
      this.raw = { x: clamp01(mapped.x + this.offset.x), y: clamp01(mapped.y + this.offset.y) };
      this.velocity = { x: out.vx, y: out.vy };
      this.history.push({ t, ...this.cursor });
      while (this.history.length > 2 && t - this.history[0].t > 500) this.history.shift();
      actions.push({ type: "move", ...this.cursor });
      this.aimWasActive = true;
      if (this.stable === "pinch" && !this.dragging) {
        this.dragging = true;
        actions.push({ type: "dragStart", ...this.cursor });
      }
    } else {
      this.aimWasActive = false;
      this.velocity = { x: 0, y: 0 };
      this.raw = null;
    }

    // Scroll: thumb up/down scrolls until the thumb is tucked; starts with a short ramp, only from a steady hand.
    let scrolling: -1 | 0 | 1 = 0;
    if ((this.stable === "thumbUp" || this.stable === "thumbDown") && !lowConfidence) {
      if (this.scrollStart === null && this.palmSpeed < 2.5) this.scrollStart = t;
      if (this.scrollStart !== null) {
        scrolling = this.stable === "thumbUp" ? 1 : -1;
        const ramp = clamp01((t - this.scrollStart) / 220);
        const pxPerSecond = 250 + clamp01(this.settings.scrollSpeed) * 1750;
        actions.push({ type: "scroll", dy: -scrolling * pxPerSecond * dt * ramp });
      }
    } else {
      this.scrollStart = null;
    }

    // Palm: swipe for desktops, hold in the top zone for windows.
    let progress: number | null = null;
    let progressKind: EngineSnapshot["progressKind"] = null;
    let swipeDir: -1 | 0 | 1 = 0;
    const palmVisible = raw === "palm" || (this.stable === "palm" && raw === "other");
    const inTopZone = palmVisible && f.palm.y < TOP_ZONE;

    if (palmVisible && this.stable === "palm" && !lowConfidence) {
      this.palmSince ??= t;
      // After a swipe the hand must settle before another swipe counts — the natural return stroke is ignored.
      if (!this.swipeArmed) {
        if (this.palmSpeed < 0.7) {
          this.settleSince ??= t;
          if (t - this.settleSince >= 160) this.swipeArmed = true;
        } else this.settleSince = null;
      }
      this.palmHistory.push({ t, x: f.palm.x, y: f.palm.y });
      while (this.palmHistory.length && t - this.palmHistory[0].t > SWIPE_WINDOW_MS) this.palmHistory.shift();

      if (this.mode === "windows") {
        this.topHoldStart = null;
      } else if (inTopZone) {
        const recent = this.palmHistory.filter((s) => t - s.t < 300);
        const movement = recent.reduce((m, s) => Math.max(m, Math.hypot(s.x - f.palm.x, s.y - f.palm.y)), 0);
        if (movement < 0.45 * f.handSize) {
          this.topHoldStart ??= t;
          progress = Math.min(1, (t - this.topHoldStart) / WINDOWS_HOLD_MS);
          progressKind = "windows";
          if (progress >= 1) {
            actions.push({ type: "windows" });
            this.setMode("windows", t);
            this.topHoldStart = null;
            this.palmHistory = [];
            this.setFlash("Windows shown · close hand to return", t);
          }
        } else {
          this.topHoldStart = null;
          progress = 0;
          progressKind = "windows";
        }
      } else {
        this.topHoldStart = null;
        const threshold = clamp(profile.swipeHands * f.handSize, 0.08, 0.32);
        const tracked = this.palmHistory.filter((s) => s.t >= (this.palmSince ?? t));
        let best = 0;
        let bestDy = 0;
        for (const s of tracked) {
          const dx = f.palm.x - s.x;
          if (Math.abs(dx) > Math.abs(best)) {
            best = dx;
            bestDy = f.palm.y - s.y;
          }
        }
        const horizontal = Math.abs(best) > 1.4 * Math.abs(bestDy);
        const ready = t - SWIPE_COOLDOWN_MS > this.lastSwipeT && this.swipeArmed;
        progress = ready && horizontal ? Math.min(1, Math.abs(best) / threshold) : 0;
        progressKind = "swipe";
        swipeDir = best > 0 ? 1 : best < 0 ? -1 : 0;
        if (ready && horizontal && Math.abs(best) >= threshold) {
          const dir: Direction = best > 0 ? "right" : "left";
          actions.push({ type: "desktop", dir });
          if (this.mode === "desktopSent" && this.lastDesktopDir && this.lastDesktopDir !== dir) {
            this.setMode("normal", t);
            this.lastDesktopDir = null;
            this.setFlash("Desktop returned", t);
          } else {
            this.lastDesktopDir = dir;
            this.setMode("desktopSent", t);
          }
          this.lastSwipeT = t;
          this.palmHistory = [];
          this.swipeArmed = false;
          this.settleSince = null;
        }
      }
    } else {
      this.palmHistory = [];
      this.topHoldStart = null;
      if (this.stable !== "palm") {
        this.palmSince = null;
        this.swipeArmed = true;
      }
    }

    // Session gate: after a reset nothing runs until the user points and holds still.
    let outActions = actions;
    if (this.gate === "hold-still") {
      outActions = [];
      this.dragging = false;
      this.pendingFist = null;
      this.holdStart = null;
      this.holdPos = null;
      this.scrollStart = null;
      this.palmHistory = [];
      this.topHoldStart = null;
      this.clickArmed = false;
      const still = this.stable === "point" && raw === "point" && !lowConfidence && this.palmSpeed < GATE_MAX_SPEED;
      if (still) {
        this.gateSince ??= t;
        this.gateProgress = Math.min(1, (t - this.gateSince) / GATE_HOLD_MS);
        if (this.gateProgress >= 1) {
          this.gate = "ready";
          this.gateSince = null;
          this.clickArmed = true;
          this.swipeArmed = true;
          this.setFlash("Tracking ready", t);
          // Start from the current aim: the first move is emitted this frame.
          if (this.cursor) outActions = [{ type: "move", ...this.cursor }];
        }
      } else {
        this.gateSince = null;
        this.gateProgress = 0;
      }
    }

    return {
      actions: outActions,
      snapshot: this.snapshot(t, {
        handPresent: true,
        rawPose: raw,
        hand,
        progress,
        progressKind,
        swipeDir,
        inTopZone,
        scrolling,
        lowConfidence,
      }),
    };
  }

  /** Cursor position at (or just before) time `t`, from the recent history. */
  private positionBefore(t: number): { x: number; y: number } | null {
    for (let i = this.history.length - 1; i >= 0; i--) if (this.history[i].t <= t) return { x: this.history[i].x, y: this.history[i].y };
    return this.history.length ? { x: this.history[0].x, y: this.history[0].y } : null;
  }

  /** Where the user was pointing before a click/pinch started forming. */
  private intentPosition(): { x: number; y: number } | null {
    return this.holdPos ?? this.cursor;
  }

  private onPoseChange(previous: Pose, next: Pose, t: number, actions: AirAction[]) {
    if (previous === "pinch" && this.dragging) {
      this.dragging = false;
      if (this.cursor) actions.push({ type: "dragEnd", ...this.cursor });
    }
    // Point ↔ pinch hand-off: re-anchor so the cursor never jumps.
    if ((previous === "pinch" || next === "pinch") && this.aimWasActive) this.aimWasActive = false;

    if (next === "pinch") {
      const at = this.intentPosition();
      if (at) {
        this.cursor = { ...at };
        this.dragging = true;
        actions.push({ type: "move", ...at }, { type: "dragStart", ...at });
      }
      this.holdStart = null;
      this.holdPos = null;
      this.clickArmed = true;
      return;
    }
    if (next === "thumbUp" || next === "thumbDown") {
      this.clickArmed = false;
      return;
    }
    if (next === "point" || next === "palm") {
      this.clickArmed = true;
      if (next === "point") {
        this.holdStart = null;
        this.holdPos = null;
      }
      return;
    }
    if (next !== "fist" || !this.clickArmed || t - this.lastClickT < CLICK_COOLDOWN_MS) return;
    // Confirmed in update(): held briefly, thumb tucked, hand not travelling fast.
    this.pendingFist = this.candidateSince;
    this.pendingFistBreaks = 0;
  }

  private fireFist(t: number, actions: AirAction[]) {
    this.pendingFist = null;
    this.clickArmed = false;
    this.lastClickT = t;
    const at = this.intentPosition();
    this.holdStart = null;
    this.holdPos = null;
    if (this.mode === "windows") {
      actions.push({ type: "return" });
      this.setMode("normal", t);
      this.setFlash("Returned", t);
    } else if (this.mode === "desktopSent") {
      this.setMode("normal", t);
      this.lastDesktopDir = null;
      this.setFlash("Swipe reset", t);
    } else if (at) {
      this.cursor = { ...at };
      actions.push({ type: "click", ...at });
      this.setFlash("Click sent", t);
    }
  }

  private setMode(mode: EngineMode, t: number) {
    this.mode = mode;
    this.modeT = t;
  }

  private setFlash(text: string, t: number) {
    this.flash = { text, until: t + FLASH_MS };
  }

  private snapshot(
    t: number,
    partial: Pick<
      EngineSnapshot,
      "handPresent" | "rawPose" | "hand" | "progress" | "progressKind" | "swipeDir" | "inTopZone" | "scrolling" | "lowConfidence"
    >,
  ): EngineSnapshot {
    const pct = (p: number | null) => `${Math.round((p ?? 0) * 100)}%`;
    let status: string;
    if (this.gate === "hold-still") status = partial.handPresent && this.gateProgress > 0 ? `Point and hold still · ${pct(this.gateProgress)}` : "Point and hold still";
    else if (this.flash && t < this.flash.until) status = this.flash.text;
    else if (!partial.handPresent)
      status = this.mode === "windows" ? "Windows open · close hand to return" : "Hand not clear · bring it into the guide";
    else if (partial.lowConfidence) status = "Hand unclear · hold steady in good light";
    else if (this.dragging) status = "Pinch · dragging";
    else if (partial.scrolling !== 0)
      status = `Thumb ${partial.scrolling > 0 ? "up · scrolling ↑" : "down · scrolling ↓"} · tuck thumb to stop`;
    else if (this.mode === "windows") status = "Windows open · close hand to return";
    else if (partial.progressKind === "windows") status = `Show windows · palm still · ${pct(partial.progress)}`;
    else if (this.mode === "desktopSent" && (partial.progress ?? 0) < 0.1)
      status = "Desktop sent · reverse to return / close hand to reset";
    else if (partial.progressKind === "swipe") status = `Palm swipe ready · ${pct(partial.progress)}`;
    else if (this.stable === "point") status = "Point · aiming";
    else if (this.stable === "fist") status = "Hand closed · open to aim";
    else status = "Hand detected · point to aim";

    const refSize = this.referenceHandSize();
    const distanceScale = refSize && this.sizeEma ? clamp(this.sizeEma / refSize, 0.6, 1.6) : 1;
    return {
      ...partial,
      gate: this.gate,
      gateProgress: this.gateProgress,
      pose: this.stable,
      cursor: this.cursor,
      cursorVelocity: this.velocity,
      cursorRaw: this.raw,
      dragging: this.dragging,
      mode: this.mode,
      status,
      aimBox: effectiveAimBox(this.settings, distanceScale),
      holding: this.holdStart !== null,
      noise: this.noise,
    };
  }
}
