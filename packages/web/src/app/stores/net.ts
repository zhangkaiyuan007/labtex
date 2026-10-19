// Connection quality of this tab (REQUIREMENTS "访问速度", latency-verify.md G5): what the indicator in the
// top bar shows and what the collab session's probe timeouts are derived from.
//
// Writers:
// - WP3's CollabSession, through app/netping.ts: recordRtt() for every pong of the NetPing loop on the
//   presence document, recordTimeout() for every ping without one; setTransportUp(false) while its socket
//   is 'offline'.
// - WP9: setDlKbps() with the download rate it measured (PDF and build files), sent along with the pings
//   so the admin page can show it.
// - installNetStatus() (app shell): the browser's online / offline events.
//
// Derived values are recomputed by the actions, so components subscribe to plain fields.
//
// Link signals (onLinkSignal) pass what the collab layer learns to the other long-lived connection, the SSE
// stream (app/sse.ts), which otherwise only hears the browser's network events, its own 40 s watchdog and
// its backoff: 'suspect' when a NetPing probe timed out (the path may be dead without any browser event),
// 'back' when the collab transport came back after being down (core restarted and is answering again).

import { netQuality, type NetQuality } from '@labtex/shared';
import { create } from 'zustand';
import { onNetworkChange, type NetworkEnv } from '../net.ts';

/** Round trips kept in `history`. */
export const NET_HISTORY_SIZE = 20;
/** Probe outcomes `recentTimeouts` counts over: one minute at the visible ping interval. */
export const NET_TIMEOUT_WINDOW = 6;
/** `rttMs` is the median of this many latest samples, so one slow probe does not flip the bars. */
export const NET_RTT_SMOOTHING = 3;

/** RTO before the first sample (RFC 6298 §2.1). */
export const NET_RTO_INITIAL_MS = 1000;
/** Lower bound of the estimate: Linux's tcp_rto_min. */
const NET_RTO_MIN_MS = 200;
/** Upper bound, also for the doubling after timeouts (RFC 6298 §2.5 allows 60 s). */
const NET_RTO_MAX_MS = 60_000;
/** A probe is given at least this long (latency-verify.md G2: max(5 s, 3 × RTO)). */
export const NET_PROBE_MIN_TIMEOUT_MS = 5000;

export interface NetState {
  /** Round trip shown to the user: median of the last NET_RTT_SMOOTHING samples (ms); null before the first. */
  rttMs: number | null;
  /** The last NET_HISTORY_SIZE round trips (ms), oldest first. */
  history: readonly number[];
  /** Pings that timed out among the last NET_TIMEOUT_WINDOW probes. */
  recentTimeouts: number;
  /** Retransmission-timeout estimate in the manner of RFC 6298: SRTT + 4·RTTVAR, doubled per timeout. */
  rtoMs: number;
  /** Latest measured download rate (WP9), null when none. */
  dlKbps: number | null;
  /** The browser has a network (navigator.onLine and its events). */
  online: boolean;
  /** The transport that carries the pings is up; false while the collab socket is 'offline'. */
  transportUp: boolean;
  quality: NetQuality;

  recordRtt(ms: number): void;
  recordTimeout(): void;
  setDlKbps(kbps: number | null): void;
  setOnline(online: boolean): void;
  setTransportUp(up: boolean): void;
  /** Forgets every measurement (logout, tests). */
  reset(): void;
}

interface Internal {
  /** Last probe outcomes, oldest first: a round trip, or null for a timeout. */
  outcomes: readonly (number | null)[];
  srtt: number | null;
  rttvar: number;
}

function initialOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function initial(): Omit<NetState, keyof NetActions> & Internal {
  const online = initialOnline();
  return {
    rttMs: null,
    history: [],
    recentTimeouts: 0,
    rtoMs: NET_RTO_INITIAL_MS,
    dlKbps: null,
    online,
    transportUp: true,
    quality: netQuality(null, 0, online),
    outcomes: [],
    srtt: null,
    rttvar: 0,
  };
}

type NetActions = Pick<NetState, 'recordRtt' | 'recordTimeout' | 'setDlKbps' | 'setOnline' | 'setTransportUp' | 'reset'>;

export type LinkSignal = 'suspect' | 'back';
const linkListeners = new Set<(s: LinkSignal) => void>();

/** Hears 'suspect' (a probe timed out) and 'back' (the collab transport is up again). Returns the unsubscriber. */
export function onLinkSignal(cb: (s: LinkSignal) => void): () => void {
  linkListeners.add(cb);
  return () => {
    linkListeners.delete(cb);
  };
}

function emitLink(s: LinkSignal): void {
  for (const cb of [...linkListeners]) {
    try {
      cb(s);
    } catch (err) {
      console.error('[net] link listener failed', err);
    }
  }
}

const clampRto = (ms: number) => Math.min(NET_RTO_MAX_MS, Math.max(NET_RTO_MIN_MS, ms));

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function pushBounded<T>(xs: readonly T[], x: T, max: number): T[] {
  const next = [...xs, x];
  return next.length > max ? next.slice(next.length - max) : next;
}

const countTimeouts = (outcomes: readonly (number | null)[]) => outcomes.reduce<number>((n, o) => (o === null ? n + 1 : n), 0);

export const useNet = create<NetState & Internal>()((set, get) => ({
  ...initial(),

  recordRtt: ms => {
    if (!Number.isFinite(ms) || ms < 0) return;
    const s = get();
    // RFC 6298 §2.2–2.3 with alpha = 1/8, beta = 1/4.
    const srtt = s.srtt === null ? ms : s.srtt + (ms - s.srtt) / 8;
    const rttvar = s.srtt === null ? ms / 2 : s.rttvar + (Math.abs(s.srtt - ms) - s.rttvar) / 4;
    const history = pushBounded(s.history, ms, NET_HISTORY_SIZE);
    const outcomes = pushBounded(s.outcomes, ms, NET_TIMEOUT_WINDOW);
    const rttMs = median(history.slice(-NET_RTT_SMOOTHING));
    const recentTimeouts = countTimeouts(outcomes);
    set({
      srtt,
      rttvar,
      rtoMs: clampRto(srtt + 4 * rttvar),
      history,
      outcomes,
      rttMs,
      recentTimeouts,
      quality: netQuality(rttMs, recentTimeouts, s.online && s.transportUp),
    });
  },

  recordTimeout: () => {
    const s = get();
    const outcomes = pushBounded(s.outcomes, null, NET_TIMEOUT_WINDOW);
    const recentTimeouts = countTimeouts(outcomes);
    set({
      outcomes,
      recentTimeouts,
      rtoMs: clampRto(s.rtoMs * 2),   // RFC 6298 §5.5: back off; the next sample recomputes it
      quality: netQuality(s.rttMs, recentTimeouts, s.online && s.transportUp),
    });
    emitLink('suspect');
  },

  setDlKbps: kbps => set({ dlKbps: kbps === null || (Number.isFinite(kbps) && kbps >= 0) ? kbps : null }),

  setOnline: online => {
    const s = get();
    if (s.online === online) return;
    set({ online, quality: netQuality(s.rttMs, s.recentTimeouts, online && s.transportUp) });
  },

  setTransportUp: up => {
    const s = get();
    if (s.transportUp === up) return;
    set({ transportUp: up, quality: netQuality(s.rttMs, s.recentTimeouts, s.online && up) });
    if (up) emitLink('back');
  },

  reset: () => set(initial()),
}));

/** How long a probe waits for its pong: max(5 s, 3 × the current RTO estimate). */
export function netProbeTimeoutMs(rtoMs: number = useNet.getState().rtoMs): number {
  return Math.max(NET_PROBE_MIN_TIMEOUT_MS, 3 * rtoMs);
}

/** Keeps `online` in step with the browser. Returns the function that stops it. */
export function installNetStatus(env?: NetworkEnv | null): () => void {
  useNet.getState().setOnline(initialOnline());
  const onChange = (c: string) => {
    if (c === 'online') useNet.getState().setOnline(true);
    else if (c === 'offline') useNet.getState().setOnline(false);
  };
  return env === undefined ? onNetworkChange(onChange) : onNetworkChange(onChange, env);
}
