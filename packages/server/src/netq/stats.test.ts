// NetStatsService: ring buffer bounds, retention, window filtering, exact percentiles, and the admin route.

import { NET_STATS_DEFAULT_WINDOW_MS, NET_STATS_MAX_WINDOW_MS } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { startTestServer } from '../testing/server.ts';
import { InMemoryNetStats, NET_SAMPLE_MAX_AGE_MS, NET_SAMPLES_PER_USER, percentileOfSorted } from './stats.ts';

const H = 3_600_000;
const T0 = 1_760_000_000_000;

/** Response JSON for assertions (the DOM lib types it as unknown). */
const read = (res: Response): Promise<any> => res.json();

describe('percentileOfSorted (linear between closest ranks, Hyndman–Fan type 7)', () => {
  test('matches hand-computed values', () => {
    expect(percentileOfSorted([], 50)).toBeNull();
    expect(percentileOfSorted([7], 50)).toBe(7);
    expect(percentileOfSorted([7], 95)).toBe(7);
    expect(percentileOfSorted([10, 20], 50)).toBe(15);
    expect(percentileOfSorted([10, 20], 95)).toBeCloseTo(19.5, 12);
    expect(percentileOfSorted([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentileOfSorted([1, 2, 3, 4, 5], 0)).toBe(1);
    expect(percentileOfSorted([1, 2, 3, 4, 5], 100)).toBe(5);
    // n = 100 → p95 rank = 99 · 0.95 = 94.05 → x[94] + 0.05 · (x[95] − x[94])
    const hundred = Array.from({ length: 100 }, (_, i) => (i + 1) * 10);
    expect(percentileOfSorted(hundred, 95)).toBeCloseTo(950.5, 9);
    expect(percentileOfSorted(hundred, 50)).toBeCloseTo(505, 9);
  });

  test('integer ranks are exact (no floating-point drift)', () => {
    // n = 21 → p95 rank = 19 exactly, p50 rank = 10 exactly.
    const xs = Array.from({ length: 21 }, (_, i) => i * 1.1);
    expect(percentileOfSorted(xs, 95)).toBe(xs[19]);
    expect(percentileOfSorted(xs, 50)).toBe(xs[10]);
  });

  test('rejects percentiles outside 0–100 or fractional', () => {
    expect(() => percentileOfSorted([1], 101)).toThrow(RangeError);
    expect(() => percentileOfSorted([1], 99.9)).toThrow(RangeError);
  });
});

describe('InMemoryNetStats', () => {
  test('aggregates per user over non-null values; users sorted by id; empty users left out', () => {
    const n = new InMemoryNetStats();
    // Recorded in shuffled order: the percentiles do not depend on arrival order.
    for (const [i, rtt] of [30, 10, 50, 20, 40].entries()) n.record(2, { rtt, dlKbps: i === 0 ? null : rtt * 100 }, T0 + i);
    n.record(1, { rtt: null, dlKbps: 2_000 }, T0 + 10);
    n.record(1, { rtt: 80, dlKbps: null }, T0 + 20);
    const s = n.stats(H, T0 + 30);
    expect(s).toEqual({
      windowMs: H,
      users: [
        { userId: 1, samples: 2, rttP50: 80, rttP95: 80, dlKbpsP50: 2_000, lastSampleAt: T0 + 20 },
        { userId: 2, samples: 5, rttP50: 30, rttP95: 48, dlKbpsP50: 3_000, lastSampleAt: T0 + 4 },
      ],
    });
  });

  test('a user with only download samples has null RTT percentiles', () => {
    const n = new InMemoryNetStats();
    n.record(4, { rtt: null, dlKbps: 100 }, T0);
    expect(n.stats(H, T0).users).toEqual([{ userId: 4, samples: 1, rttP50: null, rttP95: null, dlKbpsP50: 100, lastSampleAt: T0 }]);
  });

  test('ignores samples with nothing in them, invalid numbers and invalid users', () => {
    const n = new InMemoryNetStats();
    n.record(1, { rtt: null, dlKbps: null }, T0);
    n.record(1, { rtt: Number.NaN, dlKbps: -5 }, T0);
    n.record(1, { rtt: Number.POSITIVE_INFINITY, dlKbps: null }, T0);
    n.record(0, { rtt: 10, dlKbps: null }, T0);
    n.record(1.5, { rtt: 10, dlKbps: null }, T0);
    n.record(1, { rtt: 10, dlKbps: null }, Number.NaN);
    expect(n.stats(H, T0).users).toEqual([]);
    n.record(1, { rtt: 12, dlKbps: Number.NaN }, T0);     // a bad half does not spoil the good half
    expect(n.stats(H, T0).users).toEqual([{ userId: 1, samples: 1, rttP50: 12, rttP95: 12, dlKbpsP50: null, lastSampleAt: T0 }]);
  });

  test('the window is (now − windowMs, now]', () => {
    const n = new InMemoryNetStats();
    n.record(1, { rtt: 100, dlKbps: null }, T0 - H);       // exactly windowMs old: outside
    n.record(1, { rtt: 20, dlKbps: null }, T0 - H + 1);
    n.record(1, { rtt: 40, dlKbps: null }, T0);
    n.record(1, { rtt: 999, dlKbps: null }, T0 + 1);       // in the future (clock skew): outside
    expect(n.stats(H, T0).users).toEqual([{ userId: 1, samples: 2, rttP50: 30, rttP95: 39, dlKbpsP50: null, lastSampleAt: T0 }]);
    expect(n.stats(2 * H, T0).users[0]!.samples).toBe(3);
  });

  test('keeps at most NET_SAMPLES_PER_USER samples per user, dropping the oldest', () => {
    expect(NET_SAMPLES_PER_USER).toBe(2000);
    const n = new InMemoryNetStats();
    // 2500 pings 10 s apart: rtt = index, so the survivors are 500..2499.
    for (let i = 0; i < 2500; i++) n.record(1, { rtt: i, dlKbps: null }, T0 + i * 10_000);
    const now = T0 + 2499 * 10_000;
    const [u] = n.stats(NET_STATS_MAX_WINDOW_MS, now).users;
    expect(u).toMatchObject({ userId: 1, samples: 2000, rttP50: 1499.5, lastSampleAt: now });
    expect(u!.rttP95).toBeCloseTo(500 + 1999 * 0.95, 9);
  });

  test('a small capacity wraps around correctly while growing and when full', () => {
    const n = new InMemoryNetStats({ samplesPerUser: 100 });
    for (let i = 1; i <= 250; i++) n.record(9, { rtt: i, dlKbps: null }, T0 + i);
    const [u] = n.stats(H, T0 + 250).users;
    expect(u).toMatchObject({ samples: 100, rttP50: 200.5, lastSampleAt: T0 + 250 });
    expect(new InMemoryNetStats({ samplesPerUser: 1 }).stats(H, T0).users).toEqual([]);
    expect(() => new InMemoryNetStats({ samplesPerUser: 0 })).toThrow(RangeError);
  });

  test('drops samples older than 7 days and forgets idle users', () => {
    expect(NET_SAMPLE_MAX_AGE_MS).toBe(7 * 24 * H);
    const n = new InMemoryNetStats();
    n.record(1, { rtt: 10, dlKbps: null }, T0);
    n.record(2, { rtt: 20, dlKbps: null }, T0);
    n.record(2, { rtt: 30, dlKbps: null }, T0 + 6 * 24 * H);
    // A request for more than the retention is capped to it.
    const later = T0 + 7 * 24 * H + 1;
    const s = n.stats(30 * 24 * H, later);
    expect(s.windowMs).toBe(NET_STATS_MAX_WINDOW_MS);
    expect(s.users).toEqual([{ userId: 2, samples: 1, rttP50: 30, rttP95: 30, dlKbpsP50: null, lastSampleAt: T0 + 6 * 24 * H }]);
    // record() prunes too: the new sample pushes the week-old one out of user 2's buffer.
    n.record(2, { rtt: 50, dlKbps: null }, T0 + 14 * 24 * H);
    expect(n.stats(NET_STATS_MAX_WINDOW_MS, T0 + 14 * 24 * H).users).toEqual([
      { userId: 2, samples: 1, rttP50: 50, rttP95: 50, dlKbpsP50: null, lastSampleAt: T0 + 14 * 24 * H },
    ]);
  });
});

describe('GET /api/admin/net', () => {
  test('admin only; default window 24 h; windowMs validated; reads deps.netStats', async () => {
    const s = await startTestServer();
    try {
      const admin = await s.createUser({ siteRole: 'admin' });
      const member = await s.createUser();
      const now = Date.now();
      s.deps.netStats.record(member.id, { rtt: 42, dlKbps: 9_000 }, now - 2 * H);
      s.deps.netStats.record(member.id, { rtt: 58, dlKbps: null }, now - 1_000);
      s.deps.netStats.record(admin.id, { rtt: 300, dlKbps: null }, now - 30 * H);   // outside the default window

      const def = await admin.api('GET /api/admin/net', {});
      expect(def.windowMs).toBe(NET_STATS_DEFAULT_WINDOW_MS);
      expect(def.users).toEqual([
        { userId: member.id, samples: 2, rttP50: 50, rttP95: expect.closeTo(57.2, 9), dlKbpsP50: 9_000, lastSampleAt: now - 1_000 },
      ]);
      const hour = await admin.api('GET /api/admin/net', {}, { windowMs: H });
      expect(hour).toMatchObject({ windowMs: H, users: [{ userId: member.id, samples: 1, rttP50: 58 }] });
      const week = await admin.api('GET /api/admin/net', {}, { windowMs: NET_STATS_MAX_WINDOW_MS });
      expect(week.users.map(u => u.userId)).toEqual([admin.id, member.id].sort((a, b) => a - b));

      const res = await admin.fetch('/api/admin/net');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect((await admin.fetch(`/api/admin/net?windowMs=${NET_STATS_MAX_WINDOW_MS + 1}`)).status).toBe(422);
      expect((await admin.fetch('/api/admin/net?windowMs=soon')).status).toBe(422);
      const denied = await member.fetch('/api/admin/net');
      expect([denied.status, (await read(denied)).error.code]).toEqual([403, 'forbidden']);
      expect((await fetch(`${s.url}/api/admin/net`)).status).toBe(401);
    } finally {
      await s.close();
    }
  });
});
