// The server-side anchor check (ARCH §8.7, §9.5 #15) on real Y.Docs: a "client" document edits and undoes,
// a synced "server" document is what each store hands to the check — exactly the replica on which Yjs'
// followUndoneDeletions does not help, so re-attachment has to come from the quoted text.

import type * as T from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { setLogSink } from '../log.ts';
import { insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { absoluteOffset, decodeAnchorPosition } from './codec.ts';
import { judgeQuote, judgeThread, uniqueOccurrence } from './detach.ts';
import { CommentsModule } from './service.ts';
import { anchorIn, syncedDocs, unitDeps, type UnitDeps } from './test-support.ts';

const TEXT = '\\section{Intro}\nThe quick brown fox jumps over the lazy dog.\nA second line of text.\n';
const QUOTE = 'quick brown fox';

function range(text: string, needle: string): [number, number] {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`"${needle}" not in text`);
  return [at, at + needle.length];
}

function bytes(a: { from: string; to: string }): { from: Uint8Array; to: Uint8Array } {
  return { from: decodeAnchorPosition(a.from)!, to: decodeAnchorPosition(a.to)! };
}

describe('judgeThread / judgeQuote (pure)', () => {
  test('attached; collapsed after a deletion; re-attached in place after an undo on another replica', () => {
    const { server, client, destroy } = syncedDocs(TEXT);
    const ctext = client.getText('content');
    const a = anchorIn(client, ...range(TEXT, QUOTE));
    const stext = () => server.getText('content').toString();
    expect(judgeThread(server, stext(), { ...bytes(a), quotedText: QUOTE })).toEqual({ kind: 'attached', from: 4 + 16, to: 4 + 16 + QUOTE.length });

    const undo = new Y.UndoManager(ctext);
    const [f, t] = range(TEXT, QUOTE);
    ctext.delete(f, t - f);
    undo.stopCapturing();
    expect(judgeThread(server, stext(), { ...bytes(a), quotedText: QUOTE })).toEqual({ kind: 'detached' });
    expect(judgeQuote(server, stext(), { ...a, quotedText: QUOTE })).toEqual({ state: 'detached', reattach: null });

    undo.undo();
    // The server's copy still resolves the anchor collapsed: only the quoted text is back.
    expect(absoluteOffset(server, bytes(a).from)).toBe(absoluteOffset(server, bytes(a).to));
    expect(judgeThread(server, stext(), { ...bytes(a), quotedText: QUOTE })).toEqual({ kind: 'reattached', from: f, to: t, how: 'collapsed' });
    expect(judgeQuote(server, stext(), { ...a, quotedText: QUOTE })).toEqual({ state: 'ok', reattach: { from: f, to: t } });
    destroy();
  });

  test('typed inside, deleted, undone on another replica: the range is repaired to the restored text (final review #4)', () => {
    const { server, client, destroy } = syncedDocs(TEXT);
    const ctext = client.getText('content');
    const [f] = range(TEXT, QUOTE);
    const a = anchorIn(client, f, f + QUOTE.length);
    ctext.insert(f + 'quick '.length, 'very ');
    const undo = new Y.UndoManager(ctext);
    const sentence = range(ctext.toString(), 'The quick very brown fox jumps over the lazy dog.');
    ctext.delete(sentence[0], sentence[1] - sentence[0]);
    undo.stopCapturing();
    undo.undo();
    const stext = server.getText('content').toString();
    const [rf, rt] = range(stext, 'quick very brown fox');
    // This replica resolves the anchor to a wrong, non-collapsed range …
    const from = absoluteOffset(server, bytes(a).from)!;
    const to = absoluteOffset(server, bytes(a).to)!;
    expect(from < to && stext.slice(from, to) !== 'quick very brown fox').toBe(true);
    // … which the check repairs to what the undoing client sees.
    expect(judgeThread(server, stext, { ...bytes(a), quotedText: QUOTE })).toEqual({ kind: 'reattached', from: rf, to: rt, how: 'repaired' });
    expect(judgeQuote(server, stext, { ...a, quotedText: QUOTE })).toEqual({ state: 'modified', reattach: { from: rf, to: rt } });
    // Once rewritten at the repaired range, the anchor is simply attached again (no repair loop).
    const fixed = anchorIn(server, rf, rt);
    expect(judgeThread(server, stext, { ...bytes(fixed), quotedText: QUOTE })).toEqual({ kind: 'attached', from: rf, to: rt });
    destroy();
  });

  test('quotes: modified when the text inside changes, ok again when it is restored', () => {
    const { server, client, destroy } = syncedDocs(TEXT);
    const a = anchorIn(client, ...range(TEXT, QUOTE));
    const [f] = range(TEXT, QUOTE);
    client.getText('content').insert(f + 5, 'XX');
    const s = server.getText('content').toString();
    expect(judgeQuote(server, s, { ...a, quotedText: QUOTE }).state).toBe('modified');
    client.getText('content').delete(f + 5, 2);
    expect(judgeQuote(server, server.getText('content').toString(), { ...a, quotedText: QUOTE }).state).toBe('ok');
    destroy();
  });

  test('a cut-and-paste elsewhere re-attaches by the unique quoted text (≥ 8 characters)', () => {
    const { server, client, destroy } = syncedDocs(TEXT);
    const ctext = client.getText('content');
    const a = anchorIn(client, ...range(TEXT, QUOTE));
    const [f, t] = range(TEXT, QUOTE);
    ctext.delete(f, t - f);
    ctext.insert(ctext.toString().indexOf('second'), `${QUOTE} `);
    const s = server.getText('content').toString();
    const at = s.indexOf(QUOTE);
    expect(judgeThread(server, s, { ...bytes(a), quotedText: QUOTE })).toEqual({ kind: 'reattached', from: at, to: at + QUOTE.length, how: 'unique' });
    destroy();
  });

  test('no re-attachment by search for short quotes or quotes found twice, or when only other text is typed', () => {
    const { server, client, destroy } = syncedDocs('aa short bb\nfoo and foo and foo and x\n');
    const ctext = client.getText('content');
    const short = anchorIn(client, 3, 8);                 // 'short' (5 characters)
    const twice = anchorIn(client, 12, 19);               // 'foo and' — still there twice after the cut below
    ctext.delete(3, 5);
    ctext.insert(0, 'short ');
    let s = server.getText('content').toString();
    expect(judgeThread(server, s, { ...bytes(short), quotedText: 'short' })).toEqual({ kind: 'detached' });
    const i = ctext.toString().indexOf('foo and');
    ctext.delete(i, 7);
    s = server.getText('content').toString();
    expect(uniqueOccurrence(s, 'foo and')).toBeNull();
    expect(judgeThread(server, s, { ...bytes(twice), quotedText: 'foo and' })).toEqual({ kind: 'detached' });
    destroy();
  });

  test('typing different text at the collapse point does not re-attach; garbage positions are detached', () => {
    const { server, client, destroy } = syncedDocs(TEXT);
    const ctext = client.getText('content');
    const a = anchorIn(client, ...range(TEXT, QUOTE));
    const [f, t] = range(TEXT, QUOTE);
    ctext.delete(f, t - f);
    ctext.insert(f, 'slow red cat');
    expect(judgeThread(server, server.getText('content').toString(), { ...bytes(a), quotedText: QUOTE })).toEqual({ kind: 'detached' });
    const other = new Y.Doc();
    other.getText('content').insert(0, TEXT);
    const foreign = anchorIn(other, 4, 9);   // positions of a document the server never saw
    expect(judgeThread(server, server.getText('content').toString(), { ...bytes(foreign), quotedText: 'zzzz' })).toEqual({ kind: 'detached' });
    expect(judgeQuote(server, '', { from: '####', to: 'AA==', quotedText: 'x' }).state).toBe('detached');
    destroy();
  });

  test('a truncated quote is compared truncated and never re-attached', () => {
    const long = 'x'.repeat(5000);
    const { server, client, destroy } = syncedDocs(`${long}\n`);
    const a = anchorIn(client, 0, 5000);
    const quoted = `${'x'.repeat(3999)}…`;
    expect(judgeQuote(server, server.getText('content').toString(), { ...a, quotedText: quoted }).state).toBe('ok');
    client.getText('content').delete(0, 5000);
    client.getText('content').insert(0, long);
    expect(judgeThread(server, server.getText('content').toString(), { ...bytes(a), quotedText: quoted })).toEqual({ kind: 'detached' });
    destroy();
  });
});

describe('AnchorWatcher on the database (§9.5 #15)', () => {
  let deps: UnitDeps;
  let m: CommentsModule;
  let clock: number;
  let docs: ReturnType<typeof syncedDocs>;
  let projectId: number;
  let fileId: number;
  let topicId: number;
  let alice: number;

  beforeEach(async () => {
    deps = unitDeps();
    clock = 1_000_000;
    m = new CommentsModule(deps, { now: () => clock });
    m.start();
    alice = insertUser(deps.db).id;
    const ch = insertChannel(deps.db, alice);
    const p = await insertProject(deps.db, alice, { channelId: ch.id, files: { 'main.tex': TEXT, 'other.tex': 'x' } });
    projectId = p.id;
    topicId = p.topicId;
    fileId = p.files.find(f => f.path === 'main.tex')!.id;
    docs = syncedDocs(TEXT);
  });

  afterEach(() => {
    docs.destroy();
    deps.db.close();
  });

  const store = () => deps.docs.emitStored(projectId, fileId, docs.server);
  const threadRow = (id: number) => deps.db.get<{ detached_at: number | null }>(`SELECT detached_at FROM comment_threads WHERE id = ?`, id)!;
  const upserts = (id: number) => deps.events.ofType('thread.upsert').filter(e => e.thread.id === id).length;
  const updatedQuotes = (id: number) => deps.channels.callsOf('publishMessageUpdated').filter(([mid]) => mid === id).length;

  async function thread(): Promise<number> {
    const a = anchorIn(docs.client, ...range(TEXT, QUOTE));
    const t = await m.create(alice, projectId, { fileId, ...a, quotedText: QUOTE, lineHint: 2, body: 'tighten this', clientNonce: `n${Math.random()}` });
    return t.id;
  }

  function quote(): T.Message {
    const a = anchorIn(docs.client, ...range(TEXT, QUOTE));
    return deps.messages.insert({
      container: { kind: 'topic', topicId }, authorId: alice, kind: 'quote', body: 'see this',
      anchor: { projectId, fileId, pathHint: 'main.tex', lineHint: 2, lineEnd: 2, ...a, quotedText: QUOTE, section: null, sha: null },
    });
  }

  test('delete → detached (thread.upsert, quote detached); undo → attached again; edit inside → quote modified', async () => {
    const tid = await thread();
    const q = quote();
    const ctext = docs.client.getText('content');
    const undo = new Y.UndoManager(ctext);
    const [f, t] = range(TEXT, QUOTE);

    store();   // nothing changed yet: no events
    expect(upserts(tid)).toBe(1);   // the create itself
    expect(updatedQuotes(q.id)).toBe(0);

    ctext.delete(f, t - f);
    undo.stopCapturing();
    clock += 10;
    store();
    expect(threadRow(tid).detached_at).toBe(clock);
    expect(upserts(tid)).toBe(2);
    expect(deps.messages.get(q.id)!.anchorState).toBe('detached');
    expect(updatedQuotes(q.id)).toBe(1);

    undo.undo();
    store();
    expect(threadRow(tid).detached_at).toBeNull();
    expect(upserts(tid)).toBe(3);
    expect(deps.messages.get(q.id)!.anchorState).toBe('ok');
    expect(updatedQuotes(q.id)).toBe(2);
    // The stored positions were rewritten: they now resolve to the restored text on the server's replica.
    const row = deps.db.get<{ anchor_from: Uint8Array; anchor_to: Uint8Array }>(`SELECT anchor_from, anchor_to FROM comment_threads WHERE id = ?`, tid)!;
    expect([absoluteOffset(docs.server, row.anchor_from), absoluteOffset(docs.server, row.anchor_to)]).toEqual([f, t]);
    const qa = deps.messages.get(q.id)!.anchor!;
    expect([absoluteOffset(docs.server, decodeAnchorPosition(qa.from)!), absoluteOffset(docs.server, decodeAnchorPosition(qa.to)!)]).toEqual([f, t]);

    store();   // stable: no more events
    expect(upserts(tid)).toBe(3);
    expect(updatedQuotes(q.id)).toBe(2);

    ctext.insert(f + 3, 'ZZ');
    store();
    expect(deps.messages.get(q.id)!.anchorState).toBe('modified');
    expect(updatedQuotes(q.id)).toBe(3);
    expect(threadRow(tid).detached_at).toBeNull();
  });

  test('cut and paste elsewhere: the thread re-attaches without anyone moderating', async () => {
    const tid = await thread();
    const ctext = docs.client.getText('content');
    const [f, t] = range(TEXT, QUOTE);
    ctext.delete(f, t - f);
    store();
    expect(threadRow(tid).detached_at).not.toBeNull();
    ctext.insert(ctext.toString().indexOf('A second'), `${QUOTE} `);
    store();
    expect(threadRow(tid).detached_at).toBeNull();
    const view = m.list(alice, projectId, {}).find(x => x.id === tid)!;
    expect(view.detachedAt).toBeNull();
    expect(view.lineHint).toBe(3);
  });

  test('resolved threads are left alone; deleting the file detaches threads and quotes', async () => {
    const tid = await thread();
    const resolved = await thread();
    m.patch(alice, 'owner', resolved, { resolved: true });
    const q = quote();
    const [f, t] = range(TEXT, QUOTE);
    docs.client.getText('content').delete(f, t - f);
    store();
    expect(threadRow(resolved).detached_at).toBeNull();
    expect(threadRow(tid).detached_at).not.toBeNull();

    // A thread on the other file, then that file is deleted (file_id → NULL by the foreign key).
    const otherFile = deps.db.get<{ id: number }>(`SELECT id FROM files WHERE path = 'other.tex'`)!.id;
    const tOther = deps.db.run(
      `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
       VALUES (?, ?, x'01', x'02', 'x', 1, 'other.tex', ?, 0, 0)`, projectId, otherFile, alice).lastInsertRowid;
    deps.db.run(`UPDATE messages SET anchor_state = 'ok' WHERE id = ?`, q.id);
    deps.db.run(`DELETE FROM files WHERE id = ?`, fileId);
    deps.db.run(`DELETE FROM files WHERE id = ?`, otherFile);
    const before = upserts(tOther);
    deps.docs.emitTreeChanged(projectId);
    expect(threadRow(tOther).detached_at).toBe(clock);
    expect(upserts(tOther)).toBe(before + 1);
    expect(deps.messages.get(q.id)!.anchorState).toBe('detached');
    deps.docs.emitTreeChanged(projectId);   // idempotent
    expect(upserts(tOther)).toBe(before + 1);
  });

  test('a renamed file updates the path hint of its threads (announced once); a later deletion keeps it', async () => {
    const tid = await thread();
    const before = upserts(tid);
    deps.docs.emitTreeChanged(projectId);   // nothing moved: nothing announced
    expect(upserts(tid)).toBe(before);

    deps.db.run(`UPDATE files SET path = 'chapters/intro.tex' WHERE id = ?`, fileId);
    deps.docs.emitTreeChanged(projectId);
    expect(deps.db.get(`SELECT path_hint FROM comment_threads WHERE id = ?`, tid)).toEqual({ path_hint: 'chapters/intro.tex' });
    expect(deps.events.ofType('thread.upsert').filter(e => e.thread.id === tid).at(-1)!.thread.pathHint).toBe('chapters/intro.tex');
    expect(upserts(tid)).toBe(before + 1);
    deps.docs.emitTreeChanged(projectId);
    expect(upserts(tid)).toBe(before + 1);

    deps.db.run(`DELETE FROM files WHERE id = ?`, fileId);
    deps.docs.emitTreeChanged(projectId);
    expect(m.list(alice, projectId, {}).find(x => x.id === tid)).toMatchObject({ fileId: null, pathHint: 'chapters/intro.tex', detachedAt: clock });
  });

  test('a failing check is contained (WP3 store hook keeps working)', async () => {
    await thread();
    deps.messages.listQuotes = () => {
      throw new Error('boom');
    };
    const lines: string[] = [];
    const restore = setLogSink(l => lines.push(l));
    try {
      expect(() => store()).not.toThrow();
    } finally {
      restore();
    }
    expect(lines.join('\n')).toContain('anchor check (docStored) failed');
  });
});
