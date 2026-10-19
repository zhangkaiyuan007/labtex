// Channels, membership and read state (ARCH §4.4 #25–#33, #39; §11 WP2 acceptance).

import { HttpError } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { insertTopic } from '../testing/factories.ts';
import type { TestServer } from '../testing/server.ts';
import { say, startChannelServer, type ChannelHarness } from './test-helpers.ts';

let h: ChannelHarness;
let s: TestServer;

async function boot(settings?: Parameters<typeof startChannelServer>[0]) {
  h = await startChannelServer(settings);
  s = h.s;
}

afterEach(async () => {
  await s?.close();
});

async function rejects(p: Promise<unknown>, code: string): Promise<HttpError> {
  const err = await p.then(() => null, e => e as unknown);
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).code).toBe(code);
  return err as HttpError;
}

describe('creating channels', () => {
  test('creator becomes admin, "一般" exists, slug conflicts are 409, guests and (when disabled) members are refused', async () => {
    await boot();
    const alice = await s.createUser();
    const { channel } = await alice.api('POST /api/channels', {}, { name: 'ACL 2027', slug: 'acl-2027', visibility: 'public' });
    expect(channel).toMatchObject({ slug: 'acl-2027', name: 'ACL 2027', myRole: 'admin', notify: 'mentions', memberCount: 1, archived: false });
    expect(channel.generalTopicId).toBeGreaterThan(0);
    const general = s.deps.db.get<{ kind: string; title: string }>(`SELECT kind, title FROM topics WHERE id = ?`, channel.generalTopicId);
    expect(general).toEqual({ kind: 'general', title: '一般' });

    await rejects(alice.api('POST /api/channels', {}, { name: 'x', slug: 'acl-2027', visibility: 'private' }), 'conflict');
    const guest = await s.createUser({ siteRole: 'guest' });
    await rejects(guest.api('POST /api/channels', {}, { name: 'x', slug: 'guest-x', visibility: 'public' }), 'forbidden');

    s.deps.settings.patch({ limits: { membersCanCreateChannels: false } }, 0);
    await rejects(alice.api('POST /api/channels', {}, { name: 'y', slug: 'member-y', visibility: 'public' }), 'forbidden');
    const admin = await s.createUser({ siteRole: 'admin' });
    await admin.api('POST /api/channels', {}, { name: 'z', slug: 'admin-z', visibility: 'public' });
  });

  test('channel.upsert reaches readers of the new public channel', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const ev = await s.events(bob);
    await ev.next('hello');
    const { channel } = await alice.api('POST /api/channels', {}, { name: 'news', slug: 'news', visibility: 'public' });
    const up = await ev.next('channel.upsert');
    expect(up.channel).toMatchObject({ id: channel.id, slug: 'news', memberCount: 1 });
    expect(up.channel).not.toHaveProperty('myRole');
  });
});

describe('GET /api/channels', () => {
  test('non-guests see public channels and their own; guests only theirs; private channels are hidden', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const guest = await s.createUser({ siteRole: 'guest' });
    const pub = await s.createChannel(alice, { visibility: 'public' });
    const priv = await s.createChannel(alice, { visibility: 'private' });
    const ids = async (u: typeof bob) => (await u.api('GET /api/channels', {})).channels.map(c => c.id);
    expect(await ids(alice)).toEqual(expect.arrayContaining([pub.id, priv.id]));
    expect(await ids(bob)).toEqual([pub.id]);
    expect(await ids(guest)).toEqual([]);
    s.addChannelMember(priv.id, guest);
    expect(await ids(guest)).toEqual([priv.id]);
    const bobView = (await bob.api('GET /api/channels', {})).channels[0]!;
    expect(bobView).toMatchObject({ myRole: null, notify: null, unread: 0, mentions: 0 });
  });

  test('private channel: a non-member gets 404 on every channel route', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const priv = await s.createChannel(alice, { visibility: 'private' });
    await rejects(bob.api('GET /api/channels/:channelId/topics', { channelId: priv.id }, {}), 'not_found');
    await rejects(bob.api('GET /api/channels/:channelId/messages', { channelId: priv.id }, {}), 'not_found');
    await rejects(bob.api('POST /api/channels/:channelId/join', { channelId: priv.id }), 'not_found');
    await rejects(bob.api('GET /api/topics/:topicId/messages', { topicId: priv.generalTopicId }, {}), 'not_found');
  });

  test('order: position first, then the latest activity; recentTopics are the 3 most recently active', async () => {
    await boot();
    const alice = await s.createUser();
    const a = await s.createChannel(alice);
    const b = await s.createChannel(alice);
    const c = await s.createChannel(alice);
    s.deps.db.run(`UPDATE channels SET position = 1 WHERE id = ?`, a.id);
    await say(alice, c.generalTopicId, 'later');
    const topics = [1, 2, 3, 4].map(i => insertTopic(s.deps.db, b.id, alice.id, { title: `t${i}` }));
    for (const t of topics) await say(alice, t, 'x');
    const list = (await alice.api('GET /api/channels', {})).channels;
    expect(list.map(x => x.id)).toEqual([b.id, c.id, a.id]);
    expect(list[0]!.recentTopics.map(t => t.title)).toEqual(['t4', 't3', 't2']);
  });
});

describe('membership', () => {
  test('a public channel must be joined before posting; joining posts member_joined in "一般"', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const pub = await s.createChannel(alice, { visibility: 'public' });
    // Readable without joining, but not writable (§4.3: no implicit join).
    await bob.api('GET /api/topics/:topicId/messages', { topicId: pub.generalTopicId }, {});
    await rejects(say(bob, pub.generalTopicId, 'hi'), 'forbidden');

    const { channel } = await bob.api('POST /api/channels/:channelId/join', { channelId: pub.id });
    expect(channel).toMatchObject({ myRole: 'member', memberCount: 2 });
    const { messages } = await bob.api('GET /api/topics/:topicId/messages', { topicId: pub.generalTopicId }, {});
    expect(messages.at(-1)!.system).toEqual({ type: 'member_joined', userId: bob.id, projectId: null, role: 'member', via: 'self' });
    await say(bob, pub.generalTopicId, 'hi');
    // Already a member: joining again is not an action the matrix offers (§4.3 "—").
    await rejects(bob.api('POST /api/channels/:channelId/join', { channelId: pub.id }), 'forbidden');
  });

  test('guests cannot join a public channel; archived channels cannot be joined', async () => {
    await boot();
    const alice = await s.createUser();
    const guest = await s.createUser({ siteRole: 'guest' });
    const pub = await s.createChannel(alice);
    await rejects(guest.api('POST /api/channels/:channelId/join', { channelId: pub.id }), 'not_found');
    await alice.api('PATCH /api/channels/:channelId', { channelId: pub.id }, { archived: true });
    const bob = await s.createUser();
    await rejects(bob.api('POST /api/channels/:channelId/join', { channelId: pub.id }), 'conflict');
  });

  test('leave: members only, never the last admin; a private channel then disappears for the leaver', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const priv = await s.createChannel(alice, { visibility: 'private' });
    s.addChannelMember(priv.id, bob);
    await rejects(alice.api('POST /api/channels/:channelId/leave', { channelId: priv.id }), 'conflict');
    const ev = await s.events(bob);
    await ev.next('hello');
    await bob.api('POST /api/channels/:channelId/leave', { channelId: priv.id });
    expect(await ev.next('channel.member')).toMatchObject({ channelId: priv.id, userId: bob.id, role: null });
    expect(await ev.next('channel.removed')).toEqual({ type: 'channel.removed', channelId: priv.id, reason: 'access_revoked' });
    await rejects(bob.api('GET /api/channels/:channelId/topics', { channelId: priv.id }, {}), 'not_found');

    const pub = await s.createChannel(alice);
    await rejects(bob.api('POST /api/channels/:channelId/leave', { channelId: pub.id }), 'forbidden');
  });

  test('members: admins add and promote; only upgrade through ChannelService.addMember; self-removal; last admin kept', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const carol = await s.createUser();
    const ch = await s.createChannel(alice, { visibility: 'private' });
    const { member } = await alice.api('PUT /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: bob.id }, { role: 'member' });
    expect(member).toMatchObject({ userId: bob.id, role: 'member' });
    const lines = (await alice.api('GET /api/topics/:topicId/messages', { topicId: ch.generalTopicId }, {})).messages;
    expect(lines.at(-1)!.system).toMatchObject({ type: 'member_joined', userId: bob.id, via: 'added' });
    await rejects(bob.api('PUT /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: carol.id }, { role: 'member' }), 'forbidden');
    await rejects(alice.api('PUT /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: 999_999 }, { role: 'member' }), 'not_found');

    // The last admin cannot be demoted.
    await rejects(alice.api('PUT /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: alice.id }, { role: 'member' }), 'conflict');

    s.deps.channels.addMember(ch.id, bob.id, 'admin', alice.id);
    s.deps.channels.addMember(ch.id, bob.id, 'member', alice.id);            // never a downgrade
    const roles = (await alice.api('GET /api/channels/:channelId/members', { channelId: ch.id })).members;
    expect(roles.find(m => m.userId === bob.id)!.role).toBe('admin');

    await alice.api('PUT /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: carol.id }, { role: 'member' });
    await rejects(carol.api('DELETE /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: bob.id }), 'forbidden');
    await carol.api('DELETE /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: carol.id });
    await bob.api('DELETE /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: alice.id });
    await rejects(bob.api('DELETE /api/channels/:channelId/members/:userId', { channelId: ch.id, userId: bob.id }), 'conflict');
  });

  test('leaving disconnects collab sessions of the channel\'s papers (derived roles are gone)', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const ch = await s.createChannel(alice);
    s.addChannelMember(ch.id, bob);
    const p = await s.createProject(alice, { channelId: ch.id });
    await bob.api('POST /api/channels/:channelId/leave', { channelId: ch.id });
    expect(h.collab.disconnectedUsers).toContainEqual({ projectId: p.id, userId: bob.id });
  });

  test('notify level: members only', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const ch = await s.createChannel(alice);
    await alice.api('PATCH /api/channels/:channelId/notify', { channelId: ch.id }, { notify: 'all' });
    expect((await alice.api('GET /api/channels', {})).channels[0]!.notify).toBe('all');
    await rejects(bob.api('PATCH /api/channels/:channelId/notify', { channelId: ch.id }, { notify: 'all' }), 'forbidden');
  });

  test('turning a channel private revokes everyone outside it', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const ch = await s.createChannel(alice);
    const ev = await s.events(bob);
    await ev.next('hello');
    const { channel } = await alice.api('PATCH /api/channels/:channelId', { channelId: ch.id }, { visibility: 'private', name: 'secret' });
    expect(channel).toMatchObject({ visibility: 'private', name: 'secret' });
    expect(await ev.next('channel.removed')).toMatchObject({ channelId: ch.id, reason: 'access_revoked' });
    expect((await bob.api('GET /api/channels', {})).channels).toEqual([]);
  });
});

describe('unread and read marks', () => {
  test('unread excludes system lines and own messages, counts promoted quotes; mentions are counted', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser({ username: `bob${Date.now() % 100000}` });
    const ch = await s.createChannel(alice);
    s.addChannelMember(ch.id, bob);
    const t = ch.generalTopicId;
    await say(bob, t, 'mine');                       // posting marks the topic read up to here
    await say(alice, t, 'one');
    await say(alice, t, `two @${bob.username}`);
    s.deps.channels.postSystem(t, { type: 'topic_renamed', from: 'a', to: 'b', by: alice.id });

    // A promoted quote (from a comment thread) is a normal conversation message and counts (§3.4).
    const p = await s.createProject(alice, { channelId: ch.id, files: { 'main.tex': 'x' } });
    const threadId = s.deps.db.run(
      `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
       VALUES (?, ?, x'01', x'02', 'q', 1, 'main.tex', ?, ?, ?)`, p.id, p.files[0]!.id, alice.id, Date.now(), Date.now()).lastInsertRowid;
    s.deps.messages.insert({
      container: { kind: 'topic', topicId: t }, authorId: alice.id, kind: 'quote', body: 'see this', promotedThreadId: threadId,
      anchor: { projectId: p.id, fileId: p.files[0]!.id, pathHint: 'main.tex', lineHint: 1, lineEnd: 1, from: 'AQ==', to: 'Ag==', quotedText: 'q', section: null, sha: null },
    });

    const view = (await bob.api('GET /api/channels', {})).channels.find(c => c.id === ch.id)!;
    expect(view.unread).toBe(3);
    expect(view.mentions).toBe(1);
    const topic = (await bob.api('GET /api/channels/:channelId/topics', { channelId: ch.id }, {})).topics.find(x => x.id === t)!;
    expect(topic.unread).toBe(3);
  });

  test('messages from before joining are not unread; posting marks one\'s own topic read', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const ch = await s.createChannel(alice);
    await say(alice, ch.generalTopicId, 'old');
    await new Promise(r => setTimeout(r, 5));
    await bob.api('POST /api/channels/:channelId/join', { channelId: ch.id });
    expect((await bob.api('GET /api/channels', {})).channels[0]!.unread).toBe(0);
    await say(alice, ch.generalTopicId, 'new');
    expect((await bob.api('GET /api/channels', {})).channels[0]!.unread).toBe(1);
    await say(bob, ch.generalTopicId, 'reply');
    expect((await bob.api('GET /api/channels', {})).channels[0]!.unread).toBe(0);
  });

  test('read marks are monotonic and read.updated goes only to the reader (every session)', async () => {
    await boot();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const ch = await s.createChannel(alice);
    s.addChannelMember(ch.id, bob);
    const m1 = await say(alice, ch.generalTopicId, 'a');
    const m2 = await say(alice, ch.generalTopicId, 'b');
    const bob2 = s.newSession(bob);
    const evBob2 = await s.events(bob2);
    const evAlice = await s.events(alice);
    await evBob2.next('hello');
    await evAlice.next('hello');

    await bob.api('POST /api/topics/:topicId/read', { topicId: ch.generalTopicId }, { lastReadMessageId: m2.id });
    expect(await evBob2.next('read.updated')).toEqual({ type: 'read.updated', topicId: ch.generalTopicId, lastReadMessageId: m2.id });
    await bob.api('POST /api/topics/:topicId/read', { topicId: ch.generalTopicId }, { lastReadMessageId: m1.id });   // backwards: ignored
    expect((await bob.api('GET /api/channels', {})).channels[0]!.unread).toBe(0);
    // A mark beyond the topic's newest message is capped (ids are global).
    await bob.api('POST /api/topics/:topicId/read', { topicId: ch.generalTopicId }, { lastReadMessageId: 10_000_000 });
    const mark = s.deps.db.get<{ m: number }>(`SELECT last_read_message_id AS m FROM topic_reads WHERE user_id = ? AND topic_id = ?`, bob.id, ch.generalTopicId)!.m;
    expect(mark).toBe(m2.id);
    await expect(evAlice.next('read.updated', 300)).rejects.toThrow();
  });
});

test('private channel messages are never pushed to non-members (§9.5 #14)', async () => {
  await boot();
  const alice = await s.createUser();
  const bob = await s.createUser();
  const priv = await s.createChannel(alice, { visibility: 'private' });
  const pub = await s.createChannel(alice, { visibility: 'public' });
  const ev = await s.events(bob);
  await ev.next('hello');
  await say(alice, priv.generalTopicId, 'secret');
  await say(alice, pub.generalTopicId, 'public');
  const got = await ev.next('message.created');
  expect(got.message.body).toBe('public');
  expect(ev.frames.some(f => f.data.includes('secret'))).toBe(false);
});
