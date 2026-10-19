// SSE handlers of the projects feature (events.ts): cache patches, and the local copies a user may no
// longer keep — a removed project's databases (after the open session closed them, IndexedDB does not
// delete an open database) and the databases of deleted files (ARCH §5.5).

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { memoryKeyValueStore, setAppKeyValueStoreForTests } from '../../app/kv.ts';
import { qk } from '../../app/query.ts';
import { dispatchServerEvent } from '../../app/sse.ts';
import { localFilesKey, rememberLocalFile } from './collab/local.ts';
import { MemoryLocalStore, MemoryServer, MemoryTransport } from './collab/memory.ts';
import { CollabSessionImpl } from './collab/session.ts';
import { installProjectEvents, reconcileLocalCopies } from './events.ts';
import { detail, file, newQueryClient, signIn, stubApi, summary } from './test-helpers.tsx';

const P = 7;
let deleted: string[];
let store: ReturnType<typeof memoryKeyValueStore>;

beforeEach(() => {
  signIn();   // user 1
  installProjectEvents();
  store = memoryKeyValueStore();
  setAppKeyValueStoreForTests(store);
  deleted = [];
  vi.stubGlobal('indexedDB', {
    deleteDatabase(name: string) {
      deleted.push(name);
      const req = {} as { onsuccess?: () => void };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  });
});

afterEach(() => {
  setAppKeyValueStoreForTests(null);
  vi.unstubAllGlobals();
});

/** Lets the queued registry writes and database deletions run. */
const flush = () => new Promise(r => setTimeout(r, 0));

describe('projects SSE handlers', () => {
  test('project.removed: open sessions close their copies, then every copy of the project is deleted', async () => {
    const qc = newQueryClient();
    qc.setQueryData(qk.project(P), detail(P));   // text files 1 and 3
    await rememberLocalFile(1, P, 9, store);      // opened once, not in the cached tree any more
    await rememberLocalFile(1, P + 1, 4, store);  // another paper's copy stays
    const session = new CollabSessionImpl(P, {
      userId: 1, user: { id: 1, name: 'A', colorIndex: 0, color: '', colorLight: '' }, transport: new MemoryTransport(new MemoryServer()),
      local: new MemoryLocalStore(), window: null, net: { setTransportUp: () => {} }, network: () => () => {},
      pinger: () => ({ start() {}, stop() {}, receive: () => false, probe: async () => true }),
    });
    const close = vi.spyOn(session, 'closeLocalCopies');
    try {
      dispatchServerEvent({ type: 'project.removed', projectId: P, reason: 'access_revoked' }, qc);
      expect(close).toHaveBeenCalledTimes(1);
      await flush();
      expect(deleted.sort()).toEqual(['lt:1:file:1', 'lt:1:file:3', 'lt:1:file:9']);
      expect(await store.get(localFilesKey(1))).toEqual({ [P + 1]: [4] });
    } finally {
      session.destroy();
    }
  });

  test('filetree.changed: removed text files lose their copies; the tree is patched', async () => {
    const qc = newQueryClient();
    qc.setQueryData(qk.project(P), detail(P));
    await rememberLocalFile(1, P, 3, store);
    dispatchServerEvent({
      type: 'filetree.changed', projectId: P, by: 2,
      changes: [{ op: 'remove', fileId: 3 }, { op: 'remove', fileId: 4 }, { op: 'add', file: file(5, 'b.tex') }],
    }, qc);
    await flush();
    expect(deleted).toEqual(['lt:1:file:3']);   // 4 is the binary fig.png: it never had one
    expect(qc.getQueryData<ReturnType<typeof detail>>(qk.project(P))!.files.map(f => f.path)).toEqual(['b.tex', 'main.tex', 'sections']);
  });

  test('project.settings and project.upsert patch the cached detail and lists, keeping my role', () => {
    const qc = newQueryClient();
    qc.setQueryData(qk.project(P), detail(P, { myRole: 'editor' }));
    qc.setQueryData(qk.projects(), [summary(P, { myRole: 'editor' }), summary(P + 1)]);
    const settings = { ...detail(P).settings, compiler: 'xelatex' as const, includeOnly: ['ch1'], includeOnlyBy: 2 };
    dispatchServerEvent({ type: 'project.settings', projectId: P, settings, by: 2 }, qc);
    expect(qc.getQueryData<ReturnType<typeof detail>>(qk.project(P))!.settings).toEqual(settings);
    const { myRole: _ignored, ...base } = summary(P, { name: '改名了', archived: true });
    dispatchServerEvent({ type: 'project.upsert', project: base }, qc);
    expect(qc.getQueryData<ReturnType<typeof detail>>(qk.project(P))).toMatchObject({ name: '改名了', archived: true, myRole: 'editor' });
    expect(qc.getQueryData<ReturnType<typeof summary>[]>(qk.projects())![0]).toMatchObject({ name: '改名了', myRole: 'editor' });
  });
});

describe('reconcileLocalCopies (project.removed this tab never saw)', () => {
  test('papers in neither the live nor the archived list lose their copies; reachable ones and open ones keep them', async () => {
    await rememberLocalFile(1, P, 1, store);        // still a member: kept
    await rememberLocalFile(1, P + 1, 2, store);    // archived: kept
    await rememberLocalFile(1, P + 2, 3, store);    // gone: deleted
    await rememberLocalFile(1, P + 3, 4, store);    // gone, but a session in this tab has it open: kept for now
    const api = stubApi({
      'GET /api/projects': ({ url }: { url: URL }) => ({ projects: url.searchParams.get('archived') === '1' ? [summary(P + 1, { archived: true })] : [summary(P)] }),
    });
    const qc = newQueryClient();
    qc.setQueryData(qk.projects(), [summary(P), summary(P + 2)]);   // a stale cached list is not trusted
    const session = new CollabSessionImpl(P + 3, {
      userId: 1, user: { id: 1, name: 'A', colorIndex: 0, color: '', colorLight: '' }, transport: new MemoryTransport(new MemoryServer()),
      local: new MemoryLocalStore(), window: null, net: { setTransportUp: () => {} }, network: () => () => {},
      pinger: () => ({ start() {}, stop() {}, receive: () => false, probe: async () => true }),
    });
    try {
      expect(await reconcileLocalCopies(qc, 1, store)).toEqual([P + 2]);
      expect(deleted).toEqual(['lt:1:file:3']);
      expect(await store.get(localFilesKey(1))).toEqual({ [P]: [1], [P + 1]: [2], [P + 3]: [4] });
      expect(api.calls.map(c => `${c.key}?${c.url.searchParams}`).sort()).toEqual(['GET /api/projects?', 'GET /api/projects?archived=1']);
    } finally {
      session.destroy();
    }
  });

  test('nothing recorded: no request; the server unreachable: nothing deleted', async () => {
    const api = stubApi({});
    expect(await reconcileLocalCopies(newQueryClient(), 1, store)).toEqual([]);
    expect(api.calls).toEqual([]);
    await rememberLocalFile(1, P, 1, store);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    await expect(reconcileLocalCopies(newQueryClient(), 1, store)).rejects.toThrow();
    expect(deleted).toEqual([]);
    expect(await store.get(localFilesKey(1))).toEqual({ [P]: [1] });
  });
});
