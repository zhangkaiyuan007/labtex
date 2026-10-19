// Registration with an invite (§4.2 item 6, §4.4 #4, §9.5 #16) and the bootstrap admin invite (§4.2 item 1).

import './test-isolation.ts';
import type { Api, SystemEvent } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { insertUser } from '../testing/factories.ts';
import type { TestUser } from '../testing/server.ts';
import {
  anonFetch, createInviteAs, errorOf, fetchWithCookie, postJson, sessionTokenOf, startAuthTestServer, VALID_PASSWORD,
  type AuthTestServer,
} from './test-helpers.ts';

type RegisterRes = Api['POST /api/auth/register']['res'];

let t: AuthTestServer;
let admin: TestUser;

beforeAll(async () => {
  t = await startAuthTestServer();
  admin = await t.s.createUser({ siteRole: 'admin', displayName: '张老师' });
});
afterAll(async () => {
  await t?.close();
});

function register(token: string, username: string, extra: Record<string, unknown> = {}) {
  return postJson(t.s, '/api/auth/register', { inviteToken: token, username, displayName: username.toUpperCase(), password: VALID_PASSWORD, ...extra });
}

describe('site invite', () => {
  test('registers a member, signs them in, counts the use and stores only the token hash', async () => {
    const inv = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 24, maxUses: 5, note: '新同学' });
    expect(inv.url).toBe(`${t.s.url}/invite/${inv.token}`);
    expect(inv.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const res = await register(inv.token, 'site-member');
    expect(res.status).toBe(200);
    const body = (await res.json()) as RegisterRes;
    expect(body.redirect).toBe('/');
    expect(body.user).toMatchObject({ username: 'site-member', displayName: 'SITE-MEMBER', siteRole: 'member', mustChangePassword: false });
    const token = sessionTokenOf(res)!;
    expect((await fetchWithCookie(t.s, '/api/auth/me', token)).status).toBe(200);

    const row = t.s.deps.db.get<{ use_count: number; token_hash: Uint8Array }>(`SELECT use_count, token_hash FROM invites WHERE id = ?`, inv.invite.id)!;
    expect(row.use_count).toBe(1);
    expect(Buffer.from(row.token_hash).toString('hex')).toHaveLength(64);
    const dump = JSON.stringify(t.s.deps.db.all(`SELECT * FROM invites`), (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64url') : v));
    expect(dump).not.toContain(inv.token);
    expect(t.s.deps.db.get(`SELECT 1 AS x FROM invite_uses WHERE invite_id = ? AND user_id = ?`, inv.invite.id, body.user.id)).toBeDefined();
    expect(t.s.deps.db.get<{ action: string }>(`SELECT action FROM audit_log WHERE target = ?`, `user:${body.user.id}`)?.action).toBe('user.register');
  });

  test('an admin site invite registers an admin', async () => {
    const inv = await createInviteAs(admin, { kind: 'site', role: 'admin', expiresInHours: 1, maxUses: 1 });
    const body = (await (await register(inv.token, 'site-admin-2')).json()) as RegisterRes;
    expect(body.user.siteRole).toBe('admin');
  });
});

describe('project and channel invites register guests', () => {
  test('project invite: guest, ProjectService.addMember with the invite role, not added to the channel, member_joined in the paper topic', async () => {
    const owner = await t.s.createUser({ displayName: 'Owner' });
    const project = await t.s.createProject(owner, { name: '主稿 v3' });
    t.fakes.projects.add({ id: project.id, name: project.name, channelId: project.channelId }, { topicId: project.topicId });
    const inv = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'commenter', expiresInHours: 72, maxUses: null });
    const channelCallsBefore = t.fakes.channels.calls.length;

    const res = await register(inv.token, 'proj-guest');
    expect(res.status).toBe(200);
    const body = (await res.json()) as RegisterRes;
    expect(body.user.siteRole).toBe('guest');
    expect(body.redirect).toBe(`/p/${project.id}`);
    expect(t.fakes.projects.addMemberCalls.at(-1)).toEqual({ projectId: project.id, userId: body.user.id, role: 'commenter', by: owner.id });

    const newCalls = t.fakes.channels.calls.slice(channelCallsBefore);
    expect(newCalls.filter(c => c.method === 'addMember')).toEqual([]);
    const posted = newCalls.filter(c => c.method === 'postSystem').map(c => c.args);
    expect(posted).toEqual([[project.topicId, {
      type: 'member_joined', userId: body.user.id, projectId: project.id, role: 'commenter', via: 'invite',
    } satisfies SystemEvent, undefined]]);
  });

  test('channel invite: guest, ChannelService.addMember, member_joined in the channel’s general topic', async () => {
    const chAdmin = await t.s.createUser();
    const channel = await t.s.createChannel(chAdmin, { visibility: 'private', name: 'acl-2027' });
    t.fakes.channels.setGeneralTopic(channel.id, channel.generalTopicId);
    const inv = await createInviteAs(chAdmin, { kind: 'channel', targetId: channel.id, role: 'member', expiresInHours: 24, maxUses: 1 });
    const res = await register(inv.token, 'chan-guest');
    const body = (await res.json()) as RegisterRes;
    expect(body.user.siteRole).toBe('guest');
    expect(body.redirect).toBe(`/c/${channel.id}`);
    expect(t.fakes.channels.callsOf('addMember').at(-1)).toEqual([channel.id, body.user.id, 'member', chAdmin.id]);
    expect(t.fakes.channels.callsOf('postSystem').at(-1)).toEqual([channel.generalTopicId,
      { type: 'member_joined', userId: body.user.id, projectId: null, role: 'member', via: 'invite' }, undefined]);
  });
});

describe('validation and invalid invites', () => {
  test('expired, revoked and used-up invites are 410 with details.reason; an unknown token is 404', async () => {
    const expired = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
    t.s.deps.db.run(`UPDATE invites SET expires_at = ? WHERE id = ?`, Date.now() - 1, expired.invite.id);
    const revoked = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
    await admin.api('DELETE /api/invites/:inviteId', { inviteId: revoked.invite.id }, {});
    const used = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: 1 });
    expect((await register(used.token, 'used-first')).status).toBe(200);

    for (const [inv, reason] of [[expired, 'expired'], [revoked, 'revoked'], [used, 'used_up']] as const) {
      const e = await errorOf(await register(inv.token, `gone-${reason.replace('_', '')}`));
      expect(e).toMatchObject({ status: 410, code: 'gone', details: { reason } });
    }
    expect(await errorOf(await register('A'.repeat(43), 'unknown-tok'))).toMatchObject({ status: 404, code: 'not_found' });
    expect(t.s.deps.db.get(`SELECT 1 AS x FROM users WHERE username LIKE 'gone-%'`)).toBeUndefined();
  });

  test('a taken username (case-insensitive) is 409 on the username field and does not consume the invite', async () => {
    insertUser(t.s.deps.db, { username: 'taken.name' });
    const inv = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: 1 });
    const e = await errorOf(await register(inv.token, 'taken.name'));
    expect(e).toMatchObject({ status: 409, code: 'conflict', details: [{ path: ['username'] }] });
    expect(t.s.deps.db.get<{ use_count: number }>(`SELECT use_count FROM invites WHERE id = ?`, inv.invite.id)!.use_count).toBe(0);
  });

  test('request validation: short password, bad username → 422', async () => {
    const inv = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
    expect((await register(inv.token, 'short-pw', { password: 'short' })).status).toBe(422);
    expect((await register(inv.token, 'Bad Name')).status).toBe(422);
    expect((await register(inv.token, 'ok-name', { colorIndex: 8 })).status).toBe(422);
  });
});

describe('concurrency (§9.5 #16)', () => {
  test('two concurrent registrations on a max_uses = 1 invite: exactly one 200 and one 410', async () => {
    const inv = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: 1 });
    const results = await Promise.all([register(inv.token, 'race-a'), register(inv.token, 'race-b')]);
    const statuses = results.map(r => r.status).sort();
    expect(statuses).toEqual([200, 410]);
    const loser = results.find(r => r.status === 410)!;
    expect((await errorOf(loser)).details).toEqual({ reason: 'used_up' });
    expect(t.s.deps.db.get<{ use_count: number }>(`SELECT use_count FROM invites WHERE id = ?`, inv.invite.id)!.use_count).toBe(1);
    expect(t.s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM users WHERE username IN ('race-a', 'race-b')`)!.n).toBe(1);
  });
});

describe('default colour (§4.2: least used, ties to the smallest)', () => {
  test('without colorIndex the least used colour is taken; an explicit one is kept', async () => {
    const f = await startAuthTestServer();
    try {
      const a = await f.s.createUser({ siteRole: 'admin', colorIndex: 0 });
      for (const c of [0, 1, 2, 3, 4, 6, 6, 7] as const) insertUser(f.s.deps.db, { colorIndex: c });
      insertUser(f.s.deps.db, { colorIndex: 5, disabled: true });     // disabled users do not count
      const inv = await createInviteAs(a, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
      const reg = (username: string, extra = {}) => postJson(f.s, '/api/auth/register',
        { inviteToken: inv.token, username, displayName: username, password: VALID_PASSWORD, ...extra });
      expect(((await (await reg('color-a')).json()) as RegisterRes).user.colorIndex).toBe(5);
      // Now 1–5 and 7 are tied at one user each: the smallest wins.
      expect(((await (await reg('color-b')).json()) as RegisterRes).user.colorIndex).toBe(1);
      expect(((await (await reg('color-c', { colorIndex: 6 })).json()) as RegisterRes).user.colorIndex).toBe(6);
    } finally {
      await f.close();
    }
  });
});

describe('bootstrap admin invite (§4.2 item 1)', () => {
  test('empty site → URL; lookup shows an admin site invite; registering consumes it; afterwards nothing', async () => {
    const f = await startAuthTestServer();
    try {
      const url = f.core.bootstrapIfEmpty()!;
      expect(url).toMatch(new RegExp(`^${f.s.url}/invite/[A-Za-z0-9_-]{43}$`));
      expect(f.core.bootstrapIfEmpty()).toBe(url);                         // stable while unused
      const token = url.slice(url.lastIndexOf('/') + 1);

      const look = (await (await anonFetch(f.s, `/api/invites/lookup/${token}`)).json()) as Api['GET /api/invites/lookup/:token']['res'];
      expect(look).toMatchObject({ valid: true, kind: 'site', role: 'admin', maxUses: 1, useCount: 0, loggedIn: false });

      const reg = (username: string) => postJson(f.s, '/api/auth/register',
        { inviteToken: token, username, displayName: '管理员', password: VALID_PASSWORD });
      const [first, second] = await Promise.all([reg('first-admin'), reg('second-admin')]);
      const ok = [first, second].filter(r => r.status === 200);
      expect(ok).toHaveLength(1);
      const body = (await ok[0]!.json()) as RegisterRes;
      expect(body.user.siteRole).toBe('admin');
      expect(body.redirect).toBe('/');
      const loser = [first, second].find(r => r.status !== 200)!;
      expect(await errorOf(loser)).toMatchObject({ status: 410, details: { reason: 'used_up' } });

      expect(f.core.bootstrapIfEmpty()).toBeNull();
      const after = (await (await anonFetch(f.s, `/api/invites/lookup/${token}`)).json()) as Api['GET /api/invites/lookup/:token']['res'];
      expect(after).toMatchObject({ valid: false, reason: 'used_up', targetName: null });
    } finally {
      await f.close();
    }
  });

  test('a token of the same length with non-ASCII characters is just unknown (404), not a 500', async () => {
    const f = await startAuthTestServer();
    try {
      const url = f.core.bootstrapIfEmpty()!;
      const odd = `é${url.slice(url.lastIndexOf('/') + 2)}`;              // 43 UTF-16 units, 44 UTF-8 bytes
      expect(odd).toHaveLength(43);
      const res = await postJson(f.s, '/api/auth/register', { inviteToken: odd, username: 'odd-one', displayName: '某人', password: VALID_PASSWORD });
      expect(await errorOf(res)).toMatchObject({ status: 404, code: 'not_found' });
      // The lookup's path parameter does not even have the token's shape.
      expect((await anonFetch(f.s, `/api/invites/lookup/${encodeURIComponent(odd)}`)).status).toBe(404);
    } finally {
      await f.close();
    }
  });
});
