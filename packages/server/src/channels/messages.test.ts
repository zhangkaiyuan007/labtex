// Messages (ARCH §4.4 #37–#43, #89, #93, #98; ChannelService system lines; §11 WP2 acceptance).

import { HttpError, MESSAGE_PAGE_SIZE } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { insertTopic } from '../testing/factories.ts';
import type { TestServer, TestUser } from '../testing/server.ts';
import { SqlChannelService } from './service.ts';
import { n, quoteOf, say, startChannelServer, type ChannelHarness } from './test-helpers.ts';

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

async function fill(topicId: number, count: number): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(s.deps.messages.insert({ container: { kind: 'topic', topicId }, authorId: alice.id, kind: 'text', body: `m${i}` }).id);
  }
  return ids;
}

describe('posting', () => {
  test('a repeated clientNonce returns the same message and inserts once (§9.5 #14)', async () => {
    const ev = await s.events(bob);
    await ev.next('hello');
    const body = { body: 'hello', clientNonce: n() };
    const first = await alice.api('POST /api/topics/:topicId/messages', { topicId: channel.generalTopicId }, body);
    const again = await alice.api('POST /api/topics/:topicId/messages', { topicId: channel.generalTopicId }, body);
    expect(again.message.id).toBe(first.message.id);
    expect(s.deps.db.get<{ c: number }>(`SELECT count(*) AS c FROM messages WHERE client_nonce = ?`, body.clientNonce)!.c).toBe(1);
    expect((await ev.next('message.created')).message.id).toBe(first.message.id);
    await expect(ev.next('message.created', 300)).rejects.toThrow();
  });

  test('message.created, then topic.upsert with the new last message, reach the channel', async () => {
    const ev = await s.events(bob);
    await ev.next('hello');
    const m = await say(alice, channel.generalTopicId, '**hi** there');
    const created = await ev.next('message.created');
    expect(created).toMatchObject({ channelId: channel.id, message: { id: m.id, body: '**hi** there', authorId: alice.id } });
    const up = await ev.next('topic.upsert');
    expect(up.topic).toMatchObject({ id: channel.generalTopicId, lastMessage: { authorId: alice.id, preview: 'hi there' }, messageCount: 1 });
    expect(up.topic).not.toHaveProperty('unread');
  });

  test('@mentions: stored, and a mention event goes to the mentioned reader only', async () => {
    const carol = await s.createUser();   // cannot read? public channel: can read, not a member
    const evBob = await s.events(bob);
    await evBob.next('hello');
    const m = await say(alice, channel.generalTopicId, `ping @${bob.username} and @${carol.username}, \`@${alice.username}\``);
    expect(m.mentions.sort()).toEqual([bob.id, carol.id].sort());
    expect(await evBob.next('mention')).toEqual({
      type: 'mention', messageId: m.id, container: { kind: 'topic', topicId: channel.generalTopicId }, channelId: channel.id, by: alice.id,
    });
    // Someone who cannot read the topic is not mentioned.
    const priv = await s.createChannel(alice, { visibility: 'private' });
    const m2 = await say(alice, priv.generalTopicId, `@${bob.username}`);
    expect(m2.mentions).toEqual([]);
  });

  test('closed topics, archived channels, replies outside the topic, and the rate limit', async () => {
    const t = insertTopic(s.deps.db, channel.id, alice.id);
    await alice.api('PATCH /api/topics/:topicId', { topicId: t }, { closed: true });
    await rejects(say(alice, t, 'x'), 'conflict');

    const other = await say(alice, channel.generalTopicId, 'elsewhere');
    const t2 = insertTopic(s.deps.db, channel.id, alice.id);
    await rejects(say(alice, t2, 'x', { replyToId: other.id }), 'invalid');
    const reply = await say(bob, channel.generalTopicId, 'yes', { replyToId: other.id });
    expect(reply.replyToId).toBe(other.id);

    s.deps.settings.patch({ limits: { messagesPer10s: 3 } }, 0);   // bob's reply above was the first of three
    await say(bob, t2, '1');
    await say(bob, t2, '2');
    const err = await rejects(say(bob, t2, '3'), 'rate_limited');
    expect((err.details as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);

    await alice.api('PATCH /api/channels/:channelId', { channelId: channel.id }, { archived: true });
    await rejects(say(alice, channel.generalTopicId, 'x'), 'conflict');
  });

  test('an empty body is refused unless there is a quote or an attachment', async () => {
    await rejects(say(alice, channel.generalTopicId, '   '), 'invalid');
  });
});

describe('quotes', () => {
  test('need project.read; ensureSnapshot runs first and anchor.sha is its result', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'We run each configuration' } });
    const fileId = p.files.find(f => f.path === 'main.tex')!.id;
    h.history.markDirty(p.id);
    const m = await say(alice, channel.generalTopicId, '', { quote: quoteOf(p.id, fileId) });
    expect(h.history.ensureCalls).toEqual([p.id]);
    expect(m.kind).toBe('quote');
    expect(m.anchorState).toBe('ok');
    expect(m.anchor!.sha).toBe(h.history.head(p.id));
    expect(m.anchor!.sha).toMatch(/^[0-9a-f]{40}$/);

    // dave reads the public channel but has no role on the paper (channel_role none for non-members anyway).
    const dave = await s.createUser();
    s.addChannelMember(channel.id, dave);
    s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    await rejects(say(dave, channel.generalTopicId, 'x', { quote: quoteOf(p.id, fileId) }), 'forbidden');
    await rejects(say(alice, channel.generalTopicId, 'x', { quote: quoteOf(p.id, 999_999) }), 'invalid');
  });

  test('a reader without project.read gets the quote redacted, over HTTP and SSE alike (§9.2)', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'secret text' } });
    s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    const ev = await s.events(bob);
    await ev.next('hello');
    const m = await say(alice, channel.generalTopicId, 'look', { quote: quoteOf(p.id, p.files[0]!.id, 'secret text') });
    expect(m.anchor!.quotedText).toBe('secret text');

    const live = await ev.next('message.created');
    const { messages } = await bob.api('GET /api/topics/:topicId/messages', { topicId: channel.generalTopicId }, {});
    const one = await bob.api('GET /api/messages/:messageId', { messageId: m.id });
    for (const got of [live.message, messages.at(-1)!, one.message]) {
      expect(got.anchor).toMatchObject({ quotedText: '', pathHint: '', section: null, lineHint: 0, redacted: true });
    }
    // The owner still sees it in full.
    const own = await alice.api('GET /api/messages/:messageId', { messageId: m.id });
    expect(own.message.anchor!.quotedText).toBe('secret text');
  });

  test('GET /api/projects/:id/quotes lists the paper\'s live quotes, per file', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'a', 'b.tex': 'b' } });
    const main = p.files.find(f => f.path === 'main.tex')!.id;
    const other = p.files.find(f => f.path === 'b.tex')!.id;
    const q1 = await say(alice, channel.generalTopicId, 'one', { quote: quoteOf(p.id, main) });
    await say(alice, channel.generalTopicId, 'two', { quote: quoteOf(p.id, other) });
    const all = await alice.api('GET /api/projects/:projectId/quotes', { projectId: p.id }, {});
    expect(all.messages).toHaveLength(2);
    const one = await alice.api('GET /api/projects/:projectId/quotes', { projectId: p.id }, { fileId: main });
    expect(one.messages.map(m => m.id)).toEqual([q1.id]);
  });

  test('#98 leaves out quotes in topics the caller cannot read (private channel, guest outside a public one)', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'a' } });
    const fileId = p.files[0]!.id;
    const priv = await s.createChannel(alice, { visibility: 'private' });
    const inPrivate = await say(alice, priv.generalTopicId, 'PRIVATE: reviewer 2 thinks this is wrong', { quote: quoteOf(p.id, fileId) });
    const inPublic = await say(alice, channel.generalTopicId, 'public', { quote: quoteOf(p.id, fileId) });
    const inPaper = await say(alice, p.topicId, 'paper topic', { quote: quoteOf(p.id, fileId) });

    const ids = async (u: TestUser) =>
      (await u.api('GET /api/projects/:projectId/quotes', { projectId: p.id }, {})).messages.map(m => m.id);
    expect(await ids(alice)).toEqual([inPrivate.id, inPublic.id, inPaper.id]);

    // carol: viewer on the paper, reads the public channel, is not in the private one.
    const carol = await s.createUser();
    s.addProjectMember(p.id, carol, 'viewer');
    await rejects(carol.api('GET /api/topics/:topicId/messages', { topicId: priv.generalTopicId }, {}), 'not_found');
    expect(await ids(carol)).toEqual([inPublic.id, inPaper.id]);

    // A guest reviewer reaches the paper topic through the project role only, never the public channel.
    const guest = await s.createUser({ siteRole: 'guest' });
    s.addProjectMember(p.id, guest, 'commenter');
    expect(await ids(guest)).toEqual([inPaper.id]);
  });
});

describe('paging', () => {
  test('before / after / around boundaries (§4.1)', async () => {
    const t = insertTopic(s.deps.db, channel.id, alice.id);
    const ids = await fill(t, 120);
    const page = (q: { before?: number; after?: number; around?: number; limit?: number }) =>
      alice.api('GET /api/topics/:topicId/messages', { topicId: t }, q);

    const latest = await page({});
    expect(latest.messages.map(m => m.id)).toEqual(ids.slice(-MESSAGE_PAGE_SIZE));
    expect(latest).toMatchObject({ hasMoreBefore: true, hasMoreAfter: false });

    const before = await page({ before: ids[50]!, limit: 50 });
    expect(before.messages.map(m => m.id)).toEqual(ids.slice(0, 50));
    expect(before).toMatchObject({ hasMoreBefore: false, hasMoreAfter: true });

    const after = await page({ after: ids[69]!, limit: 50 });
    expect(after.messages.map(m => m.id)).toEqual(ids.slice(70, 120));
    expect(after).toMatchObject({ hasMoreBefore: true, hasMoreAfter: false });

    // around = the target + floor(limit/2) older + the rest newer
    const around = await page({ around: ids[60]!, limit: 9 });
    expect(around.messages.map(m => m.id)).toEqual(ids.slice(56, 65));
    expect(around).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });
    const edge = await page({ around: ids[1]!, limit: 10 });
    expect(edge.messages.map(m => m.id)).toEqual(ids.slice(0, 6));   // 1 older exists, 5 newer incl. the target
    expect(edge.hasMoreBefore).toBe(false);

    await rejects(page({ before: 5, after: 3 }), 'invalid');
    await rejects(page({ limit: 101 }), 'invalid');
  });

  test('"全部消息" pages across topics on messages.channel_id', async () => {
    const t1 = insertTopic(s.deps.db, channel.id, alice.id);
    const t2 = insertTopic(s.deps.db, channel.id, alice.id);
    const a = await say(alice, t1, 'a');
    const b = await say(alice, t2, 'b');
    const c = await say(alice, channel.generalTopicId, 'c');
    const other = await s.createChannel(alice);
    await say(alice, other.generalTopicId, 'elsewhere');
    const all = await bob.api('GET /api/channels/:channelId/messages', { channelId: channel.id }, {});
    expect(all.messages.map(m => m.id)).toEqual([a.id, b.id, c.id]);
    const older = await bob.api('GET /api/channels/:channelId/messages', { channelId: channel.id }, { before: c.id, limit: 1 });
    expect(older.messages.map(m => m.id)).toEqual([b.id]);
    expect(older.hasMoreBefore).toBe(true);
  });
});

describe('edit, delete, reactions', () => {
  test('only the author edits; edits announce message.updated and refresh the topic preview', async () => {
    const m = await say(alice, channel.generalTopicId, 'draft');
    await rejects(bob.api('PATCH /api/messages/:messageId', { messageId: m.id }, { body: 'hack' }), 'forbidden');
    const ev = await s.events(bob);
    await ev.next('hello');
    const { message } = await alice.api('PATCH /api/messages/:messageId', { messageId: m.id }, { body: 'final' });
    expect(message).toMatchObject({ body: 'final' });
    expect(message.editedAt).not.toBeNull();
    expect((await ev.next('message.updated')).message.body).toBe('final');
    expect((await ev.next('topic.upsert')).topic.lastMessage!.preview).toBe('final');
  });

  test('delete: author or channel admin; soft delete keeps a placeholder and unpins', async () => {
    const m = await say(bob, channel.generalTopicId, 'oops');
    const other = await say(bob, channel.generalTopicId, 'keep');
    const carol = await s.createUser();
    s.addChannelMember(channel.id, carol);
    await rejects(carol.api('DELETE /api/messages/:messageId', { messageId: m.id }), 'forbidden');
    await alice.api('PUT /api/topics/:topicId/pin', { topicId: channel.generalTopicId }, { messageId: m.id });
    const { message } = await bob.api('DELETE /api/messages/:messageId', { messageId: m.id });
    expect(message).toMatchObject({ deleted: true, body: '' });
    const topic = (await bob.api('GET /api/channels/:channelId/topics', { channelId: channel.id }, {})).topics[0]!;
    expect(topic.pinnedMessageId).toBeNull();
    await alice.api('DELETE /api/messages/:messageId', { messageId: other.id });   // channel admin moderates
    await rejects(alice.api('PATCH /api/messages/:messageId', { messageId: m.id }, { body: 'x' }), 'forbidden');
    const sys = s.deps.channels.postSystem(channel.generalTopicId, { type: 'topic_renamed', from: 'a', to: 'b', by: alice.id });
    await rejects(alice.api('DELETE /api/messages/:messageId', { messageId: sys.id }), 'forbidden');
  });

  test('reactions toggle; non-members of a public channel cannot react', async () => {
    const m = await say(alice, channel.generalTopicId, 'nice');
    const r1 = await bob.api('POST /api/messages/:messageId/reactions', { messageId: m.id }, { emoji: '👍' });
    expect(r1.message.reactions).toEqual([{ emoji: '👍', userIds: [bob.id] }]);
    const r2 = await bob.api('POST /api/messages/:messageId/reactions', { messageId: m.id }, { emoji: '👍' });
    expect(r2.message.reactions).toEqual([]);
    const outsider = await s.createUser();
    await rejects(outsider.api('POST /api/messages/:messageId/reactions', { messageId: m.id }, { emoji: '👀' }), 'forbidden');
  });
});

describe('to-comment', () => {
  test('moves the quote into a new thread, nulls topic and channel, leaves a moved_to_comment line', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'hello world' } });
    const m = await say(alice, channel.generalTopicId, 'about this', { quote: quoteOf(p.id, p.files[0]!.id, 'hello') });
    const text = await say(alice, channel.generalTopicId, 'plain');
    await rejects(alice.api('POST /api/messages/:messageId/to-comment', { messageId: text.id }), 'conflict');

    const ev = await s.events(bob);
    await ev.next('hello');
    const { thread } = await alice.api('POST /api/messages/:messageId/to-comment', { messageId: m.id });
    const row = s.deps.db.get<{ topic_id: number | null; channel_id: number | null; thread_id: number }>(
      `SELECT topic_id, channel_id, thread_id FROM messages WHERE id = ?`, m.id)!;
    expect(row).toEqual({ topic_id: null, channel_id: null, thread_id: thread.id });
    expect(h.comments.calls).toEqual([{ messageId: m.id, by: alice.id }]);

    const { messages } = await alice.api('GET /api/topics/:topicId/messages', { topicId: channel.generalTopicId }, {});
    expect(messages.map(x => x.id)).not.toContain(m.id);
    expect(messages.at(-1)!.system).toEqual({ type: 'moved_to_comment', threadId: thread.id, projectId: p.id, messageId: m.id, by: alice.id });

    const moved = await ev.next('message.updated');
    expect(moved.message).toMatchObject({ id: m.id, container: { kind: 'thread', threadId: thread.id, projectId: p.id } });

    // Where is it now? (#93): a thread message, readable with comment.read.
    const where = await alice.api('GET /api/messages/:messageId', { messageId: m.id });
    expect(where).toMatchObject({ topicId: null, channelId: null, threadId: thread.id });
  });

  test('needs comment.write on the quoted paper', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'x' } });
    const m = await say(alice, channel.generalTopicId, '', { quote: quoteOf(p.id, p.files[0]!.id) });
    s.deps.db.run(`UPDATE projects SET channel_role = 'viewer' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    await rejects(bob.api('POST /api/messages/:messageId/to-comment', { messageId: m.id }), 'forbidden');
  });
});

describe('system lines (ChannelService)', () => {
  test('upsertSystem twice with one key: one row, the second as message.updated', async () => {
    const ev = await s.events(bob);
    await ev.next('hello');
    const t = channel.generalTopicId;
    const card = (rev: number): T.SystemEvent => ({
      type: 'compile_failed', projectId: 1, state: 'failing', since: 1, until: null, buildId: 'abcdefgh-1234', mainPath: 'main.tex',
      compiler: 'pdflatex', firstError: null, errors: rev, lastEditorId: null, recoveredBy: null, rev,
    });
    const first = s.deps.channels.upsertSystem('compile_failed:1:1', t, card(1));
    const second = s.deps.channels.upsertSystem('compile_failed:1:1', t, card(2));
    expect(second.id).toBe(first.id);
    expect(s.deps.db.get<{ c: number }>(`SELECT count(*) AS c FROM messages WHERE system_key = ?`, 'compile_failed:1:1')!.c).toBe(1);
    expect((await ev.next('message.created')).message.id).toBe(first.id);
    const upd = await ev.next('message.updated');
    expect(upd.message.system).toMatchObject({ rev: 2 });
    // postSystem with a used key returns that message and does not insert again.
    expect(s.deps.channels.postSystem(t, card(3), 'compile_failed:1:1').id).toBe(first.id);
  });

  test('publishMessageUpdated re-serializes and redacts per reader', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'x' } });
    s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    const m = await say(alice, channel.generalTopicId, '', { quote: quoteOf(p.id, p.files[0]!.id, 'private words') });
    const ev = await s.events(bob);
    await ev.next('hello');
    s.deps.messages.update(m.id, { anchorState: 'modified' });
    s.deps.channels.publishMessageUpdated(m.id);
    const got = await ev.next('message.updated');
    expect(got.message.anchorState).toBe('modified');
    expect(got.message.anchor!.redacted).toBe(true);
  });

  test('publishMessageCreated announces a message another module inserted: redacted, then topic.upsert', async () => {
    const service = s.deps.channels;
    expect(service).toBeInstanceOf(SqlChannelService);
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'x' } });
    s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    const ev = await s.events(bob);
    await ev.next('hello');
    // What WP8's promote does (#69): a quote message straight through the repo, no events of its own.
    const m = s.deps.messages.insert({
      container: { kind: 'topic', topicId: channel.generalTopicId }, authorId: alice.id, kind: 'quote', body: '',
      anchor: { ...quoteOf(p.id, p.files[0]!.id, 'private words'), sha: null },
    });
    service.publishMessageCreated(m.id);
    const created = await ev.next('message.created');
    expect(created.message.id).toBe(m.id);
    expect(created.message.anchor).toMatchObject({ redacted: true, quotedText: '' });
    const upsert = await ev.next('topic.upsert');
    expect(upsert.topic).toMatchObject({ id: channel.generalTopicId, lastMessageAt: m.createdAt, lastMessage: { authorId: alice.id } });
    // Unknown ids are ignored.
    expect(() => service.publishMessageCreated(424242)).not.toThrow();
  });

  test('generalTopicId and an unknown channel', async () => {
    expect(s.deps.channels.generalTopicId(channel.id)).toBe(channel.generalTopicId);
    expect(() => s.deps.channels.generalTopicId(424242)).toThrow(HttpError);
  });
});

test('a thread message edited through #40 refreshes its promoted quote (§3.4)', async () => {
  const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'x' } });
  const fileId = p.files[0]!.id;
  const threadId = s.deps.db.run(
    `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
     VALUES (?, ?, x'01', x'02', 'x', 1, 'main.tex', ?, ?, ?)`, p.id, fileId, alice.id, Date.now(), Date.now()).lastInsertRowid;
  const first = s.deps.messages.insert({ container: { kind: 'thread', threadId, projectId: p.id }, authorId: alice.id, kind: 'text', body: 'first comment', clientNonce: n() });
  const promoted = s.deps.messages.insert({
    container: { kind: 'topic', topicId: channel.generalTopicId }, authorId: alice.id, kind: 'quote', body: 'promoted', promotedThreadId: threadId,
    anchor: { ...quoteOf(p.id, fileId), sha: null },
  });
  s.deps.db.run(`UPDATE comment_threads SET promoted_message_id = ? WHERE id = ?`, promoted.id, threadId);
  const ev = await s.events(bob);
  await ev.next('hello');
  await alice.api('PATCH /api/messages/:messageId', { messageId: first.id }, { body: 'edited comment' });
  const updates: T.Message[] = [];
  updates.push((await ev.next('message.updated')).message);
  updates.push((await ev.next('message.updated')).message);
  const refreshed = updates.find(m => m.id === promoted.id)!;
  expect(refreshed.promotedThread!.preview).toBe('edited comment');
});
