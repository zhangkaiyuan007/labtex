import { describe, expect, test } from 'vitest';
import { SlidingWindowLimiter } from './rate-limit.ts';

function clocked(limit: number, windowMs: number, opts: { maxKeys?: number } = {}) {
  const clock = { t: 1_000_000 };
  const l = new SlidingWindowLimiter({ limit, windowMs, now: () => clock.t, ...opts });
  return { l, clock };
}

describe('SlidingWindowLimiter', () => {
  test('the (limit + 1)-th hit inside the window is refused, with the time until the oldest hit leaves', () => {
    const { l, clock } = clocked(10, 60_000);
    for (let i = 0; i < 10; i++) {
      expect(l.hit('k')).toEqual({ ok: true, remaining: 9 - i });
      clock.t += 1000;
    }
    // Oldest hit at 1_000_000, now 1_010_000 → it leaves the window in 50 s.
    expect(l.hit('k')).toEqual({ ok: false, retryAfterMs: 50_000 });
    // Refused hits are not recorded: the key opens again when the oldest accepted hit leaves.
    clock.t = 1_000_000 + 60_000;
    expect(l.hit('k').ok).toBe(true);
    expect(l.hit('k')).toEqual({ ok: false, retryAfterMs: 1000 });
  });

  test('keys are independent', () => {
    const { l } = clocked(2, 60_000);
    expect(l.hit('a').ok).toBe(true);
    expect(l.hit('a').ok).toBe(true);
    expect(l.hit('a').ok).toBe(false);
    expect(l.hit('b').ok).toBe(true);
  });

  test('the window slides: hits older than windowMs no longer count', () => {
    const { l, clock } = clocked(3, 10_000);
    l.hit('k');
    clock.t += 4000;
    l.hit('k');
    clock.t += 4000;
    l.hit('k');
    expect(l.hit('k').ok).toBe(false);
    clock.t += 2001;                 // the first hit (10 001 ms ago) has left
    expect(l.hit('k').ok).toBe(true);
    expect(l.hit('k').ok).toBe(false);
  });

  test('sweep drops idle keys; maxKeys bounds memory (least recently hit first)', () => {
    const { l, clock } = clocked(1, 1000, { maxKeys: 3 });
    for (const k of ['a', 'b', 'c', 'd']) l.hit(k);
    expect(l.size).toBe(3);
    expect(l.hit('a').ok).toBe(true);    // 'a' was evicted, so it starts afresh
    clock.t += 5000;
    l.sweep();
    expect(l.size).toBe(0);
  });

  test('reset forgets one key or all of them', () => {
    const { l } = clocked(1, 60_000);
    l.hit('a');
    l.hit('b');
    l.reset('a');
    expect(l.hit('a').ok).toBe(true);
    expect(l.hit('b').ok).toBe(false);
    l.reset();
    expect(l.hit('b').ok).toBe(true);
  });

  test('rejects nonsense configuration', () => {
    expect(() => new SlidingWindowLimiter({ limit: 0, windowMs: 1 })).toThrow(RangeError);
    expect(() => new SlidingWindowLimiter({ limit: 1, windowMs: 0 })).toThrow(RangeError);
  });
});
