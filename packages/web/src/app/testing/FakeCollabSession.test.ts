import { awarenessColors } from '@labtex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeCollabSession } from './FakeCollabSession.ts';

const sessions: FakeCollabSession[] = [];
function make(...args: ConstructorParameters<typeof FakeCollabSession>) {
  const s = new FakeCollabSession(...args);
  sessions.push(s);
  return s;
}
afterEach(() => {
  for (const s of sessions.splice(0)) s.destroy();
});

describe('FakeCollabSession', () => {
  it('opens files with their initial text and shares the doc between handles', async () => {
    const s = make(7, { files: { 1: 'hello' } });
    const a = await s.openFile(1);
    const b = await s.openFile(1);
    expect(a.text.toString()).toBe('hello');
    expect(a.doc).toBe(b.doc);
    expect(a.readOnly).toBe(false);
    expect(s.openCount(1)).toBe(2);
    a.release();
    a.release();                               // idempotent
    b.release();
    expect(s.openCount(1)).toBe(0);
    const c = await s.openFile(1);             // content outlives the handles
    expect(c.text.toString()).toBe('hello');
    expect((await s.openFile(2)).text.toString()).toBe('');
  });

  it('honours read-only per file', async () => {
    const s = make(7, { readOnly: id => id === 2 });
    expect((await s.openFile(1)).readOnly).toBe(false);
    expect((await s.openFile(2)).readOnly).toBe(true);
  });

  it('scope changes, replacement and unsynced counts (FileHandle final-review members, ARCH §5.5)', async () => {
    const s = make(7, { files: { 1: 'server text' } });
    const h = await s.openFile(1);
    const ro = vi.fn();
    const replaced = vi.fn();
    const offRo = h.onReadOnlyChange(ro);
    h.onReplaced(replaced);
    s.setReadOnly(1, true);
    s.setReadOnly(1, true);                    // no change, no event
    expect([h.readOnly, ro.mock.calls.length]).toEqual([true, 1]);
    offRo();
    s.setReadOnly(1, false);
    expect([h.readOnly, ro.mock.calls.length]).toEqual([false, 1]);

    h.text.insert(0, 'local ');
    s.setUnsyncedChanges(1, 3);
    s.setUnsyncedChanges(2, 1);
    expect([h.unsyncedChanges, s.unsyncedCount(), s.unsyncedFiles()]).toEqual([3, 4, 2]);
    s.setUnsyncedChanges(2, 0);
    expect(s.unsyncedFiles()).toBe(1);

    s.replace(1);
    expect(replaced).toHaveBeenCalledTimes(1);
    const fresh = await s.openFile(1);
    expect(fresh.doc).not.toBe(h.doc);
    expect([fresh.text.toString(), h.text.toString()]).toEqual(['server text', 'local server text']);
    expect([fresh.serverSynced, fresh.unsyncedChanges, s.handleListeners(1)]).toEqual([true, 0, 1]);
  });

  it('is always synced and reports the status the test sets', async () => {
    const s = make(7);
    expect(await s.waitForSynced(1000)).toBe(true);
    expect(s.status()).toBe('connected');
    const seen: string[] = [];
    const off = s.onStatus(st => seen.push(st));
    s.setStatus('offline');
    s.setStatus('offline');
    s.setUnsyncedCount(3);
    off();
    s.setStatus('connected');
    expect(seen).toEqual(['offline']);
    expect(s.unsyncedCount()).toBe(3);
  });

  it('writes user and tabId to presence and file awareness', async () => {
    const s = make(7, { user: { id: 4, name: '张三', colorIndex: 5 }, tabId: 'tab-a' });
    const states = s.presence.states();
    expect(states.size).toBe(1);
    const mine = [...states.values()][0]!;
    expect(mine).toMatchObject({ v: 1, tabId: 'tab-a', user: { id: 4, name: '张三', colorIndex: 5, ...awarenessColors(5) } });
    const f = await s.openFile(1);
    expect(f.awareness.getLocalState()).toMatchObject({ tabId: 'tab-a', user: { id: 4 } });

    let changes = 0;
    const off = s.presence.onChange(() => changes++);
    s.presence.setLocal({ fileId: 1, mode: 'editing' });
    off();
    expect(changes).toBe(1);
    expect([...s.presence.states().values()][0]).toMatchObject({ fileId: 1, mode: 'editing', tabId: 'tab-a' });
  });

  it('simulates a remote peer: presence, document edits and file awareness in both directions', async () => {
    const s = make(7, { files: { 1: 'abc' } });
    const peer = s.addPeer({ id: 9, name: 'Bob', colorIndex: 2 }, { fileId: 1, mode: 'editing' });
    expect(s.presence.states().get(peer.clientId)).toMatchObject({ user: { id: 9 }, fileId: 1, mode: 'editing' });

    peer.setPresence({ section: { number: '2', title: 'Method', level: 4, line: 12 } });
    expect(s.presence.states().get(peer.clientId)?.section?.title).toBe('Method');

    const f = await s.openFile(1);
    const remote = peer.file(1);
    expect(remote.text.toString()).toBe('abc');
    remote.text.insert(3, 'd');
    expect(f.text.toString()).toBe('abcd');
    f.text.insert(0, '>');
    expect(remote.text.toString()).toBe('>abcd');
    expect(f.awareness.getStates().get(remote.awareness.clientID)).toMatchObject({ user: { id: 9 } });

    peer.leave();
    expect(s.presence.states().has(peer.clientId)).toBe(false);
    expect(f.awareness.getStates().has(remote.awareness.clientID)).toBe(false);
  });

  it('opens files server-synced by default', async () => {
    const s = make(7, { files: { 1: 'x' } });
    const f = await s.openFile(1);
    expect(f.serverSynced).toBe(true);
    await expect(f.whenServerSynced()).resolves.toBeUndefined();
  });

  it('local-first: a file IndexedDB holds opens before the server sync, which follows on a later task', async () => {
    vi.useFakeTimers();
    try {
      const s = make(7, { files: { 1: 'local text' }, local: [1] });
      const f = await s.openFile(1);
      expect(f.text.toString()).toBe('local text');
      expect(f.serverSynced).toBe(false);
      let synced = false;
      void f.whenServerSynced().then(() => (synced = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.serverSynced).toBe(true);
      expect(synced).toBe(true);
      // Opening it again finds it synced.
      expect((await s.openFile(1)).serverSynced).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('manual sync: local files open at once and merge what the server had; others wait for the sync', async () => {
    const s = make(7, { files: { 1: 'draft', 2: 'main' }, local: id => id === 1, syncMode: 'manual' });
    const f = await s.openFile(1);
    f.text.insert(5, ' (offline edit)');          // edits before the sync stay and merge
    expect(f.serverSynced).toBe(false);

    let opened2 = false;
    const open2 = s.openFile(2).then(h => ((opened2 = true), h));
    await Promise.resolve();
    await Promise.resolve();
    expect(opened2).toBe(false);                  // nothing local: waits for the first server sync

    const changes: unknown[] = [];
    f.doc.on('update', (_u: Uint8Array, origin: unknown) => changes.push(origin));
    s.completeServerSync(1, text => text.insert(0, 'Server: '));
    await f.whenServerSynced();
    expect(f.serverSynced).toBe(true);
    expect(f.text.toString()).toBe('Server: draft (offline edit)');
    expect(changes).toEqual(['fake-server']);
    s.completeServerSync(1, text => text.insert(0, 'again'));   // no-op once synced
    expect(f.text.toString()).toBe('Server: draft (offline edit)');

    s.completeServerSync(2);
    const h2 = await open2;
    expect(h2.serverSynced).toBe(true);
    expect(h2.text.toString()).toBe('main');
  });

  it('refuses to open files after destroy', async () => {
    const s = make(7);
    s.destroy();
    await expect(s.openFile(1)).rejects.toThrow(/destroyed/);
  });
});
