// The stick-to-bottom state machine (DESIGN §4.6.5), shared by the channel timeline and the discussion
// column (and meant for the editor's follow mode). Re-implemented after Twitch chat's logic, no code taken:
//
//   - only user actions count: wheel, touchmove, keydown inside the list (PageUp/PageDown/Home/End/↑/↓) and
//     pointerdown on the scrollbar; scroll events caused by the program itself never pause the list;
//   - dist = scrollHeight − scrollTop − clientHeight, threshold 10 px;
//   - stuck  → a user action leaves dist > 10        → paused
//     paused → dist ≤ 10 (however it got there)      → stuck, the new-message count resets;
//   - a new message while stuck scrolls to the bottom (smoothly when less than a screen away); while paused
//     it only increments the count;
//   - a size change while stuck sticks again.
//
// The element is plain DOM, so the controller works without React; useStickToBottom wires it to a
// component and exposes its state.

import { useEffect, useRef, useSyncExternalStore } from 'react';

export const STICK_THRESHOLD_PX = 10;
/** A scroll this long after a user action is attributed to the user. */
const USER_SCROLL_WINDOW_MS = 250;
const NAV_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);

export interface StickState {
  mode: 'stuck' | 'paused';
  /** Messages that arrived while paused. */
  newCount: number;
  /** dist > threshold: the "back to bottom" button shows (DESIGN §2.3). */
  away: boolean;
}

export function distanceToBottom(el: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export class StickToBottom {
  #el: HTMLElement | null = null;
  #state: StickState = { mode: 'stuck', newCount: 0, away: false };
  #listeners = new Set<() => void>();
  /** Scroll events until this time are the user's (−∞: none yet). */
  #userUntil = -Infinity;
  #off: (() => void) | null = null;
  readonly #now: () => number;

  constructor(opts: { now?: () => number; initial?: 'stuck' | 'paused' } = {}) {
    this.#now = opts.now ?? (() => performance.now());
    if (opts.initial === 'paused') this.#state = { mode: 'paused', newCount: 0, away: true };
  }

  get state(): StickState {
    return this.#state;
  }

  subscribe = (cb: () => void): (() => void) => {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  };

  getSnapshot = (): StickState => this.#state;

  attach(el: HTMLElement): () => void {
    this.detach();
    this.#el = el;
    const user = () => {
      this.#userUntil = this.#now() + USER_SCROLL_WINDOW_MS;
    };
    const onKey = (e: KeyboardEvent) => {
      if (NAV_KEYS.has(e.key)) user();
    };
    const onPointer = (e: PointerEvent) => {
      // Only a press on the scrollbar itself: it lies outside the client box of the element.
      const r = el.getBoundingClientRect();
      if (e.clientX - r.left > el.clientWidth || e.clientY - r.top > el.clientHeight) user();
    };
    const onScroll = () => this.#onScroll();
    el.addEventListener('wheel', user, { passive: true });
    el.addEventListener('touchmove', user, { passive: true });
    el.addEventListener('keydown', onKey);
    el.addEventListener('pointerdown', onPointer);
    el.addEventListener('scroll', onScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => this.onResize());
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
    }
    this.#off = () => {
      el.removeEventListener('wheel', user);
      el.removeEventListener('touchmove', user);
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('pointerdown', onPointer);
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
    return () => this.detach();
  }

  detach(): void {
    this.#off?.();
    this.#off = null;
    this.#el = null;
  }

  /** Content or size changed (messages rendered, images loaded): a stuck list follows the bottom. */
  onResize(): void {
    if (this.#state.mode === 'stuck') this.scrollToBottom(false);
    else this.#update({ away: this.#dist() > STICK_THRESHOLD_PX });
  }

  /** `n` new messages were appended. */
  onAppended(n: number): void {
    if (n <= 0) return;
    if (this.#state.mode === 'stuck') {
      const el = this.#el;
      this.scrollToBottom(el !== null && this.#dist() < el.clientHeight);
    } else {
      this.#update({ newCount: this.#state.newCount + n });
    }
  }

  /** Back to the bottom (the button, the chat pill, sending a message). */
  scrollToBottom(smooth: boolean): void {
    const el = this.#el;
    this.#update({ mode: 'stuck', newCount: 0, away: false });
    if (!el) return;
    const top = el.scrollHeight;
    if (smooth && typeof el.scrollTo === 'function') el.scrollTo({ top, behavior: 'smooth' });
    else el.scrollTop = top;
  }

  /** The program moved the view away from the bottom (opening at the unread line, jumping to a message). */
  pause(): void {
    this.#update({ mode: 'paused', away: this.#dist() > STICK_THRESHOLD_PX });
  }

  #dist(): number {
    return this.#el ? distanceToBottom(this.#el) : 0;
  }

  #onScroll(): void {
    const dist = this.#dist();
    const away = dist > STICK_THRESHOLD_PX;
    if (this.#state.mode === 'stuck') {
      if (away && this.#now() <= this.#userUntil) this.#update({ mode: 'paused', away: true });
      else if (this.#state.away !== away) this.#update({ away });
    } else if (!away) {
      this.#update({ mode: 'stuck', newCount: 0, away: false });
    } else if (!this.#state.away) {
      this.#update({ away: true });
    }
  }

  #update(patch: Partial<StickState>): void {
    const next = { ...this.#state, ...patch };
    if (next.mode === this.#state.mode && next.newCount === this.#state.newCount && next.away === this.#state.away) return;
    this.#state = next;
    for (const cb of [...this.#listeners]) cb();
  }
}

/** One controller per mounted list; `ref` goes on the scroll container. */
export function useStickToBottom(initial: 'stuck' | 'paused' = 'stuck') {
  const ctl = useRef<StickToBottom | null>(null);
  ctl.current ??= new StickToBottom({ initial });
  const c = ctl.current;
  const state = useSyncExternalStore(c.subscribe, c.getSnapshot, c.getSnapshot);
  const el = useRef<HTMLDivElement | null>(null);
  useEffect(() => (el.current ? c.attach(el.current) : undefined), [c]);
  return { controller: c, state, ref: el };
}
