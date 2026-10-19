// Site administration (§4.4 #18–23): permissions through WP0's table-driven framework, settings, users, audit.

import './test-isolation.ts';
import type { ApiRoute, RuntimeSettings } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fakeServices } from '../testing/fakes.ts';
import { describeProjectRoutes, uncoveredRoutes, type AnyProjectRouteCase } from '../testing/permissions.ts';
import type { TestUser } from '../testing/server.ts';
import { errorOf, login, startAuthTestServer, VALID_PASSWORD, type AuthTestServer } from './test-helpers.ts';

// ---------------------------------------------------------------------------------------------------------------
// Non-admins get 403 on every /api/admin route (perm { admin: true }); site admins pass.
// ---------------------------------------------------------------------------------------------------------------

const ADMIN_CASES: AnyProjectRouteCase[] = [
  { route: 'GET /api/admin/settings', params: () => ({}) },
  { route: 'PATCH /api/admin/settings', params: () => ({}), body: () => ({}) },
  { route: 'GET /api/admin/users', params: () => ({}) },
  { route: 'PATCH /api/admin/users/:userId', params: fx => ({ userId: fx.users.viewer.id }), body: () => ({}) },
  { route: 'POST /api/admin/users/:userId/reset-password', params: fx => ({ userId: fx.users.nonmember.id }), mutates: true },
  { route: 'GET /api/admin/audit', params: () => ({}) },
  { route: 'GET /api/admin/net', params: () => ({}) },
];

const isolated = () => {
  const { auth: _a, ...overrides } = fakeServices().overrides;
  return { overrides };
};

describeProjectRoutes('admin routes × owner/editor/commenter/viewer/nonmember/guest/admin', ADMIN_CASES, isolated());

describe('route table self-check', () => {
  test('every /api/admin route registered on the server is covered (net is WP0’s, compile WP4’s)', async () => {
    const t = await startAuthTestServer();
    try {
      const covered: ApiRoute[] = [...ADMIN_CASES.map(c => c.route), 'GET /api/admin/compile'];
      expect(uncoveredRoutes(t.s, covered, '/api/admin')).toEqual([]);
    } finally {
      await t.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

let t: AuthTestServer;
let admin: TestUser;

beforeAll(async () => {
  t = await startAuthTestServer();
  admin = await t.s.createUser({ siteRole: 'admin', displayName: 'Admin' });
});
afterAll(async () => {
  await t?.close();
});

describe('GET / PATCH /api/admin/settings', () => {
  test('GET returns the settings and the read-only boot info', async () => {
    const r = await admin.api('GET /api/admin/settings', {});
    expect(r.settings).toEqual(t.s.deps.settings.get());
    expect(r.boot).toMatchObject({ workerUrl: 'fake', worker: null, dataDir: t.s.dataDir, nodeVersion: process.versions.node });
    expect(r.boot.sqliteVersion).toMatch(/^\d+\.\d+/);
    expect(r.boot.gitVersion).toMatch(/^(\d+\.\d+(\.\d+)?|unknown)$/);
  });

  test('PATCH validates against SETTINGS_META ranges (422), applies, audits and publishes settings.updated to everyone', async () => {
    const member = await t.s.createUser();
    const guest = await t.s.createUser({ siteRole: 'guest' });
    const ms = await t.s.events(member);
    const gs = await t.s.events(guest);
    await ms.next('hello');
    await gs.next('hello');

    const tooSmall = await admin.fetch('/api/admin/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ compile: { fastTimeoutMs: 499 } }),
    });
    expect(await errorOf(tooSmall)).toMatchObject({ status: 422, code: 'invalid' });
    const crossField = await admin.fetch('/api/admin/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compile: { allowedCompilers: ['xelatex'], defaultCompiler: 'pdflatex' } }),
    });
    expect(crossField.status).toBe(422);
    expect(t.s.deps.settings.get().compile.fastTimeoutMs).toBe(60_000);

    const r = await admin.api('PATCH /api/admin/settings', {}, { site: { groupName: '新名字' }, compile: { fastTimeoutMs: 30_000 } });
    expect(r.settings.site.groupName).toBe('新名字');
    expect(r.settings.compile.fastTimeoutMs).toBe(30_000);
    expect((r.settings satisfies RuntimeSettings).compile.fullTimeoutMs).toBe(180_000);

    const ev = await ms.next('settings.updated');
    expect(ev.settings.site.groupName).toBe('新名字');
    expect(ev.settings.compile.fastTimeoutMs).toBe(30_000);
    expect((await gs.next('settings.updated')).settings.site.groupName).toBe('新名字');
    const audit = t.s.deps.db.get<{ user_id: number; action: string }>(`SELECT user_id, action FROM audit_log WHERE action = 'settings.update' ORDER BY id DESC`)!;
    expect(audit).toEqual({ user_id: admin.id, action: 'settings.update' });
    ms.close();
    gs.close();
  });
});

describe('users', () => {
  test('GET /api/admin/users lists everyone with project counts, disabled included', async () => {
    const u = await t.s.createUser({ displayName: 'Counted' });
    const p = await t.s.createProject(u);
    await t.s.createProject(u);
    t.s.deps.db.run(`UPDATE projects SET deleted_at = ? WHERE id = ?`, Date.now(), p.id);
    const off = await t.s.createUser();
    t.s.deps.db.run(`UPDATE users SET disabled_at = ? WHERE id = ?`, Date.now(), off.id);
    const { users } = await admin.api('GET /api/admin/users', {});
    expect(users.find(x => x.id === u.id)).toMatchObject({ displayName: 'Counted', projectCount: 1, disabled: false, siteRole: 'member' });
    expect(users.find(x => x.id === off.id)).toMatchObject({ disabled: true, online: false });
  });

  test('disabling ends every session at once and disconnects collab; enabling lets the user sign in again', async () => {
    const u = await t.s.createUser();
    const second = t.s.newSession(u);
    expect((await u.fetch('/api/auth/me')).status).toBe(200);
    const r = await admin.api('PATCH /api/admin/users/:userId', { userId: u.id }, { disabled: true });
    expect(r.user.disabled).toBe(true);
    expect((await u.fetch('/api/auth/me')).status).toBe(401);
    expect((await second.fetch('/api/auth/me')).status).toBe(401);
    expect(t.fakes.collab.disconnectedSessions).toEqual(expect.arrayContaining([u.sessionId, second.sessionId]));
    expect(t.fakes.collab.disconnectedUsers).toContainEqual({ projectId: null, userId: u.id });
    expect((await login(t.s, u.username, u.password)).status).toBe(403);
    await admin.api('PATCH /api/admin/users/:userId', { userId: u.id }, { disabled: false });
    expect((await login(t.s, u.username, u.password)).status).toBe(200);
    expect(t.s.deps.db.get<{ data: string }>(`SELECT data FROM audit_log WHERE action = 'user.update' AND target = ? ORDER BY id`, `user:${u.id}`)!.data)
      .toBe('{"disabled":true}');
  });

  test('a role change applies to the user’s live session immediately (guest → member, member → admin)', async () => {
    const g = await t.s.createUser({ siteRole: 'guest' });
    expect((await g.fetch('/api/admin/users')).status).toBe(403);
    await admin.api('PATCH /api/admin/users/:userId', { userId: g.id }, { siteRole: 'member' });
    expect((await g.api('GET /api/auth/me', {})).user.siteRole).toBe('member');
    await admin.api('PATCH /api/admin/users/:userId', { userId: g.id }, { siteRole: 'admin' });
    expect((await g.fetch('/api/admin/users')).status).toBe(200);
  });

  test('the last admin can neither be demoted nor disabled, and an admin cannot lock themselves out', async () => {
    const f = await startAuthTestServer();
    try {
      const only = await f.s.createUser({ siteRole: 'admin' });
      const self = await errorOf(await only.fetch(`/api/admin/users/${only.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ disabled: true }),
      }));
      expect(self).toMatchObject({ status: 409, code: 'conflict' });
      const other = await f.s.createUser({ siteRole: 'admin' });
      // `other` demoting `only`: allowed while `other` remains an admin…
      await other.api('PATCH /api/admin/users/:userId', { userId: only.id }, { siteRole: 'member' });
      // …but `other` is now the last one.
      const promoted = await f.s.createUser({ siteRole: 'member' });
      await other.api('PATCH /api/admin/users/:userId', { userId: promoted.id }, { siteRole: 'admin' });
      expect((await promoted.fetch(`/api/admin/users/${other.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ siteRole: 'member' }),
      })).status).toBe(200);
      expect((await errorOf(await other.fetch(`/api/admin/users/${promoted.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ siteRole: 'member' }),
      }))).status).toBe(403);   // other is no longer an admin
      expect((await errorOf(await promoted.fetch(`/api/admin/users/${promoted.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ siteRole: 'member' }),
      }))).status).toBe(409);
      expect((await promoted.fetch('/api/admin/users/999999', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ disabled: true }),
      })).status).toBe(404);
    } finally {
      await f.close();
    }
  });

  test('reset-password: a 16-character temporary password, forced change, all sessions revoked', async () => {
    const u = await t.s.createUser();
    expect((await u.fetch('/api/auth/me')).status).toBe(200);
    const { tempPassword } = await admin.api('POST /api/admin/users/:userId/reset-password', { userId: u.id }, {});
    expect(tempPassword).toMatch(/^[A-Za-z0-9]{16}$/);
    expect((await u.fetch('/api/auth/me')).status).toBe(401);
    expect((await login(t.s, u.username, u.password)).status).toBe(401);
    const res = await login(t.s, u.username, tempPassword);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { mustChangePassword: boolean } }).user.mustChangePassword).toBe(true);
    expect(t.s.deps.db.get(`SELECT 1 AS x FROM audit_log WHERE action = 'user.reset-password' AND target = ?`, `user:${u.id}`)).toBeDefined();
    // Not on oneself.
    expect((await admin.fetch(`/api/admin/users/${admin.id}/reset-password`, { method: 'POST' })).status).toBe(409);
    expect(VALID_PASSWORD).not.toBe(tempPassword);
  });
});

describe('GET /api/admin/audit', () => {
  test('newest first, paged with `before`, JSON data parsed', async () => {
    const f = await startAuthTestServer();
    try {
      const a = await f.s.createUser({ siteRole: 'admin' });
      for (let i = 0; i < 5; i++) f.s.deps.db.run(`INSERT INTO audit_log(user_id, action, target, data, at) VALUES (?, 'x.test', ?, ?, ?)`, a.id, `t:${i}`, `{"i":${i}}`, 1000 + i);
      f.s.deps.db.run(`INSERT INTO audit_log(user_id, action, target, data, at) VALUES (NULL, 'raw', NULL, 'not json', 2000)`);
      const first = await a.api('GET /api/admin/audit', {}, { limit: 3 });
      expect(first.entries.map(e => e.action)).toEqual(['raw', 'x.test', 'x.test']);
      expect(first.entries[0]).toMatchObject({ userId: null, target: null, data: 'not json' });
      expect(first.entries[1]).toMatchObject({ userId: a.id, target: 't:4', data: { i: 4 }, at: 1004 });
      const next = await a.api('GET /api/admin/audit', {}, { before: first.entries.at(-1)!.id, limit: 100 });
      expect(next.entries.map(e => e.target)).toEqual(['t:2', 't:1', 't:0']);
      expect((await a.fetch('/api/admin/audit?limit=101')).status).toBe(422);
    } finally {
      await f.close();
    }
  });
});
