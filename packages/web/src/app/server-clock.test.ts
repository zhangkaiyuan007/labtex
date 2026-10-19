// The server clock estimate (app/server-clock.ts): set from the SSE hello, used where other people's
// server-stamped times are compared with "now" (PresenceBadge's "N 秒前").

import { afterEach, describe, expect, test } from 'vitest';
import { dispatchServerEvent } from './sse.ts';
import { installSessionHandlers, resetSessionForTests } from './stores/session.ts';
import { noteServerTime, resetServerClockForTests, serverClockOffset, serverNow } from './server-clock.ts';

afterEach(() => {
  resetServerClockForTests();
  resetSessionForTests();
});

describe('server clock', () => {
  test('a hello sets the offset; serverNow follows the server, not a skewed local clock', () => {
    const off = installSessionHandlers();
    const local = Date.now();
    dispatchServerEvent({ type: 'hello', epoch: 1, userId: 1, serverTime: local + 180_000 });
    off();
    expect(serverClockOffset()).toBeGreaterThan(179_000);
    expect(Math.abs(serverNow() - (Date.now() + 180_000))).toBeLessThan(1000);
    noteServerTime(5000, 5000);
    expect(serverClockOffset()).toBe(0);
  });
});
