import type { TextAnchor } from '@labtex/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { insertChannel, insertProject, insertTopic, insertUser } from '../../testing/factories.ts';
import { openDb, type SqliteDb } from '../db.ts';
import { migrate } from '../migrate.ts';
import { plainText, SqlMessageRepo } from './messages.ts';

let db: SqliteDb;
let repo: SqlMessageRepo;
let clock: number;
let alice: number;
let bob: number;
let channelId: number;
let generalTopic: number;
let topicB: number;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  clock = 1_000;
  repo = new SqlMessageRepo(db, { now: () => ++clock });
  alice = insertUser(db).id;
  bob = insertUser(db).id;
  const ch = insertChannel(db, alice);
  channelId = ch.id;
  generalTopic = ch.generalTopicId;
  topicB = insertTopic(db, channelId, alice);
});

const text = (topicId: number, body = 'hello', extra: Partial<Parameters<SqlMessageRepo['insert']>[0]> = {}) =>
  repo.insert({ container: { kind: 'topic', topicId }, authorId: alice, kind: 'text', body, ...extra });

async function paper() {
  const p = await insertProject(db, alice, { channelId, files: { 'main.tex': 'x', 'b.tex': 'y' } });
  const main = p.files.find(f => f.path === 'main.tex')!.id;
  const other = p.files.find(f => f.path === 'b.tex')!.id;
  return { ...p, main, other };
}

function anchor(projectId: number, fileId: number, quotedText = 'quoted'): TextAnchor {
  return { projectId, fileId, pathHint: 'main.tex', lineHint: 2, lineEnd: 2, from: 'AQ==', to: 'Ag==', quotedText, section: null, sha: null };
}

function newThread(projectId: number, fileId: number): number {
  return db.run(
    `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
     VALUES (?, ?, x'01', x'02', 'q', 1, 'main.tex', ?, 0, 0)`, projectId, fileId, alice).lastInsertRowid;
}

describe('insert', () => {
  test('topic message: channel_id, counters and last message', () => {
    const m = text(generalTopic);
    expect(m).toMatchObject({
      container: { kind: 'topic', topicId: generalTopic }, authorId: alice, kind: 'text', body: 'hello', anchor: null, anchorState: null,
      system: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, deleted: false,
    });
    expect(db.get('SELECT channel_id FROM messages WHERE id = ?', m.id)).toEqual({ channel_id: channelId });
    expect(db.get('SELECT message_count, last_message_id, last_message_at FROM topics WHERE id = ?', generalTopic))
      .toEqual({ message_count: 1, last_message_id: m.id, last_message_at: m.createdAt });
  });

  test('a repeated (author, clientNonce) returns the first message and counts once', () => {
    const a = text(generalTopic, 'once', { clientNonce: 'n-1' });
    const b = text(generalTopic, 'twice', { clientNonce: 'n-1' });
    expect(b.id).toBe(a.id);
    expect(b.body).toBe('once');
    expect(db.get<{ message_count: number }>('SELECT message_count FROM topics WHERE id = ?', generalTopic)!.message_count).toBe(1);
    expect(repo.insert({ container: { kind: 'topic', topicId: generalTopic }, authorId: bob, kind: 'text', body: 'b', clientNonce: 'n-1' }).id)
      .not.toBe(a.id);
  });

  test('mentions and attachments are bound in the same transaction', () => {
    db.run(`INSERT INTO blobs(hash, size, created_at) VALUES (?, 3, 0)`, 'a'.repeat(64));
    const att = (by: number) => db.run(
      `INSERT INTO message_attachments(blob_hash, filename, mime, size, width, height, uploaded_by, created_at)
       VALUES (?, 'fig 1.png', 'image/png', 3, 10, 20, ?, 0)`, 'a'.repeat(64), by).lastInsertRowid;
    const mine = att(alice);
    const m = text(generalTopic, 'see @bob', { mentions: [bob, bob], attachmentIds: [mine] });
    expect(m.mentions).toEqual([bob]);
    expect(m.attachments).toEqual([{ id: mine, filename: 'fig 1.png', mime: 'image/png', size: 3, width: 10, height: 20,
                                     url: `/api/attachments/${mine}/fig%201.png` }]);

    // Someone else's attachment, or one already sent, cannot be bound; nothing of the message remains.
    const bobs = att(bob);
    expect(() => text(generalTopic, 'steal', { attachmentIds: [bobs] })).toThrow(/附件/);
    expect(() => text(generalTopic, 'again', { attachmentIds: [mine] })).toThrow(/附件/);
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM messages')!.n).toBe(1);
    expect(db.get<{ message_count: number }>('SELECT message_count FROM topics WHERE id = ?', generalTopic)!.message_count).toBe(1);
  });

  test('quote: anchor stored without `redacted`, anchorState starts ok', async () => {
    const p = await paper();
    const m = repo.insert({
      container: { kind: 'topic', topicId: p.topicId }, authorId: alice, kind: 'quote', body: 'look',
      anchor: { ...anchor(p.id, p.main), redacted: true },
    });
    expect(m.anchor).toEqual(anchor(p.id, p.main));
    expect(m.anchorState).toBe('ok');
  });

  test('system message with a system key', () => {
    const ev = { type: 'topic_renamed' as const, from: 'a', to: 'b', by: alice };
    const m = repo.insert({ container: { kind: 'topic', topicId: generalTopic }, authorId: null, kind: 'system', body: '', system: ev, systemKey: 'k1' });
    expect(m.system).toEqual(ev);
    expect(repo.bySystemKey('k1')!.id).toBe(m.id);
    expect(repo.bySystemKey('nope')).toBeNull();
  });

  test('thread message: container carries the project, thread counters move', async () => {
    const p = await paper();
    const t = newThread(p.id, p.main);
    const m = repo.insert({ container: { kind: 'thread', threadId: t, projectId: p.id }, authorId: bob, kind: 'text', body: 'c' });
    expect(m.container).toEqual({ kind: 'thread', threadId: t, projectId: p.id });
    expect(db.get('SELECT channel_id, topic_id FROM messages WHERE id = ?', m.id)).toEqual({ channel_id: null, topic_id: null });
    expect(db.get('SELECT message_count, last_message_at FROM comment_threads WHERE id = ?', t)).toEqual({ message_count: 1, last_message_at: m.createdAt });
  });

  test('unknown topic or thread → not_found', () => {
    expect(() => text(9999)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(() => repo.insert({ container: { kind: 'thread', threadId: 9999, projectId: 1 }, authorId: alice, kind: 'text', body: 'x' }))
      .toThrow(expect.objectContaining({ code: 'not_found' }));
  });
});

describe('paging (§4.1)', () => {
  let ids: number[];
  beforeEach(() => {
    ids = [];
    for (let i = 0; i < 10; i++) {
      ids.push(text(generalTopic, `g${i}`).id);
      text(topicB, `b${i}`);                      // interleaved ids from another topic
    }
  });
  const bodies = (p: { messages: { body: string }[] }) => p.messages.map(m => m.body);

  test('latest page', () => {
    const p = repo.listByTopic(generalTopic, { limit: 3 });
    expect(bodies(p)).toEqual(['g7', 'g8', 'g9']);
    expect([p.hasMoreBefore, p.hasMoreAfter]).toEqual([true, false]);
    expect(repo.listByTopic(generalTopic, { limit: 50 }).hasMoreBefore).toBe(false);
  });

  test('before', () => {
    const p = repo.listByTopic(generalTopic, { before: ids[5]!, limit: 3 });
    expect(bodies(p)).toEqual(['g2', 'g3', 'g4']);
    expect([p.hasMoreBefore, p.hasMoreAfter]).toEqual([true, true]);
    const first = repo.listByTopic(generalTopic, { before: ids[2]!, limit: 3 });
    expect(bodies(first)).toEqual(['g0', 'g1']);
    expect([first.hasMoreBefore, first.hasMoreAfter]).toEqual([false, true]);
  });

  test('after', () => {
    const p = repo.listByTopic(generalTopic, { after: ids[5]!, limit: 3 });
    expect(bodies(p)).toEqual(['g6', 'g7', 'g8']);
    expect([p.hasMoreBefore, p.hasMoreAfter]).toEqual([true, true]);
    const last = repo.listByTopic(generalTopic, { after: ids[7]!, limit: 3 });
    expect(bodies(last)).toEqual(['g8', 'g9']);
    expect([last.hasMoreBefore, last.hasMoreAfter]).toEqual([true, false]);
    const none = repo.listByTopic(generalTopic, { after: ids[9]!, limit: 3 });
    expect([none.messages.length, none.hasMoreBefore, none.hasMoreAfter]).toEqual([0, true, false]);
  });

  test('around = target + floor(limit/2) older + the rest newer', () => {
    const p = repo.listByTopic(generalTopic, { around: ids[5]!, limit: 5 });
    expect(bodies(p)).toEqual(['g3', 'g4', 'g5', 'g6', 'g7']);
    expect([p.hasMoreBefore, p.hasMoreAfter]).toEqual([true, true]);
    const edge = repo.listByTopic(generalTopic, { around: ids[0]!, limit: 4 });
    expect(bodies(edge)).toEqual(['g0', 'g1']);
    expect([edge.hasMoreBefore, edge.hasMoreAfter]).toEqual([false, true]);
    const even = repo.listByTopic(generalTopic, { around: ids[9]!, limit: 4 });
    expect(bodies(even)).toEqual(['g7', 'g8', 'g9']);
    expect([even.hasMoreBefore, even.hasMoreAfter]).toEqual([true, false]);
  });

  test('channel timeline spans topics; limit is clamped to 1..100', () => {
    const p = repo.listByChannel(channelId, { limit: 4 });
    expect(bodies(p)).toEqual(['g8', 'b8', 'g9', 'b9']);
    expect(repo.listByChannel(channelId, { limit: 0 }).messages).toHaveLength(1);
    expect(repo.listByChannel(channelId, { limit: 1000 }).messages).toHaveLength(20);
  });
});

describe('quotes, threads, updates', () => {
  test('listQuotes by project and by file; moved and deleted quotes are left out', async () => {
    const p = await paper();
    const q = (fileId: number, body: string) => repo.insert({
      container: { kind: 'topic', topicId: p.topicId }, authorId: alice, kind: 'quote', body, anchor: anchor(p.id, fileId),
    });
    const a = q(p.main, 'a');
    const b = q(p.other, 'b');
    const c = q(p.main, 'c');
    const d = q(p.main, 'd');
    repo.update(c.id, { deletedAt: 5 });
    repo.moveToThread(d.id, newThread(p.id, p.main));
    expect(repo.listQuotes(p.id).map(m => m.id)).toEqual([a.id, b.id]);
    expect(repo.listQuotes(p.id, p.main).map(m => m.id)).toEqual([a.id]);
    expect(repo.listQuotes(p.id + 1)).toEqual([]);
  });

  test('update: body, edit time, anchor state; soft delete clears the body, attachments and mentions', () => {
    const m = text(generalTopic, 'draft', { mentions: [bob] });
    expect(repo.update(m.id, { body: 'final', editedAt: 77 })).toMatchObject({ body: 'final', editedAt: 77 });
    const del = repo.update(m.id, { deletedAt: 88 });
    expect(del).toMatchObject({ body: '', deleted: true, mentions: [] });
    expect(db.get<{ body: string }>('SELECT body FROM messages WHERE id = ?', m.id)!.body).toBe('');
    expect(() => repo.update(424242, { body: 'x' })).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  test('moveToThread: leaves the topic (counters, last and pinned message) and joins the thread', async () => {
    const p = await paper();
    const first = text(p.topicId, 'first');
    const quote = repo.insert({
      container: { kind: 'topic', topicId: p.topicId }, authorId: alice, kind: 'quote', body: 'q', anchor: anchor(p.id, p.main),
    });
    db.run('UPDATE topics SET pinned_message_id = ? WHERE id = ?', quote.id, p.topicId);
    const t = newThread(p.id, p.main);
    const moved = repo.moveToThread(quote.id, t);
    expect(moved.container).toEqual({ kind: 'thread', threadId: t, projectId: p.id });
    expect(db.get('SELECT topic_id, channel_id, thread_id FROM messages WHERE id = ?', quote.id)).toEqual({ topic_id: null, channel_id: null, thread_id: t });
    expect(db.get('SELECT message_count, last_message_id, pinned_message_id FROM topics WHERE id = ?', p.topicId))
      .toEqual({ message_count: 1, last_message_id: first.id, pinned_message_id: null });
    expect(db.get<{ message_count: number }>('SELECT message_count FROM comment_threads WHERE id = ?', t)!.message_count).toBe(1);
    expect(repo.listByThread(t).map(m => m.id)).toEqual([quote.id]);
  });

  test('retargetTopic moves channel_id with the topic', () => {
    const m = text(topicB);
    const other = insertChannel(db, alice);
    db.run('UPDATE topics SET channel_id = ? WHERE id = ?', other.id, topicB);
    repo.retargetTopic(topicB, other.id);
    expect(repo.listByChannel(other.id, { limit: 10 }).messages.map(x => x.id)).toEqual([m.id]);
  });

  test('toggleReaction adds then removes; groups by emoji in reaction order', () => {
    const m = text(generalTopic);
    repo.toggleReaction(m.id, alice, '👍');
    repo.toggleReaction(m.id, bob, '🎉');
    const r = repo.toggleReaction(m.id, bob, '👍');
    expect(r.reactions).toEqual([{ emoji: '👍', userIds: [alice, bob] }, { emoji: '🎉', userIds: [bob] }]);
    expect(repo.toggleReaction(m.id, alice, '👍').reactions).toEqual([{ emoji: '🎉', userIds: [bob] }, { emoji: '👍', userIds: [bob] }]);
    expect(() => repo.toggleReaction(31337, alice, 'x')).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  test('promotedThread summary: replies, participants, resolved, plain preview', async () => {
    const p = await paper();
    const t = newThread(p.id, p.main);
    const post = (by: number, body: string) =>
      repo.insert({ container: { kind: 'thread', threadId: t, projectId: p.id }, authorId: by, kind: 'text', body });
    post(alice, '**This** is the [first](http://x) comment, which is quite a bit longer than sixty-four characters');
    post(bob, 'reply');
    const promoted = repo.insert({
      container: { kind: 'topic', topicId: p.topicId }, authorId: bob, kind: 'quote', body: 'see', anchor: anchor(p.id, p.main), promotedThreadId: t,
    });
    expect(promoted.promotedThread).toEqual({
      replyCount: 1, participantIds: [alice, bob], resolved: false,
      preview: 'This is the first comment, which is quite a bit longer than six…',
    });
    expect(Array.from(promoted.promotedThread!.preview)).toHaveLength(64);
    db.run('UPDATE comment_threads SET resolved_at = 1 WHERE id = ?', t);
    post(alice, 'another');
    expect(repo.get(promoted.id)!.promotedThread).toMatchObject({ replyCount: 2, resolved: true });
  });
});

test('plainText', () => {
  expect(plainText('# Title\n- item `code` and _em_ ~~gone~~\n\n> quote $x^2$', 200)).toBe('Title item code and em gone quote $x^2$');
  expect(plainText('![alt](u) [t](v)', 200)).toBe('alt t');
  expect(plainText('一二三四五', 3)).toBe('一二…');
});
