// The abuse limits and the devices list behind a reverse proxy (§11 WP1, 2026-10-14 addition): keyed by the
// real client address that clientIp() derives from http.trustedProxies (§4.1), on real sockets.

import './test-isolation.ts';
import { INVITE_LOOKUP_RATE_PER_MIN, LOGIN_RATE_PER_MIN } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { insertUser } from '../testing/factories.ts';
import { anonFetch, login, startAuthTestServer } from './test-helpers.ts';

const xff = (ip: string) => ({ 'X-Forwarded-For': ip });

describe('login rate limit and session address with an untrusted peer', () => {
  test('a forged X-Forwarded-For is ignored: every attempt counts against the socket peer', async () => {
    // The test client connects from 127.0.0.1, which is not in this server's trusted list.
    const t = await startAuthTestServer({ http: { trustedProxies: [] } });
    try {
      insertUser(t.s.deps.db, { username: 'victim', password: 'victim-password' });
      for (let i = 0; i < LOGIN_RATE_PER_MIN; i++) {
        expect((await login(t.s, 'victim', 'wrong-password', xff(`198.51.100.${i + 1}`))).status).toBe(401);
      }
      expect((await login(t.s, 'victim', 'victim-password', xff('198.51.100.200'))).status).toBe(429);

      insertUser(t.s.deps.db, { username: 'ip-check', password: 'ip-check-password' });
      expect((await login(t.s, 'ip-check', 'ip-check-password', xff('203.0.113.9'))).status).toBe(200);
      const row = t.s.deps.db.get<{ ip: string }>(
        `SELECT s.ip FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.username = 'ip-check'`)!;
      expect(row.ip).toBe('127.0.0.1');
    } finally {
      await t.close();
    }
  });
});

describe('login rate limit and session address behind a trusted proxy', () => {
  test('each forwarded client has its own 10 attempts; the 11th of one client is 429; sessions record the client', async () => {
    // Default trustedProxies: loopback, i.e. the test client plays the reverse proxy (Caddy on the same host).
    const t = await startAuthTestServer();
    try {
      insertUser(t.s.deps.db, { username: 'shared', password: 'shared-password' });
      const a = xff('203.0.113.1');
      const b = xff('203.0.113.2');
      for (let i = 0; i < LOGIN_RATE_PER_MIN; i++) {
        expect((await login(t.s, 'shared', 'wrong-password', a)).status).toBe(401);
        expect((await login(t.s, 'shared', 'wrong-password', b)).status).toBe(401);
      }
      expect((await login(t.s, 'shared', 'shared-password', a)).status).toBe(429);
      expect((await login(t.s, 'shared', 'shared-password', b)).status).toBe(429);
      // A third client is unaffected and gets a session recorded with its own address (IPv4-mapped form normalised).
      const ok = await login(t.s, 'shared', 'shared-password', xff('::ffff:203.0.113.3'));
      expect(ok.status).toBe(200);
      const ips = t.s.deps.db.all<{ ip: string }>(
        `SELECT s.ip FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.username = 'shared'`).map(r => r.ip);
      expect(ips).toEqual(['203.0.113.3']);
    } finally {
      await t.close();
    }
  });
});

describe('invite lookup rate limit', () => {
  test(`${INVITE_LOOKUP_RATE_PER_MIN + 1}th lookup per minute and client is 429; another client is unaffected`, async () => {
    const t = await startAuthTestServer();
    try {
      const path = '/api/invites/lookup/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      for (let i = 0; i < INVITE_LOOKUP_RATE_PER_MIN; i++) {
        expect((await anonFetch(t.s, path, { headers: xff('203.0.113.50') })).status).toBe(200);
      }
      const res = await anonFetch(t.s, path, { headers: xff('203.0.113.50') });
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).not.toBeNull();
      expect((await anonFetch(t.s, path, { headers: xff('203.0.113.51') })).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  test('with an untrusted peer every forged address shares the peer’s budget', async () => {
    const t = await startAuthTestServer({ http: { trustedProxies: [] } });
    try {
      const path = '/api/invites/lookup/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
      for (let i = 0; i < INVITE_LOOKUP_RATE_PER_MIN; i++) {
        expect((await anonFetch(t.s, path, { headers: xff(`198.51.100.${i + 1}`) })).status).toBe(200);
      }
      expect((await anonFetch(t.s, path, { headers: xff('198.51.100.99') })).status).toBe(429);
    } finally {
      await t.close();
    }
  });
});
