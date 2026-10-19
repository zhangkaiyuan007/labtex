// NetStatsService (WP0.5): the connection-quality samples behind the admin page's network section
// (GET /api/admin/net). Clients ping over their project's presence document every 10 s (30 s while hidden,
// @labtex/shared netq.ts); WP3's Hocuspocus onStateless answers with a pong and hands each ping's last
// measured RTT and download rate to record().
//
// Storage is a per-user ring buffer in memory: at most NET_SAMPLES_PER_USER samples, none older than
// NET_SAMPLE_MAX_AGE_MS. That is 20 h of pings for a user whose tab is always visible, and a week or more
// for everyone else; a restart starts empty, which is fine for a diagnostic view. Memory is bounded by
// 2000 × 24 bytes per user (three Float64 columns), allocated as the user's history grows.
//
// stats() is exact: every sample in the window is sorted and the percentiles are interpolated between the
// two closest ranks (percentileOfSorted), no histograms or sketches.

import { NET_STATS_MAX_WINDOW_MS } from '@labtex/shared';
import type { NetStatsResponse, NetUserStats } from '@labtex/shared';
import type { NetSample, NetStatsService } from '../contracts.ts';

export const NET_SAMPLES_PER_USER = 2000;
export const NET_SAMPLE_MAX_AGE_MS = NET_STATS_MAX_WINDOW_MS;

const INITIAL_CAPACITY = 64;

/**
 * Fixed-capacity FIFO of samples, oldest first. Null values are stored as NaN. Grows by doubling up to
 * `max`, then overwrites the oldest sample.
 */
class SampleRing {
  #at: Float64Array;
  #rtt: Float64Array;
  #dl: Float64Array;
  #start = 0;
  #size = 0;
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
    const cap = Math.min(INITIAL_CAPACITY, max);
    this.#at = new Float64Array(cap);
    this.#rtt = new Float64Array(cap);
    this.#dl = new Float64Array(cap);
  }

  get size(): number {
    return this.#size;
  }

  push(at: number, rtt: number, dl: number): void {
    if (this.#size === this.#at.length && this.#size < this.#max) this.#grow();
    const cap = this.#at.length;
    let i: number;
    if (this.#size < cap) {
      i = (this.#start + this.#size) % cap;
      this.#size++;
    } else {
      i = this.#start;                                  // full at the cap: overwrite the oldest
      this.#start = (this.#start + 1) % cap;
    }
    this.#at[i] = at;
    this.#rtt[i] = rtt;
    this.#dl[i] = dl;
  }

  /** Drops samples from the oldest end while they are older than `cutoff`. Samples normally arrive in time
   *  order; one that does not only delays its own removal (stats() filters by time anyway). */
  dropBefore(cutoff: number): void {
    const cap = this.#at.length;
    while (this.#size > 0 && this.#at[this.#start]! < cutoff) {
      this.#start = (this.#start + 1) % cap;
      this.#size--;
    }
  }

  forEach(fn: (at: number, rtt: number, dl: number) => void): void {
    const cap = this.#at.length;
    for (let k = 0; k < this.#size; k++) {
      const i = (this.#start + k) % cap;
      fn(this.#at[i]!, this.#rtt[i]!, this.#dl[i]!);
    }
  }

  #grow(): void {
    const cap = Math.min(this.#at.length * 2, this.#max);
    const copy = (src: Float64Array) => {
      const dst = new Float64Array(cap);
      for (let k = 0; k < this.#size; k++) dst[k] = src[(this.#start + k) % src.length]!;
      return dst;
    };
    this.#at = copy(this.#at);
    this.#rtt = copy(this.#rtt);
    this.#dl = copy(this.#dl);
    this.#start = 0;
  }
}

export interface InMemoryNetStatsOptions {
  /** Samples kept per user (default NET_SAMPLES_PER_USER). */
  samplesPerUser?: number;
  /** Samples older than this are dropped (default 7 days). */
  maxAgeMs?: number;
}

export class InMemoryNetStats implements NetStatsService {
  readonly #byUser = new Map<number, SampleRing>();
  readonly #samplesPerUser: number;
  readonly #maxAgeMs: number;

  constructor(opts: InMemoryNetStatsOptions = {}) {
    this.#samplesPerUser = opts.samplesPerUser ?? NET_SAMPLES_PER_USER;
    this.#maxAgeMs = opts.maxAgeMs ?? NET_SAMPLE_MAX_AGE_MS;
    if (!(this.#samplesPerUser >= 1)) throw new RangeError('samplesPerUser must be at least 1');
  }

  record(userId: number, sample: NetSample, at: number): void {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isFinite(at)) return;
    const rtt = measurement(sample.rtt);
    const dl = measurement(sample.dlKbps);
    if (Number.isNaN(rtt) && Number.isNaN(dl)) return;   // nothing to aggregate
    let ring = this.#byUser.get(userId);
    if (!ring) {
      ring = new SampleRing(this.#samplesPerUser);
      this.#byUser.set(userId, ring);
    }
    ring.dropBefore(at - this.#maxAgeMs);
    ring.push(at, rtt, dl);
  }

  stats(windowMs: number, now: number): NetStatsResponse {
    const window = Math.min(Math.max(0, windowMs), this.#maxAgeMs);
    const from = now - window;
    const users: NetUserStats[] = [];
    for (const [userId, ring] of this.#byUser) {
      ring.dropBefore(now - this.#maxAgeMs);
      if (ring.size === 0) {
        this.#byUser.delete(userId);                     // idle for longer than the retention
        continue;
      }
      const rtts: number[] = [];
      const dls: number[] = [];
      let samples = 0;
      let lastSampleAt = -Infinity;
      ring.forEach((at, rtt, dl) => {
        if (at <= from || at > now) return;              // the window is (now − windowMs, now]
        samples++;
        if (at > lastSampleAt) lastSampleAt = at;
        if (!Number.isNaN(rtt)) rtts.push(rtt);
        if (!Number.isNaN(dl)) dls.push(dl);
      });
      if (samples === 0) continue;
      rtts.sort(ascending);
      dls.sort(ascending);
      users.push({
        userId,
        samples,
        rttP50: percentileOfSorted(rtts, 50),
        rttP95: percentileOfSorted(rtts, 95),
        dlKbpsP50: percentileOfSorted(dls, 50),
        lastSampleAt,
      });
    }
    users.sort((a, b) => a.userId - b.userId);
    return { windowMs: window, users };
  }
}

/** A reported value, or NaN for null / negative / non-finite (NaN is the ring's "no value"). */
function measurement(v: number | null): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : Number.NaN;
}

const ascending = (a: number, b: number) => a - b;

/**
 * The `pct`-th percentile (0–100) of ascending `sorted`, interpolated linearly between the closest ranks:
 * rank h = (n − 1) · pct / 100, value = x[⌊h⌋] + (h − ⌊h⌋) · (x[⌊h⌋ + 1] − x[⌊h⌋]). This is Hyndman–Fan
 * type 7 (numpy's default, Excel's PERCENTILE.INC). The rank is computed in integers so that e.g. the
 * p95 of 21 samples is exactly the 20th value, without floating-point drift. null for no values.
 */
export function percentileOfSorted(sorted: readonly number[], pct: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new RangeError(`percentile must be an integer 0–100, got ${pct}`);
  const scaled = (n - 1) * pct;                          // h × 100, an integer
  const lo = Math.floor(scaled / 100);
  const rem = scaled - lo * 100;
  const a = sorted[lo]!;
  if (rem === 0) return a;
  return a + (rem / 100) * (sorted[lo + 1]! - a);
}
