import { afterEach, describe, expect, it } from 'vitest';
import type { NetworkEnv } from '../net.ts';
import {
  installNetStatus,
  NET_HISTORY_SIZE,
  NET_PROBE_MIN_TIMEOUT_MS,
  NET_RTO_INITIAL_MS,
  NET_TIMEOUT_WINDOW,
  netProbeTimeoutMs,
  useNet,
} from './net.ts';

afterEach(() => useNet.getState().reset());

const net = () => useNet.getState();

describe('net store', () => {
  it('starts unmeasured: no rtt, initial RTO, good while online', () => {
    expect(net()).toMatchObject({ rttMs: null, history: [], recentTimeouts: 0, rtoMs: NET_RTO_INITIAL_MS, dlKbps: null, online: true, quality: 'good' });
  });

  it('shows the median of the last three samples and keeps 20 in history', () => {
    net().recordRtt(40);
    expect(net().rttMs).toBe(40);
    net().recordRtt(400);                        // one slow probe…
    expect(net().rttMs).toBe(220);
    net().recordRtt(44);
    expect(net().rttMs).toBe(44);                // …does not decide the bars once there are three
    expect(net().quality).toBe('good');
    for (let i = 0; i < 30; i++) net().recordRtt(i);
    expect(net().history).toHaveLength(NET_HISTORY_SIZE);
    expect(net().history.at(-1)).toBe(29);
  });

  it('derives the quality from rtt, recent timeouts and online (shared netQuality)', () => {
    for (const ms of [120, 130, 140]) net().recordRtt(ms);
    expect(net().quality).toBe('fair');
    net().recordTimeout();
    expect(net()).toMatchObject({ recentTimeouts: 1, quality: 'fair' });
    net().recordTimeout();
    expect(net()).toMatchObject({ recentTimeouts: 2, quality: 'poor' });
    net().setOnline(false);
    expect(net().quality).toBe('offline');
    net().setOnline(true);
    net().setTransportUp(false);
    expect(net().quality).toBe('offline');
    net().setTransportUp(true);
    expect(net().quality).toBe('poor');
  });

  it('forgets timeouts once they leave the window of the last probes', () => {
    net().recordRtt(30);
    net().recordTimeout();
    expect(net().quality).toBe('fair');
    for (let i = 0; i < NET_TIMEOUT_WINDOW - 1; i++) net().recordRtt(30);
    expect(net().recentTimeouts).toBe(1);
    net().recordRtt(30);
    expect(net()).toMatchObject({ recentTimeouts: 0, quality: 'good' });
  });

  it('estimates the RTO like RFC 6298 and backs it off on timeouts', () => {
    net().recordRtt(100);                        // SRTT 100, RTTVAR 50 → 300
    expect(net().rtoMs).toBe(300);
    net().recordRtt(100);                        // RTTVAR 37.5 → 250
    expect(net().rtoMs).toBe(250);
    net().recordTimeout();
    expect(net().rtoMs).toBe(500);
    net().recordTimeout();
    expect(net().rtoMs).toBe(1000);
    net().recordRtt(100);                        // a sample recomputes it
    expect(net().rtoMs).toBeLessThan(300);
    for (let i = 0; i < 20; i++) net().recordRtt(1);
    expect(net().rtoMs).toBe(200);               // floor: Linux tcp_rto_min
    for (let i = 0; i < 20; i++) net().recordTimeout();
    expect(net().rtoMs).toBe(60_000);            // ceiling
  });

  it('gives a probe max(5 s, 3 × RTO)', () => {
    expect(netProbeTimeoutMs(1000)).toBe(NET_PROBE_MIN_TIMEOUT_MS);
    expect(netProbeTimeoutMs(2500)).toBe(7500);
    net().recordRtt(800);                        // SRTT 800, RTTVAR 400 → RTO 2400
    expect(netProbeTimeoutMs()).toBe(7200);
  });

  it('ignores nonsense samples and download rates', () => {
    net().recordRtt(-1);
    net().recordRtt(Number.NaN);
    expect(net().history).toEqual([]);
    net().setDlKbps(5120);
    expect(net().dlKbps).toBe(5120);
    net().setDlKbps(Number.POSITIVE_INFINITY);
    expect(net().dlKbps).toBeNull();
  });

  it('follows the browser online / offline events', () => {
    const win = new EventTarget();
    const doc = Object.defineProperty(new EventTarget(), 'visibilityState', { value: 'visible' }) as unknown as NetworkEnv['document'];
    const off = installNetStatus({ window: win, document: doc, connection: null, now: () => 0 });
    win.dispatchEvent(new Event('offline'));
    expect(net().online).toBe(false);
    win.dispatchEvent(new Event('online'));
    expect(net().online).toBe(true);
    off();
    win.dispatchEvent(new Event('offline'));
    expect(net().online).toBe(true);
  });
});
