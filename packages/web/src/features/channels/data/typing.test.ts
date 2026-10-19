// "正在输入" pings (#92, ARCH §8.8): at most one per 3 s per topic, the first at once; typing inside the window
// is announced once at the window's end rather than dropped; sending or emptying the box cancels that.

import { TYPING_MIN_INTERVAL_MS } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import { pingTyping, resetReadMarksForTests, stopTyping } from './actions.ts';

const PING = 'POST /api/topics/5/typing';

describe('pingTyping', () => {
  let calls: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    ({ calls } = stubJsonFetch({ [PING]: { ok: true }, 'POST /api/topics/6/typing': { ok: true } }));
  });

  afterEach(() => {
    resetReadMarksForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const pings = (topic = PING) => calls.filter(c => c === topic).length;

  test('the first keystroke pings at once; the rest of the window adds one ping at its end', async () => {
    pingTyping(5);
    expect(pings()).toBe(1);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(200);
      pingTyping(5);
    }
    expect(pings()).toBe(1);
    await vi.advanceTimersByTimeAsync(TYPING_MIN_INTERVAL_MS);
    expect(pings()).toBe(2);
    // Nothing more without further typing.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pings()).toBe(2);
  });

  test('a burst right after a ping (the next message after sending one) is still announced', async () => {
    pingTyping(5);
    await vi.advanceTimersByTimeAsync(1000);
    pingTyping(5);                      // inside the window: deferred, not dropped
    expect(pings()).toBe(1);
    await vi.advanceTimersByTimeAsync(TYPING_MIN_INTERVAL_MS);
    expect(pings()).toBe(2);
  });

  test('sending (or emptying the box) cancels the deferred ping', async () => {
    pingTyping(5);
    await vi.advanceTimersByTimeAsync(500);
    pingTyping(5);
    stopTyping(5);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pings()).toBe(1);
    // After the window the next keystroke pings at once again.
    pingTyping(5);
    expect(pings()).toBe(2);
  });

  test('topics are throttled separately', () => {
    pingTyping(5);
    pingTyping(6);
    expect(pings()).toBe(1);
    expect(pings('POST /api/topics/6/typing')).toBe(1);
  });
});
