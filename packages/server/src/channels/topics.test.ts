// Topics (ARCH §4.4 #34–#36, #90–#92, #94; ChannelService paper-topic methods; §9.5 #18, #20).

import { HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { insertTopic } from '../testing/factories.ts';
import type { TestServer, TestUser } from '../testing/server.ts';
import { n, say, startChannelServer, type ChannelHarness } from './test-helpers.ts';

let h: ChannelHarness;
let s: TestServer;
let alice: TestUser;
let bob: TestUser;
let channel: T.Channel;

beforeEach(async () => {
  h = await startChannelServer();
  s = h.s;
  alice = await s.createUser();
  bob = await s.createUser();
  channel = await s.createChannel(alice);
  s.addChannelMember(channel.id, bob);
});

afterEach(async () => {
  await s.close();
});

async function rejects(p: Promise<unknown>, code: string): Promise<HttpError> {
  const err = await p.then(() => null, e => e as unknown);
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).code).toBe(code);
  return err as HttpError;
}

const topics = async (u: TestUser, includeClosed = false) =>
  (await u.api('GET /api/channels/:channelId/topics', { channelId: channel.id }, includeClosed ? { includeClosed: '1' } : {})).topics;

describe('creating and listing', () => {
  test('a new topic with its first message; the list puts "一般" first, then pinned, then activity', async () => {
    const { topic } = await bob.api('POST /api/channels/:channelId/topics', { channelId: channel.id },
      { title: '审稿意见回复', firstMessage: { body: 'R2 的第三条要补实验吗？', clientNonce: n() } });
    expect(topic).toMatchObject({ kind: 'discussion', title: '审稿意见回复', createdBy: bob.id, messageCount: 1, participantCount: 1,
      lastMessage: { authorId: bob.id, preview: 'R2 的第三条要补实验吗？' } });
    const quiet = await bob.api('POST /api/channels/:channelId/topics', { channelId: channel.id }, { title: 'quiet' });
    await alice.api('PATCH /api/topics/:topicId', { topicId: quiet.topic.id }, { pinned: true });
    const list = await topics(alice);
    expect(list.map(t => t.title)).toEqual(['一般', 'quiet', '审稿意见回复']);
    expect(list[1]!.pinned).toBe(true);
  });

  test('a failed first message leaves no topic behind', async () => {
    const before = (await topics(alice)).length;
    await rejects(bob.api('POST /api/channels/:channelId/topics', { channelId: channel.id },
      { title: 'x', firstMessage: { body: 'x', clientNonce: n(), attachmentIds: [999_999] } }), 'invalid');
    expect(await topics(alice)).toHaveLength(before);
  });

  test('a retried create (same first-message nonce) returns the first topic, also when the retries race', async () => {
    const body = { title: '审稿', firstMessage: { body: 'first', clientNonce: n() } };
    const first = await bob.api('POST /api/channels/:channelId/topics', { channelId: channel.id }, body);
    const again = await bob.api('POST /api/channels/:channelId/topics', { channelId: channel.id }, body);
    expect(again.topic.id).toBe(first.topic.id);

    // With a quote, postMessage awaits the snapshot after the topic row exists: both racers insert one.
    const p = await s.createProject(bob, { channelId: channel.id, files: { 'main.tex': 'x' } });
    const quote = {
      projectId: p.id, fileId: p.files[0]!.id, pathHint: 'main.tex', lineHint: 1, lineEnd: 1, from: 'AQID', to: 'BAUG',
      quotedText: 'x', section: null,
    };
    const raced = { title: '引用', firstMessage: { body: 'q', clientNonce: n(), quote } };
    // Hold both snapshots until the second racer has inserted its topic row too.
    const ensure = h.history.ensureSnapshot.bind(h.history);
    let release!: () => void;
    const bothIn = new Promise<void>(r => (release = r));
    let waiting = 0;
    h.history.ensureSnapshot = async id => {
      if (++waiting === 2) release();
      await bothIn;
      return ensure(id);
    };
    const [a, b] = await Promise.all([1, 2].map(() =>
      bob.api('POST /api/channels/:channelId/topics', { channelId: channel.id }, raced)));
    expect(waiting).toBe(2);
    expect(b!.topic.id).toBe(a!.topic.id);

    const rows = s.deps.db.all<{ title: string; message_count: number }>(
      `SELECT title, message_count FROM topics WHERE channel_id = ? AND kind = 'discussion' ORDER BY id`, channel.id);
    expect(rows).toEqual([{ title: '审稿', message_count: 1 }, { title: '引用', message_count: 1 }]);

    // The nonce of a message elsewhere is not a retry of this create.
    const other = await s.createChannel(bob);
    await rejects(bob.api('POST /api/channels/:channelId/topics', { channelId: other.id }, body), 'conflict');
  });

  test('closed topics are listed only on request; non-members of a public channel cannot create topics', async () => {
    const t = insertTopic(s.deps.db, channel.id, bob.id, { title: 'done' });
    await bob.api('PATCH /api/topics/:topicId', { topicId: t }, { closed: true });
    expect((await topics(alice)).map(x => x.id)).not.toContain(t);
    expect((await topics(alice, true)).find(x => x.id === t)!.closed).toBe(true);
    const outsider = await s.createUser();
    await rejects(outsider.api('POST /api/channels/:channelId/topics', { channelId: channel.id }, { title: 'x' }), 'forbidden');
  });
});

describe('PATCH /api/topics/:topicId', () => {
  test('rename, close, resolve leave system lines; members manage only their own topics', async () => {
    const t = insertTopic(s.deps.db, channel.id, bob.id, { title: 'old' });
    const mine = insertTopic(s.deps.db, channel.id, alice.id, { title: 'alice\'s' });
    await rejects(bob.api('PATCH /api/topics/:topicId', { topicId: mine }, { title: 'x' }), 'forbidden');
    const { topic } = await bob.api('PATCH /api/topics/:topicId', { topicId: t }, { title: 'new', resolved: true });
    expect(topic).toMatchObject({ title: 'new', resolved: true, closed: false });
    await bob.api('PATCH /api/topics/:topicId', { topicId: t }, { resolved: false, closed: true });
    const lines = (await bob.api('GET /api/topics/:topicId/messages', { topicId: t }, {})).messages.map(m => m.system);
    expect(lines).toEqual([
      { type: 'topic_renamed', from: 'old', to: 'new', by: bob.id },
      { type: 'topic_state', state: 'resolved', by: bob.id },
      { type: 'topic_state', state: 'closed', by: bob.id },
      { type: 'topic_state', state: 'unresolved', by: bob.id },
    ]);
    // System lines never count as unread.
    expect((await topics(alice, true)).find(x => x.id === t)!.unread).toBe(0);
  });

  test('"一般" cannot be renamed, closed or resolved; a paper topic\'s title follows the paper', async () => {
    await rejects(alice.api('PATCH /api/topics/:topicId', { topicId: channel.generalTopicId }, { title: 'x' }), 'conflict');
    await rejects(alice.api('PATCH /api/topics/:topicId', { topicId: channel.generalTopicId }, { closed: true }), 'conflict');
    await alice.api('PATCH /api/topics/:topicId', { topicId: channel.generalTopicId }, { pinned: true });
    const p = await s.createProject(alice, { channelId: channel.id, name: 'Paper' });
    await rejects(alice.api('PATCH /api/topics/:topicId', { topicId: p.topicId }, { title: 'other' }), 'conflict');
    s.deps.channels.renameProjectTopic(p.id, 'Paper v2');
    expect((await topics(alice)).find(t => t.id === p.topicId)!.title).toBe('Paper v2');
  });
});

describe('moving topics', () => {
  test('#90: the topic and its messages move; both channels get topic_moved; the "全部消息" timelines follow', async () => {
    const target = await s.createChannel(alice);
    s.addChannelMember(target.id, bob);
    const t = insertTopic(s.deps.db, channel.id, bob.id, { title: 'travels' });
    const m = await say(bob, t, 'payload');
    const ev = await s.events(alice);
    await ev.next('hello');
    const { topic } = await bob.api('POST /api/topics/:topicId/move', { topicId: t }, { channelId: target.id });
    expect(topic.channelId).toBe(target.id);
    expect(s.deps.db.get<{ c: number }>(`SELECT channel_id AS c FROM messages WHERE id = ?`, m.id)!.c).toBe(target.id);

    const inTarget = await alice.api('GET /api/channels/:channelId/messages', { channelId: target.id }, {});
    expect(inTarget.messages.map(x => x.id)).toContain(m.id);
    const inSource = await alice.api('GET /api/channels/:channelId/messages', { channelId: channel.id }, {});
    expect(inSource.messages.map(x => x.id)).not.toContain(m.id);
    const line = { type: 'topic_moved', topicId: t, fromChannelId: channel.id, toChannelId: target.id, by: bob.id };
    expect(inSource.messages.at(-1)!.system).toEqual(line);   // in the source's "一般"
    expect(inTarget.messages.at(-1)!.system).toEqual(line);   // in the moved topic

    let up = await ev.next('topic.upsert');
    while (up.topic.id !== t) up = await ev.next('topic.upsert');   // "一般" got a line first
    expect(up.topic).toMatchObject({ id: t, channelId: target.id });
  });

  test('#90 needs message.post in the target; "一般" and paper topics refuse to move', async () => {
    const priv = await s.createChannel(alice, { visibility: 'private' });
    const t = insertTopic(s.deps.db, channel.id, bob.id);
    await rejects(bob.api('POST /api/topics/:topicId/move', { topicId: t }, { channelId: priv.id }), 'not_found');
    const pub = await s.createChannel(alice);
    await rejects(bob.api('POST /api/topics/:topicId/move', { topicId: t }, { channelId: pub.id }), 'forbidden');
    await rejects(alice.api('POST /api/topics/:topicId/move', { topicId: channel.generalTopicId }, { channelId: pub.id }), 'conflict');
    const p = await s.createProject(alice, { channelId: channel.id });
    await rejects(alice.api('POST /api/topics/:topicId/move', { topicId: p.topicId }, { channelId: pub.id }), 'conflict');
  });

  test('moveProjectTopic (#52 through WP3): messages follow, two topic_moved lines, channel.upsert for both', async () => {
    const target = await s.createChannel(alice);
    const p = await s.createProject(alice, { channelId: channel.id });
    const m = await say(alice, p.topicId, 'paper talk');
    const ev = await s.events(alice);
    await ev.next('hello');
    // WP3 updates projects.channel_id in the same transaction; mimic it.
    s.deps.db.tx(() => {
      s.deps.db.run(`UPDATE projects SET channel_id = ? WHERE id = ?`, target.id, p.id);
      s.deps.channels.moveProjectTopic(p.id, target.id, alice.id);
    });
    expect(s.deps.db.get<{ c: number }>(`SELECT channel_id AS c FROM messages WHERE id = ?`, m.id)!.c).toBe(target.id);
    expect(s.deps.db.get<{ c: number }>(`SELECT channel_id AS c FROM topics WHERE id = ?`, p.topicId)!.c).toBe(target.id);
    const moved = s.deps.db.all<{ topic_id: number }>(
      `SELECT topic_id FROM messages WHERE kind = 'system' AND json_extract(system, '$.type') = 'topic_moved' ORDER BY id`);
    expect(moved.map(r => r.topic_id)).toEqual([channel.generalTopicId, p.topicId]);
    const ups: number[] = [];
    ups.push((await ev.next('channel.upsert')).channel.id, (await ev.next('channel.upsert')).channel.id);
    expect(ups.sort()).toEqual([channel.id, target.id].sort());
  });

  test('ensureProjectTopic creates once and returns the same id', () => {
    const pid = s.deps.db.run(
      `INSERT INTO projects(name, channel_id, created_by, created_at, updated_at, last_activity_at) VALUES ('P', ?, ?, 1, 1, 1)`,
      channel.id, alice.id).lastInsertRowid;
    const a = s.deps.channels.ensureProjectTopic(pid, channel.id, 'P', alice.id);
    const b = s.deps.channels.ensureProjectTopic(pid, channel.id, 'P', alice.id);
    expect(a).toBe(b);
    expect(s.deps.db.get(`SELECT kind, title, project_id FROM topics WHERE id = ?`, a)).toEqual({ kind: 'paper', title: 'P', project_id: pid });
    const long = s.deps.db.run(
      `INSERT INTO projects(name, channel_id, created_by, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, 1, 1, 1)`,
      'x'.repeat(200), channel.id, alice.id).lastInsertRowid;
    const lt = s.deps.channels.ensureProjectTopic(long, channel.id, 'x'.repeat(200), alice.id);
    expect(Array.from(s.deps.db.get<{ title: string }>(`SELECT title FROM topics WHERE id = ?`, lt)!.title)).toHaveLength(120);
  });
});

describe('pin and typing', () => {
  test('pin a message of the topic; other topics\' and system messages are refused', async () => {
    const m = await say(bob, channel.generalTopicId, '本周分工');
    const t = insertTopic(s.deps.db, channel.id, alice.id);
    const other = await say(bob, t, 'elsewhere');
    const { topic } = await alice.api('PUT /api/topics/:topicId/pin', { topicId: channel.generalTopicId }, { messageId: m.id });
    expect(topic.pinnedMessageId).toBe(m.id);
    await rejects(alice.api('PUT /api/topics/:topicId/pin', { topicId: channel.generalTopicId }, { messageId: other.id }), 'invalid');
    const cleared = await alice.api('PUT /api/topics/:topicId/pin', { topicId: channel.generalTopicId }, { messageId: null });
    expect(cleared.topic.pinnedMessageId).toBeNull();
  });

  test('typing reaches readers but not the typist; at most once per 3 s', async () => {
    const evAlice = await s.events(alice);
    const evBob = await s.events(bob);
    await evAlice.next('hello');
    await evBob.next('hello');
    await bob.api('POST /api/topics/:topicId/typing', { topicId: channel.generalTopicId });
    await bob.api('POST /api/topics/:topicId/typing', { topicId: channel.generalTopicId });
    expect(await evAlice.next('typing')).toEqual({ type: 'typing', topicId: channel.generalTopicId, userId: bob.id });
    await expect(evAlice.next('typing', 300)).rejects.toThrow();
    await expect(evBob.next('typing', 100)).rejects.toThrow();
    const outsider = await s.createUser();
    await rejects(outsider.api('POST /api/topics/:topicId/typing', { topicId: channel.generalTopicId }), 'forbidden');
  });
});

describe('GET /api/topics/recent', () => {
  test('member channels and invited papers, newest first; participants, participated, title search, cursor', async () => {
    const t1 = insertTopic(s.deps.db, channel.id, alice.id, { title: 'Mamba-3 讨论' });
    const t2 = insertTopic(s.deps.db, channel.id, alice.id, { title: 'ACL 主稿' });
    await say(bob, t1, 'a');
    await say(alice, t1, 'b');
    await say(alice, t2, 'c');
    const pub = await s.createChannel(alice);                       // bob is not a member
    const t3 = insertTopic(s.deps.db, pub.id, alice.id, { title: 'Mamba elsewhere' });
    await say(alice, t3, 'd');

    const { topics: list } = await bob.api('GET /api/topics/recent', {}, {});
    expect(list.map(t => t.id)).toEqual([t2, t1, channel.generalTopicId]);
    const row1 = list.find(t => t.id === t1)!;
    expect(row1.participantIds).toEqual([alice.id, bob.id]);
    expect(row1.participated).toBe(true);
    expect(list.find(t => t.id === t2)!.participated).toBe(false);

    // With q: every readable topic (⌘K), title substring.
    const found = (await bob.api('GET /api/topics/recent', {}, { q: 'Mamba' })).topics.map(t => t.id);
    expect(found.sort()).toEqual([t1, t3].sort());
    const page2 = (await bob.api('GET /api/topics/recent', {}, { before: list[0]!.lastMessageAt!, limit: 1 })).topics;
    expect(page2.map(t => t.id)).toEqual([t1]);
  });

  test('a guest invited to one paper reads and writes its topic and nothing else (§9.5 #20)', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, name: 'Paper' });
    const guest = await s.createUser({ siteRole: 'guest' });
    s.addProjectMember(p.id, guest, 'commenter');
    expect((await guest.api('GET /api/channels', {})).channels).toEqual([]);
    await say(guest, p.topicId, '审稿人意见');
    expect((await guest.api('GET /api/topics/:topicId/messages', { topicId: p.topicId }, {})).messages).toHaveLength(1);
    await rejects(guest.api('GET /api/topics/:topicId/messages', { topicId: channel.generalTopicId }, {}), 'not_found');
    expect((await guest.api('GET /api/topics/recent', {}, {})).topics.map(t => t.id)).toEqual([p.topicId]);

    // A viewer may read but not post.
    const viewer = await s.createUser({ siteRole: 'guest' });
    s.addProjectMember(p.id, viewer, 'viewer');
    await viewer.api('GET /api/topics/:topicId/messages', { topicId: p.topicId }, {});
    await rejects(say(viewer, p.topicId, 'x'), 'forbidden');
  });

  test('compileStatus of a paper topic is its latest full build', async () => {
    const p = await s.createProject(alice, { channelId: channel.id });
    const build = (id: string, stage: string, outcome: string) => s.deps.db.run(
      `INSERT INTO compiles(project_id, build_id, cache_key, stage, trigger, engine, compiler, main_path, format_state, outcome, has_pdf,
                            queued_at, started_at, finished_at) VALUES (?, ?, 'k', ?, 'manual', 'fake-1', 'pdflatex', 'main.tex', 'disabled', ?, 1, 1, 1, 1)`,
      p.id, id, stage, outcome);
    build('aaaaaaaa-0001', 'full', 'ok');
    build('aaaaaaaa-0002', 'fast', 'errors');
    expect((await topics(alice)).find(t => t.id === p.topicId)!.compileStatus).toBe('ok');
    build('aaaaaaaa-0003', 'full', 'timeout');
    expect((await topics(alice)).find(t => t.id === p.topicId)!.compileStatus).toBe('failed');
    expect((await topics(alice)).find(t => t.id === channel.generalTopicId)!.compileStatus).toBeNull();
  });
});
