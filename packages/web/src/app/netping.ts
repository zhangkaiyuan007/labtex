// The NetPing loop (ARCH §5.5 CollabSession, contract in @labtex/shared netq.ts). WP3's CollabSession
// creates one per project session on the presence document and wires it to the provider:
//
//   const pinger = createNetPinger({
//     send: payload => presenceProvider.sendStateless(payload),
//     isConnected: () => socket.status === 'connected',
//     onTimeout: () => …,                                 // a scheduled ping got no pong: see below
//   });
//   presenceProvider.on('stateless', ({ payload }) => pinger.receive(payload));
//   pinger.start();                                       // pinger.stop() in destroy()
//
// - Pings go out every NET_PING_INTERVAL_MS while the tab is visible and every NET_PING_HIDDEN_INTERVAL_MS
//   while it is hidden, one at once on start() and when the tab becomes visible after the interval passed.
// - Every pong feeds useNet.recordRtt(); a ping without a pong within max(5 s, 3 × RTO) feeds
//   recordTimeout() (latency-verify.md G2: a fixed 5 s misjudges a 200 ms link with loss and backoff).
// - probe() sends one ping outside the schedule and says whether its pong came back in time. On a network
//   change (app/net.ts) the session probes first and reconnects the socket only when the probe fails: a
//   reconnect costs a handshake and a resync of up to 8 documents, a probe one round trip.
// - The ping carries the previous round trip and the latest download rate (useNet.dlKbps) for the server's
//   per-user statistics (GET /api/admin/net).

import { NET_PING_HIDDEN_INTERVAL_MS, NET_PING_INTERVAL_MS, parseNetPong, type NetPing } from '@labtex/shared';
import { netProbeTimeoutMs, useNet, type NetState } from './stores/net.ts';

export interface NetPingerOptions {
  /** Sends one stateless message on the presence document (provider.sendStateless). */
  send(payload: string): void;
  /** Whether the socket is open; scheduled pings are skipped while it is not. */
  isConnected(): boolean;
  /** A scheduled ping got no pong in time (probe() reports through its promise instead). */
  onTimeout?(): void;
  /** The store to feed (default: the app's useNet). */
  store?: { getState(): Pick<NetState, 'rtoMs' | 'history' | 'dlKbps' | 'recordRtt' | 'recordTimeout'> };
  /** Visibility source (default: document). */
  document?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  now?: () => number;
}

export interface NetPinger {
  /** Starts the schedule with one ping at once. */
  start(): void;
  /** Stops the schedule; pings in flight are forgotten (their probes resolve false). */
  stop(): void;
  /** One ping now: true when its pong arrives within the probe timeout, false otherwise. */
  probe(): Promise<boolean>;
  /** Hand every stateless payload of the presence document to it; true when it was a pong. */
  receive(payload: string): boolean;
}

interface Pending {
  sentAt: number;
  timer: ReturnType<typeof setTimeout>;
  done(ok: boolean): void;
}

export function createNetPinger(opts: NetPingerOptions): NetPinger {
  const store = opts.store ?? useNet;
  const doc = opts.document ?? (typeof document === 'undefined' ? null : document);
  const now = opts.now ?? (() => performance.now());
  const pending = new Map<number, Pending>();
  let seq = 0;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSentAt = -Infinity;

  const interval = () => (doc?.visibilityState === 'hidden' ? NET_PING_HIDDEN_INTERVAL_MS : NET_PING_INTERVAL_MS);

  /** Sends one ping; resolves with whether its pong arrived in time. */
  function ping(scheduled: boolean): Promise<boolean> {
    const i = seq++;
    const s = store.getState();
    const msg: NetPing = { t: 'ping', i, rtt: s.history.at(-1) ?? null, dlKbps: s.dlKbps };
    return new Promise<boolean>(resolve => {
      const entry: Pending = {
        sentAt: now(),
        timer: setTimeout(() => {
          pending.delete(i);
          store.getState().recordTimeout();
          if (scheduled) opts.onTimeout?.();
          resolve(false);
        }, netProbeTimeoutMs(s.rtoMs)),
        done: resolve,
      };
      pending.set(i, entry);
      lastSentAt = entry.sentAt;
      try {
        opts.send(JSON.stringify(msg));
      } catch {
        // The socket closed between the check and the send: let the timeout report it.
      }
    });
  }

  function schedule(delay: number) {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(tick, Math.max(0, delay));
  }

  function tick() {
    timer = null;
    if (!running) return;
    if (opts.isConnected()) void ping(true);
    schedule(interval());
  }

  /** Visibility changed: the next ping is due one (new) interval after the last one. */
  const onVisibility = () => {
    if (running) schedule(lastSentAt + interval() - now());
  };

  return {
    start() {
      if (running) return;
      running = true;
      doc?.addEventListener('visibilitychange', onVisibility);
      tick();
    },
    stop() {
      running = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      doc?.removeEventListener('visibilitychange', onVisibility);
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.done(false);
      }
      pending.clear();
    },
    probe() {
      return ping(false);
    },
    receive(payload) {
      const pong = parseNetPong(payload);
      if (!pong) return false;
      const p = pending.get(pong.i);
      if (p) {
        // A pong after its timeout finds nothing here: that ping already counted as lost.
        pending.delete(pong.i);
        clearTimeout(p.timer);
        store.getState().recordRtt(now() - p.sentAt);
        p.done(true);
      }
      return true;
    },
  };
}
