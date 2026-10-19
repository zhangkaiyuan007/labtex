import { NET_PING_HIDDEN_INTERVAL_MS, NET_PING_INTERVAL_MS, type NetPing } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNetPinger } from './netping.ts';
import { NET_PROBE_MIN_TIMEOUT_MS, useNet } from './stores/net.ts';

beforeEach(() => {
  vi.useFakeTimers();
  useNet.getState().reset();
});
afterEach(() => {
  vi.useRealTimers();
  useNet.getState().reset();
});

function setup(opts: { connected?: boolean } = {}) {
  const sent: NetPing[] = [];
  let connected = opts.connected ?? true;
  let visibility: DocumentVisibilityState = 'visible';
  const doc = Object.defineProperty(new EventTarget(), 'visibilityState', { get: () => visibility }) as EventTarget & {
    readonly visibilityState: DocumentVisibilityState;
  };
  const onTimeout = vi.fn();
  const pinger = createNetPinger({
    send: p => sent.push(JSON.parse(p) as NetPing),
    isConnected: () => connected,
    onTimeout,
    document: doc,
    now: () => Date.now(),
  });
  return {
    pinger,
    sent,
    onTimeout,
    /** The server answers ping `i` after `ms`. */
    async pong(i: number, ms = 0) {
      await vi.advanceTimersByTimeAsync(ms);
      return pinger.receive(JSON.stringify({ t: 'pong', i }));
    },
    setConnected(v: boolean) {
      connected = v;
    },
    setVisibility(v: DocumentVisibilityState) {
      visibility = v;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

describe('NetPing loop', () => {
  it('pings at once, then every 10 s, and records each round trip', async () => {
    const t = setup();
    t.pinger.start();
    expect(t.sent).toEqual([{ t: 'ping', i: 0, rtt: null, dlKbps: null }]);
    expect(await t.pong(0, 42)).toBe(true);
    expect(useNet.getState().rttMs).toBe(42);

    useNet.getState().setDlKbps(2048);
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS - 42);
    // The next ping reports the previous round trip and the download rate.
    expect(t.sent[1]).toEqual({ t: 'ping', i: 1, rtt: 42, dlKbps: 2048 });
    await t.pong(1, 58);
    expect(useNet.getState().history).toEqual([42, 58]);
    t.pinger.stop();
  });

  it('counts a ping without a pong in time as a timeout and ignores the late pong', async () => {
    const t = setup();
    t.pinger.start();
    await vi.advanceTimersByTimeAsync(NET_PROBE_MIN_TIMEOUT_MS - 1);
    expect(useNet.getState().recentTimeouts).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(useNet.getState().recentTimeouts).toBe(1);
    expect(t.onTimeout).toHaveBeenCalledTimes(1);
    expect(await t.pong(0)).toBe(true);           // still recognised as a pong…
    expect(useNet.getState().history).toEqual([]); // …but not a sample
    t.pinger.stop();
  });

  it('waits max(5 s, 3 × RTO) for a probe', async () => {
    const t = setup();
    useNet.getState().recordRtt(1000);           // SRTT 1000, RTTVAR 500 → RTO 3000 → 9 s
    const result = t.pinger.probe();
    await vi.advanceTimersByTimeAsync(8999);
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(false);
    expect(t.onTimeout).not.toHaveBeenCalled();  // probes report through their promise only
  });

  it('resolves a probe true when its pong arrives', async () => {
    const t = setup();
    const result = t.pinger.probe();
    expect(t.sent).toHaveLength(1);
    await t.pong(t.sent[0]!.i, 120);
    expect(await result).toBe(true);
    expect(useNet.getState().rttMs).toBe(120);
  });

  it('slows down to 30 s while hidden and catches up when visible again', async () => {
    const t = setup();
    t.pinger.start();
    await t.pong(0, 10);
    t.setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS);
    expect(t.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(NET_PING_HIDDEN_INTERVAL_MS - NET_PING_INTERVAL_MS - 10);
    expect(t.sent).toHaveLength(2);              // 30 s after the first ping
    await t.pong(1);
    await vi.advanceTimersByTimeAsync(15_000);
    t.setVisibility('visible');                  // 15 s since the last ping > 10 s: ping now
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toHaveLength(3);
    await t.pong(2);
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS);
    expect(t.sent).toHaveLength(4);
    t.pinger.stop();
  });

  it('skips scheduled pings while the socket is down', async () => {
    const t = setup({ connected: false });
    t.pinger.start();
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS * 3);
    expect(t.sent).toEqual([]);
    expect(useNet.getState().recentTimeouts).toBe(0);
    t.setConnected(true);
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS);
    expect(t.sent).toHaveLength(1);
    t.pinger.stop();
  });

  it('ignores other stateless messages and stops cleanly', async () => {
    const t = setup();
    expect(t.pinger.receive('{"type":"something-else"}')).toBe(false);
    expect(t.pinger.receive('not json')).toBe(false);
    t.pinger.start();
    const probe = t.pinger.probe();
    t.pinger.stop();
    expect(await probe).toBe(false);
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS * 5);
    expect(t.sent).toHaveLength(2);
    expect(useNet.getState().recentTimeouts).toBe(0);
  });
});
