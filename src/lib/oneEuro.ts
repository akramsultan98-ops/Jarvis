// Adaptive low-latency filters for hand-tracked pointers.
// One Euro filter: https://gery.casiez.net/1euro/ — low jitter when still, low lag when moving fast.

function alpha(cutoff: number, dt: number): number {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
}

/** Classic scalar One Euro filter (kept for compatibility). */
export class OneEuroFilter {
  private x: number | null = null;
  private dx = 0;
  minCutoff: number;
  beta: number;
  dCutoff: number;

  constructor(minCutoff = 1.2, beta = 3, dCutoff = 1) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  filter(value: number, dt: number): number {
    if (this.x === null || dt <= 0) {
      this.x = value;
      this.dx = 0;
      return value;
    }
    const rawDx = (value - this.x) / dt;
    this.dx += alpha(this.dCutoff, dt) * (rawDx - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += alpha(cutoff, dt) * (value - this.x);
    return this.x;
  }

  reset(): void {
    this.x = null;
    this.dx = 0;
  }
}

export interface PointerFilterParams {
  /** Cutoff (Hz) when the hand is still. Lower = steadier, laggier. */
  minCutoff: number;
  /** Cutoff increase per unit of speed (screens/second). Higher = snappier fast moves. */
  beta: number;
  /** Cutoff (Hz) of the speed estimate. */
  dCutoff: number;
  /** Soft dead-zone radius (screen units). Movements smaller than this are treated as sensor jitter. */
  deadzone: number;
  /**
   * Minimum gain inside the dead-zone (0..1). A small leak lets the cursor still converge exactly onto a
   * stationary target instead of freezing up to one dead-zone away. Default 0.06.
   */
  deadzoneLeak?: number;
}

export interface FilteredPoint {
  x: number;
  y: number;
  /** Output velocity in screen units per second. */
  vx: number;
  vy: number;
  /** The raw measurement this output was computed from (used to bound prediction). */
  rx: number;
  ry: number;
}

const smoothstep = (e0: number, e1: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * 2D One Euro filter for cursors.
 *
 * Improvements over two independent scalar filters:
 * - the cutoff is driven by the *vector* speed, so diagonal moves are not distorted and both axes react together;
 * - a soft dead-zone freezes sub-pixel sensor jitter (a hand held still produces no cursor motion)
 *   while any deliberate movement passes through unchanged;
 * - it reports its own output velocity, used for display-rate prediction.
 */
export class PointerFilter {
  params: PointerFilterParams;
  private x = 0;
  private y = 0;
  private dx = 0;
  private dy = 0;
  private vx = 0;
  private vy = 0;
  private lastT: number | null = null;

  constructor(params: PointerFilterParams) {
    this.params = params;
  }

  get initialized() {
    return this.lastT !== null;
  }

  reset(): void {
    this.lastT = null;
    this.dx = this.dy = this.vx = this.vy = 0;
  }

  /** @param t seconds */
  filter(rx: number, ry: number, t: number): FilteredPoint {
    const p = this.params;
    if (this.lastT === null) {
      this.lastT = t;
      this.x = rx;
      this.y = ry;
      return { x: rx, y: ry, vx: 0, vy: 0, rx, ry };
    }
    const dt = Math.min(0.1, Math.max(1 / 240, t - this.lastT));
    this.lastT = t;

    const ex = rx - this.x;
    const ey = ry - this.y;
    const ad = alpha(p.dCutoff, dt);
    this.dx += ad * (ex / dt - this.dx);
    this.dy += ad * (ey / dt - this.dy);
    const speed = Math.hypot(this.dx, this.dy);

    let a = alpha(p.minCutoff + p.beta * speed, dt);
    if (p.deadzone > 0) {
      const err = Math.hypot(ex, ey);
      const leak = p.deadzoneLeak ?? 0.06;
      a *= leak + (1 - leak) * smoothstep(p.deadzone * 0.35, p.deadzone * 1.6, err);
    }
    const nx = this.x + a * ex;
    const ny = this.y + a * ey;
    const av = alpha(12, dt);
    this.vx += av * ((nx - this.x) / dt - this.vx);
    this.vy += av * ((ny - this.y) / dt - this.vy);
    this.x = nx;
    this.y = ny;
    return { x: nx, y: ny, vx: this.vx, vy: this.vy, rx, ry };
  }
}
