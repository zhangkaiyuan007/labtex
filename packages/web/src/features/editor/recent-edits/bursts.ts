// Input bursts (ARCH §5.3 "最近插入淡色底"): an editor records each burst of typing as one RecentEdit. A
// burst ends when the user pauses for more than BURST_PAUSE_MS or the cursor jumps away from it; it then
// becomes one entry in the file's Y.Array('recent'). Pure bookkeeping on CodeMirror positions, so it can
// be tested without a view; extension.ts feeds it.

import type { ChangeDesc, ChangeSet } from '@codemirror/state';

export const BURST_PAUSE_MS = 2000;

export interface Burst { from: number; to: number; startedAt: number; lastAt: number }

export class BurstRecorder {
  #burst: Burst | null = null;
  #emit: (b: Burst) => void;

  constructor(emit: (b: Burst) => void) {
    this.#emit = emit;
  }

  get current(): Burst | null {
    return this.#burst;
  }

  /** Local edits at time `now`: insertions extend the open burst or start a new one. */
  local(changes: ChangeSet, now: number) {
    this.#expire(now);
    this.#map(changes);
    changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
      const b = this.#burst;
      const inside = b !== null && fromB >= b.from && fromB <= b.to;
      if (inserted.length === 0) {
        // Backspacing inside the burst keeps it alive; it does not start one.
        if (inside) b.lastAt = now;
        return;
      }
      if (inside) {
        b.to = Math.max(b.to, toB);
        b.lastAt = now;
      } else {
        this.flush();
        this.#burst = { from: fromB, to: toB, startedAt: now, lastAt: now };
      }
    });
  }

  /** Someone else's edits: positions move, the burst stays open. */
  remote(changes: ChangeDesc) {
    this.#map(changes);
  }

  /** The cursor moved to `head` (not by typing): leaving the burst ends it. */
  cursor(head: number, now: number) {
    this.#expire(now);
    const b = this.#burst;
    if (b && (head < b.from || head > b.to)) this.flush();
  }

  /** Called by a timer: ends the burst after a pause. Returns when to call again (or null). */
  tick(now: number): number | null {
    this.#expire(now);
    return this.#burst ? this.#burst.lastAt + BURST_PAUSE_MS + 1 : null;
  }

  /** Ends the open burst now (file switch, unmount). */
  flush() {
    const b = this.#burst;
    this.#burst = null;
    if (b && b.to > b.from) this.#emit(b);
  }

  #expire(now: number) {
    if (this.#burst && now - this.#burst.lastAt > BURST_PAUSE_MS) this.flush();
  }

  #map(changes: ChangeDesc) {
    const b = this.#burst;
    if (!b || changes.empty) return;
    b.from = changes.mapPos(b.from, 1);
    b.to = changes.mapPos(b.to, -1);
    if (b.to < b.from) b.to = b.from;
  }
}

/** Opacity tier of an entry of age `age` in a window of `windowMs` (ARCH §5.3): 1, 2, 3, or null when gone. */
export function recentTier(age: number, windowMs: number): 1 | 2 | 3 | null {
  const a = Math.max(age, 0);
  if (a >= windowMs) return null;
  if (a < windowMs / 3) return 1;
  return a < (2 * windowMs) / 3 ? 2 : 3;
}

/** The next time an entry made at `at` changes tier (or disappears), after `now`; null when already gone. */
export function nextTierChange(at: number, now: number, windowMs: number): number | null {
  for (const k of [1, 2, 3]) {
    const t = at + (k * windowMs) / 3;
    if (t > now) return t;
  }
  return null;
}
