import { TOP_ZONE, type EngineSnapshot, type Landmark } from "./gestures";

const CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

const CYAN = "70, 224, 255";
const GREEN = "124, 255, 150";

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function label(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  scale: number,
  alpha = 0.9,
  align: CanvasTextAlign = "left",
) {
  ctx.font = `600 ${Math.round(11 * scale)}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const w = ctx.measureText(text).width;
  const padX = 7 * scale;
  const h = 20 * scale;
  const bx = align === "left" ? x : align === "right" ? x - w - padX * 2 : x - w / 2 - padX;
  ctx.fillStyle = `rgba(8, 12, 16, ${0.6 * alpha})`;
  roundRect(ctx, bx, y - h / 2, w + padX * 2, h, 6 * scale);
  ctx.fill();
  ctx.fillStyle = `rgba(${CYAN}, ${alpha})`;
  ctx.fillText(text, bx + padX, y + 0.5);
}

/**
 * Draws the guide (aim box, top windows zone, desktop swipe hints) and the tracked hand onto a
 * canvas that sits on top of the mirrored camera preview. Snapshot coordinates are already mirrored.
 */
export interface OverlayLabels {
  /** Name of the top-zone action (PC mode: "SHOW WINDOWS"). */
  topZone: string;
  /** Name of the palm-swipe target (PC mode: "DESKTOP"). */
  swipe: string;
}

const PC_LABELS: OverlayLabels = { topZone: "SHOW WINDOWS", swipe: "DESKTOP" };

export function drawOverlay(
  canvas: HTMLCanvasElement,
  snap: EngineSnapshot | null,
  opts: { paused: boolean; labels?: OverlayLabels },
) {
  const names = opts.labels ?? PC_LABELS;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  const s = Math.max(1, W / 720);
  ctx.clearRect(0, 0, W, H);
  if (!snap) return;

  // Top zone — a palm held still here shows windows.
  const zoneActive = snap.progressKind === "windows";
  const zoneH = TOP_ZONE * H;
  const zg = ctx.createLinearGradient(0, 0, 0, zoneH);
  zg.addColorStop(0, `rgba(${CYAN}, ${zoneActive ? 0.22 : 0.07})`);
  zg.addColorStop(1, `rgba(${CYAN}, 0)`);
  ctx.fillStyle = zg;
  ctx.fillRect(W * 0.18, 0, W * 0.64, zoneH);
  ctx.strokeStyle = `rgba(${CYAN}, ${zoneActive ? 0.8 : 0.25})`;
  ctx.lineWidth = 1.5 * s;
  ctx.setLineDash([6 * s, 6 * s]);
  ctx.beginPath();
  ctx.moveTo(W * 0.18, zoneH);
  ctx.lineTo(W * 0.82, zoneH);
  ctx.stroke();
  ctx.setLineDash([]);
  const windowsText = zoneActive
    ? `${names.topZone} · palm still · ${Math.round((snap.progress ?? 0) * 100)}%`
    : snap.mode === "windows"
      ? `${names.topZone === PC_LABELS.topZone ? "WINDOWS" : names.topZone} OPEN · close hand to return`
      : `${names.topZone} · palm still 1s`;
  label(ctx, windowsText, W / 2, Math.max(zoneH - 16 * s, 64 * s), s, zoneActive || snap.mode === "windows" ? 1 : 0.7, "center");
  if (zoneActive && snap.progress) {
    ctx.fillStyle = `rgba(${GREEN}, 0.9)`;
    ctx.fillRect(W * 0.18, zoneH - 3 * s, W * 0.64 * snap.progress, 3 * s);
  }

  // Aim box corners — pointing inside this box reaches the whole screen.
  const b = snap.aimBox;
  const aiming = snap.pose === "point" || snap.pose === "pinch";
  ctx.strokeStyle = `rgba(${aiming ? GREEN : CYAN}, ${aiming ? 0.75 : 0.35})`;
  ctx.lineWidth = 2 * s;
  const bx = b.x0 * W;
  const by = b.y0 * H;
  const bw = (b.x1 - b.x0) * W;
  const bh = (b.y1 - b.y0) * H;
  const c = Math.min(bw, bh) * 0.12;
  ctx.beginPath();
  const corners: Array<[number, number, number, number]> = [
    [bx, by, 1, 1],
    [bx + bw, by, -1, 1],
    [bx, by + bh, 1, -1],
    [bx + bw, by + bh, -1, -1],
  ];
  for (const [x, y, dx, dy] of corners) {
    ctx.moveTo(x + dx * c, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * c);
  }
  ctx.stroke();

  // Desktop swipe hints on the edges.
  const swipe = snap.progressKind === "swipe" ? (snap.progress ?? 0) : 0;
  const leftA = snap.swipeDir < 0 ? 0.6 + swipe * 0.4 : 0.6;
  const rightA = snap.swipeDir > 0 ? 0.6 + swipe * 0.4 : 0.6;
  label(ctx, `← ${names.swipe}`, 12 * s, H * 0.55, s, leftA, "left");
  label(ctx, `${names.swipe} →`, W - 12 * s, H * 0.55, s, rightA, "right");
  if (swipe > 0 && snap.swipeDir !== 0) {
    const right = snap.swipeDir > 0;
    const g = ctx.createLinearGradient(right ? W : 0, 0, right ? W * 0.75 : W * 0.25, 0);
    g.addColorStop(0, `rgba(${CYAN}, ${0.35 * swipe})`);
    g.addColorStop(1, `rgba(${CYAN}, 0)`);
    ctx.fillStyle = g;
    ctx.fillRect(right ? W * 0.75 : 0, 0, W * 0.25, H);
  }

  if (!snap.hand) return;
  const hand = snap.hand;
  const P = (l: Landmark): [number, number] => [l.x * W, l.y * H];
  const color = opts.paused ? "180, 180, 190" : snap.dragging ? GREEN : CYAN;

  // Glow via a wide translucent stroke under the line: much cheaper to rasterize than canvas shadowBlur.
  ctx.save();
  ctx.lineCap = "round";
  ctx.beginPath();
  for (const [a, z] of CONNECTIONS) {
    const [ax, ay] = P(hand[a]);
    const [zx, zy] = P(hand[z]);
    ctx.moveTo(ax, ay);
    ctx.lineTo(zx, zy);
  }
  ctx.strokeStyle = `rgba(${color}, 0.22)`;
  ctx.lineWidth = 9 * s;
  ctx.stroke();
  ctx.strokeStyle = `rgba(${color}, 0.9)`;
  ctx.lineWidth = 3 * s;
  ctx.stroke();
  ctx.restore();

  for (let i = 0; i < hand.length; i++) {
    const [x, y] = P(hand[i]);
    const tip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
    ctx.beginPath();
    ctx.arc(x, y, (tip ? 4.5 : 3) * s, 0, Math.PI * 2);
    ctx.fillStyle = tip ? `rgba(${GREEN}, 1)` : "rgba(255,255,255,0.9)";
    ctx.fill();
  }

  // Aim reticle on the index finger / pinch point.
  if (aiming && !opts.paused) {
    const pinch = snap.pose === "pinch";
    const px = pinch ? ((hand[4].x + hand[8].x) / 2) * W : hand[8].x * W;
    const py = pinch ? ((hand[4].y + hand[8].y) / 2) * H : hand[8].y * H;
    ctx.strokeStyle = `rgba(${GREEN}, 0.95)`;
    ctx.lineWidth = 2 * s;
    ctx.beginPath();
    ctx.arc(px, py, (pinch ? 10 : 16) * s, 0, Math.PI * 2);
    ctx.stroke();
  }

  if (snap.scrolling !== 0) {
    const [wx, wy] = P(hand[0]);
    label(ctx, snap.scrolling > 0 ? "SCROLL ↑" : "SCROLL ↓", wx, Math.min(H - 16 * s, wy + 26 * s), s, 1, "center");
  }
}
