// The forced password change holds on the server (ARCH §4.2 item 8): a session of an account with
// must_change_password = 1 sees itself, changes the password and signs out; every other API route, including
// module routes mounted after authRoutes, answers 403 with details.reason 'must_change_password'.

import './test-isolation.ts';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { TestUser } from '../testing/server.ts';
import { isAllowedDuringPasswordChange, MUST_CHANGE_PASSWORD } from './password-gate.ts';
import { anonFetch, errorOf, fetchWithCookie, login, sessionTokenOf, startAuthTestServer, VALID_PASSWORD, type AuthTestServer } from './test-helpers.ts';

let t: AuthTestServer;
let admin: TestUser;

beforeAll(async () => {
  t = await startAuthTestServer({
    // A module route mounted after authRoutes, as main.ts mounts WP2–WP6.
    mount: app => {
      app.get('/api/probe-module-route', c => c.json({ ok: true }));
    },
  });
  admin = await t.s.createUser({ siteRole: 'admin' });
});
afterAll(async () => {
  await t?.close();
});

/** A member whose password the admin just reset, signed in with the temporary password. */
async function resetAndSignIn(): Promise<{ user: TestUser; token: string; temp: string }> {
  const user = await t.s.createUser();
  const { tempPassword } = await admin.api('POST /api/admin/users/:userId/reset-password', { userId: user.id }, {});
  const res = await login(t.s, user.username, tempPassword);
  expect(res.status).toBe(200);
  return { user, token: sessionTokenOf(res)!, temp: tempPassword };
}

describe('a session that still owes the password change', () => {
  test('sees itself, the public endpoints and can sign out; everything else is 403 must_change_password', async () => {
    const { token } = await resetAndSignIn();
    const me = await fetchWithCookie(t.s, '/api/auth/me', token);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { mustChangePassword: boolean } }).user.mustChangePassword).toBe(true);
    expect((await fetchWithCookie(t.s, '/api/public/info', token)).status).toBe(200);
    expect((await fetchWithCookie(t.s, '/api/invites/lookup/no-such-token', token)).status).toBe(200);

    for (const [method, path, body] of [
      ['GET', '/api/users', undefined],
      ['PATCH', '/api/me', { displayName: '换个名字' }],
      ['GET', '/api/me/sessions', undefined],
      ['GET', '/api/me/dictionary', undefined],
      ['POST', '/api/invites/accept/whatever', undefined],
      ['GET', '/api/probe-module-route', undefined],
    ] as const) {
      const res = await fetchWithCookie(t.s, path, token, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect({ path, ...(await errorOf(res)) }).toMatchObject({ path, status: 403, code: 'forbidden', details: { reason: MUST_CHANGE_PASSWORD } });
    }

    expect((await fetchWithCookie(t.s, '/api/auth/logout', token, { method: 'POST' })).status).toBe(200);
    expect((await fetchWithCookie(t.s, '/api/auth/me', token)).status).toBe(401);
  });

  test('changing the password lifts the gate for this session at once', async () => {
    const { token, temp } = await resetAndSignIn();
    const change = await fetchWithCookie(t.s, '/api/me/password', token, {
      method: 'POST', body: JSON.stringify({ oldPassword: temp, newPassword: VALID_PASSWORD }),
    });
    expect(change.status).toBe(200);
    expect((await fetchWithCookie(t.s, '/api/users', token)).status).toBe(200);
    expect((await fetchWithCookie(t.s, '/api/probe-module-route', token)).status).toBe(200);
  });

  test('other accounts and anonymous requests are not affected', async () => {
    await resetAndSignIn();
    const other = await t.s.createUser();
    expect((await other.fetch('/api/users')).status).toBe(200);
    expect((await other.fetch('/api/probe-module-route')).status).toBe(200);
    // No session: the route's own rules answer (401 here, not the gate's 403).
    expect((await anonFetch(t.s, '/api/users')).status).toBe(401);
  });
});

test('the allow list: exact paths, HEAD counts as GET', () => {
  expect(isAllowedDuringPasswordChange('GET', '/api/auth/me')).toBe(true);
  expect(isAllowedDuringPasswordChange('HEAD', '/api/auth/me')).toBe(true);
  expect(isAllowedDuringPasswordChange('POST', '/api/me/password')).toBe(true);
  expect(isAllowedDuringPasswordChange('PATCH', '/api/me')).toBe(false);
  expect(isAllowedDuringPasswordChange('GET', '/api/auth/me/extra')).toBe(false);
  expect(isAllowedDuringPasswordChange('GET', '/api/invites/lookup/a/b')).toBe(false);
  expect(isAllowedDuringPasswordChange('POST', '/api/auth/logout')).toBe(true);
});
