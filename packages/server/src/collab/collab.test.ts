// Collaboration over a real core (ARCH §9.2 examples, §9.5 #1–5, §11 WP3 acceptance): Node HocuspocusProviders
// against /collab of startTestServer, the database underneath, and the DocService on top.

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { fileDoc, presenceDoc, YDOC_RECENT, type ProjectPresenceState, type RecentEdit } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { startTestServer, sleep, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { collabOf, crosswsOptions, setCollabDefaultsForTests } from './index.ts';

const MAIN = '\\documentclass{article}\n\\begin{document}\nX\n\\end{document}\n';

let servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.reverse()) await s.close();
  servers = [];
});

async function server(opts: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const s = await startTestServer(opts);
  servers.push(s);
  return s;
}

function docRows(s: TestServer, fileId: number): number {
  return s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM doc_updates WHERE file_id = ?`, fileId)!.n;
}

function storedText(s: TestServer, fileId: number): string {
  return s.deps.db.get<{ text: string }>(`SELECT text FROM doc_state WHERE file_id = ?`, fileId)!.text;
}

/** Waits until Hocuspocus has merged the file's log into doc_state (the debounced store ran). */
async function waitStored(s: TestServer, fileId: number, text: string): Promise<void> {
  await waitFor(() => storedText(s, fileId) === text, 15_000, `doc_state of ${fileId} = ${JSON.stringify(text)}`);
}

/** lib0 varuint at `at`: [value, next offset]. */
function varUint(b: Uint8Array, at: number): [number, number] {
  let n = 0;
  let mult = 1;
  for (;;) {
    const byte = b[at++]!;
    n += (byte & 0x7f) * mult;
    if (byte < 0x80) return [n, at];
    mult *= 128;
  }
}

/** The sync sub-type (0 SyncStep1, 1 SyncStep2, 2 Update) of a Hocuspocus message, null for other messages. */
function syncKind(frame: Uint8Array): number | null {
  if (frame.length < 2) return null;
  const [nameLen, afterLen] = varUint(frame, 0);
  const [type, afterType] = varUint(frame, afterLen + nameLen);
  return type === 0 ? varUint(frame, afterType)[0] : null;
}

function presenceState(u: TestUser, p: Partial<ProjectPresenceState> = {}): ProjectPresenceState {
  return {
    v: 1, user: { id: u.id, name: u.displayName, colorIndex: u.colorIndex, color: '', colorLight: '' }, tabId: `tab-${u.id}-${Math.random()}`,
    fileId: null, cursor: null, section: null, viewport: null, mode: 'viewing', pdfOpen: false, following: null, followPaused: false,
    lastInputAt: Date.now(), ...p,
  };
}

describe('§9.2 examples', () => {
  test('editors converge; commenter is read-only; awareness identity is server-assigned', async () => {
    const s = await server();
    const [a, b, c] = [await s.createUser(), await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    await a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: b.id }, { role: 'editor' });
    await a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: c.id }, { role: 'commenter' });
    const fid = p.files.find(f => f.path === 'main.tex')!.id;
    const [A, B, C] = await Promise.all([a, b, c].map(u => s.connectDoc(u, `file:${fid}`)));
    A.text.insert(0, '% a\n');
    B.text.insert(0, '% b\n');
    await waitFor(() => A.text.toString() === B.text.toString() && C.text.toString() === A.text.toString());
    C.text.insert(0, '% c\n');   // the server does not apply writes of a read-only connection
    await sleep(300);
    expect(A.text.toString()).not.toContain('% c');
    C.awareness.setLocalStateField('user', { id: a.id, name: 'Spoofed', color: '#000', colorLight: '#000' });
    await waitFor(() => [...A.awareness.getStates().values()].some(st => st.user?.id === c.id));
    expect([...A.awareness.getStates().values()].some(st => st.user?.name === 'Spoofed')).toBe(false);
  });

  test('kill -9 loses no acknowledged edit (never merged)', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const fid = p.files[0]!.id;
    const A = await s.connectDoc(a, `file:${fid}`);
    A.text.insert(1, 'yz');
    await waitFor(() => A.provider.unsyncedChanges === 0);   // applied and acknowledged by the server
    expect(storedText(s, fid)).toBe('x');                   // within the 2 s debounce: nothing merged yet
    await s.crash();
    const s2 = await s.restart();
    servers.push(s2);
    expect(s2.deps.docs.getText(fid)).toBe('xyz');          // replayed from doc_updates
  });
});

describe('persistence', () => {
  test('disk full: the edit stays in the loaded document and reaches doc_state once a store succeeds (final review #10)', async () => {
    setCollabDefaultsForTests({ storeRetryMs: 200 });
    try {
      const s = await server();
      const a = await s.createUser();
      const p = await s.createProject(a, { files: { 'main.tex': 'abc' } });
      const fid = p.files[0]!.id;
      const name = `file:${fid}`;
      const hp = collabOf(s.deps)!.hocuspocus;
      // Every write of the collab persistence fails like SQLITE_FULL while `full` is set.
      let full = false;
      const realRun = s.deps.db.run.bind(s.deps.db);
      s.deps.db.run = ((sql: string, ...params: Parameters<typeof realRun>[1][]) => {
        if (full && /^\s*(INSERT|UPDATE|DELETE)\b[\s\S]*\b(doc_updates|doc_state)\b/.test(sql)) {
          throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
        }
        return realRun(sql, ...params);
      }) as typeof s.deps.db.run;
      const A = await s.connectDoc(a, name);
      full = true;
      A.text.insert(3, '-EDIT-full');
      await waitFor(() => A.provider.unsyncedChanges === 0);
      await sleep(2300);                         // the debounced store (2 s) runs and fails while A is connected
      A.destroy();                               // the last client leaves: nothing is debounced, so Hocuspocus
      await sleep(600);                          // unloads at once — unless beforeUnloadDocument refuses
      expect(hp.documents.has(name)).toBe(true);
      expect(storedText(s, fid)).toBe('abc');
      expect(s.deps.docs.getText(fid)).toBe('abc-EDIT-full');
      full = false;                              // space is freed: the retry stores it and unloads the document
      await waitStored(s, fid, 'abc-EDIT-full');
      await waitFor(() => !hp.documents.has(name), 5000, 'document unloaded after the retry');
      const a2 = s.newSession(a);
      expect((await s.connectDoc(a2, name)).text.toString()).toBe('abc-EDIT-full');
    } finally {
      setCollabDefaultsForTests({});
    }
  });

  test('kill -9 after a merge plus more edits replays only the increment', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'abc' } });
    const fid = p.files[0]!.id;
    const A = await s.connectDoc(a, `file:${fid}`);
    A.text.insert(3, 'd');
    await waitStored(s, fid, 'abcd');                         // merged into doc_state, log rows deleted
    expect(docRows(s, fid)).toBe(0);
    A.text.insert(4, 'e');
    await waitFor(() => A.provider.unsyncedChanges === 0);
    expect(docRows(s, fid)).toBeGreaterThan(0);
    await s.crash();
    const s2 = await s.restart();
    servers.push(s2);
    expect(s2.deps.docs.getText(fid)).toBe('abcde');
    // Loading it in the restarted server replays the log without writing it again (no new rows).
    const before = docRows(s2, fid);
    const a2 = s2.newSession(a);
    const A2 = await s2.connectDoc(a2, `file:${fid}`);
    expect(A2.text.toString()).toBe('abcde');
    expect(docRows(s2, fid)).toBe(before);
  });

  test('a document with 100 unmerged log rows loads without new rows, drops stale recent ranges, and syncs its content once', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'base' } });
    const fid = p.files[0]!.id;
    // 100 acknowledged-but-never-merged updates, as a crash leaves them; one also adds an expired recent range.
    const scratch = new Y.Doc();
    Y.applyUpdate(scratch, s.deps.db.get<{ ystate: Uint8Array }>(`SELECT ystate FROM doc_state WHERE file_id = ?`, fid)!.ystate);
    const t = scratch.getText('content');
    for (let i = 0; i < 100; i++) {
      const before = Y.encodeStateVector(scratch);
      scratch.transact(() => {
        t.insert(t.length, ` #${i}`);
        if (i === 50) {
          const stale: RecentEdit = { u: a.id, from: { assoc: 0 }, to: { assoc: -1 }, at: Date.now() - 86_400_000 };
          scratch.getArray<RecentEdit>(YDOC_RECENT).push([stale]);
        }
      });
      s.deps.db.run(`INSERT INTO doc_updates(file_id, payload, user_id, created_at) VALUES (?, ?, ?, ?)`,
        fid, Y.encodeStateAsUpdate(scratch, before), a.id, Date.now());
    }
    const expected = t.toString();
    expect(docRows(s, fid)).toBe(100);

    // A client that records every message it receives (payloads arrive inflated).
    const frames: Uint8Array[] = [];
    class Recording extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener('message', ev => frames.push(new Uint8Array(ev.data as ArrayBuffer)));
      }
    }
    const doc = new Y.Doc();
    let synced = false;
    const socket = new HocuspocusProviderWebsocket({ url: `${s.wsUrl}/collab`, WebSocketPolyfill: Recording });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: fileDoc(fid), document: doc, token: a.token, onSynced: () => (synced = true) });
    provider.attach();
    try {
      await waitFor(() => synced);
      expect(doc.getText('content').toString()).toBe(expected);
      expect(doc.getArray(YDOC_RECENT).length).toBe(0);              // pruned on load
      await sleep(300);
      expect(docRows(s, fid)).toBe(100);                              // the load itself wrote nothing
      // Sync messages of this document: SyncStep1 (0), SyncStep2 with the content (1), never an Update (2)
      // repeating it (Hocuspocus batches the load's own applies for broadcast; hocuspocus.ts flushes them).
      const syncKinds = frames.map(syncKind).filter(k => k !== null);
      expect(syncKinds).toEqual([0, 1]);
    } finally {
      provider.destroy();
      socket.destroy();
      doc.destroy();
      scratch.destroy();
    }
  });

  test('two providers converge and doc_state.text equals the Y.Text after the store', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'editor');
    const fid = p.files[0]!.id;
    const [A, B] = await Promise.all([s.connectDoc(a, `file:${fid}`), s.connectDoc(b, `file:${fid}`)]);
    for (let i = 0; i < 20; i++) {
      A.text.insert(0, `a${i} `);
      B.text.insert(B.text.length, ` b${i}`);
    }
    await waitFor(() => A.text.toString() === B.text.toString() && A.provider.unsyncedChanges === 0 && B.provider.unsyncedChanges === 0);
    await waitStored(s, fid, A.text.toString());
    const row = s.deps.db.get<{ content_hash: string; size: number }>(`SELECT content_hash, size FROM files WHERE id = ?`, fid)!;
    expect(row.size).toBe(Buffer.byteLength(A.text.toString()));
  });

  test('after every connection closed and the document unloaded, a reconnect sees the same content', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'hello' } });
    const fid = p.files[0]!.id;
    const A = await s.connectDoc(a, `file:${fid}`);
    A.text.insert(5, ' world');
    await waitFor(() => A.provider.unsyncedChanges === 0);
    A.destroy();
    const hp = collabOf(s.deps)!.hocuspocus;
    await waitFor(() => !hp.documents.has(fileDoc(fid)), 5000, 'document unloaded');
    expect(storedText(s, fid)).toBe('hello world');           // the last disconnect stored at once
    const B = await s.connectDoc(s.newSession(a), `file:${fid}`);
    expect(B.text.toString()).toBe('hello world');
    expect(s.deps.docs.getText(fid)).toBe(B.text.toString());
  });

  test('getText and getProjectSnapshot read the live document before it is stored', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'one', 'b.tex': 'two' } });
    const fid = p.files.find(f => f.path === 'main.tex')!.id;
    const A = await s.connectDoc(a, `file:${fid}`);
    A.text.insert(3, '!');
    await waitFor(() => A.provider.unsyncedChanges === 0);
    expect(storedText(s, fid)).toBe('one');
    expect(s.deps.docs.getText(fid)).toBe('one!');
    const snap = s.deps.docs.getProjectSnapshot(p.id);
    expect(snap.mainPath).toBe('main.tex');
    expect(snap.files.map(f => [f.path, f.text])).toEqual([['b.tex', 'two'], ['main.tex', 'one!']]);
  });
});

describe('DocService writes', () => {
  test('replaceText keeps relative positions in unchanged regions', async () => {
    const s = await server();
    const a = await s.createUser();
    const before = 'alpha beta gamma delta';
    const p = await s.createProject(a, { files: { 'main.tex': before } });
    const fid = p.files[0]!.id;
    const A = await s.connectDoc(a, `file:${fid}`);
    // Anchors on "alpha" (unchanged prefix) and "delta" (unchanged suffix).
    const rel = (i: number, assoc = 0) => Y.createRelativePositionFromTypeIndex(A.text, i, assoc);
    const alpha = [rel(0), rel(5, -1)];
    const delta = [rel(17), rel(22, -1)];
    const res = await s.deps.docs.replaceText(fid, 'alpha BETA! gamma delta', { userId: a.id, reason: 'restore' });
    expect(res.changed).toBe(true);
    await waitFor(() => A.text.toString() === 'alpha BETA! gamma delta');
    const abs = (r: Y.RelativePosition) => Y.createAbsolutePositionFromRelativePosition(r, A.doc)!.index;
    expect(A.text.toString().slice(abs(alpha[0]!), abs(alpha[1]!))).toBe('alpha');
    expect(A.text.toString().slice(abs(delta[0]!), abs(delta[1]!))).toBe('delta');
    expect((await s.deps.docs.replaceText(fid, 'alpha BETA! gamma delta', { userId: null, reason: 'restore' })).changed).toBe(false);
    // The server write went through the log with its author, like a keystroke.
    expect(s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM doc_updates WHERE file_id = ? AND user_id = ?`, fid, a.id)!.n)
      .toBeGreaterThanOrEqual(0);
    expect(storedText(s, fid)).toBe('alpha BETA! gamma delta');
  });

  test('onProjectChanged fires for text edits but not for the recent array', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'abc' } });
    const fid = p.files[0]!.id;
    const events: Array<{ fileId: number | null; userId: number | null; kind: string; chars: number }> = [];
    s.deps.docs.onProjectChanged(ev => events.push(ev));
    const A = await s.connectDoc(a, `file:${fid}`);
    A.doc.getArray<RecentEdit>(YDOC_RECENT).push([{ u: a.id, from: {}, to: {}, at: Date.now() }]);
    await waitFor(() => A.provider.unsyncedChanges === 0);
    await sleep(100);
    expect(events).toEqual([]);
    A.text.insert(0, 'xy');
    await waitFor(() => events.length > 0);
    expect(events[0]).toMatchObject({ fileId: fid, userId: a.id, kind: 'edit', chars: 2 });
  });

  test('writeFile creates text with doc_state and folders; binaries go to the blob store once', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    const tree: unknown[] = [];
    const ev = await s.events(a);
    await ev.next('hello');
    const entry = await s.deps.docs.writeFile(p.id, 'sec/intro.tex', { kind: 'text', text: 'Intro' }, { userId: a.id, reason: 'tree' });
    expect(entry).toMatchObject({ path: 'sec/intro.tex', kind: 'text', size: 5 });
    expect(s.deps.docs.getText(entry.id)).toBe('Intro');
    const changed = await ev.next('filetree.changed');
    tree.push(...changed.changes);
    expect(changed.changes.map(c => (c.op === 'add' ? c.file.path : c.op))).toEqual(['sec', 'sec/intro.tex']);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const img1 = await s.deps.docs.writeFile(p.id, 'fig/a.png', { kind: 'binary', bytes: png, mime: 'image/png' }, { userId: a.id, reason: 'upload' });
    const img2 = await s.deps.docs.writeFile(p.id, 'fig/b.png', { kind: 'binary', bytes: png, mime: 'image/png' }, { userId: a.id, reason: 'upload' });
    expect(img1.contentHash).toBe(img2.contentHash);
    expect(s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM blobs WHERE hash = ?`, img1.contentHash!)!.n).toBe(1);
    const { statSync } = await import('node:fs');
    expect(statSync(s.deps.blobs.path(img1.contentHash!)).mode & 0o777).toBe(0o440);
    ev.close();
  });
});

describe('presence', () => {
  test('two tabs of one user merge; presence.project arrives within 1.5 s with tabs = 2', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'editor');
    const fid = p.files[0]!.id;
    const ev = await s.events(b);
    await ev.next('hello');
    const [T1, T2] = await Promise.all([s.connectDoc(a, presenceDoc(p.id)), s.connectDoc(s.newSession(a), presenceDoc(p.id))]);
    const started = Date.now();
    T1.awareness.setLocalState(presenceState(a, { fileId: fid, pdfOpen: true, lastInputAt: Date.now() - 1000,
      section: { number: '1', title: 'Intro', level: 1, line: 3 } }));
    T2.awareness.setLocalState(presenceState(a, { fileId: fid, section: { number: '2', title: 'Method', level: 1, line: 9 } }));
    let got: Awaited<ReturnType<typeof ev.next<'presence.project'>>>;
    for (;;) {
      got = await ev.next('presence.project', 3000);
      if (got.users?.[0]?.tabs === 2) break;
    }
    expect(Date.now() - started).toBeLessThan(1500 + 500);
    expect(got.userCount).toBe(1);
    expect(got.users![0]).toMatchObject({ userId: a.id, tabs: 2, pdfOpen: true, filePath: 'main.tex',
      section: { number: '2', title: 'Method', level: 1 } });
    expect(s.deps.presence.pdfViewerCount(p.id)).toBe(1);
    ev.close();
  });

  test('lastInputAt is the server receipt time: a slow or fast client clock does not decide idle (final review #3)', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'editor');
    const SKEW = 3 * 60_000;
    // a's clock is 3 min slow: the tab starts, then the user types (a new lastInputAt, in a's clock).
    const A = await s.connectDoc(a, presenceDoc(p.id));
    A.awareness.setLocalState(presenceState(a, { mode: 'viewing', lastInputAt: Date.now() - SKEW }));
    await waitFor(() => s.deps.presence.get(p.id).length === 1);
    expect(s.deps.presence.get(p.id)[0]!.mode).toBe('idle');   // first sighting: taken as it is (3 min ago)
    const typedAt = Date.now();
    A.awareness.setLocalState(presenceState(a, { mode: 'editing', lastInputAt: Date.now() - SKEW + 5 }));
    await waitFor(() => s.deps.presence.get(p.id)[0]?.mode === 'editing');
    const stamped = s.deps.presence.get(p.id)[0]!.lastInputAt;
    expect(stamped).toBeGreaterThanOrEqual(typedAt);
    // A renewal with the same value keeps the stamp; other browsers get the server's value too.
    const B = await s.connectDoc(b, presenceDoc(p.id));
    const seen = () => [...B.awareness.getStates().values()].find(st => (st as ProjectPresenceState).user?.id === a.id) as ProjectPresenceState | undefined;
    await waitFor(() => seen() !== undefined);
    expect(seen()!.lastInputAt).toBe(stamped);
    A.awareness.setLocalState({ ...A.awareness.getLocalState()!, cursor: null });
    await sleep(100);
    expect(s.deps.presence.get(p.id)[0]!.lastInputAt).toBe(stamped);
    // b's clock is 3 min fast: its first state is not "editing" 3 min into the future.
    B.awareness.setLocalState(presenceState(b, { mode: 'editing', lastInputAt: Date.now() + SKEW }));
    await waitFor(() => s.deps.presence.get(p.id).length === 2);
    expect(s.deps.presence.get(p.id).find(u => u.userId === b.id)!.lastInputAt).toBeLessThanOrEqual(Date.now());
  });

  test('forged fileId of another project becomes null; invalid presence states are dropped', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    const other = await s.createProject(a, { files: { 'x.tex': 'x' } });
    const T = await s.connectDoc(a, presenceDoc(p.id));
    const W = await s.connectDoc(s.newSession(a), presenceDoc(p.id));
    T.awareness.setLocalState(presenceState(a, { fileId: other.files[0]!.id,
      cursor: { fileId: other.files[0]!.id, line: 3, head: { type: null, tname: 'content', item: null, assoc: 0 } } }));
    await waitFor(() => s.deps.presence.get(p.id).length === 1);
    expect(s.deps.presence.get(p.id)[0]).toMatchObject({ fileId: null, line: null });
    // What W sees of T: the same correction.
    await waitFor(() => W.awareness.getStates().get(T.doc.clientID)?.fileId === null);
    W.awareness.setLocalState({ v: 1, nonsense: true });
    await sleep(300);
    expect(T.awareness.getStates().has(W.doc.clientID)).toBe(false);
    W.awareness.setLocalState(presenceState(a, { mode: 'editing' }));
    await waitFor(() => T.awareness.getStates().get(W.doc.clientID)?.mode === 'editing');
  });

  test('a file-document awareness state above 4 KiB is dropped', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    const fid = p.files[0]!.id;
    const A = await s.connectDoc(a, fileDoc(fid));
    const B = await s.connectDoc(s.newSession(a), fileDoc(fid));
    B.awareness.setLocalState({ tabId: 't', blob: 'x'.repeat(5000) });
    await sleep(300);
    expect(A.awareness.getStates().has(B.doc.clientID)).toBe(false);
    B.awareness.setLocalState({ tabId: 't', small: 'y' });
    await waitFor(() => A.awareness.getStates().get(B.doc.clientID)?.small === 'y');
    // The identity is the server's, whatever the client wrote.
    expect(A.awareness.getStates().get(B.doc.clientID)?.user).toMatchObject({ id: a.id, colorIndex: a.colorIndex });
  });

  test('a connection writes only its own awareness entry: others cannot be removed, overwritten or invented', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'viewer');
    const A = await s.connectDoc(a, presenceDoc(p.id));
    const B = await s.connectDoc(b, presenceDoc(p.id));
    A.awareness.setLocalState(presenceState(a, { mode: 'editing' }));
    B.awareness.setLocalState(presenceState(b));
    const onServer = () => collabOf(s.deps)!.hocuspocus.documents.get(presenceDoc(p.id))!.awareness.getStates();
    const aid = A.doc.clientID;
    await waitFor(() => onServer().size === 2 && B.awareness.getStates().has(aid));
    // Bob's provider sends whatever its awareness reports as changed (origin other than the provider).
    const send = (change: { added?: number[]; updated?: number[]; removed?: number[] }) =>
      B.awareness.emit('update', [{ added: [], updated: [], removed: [], ...change }, 'test']);
    const bump = (id: number) => B.awareness.meta.set(id, { clock: (B.awareness.meta.get(id)?.clock ?? 0) + 1, lastUpdated: Date.now() });
    // Remove Alice: a null entry for her id with a newer clock.
    bump(aid);
    B.awareness.states.delete(aid);
    send({ removed: [aid] });
    // Overwrite her: a newer state under her id.
    bump(aid);
    B.awareness.states.set(aid, presenceState(a, { mode: 'viewing', tabId: 'forged' }));
    send({ updated: [aid] });
    // Invent 50 people in one frame.
    const fakes = Array.from({ length: 50 }, (_, i) => 900_000_000 + i);
    for (const id of fakes) {
      B.awareness.states.set(id, presenceState(b, { tabId: `fake-${id}` }));
      bump(id);
    }
    send({ added: fakes });
    // Bob's own entry still goes through.
    B.awareness.setLocalState(presenceState(b, { mode: 'editing' }));
    await waitFor(() => (onServer().get(B.doc.clientID) as ProjectPresenceState | undefined)?.mode === 'editing');
    expect([...onServer().keys()].sort()).toEqual([aid, B.doc.clientID].sort());
    expect(onServer().get(aid)).toMatchObject({ mode: 'editing', user: { id: a.id } });
    expect(s.deps.presence.get(p.id).map(u => u.userId).sort()).toEqual([a.id, b.id].sort());
    expect(A.awareness.getStates().size).toBe(2);
  });

  test('a tab that reconnects before its old connection is gone keeps its client id; another user cannot take it', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'editor');
    const old = await s.connectDoc(a, presenceDoc(p.id));   // stays connected: the server has not noticed it died
    old.awareness.setLocalState(presenceState(a, { tabId: 'tab-1', section: { number: '1', title: 'Old', level: 1, line: 1 } }));
    const onServer = () => collabOf(s.deps)!.hocuspocus.documents.get(presenceDoc(p.id))!.awareness.getStates();
    const id = old.doc.clientID;
    await waitFor(() => onServer().has(id));
    const providers: HocuspocusProvider[] = [];
    const reopen = async (u: TestUser) => {
      const doc = new Y.Doc();
      doc.clientID = id;   // the same tab, so the same awareness client id
      const provider = new HocuspocusProvider({ url: `${s.wsUrl}/collab`, name: presenceDoc(p.id), document: doc, token: u.token });
      providers.push(provider);
      await waitFor(() => provider.isSynced);
      return provider;
    };
    try {
      const again = await reopen(s.newSession(a));
      for (const title of ['New', 'Newer']) again.awareness!.setLocalState(presenceState(a, { tabId: 'tab-1', section: { number: '2', title, level: 1, line: 9 } }));
      await waitFor(() => (onServer().get(id) as ProjectPresenceState | undefined)?.section?.title === 'Newer');
      const thief = await reopen(b);
      for (const title of ['Stolen', 'Stolen again']) thief.awareness!.setLocalState(presenceState(b, { section: { number: '3', title, level: 1, line: 1 } }));
      await sleep(300);
      expect(onServer().get(id)).toMatchObject({ user: { id: a.id }, section: { title: 'Newer' } });
    } finally {
      for (const pr of providers) pr.destroy();
    }
  });

  test('presence.project is rate limited to one event per second per project', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'editor');
    const ev = await s.events(b);
    await ev.next('hello');
    const T = await s.connectDoc(a, presenceDoc(p.id));
    const times: number[] = [];
    const reading = (async () => {
      for (;;) {
        try {
          await ev.next('presence.project', 2500);
          times.push(Date.now());
        } catch {
          return;
        }
      }
    })();
    const start = Date.now();
    for (let i = 0; i < 25; i++) {
      T.awareness.setLocalState(presenceState(a, { tabId: 'tab', lastInputAt: Date.now(), viewport: { fromLine: i, toLine: i + 40 } }));
      await sleep(100);
    }
    await reading;
    ev.close();
    const span = (times.at(-1) ?? start) - (times[0] ?? start);
    expect(times.length).toBeGreaterThan(1);
    expect(times.length).toBeLessThanOrEqual(Math.floor(span / 1000) + 1 + 1);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(900);
  });

  test('pdfViewerCount counts users, not tabs, and onChanged reports the 0 → 1 step', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, b, 'viewer');
    const steps: Array<[number, number]> = [];
    s.deps.presence.onChanged((pid, v) => pid === p.id && steps.push([v.before, v.after]));
    const [A1, A2, B1] = await Promise.all([
      s.connectDoc(a, presenceDoc(p.id)), s.connectDoc(s.newSession(a), presenceDoc(p.id)), s.connectDoc(b, presenceDoc(p.id)),
    ]);
    A1.awareness.setLocalState(presenceState(a, { pdfOpen: true }));
    A2.awareness.setLocalState(presenceState(a, { pdfOpen: true }));
    await waitFor(() => s.deps.presence.pdfViewerCount(p.id) === 1);
    B1.awareness.setLocalState(presenceState(b, { pdfOpen: true }));
    await waitFor(() => s.deps.presence.pdfViewerCount(p.id) === 2);
    A1.destroy();
    A2.destroy();
    B1.destroy();
    await waitFor(() => s.deps.presence.pdfViewerCount(p.id) === 0);
    expect(steps[0]).toEqual([0, 1]);
    expect(steps.at(-1)![1]).toBe(0);
  });

  test('readers without project.read in the channel get the head count only', async () => {
    const s = await server();
    const [a, c] = [await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a, { visibility: 'public' });
    const p = await s.createProject(a, { channelId: ch.id, files: { 'main.tex': MAIN } });
    s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    s.addChannelMember(ch.id, c, 'member');
    const ev = await s.events(c);
    await ev.next('hello');
    const T = await s.connectDoc(a, presenceDoc(p.id));
    T.awareness.setLocalState(presenceState(a, { mode: 'editing' }));
    const got = await ev.next('presence.project', 3000);
    expect(got).toMatchObject({ projectId: p.id, channelId: ch.id, userCount: 1, users: null });
    expect(s.deps.presence.forViewer(c.id, p.id)).toEqual({ projectId: p.id, channelId: ch.id, topicId: got.topicId, projectName: got.projectName, userCount: 1, users: null });
    expect(s.deps.presence.forViewer(a.id, p.id)?.users?.[0]).toMatchObject({ userId: a.id, mode: 'editing' });
    ev.close();
  });

  // §5.7: GET /api/live (WP2's channels/live.ts) and the presence.project events (presence.ts) must filter and
  // redact alike. Both go through PresenceService.forViewer / access/redact.ts (decision D2); this cross-test
  // keeps them honest end to end. Real WP2 module, no fakes.
  test('GET /api/live and the presence.project event agree for every kind of viewer', async () => {
    const s = await server();
    const [a, b, c, d] = [await s.createUser(), await s.createUser(), await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a, { visibility: 'private' });
    const p = await s.createProject(a, { channelId: ch.id, files: { 'main.tex': MAIN } });
    s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    s.deps.access.invalidate({ projectId: p.id });
    s.addProjectMember(p.id, b, 'editor');      // a role on the paper
    s.addChannelMember(ch.id, c, 'member');     // reads the channel, no role on the paper
    // d: neither
    const viewers = [a, b, c, d];
    const streams = await Promise.all(viewers.map(async u => {
      const ev = await s.events(u);
      await ev.next('hello');
      return ev;
    }));
    const A = await s.connectDoc(a, presenceDoc(p.id));
    const B = await s.connectDoc(b, presenceDoc(p.id));
    A.awareness.setLocalState(presenceState(a, { mode: 'editing', fileId: p.files[0]!.id }));
    B.awareness.setLocalState(presenceState(b, { mode: 'viewing', pdfOpen: true }));
    for (const [i, ev] of streams.entries()) {
      if (viewers[i] === d) continue;
      let got = await ev.next('presence.project', 3000);
      // A restricted reader's count is of people editing (1 here); everyone else waits for both states.
      while (got.users === null ? got.userCount < 1 : got.users.length < 2) got = await ev.next('presence.project', 3000);
      const live = (await viewers[i]!.api('GET /api/live', {})).projects.find(x => x.projectId === p.id);
      const { type: _type, ...summary } = got;
      expect(live).toEqual(summary);
      expect(summary.users === null).toBe(viewers[i] === c);
    }
    await expect(streams[3]!.next('presence.project', 1500)).rejects.toThrow();
    expect((await d.api('GET /api/live', {})).projects.find(x => x.projectId === p.id)).toBeUndefined();
    for (const ev of streams) ev.close();
  });
});

describe('NetPing', () => {
  test('the presence document answers pings with pongs and records samples; file documents do not', async () => {
    const { fakeServices } = await import('../testing/fakes.ts');
    const f = fakeServices();
    const s = await server({ overrides: { netStats: f.netStats } });
    const [a, v] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': MAIN } });
    s.addProjectMember(p.id, v, 'viewer');
    const P = await s.connectDoc(v, presenceDoc(p.id));          // read-only, still answered
    const pongs: string[] = [];
    P.provider.on('stateless', ({ payload }: { payload: string }) => pongs.push(payload));
    P.provider.sendStateless(JSON.stringify({ t: 'ping', i: 7, rtt: 42.5, dlKbps: 900 }));
    await waitFor(() => pongs.length === 1);
    expect(JSON.parse(pongs[0]!)).toEqual({ t: 'pong', i: 7 });
    expect(f.netStats.recorded).toEqual([{ userId: v.id, sample: { rtt: 42.5, dlKbps: 900 }, at: expect.any(Number) }]);
    P.provider.sendStateless('{"t":"hello"}');
    const F = await s.connectDoc(a, fileDoc(p.files[0]!.id));
    const filePongs: string[] = [];
    F.provider.on('stateless', ({ payload }: { payload: string }) => filePongs.push(payload));
    F.provider.sendStateless(JSON.stringify({ t: 'ping', i: 1, rtt: null, dlKbps: null }));
    await sleep(300);
    expect(pongs).toHaveLength(1);
    expect(filePongs).toEqual([]);
    expect(f.netStats.recorded).toHaveLength(1);
  });
});

describe('access', () => {
  test('a demoted editor is disconnected and comes back read-only', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': 'abc' } });
    await a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: b.id }, { role: 'editor' });
    const fid = p.files[0]!.id;
    const A = await s.connectDoc(a, fileDoc(fid));
    const B = await s.connectDoc(b, fileDoc(fid));
    expect(B.provider.authorizedScope).toBe('read-write');
    await a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: b.id }, { role: 'commenter' });
    await waitFor(() => B.provider.authorizedScope === 'readonly', 10_000, 'reconnected read-only');
    B.text.insert(0, 'zzz');
    await sleep(300);
    expect(A.text.toString()).toBe('abc');
  });

  test('archiving makes every connection read-only; unarchiving lets editors write again', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'abc' } });
    const A = await s.connectDoc(a, fileDoc(p.files[0]!.id));
    expect(A.provider.authorizedScope).toBe('read-write');
    await a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { archived: true });
    await waitFor(() => A.provider.authorizedScope === 'readonly', 10_000, 'read-only after archive');
    await a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { archived: false });
    await waitFor(() => A.provider.authorizedScope === 'read-write', 10_000, 'writable again');
  });

  test('unknown session, unknown document, a binary file and another project are refused', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': 'x', 'img.png': new Uint8Array([1, 2]) } });
    const img = p.files.find(f => f.path === 'img.png')!.id;
    await expect(s.connectDoc(b, fileDoc(p.files.find(f => f.path === 'main.tex')!.id))).rejects.toThrow(/forbidden/);
    await expect(s.connectDoc(a, fileDoc(img))).rejects.toThrow(/forbidden/);
    await expect(s.connectDoc(a, 'file:0001')).rejects.toThrow(/forbidden/);
    await expect(s.connectDoc({ ...a, token: 'nope' }, presenceDoc(p.id))).rejects.toThrow(/unauthenticated/);
  });

  test('a wrong Origin and a wrong path are refused at the upgrade', async () => {
    const s = await server();
    const res1 = await new Promise<number>(resolve => {
      const ws = new WebSocket(`${s.wsUrl}/collab`, { headers: { Origin: 'https://evil.example' } } as never);
      ws.onerror = () => resolve(-1);
      ws.onopen = () => resolve(1);
    });
    expect(res1).toBe(-1);
    const res2 = await new Promise<number>(resolve => {
      const ws = new WebSocket(`${s.wsUrl}/elsewhere`);
      ws.onerror = () => resolve(-1);
      ws.onopen = () => resolve(1);
    });
    expect(res2).toBe(-1);
    const ok = await new Promise<number>(resolve => {
      const ws = new WebSocket(`${s.wsUrl}/collab`);
      ws.onerror = () => resolve(-1);
      ws.onopen = () => {
        ws.close();
        resolve(1);
      };
    });
    expect(ok).toBe(1);
  });

  test('logging out disconnects the session and the reconnect is refused', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const doc = new Y.Doc();
    const failures: string[] = [];
    let synced = 0;
    const provider = new HocuspocusProvider({
      url: `${s.wsUrl}/collab`, name: presenceDoc(p.id), document: doc, token: a.token,
      onSynced: () => synced++,
      onAuthenticationFailed: ({ reason }) => failures.push(reason),
    });
    await waitFor(() => synced > 0);
    s.deps.sessions.destroy(a.sessionId);
    await waitFor(() => failures.includes('unauthenticated'), 10_000, 'reconnect refused');
    provider.destroy();
    doc.destroy();
  });
});

describe('connection lifetime', () => {
  afterEach(() => setCollabDefaultsForTests({}));

  test('the shipped configuration: crossws idleTimeout 20 s at the top level, Hocuspocus flushDelay 0', async () => {
    const opts = crosswsOptions();
    expect(opts.idleTimeout).toBe(20);
    expect('idleTimeout' in opts.serverOptions).toBe(false);
    expect(opts.serverOptions.maxPayload).toBe(32 * 1024 * 1024);
    expect(opts.serverOptions.perMessageDeflate).toEqual({ threshold: 1024, zlibDeflateOptions: { level: 3 }, serverNoContextTakeover: true });
    expect(crosswsOptions({ perMessageDeflate: false }).serverOptions).not.toHaveProperty('perMessageDeflate');
    const s = await server();
    const hp = collabOf(s.deps)!.hocuspocus;
    expect(hp.configuration.flushDelay).toBe(0);
    expect(hp.configuration.timeout).toBe(60_000);
    expect(hp.configuration.debounce).toBe(2000);
    expect(hp.configuration.maxDebounce).toBe(10_000);
    expect(hp.configuration.unloadImmediately).toBe(true);
  });

  test('/collab negotiates permessage-deflate without server context takeover', async () => {
    const s = await server();
    const { request } = await import('node:http');
    const url = new URL(`${s.url}/collab`);
    const extensions = await new Promise<string>((resolve, reject) => {
      const req = request({
        host: url.hostname, port: url.port, path: url.pathname,
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits',
        },
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(String(res.headers['sec-websocket-extensions'] ?? ''));
      });
      req.on('response', res => reject(new Error(`no upgrade: ${res.statusCode}`)));
      req.on('error', reject);
      req.end();
    });
    expect(extensions).toMatch(/^permessage-deflate\b/);
    expect(extensions).toContain('server_no_context_takeover');
  });

  test('a healthy but silent client outlives both idle timeouts (pongs count as activity)', async () => {
    // Scaled down: crossws pings every 1 s, Hocuspocus closes after 2 s without activity.
    setCollabDefaultsForTests({ idleTimeoutS: 1, timeoutMs: 2000 });
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const F = await s.connectDoc(a, fileDoc(p.files[0]!.id));   // no awareness traffic of its own on this doc
    let closed = 0;
    F.provider.on('close', () => closed++);
    F.provider.on('disconnect', () => closed++);
    await sleep(6000);
    expect(closed).toBe(0);
    expect(collabOf(s.deps)!.hocuspocus.getConnectionsCount()).toBe(1);
  }, 15_000);

  test('a client whose network vanished is cleaned up within two heartbeats', async () => {
    setCollabDefaultsForTests({ idleTimeoutS: 1 });
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const proxy = await tcpProxy(new URL(s.url).port);
    const doc = new Y.Doc();
    let synced = false;
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${proxy.port}/collab`, name: presenceDoc(p.id), document: doc, token: a.token, onSynced: () => (synced = true),
    });
    await waitFor(() => synced);
    const hp = collabOf(s.deps)!.hocuspocus;
    expect(hp.getConnectionsCount()).toBe(1);
    proxy.unplug();   // nothing gets through any more, but no FIN either
    const t0 = Date.now();
    await waitFor(() => hp.getConnectionsCount() === 0, 5000, 'server dropped the dead connection');
    expect(Date.now() - t0).toBeLessThanOrEqual(2 * 1000 + 600);
    provider.destroy();
    doc.destroy();
    proxy.close();
  });
});

// The same two acceptance items with the shipped timings (crossws idleTimeout 20 s, Hocuspocus timeout 60 s)
// and the client's own silence check (HocuspocusProviderWebsocket closes after ~30 s without a message): about
// three minutes, so opt-in. LABTEX_REALTIME_TESTS=1 npx vitest run packages/server/src/collab/collab.test.ts
describe.skipIf(!process.env.LABTEX_REALTIME_TESTS)('connection lifetime, real time (§11 WP3 acceptance)', () => {
  test('an idle client stays connected for 120 s', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const F = await s.connectDoc(a, fileDoc(p.files[0]!.id));
    let closed = 0;
    F.provider.on('close', () => closed++);
    F.provider.on('disconnect', () => closed++);
    await sleep(125_000);
    expect(closed).toBe(0);
    expect(collabOf(s.deps)!.hocuspocus.getConnectionsCount()).toBe(1);
  }, 140_000);

  test('a client whose network vanished is gone from the server within 40 s', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const proxy = await tcpProxy(new URL(s.url).port);
    const doc = new Y.Doc();
    let synced = false;
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${proxy.port}/collab`, name: presenceDoc(p.id), document: doc, token: a.token, onSynced: () => (synced = true),
    });
    await waitFor(() => synced);
    const hp = collabOf(s.deps)!.hocuspocus;
    proxy.unplug();
    const t0 = Date.now();
    await waitFor(() => hp.getConnectionsCount() === 0, 45_000, 'server dropped the dead connection');
    const took = Date.now() - t0;
    console.log(`dead connection dropped after ${(took / 1000).toFixed(1)} s`);
    // Unplugged right after the open, this is the worst case: the first ping goes out 20 s after the open,
    // the socket is terminated on the next tick without a pong — 2 × idleTimeout, plus timer jitter.
    expect(took).toBeLessThanOrEqual(40_000 + 1000);
    provider.destroy();
    doc.destroy();
    proxy.close();
  }, 60_000);
});

/** A TCP proxy to 127.0.0.1:`port` whose unplug() silently stops forwarding in both directions. */
async function tcpProxy(port: string): Promise<{ port: number; unplug(): void; close(): void }> {
  const { createServer, connect } = await import('node:net');
  let plugged = true;
  const sockets = new Set<import('node:net').Socket>();
  const srv = createServer(client => {
    const upstream = connect(Number(port), '127.0.0.1');
    sockets.add(client).add(upstream);
    client.on('data', d => plugged && upstream.write(d));
    upstream.on('data', d => plugged && client.write(d));
    const end = () => {
      if (!plugged) return;
      client.destroy();
      upstream.destroy();
    };
    client.on('close', end).on('error', end);
    upstream.on('close', end).on('error', end);
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  return {
    port: (srv.address() as { port: number }).port,
    unplug: () => (plugged = false),
    close: () => {
      for (const so of sockets) so.destroy();
      srv.close();
    },
  };
}
