import type { AirAction, EngineSnapshot, Pose } from "../lib/gestures.ts";

/**
 * Event Experience controller.
 *
 * Sits on top of the shared GestureEngine and turns its raw actions into safe, public-facing
 * commands for large-screen experiences: confidence and distance gating, an acquire delay so
 * passers-by don't trigger anything, per-command cooldowns, stepped thumb navigation, and idle
 * detection. Pure logic — no DOM — so it is unit-testable.
 */

export type EventCommand =
  | { type: "select"; x: number; y: number }
  | { type: "dragStart"; x: number; y: number }
  | { type: "dragMove"; x: number; y: number; dx: number; dy: number }
  | { type: "dragEnd"; x: number; y: number }
  | { type: "navigate"; step: 1 | -1 }
  | { type: "scene"; dir: 1 | -1 }
  | { type: "overview" }
  | { type: "back"; x: number; y: number };

export interface EventGestureSettings {
  /** Minimum MediaPipe hand score (0..1) before a hand may control the experience. */
  minConfidence: number;
  /** Minimum hand size (wrist → knuckle, fraction of frame height). Filters people far in the background. */
  minHandSize: number;
  /** A qualified hand must be held this long before commands are accepted. */
  acquireMs: number;
  sceneCooldownMs: number;
  selectCooldownMs: number;
  overviewCooldownMs: number;
  /** Thumb held up/down repeats navigation at this interval. */
  navigateRepeatMs: number;
  /** No qualified hand for this long → idle / attract state. */
  idleTimeoutMs: number;
}

export const DEFAULT_EVENT_GESTURES: EventGestureSettings = {
  minConfidence: 0.65,
  minHandSize: 0.06,
  acquireMs: 350,
  sceneCooldownMs: 1400,
  selectCooldownMs: 650,
  overviewCooldownMs: 1500,
  navigateRepeatMs: 750,
  idleTimeoutMs: 8000,
};

export type EngagementState = "idle" | "searching" | "far" | "unsteady" | "acquiring" | "active";

export interface EventPointer {
  /** Normalized 0..1 screen position, or null before the first aim. */
  x: number | null;
  y: number | null;
  /** Cursor velocity (screen units/s) and raw measurement, for display-rate prediction. */
  vx: number;
  vy: number;
  rx: number | null;
  ry: number | null;
  /** Incremented whenever a new aim sample arrived (x/y changed from tracking). */
  sample: number;
  engagement: EngagementState;
  /** 0..1 while acquiring. */
  acquire: number;
  pose: Pose;
  dragging: boolean;
  scrolling: -1 | 0 | 1;
  progress: number | null;
  progressKind: EngineSnapshot["progressKind"];
  swipeDir: -1 | 0 | 1;
  label: string;
}

export interface EventFrameInput {
  snapshot: EngineSnapshot;
  actions: AirAction[];
  score: number;
  handSize: number;
  t: number;
}

export interface EventFrameOutput {
  pointer: EventPointer;
  commands: EventCommand[];
}

/** Once a guest is engaged, their confidence may dip this much below the threshold without losing control. */
const ENGAGED_CONFIDENCE_MARGIN = 0.15;
/** Brief tracking dropouts shorter than this don't disengage the guest. */
const ENGAGED_GRACE_MS = 300;

const POSE_LABEL: Record<Pose, string> = {
  none: "Raise your hand",
  point: "Point · aim",
  pinch: "Pinch · drag",
  fist: "Fist · select",
  palm: "Open palm · swipe for scenes",
  thumbUp: "Thumb up · next",
  thumbDown: "Thumb down · previous",
  other: "Point to aim",
};

export class EventController {
  settings: EventGestureSettings;

  private qualifiedSince: number | null = null;
  private lastQualifiedT = -Infinity;
  private x: number | null = null;
  private y: number | null = null;
  private dragging = false;
  private lastScrolling: -1 | 0 | 1 = 0;
  private lastNavigateT = -Infinity;
  private lastSceneT = -Infinity;
  private lastSelectT = -Infinity;
  private lastOverviewT = -Infinity;
  private started = false;
  private wasActive = false;
  private sampleCount = 0;

  constructor(settings: EventGestureSettings = DEFAULT_EVENT_GESTURES) {
    this.settings = settings;
  }

  reset(): void {
    this.qualifiedSince = null;
    this.lastQualifiedT = -Infinity;
    this.dragging = false;
    this.lastScrolling = 0;
    this.started = false;
    this.wasActive = false;
  }

  /**
   * Reset Tracking Session: clears pointer, engagement, cooldowns and any drag in progress.
   * Returns the commands needed to release an active drag cleanly (never a select).
   */
  resetSession(): EventCommand[] {
    const release: EventCommand[] = this.dragging ? [{ type: "dragEnd", x: this.x ?? 0.5, y: this.y ?? 0.5 }] : [];
    this.reset();
    this.x = null;
    this.y = null;
    this.lastNavigateT = -Infinity;
    this.lastSceneT = -Infinity;
    this.lastSelectT = -Infinity;
    this.lastOverviewT = -Infinity;
    return release;
  }

  update({ snapshot, actions, score, handSize, t }: EventFrameInput): EventFrameOutput {
    const s = this.settings;
    const commands: EventCommand[] = [];
    if (!this.started) {
      // Treat the start of a session as "just seen" so the idle screen doesn't flash immediately.
      this.lastQualifiedT = t;
      this.started = true;
    }

    let engagement: EngagementState;
    const present = snapshot.handPresent;
    const farAway = present && handSize < s.minHandSize;
    // Hysteresis: an engaged guest keeps control through small confidence dips and short dropouts.
    const floor = this.wasActive ? s.minConfidence - ENGAGED_CONFIDENCE_MARGIN : s.minConfidence;
    const unsteady = present && !farAway && score < floor;
    const qualified = present && !farAway && !unsteady;
    const inGrace = !qualified && this.wasActive && t - this.lastQualifiedT <= ENGAGED_GRACE_MS;

    if (qualified) {
      this.qualifiedSince ??= t;
      this.lastQualifiedT = t;
    } else if (!inGrace) {
      this.qualifiedSince = null;
    }
    const acquire = qualified || inGrace ? Math.min(1, (t - (this.qualifiedSince ?? t)) / Math.max(1, s.acquireMs)) : 0;
    // While the engine's session gate is closed (after a reset) the guest is never "active": no commands.
    const gated = snapshot.gate !== undefined && snapshot.gate !== "ready";
    const active = !gated && ((qualified && acquire >= 1) || inGrace);
    this.wasActive = active;

    if (active) engagement = "active";
    else if (qualified) engagement = "acquiring";
    else if (farAway) engagement = "far";
    else if (unsteady) engagement = "unsteady";
    else engagement = t - this.lastQualifiedT > s.idleTimeoutMs ? "idle" : "searching";

    // Always release a drag when control is lost.
    if (!active && this.dragging) {
      this.dragging = false;
      commands.push({ type: "dragEnd", x: this.x ?? 0.5, y: this.y ?? 0.5 });
    }

    if (active) {
      for (const action of actions) {
        switch (action.type) {
          case "move": {
            if (this.dragging && this.x !== null && this.y !== null) {
              const dx = action.x - this.x;
              const dy = action.y - this.y;
              if (dx !== 0 || dy !== 0) commands.push({ type: "dragMove", x: action.x, y: action.y, dx, dy });
            }
            this.x = action.x;
            this.y = action.y;
            this.sampleCount++;
            break;
          }
          case "click":
            if (t - this.lastSelectT >= s.selectCooldownMs) {
              this.lastSelectT = t;
              commands.push({ type: "select", x: action.x, y: action.y });
            }
            break;
          case "dragStart":
            if (!this.dragging) {
              this.dragging = true;
              this.x = action.x;
              this.y = action.y;
              commands.push({ type: "dragStart", x: action.x, y: action.y });
            }
            break;
          case "dragEnd":
            if (this.dragging) {
              this.dragging = false;
              commands.push({ type: "dragEnd", x: action.x, y: action.y });
            }
            break;
          case "desktop":
            if (t - this.lastSceneT >= s.sceneCooldownMs) {
              this.lastSceneT = t;
              commands.push({ type: "scene", dir: action.dir === "right" ? 1 : -1 });
            }
            break;
          case "windows":
            if (t - this.lastOverviewT >= s.overviewCooldownMs) {
              this.lastOverviewT = t;
              commands.push({ type: "overview" });
            }
            break;
          case "return":
            if (t - this.lastSelectT >= s.selectCooldownMs) {
              this.lastSelectT = t;
              commands.push({ type: "back", x: this.x ?? 0.5, y: this.y ?? 0.5 });
            }
            break;
          case "scroll":
            break;
        }
      }

      // Thumb navigation: one step on engage, then repeat while held.
      const scrolling = snapshot.scrolling;
      if (scrolling !== 0) {
        const fresh = this.lastScrolling !== scrolling;
        if (fresh || t - this.lastNavigateT >= s.navigateRepeatMs) {
          this.lastNavigateT = t;
          commands.push({ type: "navigate", step: scrolling > 0 ? 1 : -1 });
        }
      }
      this.lastScrolling = scrolling;
    } else {
      this.lastScrolling = 0;
    }

    let label: string;
    if (gated) {
      label = snapshot.handPresent && snapshot.gateProgress > 0 ? `Point and hold still · ${Math.round(snapshot.gateProgress * 100)}%` : "Point and hold still";
    } else switch (engagement) {
      case "idle":
      case "searching":
        label = "Raise your hand to begin";
        break;
      case "far":
        label = "Step closer to the screen";
        break;
      case "unsteady":
        label = "Hold your hand steady";
        break;
      case "acquiring":
        label = "Hand detected";
        break;
      default:
        if (snapshot.progressKind === "windows") label = `Hold still for menu · ${Math.round((snapshot.progress ?? 0) * 100)}%`;
        else if (snapshot.progressKind === "swipe" && (snapshot.progress ?? 0) > 0.15) label = "Swipe to change scene";
        else if (this.dragging) label = "Pinch · dragging";
        else label = snapshot.pose === "none" ? "Hand detected · point to aim" : POSE_LABEL[snapshot.pose];
    }

    return {
      commands,
      pointer: {
        x: this.x,
        y: this.y,
        vx: active ? snapshot.cursorVelocity.x : 0,
        vy: active ? snapshot.cursorVelocity.y : 0,
        rx: snapshot.cursorRaw?.x ?? null,
        ry: snapshot.cursorRaw?.y ?? null,
        sample: this.sampleCount,
        engagement,
        acquire,
        pose: active ? snapshot.pose : "none",
        dragging: this.dragging,
        scrolling: active ? snapshot.scrolling : 0,
        progress: active ? snapshot.progress : null,
        progressKind: active ? snapshot.progressKind : null,
        swipeDir: active ? snapshot.swipeDir : 0,
        label,
      },
    };
  }
}
