import { DEFAULT_CALIBRATION, type Calibration } from "../lib/gestures.ts";
import { DEFAULT_EVENT_GESTURES, type EventGestureSettings } from "./controller.ts";

export type Quality = "low" | "medium" | "high";

export type PerformanceMode = "balanced" | "low-latency";

/** Active display / interaction area as insets from each edge, in percent of the browser window. */
export interface DisplayArea {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface EventSettings {
  // Brand
  brandTitle: string;
  tagline: string;
  accentHue: number;
  // Display
  quality: Quality;
  renderScale: number;
  showCameraPreview: boolean;
  showStatus: boolean;
  showHints: boolean;
  hideSystemCursor: boolean;
  autoAttract: boolean;
  /** Lower scene cost automatically when hand tracking or rendering slows down. */
  adaptiveQuality: boolean;
  attractIntervalMs: number;
  startScene: number;
  // Camera & tracking
  deviceId: string;
  mirror: boolean;
  hand: "either" | "left" | "right";
  followNearest: boolean;
  sensitivity: number;
  scrollSpeed: number;
  calibration: Calibration;
  calibrated: boolean;
  detectionConfidence: number;
  trackingConfidence: number;
  gestures: EventGestureSettings;
  // Large displays (LED walls)
  /** Region of the output that is actually visible on the LED wall; everything renders and maps inside it. */
  displayArea: DisplayArea;
  /** Cursor, spotlight and action-feedback size multiplier. */
  cursorScale: number;
  /** "low-latency" caps visual cost and shortens transitions so tracking gets the GPU first. */
  performanceMode: PerformanceMode;
  /** Same cursor gain horizontally and vertically, whatever the wall's aspect ratio. */
  uniformGain: boolean;
  /** Longer fist confirmation for public installations (fewer accidental selects). */
  strictClicks: boolean;
  /** Show a visible confirmation when select / grab / drop / navigate executes. */
  actionFeedback: boolean;
  /** Last measured display + camera latency (ms), informational. */
  displayLatencyMs: number | null;
}

export const DEFAULT_EVENT_SETTINGS: EventSettings = {
  brandTitle: "JARVIS AIR",
  tagline: "Step into the future. Control it with your hands.",
  accentHue: 188,
  quality: "high",
  renderScale: 1,
  showCameraPreview: true,
  showStatus: true,
  showHints: true,
  hideSystemCursor: true,
  autoAttract: true,
  adaptiveQuality: true,
  attractIntervalMs: 18000,
  startScene: 0,
  deviceId: "",
  mirror: true,
  hand: "either",
  // Following the nearest person needs two-hand detection (~60% more GPU time per frame); off by default.
  followNearest: false,
  sensitivity: 0.6,
  scrollSpeed: 0.5,
  calibration: DEFAULT_CALIBRATION,
  calibrated: false,
  detectionConfidence: 0.6,
  trackingConfidence: 0.5,
  gestures: DEFAULT_EVENT_GESTURES,
  displayArea: { left: 0, top: 0, right: 0, bottom: 0 },
  cursorScale: 1.25,
  performanceMode: "balanced",
  uniformGain: true,
  strictClicks: true,
  actionFeedback: true,
  displayLatencyMs: null,
};

/** Fist hold required before a select in strict mode (ms). */
export const STRICT_CLICK_CONFIRM_MS = 320;

const KEY = "jarvis-air:event-settings";

export function loadEventSettings(): EventSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_EVENT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<EventSettings>;
    return {
      ...DEFAULT_EVENT_SETTINGS,
      ...parsed,
      calibration: { ...DEFAULT_CALIBRATION, ...parsed.calibration },
      gestures: { ...DEFAULT_EVENT_GESTURES, ...parsed.gestures },
      displayArea: { ...DEFAULT_EVENT_SETTINGS.displayArea, ...parsed.displayArea },
    };
  } catch {
    return DEFAULT_EVENT_SETTINGS;
  }
}

export function saveEventSettings(settings: EventSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable (private mode) — settings last for this session */
  }
}
