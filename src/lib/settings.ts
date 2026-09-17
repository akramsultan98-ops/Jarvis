import { DEFAULT_CALIBRATION, type Calibration } from "./gestures";

export type HandPreference = "either" | "left" | "right";

export interface StoredSettings {
  hand: HandPreference;
  sensitivity: number;
  scrollSpeed: number;
  calibration: Calibration;
}

export const DEFAULT_SETTINGS: StoredSettings = {
  hand: "either",
  sensitivity: 0.55,
  scrollSpeed: 0.5,
  calibration: DEFAULT_CALIBRATION,
};

const SETTINGS_KEY = "jarvis-air:settings";
const TOKEN_KEY = "jarvis-air:agent-token";

export function loadSettings(): StoredSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<StoredSettings>;
    return { ...DEFAULT_SETTINGS, ...parsed, calibration: { ...DEFAULT_CALIBRATION, ...parsed.calibration } };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: StoredSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
}

export function loadAgentToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveAgentToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable */
  }
}

export function detectPlatform(): { os: "mac" | "windows" | "linux" | "mobile" | "other"; label: string } {
  if (typeof navigator === "undefined") return { os: "other", label: "Computer" };
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod|Android/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1))
    return { os: "mobile", label: "Device" };
  if (/Mac/i.test(ua)) return { os: "mac", label: "Mac" };
  if (/Win/i.test(ua)) return { os: "windows", label: "PC" };
  if (/Linux|CrOS/i.test(ua)) return { os: "linux", label: "PC" };
  return { os: "other", label: "Computer" };
}
