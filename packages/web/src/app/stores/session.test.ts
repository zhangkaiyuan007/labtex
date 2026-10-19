import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKeyPrefix } from '../browser-keys.ts';
import { memoryKeyValueStore, setAppKeyValueStoreForTests, type KeyValueStore } from '../kv.ts';
import { LAST_USER_STORAGE_KEY, QUERY_PERSIST_MAX_AGE_MS, queryCacheStorageKey, resetQueryPersistenceForTests } from '../query.ts';
import { dispatchServerEvent } from '../sse.ts';
import { me, publicSettings, stubJsonFetch, userSummary } from '../testing/fixtures.ts';
import {
  clearSession,
  installSessionHandlers,
  loadSession,
  resetSessionForTests,
  restoreSessionSnapshot,
  sessionStorageKey,
  signOut,
  startSessionPersistence,
  useSession,
  type SessionSnapshot,
} from './session.ts';

beforeEach(() => resetSessionForTests());
afterEach(() => vi.unstubAllGlobals());

describe('session store', () => {
  it('loads me, public settings and the users map', async () => {
    stubJsonFetch({
      'GET /api/auth/me': { user: me(1, 'Alice'), settings: publicSettings(), epoch: 42 },
      'GET /api/users': { users: [userSummary(1, 'Alice'), userSummary(2, 'Bob')] },
    });
    await expect(loadSession()).resolves.toBe('authenticated');
    await vi.waitFor(() => expect(useSession.getState().users.size).toBe(2));
    const s = useSession.getState();
    expect(s.status).toBe('authenticated');
    expect(s.me?.displayName).toBe('Alice');
    expect(s.epoch).toBe(42);
    expect(s.worker).toEqual({ status: 'up', engineImpl: 'tectonic-0.17' });
    expect(s.users.get(2)?.displayName).toBe('Bob');
  });

  it('treats 401 as anonymous and shares one request between callers', async () => {
    const { fn } = stubJsonFetch({ 'GET /api/auth/me': [401, { error: { code: 'unauthenticated', message: '请先登录' } }] });
    const [a, b] = await Promise.all([loadSession(), loadSession()]);
    expect([a, b]).toEqual(['anonymous', 'anonymous']);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(useSession.getState().status).toBe('anonymous');
  });

  it('reloads on demand after a login', async () => {
    stubJsonFetch({ 'GET /api/auth/me': [401, { error: { code: 'unauthenticated', message: '请先登录' } }] });
    await loadSession();
    stubJsonFetch({
      'GET /api/auth/me': { user: me(1, 'Alice'), settings: publicSettings(), epoch: 3 },
      'GET /api/users': { users: [] },
    });
    await expect(loadSession()).resolves.toBe('anonymous');
    await expect(loadSession({ force: true })).resolves.toBe('authenticated');
  });

  it('leaves the status unknown on network errors so the gate can retry', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('offline');
    }));
    await expect(loadSession()).rejects.toMatchObject({ code: 'unavailable' });
    expect(useSession.getState().status).toBe('unknown');
  });

  it('a worker that is down shows as such', () => {
    useSession.getState().setAuthenticated(me(), publicSettings({ engineImpl: null }), 1);
    expect(useSession.getState().worker.status).toBe('down');
  });

  it('follows SSE: presence, settings, worker status, epoch and connection state', () => {
    const s = useSession.getState();
    s.setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
    s.setUsers([userSummary(1, 'Alice'), userSummary(2, 'Bob')]);
    const off = installSessionHandlers();

    dispatchServerEvent({ type: 'user.presence', userId: 2, online: true, lastSeenAt: 5 });
    expect(useSession.getState().users.get(2)).toMatchObject({ online: true, lastSeenAt: 5 });
    dispatchServerEvent({ type: 'user.presence', userId: 1, online: true, lastSeenAt: 6 });
    expect(useSession.getState().me).toMatchObject({ online: true, lastSeenAt: 6 });
    dispatchServerEvent({ type: 'user.presence', userId: 99, online: true, lastSeenAt: 7 });
    expect(useSession.getState().users.has(99)).toBe(false);

    // user.upsert: a rename keeps the online state presence gave; a new account is added; my own updates me.
    dispatchServerEvent({ type: 'user.upsert', user: { ...userSummary(2, 'Robert'), colorIndex: 4, online: false, lastSeenAt: null } });
    expect(useSession.getState().users.get(2)).toMatchObject({ displayName: 'Robert', colorIndex: 4, online: true, lastSeenAt: 5 });
    dispatchServerEvent({ type: 'user.upsert', user: userSummary(99, 'Carol') });
    expect(useSession.getState().users.get(99)?.displayName).toBe('Carol');
    dispatchServerEvent({ type: 'user.upsert', user: { ...userSummary(1, 'Alice L.'), siteRole: 'admin' } });
    expect(useSession.getState().me).toMatchObject({ displayName: 'Alice L.', siteRole: 'admin', online: true, lastSeenAt: 6 });
    expect(useSession.getState().users.get(1)?.displayName).toBe('Alice L.');

    dispatchServerEvent({ type: 'worker.status', status: 'down', engineImpl: null });
    expect(useSession.getState().worker).toEqual({ status: 'down', engineImpl: null });
    expect(useSession.getState().publicSettings?.engineImpl).toBeNull();

    dispatchServerEvent({ type: 'settings.updated', settings: publicSettings({ site: { groupName: '新组名' } as never }) });
    expect(useSession.getState().publicSettings?.site.groupName).toBe('新组名');

    dispatchServerEvent({ type: 'hello', epoch: 77, userId: 1, serverTime: 0 });
    expect(useSession.getState().epoch).toBe(77);

    off();
    dispatchServerEvent({ type: 'user.presence', userId: 2, online: false, lastSeenAt: 9 });
    expect(useSession.getState().users.get(2)?.online).toBe(true);
  });

  it('reloads the users map once when events name someone it does not know (a member who just joined)', async () => {
    vi.useFakeTimers();
    try {
      const s = useSession.getState();
      s.setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
      s.setUsers([userSummary(1, 'Alice'), userSummary(2, 'Bob')]);
      const { fn } = stubJsonFetch({ 'GET /api/users': { users: [userSummary(1, 'Alice'), userSummary(2, 'Bob'), userSummary(3, '赵磊')] } });
      const off = installSessionHandlers();
      const message = { id: 9, container: { kind: 'topic', topicId: 1 }, authorId: 3 } as never;

      // Known people never cost a request.
      dispatchServerEvent({ type: 'user.presence', userId: 2, online: true, lastSeenAt: 5 });
      dispatchServerEvent({ type: 'typing', topicId: 1, userId: 2 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fn).not.toHaveBeenCalled();

      // The new account's first connection, joining and first message: one reload for the burst.
      dispatchServerEvent({ type: 'user.presence', userId: 3, online: true, lastSeenAt: 6 });
      dispatchServerEvent({ type: 'channel.member', channelId: 1, userId: 3, role: 'member' });
      dispatchServerEvent({ type: 'message.created', message, channelId: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(useSession.getState().users.get(3)?.displayName).toBe('赵磊');

      // Someone who stays unknown (a deleted account) is asked for once, not on every event.
      dispatchServerEvent({ type: 'mention', messageId: 10, container: { kind: 'topic', topicId: 1 }, channelId: 1, by: 77 });
      await vi.advanceTimersByTimeAsync(1000);
      dispatchServerEvent({ type: 'thread.upsert', thread: { id: 1, projectId: 1, createdBy: 77 } as never });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fn).toHaveBeenCalledTimes(2);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps me in the users map', () => {
    const s = useSession.getState();
    s.setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
    s.setUsers([userSummary(2, 'Bob')]);
    expect(useSession.getState().users.get(1)?.displayName).toBe('Alice');
    s.setMe(me(1, 'Alice Chen'));
    expect(useSession.getState().users.get(1)?.displayName).toBe('Alice Chen');
    expect(useSession.getState().users.get(1)).not.toHaveProperty('editorPrefs');
  });

  it('an explicit sign-out deletes my unsent drafts; an expired session keeps them', async () => {
    localStorage.clear();
    const drafts = [`${draftKeyPrefix(1)}t:5`, `${draftKeyPrefix(1)}q:2`];
    const others = [`${draftKeyPrefix(12)}t:5`, 'lt.lastFile.3', 'lt.pinHidden.1.5'];
    for (const k of [...drafts, ...others]) localStorage.setItem(k, 'x');

    useSession.getState().setAuthenticated(me(1), publicSettings(), 1);
    stubJsonFetch({ 'GET /api/auth/me': [401, { error: { code: 'unauthenticated', message: '请先登录' } }] });
    await loadSession({ force: true });
    expect(useSession.getState().status).toBe('anonymous');
    for (const k of drafts) expect(localStorage.getItem(k)).toBe('x');

    useSession.getState().setAuthenticated(me(1), publicSettings(), 1);
    stubJsonFetch({ 'POST /api/auth/logout': [500, { error: { code: 'internal', message: 'x' } }] });
    await expect(signOut()).rejects.toMatchObject({ code: 'internal' });   // gone even when the request fails
    for (const k of drafts) expect(localStorage.getItem(k)).toBeNull();
    for (const k of others) expect(localStorage.getItem(k)).toBe('x');
    localStorage.clear();
  });

  it('signs out and clears even when the request fails', async () => {
    useSession.getState().setAuthenticated(me(), publicSettings(), 1);
    stubJsonFetch({ 'POST /api/auth/logout': [500, { error: { code: 'internal', message: 'x' } }] });
    await expect(signOut()).rejects.toMatchObject({ code: 'internal' });
    expect(useSession.getState().status).toBe('anonymous');
    useSession.getState().setAuthenticated(me(), publicSettings(), 1);
    clearSession();
    expect(useSession.getState().me).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------
// Session snapshot (先渲染后校验, ARCH §8.3). happy-dom has no IndexedDB: an in-memory store stands in.
// ---------------------------------------------------------------------------------------------------

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const unauthenticated = () => json({ error: { code: 'unauthenticated', message: '请先登录' } }, 401);

/**
 * fetch where GET /api/auth/me waits until the test answers it; GET /api/users answers at once.
 * `answer(null)` fails the request like a lost connection.
 */
function stubPendingMe(users: unknown[] = []) {
  const pending: Array<(r: Response | null) => void> = [];
  const fn = vi.fn((url: string) => {
    if (url.startsWith('/api/auth/me')) {
      return new Promise<Response>((resolve, reject) =>
        pending.push(r => (r ? resolve(r) : reject(new TypeError('Failed to fetch')))));
    }
    if (url.startsWith('/api/users')) return Promise.resolve(json({ users }));
    return Promise.resolve(json({ error: { code: 'not_found', message: 'x' } }, 404));
  });
  vi.stubGlobal('fetch', fn);
  return {
    fn,
    meRequests: () => fn.mock.calls.filter(([u]) => u.startsWith('/api/auth/me')).length,
    answer: (r: Response | null) => {
      const next = pending.shift();
      if (!next) throw new Error('no pending GET /api/auth/me');
      next(r);
    },
  };
}

describe('session snapshot', () => {
  let storage: ReturnType<typeof memoryKeyValueStore>;
  const remember = (userId: number) => localStorage.setItem(LAST_USER_STORAGE_KEY, String(userId));
  const snapshot = (over: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
    format: 1,
    userId: 1,
    savedAt: Date.now(),
    me: me(1, 'Alice', { online: true }),
    settings: publicSettings(),
    epoch: 7,
    users: [userSummary(1, 'Alice', { online: true }), userSummary(2, 'Bob', { online: true })],
    ...over,
  });

  beforeEach(() => {
    resetQueryPersistenceForTests();
    storage = memoryKeyValueStore();
    setAppKeyValueStoreForTests(storage);
  });
  afterEach(() => setAppKeyValueStoreForTests(null));

  it('is written once the server confirmed the session and restored on the next visit', async () => {
    stubJsonFetch({
      'GET /api/auth/me': { user: me(1, 'Alice'), settings: publicSettings(), epoch: 42 },
      'GET /api/users': { users: [userSummary(1, 'Alice'), userSummary(2, 'Bob', { online: true })] },
    });
    const stop = startSessionPersistence({ throttleMs: 0, window: null, document: null });
    await loadSession();
    await vi.waitFor(() => expect((storage.data.get(sessionStorageKey(1)) as SessionSnapshot | undefined)?.users).toHaveLength(2));
    stop();
    expect(storage.data.get(sessionStorageKey(1))).toMatchObject({ userId: 1, epoch: 42, me: { id: 1, displayName: 'Alice' } });
    expect(localStorage.getItem(LAST_USER_STORAGE_KEY)).toBe('1');

    // Next visit: the gate can render before GET /api/auth/me answers.
    resetSessionForTests();
    const server = stubPendingMe([userSummary(1, 'Alice'), userSummary(2, 'Bob', { online: true })]);
    await expect(restoreSessionSnapshot()).resolves.toBe('restored');
    let s = useSession.getState();
    expect(s).toMatchObject({ status: 'authenticated', verified: false, epoch: 42, me: { displayName: 'Alice' } });
    expect(s.worker.status).toBe('unknown');
    // Presence in the snapshot is old news: the others show offline until the users map is reloaded.
    expect(s.users.get(2)?.online).toBe(false);
    expect(server.meRequests()).toBe(1);

    server.answer(json({ user: me(1, 'Alice Chen'), settings: publicSettings(), epoch: 43 }));
    await vi.waitFor(() => expect(useSession.getState().verified).toBe(true));
    s = useSession.getState();
    expect(s).toMatchObject({ status: 'authenticated', epoch: 43, me: { displayName: 'Alice Chen' } });
    await vi.waitFor(() => expect(useSession.getState().users.get(2)?.online).toBe(true));
  });

  it('a 401 ends the restored session and deletes both snapshots', async () => {
    remember(1);
    await storage.set(sessionStorageKey(1), snapshot());
    await storage.set(queryCacheStorageKey(1), { format: 1 });
    const server = stubPendingMe();
    await restoreSessionSnapshot();
    expect(useSession.getState().status).toBe('authenticated');
    server.answer(unauthenticated());
    await vi.waitFor(() => expect(useSession.getState().status).toBe('anonymous'));
    expect(useSession.getState()).toMatchObject({ verified: true, me: null });
    expect(storage.data.has(sessionStorageKey(1))).toBe(false);
    expect(storage.data.has(queryCacheStorageKey(1))).toBe(false);
    expect(localStorage.getItem(LAST_USER_STORAGE_KEY)).toBeNull();
  });

  it('keeps showing the snapshot while offline and checks it again on the next hello', async () => {
    remember(1);
    await storage.set(sessionStorageKey(1), snapshot());
    const server = stubPendingMe();
    await restoreSessionSnapshot();
    server.answer(null);
    await vi.waitFor(() => expect(server.meRequests()).toBe(1));
    await Promise.resolve();
    expect(useSession.getState()).toMatchObject({ status: 'authenticated', verified: false, me: { id: 1 } });
    expect(storage.data.has(sessionStorageKey(1))).toBe(true);

    const off = installSessionHandlers();
    dispatchServerEvent({ type: 'hello', epoch: 9, userId: 1, serverTime: 0 });
    expect(server.meRequests()).toBe(2);
    server.answer(json({ user: me(1, 'Alice'), settings: publicSettings(), epoch: 9 }));
    await vi.waitFor(() => expect(useSession.getState().verified).toBe(true));
    // Verified: later hellos do not check again.
    dispatchServerEvent({ type: 'hello', epoch: 9, userId: 1, serverTime: 0 });
    expect(server.meRequests()).toBe(2);
    off();
  });

  it('another account behind the cookie replaces the snapshot user and drops their snapshots', async () => {
    remember(1);
    await storage.set(sessionStorageKey(1), snapshot());
    await storage.set(queryCacheStorageKey(1), { format: 1 });
    const server = stubPendingMe();
    await restoreSessionSnapshot();
    server.answer(json({ user: me(2, 'Bob'), settings: publicSettings(), epoch: 7 }));
    await vi.waitFor(() => expect(useSession.getState().verified).toBe(true));
    expect(useSession.getState().me?.id).toBe(2);
    expect(storage.data.has(sessionStorageKey(1))).toBe(false);
    expect(storage.data.has(queryCacheStorageKey(1))).toBe(false);
    expect(localStorage.getItem(LAST_USER_STORAGE_KEY)).toBe('2');
  });

  it.each([
    ['another format', { format: 99 }],
    ['another user', { userId: 2 }],
    ['me of another user', { me: me(2, 'Bob') }],
    ['too old', { savedAt: Date.now() - QUERY_PERSIST_MAX_AGE_MS - 1 }],
    ['no epoch', { epoch: undefined as unknown as number }],
  ])('drops a snapshot with %s', async (_, over) => {
    remember(1);
    await storage.set(sessionStorageKey(1), snapshot(over));
    const server = stubPendingMe();
    await expect(restoreSessionSnapshot()).resolves.toBe('none');
    expect(useSession.getState().status).toBe('unknown');
    expect(server.meRequests()).toBe(0);
    expect(storage.data.has(sessionStorageKey(1))).toBe(false);
  });

  it('does nothing without a remembered user', async () => {
    await storage.set(sessionStorageKey(1), snapshot());
    await expect(restoreSessionSnapshot()).resolves.toBe('none');
    expect(useSession.getState().status).toBe('unknown');
  });

  it('a slow store: shown when it arrives, unless the server answered first', async () => {
    remember(1);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const slow: KeyValueStore = { ...storage, get: async key => (await gate, storage.get(key)) };
    await storage.set(sessionStorageKey(1), snapshot());

    // The server is still thinking (the gate called loadSession): the late snapshot takes over the screen.
    let server = stubPendingMe();
    void loadSession().catch(() => {});
    expect(useSession.getState().status).toBe('loading');
    await expect(restoreSessionSnapshot({ storage: slow, budgetMs: 0 })).resolves.toBe('late');
    release();
    await vi.waitFor(() => expect(useSession.getState().status).toBe('authenticated'));
    expect(useSession.getState().verified).toBe(false);
    expect(server.meRequests()).toBe(1);     // the check already in flight, not a second one
    server.answer(json({ user: me(1, 'Alice'), settings: publicSettings(), epoch: 8 }));
    await vi.waitFor(() => expect(useSession.getState().verified).toBe(true));

    // The server already said 401: a snapshot arriving afterwards is not shown.
    resetSessionForTests();
    remember(1);
    let release2!: () => void;
    const gate2 = new Promise<void>(r => (release2 = r));
    // Like IndexedDB: the read is ordered before the 401's delete, only its answer comes late.
    let read: Promise<unknown> | undefined;
    const slow2: KeyValueStore = {
      ...storage,
      get: key => {
        const value = storage.get(key);
        return (read = gate2.then(() => value)) as never;
      },
    };
    server = stubPendingMe();
    const loaded = loadSession();
    await expect(restoreSessionSnapshot({ storage: slow2, budgetMs: 0 })).resolves.toBe('late');
    server.answer(unauthenticated());
    await expect(loaded).resolves.toBe('anonymous');
    release2();
    await read;
    await new Promise(r => setTimeout(r, 0));     // the restore's continuation after the read
    expect(useSession.getState().status).toBe('anonymous');
    expect(server.meRequests()).toBe(1);
  });

  it('persistence: nothing while unconfirmed, then at once, then throttled, flushed on pagehide', async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      const win = new EventTarget();
      const set = vi.spyOn(storage, 'set');
      remember(1);
      await storage.set(sessionStorageKey(1), snapshot());
      set.mockClear();
      const server = stubPendingMe();
      await restoreSessionSnapshot({ now: () => now });
      const stop = startSessionPersistence({ throttleMs: 5000, now: () => now, window: win as unknown as Window, document: null });
      expect(set).not.toHaveBeenCalled();

      server.answer(json({ user: me(1, 'Alice'), settings: publicSettings(), epoch: 8 }));
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));
      expect(set.mock.calls[0]![1]).toMatchObject({ epoch: 8, savedAt: now });

      now += 1000;
      useSession.getState().setPresence(1, false, 5);
      useSession.getState().setPublicSettings(publicSettings({ site: { groupName: '新组名' } as never }));
      expect(set).toHaveBeenCalledTimes(1);
      win.dispatchEvent(new Event('pagehide'));
      expect(set).toHaveBeenCalledTimes(2);
      expect(set.mock.calls[1]![1]).toMatchObject({ settings: { site: { groupName: '新组名' } } });

      now += 1000;
      useSession.getState().setPresence(1, true, 6);
      expect(set).toHaveBeenCalledTimes(2);
      now += 4000;
      await vi.advanceTimersByTimeAsync(4000);
      expect(set).toHaveBeenCalledTimes(3);

      stop();
      useSession.getState().setPresence(1, false, 7);
      await vi.advanceTimersByTimeAsync(10_000);
      win.dispatchEvent(new Event('pagehide'));
      expect(set).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('signing out and an expired session delete it', async () => {
    useSession.getState().setAuthenticated(me(1), publicSettings(), 1);
    await storage.set(sessionStorageKey(1), snapshot());
    clearSession();
    await vi.waitFor(() => expect(storage.data.has(sessionStorageKey(1))).toBe(false));

    useSession.getState().setAuthenticated(me(1), publicSettings(), 1);
    await storage.set(sessionStorageKey(1), snapshot());
    stubJsonFetch({ 'POST /api/auth/logout': {} });
    await signOut();
    expect(storage.data.has(sessionStorageKey(1))).toBe(false);
  });
});
