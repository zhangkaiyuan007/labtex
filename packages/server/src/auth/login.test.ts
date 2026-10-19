// Sign-in, sign-out and the session endpoints (§4.2, §4.4 #1–3, #101) on a real core.

import './test-isolation.ts';
import { LOGIN_RATE_PER_MIN, SESSION_MAX_AGE_S } from '@labtex/shared';
import type { Api } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { VERSION } from '../config/version.ts';
import { insertUser } from '../testing/factories.ts';
import { waitFor } from '../testing/server.ts';
import {
  anonFetch, errorOf, fetchWithCookie, login, sessionTokenOf, startAuthTestServer, type AuthTestServer,
} from './test-helpers.ts';

let t: AuthTestServer;

beforeAll(async () => {
  t = await startAuthTestServer({ settings: { site: { groupName: '张老师课题组' } } });
});
afterAll(async () => {
  await t?.close();
});

describe('POST /api/auth/login', () => {
  test('sets the session cookie (§4.2 attributes) and records the client address and user agent', async () => {
    const u = insertUser(t.s.deps.db, { username: 'login-ok', displayName: '张三', password: 'login-ok-password' });
    const res = await login(t.s, 'LOGIN-OK', 'login-ok-password', { 'User-Agent': 'TestBrowser/1.0' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Api['POST /api/auth/login']['res'];
    expect(body.user).toMatchObject({ id: u.id, username: 'login-ok', displayName: '张三', siteRole: 'member', mustChangePassword: false });
    const cookie = res.headers.getSetCookie().find(c => c.startsWith('labtex_sid='))!;
    expect(cookie).toMatch(/^labtex_sid=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
    expect(SESSION_MAX_AGE_S).toBe(2_592_000);
    const token = sessionTokenOf(res)!;
    const me = await fetchWithCookie(t.s, '/api/auth/me', token);
    expect(me.status).toBe(200);
    const row = t.s.deps.db.get<{ ip: string; user_agent: string }>(`SELECT ip, user_agent FROM sessions WHERE user_id = ?`, u.id)!;
    expect(row).toEqual({ ip: '127.0.0.1', user_agent: 'TestBrowser/1.0' });
  });

  test('wrong password and unknown user are the same 401; a disabled account is 403 only with the right password', async () => {
    insertUser(t.s.deps.db, { username: 'login-wrong', password: 'right-password-1' });
    const wrong = await errorOf(await login(t.s, 'login-wrong', 'wrong-password-1'));
    const unknown = await errorOf(await login(t.s, 'nobody-here', 'whatever-123'));
    expect(wrong).toEqual(unknown);
    expect(wrong).toMatchObject({ status: 401, code: 'unauthenticated' });

    insertUser(t.s.deps.db, { username: 'login-disabled', password: 'right-password-2', disabled: true });
    expect((await login(t.s, 'login-disabled', 'nope-nope-nope')).status).toBe(401);
    expect(await errorOf(await login(t.s, 'login-disabled', 'right-password-2'))).toMatchObject({ status: 403, code: 'forbidden' });
  });

  test(`the ${LOGIN_RATE_PER_MIN + 1}th attempt in a minute (same IP + username) is 429 with Retry-After`, async () => {
    insertUser(t.s.deps.db, { username: 'login-limit', password: 'limit-password' });
    for (let i = 0; i < LOGIN_RATE_PER_MIN; i++) {
      expect((await login(t.s, 'login-limit', i === 3 ? 'limit-password' : 'bad-password')).status).not.toBe(429);
    }
    const res = await login(t.s, 'Login-Limit', 'limit-password');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(Number(res.headers.get('Retry-After'))).toBeLessThanOrEqual(60);
    expect((await errorOf(res)).code).toBe('rate_limited');
    // Another username from the same address is not affected.
    insertUser(t.s.deps.db, { username: 'login-limit-2', password: 'limit-password' });
    expect((await login(t.s, 'login-limit-2', 'limit-password')).status).toBe(200);
  });
});

describe('POST /api/auth/logout', () => {
  test('the old cookie is refused at once, and the session’s SSE stream and collab sockets are closed', async () => {
    const u = await t.s.createUser();
    expect((await u.fetch('/api/auth/me')).status).toBe(200);           // cached in the session LRU
    const stream = await t.s.events(u);
    await stream.next('hello');
    const res = await u.fetch('/api/auth/logout', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some(c => /^labtex_sid=; .*Max-Age=0/.test(c))).toBe(true);
    expect((await u.fetch('/api/auth/me')).status).toBe(401);
    await stream.ended;
    expect(t.fakes.collab.disconnectedSessions).toContain(u.sessionId);
    expect(t.s.deps.db.get(`SELECT 1 AS x FROM sessions WHERE id = ?`, u.sessionId)).toBeUndefined();
  });

  test('needs a session', async () => {
    expect((await anonFetch(t.s, '/api/auth/logout', { method: 'POST' })).status).toBe(401);
  });
});

describe('GET /api/auth/me', () => {
  test('me, the public settings and the epoch of the event stream', async () => {
    const u = await t.s.createUser({ displayName: 'Me Myself', colorIndex: 5 });
    const r = await u.api('GET /api/auth/me', {});
    expect(r.user).toMatchObject({ id: u.id, displayName: 'Me Myself', colorIndex: 5, email: null, mustChangePassword: false });
    expect(r.user.editorPrefs).toMatchObject({ fontSize: 14, lineHeight: 'normal', theme: 'system', sendOnEnter: true });
    expect(r.settings.site.groupName).toBe('张老师课题组');
    expect(r.settings.engineImpl).toBeNull();                          // FakeCompile reports no worker
    expect(r.epoch).toBe(t.s.core.hub.epoch);
    const stream = await t.s.events(u);
    expect((await stream.next('hello')).epoch).toBe(r.epoch);
    stream.close();
  });

  test('engineImpl comes from the worker health when the worker is up', async () => {
    t.fakes.compile.worker = {
      protocol: 1, workerId: 'w', version: '1', startedAt: 0, engine: 'fake', engineImpl: 'fake-1', rcHash: '-',
      compilers: ['pdflatex'], formatDump: [], slots: 2, busy: 0, formatBusy: 0, sandbox: 'none', limiter: 'rlimit',
      warmProjects: 0, workRootFreeMb: 100, maxWarmProjects: 4, maxProjectWorkMb: 100,
    };
    try {
      const u = await t.s.createUser();
      await waitFor(async () => (await u.api('GET /api/auth/me', {})).settings.engineImpl === 'fake-1', 8000, 'engineImpl');
    } finally {
      t.fakes.compile.worker = null;
    }
  });

  test('anonymous → 401', async () => {
    expect(await errorOf(await anonFetch(t.s, '/api/auth/me'))).toMatchObject({ status: 401, code: 'unauthenticated' });
  });
});

describe('GET /api/public/info', () => {
  test('is public and carries the group name and version', async () => {
    const res = await anonFetch(t.s, '/api/public/info');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ groupName: '张老师课题组', version: VERSION });
  });
});
