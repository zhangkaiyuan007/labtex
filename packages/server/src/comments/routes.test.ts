// #64–69 over HTTP on a real core (startTestServer) with the real comments module and WP0's fakes for the
// modules that are not built yet: the permission table (§9.2) for every route, and the acceptance items
// that are about the wire — 422 for bad anchors, who receives thread.upsert and mention.

import { YDOC_TEXT, type CreateThread } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { Db } from '../contracts.ts';
import { describeProjectRoutes, type ProjectFixture, uncoveredRoutes } from '../testing/permissions.ts';
import { startTestServer, type TestServer, type TestUser } from '../testing/server.ts';
import { encodeAnchorPosition } from './codec.ts';
import { anchorIn, commentsTestServices } from './test-support.ts';

// Anchors only need to decode as relative positions to be accepted; whether they resolve is the store
// check's business (detach.test.ts).
const doc = new Y.Doc();
doc.getText(YDOC_TEXT).insert(0, 'Hello there, general text.\n');
const ANCHOR = anchorIn(doc, 0, 5);
let nonce = 0;

function createBody(fileId: number, body = 'a comment'): CreateThread {
  return { fileId, ...ANCHOR, quotedText: 'Hello', lineHint: 1, body, clientNonce: `n${++nonce}` };
}

/** A thread started by `createdBy` on the fixture's main.tex, inserted directly (permission cases need many). */
function seedThread(db: Db, fx: ProjectFixture, createdBy: number = fx.users.owner.id): number {
  const id = db.run(
    `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
     VALUES (?, ?, ?, ?, 'Hello', 1, 'main.tex', ?, 0, 0)`,
    fx.project.id, fx.mainFileId, Buffer.from(ANCHOR.from, 'base64'), Buffer.from(ANCHOR.to, 'base64'), createdBy).lastInsertRowid;
  db.run(`INSERT INTO messages(thread_id, author_id, kind, body, created_at) VALUES (?, ?, 'text', 'first', 0)`, id, createdBy);
  return id;
}

const fakes = commentsTestServices();
const opts = { overrides: fakes.overrides, mount: fakes.mount };

describeProjectRoutes('WP8 comment routes × owner/editor/commenter/viewer/nonmember/guest/admin', [
  { route: 'GET /api/projects/:projectId/threads', params: fx => ({ projectId: fx.project.id }), body: () => ({ status: 'all' }) },
  { route: 'POST /api/projects/:projectId/threads', params: fx => ({ projectId: fx.project.id }), body: fx => createBody(fx.mainFileId) },
  // Comments stay open on archived papers (§4.3: only file, settings, history and invites are frozen).
  { route: 'POST /api/projects/:projectId/threads', params: fx => ({ projectId: fx.project.id }), body: fx => createBody(fx.mainFileId), archived: true },
  { route: 'POST /api/threads/:threadId/messages', params: fx => ({ threadId: seedThread(fx.server.deps.db, fx) }), body: () => ({ body: 'reply', clientNonce: `r${++nonce}` }) },
  // Resolving someone else's thread is moderation: the commenter is refused (the owner started it).
  { route: 'PATCH /api/threads/:threadId', params: fx => ({ threadId: seedThread(fx.server.deps.db, fx) }), body: () => ({ resolved: true }), expect: { commenter: 403 } },
  { route: 'PATCH /api/threads/:threadId', params: fx => ({ threadId: seedThread(fx.server.deps.db, fx) }),
    body: fx => ({ anchor: { fileId: fx.mainFileId, pathHint: 'main.tex', lineHint: 1, lineEnd: 1, ...ANCHOR, quotedText: 'Hello', section: null } }),
    expect: { commenter: 403 } },
  { route: 'DELETE /api/threads/:threadId', params: fx => ({ threadId: seedThread(fx.server.deps.db, fx) }), expect: { commenter: 403 } },
  { route: 'POST /api/threads/:threadId/promote', params: fx => ({ threadId: seedThread(fx.server.deps.db, fx) }), body: () => ({ note: 'look' }) },
], opts);

describe('comment routes on the wire', () => {
  const f = commentsTestServices();
  let s: TestServer;
  let owner: TestUser;
  let editor: TestUser;
  let commenter: TestUser;
  let viewer: TestUser;
  let outsider: TestUser;
  let projectId: number;
  let topicId: number;
  let mainFileId: number;

  beforeAll(async () => {
    s = await startTestServer({ overrides: f.overrides, mount: f.mount });
    owner = await s.createUser();
    editor = await s.createUser();
    commenter = await s.createUser();
    viewer = await s.createUser();
    outsider = await s.createUser();
    const ch = await s.createChannel(owner, { visibility: 'private' });
    const p = await s.createProject(owner, { channelId: ch.id, files: { 'main.tex': 'Hello there, general text.\n' } });
    projectId = p.id;
    topicId = p.topicId;
    mainFileId = p.files.find(x => x.path === 'main.tex')!.id;
    s.addProjectMember(projectId, editor, 'editor');
    s.addProjectMember(projectId, commenter, 'commenter');
    s.addProjectMember(projectId, viewer, 'viewer');
  });

  afterAll(async () => {
    await s?.close();
  });

  test('every comment route is in the permission table', () => {
    const covered = [
      'GET /api/projects/:projectId/threads', 'POST /api/projects/:projectId/threads', 'POST /api/threads/:threadId/messages',
      'PATCH /api/threads/:threadId', 'DELETE /api/threads/:threadId', 'POST /api/threads/:threadId/promote',
    ] as const;
    expect(uncoveredRoutes(s, covered).filter(k => k.includes('thread'))).toEqual([]);
  });

  test('anchors that are not base64 relative positions are 422', async () => {
    for (const bad of ['@@@@', 'AAA', 'AAA=', '////']) {
      const res = await commenter.fetch(`/api/projects/${projectId}/threads`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...createBody(mainFileId), from: bad }),
      });
      expect(res.status, bad).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid');
    }
    expect(s.deps.db.get(`SELECT count(*) AS n FROM comment_threads WHERE project_id = ?`, projectId)).toEqual({ n: 0 });
  });

  test('a commenter comments but cannot resolve others\' threads; an editor moderates', async () => {
    const mine = (await commenter.api('POST /api/projects/:projectId/threads', { projectId }, createBody(mainFileId))).thread;
    const theirs = (await owner.api('POST /api/projects/:projectId/threads', { projectId }, createBody(mainFileId))).thread;
    await expect(commenter.api('PATCH /api/threads/:threadId', { threadId: theirs.id }, { resolved: true })).rejects.toMatchObject({ code: 'forbidden' });
    expect((await commenter.api('PATCH /api/threads/:threadId', { threadId: mine.id }, { resolved: true })).thread.resolvedBy).toBe(commenter.id);
    expect((await editor.api('PATCH /api/threads/:threadId', { threadId: theirs.id }, { resolved: true })).thread.resolvedBy).toBe(editor.id);
    await expect(viewer.api('POST /api/projects/:projectId/threads', { projectId }, createBody(mainFileId))).rejects.toMatchObject({ code: 'forbidden' });
    const listed = (await viewer.api('GET /api/projects/:projectId/threads', { projectId }, { status: 'resolved' })).threads.map(t => t.id);
    expect(listed).toEqual(expect.arrayContaining([mine.id, theirs.id]));
  });

  test('thread.upsert reaches the project audience only; a mention without comment.read is not delivered', async () => {
    const vEvents = await s.events(viewer);
    const oEvents = await s.events(outsider);
    const eEvents = await s.events(editor);
    await Promise.all([vEvents.next('hello'), oEvents.next('hello'), eEvents.next('hello')]);

    const t = (await commenter.api('POST /api/projects/:projectId/threads', { projectId }, createBody(mainFileId))).thread;
    expect((await vEvents.next('thread.upsert')).thread.id).toBe(t.id);
    const r = await commenter.api('POST /api/threads/:threadId/messages', { threadId: t.id },
      { body: `@${editor.username} @${outsider.username} 看这里`, clientNonce: `m${++nonce}` });
    expect(r.ignoredMentions).toEqual([outsider.id]);
    expect(await eEvents.next('mention')).toEqual({
      type: 'mention', messageId: r.message.id, container: { kind: 'thread', threadId: t.id, projectId }, channelId: null, by: commenter.id,
    });
    expect((await vEvents.next('message.created')).message.id).toBe(t.messages[0]!.id);
    // The outsider's stream got nothing about this paper.
    await expect(oEvents.next('thread.upsert', 300)).rejects.toThrow(/no 'thread.upsert'/);
    await expect(oEvents.next('mention', 50)).rejects.toThrow(/no 'mention'/);
    for (const e of [vEvents, oEvents, eEvents]) e.close();
  });

  test('promote → a quote message in the paper topic with the promoted thread pill', async () => {
    const t = (await commenter.api('POST /api/projects/:projectId/threads', { projectId }, createBody(mainFileId, 'first'))).thread;
    await editor.api('POST /api/threads/:threadId/messages', { threadId: t.id }, { body: 'second', clientNonce: `p${++nonce}` });
    const { message } = await commenter.api('POST /api/threads/:threadId/promote', { threadId: t.id }, { note: '请大家讨论' });
    expect(message).toMatchObject({
      kind: 'quote', container: { kind: 'topic', topicId }, promotedThreadId: t.id, body: '请大家讨论',
      promotedThread: { replyCount: 1, participantIds: [commenter.id, editor.id], resolved: false, preview: 'first' },
    });
    const after = (await viewer.api('GET /api/projects/:projectId/threads', { projectId }, {})).threads.find(x => x.id === t.id)!;
    expect(after.promotedMessageId).toBe(message.id);
    expect(encodeAnchorPosition(Buffer.from(message.anchor!.from, 'base64'))).toBe(t.from);
  });

  test('the digest line of the paper topic merges one person\'s comments', async () => {
    const before = s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM messages WHERE topic_id = ? AND kind = 'system'`, topicId)!.n;
    const who = await s.createUser();
    s.addProjectMember(projectId, who, 'commenter');
    for (let i = 0; i < 3; i++) await who.api('POST /api/projects/:projectId/threads', { projectId }, createBody(mainFileId));
    const rows = s.deps.db.all<{ system: string }>(`SELECT system FROM messages WHERE topic_id = ? AND kind = 'system' ORDER BY id`, topicId);
    const mine = rows.map(r => JSON.parse(r.system)).filter(e => e.userId === who.id);
    // Three requests take milliseconds; only a 5-minute boundary falling in between could split the line.
    expect(mine.reduce((n, e) => n + e.count, 0)).toBe(3);
    expect(mine.length).toBeLessThanOrEqual(2);
    if (mine.length === 1) expect(mine[0]).toMatchObject({ type: 'comments_digest', action: 'added', count: 3, rev: 3 });
    expect(rows.length).toBe(before + mine.length);
  });
});
