// Connection quality (REQUIREMENTS "访问速度"; docs/research/latency-verify.md G2, G5): an application-level
// ping over the project's presence document, the thresholds of the quality indicator, and the per-user
// round-trip statistics on the admin page. WP0.5 contract; see docs/contract-changes.md.
//
// Wire: Hocuspocus stateless messages on `presence:<projectId>`, JSON text.
//   client → server  {"t":"ping","i":7,"rtt":46.2,"dlKbps":5120}
//                    every NET_PING_INTERVAL_MS while the tab is visible, NET_PING_HIDDEN_INTERVAL_MS while it
//                    is hidden. `i` is the client's sequence number; `rtt` is the round trip the client measured
//                    for its previous ping (null before the first pong); `dlKbps` its latest measured download
//                    rate (null when it has none).
//   server → client  {"t":"pong","i":7}
//                    sent at once, to that connection only (WP3, Hocuspocus onStateless), which also hands the
//                    ping's rtt / dlKbps to NetStatsService.record().
// Hocuspocus does not check readOnly for stateless messages, so the read-only presence document carries them.
//
// The schemas are deliberately not strict (unlike the request schemas in schemas.ts): a newer client that
// adds a field must still get its pong from an older server, or every ping would look like a timeout.

import { z } from 'zod';

export type NetPing = { t: 'ping'; i: number; rtt: number | null; dlKbps: number | null };   // client -> server, stateless message on the presence doc; rtt = client's last measured RTT ms
export type NetPong = { t: 'pong'; i: number };                                                // server -> that connection only, sent immediately

export const NET_PING_INTERVAL_MS = 10_000;
export const NET_PING_HIDDEN_INTERVAL_MS = 30_000;

export type NetQuality = 'good' | 'fair' | 'poor' | 'offline';

/** Upper bounds (exclusive) of the round trip for 'good' and 'fair'. */
export const NET_RTT_GOOD_MS = 100;
export const NET_RTT_FAIR_MS = 250;

/**
 * The connection indicator's state.
 *   offline — !online (whatever was measured before);
 *   good    — rtt < 100 ms and no recent timeout;
 *   fair    — rtt < 250 ms and at most one recent timeout;
 *   poor    — anything else.
 * `rttMs` null means "not measured yet" (before the first pong): the timeouts alone decide, so a fresh
 * connection is not painted red during its first round trip.
 */
export function netQuality(rttMs: number | null, recentTimeouts: number, online: boolean): NetQuality {
  if (!online) return 'offline';
  const rtt = rttMs ?? 0;
  if (rtt < NET_RTT_GOOD_MS && recentTimeouts <= 0) return 'good';
  if (rtt < NET_RTT_FAIR_MS && recentTimeouts <= 1) return 'fair';
  return 'poor';
}

/** One user's samples inside the requested window. Percentiles are over the non-null values only (null if none). */
export type NetUserStats = {
  userId: number;
  samples: number;
  rttP50: number | null;
  rttP95: number | null;
  dlKbpsP50: number | null;
  lastSampleAt: number;
};
/** GET /api/admin/net. Users without a sample in the window are left out; sorted by userId. */
export type NetStatsResponse = { windowMs: number; users: NetUserStats[] };

/** GET /api/admin/net?windowMs: default 24 h, at most 7 days (the server keeps samples for 7 days). */
export const NET_STATS_DEFAULT_WINDOW_MS = 24 * 3_600_000;
export const NET_STATS_MAX_WINDOW_MS = 7 * 24 * 3_600_000;

/** Bounds that only reject nonsense: a 10-minute round trip, a 100 Gbit/s download. */
const MAX_RTT_MS = 600_000;
const MAX_DL_KBPS = 100_000_000;

const seq = z.int().min(0).max(Number.MAX_SAFE_INTEGER);

export const NetPingSchema: z.ZodType<NetPing> = z.object({
  t: z.literal('ping'),
  i: seq,
  rtt: z.number().min(0).max(MAX_RTT_MS).nullable(),
  dlKbps: z.number().min(0).max(MAX_DL_KBPS).nullable(),
});

export const NetPongSchema: z.ZodType<NetPong> = z.object({
  t: z.literal('pong'),
  i: seq,
});

/** Parses a stateless payload; null when it is not a well-formed ping (other stateless messages included). */
export function parseNetPing(payload: string): NetPing | null {
  return parseJson(payload, NetPingSchema);
}

/** Parses a stateless payload; null when it is not a well-formed pong. */
export function parseNetPong(payload: string): NetPong | null {
  return parseJson(payload, NetPongSchema);
}

function parseJson<T>(payload: string, schema: z.ZodType<T>): T | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  const r = schema.safeParse(value);
  return r.success ? r.data : null;
}
