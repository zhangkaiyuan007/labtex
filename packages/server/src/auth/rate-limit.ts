// In-memory sliding-window rate limiter for the abuse limits that are fixed in code (ARCH §4.1):
// login 10 / minute / (client IP + username), invite lookup 30 / minute / client IP. The client IP is
// clientIp(c) — the address behind the trusted reverse proxies, not the proxy (http/client-ip.ts).
//
// A sliding log: each key keeps the timestamps of its accepted hits inside the window. A hit is accepted
// while fewer than `limit` remain in the window; a refused hit is not recorded, so a client that keeps
// hammering is let in again exactly `windowMs` after its oldest accepted hit (that is the Retry-After).
// Everything lives in this process; a restart forgets it, which is fine for limits measured in minutes.

export interface RateLimitOptions {
  limit: number;
  windowMs: number;
  now?: () => number;
  /** Upper bound on tracked keys; the least recently used keys are dropped beyond it. */
  maxKeys?: number;
}

export type RateLimitResult = { ok: true; remaining: number } | { ok: false; retryAfterMs: number };

const SWEEP_EVERY = 1024;

export class SlidingWindowLimiter {
  readonly limit: number;
  readonly windowMs: number;
  readonly #now: () => number;
  readonly #maxKeys: number;
  /** key → accepted hit times, oldest first. Map order = least recently hit first. */
  readonly #hits = new Map<string, number[]>();
  #sinceSweep = 0;

  constructor(opts: RateLimitOptions) {
    if (!(opts.limit >= 1) || !(opts.windowMs > 0)) throw new RangeError('rate limit needs limit ≥ 1 and windowMs > 0');
    this.limit = opts.limit;
    this.windowMs = opts.windowMs;
    this.#now = opts.now ?? Date.now;
    this.#maxKeys = opts.maxKeys ?? 100_000;
  }

  /** Counts one attempt for `key`; refused once `limit` attempts fall inside the window. */
  hit(key: string): RateLimitResult {
    const now = this.#now();
    if (++this.#sinceSweep >= SWEEP_EVERY) this.sweep(now);
    const from = now - this.windowMs;
    let times = this.#hits.get(key);
    if (times) {
      let drop = 0;
      while (drop < times.length && times[drop]! <= from) drop++;
      if (drop > 0) times.splice(0, drop);
      this.#hits.delete(key);           // re-inserted below: most recently hit last
    } else {
      times = [];
    }
    if (times.length >= this.limit) {
      this.#hits.set(key, times);
      return { ok: false, retryAfterMs: Math.max(1, times[0]! + this.windowMs - now) };
    }
    times.push(now);
    this.#hits.set(key, times);
    while (this.#hits.size > this.#maxKeys) this.#hits.delete(this.#hits.keys().next().value as string);
    return { ok: true, remaining: this.limit - times.length };
  }

  /** Whether the next hit for `key` would be refused, without counting one. */
  blocked(key: string): boolean {
    return this.retryAfter(key) > 0;
  }

  /** Milliseconds until `key` may hit again (0 = it may now). Counts nothing. */
  retryAfter(key: string): number {
    const times = this.#hits.get(key);
    if (!times) return 0;
    const from = this.#now() - this.windowMs;
    const live = times.filter(t => t > from);
    return live.length >= this.limit ? Math.max(1, live[0]! + this.windowMs - this.#now()) : 0;
  }

  /** Forgets one key, or every key. */
  reset(key?: string): void {
    if (key === undefined) this.#hits.clear();
    else this.#hits.delete(key);
  }

  /** Drops keys whose hits have all left the window. Runs by itself every SWEEP_EVERY hits. */
  sweep(now = this.#now()): void {
    this.#sinceSweep = 0;
    const from = now - this.windowMs;
    for (const [key, times] of this.#hits) {
      if (times.length === 0 || times[times.length - 1]! <= from) this.#hits.delete(key);
    }
  }

  /** Number of tracked keys (tests). */
  get size(): number {
    return this.#hits.size;
  }
}
