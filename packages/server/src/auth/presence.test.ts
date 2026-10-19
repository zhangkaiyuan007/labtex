// Who is online and who sees whom (§4.3 guest, §4.4 #12, §5.6 user.presence).

import './test-isolation.ts';
import type { ServerEvent } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createInviteAs, postJson, startAuthTestServer, VALID_PASSWORD, type AuthTestServer } from './test-helpers.ts';

let t: AuthTestServer;

beforeAll(async () => {
  t = await startAuthTestServer({ hub: { presenceGraceMs: 100 } });
});
afterAll(async () => {
  await t?.close();
});

type Presence = Extract<ServerEvent, { type: 'user.presence' }>;
type Upsert = Extract<ServerEvent, { type: 'user.upsert' }>;

describe('user.presence and last_seen_at', () => {
  test('first stream → online for the others; last stream closed (after the grace period) → offline, last_seen_at written', async () => {
    const watcher = await t.s.createUser();
    const ws = await t.s.events(watcher);
    await ws.next('hello');
    const u = await t.s.createUser({ displayName: 'Comes and goes' });

    const before = Date.now();
    const us = await t.s.events(u);
    let on: Presence;
    do on = await ws.next('user.presence'); while (on.userId !== u.id);
    expect(on).toMatchObject({ userId: u.id, online: true });
    expect(on.lastSeenAt).toBeGreaterThanOrEqual(before);
    expect((await watcher.api('GET /api/users', {})).users.find(x => x.id === u.id)?.online).toBe(true);

    us.close();
    let off: Presence;
    do off = await ws.next('user.presence', 3000); while (off.userId !== u.id);
    expect(off.online).toBe(false);
    const row = t.s.deps.db.get<{ last_seen_at: number }>(`SELECT last_seen_at FROM users WHERE id = ?`, u.id)!;
    expect(row.last_seen_at).toBe(off.lastSeenAt);
    expect((await watcher.api('GET /api/users', {})).users.find(x => x.id === u.id)).toMatchObject({ online: false, lastSeenAt: off.lastSeenAt });
    ws.close();
  });
});

describe('guests see only the people they work with', () => {
  test('GET /api/users and user.presence for a project guest', async () => {
    const owner = await t.s.createUser({ displayName: 'Owner' });
    const channelMate = await t.s.createUser({ displayName: 'Channel mate' });
    const stranger = await t.s.createUser({ displayName: 'Stranger' });
    const siteAdmin = await t.s.createUser({ displayName: 'Admin', siteRole: 'admin' });
    const channel = await t.s.createChannel(owner, { visibility: 'private' });
    t.s.addChannelMember(channel.id, channelMate);
    const project = await t.s.createProject(owner, { channelId: channel.id });
    const guest = await t.s.createUser({ siteRole: 'guest', displayName: 'Guest' });
    t.s.addProjectMember(project.id, guest, 'viewer');
    const otherGuest = await t.s.createUser({ siteRole: 'guest' });

    const ids = new Set((await guest.api('GET /api/users', {})).users.map(u => u.id));
    // Owner (explicit), the channel mate (derives a role on the paper), site admins, and the guest themselves.
    for (const u of [owner, channelMate, siteAdmin, guest]) expect(ids.has(u.id), u.username).toBe(true);
    expect(ids.has(stranger.id)).toBe(false);
    expect(ids.has(otherGuest.id)).toBe(false);
    // Members see everyone, guests included.
    const all = new Set((await stranger.api('GET /api/users', {})).users.map(u => u.id));
    expect(all.has(guest.id) && all.has(otherGuest.id) && all.has(owner.id)).toBe(true);

    // A member hears the guest come online ('all' leaves guests out as recipients, not as subjects).
    const ss = await t.s.events(stranger);
    await ss.next('hello');
    const gs = await t.s.events(guest);
    await gs.next('hello');
    let p: Presence;
    do p = await ss.next('user.presence'); while (p.userId !== guest.id);
    expect(p.online).toBe(true);

    // Then someone unrelated and then the owner come online: the guest hears only the owner. Events arrive in
    // publication order, so once the owner's is in, an unrelated one would already have been delivered.
    const stranger2 = await t.s.createUser();
    const xs = await t.s.events(stranger2);
    await xs.next('hello');
    const os = await t.s.events(owner);
    await os.next('hello');
    do p = await gs.next('user.presence'); while (p.userId !== owner.id);
    const heard = gs.frames.filter(f => f.event === 'user.presence').map(f => (JSON.parse(f.data) as Presence).userId);
    expect(heard).not.toContain(stranger2.id);
    for (const s of [gs, ss, xs, os]) s.close();
  });

  test('a channel guest sees the channel’s members', async () => {
    const chAdmin = await t.s.createUser();
    const member = await t.s.createUser();
    const outsider = await t.s.createUser();
    const ch = await t.s.createChannel(chAdmin);
    t.s.addChannelMember(ch.id, member);
    const guest = await t.s.createUser({ siteRole: 'guest' });
    t.s.addChannelMember(ch.id, guest);
    const ids = new Set((await guest.api('GET /api/users', {})).users.map(u => u.id));
    expect(ids.has(chAdmin.id) && ids.has(member.id) && ids.has(guest.id)).toBe(true);
    expect(ids.has(outsider.id)).toBe(false);
  });
});

describe('user.upsert (final review: a rename or a new account reaches open tabs without a resync)', () => {
  test('registration, PATCH /api/me (name, colour), admin role change and disabling; guests only for people they see', async () => {
    const admin = await t.s.createUser({ siteRole: 'admin' });
    const watcher = await t.s.createUser();
    const guest = await t.s.createUser({ siteRole: 'guest' });
    const ws = await t.s.events(watcher);
    await ws.next('hello');
    const gs = await t.s.events(guest);
    await gs.next('hello');
    const next = async (id: number) => {
      let ev: Upsert;
      do ev = await ws.next('user.upsert'); while (ev.user.id !== id);
      return ev.user;
    };

    const inv = await createInviteAs(admin, { kind: 'site', role: 'member', expiresInHours: 1, maxUses: 1 });
    const res = await postJson(t.s, '/api/auth/register', { inviteToken: inv.token, username: 'newcomer', displayName: '新同学', password: VALID_PASSWORD });
    expect(res.status).toBe(200);
    const created = await next((await res.json() as { user: { id: number } }).user.id);
    expect(created).toMatchObject({ username: 'newcomer', displayName: '新同学', siteRole: 'member', disabled: false });

    const u = await t.s.createUser({ displayName: 'Before', colorIndex: 1 });
    await u.api('PATCH /api/me', {}, { displayName: '改名了', colorIndex: 5 });
    expect(await next(u.id)).toMatchObject({ displayName: '改名了', colorIndex: 5 });
    // Only preferences: nothing others see changed, nothing is sent (the role change below comes first).
    await u.api('PATCH /api/me', {}, { editorPrefs: { fontSize: 18 } });
    await admin.api('PATCH /api/admin/users/:userId', { userId: u.id }, { siteRole: 'admin' });
    expect(await next(u.id)).toMatchObject({ siteRole: 'admin' });
    await admin.api('PATCH /api/admin/users/:userId', { userId: u.id }, { disabled: true });
    expect(await next(u.id)).toMatchObject({ disabled: true });

    // The guest works with nobody here: none of these reached them (events arrive in order, so the
    // watcher's last one being in means the guest's would be too).
    expect(gs.frames.filter(f => f.event === 'user.upsert')).toEqual([]);
    ws.close();
    gs.close();
  });
});
