// CommentsModule against a real (in-memory) database with WP0's recording fakes for events, channels and
// history: the §11 WP8 acceptance items that do not need HTTP, plus the finer permission rules.

import { HttpError, type ProjectRole } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { BlobStore, Db } from '../contracts.ts';
import { addChannelMember, addProjectMember, insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { digestKey } from './digest.ts';
import { CommentsModule } from './service.ts';
import { anchorIn, unitDeps, type UnitDeps } from './test-support.ts';

const TEXT = '\\section{Intro}\nHello.\n\\section{Method}\n\\subsection{Setup}\nWe run each configuration three times.\n';
const QUOTE = 'each configuration';

let deps: UnitDeps;
let m: CommentsModule;
let clock: number;
let owner: number;
let editor: number;
let commenter: number;
let viewer: number;
let outsider: number;
let projectId: number;
let topicId: number;
let channelId: number;
let fileId: number;
let doc: Y.Doc;
let nonce = 0;

beforeEach(async () => {
  deps = unitDeps();
  // Two seconds into a digest bucket, so that "within 5 minutes" never straddles a boundary by accident.
  clock = 300_000 * 6_000_000 + 2_000;
  m = new CommentsModule(deps, { now: () => clock });
  owner = insertUser(deps.db, { username: 'olga' }).id;
  editor = insertUser(deps.db, { username: 'ed' }).id;
  commenter = insertUser(deps.db, { username: 'cora' }).id;
  viewer = insertUser(deps.db, { username: 'vic' }).id;
  outsider = insertUser(deps.db, { username: 'lisi' }).id;
  const ch = insertChannel(deps.db, owner, { visibility: 'private' });
  channelId = ch.id;
  const p = await insertProject(deps.db, owner, { channelId, files: { 'main.tex': TEXT, 'fig.png': new Uint8Array([1]) }, blobs: rowOnlyBlobs(deps.db) });
  projectId = p.id;
  topicId = p.topicId;
  fileId = p.files.find(f => f.path === 'main.tex')!.id;
  addProjectMember(deps.db, projectId, editor, 'editor');
  addProjectMember(deps.db, projectId, commenter, 'commenter');
  addProjectMember(deps.db, projectId, viewer, 'viewer');
  doc = new Y.Doc();
  doc.getText('content').insert(0, TEXT);
});

afterEach(() => {
  doc.destroy();
  deps.db.close();
});

/** Just enough of a BlobStore for insertProject's binary file: the blobs row its foreign key needs. */
function rowOnlyBlobs(db: Db): BlobStore {
  return {
    put: async (b: Uint8Array) => {
      const hash = 'f'.repeat(64);
      db.run(`INSERT OR IGNORE INTO blobs(hash, size, created_at) VALUES (?, ?, 0)`, hash, b.byteLength);
      return { hash, size: b.byteLength };
    },
    has: () => true, path: () => '', read: async () => Buffer.alloc(0), gc: async () => ({ removed: 0, bytes: 0 }),
  };
}

function createReq(body = 'needs a citation', quote = QUOTE) {
  const at = TEXT.indexOf(quote);
  return { fileId, ...anchorIn(doc, at, at + quote.length), quotedText: quote, lineHint: 5, body, clientNonce: `n${++nonce}` };
}

const roleOf = (userId: number): ProjectRole => deps.access.projectRole(userId, projectId)!;

async function expectHttp(p: unknown, code: string): Promise<void> {
  const err = await Promise.resolve().then(() => (typeof p === 'function' ? (p as () => unknown)() : p)).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).code).toBe(code);
}

describe('create', () => {
  test('writes the thread, its first message in the shared messages table, and snapshot_sha', async () => {
    deps.history.markDirty(projectId);
    const t = await m.create(commenter, projectId, createReq());
    expect(deps.history.ensureCalls).toEqual([projectId]);
    const sha = deps.history.head(projectId)!;
    expect(t).toMatchObject({ projectId, fileId, quotedText: QUOTE, lineHint: 5, pathHint: 'main.tex', snapshotSha: sha, createdBy: commenter, detachedAt: null, resolvedAt: null });
    expect(t.messages).toHaveLength(1);
    expect(deps.db.get(`SELECT thread_id, topic_id, channel_id, body FROM messages WHERE id = ?`, t.messages[0]!.id))
      .toEqual({ thread_id: t.id, topic_id: null, channel_id: null, body: 'needs a citation' });
    expect(t.messages[0]!.container).toEqual({ kind: 'thread', threadId: t.id, projectId });
    expect(deps.db.get(`SELECT snapshot_sha, message_count FROM comment_threads WHERE id = ?`, t.id)).toEqual({ snapshot_sha: sha, message_count: 1 });
  });

  test('announces thread.upsert and message.created to the project audience only', async () => {
    const t = await m.create(editor, projectId, createReq());
    const pub = deps.events.published;
    expect(pub.map(p => [p.ev.type, p.audience])).toEqual([
      ['thread.upsert', { kind: 'project', projectId }],
      ['message.created', { kind: 'project', projectId }],
    ]);
    expect(pub[0]!.ev).toEqual({ type: 'thread.upsert', thread: expect.objectContaining({ id: t.id }) });
    expect(pub[0]!.ev.type === 'thread.upsert' && 'messages' in pub[0]!.ev.thread).toBe(false);
    expect(pub[1]!.ev).toMatchObject({ type: 'message.created', channelId: null, message: { id: t.messages[0]!.id } });
  });

  test('a failing snapshot does not stop the comment', async () => {
    deps.history.ensureSnapshot = async () => {
      throw new Error('git is broken');
    };
    const t = await m.create(editor, projectId, createReq());
    expect(t.snapshotSha).toBeNull();
  });

  test('a retry with the same clientNonce returns the same thread', async () => {
    const req = createReq();
    const a = await m.create(editor, projectId, req);
    const b = await m.create(editor, projectId, req);
    expect(b.id).toBe(a.id);
    expect(deps.db.get(`SELECT count(*) AS n FROM comment_threads`)).toEqual({ n: 1 });
  });

  test('invalid anchors and files are 422', async () => {
    await expectHttp(m.create(editor, projectId, { ...createReq(), from: 'AAA' }), 'invalid');           // not a multiple of 4
    await expectHttp(m.create(editor, projectId, { ...createReq(), to: '////' }), 'invalid');            // decodes to garbage
    const png = deps.db.get<{ id: number }>(`SELECT id FROM files WHERE path = 'fig.png'`)!.id;
    await expectHttp(m.create(editor, projectId, { ...createReq(), fileId: png }), 'invalid');
    await expectHttp(m.create(editor, projectId, { ...createReq(), fileId: 999_999 }), 'invalid');
    expect(deps.db.get(`SELECT count(*) AS n FROM comment_threads`)).toEqual({ n: 0 });
  });
});

describe('comments_digest', () => {
  const digests = () => deps.db.all<{ system: string; system_key: string }>(`SELECT system, system_key FROM messages WHERE kind = 'system' ORDER BY id`);

  test('three comments by one person within five minutes are one line: count 3, rev 3', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await m.create(editor, projectId, createReq())).id);
      clock += 60_000;
    }
    const rows = digests();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.system_key).toBe(digestKey('added', projectId, editor, clock - 180_000));
    expect(JSON.parse(rows[0]!.system)).toEqual({
      type: 'comments_digest', projectId, userId: editor, action: 'added', count: 3, sections: ['2.1 Setup'], threadIds: ids, rev: 3,
    });
    expect(deps.db.get(`SELECT topic_id FROM messages WHERE kind = 'system'`)).toEqual({ topic_id: topicId });
    // Another person, and the next bucket, are separate lines.
    await m.create(commenter, projectId, createReq());
    clock += 300_000;
    await m.create(editor, projectId, createReq());
    expect(digests()).toHaveLength(3);
  });

  test('resolving is counted in its own line, once per thread', async () => {
    const t = await m.create(commenter, projectId, createReq());
    m.patch(editor, 'editor', t.id, { resolved: true });
    m.patch(editor, 'editor', t.id, { resolved: false });
    m.patch(editor, 'editor', t.id, { resolved: true });
    const resolved = digests().map(r => JSON.parse(r.system)).filter(e => e.action === 'resolved');
    expect(resolved).toEqual([expect.objectContaining({ userId: editor, count: 1, threadIds: [t.id], rev: 1 })]);
  });
});

describe('replies and @-mentions', () => {
  test('a mention of someone without comment.read is not delivered and is reported in ignoredMentions', async () => {
    const t = await m.create(editor, projectId, createReq());
    deps.events.published.length = 0;
    const r = m.reply(commenter, t.id, { body: '@ed @lisi @cora 请看一下', clientNonce: 'r1' });
    expect(r.ignoredMentions).toEqual([outsider]);
    expect(r.message.mentions).toEqual([editor]);   // the author's self-mention is dropped
    const mentions = deps.events.published.filter(p => p.ev.type === 'mention');
    expect(mentions).toEqual([{
      ev: { type: 'mention', messageId: r.message.id, container: { kind: 'thread', threadId: t.id, projectId }, channelId: null, by: commenter },
      audience: { kind: 'users', userIds: [editor] }, opts: {},
    }]);
  });

  test('channel members with a derived role can read comments and are notified', async () => {
    addChannelMember(deps.db, channelId, outsider, 'member');   // channel_role 'editor' → derived editor
    deps.access.invalidate({ channelId });
    const t = await m.create(editor, projectId, createReq());
    expect(m.reply(editor, t.id, { body: 'cc @lisi.', clientNonce: 'r2' }).ignoredMentions).toEqual([]);
    expect(deps.events.ofType('mention').at(-1)).toMatchObject({ messageId: expect.any(Number) });
  });

  test('a retried reply is not announced twice; a resolved thread takes no replies', async () => {
    const t = await m.create(editor, projectId, createReq());
    const a = m.reply(commenter, t.id, { body: 'ok', clientNonce: 'same' });
    const n = deps.events.ofType('message.created').length;
    const b = m.reply(commenter, t.id, { body: 'ok', clientNonce: 'same' });
    expect(b.message.id).toBe(a.message.id);
    expect(deps.events.ofType('message.created')).toHaveLength(n);
    m.patch(editor, 'editor', t.id, { resolved: true });
    await expectHttp(() => m.reply(commenter, t.id, { body: 'late', clientNonce: 'late' }), 'conflict');
  });
});

describe('permissions inside the handlers', () => {
  test('a commenter resolves only their own threads; an editor resolves any', async () => {
    const mine = await m.create(commenter, projectId, createReq());
    const theirs = await m.create(editor, projectId, createReq());
    expect(m.patch(commenter, roleOf(commenter), mine.id, { resolved: true }).resolvedBy).toBe(commenter);
    await expectHttp(() => m.patch(commenter, roleOf(commenter), theirs.id, { resolved: true }), 'forbidden');
    expect(m.patch(editor, roleOf(editor), mine.id, { resolved: false }).resolvedAt).toBeNull();
    expect(m.patch(editor, roleOf(editor), theirs.id, { resolved: true }).resolvedAt).toBe(clock);
  });

  test('re-anchoring needs comment.moderate and clears detachedAt', async () => {
    const t = await m.create(commenter, projectId, createReq());
    deps.db.run(`UPDATE comment_threads SET detached_at = 1 WHERE id = ?`, t.id);
    const at = TEXT.indexOf('three times');
    const anchor = { fileId, pathHint: 'x', lineHint: 5, lineEnd: 5, ...anchorIn(doc, at, at + 11), quotedText: 'three times', section: null };
    await expectHttp(() => m.patch(commenter, roleOf(commenter), t.id, { anchor }), 'forbidden');
    const re = m.patch(editor, roleOf(editor), t.id, { anchor });
    expect(re).toMatchObject({ detachedAt: null, quotedText: 'three times', pathHint: 'main.tex', from: anchor.from, to: anchor.to });
    await expectHttp(() => m.patch(editor, roleOf(editor), t.id, { anchor: { ...anchor, from: 'Zm9v' } }), 'invalid');
  });

  test('the starter deletes while nobody else replied; then only a moderator can', async () => {
    const t = await m.create(commenter, projectId, createReq());
    m.reply(commenter, t.id, { body: 'self reply', clientNonce: 's' });
    await expectHttp(() => m.remove(viewer, roleOf(viewer), t.id), 'forbidden');
    const u = await m.create(commenter, projectId, createReq());
    m.reply(editor, u.id, { body: 'other reply', clientNonce: 'o' });
    await expectHttp(() => m.remove(commenter, roleOf(commenter), u.id), 'forbidden');
    m.remove(commenter, roleOf(commenter), t.id);
    m.remove(editor, roleOf(editor), u.id);
    expect(deps.db.get(`SELECT count(*) AS n FROM messages WHERE thread_id IS NOT NULL`)).toEqual({ n: 0 });
    expect(deps.events.ofType('thread.removed')).toEqual([{ type: 'thread.removed', projectId, threadId: t.id }, { type: 'thread.removed', projectId, threadId: u.id }]);
  });
});

describe('promote (§9.5 #19)', () => {
  test('creates an ordinary quote message, back-fills promoted_message_id, counts as unread', async () => {
    deps.history.markDirty(projectId);
    const t = await m.create(commenter, projectId, createReq('first comment **bold**'));
    m.reply(editor, t.id, { body: 'agreed', clientNonce: 'a' });
    const msg = await m.promote(commenter, t.id, { note: '大家看看这里 @ed' });
    expect(msg).toMatchObject({
      kind: 'quote', container: { kind: 'topic', topicId }, authorId: commenter, body: '大家看看这里 @ed', promotedThreadId: t.id,
      anchorState: 'ok', mentions: [editor],
      anchor: { projectId, fileId, pathHint: 'main.tex', lineHint: 5, lineEnd: 5, quotedText: QUOTE, from: t.from, to: t.to,
                section: { number: '2.1', title: 'Setup' }, sha: t.snapshotSha },
      promotedThread: { replyCount: 1, participantIds: [commenter, editor], resolved: false, preview: 'first comment bold' },
    });
    expect(deps.db.get(`SELECT promoted_message_id FROM comment_threads WHERE id = ?`, t.id)).toEqual({ promoted_message_id: msg.id });
    // The §3.4 unread query counts it (system lines are excluded, quotes are not).
    expect(deps.db.get(`SELECT count(*) AS n FROM messages WHERE topic_id = ? AND id > 0 AND deleted_at IS NULL AND kind <> 'system'`, topicId)).toEqual({ n: 1 });
    expect(deps.events.ofType('mention').at(-1)).toMatchObject({ messageId: msg.id, container: { kind: 'topic', topicId }, channelId });
  });

  test('the quote is announced through ChannelService.publishMessageCreated; mentions stay WP8\'s own', async () => {
    const t = await m.create(commenter, projectId, createReq());
    const before = deps.channels.callsOf('publishMessageCreated').length;
    const msg = await m.promote(commenter, t.id, { note: '@ed 看一下' });
    // WP2 publishes message.created per reader and then topic.upsert (channels/messages.test.ts covers both);
    // WP8 announces the message exactly once, through it, and publishes no message.created of its own.
    expect(deps.channels.callsOf('publishMessageCreated').slice(before)).toEqual([[msg.id]]);
    expect(deps.events.published.filter(p => p.ev.type === 'message.created' && p.ev.message.id === msg.id)).toEqual([]);
    expect(deps.events.ofType('mention').at(-1)).toMatchObject({ messageId: msg.id, container: { kind: 'topic', topicId }, channelId });
  });

  test('a new reply, a resolution and a reopening refresh the promoted message', async () => {
    const t = await m.create(commenter, projectId, createReq());
    const msg = await m.promote(commenter, t.id, {});
    const refreshed = () => deps.channels.callsOf('publishMessageUpdated').filter(([id]) => id === msg.id).length;
    m.reply(editor, t.id, { body: 'one more', clientNonce: 'x' });
    expect(refreshed()).toBe(1);
    expect(deps.messages.get(msg.id)!.promotedThread!.replyCount).toBe(1);
    m.patch(editor, 'editor', t.id, { resolved: true });
    expect(refreshed()).toBe(2);
    expect(deps.messages.get(msg.id)!.promotedThread!.resolved).toBe(true);
    m.patch(editor, 'editor', t.id, { resolved: false });
    expect(refreshed()).toBe(3);
    m.remove(editor, 'editor', t.id);
    expect(refreshed()).toBe(4);
    expect(deps.messages.get(msg.id)).toMatchObject({ promotedThreadId: null, promotedThread: null, kind: 'quote' });
  });

  test('the target topic needs topicAccess.canPost; a detached thread promotes as a detached quote', async () => {
    const t = await m.create(commenter, projectId, createReq());
    const other = insertChannel(deps.db, outsider, { visibility: 'private' });
    await expectHttp(m.promote(commenter, t.id, { topicId: other.generalTopicId }), 'not_found');
    const pub = insertChannel(deps.db, outsider, { visibility: 'public' });
    await expectHttp(m.promote(commenter, t.id, { topicId: pub.generalTopicId }), 'forbidden');   // must join first
    addChannelMember(deps.db, pub.id, commenter, 'member');
    deps.access.invalidate({ channelId: pub.id });
    deps.db.run(`UPDATE comment_threads SET detached_at = 5 WHERE id = ?`, t.id);
    const msg = await m.promote(commenter, t.id, { topicId: pub.generalTopicId });
    expect(msg).toMatchObject({ container: { kind: 'topic', topicId: pub.generalTopicId }, anchorState: 'detached' });
  });
});

describe('createFromMessage (转为批注)', () => {
  test('moves the quote message into a new thread and records origin_message_id', async () => {
    deps.history.markDirty(projectId);
    const sha = (await deps.history.snapshot(projectId, 'anchor'))!.sha;
    const at = TEXT.indexOf(QUOTE);
    const quote = deps.messages.insert({
      container: { kind: 'topic', topicId }, authorId: editor, kind: 'quote', body: 'should this be a comment?',
      anchor: { projectId, fileId, pathHint: 'old/main.tex', lineHint: 5, lineEnd: 5, ...anchorIn(doc, at, at + QUOTE.length), quotedText: QUOTE, section: null, sha },
    });
    const t = m.createFromMessage(quote.id, commenter);
    expect(t).toMatchObject({ projectId, fileId, originMessageId: quote.id, createdBy: editor, snapshotSha: sha, pathHint: 'main.tex', detachedAt: null });
    expect(t.messages.map(x => x.id)).toEqual([quote.id]);
    expect(deps.db.get(`SELECT topic_id, channel_id, thread_id FROM messages WHERE id = ?`, quote.id)).toEqual({ topic_id: null, channel_id: null, thread_id: t.id });
    expect(deps.db.get(`SELECT origin_message_id FROM comment_threads WHERE id = ?`, t.id)).toEqual({ origin_message_id: quote.id });
    expect(deps.events.published.map(p => [p.ev.type, p.audience.kind])).toEqual([['thread.upsert', 'project'], ['message.updated', 'project']]);
    // Only quotes, only once, only with comment.write on the paper.
    expect(() => m.createFromMessage(quote.id, commenter)).toThrow(HttpError);
    const text = deps.messages.insert({ container: { kind: 'topic', topicId }, authorId: editor, kind: 'text', body: 'plain' });
    expect(() => m.createFromMessage(text.id, commenter)).toThrow(/锚点/);
    const q2 = deps.messages.insert({
      container: { kind: 'topic', topicId }, authorId: editor, kind: 'quote', body: '',
      anchor: { projectId, fileId, pathHint: 'main.tex', lineHint: 5, lineEnd: 5, ...anchorIn(doc, at, at + 4), quotedText: 'each', section: null, sha: null },
    });
    expect(() => m.createFromMessage(q2.id, viewer)).toThrow(HttpError);
  });

  test('a quote whose file is gone becomes a detached thread', () => {
    const at = TEXT.indexOf(QUOTE);
    const quote = deps.messages.insert({
      container: { kind: 'topic', topicId }, authorId: editor, kind: 'quote', body: '',
      anchor: { projectId, fileId: null, pathHint: 'gone.tex', lineHint: 3, lineEnd: 3, ...anchorIn(doc, at, at + 4), quotedText: 'each', section: null, sha: null },
    });
    const t = m.createFromMessage(quote.id, editor);
    expect(t).toMatchObject({ fileId: null, pathHint: 'gone.tex', detachedAt: clock });
  });
});

describe('list', () => {
  test('filters by status and file; messages come along', async () => {
    const a = await m.create(editor, projectId, createReq());
    const b = await m.create(editor, projectId, createReq());
    m.patch(editor, 'editor', b.id, { resolved: true });
    expect(m.list(viewer, projectId, {}).map(t => t.id)).toEqual([a.id, b.id]);
    expect(m.list(viewer, projectId, { status: 'open' }).map(t => t.id)).toEqual([a.id]);
    expect(m.list(viewer, projectId, { status: 'resolved' }).map(t => t.id)).toEqual([b.id]);
    expect(m.list(viewer, projectId, { fileId: fileId + 1000 })).toEqual([]);
    expect(m.list(viewer, projectId, { fileId })[0]!.messages).toHaveLength(1);
  });
});
