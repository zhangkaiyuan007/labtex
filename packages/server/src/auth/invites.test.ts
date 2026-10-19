// Invite management, lookup and acceptance (§4.2 item 6, §4.4 #13–17).

import './test-isolation.ts';
import type { Api, InviteLookup } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ProjectDetail } from '@labtex/shared';
import type { TestUser } from '../testing/server.ts';
import { anonFetch, createInviteAs, errorOf, postJson, startAuthTestServer, VALID_PASSWORD, type AuthTestServer } from './test-helpers.ts';
import { defaultColorIndex } from './users.ts';

let t: AuthTestServer;
let admin: TestUser;
let owner: TestUser;
let editor: TestUser;
let viewer: TestUser;
let outsider: TestUser;
let project: ProjectDetail;

beforeAll(async () => {
  t = await startAuthTestServer();
  admin = await t.s.createUser({ siteRole: 'admin', displayName: 'Admin' });
  owner = await t.s.createUser({ displayName: '张老师' });
  editor = await t.s.createUser({ displayName: 'Editor' });
  viewer = await t.s.createUser({ displayName: 'Viewer' });
  outsider = await t.s.createUser({ displayName: 'Outsider' });
  const channel = await t.s.createChannel(owner, { visibility: 'private', name: 'acl-2027' });
  project = await t.s.createProject(owner, { name: '主稿 v3', channelId: channel.id });
  t.s.addProjectMember(project.id, editor, 'editor');
  t.s.addProjectMember(project.id, viewer, 'viewer');
});
afterAll(async () => {
  await t?.close();
});

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { status: number }).status;
  }
}

async function lookup(token: string, u?: TestUser): Promise<InviteLookup> {
  const res = u ? await u.fetch(`/api/invites/lookup/${token}`) : await anonFetch(t.s, `/api/invites/lookup/${token}`);
  expect(res.status).toBe(200);
  return (await res.json()) as InviteLookup;
}

describe('POST /api/invites — who may invite', () => {
  test('site invites: admins only', async () => {
    expect(await status(createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null }))).toBe(200);
    expect(await status(createInviteAs(owner, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null }))).toBe(403);
  });

  test('channel invites: channel.manage (404 when the channel is invisible, 403 when visible)', async () => {
    const chAdmin = await t.s.createUser();
    const pub = await t.s.createChannel(chAdmin, { visibility: 'public' });
    const priv = await t.s.createChannel(chAdmin, { visibility: 'private' });
    const body = (id: number) => ({ kind: 'channel' as const, targetId: id, role: 'member', expiresInHours: 1, maxUses: null });
    expect(await status(createInviteAs(chAdmin, body(priv.id)))).toBe(200);
    expect(await status(createInviteAs(admin, body(priv.id)))).toBe(200);
    expect(await status(createInviteAs(outsider, body(priv.id)))).toBe(404);
    expect(await status(createInviteAs(outsider, body(pub.id)))).toBe(403);
  });

  test('project invites: invite.create, at most one’s own role; editors only while editorsCanInvite', async () => {
    const body = (role: string) => ({ kind: 'project' as const, targetId: project.id, role, expiresInHours: 24, maxUses: 1 });
    expect(await status(createInviteAs(owner, body('editor')))).toBe(200);
    expect(await status(createInviteAs(editor, body('editor')))).toBe(200);
    expect(await status(createInviteAs(viewer, body('viewer')))).toBe(403);
    expect(await status(createInviteAs(outsider, body('viewer')))).toBe(404);
    expect(await status(createInviteAs(admin, body('editor')))).toBe(200);

    t.s.deps.settings.patch({ limits: { editorsCanInvite: false } }, 0);
    try {
      expect(await status(createInviteAs(editor, body('viewer')))).toBe(403);
      expect(await status(createInviteAs(owner, body('viewer')))).toBe(200);
    } finally {
      t.s.deps.settings.patch({ limits: { editorsCanInvite: true } }, 0);
    }
  });

  test('a project invite cannot grant more than the inviter has; owner is never grantable', async () => {
    const res = await owner.fetch('/api/invites', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'project', targetId: project.id, role: 'owner', expiresInHours: 1, maxUses: null }),
    });
    expect(res.status).toBe(422);
    const commenter = await t.s.createUser();
    t.s.addProjectMember(project.id, commenter, 'editor');
    t.s.deps.db.run(`UPDATE project_members SET role = 'commenter' WHERE project_id = ? AND user_id = ?`, project.id, commenter.id);
    t.s.deps.access.invalidate({ projectId: project.id });
    expect(await status(createInviteAs(commenter, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null }))).toBe(403);
  });

  test('lifetime above limits.inviteMaxHours → 422; kind/target/role mismatches → 422', async () => {
    const max = t.s.deps.settings.get().limits.inviteMaxHours;
    const e = await errorOf(await admin.fetch('/api/invites', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'site', role: 'member', expiresInHours: max + 1, maxUses: null }),
    }));
    expect(e).toMatchObject({ status: 422, details: [{ path: ['expiresInHours'] }] });
    for (const bad of [
      { kind: 'site', targetId: 1, role: 'member', expiresInHours: 1, maxUses: null },
      { kind: 'channel', role: 'member', expiresInHours: 1, maxUses: null },
      { kind: 'channel', targetId: 1, role: 'editor', expiresInHours: 1, maxUses: null },
      { kind: 'site', role: 'member', expiresInHours: 1, maxUses: 0 },
    ]) {
      const r = await admin.fetch('/api/invites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bad) });
      expect(r.status, JSON.stringify(bad)).toBe(422);
    }
  });

  test('at the collaborator limit no new project link (403 limit_reached)', async () => {
    const p2 = await t.s.createProject(owner, { name: 'limited' });
    t.s.addProjectMember(p2.id, editor, 'editor');
    t.s.deps.settings.patch({ limits: { maxCollaboratorsPerProject: 1 } }, 0);
    try {
      await expect(createInviteAs(owner, { kind: 'project', targetId: p2.id, role: 'viewer', expiresInHours: 1, maxUses: null }))
        .rejects.toMatchObject({ code: 'limit_reached' });
    } finally {
      t.s.deps.settings.patch({ limits: { maxCollaboratorsPerProject: 0 } }, 0);
    }
  });

  test('archived project: no new links (invite.create), but the owner still lists them', async () => {
    const p3 = await t.s.createProject(owner, { name: 'archived' });
    await createInviteAs(owner, { kind: 'project', targetId: p3.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    t.s.deps.db.run(`UPDATE projects SET archived_at = ? WHERE id = ?`, Date.now(), p3.id);
    t.s.deps.access.invalidate({ projectId: p3.id });
    expect(await status(createInviteAs(owner, { kind: 'project', targetId: p3.id, role: 'viewer', expiresInHours: 1, maxUses: null }))).toBe(403);
    const { invites } = await owner.api('GET /api/invites', {}, { kind: 'project', targetId: p3.id });
    expect(invites).toHaveLength(1);
  });
});

describe('GET /api/invites and DELETE /api/invites/:id', () => {
  test('lists the target’s usable invites without URLs; revoked, expired and used-up ones are left out', async () => {
    const p = await t.s.createProject(owner, { name: 'listing' });
    const a = await createInviteAs(owner, { kind: 'project', targetId: p.id, role: 'editor', expiresInHours: 168, maxUses: null, note: '给王五的' });
    const b = await createInviteAs(owner, { kind: 'project', targetId: p.id, role: 'viewer', expiresInHours: 720, maxUses: 5 });
    const c = await createInviteAs(owner, { kind: 'project', targetId: p.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    const d = await createInviteAs(owner, { kind: 'project', targetId: p.id, role: 'viewer', expiresInHours: 1, maxUses: 1 });
    t.s.deps.db.run(`UPDATE invites SET expires_at = 1 WHERE id = ?`, c.invite.id);
    t.s.deps.db.run(`UPDATE invites SET use_count = 1 WHERE id = ?`, d.invite.id);
    const res = await owner.fetch(`/api/invites?kind=project&targetId=${p.id}`);
    const text = await res.text();
    expect(text).not.toContain(a.token);
    const { invites } = JSON.parse(text) as Api['GET /api/invites']['res'];
    expect(invites.map(i => i.id)).toEqual([b.invite.id, a.invite.id]);
    expect(invites[1]).toMatchObject({
      kind: 'project', targetId: p.id, targetName: 'listing', role: 'editor', maxUses: null, useCount: 0, createdBy: owner.id,
      revoked: false, note: '给王五的',
    });
    await owner.api('DELETE /api/invites/:inviteId', { inviteId: a.invite.id }, {});
    expect((await owner.api('GET /api/invites', {}, { kind: 'project', targetId: p.id })).invites.map(i => i.id)).toEqual([b.invite.id]);
    expect(t.s.deps.db.get<{ action: string }>(`SELECT action FROM audit_log WHERE target = ? ORDER BY id DESC`, `invite:${a.invite.id}`)?.action)
      .toBe('invite.revoke');
  });

  test('listing needs the same rights as creating; kind and targetId must agree', async () => {
    expect(await status(owner.api('GET /api/invites', {}, { kind: 'site' }))).toBe(403);
    expect(await status(admin.api('GET /api/invites', {}, { kind: 'site' }))).toBe(200);
    expect(await status(viewer.api('GET /api/invites', {}, { kind: 'project', targetId: project.id }))).toBe(403);
    expect(await status(outsider.api('GET /api/invites', {}, { kind: 'project', targetId: project.id }))).toBe(404);
    expect(await status(admin.api('GET /api/invites', {}, { kind: 'project' }))).toBe(422);
  });

  test('revoke: the creator, the project owner and admins may; other members 403, outsiders 404', async () => {
    const byEditor = await createInviteAs(editor, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    const byEditor2 = await createInviteAs(editor, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    const byOwner = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    expect(await status(viewer.api('DELETE /api/invites/:inviteId', { inviteId: byEditor.invite.id }, {}))).toBe(403);
    expect(await status(outsider.api('DELETE /api/invites/:inviteId', { inviteId: byEditor.invite.id }, {}))).toBe(404);
    expect(await status(editor.api('DELETE /api/invites/:inviteId', { inviteId: byOwner.invite.id }, {}))).toBe(403);
    expect(await status(editor.api('DELETE /api/invites/:inviteId', { inviteId: byEditor.invite.id }, {}))).toBe(200);
    expect(await status(owner.api('DELETE /api/invites/:inviteId', { inviteId: byEditor2.invite.id }, {}))).toBe(200);
    expect(await status(admin.api('DELETE /api/invites/:inviteId', { inviteId: byOwner.invite.id }, {}))).toBe(200);
    // Idempotent; unknown id 404.
    expect(await status(admin.api('DELETE /api/invites/:inviteId', { inviteId: byOwner.invite.id }, {}))).toBe(200);
    expect(await status(admin.api('DELETE /api/invites/:inviteId', { inviteId: 999_999 }, {}))).toBe(404);
  });
});

describe('GET /api/invites/lookup/:token', () => {
  test('a valid project invite: inviter, paper, channel, explicit member count, role, expiry, uses', async () => {
    const inv = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'editor', expiresInHours: 168, maxUses: 5 });
    const l = await lookup(inv.token);
    const members = t.s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM project_members WHERE project_id = ?`, project.id)!.n;
    expect(members).toBeGreaterThanOrEqual(3);
    expect(l).toEqual({
      valid: true, kind: 'project', targetName: '主稿 v3', channelName: 'acl-2027', memberCount: members, role: 'editor',
      inviterId: owner.id, inviterName: '张老师', expiresAt: inv.invite.expiresAt, maxUses: 5, useCount: 0, loggedIn: false, myCurrentRole: null,
      targetId: project.id,                                   // links "打开论文" for members
      suggestedColorIndex: defaultColorIndex(t.s.deps.db),    // what registering without a choice would get
    });
    // Signed in: loggedIn, and the current role when already a member.
    expect(await lookup(inv.token, outsider)).toMatchObject({ loggedIn: true, myCurrentRole: null });
    expect(await lookup(inv.token, viewer)).toMatchObject({ loggedIn: true, myCurrentRole: 'viewer' });
  });

  test('channel and site invites', async () => {
    const chAdmin = await t.s.createUser({ displayName: 'ChAdmin' });
    const ch = await t.s.createChannel(chAdmin, { name: 'reading-group' });
    const inv = await createInviteAs(chAdmin, { kind: 'channel', targetId: ch.id, role: 'member', expiresInHours: 1, maxUses: null });
    expect(await lookup(inv.token)).toMatchObject({ valid: true, kind: 'channel', targetName: 'reading-group', channelName: null, memberCount: 1, targetId: ch.id });
    expect(await lookup(inv.token, chAdmin)).toMatchObject({ myCurrentRole: 'admin' });
    const site = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
    const sl = await lookup(site.token, owner);
    expect(sl).toMatchObject({ valid: true, kind: 'site', targetName: null, myCurrentRole: 'member' });
    expect(sl.memberCount).toBeGreaterThan(0);
  });

  test('invalid invites disclose only the inviter’s name; an unknown token says unknown', async () => {
    const inv = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    await owner.api('DELETE /api/invites/:inviteId', { inviteId: inv.invite.id }, {});
    expect(await lookup(inv.token)).toEqual({
      valid: false, reason: 'revoked', kind: 'project', targetName: null, channelName: null, memberCount: null, role: '',
      inviterId: 0, inviterName: '张老师', expiresAt: 0, maxUses: null, useCount: 0, loggedIn: false, myCurrentRole: null, targetId: null,
      suggestedColorIndex: null,
    });
    const exp = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    t.s.deps.db.run(`UPDATE invites SET expires_at = 1 WHERE id = ?`, exp.invite.id);
    expect(await lookup(exp.token)).toMatchObject({ valid: false, reason: 'expired', targetName: null });
    const used = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: 1 });
    t.s.deps.db.run(`UPDATE invites SET use_count = 1 WHERE id = ?`, used.invite.id);
    expect(await lookup(used.token)).toMatchObject({ valid: false, reason: 'used_up', memberCount: null });
    expect(await lookup('Z'.repeat(43))).toMatchObject({ valid: false, reason: 'unknown', inviterName: '' });
    // Malformed tokens never reach the database.
    expect((await anonFetch(t.s, '/api/invites/lookup/not%20a%20token')).status).toBe(404);
  });

  test('the suggested colour is the least used one: the colour a registration without a choice gets (DESIGN §2.1)', async () => {
    const db = t.s.deps.db;
    const before = db.all<{ id: number; color_index: number }>(`SELECT id, color_index FROM users`);
    try {
      // Everybody on colour 0 except one user on 1: the least used, lowest index, is 2.
      db.run(`UPDATE users SET color_index = 0`);
      db.run(`UPDATE users SET color_index = 1 WHERE id = ?`, owner.id);
      const inv = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
      expect(await lookup(inv.token)).toMatchObject({ valid: true, targetId: null, suggestedColorIndex: 2 });
      const res = await postJson(t.s, '/api/auth/register',
        { inviteToken: inv.token, username: 'colour-check', displayName: 'Colour', password: VALID_PASSWORD });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Api['POST /api/auth/register']['res']).user.colorIndex).toBe(2);
    } finally {
      for (const r of before) db.run(`UPDATE users SET color_index = ? WHERE id = ?`, r.color_index, r.id);
    }
  });

  test('an invite to a deleted project counts as revoked', async () => {
    const p = await t.s.createProject(owner, { name: 'doomed' });
    const inv = await createInviteAs(owner, { kind: 'project', targetId: p.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    t.s.deps.db.run(`UPDATE projects SET deleted_at = ? WHERE id = ?`, Date.now(), p.id);
    t.s.deps.access.invalidate({ projectId: p.id });
    expect(await lookup(inv.token)).toMatchObject({ valid: false, reason: 'revoked' });
    await expect(outsider.api('POST /api/invites/accept/:token', { token: inv.token }, {})).rejects.toMatchObject({ code: 'gone' });
  });
});

describe('POST /api/invites/accept/:token', () => {
  test('grants the role, counts one use, and is idempotent for the same user', async () => {
    const inv = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'editor', expiresInHours: 1, maxUses: 2 });
    const joiner = await t.s.createUser();
    const before = t.fakes.projects.addMemberCalls.length;
    expect(await joiner.api('POST /api/invites/accept/:token', { token: inv.token }, {})).toEqual({ redirect: `/p/${project.id}` });
    expect(await joiner.api('POST /api/invites/accept/:token', { token: inv.token }, {})).toEqual({ redirect: `/p/${project.id}` });
    expect(t.s.deps.db.get<{ use_count: number }>(`SELECT use_count FROM invites WHERE id = ?`, inv.invite.id)!.use_count).toBe(1);
    expect(t.fakes.projects.addMemberCalls.slice(before).every(c => c.userId === joiner.id && c.role === 'editor')).toBe(true);
    expect(t.s.deps.db.get<{ action: string }>(`SELECT action FROM audit_log WHERE target = ?`, `invite:${inv.invite.id}`)).toBeDefined();
  });

  test('never downgrades: an admin accepting a member site invite stays admin; a guest is promoted', async () => {
    const site = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: null });
    const otherAdmin = await t.s.createUser({ siteRole: 'admin' });
    await otherAdmin.api('POST /api/invites/accept/:token', { token: site.token }, {});
    expect(t.s.deps.db.get<{ r: string }>(`SELECT site_role AS r FROM users WHERE id = ?`, otherAdmin.id)!.r).toBe('admin');

    const guest = await t.s.createUser({ siteRole: 'guest' });
    expect((await guest.api('GET /api/auth/me', {})).user.siteRole).toBe('guest');
    expect(await guest.api('POST /api/invites/accept/:token', { token: site.token }, {})).toEqual({ redirect: '/' });
    // The cached session reflects the new role at once (route() checks it from the session).
    expect((await guest.api('GET /api/auth/me', {})).user.siteRole).toBe('member');
    expect(t.fakes.collab.disconnectedUsers).toContainEqual({ projectId: null, userId: guest.id });
  });

  test('a project invite does not add the user to the project’s channel; member_joined only on the first join', async () => {
    t.fakes.projects.add({ id: project.id, name: project.name, channelId: project.channelId }, { topicId: project.topicId });
    const inv = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    const guest = await t.s.createUser({ siteRole: 'guest' });
    const before = t.fakes.channels.calls.length;
    await guest.api('POST /api/invites/accept/:token', { token: inv.token }, {});
    // Viewer (already an explicit member) accepting does not announce anything.
    await viewer.api('POST /api/invites/accept/:token', { token: inv.token }, {});
    const calls = t.fakes.channels.calls.slice(before);
    expect(calls.filter(c => c.method === 'addMember')).toEqual([]);
    expect(calls.filter(c => c.method === 'postSystem').map(c => (c.args[1] as { userId: number }).userId)).toEqual([guest.id]);
  });

  test('410 with the reason for expired, revoked and used-up links; 404 for unknown tokens; 401 when signed out', async () => {
    const used = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: 1 });
    const first = await t.s.createUser();
    await first.api('POST /api/invites/accept/:token', { token: used.token }, {});
    const second = await t.s.createUser();
    await expect(second.api('POST /api/invites/accept/:token', { token: used.token }, {}))
      .rejects.toMatchObject({ code: 'gone', details: { reason: 'used_up' } });
    // The user who already used it may accept again (idempotent) while the link is still alive…
    expect(await status(first.api('POST /api/invites/accept/:token', { token: used.token }, {}))).toBe(200);
    // …but not once it is revoked.
    await owner.api('DELETE /api/invites/:inviteId', { inviteId: used.invite.id }, {});
    await expect(first.api('POST /api/invites/accept/:token', { token: used.token }, {}))
      .rejects.toMatchObject({ code: 'gone', details: { reason: 'revoked' } });

    const exp = await createInviteAs(owner, { kind: 'project', targetId: project.id, role: 'viewer', expiresInHours: 1, maxUses: null });
    t.s.deps.db.run(`UPDATE invites SET expires_at = 1 WHERE id = ?`, exp.invite.id);
    await expect(second.api('POST /api/invites/accept/:token', { token: exp.token }, {}))
      .rejects.toMatchObject({ code: 'gone', details: { reason: 'expired' } });
    expect(await status(second.api('POST /api/invites/accept/:token', { token: 'Q'.repeat(43) }, {}))).toBe(404);
    expect((await anonFetch(t.s, `/api/invites/accept/${exp.token}`, { method: 'POST' })).status).toBe(401);
  });
});
