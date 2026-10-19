import { describe, expect, it } from 'vitest';
import {
  NET_PING_HIDDEN_INTERVAL_MS, NET_PING_INTERVAL_MS, NET_STATS_DEFAULT_WINDOW_MS, NET_STATS_MAX_WINDOW_MS, NetPingSchema, NetPongSchema,
  netQuality, parseNetPing, parseNetPong,
} from './netq.ts';
import { API_SCHEMAS } from './schemas.ts';

describe('netQuality', () => {
  it('is offline whenever the browser is offline', () => {
    expect(netQuality(20, 0, false)).toBe('offline');
    expect(netQuality(null, 5, false)).toBe('offline');
  });

  it('good below 100 ms without timeouts', () => {
    expect(netQuality(0, 0, true)).toBe('good');
    expect(netQuality(99.9, 0, true)).toBe('good');
    expect(netQuality(100, 0, true)).toBe('fair');
    expect(netQuality(40, 1, true)).toBe('fair');
  });

  it('fair below 250 ms with at most one timeout; poor otherwise', () => {
    expect(netQuality(249, 1, true)).toBe('fair');
    expect(netQuality(250, 0, true)).toBe('poor');
    expect(netQuality(40, 2, true)).toBe('poor');
    expect(netQuality(Number.NaN, 0, true)).toBe('poor');
  });

  it('before the first measurement only the timeouts count', () => {
    expect(netQuality(null, 0, true)).toBe('good');
    expect(netQuality(null, 1, true)).toBe('fair');
    expect(netQuality(null, 2, true)).toBe('poor');
  });
});

describe('ping / pong', () => {
  it('constants', () => {
    expect([NET_PING_INTERVAL_MS, NET_PING_HIDDEN_INTERVAL_MS]).toEqual([10_000, 30_000]);
    expect([NET_STATS_DEFAULT_WINDOW_MS, NET_STATS_MAX_WINDOW_MS]).toEqual([86_400_000, 604_800_000]);
  });

  it('round-trips through JSON', () => {
    const ping = { t: 'ping', i: 7, rtt: 46.2, dlKbps: 5120 } as const;
    expect(parseNetPing(JSON.stringify(ping))).toEqual(ping);
    expect(parseNetPing('{"t":"ping","i":0,"rtt":null,"dlKbps":null}')).toEqual({ t: 'ping', i: 0, rtt: null, dlKbps: null });
    expect(parseNetPong(JSON.stringify({ t: 'pong', i: 7 }))).toEqual({ t: 'pong', i: 7 });
  });

  it('rejects malformed payloads and other stateless messages', () => {
    for (const bad of [
      'not json', '', 'null', '[]', '{"t":"pong","i":1}', '{"t":"ping","i":-1,"rtt":null,"dlKbps":null}',
      '{"t":"ping","i":1.5,"rtt":null,"dlKbps":null}', '{"t":"ping","i":1,"rtt":-3,"dlKbps":null}',
      '{"t":"ping","i":1,"rtt":null}', '{"t":"ping","i":1,"rtt":"40","dlKbps":null}', '{"t":"follow","userId":3}',
    ]) {
      expect(parseNetPing(bad), bad).toBeNull();
    }
    expect(parseNetPong('{"t":"ping","i":1,"rtt":null,"dlKbps":null}')).toBeNull();
    expect(NetPingSchema.safeParse({ t: 'ping', i: 1, rtt: 1e9, dlKbps: null }).success).toBe(false);
  });

  it('tolerates (and drops) fields added by a newer client', () => {
    expect(parseNetPing('{"t":"ping","i":3,"rtt":12,"dlKbps":null,"proto":"h3"}')).toEqual({ t: 'ping', i: 3, rtt: 12, dlKbps: null });
    expect(NetPongSchema.parse({ t: 'pong', i: 3, at: 1 })).toEqual({ t: 'pong', i: 3 });
  });
});

describe("API_SCHEMAS['GET /api/admin/net']", () => {
  const schema = API_SCHEMAS['GET /api/admin/net'];
  it('windowMs is optional, coerced from the query string, at most 7 days', () => {
    expect(schema.parse({})).toEqual({});
    expect(schema.parse({ windowMs: '3600000' })).toEqual({ windowMs: 3_600_000 });
    expect(schema.safeParse({ windowMs: String(NET_STATS_MAX_WINDOW_MS) }).success).toBe(true);
    expect(schema.safeParse({ windowMs: String(NET_STATS_MAX_WINDOW_MS + 1) }).success).toBe(false);
    expect(schema.safeParse({ windowMs: '0' }).success).toBe(false);
    expect(schema.safeParse({ windowMs: 'abc' }).success).toBe(false);
    expect(schema.safeParse({ window: '1' }).success).toBe(false);
  });
});
