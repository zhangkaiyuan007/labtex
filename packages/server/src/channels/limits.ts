// Rate limits of the channel module (ARCH §4.1):
//   - messages: settings.limits.messagesPer10s per user per 10 s (admin-tunable, 0 = unlimited) → 429 with
//     Retry-After;
//   - typing: one POST /api/topics/:id/typing per (user, topic) per 3 s; extra calls are dropped silently.
// Both live in memory: a restart forgets them, which only ever lets a few more requests through.

import { TYPING_MIN_INTERVAL_MS } from '@labtex/shared';

export const MESSAGE_WINDOW_MS = 10_000;

/** A sliding-window counter per key: at most `max` events in any `windowMs`. */
export class SlidingWindow {
  readonly #hits = new Map<number, number[]>();
  readonly #windowMs: number;

  constructor(windowMs: number) {
    this.#windowMs = windowMs;
  }

  /**
   * Records one event for `key` when fewer than `max` happened in the window and returns 0; otherwise
   * records nothing and returns how long (ms) until the oldest one leaves the window. `max <= 0` = unlimited.
   */
  take(key: number, max: number, now: number): number {
    if (max <= 0) return 0;
    const from = now - this.#windowMs;
    const list = (this.#hits.get(key) ?? []).filter(t => t > from);
    if (list.length >= max) {
      this.#hits.set(key, list);
      return Math.max(1, list[0]! + this.#windowMs - now);
    }
    list.push(now);
    this.#hits.set(key, list);
    if (this.#hits.size > 10_000) this.#prune(from);
    return 0;
  }

  #prune(from: number): void {
    for (const [k, list] of this.#hits) if (list.every(t => t <= from)) this.#hits.delete(k);
  }
}

/** Typing indicators: true when this call should be broadcast, false when it is within 3 s of the last one. */
export class TypingThrottle {
  readonly #last = new Map<string, number>();
  readonly #intervalMs: number;

  constructor(intervalMs = TYPING_MIN_INTERVAL_MS) {
    this.#intervalMs = intervalMs;
  }

  allow(userId: number, topicId: number, now: number): boolean {
    const key = `${userId}:${topicId}`;
    const last = this.#last.get(key);
    if (last !== undefined && now - last < this.#intervalMs) return false;
    this.#last.set(key, now);
    if (this.#last.size > 10_000) {
      for (const [k, t] of this.#last) if (now - t >= this.#intervalMs) this.#last.delete(k);
    }
    return true;
  }
}
