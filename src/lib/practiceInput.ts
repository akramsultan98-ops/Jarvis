import type { AirAction } from "./gestures";

const CLICKABLE = 'button, a, [role="button"], [data-air-click], input, select, label';

function scrollableAncestor(el: Element | null, boundary: HTMLElement): HTMLElement | null {
  let node: Element | null = el;
  while (node && node !== boundary.parentElement) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
    }
    node = node.parentElement;
  }
  return null;
}

export interface CursorView {
  x: number;
  y: number;
  visible: boolean;
  pressed: boolean;
}

/**
 * Practice mode output: drives a virtual cursor inside the practice stage and turns gesture
 * actions into real DOM clicks, scrolls and drags on the sandbox — never the system cursor.
 */
export class PracticeInput {
  private stage: HTMLElement | null = null;
  private hoverEl: Element | null = null;
  private dragEl: Element | null = null;
  private pos = { x: 0, y: 0 };
  private lastHoverAt = 0;
  private lastHoverPos = { x: -999, y: -999 };
  private onCursor: (c: CursorView) => void;
  private onClickFx: (x: number, y: number) => void;

  constructor(onCursor: (c: CursorView) => void, onClickFx: (x: number, y: number) => void) {
    this.onCursor = onCursor;
    this.onClickFx = onClickFx;
  }

  attach(stage: HTMLElement | null) {
    this.stage = stage;
  }

  hide() {
    this.setHover(null);
    this.endDrag();
    this.onCursor({ ...this.pos, visible: false, pressed: false });
  }

  /**
   * Moves the virtual cursor. Called every display frame by the cursor animator, so it only does cheap work:
   * a transform write, drag-move events, and a throttled hover hit-test (elementFromPoint can force layout).
   */
  pointer(nx: number, ny: number) {
    const stage = this.stage;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    this.pos = { x: nx * rect.width, y: ny * rect.height };
    const { cx, cy } = this.client(rect);
    this.onCursor({ ...this.pos, visible: true, pressed: !!this.dragEl });
    this.dragEl?.dispatchEvent(new CustomEvent("airdrag", { detail: { phase: "move", clientX: cx, clientY: cy } }));
    const now = performance.now();
    const moved = Math.hypot(cx - this.lastHoverPos.x, cy - this.lastHoverPos.y);
    if (now - this.lastHoverAt > 60 && moved > 2) {
      this.lastHoverAt = now;
      this.lastHoverPos = { x: cx, y: cy };
      this.setHover(this.elementAt(cx, cy)?.closest(CLICKABLE) ?? null);
    }
  }

  handle(action: AirAction) {
    const stage = this.stage;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();

    switch (action.type) {
      case "move":
        this.pointer(action.x, action.y);
        break;
      case "click": {
        this.pos = { x: action.x * rect.width, y: action.y * rect.height };
        const { cx, cy } = this.client(rect);
        this.onClickFx(this.pos.x, this.pos.y);
        const el = this.elementAt(cx, cy);
        const target = (el?.closest(CLICKABLE) ?? el) as HTMLElement | null;
        if (target && stage.contains(target)) {
          if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) target.focus();
          target.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }),
          );
        }
        break;
      }
      case "dragStart": {
        const { cx, cy } = this.client(rect);
        const el = this.elementAt(cx, cy)?.closest("[data-air-draggable]") ?? null;
        this.dragEl = el;
        el?.dispatchEvent(new CustomEvent("airdrag", { detail: { phase: "start", clientX: cx, clientY: cy } }));
        this.onCursor({ ...this.pos, visible: true, pressed: true });
        break;
      }
      case "dragEnd":
        this.endDrag();
        this.onCursor({ ...this.pos, visible: true, pressed: false });
        break;
      case "scroll": {
        const { cx, cy } = this.client(rect);
        const scroller =
          scrollableAncestor(this.elementAt(cx, cy), stage) ??
          (stage.querySelector('[data-air-active="true"] [data-air-scroll]') as HTMLElement | null);
        scroller?.scrollBy({ top: action.dy });
        break;
      }
      default:
        break;
    }
  }

  private endDrag() {
    const el = this.dragEl;
    this.dragEl = null;
    if (!el || !this.stage) return;
    const { cx, cy } = this.client(this.stage.getBoundingClientRect());
    el.dispatchEvent(new CustomEvent("airdrag", { detail: { phase: "end", clientX: cx, clientY: cy } }));
  }

  private client(rect: DOMRect) {
    return { cx: rect.left + this.pos.x, cy: rect.top + this.pos.y };
  }

  private elementAt(cx: number, cy: number): Element | null {
    const el = document.elementFromPoint(cx, cy);
    return el && this.stage?.contains(el) ? el : null;
  }

  private setHover(el: Element | null) {
    if (el === this.hoverEl) return;
    this.hoverEl?.removeAttribute("data-air-hover");
    el?.setAttribute("data-air-hover", "true");
    this.hoverEl = el;
  }
}
