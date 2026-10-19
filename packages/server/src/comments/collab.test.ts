// §9.5 #15 end to end: a Node HocuspocusProvider edits the file, WP3's onStoreDocument hands the stored
// Y.Doc to the anchor check, and the thread and quote states follow — detached after the deletion, back
// after an undo, re-attached after a cut and paste elsewhere, 'modified' after an edit inside the quote.
// It runs on WP3's real collab module (/collab and the store hook); a server that cannot sync the document
// fails the setup instead of skipping.

import { YDOC_TEXT } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { fakeServices, FakeChannels } from '../testing/fakes.ts';
import { startTestServer, waitFor, type DocConnection, type TestServer, type TestUser } from '../testing/server.ts';
import type { Deps } from '../contracts.ts';
import { DbProjects, lateMessageRepo } from './test-support.ts';

const TEXT = '\\section{Intro}\nThe quick brown fox jumps over the lazy dog.\nA second line of text.\n';
const QUOTE = 'quick brown fox';
/** Hocuspocus stores 2 s after the last change, at the latest after 10 s (§3.4). */
const STORE_WAIT_MS = 15_000;

describe('anchor check through a real provider (§9.5 #15)', () => {
  let s: TestServer | null = null;
  let deps: Deps;
  let alice: TestUser;
  let conn: DocConnection;
  let channels: FakeChannels;
  let projectId = 0;
  let topicId = 0;
  let fileId = 0;

  beforeAll(async () => {
    const f = fakeServices();
    channels = new FakeChannels({ messages: lateMessageRepo(() => deps.messages) });
    s = await startTestServer({
      // Real collab (WP3) and comments (WP8); projects answered from the database; everything else faked.
      overrides: {
        auth: f.auth, channels, projects: new DbProjects(() => deps.db), compile: f.compile, history: f.history, netStats: f.netStats,
      },
      mount: (_app, d) => {
        deps = d;
      },
    });
    alice = await s.createUser();
    const p = await s.createProject(alice, { files: { 'main.tex': TEXT } });
    projectId = p.id;
    topicId = p.topicId;
    fileId = p.files.find(x => x.path === 'main.tex')!.id;
    conn = await s.connectDoc(alice, `file:${fileId}`);
  }, 30_000);

  afterAll(async () => {
    conn?.destroy();
    await s?.close();
  });

  const row = (id: number) => deps.db.get<{ detached_at: number | null }>(`SELECT detached_at FROM comment_threads WHERE id = ?`, id)!;
  const quoteState = (id: number) => deps.messages.get(id)!.anchorState;
  const refreshes = (id: number) => channels.callsOf('publishMessageUpdated').filter(([m]) => m === id).length;

  test('delete → detached; undo → attached; cut and paste elsewhere → re-attached; quotes detached / ok / modified', async () => {
    const text = conn.text;
    const doc = conn.doc;
    const at = TEXT.indexOf(QUOTE);
    const anchor = (from: number, to: number) => ({
      from: Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from, 0))).toString('base64'),
      to: Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, to, -1))).toString('base64'),
    });
    const events = await s!.events(alice);
    await events.next('hello');

    const thread = (await alice.api('POST /api/projects/:projectId/threads', { projectId },
      { fileId, ...anchor(at, at + QUOTE.length), quotedText: QUOTE, lineHint: 2, body: 'hm', clientNonce: 'c1' })).thread;
    const quote = deps.messages.insert({
      container: { kind: 'topic', topicId }, authorId: alice.id, kind: 'quote', body: 'q',
      anchor: { projectId, fileId, pathHint: 'main.tex', lineHint: 2, lineEnd: 2, ...anchor(at, at + QUOTE.length), quotedText: QUOTE, section: null, sha: null },
    });
    await events.next('thread.upsert');

    const undo = new Y.UndoManager(text);
    doc.transact(() => text.delete(at, QUOTE.length));
    undo.stopCapturing();
    await waitFor(() => row(thread.id).detached_at !== null, STORE_WAIT_MS, 'thread detached after the deletion');
    expect((await events.next('thread.upsert', STORE_WAIT_MS)).thread).toMatchObject({ id: thread.id, detachedAt: expect.any(Number) });
    await waitFor(() => quoteState(quote.id) === 'detached', STORE_WAIT_MS, 'quote detached');
    const afterDelete = refreshes(quote.id);
    expect(afterDelete).toBeGreaterThanOrEqual(1);

    undo.undo();
    await waitFor(() => row(thread.id).detached_at === null, STORE_WAIT_MS, 'thread attached again after the undo');
    await waitFor(() => quoteState(quote.id) === 'ok', STORE_WAIT_MS, 'quote ok after the undo');
    expect(refreshes(quote.id)).toBeGreaterThan(afterDelete);

    doc.transact(() => text.insert(at + 2, 'ZZ'));
    await waitFor(() => quoteState(quote.id) === 'modified', STORE_WAIT_MS, 'quote modified');

    // Cut the (now edited) sentence part and paste the original words elsewhere: unique text → re-attached.
    const now = text.toString();
    const start = now.indexOf('quZZick brown fox');
    doc.transact(() => text.delete(start, 'quZZick brown fox'.length));
    await waitFor(() => row(thread.id).detached_at !== null, STORE_WAIT_MS, 'thread detached after the cut');
    doc.transact(() => text.insert(text.toString().indexOf('A second'), `${QUOTE} `));
    await waitFor(() => row(thread.id).detached_at === null, STORE_WAIT_MS, 'thread re-attached after the paste');
    expect(text.toString()).toContain(`${QUOTE} A second`);
    expect(doc.getText(YDOC_TEXT)).toBe(text);
    events.close();
  }, 90_000);
});
