import { HttpError } from '@labtex/shared';
import { hashKey, QueryObserver, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryKeyValueStore, type KeyValueStore } from './kv.ts';
import {
  adoptQueryCacheUser,
  createQueryClient,
  forgetQueryCache,
  isPersistedQueryKey,
  LAST_USER_STORAGE_KEY,
  noteServerHello,
  PERSISTED_QUERY_GC_MS,
  qk,
  QUERY_HYDRATE_BUDGET_MS,
  QUERY_PERSIST_MAX_AGE_MS,
  QUERY_PERSIST_THROTTLE_MS,
  queryCacheStorageKey,
  registerPersistedQueryKeys,
  resetQueryPersistenceForTests,
  restoreQueryCache,
  snapshotQueries,
  startQueryPersistence,
  type QueryCacheSnapshot,
} from './query.ts';

describe('query keys', () => {
  it('gives every kind of data its own first element', () => {
    const samples = [
      qk.publicInfo(), qk.users(), qk.sessions(), qk.dictionary(), qk.tokens(), qk.channels(), qk.channelMembers(1), qk.channelProjects(1),
      qk.topics(1), qk.recentTopics(), qk.messages(1), qk.channelMessages(1), qk.live(), qk.search({ q: 'x' }), qk.projects(),
      qk.project(1), qk.quotes(1, 2), qk.threads(1), qk.compile(1), qk.builds(1), qk.history(1), qk.invites('site', null),
      qk.adminSettings(), qk.adminUsers(), qk.audit(), qk.adminCompile(),
    ];
    const heads = samples.map(k => k[0]);
    expect(new Set(heads).size).toBe(heads.length);
    expect(Object.keys(qk)).toHaveLength(samples.length);
  });

  it('is stable for equal arguments and distinct for different ones', () => {
    expect(hashKey(qk.project(3))).toBe(hashKey(qk.project(3)));
    expect(hashKey(qk.project(3))).not.toBe(hashKey(qk.project(4)));
    expect(hashKey(qk.quotes(1, null))).not.toBe(hashKey(qk.quotes(1, 2)));
    expect(qk.recentTopics({ q: 'a' })[0]).toBe(qk.recentTopics()[0]);
  });
});

describe('query client', () => {
  it('retries transient errors only, at most twice', () => {
    const retry = createQueryClient().getDefaultOptions().queries!.retry as (n: number, e: unknown) => boolean;
    expect(retry(0, new HttpError('internal', 'x'))).toBe(true);
    expect(retry(1, new HttpError('unavailable', 'x'))).toBe(true);
    expect(retry(2, new HttpError('unavailable', 'x'))).toBe(false);
    expect(retry(0, new HttpError('not_found', 'x'))).toBe(false);
    expect(retry(0, new HttpError('forbidden', 'x'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------
// Persistence (happy-dom has no IndexedDB: an in-memory store stands in for it)
// ---------------------------------------------------------------------------------------------------

describe('query cache persistence', () => {
  beforeEach(() => resetQueryPersistenceForTests());
  afterEach(() => {
    resetQueryPersistenceForTests();
    vi.useRealTimers();
  });

  /** A client with some data: two persisted kinds (channels, topics) and one that is not (search). */
  function seeded() {
    const qc = createQueryClient();
    qc.setQueryData(qk.channels(), [{ id: 1, name: 'general' }]);
    qc.setQueryData(qk.topics(1), [{ id: 10, title: 'hello' }]);
    qc.setQueryData(qk.search({ q: 'x' }), [{ id: 99 }]);
    return qc;
  }

  function persistNow(qc: QueryClient, storage: KeyValueStore, userId = 7, epoch: number | null = 100) {
    vi.useFakeTimers();
    const stop = startQueryPersistence(qc, { userId, getEpoch: () => epoch, storage, window: null, document: null });
    qc.setQueryData(qk.channels(), (old: unknown) => old);    // any change of a persisted entry
    qc.setQueryData(qk.channels(), [{ id: 1, name: 'general' }]);
    vi.advanceTimersByTime(QUERY_PERSIST_THROTTLE_MS);
    stop();
    vi.useRealTimers();
  }

  it('matches registered prefixes element by element', () => {
    const off = registerPersistedQueryKeys([qk.channels(), ['topics']]);
    expect(isPersistedQueryKey(qk.channels())).toBe(true);
    expect(isPersistedQueryKey(qk.topics(3))).toBe(true);
    expect(isPersistedQueryKey(qk.channelMembers(3))).toBe(false);
    expect(isPersistedQueryKey(qk.search({ q: 'x' }))).toBe(false);
    off();
    expect(isPersistedQueryKey(qk.channels())).toBe(false);
  });

  it('writes only registered entries, at most once per 5 s while the cache changes', async () => {
    vi.useFakeTimers();
    registerPersistedQueryKeys([qk.channels(), ['topics']]);
    const storage = memoryKeyValueStore();
    const set = vi.spyOn(storage, 'set');
    const qc = createQueryClient();
    const stop = startQueryPersistence(qc, { userId: 7, getEpoch: () => 100, storage, window: null, document: null, now: () => 5000 });
    qc.setQueryData(qk.channels(), [{ id: 1 }]);
    qc.setQueryData(qk.search({ q: 'x' }), [{ id: 2 }]);       // not registered: ignored
    await vi.advanceTimersByTimeAsync(1000);
    qc.setQueryData(qk.topics(1), [{ id: 10 }]);
    await vi.advanceTimersByTimeAsync(QUERY_PERSIST_THROTTLE_MS - 1001);
    expect(set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(set).toHaveBeenCalledTimes(1);
    const snap = storage.data.get(queryCacheStorageKey(7)) as QueryCacheSnapshot;
    expect(snap).toMatchObject({ userId: 7, epoch: 100, savedAt: 5000 });
    expect(snap.state.queries.map(q => q.queryKey)).toEqual([qk.channels(), qk.topics(1)]);

    qc.setQueryData(qk.search({ q: 'y' }), []);
    await vi.advanceTimersByTimeAsync(QUERY_PERSIST_THROTTLE_MS * 2);
    expect(set).toHaveBeenCalledTimes(1);                      // nothing persisted changed
    stop();
    qc.setQueryData(qk.channels(), []);
    await vi.advanceTimersByTimeAsync(QUERY_PERSIST_THROTTLE_MS * 2);
    expect(set).toHaveBeenCalledTimes(1);                      // stopped
  });

  it('writes at once on pagehide and when the page is hidden', async () => {
    registerPersistedQueryKeys([qk.channels()]);
    const storage = memoryKeyValueStore();
    const set = vi.spyOn(storage, 'set');
    const qc = createQueryClient();
    const win = new EventTarget();
    let visibility: DocumentVisibilityState = 'visible';
    const doc = Object.defineProperty(new EventTarget(), 'visibilityState', { get: () => visibility }) as unknown as Document;
    const stop = startQueryPersistence(qc, { userId: 7, getEpoch: () => 1, storage, window: win as Window, document: doc });
    win.dispatchEvent(new Event('pagehide'));
    expect(set).not.toHaveBeenCalled();                        // nothing changed yet
    qc.setQueryData(qk.channels(), [{ id: 1 }]);
    win.dispatchEvent(new Event('pagehide'));
    expect(set).toHaveBeenCalledTimes(1);
    qc.setQueryData(qk.channels(), [{ id: 2 }]);
    visibility = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(set).toHaveBeenCalledTimes(2);
    stop();
  });

  it('stores entries whose background refetch failed as plain data', () => {
    registerPersistedQueryKeys([qk.channels()]);
    const qc = createQueryClient();
    qc.setQueryData(qk.channels(), [{ id: 1 }]);
    qc.getQueryCache().find({ queryKey: qk.channels() })!.setState({ status: 'error', error: new Error('offline'), fetchFailureCount: 3 });
    const [q] = snapshotQueries(qc).queries;
    expect(q!.state).toMatchObject({ status: 'success', error: null, fetchFailureCount: 0, data: [{ id: 1 }] });
  });

  it('restores the last user\'s snapshot before the first render, and refetches it on the first hello', async () => {
    registerPersistedQueryKeys([qk.channels(), ['topics']]);
    const storage = memoryKeyValueStore();
    persistNow(seeded(), storage, 7, 100);
    resetQueryPersistenceForTests();                           // a new page load: empty registry
    adoptQueryCacheUser(7, createQueryClient(), storage);      // the previous visit remembered user 7

    const qc = createQueryClient();
    expect(await restoreQueryCache(qc, { storage })).toBe('restored');
    expect(qc.getQueryData(qk.channels())).toEqual([{ id: 1, name: 'general' }]);
    expect(qc.getQueryData(qk.topics(1))).toEqual([{ id: 10, title: 'hello' }]);
    expect(qc.getQueryData(qk.search({ q: 'x' }))).toBeUndefined();
    // The snapshot's prefixes count as registered although no feature registered them on this page.
    expect(isPersistedQueryKey(qk.topics(2))).toBe(true);
    expect(qc.getQueryCache().find({ queryKey: qk.channels() })!.gcTime).toBe(PERSISTED_QUERY_GC_MS);

    qc.setQueryData(qk.channelMembers(1), []);                 // fetched on this page, not restored
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    noteServerHello(100, qc);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(qc.getQueryCache().find({ queryKey: qk.channels() })!.state.isInvalidated).toBe(true);
    expect(qc.getQueryCache().find({ queryKey: qk.topics(1) })!.state.isInvalidated).toBe(true);
    expect(qc.getQueryCache().find({ queryKey: qk.channelMembers(1) })!.state.isInvalidated).toBe(false);
    noteServerHello(100, qc);                                  // reconnects replay events: nothing to do
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('refetches everything when the server epoch changed since the snapshot', async () => {
    registerPersistedQueryKeys([qk.channels()]);
    const storage = memoryKeyValueStore();
    persistNow(seeded(), storage, 7, 100);
    const qc = createQueryClient();
    await restoreQueryCache(qc, { userId: 7, storage });
    qc.setQueryData(qk.channelMembers(1), []);
    noteServerHello(200, qc);
    expect(qc.getQueryCache().getAll().every(q => q.state.isInvalidated)).toBe(true);
  });

  it('gives IndexedDB 150 ms, then renders without it and hydrates when it arrives', async () => {
    vi.useFakeTimers();
    registerPersistedQueryKeys([qk.channels()]);
    const storage = memoryKeyValueStore();
    persistNow(seeded(), storage, 7, 100);
    vi.useFakeTimers();
    const slow: KeyValueStore = { ...storage, get: key => new Promise(r => setTimeout(() => r(storage.get(key)), 400)) };
    const qc = createQueryClient();
    const result = restoreQueryCache(qc, { userId: 7, storage: slow });
    await vi.advanceTimersByTimeAsync(QUERY_HYDRATE_BUDGET_MS);
    expect(await result).toBe('late');
    expect(qc.getQueryData(qk.channels())).toBeUndefined();
    noteServerHello(100, qc);                                  // the stream was faster than IndexedDB
    await vi.advanceTimersByTimeAsync(400);
    expect(qc.getQueryData(qk.channels())).toEqual([{ id: 1, name: 'general' }]);
    expect(qc.getQueryCache().find({ queryKey: qk.channels() })!.state.isInvalidated).toBe(true);
  });

  it('drops snapshots of another user, another format or older than 7 days', async () => {
    registerPersistedQueryKeys([qk.channels()]);
    const storage = memoryKeyValueStore();
    persistNow(seeded(), storage, 7);
    const snap = storage.data.get(queryCacheStorageKey(7)) as QueryCacheSnapshot;

    storage.data.set(queryCacheStorageKey(8), { ...snap });    // stored under 8 but written for 7
    expect(await restoreQueryCache(createQueryClient(), { userId: 8, storage })).toBe('none');
    expect(storage.data.has(queryCacheStorageKey(8))).toBe(false);

    storage.data.set(queryCacheStorageKey(7), { ...snap, format: 999 });
    expect(await restoreQueryCache(createQueryClient(), { userId: 7, storage })).toBe('none');

    storage.data.set(queryCacheStorageKey(7), snap);
    const old = () => snap.savedAt + QUERY_PERSIST_MAX_AGE_MS + 1;
    expect(await restoreQueryCache(createQueryClient(), { userId: 7, storage, now: old })).toBe('none');
    expect(await restoreQueryCache(createQueryClient(), { userId: null, storage })).toBe('none');
  });

  it('clears a snapshot restored for someone else as soon as the session is known', async () => {
    registerPersistedQueryKeys([qk.channels()]);
    const storage = memoryKeyValueStore();
    persistNow(seeded(), storage, 7);
    const qc = createQueryClient();
    await restoreQueryCache(qc, { userId: 7, storage });
    expect(qc.getQueryData(qk.channels())).toBeDefined();
    adoptQueryCacheUser(8, qc, storage);
    expect(qc.getQueryData(qk.channels())).toBeUndefined();
    await Promise.resolve();
    expect(storage.data.has(queryCacheStorageKey(7))).toBe(false);
    expect(localStorage.getItem(LAST_USER_STORAGE_KEY)).toBe('8');
  });

  it('forgets cache, snapshot and user on logout or 401', async () => {
    registerPersistedQueryKeys([qk.channels()]);
    const storage = memoryKeyValueStore();
    const qc = seeded();
    adoptQueryCacheUser(7, qc, storage);
    persistNow(qc, storage, 7);
    expect(storage.data.has(queryCacheStorageKey(7))).toBe(true);
    const stop = startQueryPersistence(qc, { userId: 7, getEpoch: () => 1, storage, window: null, document: null });
    forgetQueryCache(qc, storage);
    await Promise.resolve();
    expect(qc.getQueryCache().getAll()).toEqual([]);
    expect(storage.data.has(queryCacheStorageKey(7))).toBe(false);
    expect(localStorage.getItem(LAST_USER_STORAGE_KEY)).toBeNull();
    // Persistence was stopped by forget: later changes are not written back.
    vi.useFakeTimers();
    qc.setQueryData(qk.channels(), [{ id: 5 }]);
    vi.advanceTimersByTime(QUERY_PERSIST_THROTTLE_MS);
    await Promise.resolve();
    expect(storage.data.has(queryCacheStorageKey(7))).toBe(false);
    stop();
  });

  it('round-trips infinite query data', async () => {
    registerPersistedQueryKeys([['messages']]);
    const storage = memoryKeyValueStore();
    const qc = createQueryClient();
    const data = { pages: [{ messages: [{ id: 1 }], hasMoreBefore: true, hasMoreAfter: false }], pageParams: [null] };
    qc.setQueryData(qk.messages(5), data);
    vi.useFakeTimers();
    const stop = startQueryPersistence(qc, { userId: 7, getEpoch: () => 1, storage, window: null, document: null });
    qc.setQueryData(qk.messages(5), { ...data });
    vi.advanceTimersByTime(QUERY_PERSIST_THROTTLE_MS);
    stop();
    vi.useRealTimers();
    const fresh = createQueryClient();
    await restoreQueryCache(fresh, { userId: 7, storage });
    expect(fresh.getQueryData(qk.messages(5))).toEqual(data);
  });
});

// ---------------------------------------------------------------------------------------------------
// The first hello and queries fetched before the stream was up (no snapshot involved)
// ---------------------------------------------------------------------------------------------------

describe('the first hello refetches what was fetched before it', () => {
  beforeEach(() => resetQueryPersistenceForTests());
  afterEach(() => resetQueryPersistenceForTests());

  /**
   * A server whose state changes by "events": a query reads `version`, and publish() bumps it as an event the
   * page would only hear about once its stream is subscribed. `hold` keeps the next answers back.
   */
  function server() {
    const s = { version: 1, reads: 0, held: [] as Array<() => void>, hold: false };
    const read = () => {
      s.reads++;
      const v = s.version;   // read when the request reaches the server
      return s.hold ? new Promise<number>(resolve => s.held.push(() => resolve(v))) : Promise.resolve(v);
    };
    return { s, read, publish: () => s.version++, release: () => s.held.splice(0).forEach(f => f()) };
  }

  /** An active query (a mounted component's observer). */
  function watch(qc: QueryClient, key: readonly unknown[], read: () => Promise<number>) {
    const observer = new QueryObserver(qc, { queryKey: key, queryFn: read });
    return observer.subscribe(() => {});
  }

  it('an event between a query\'s read and the hello is not lost', async () => {
    const qc = createQueryClient();
    const { s, read, publish } = server();
    const off = watch(qc, qk.compile(1), read);
    await vi.waitFor(() => expect(qc.getQueryData(qk.compile(1))).toBe(1));
    publish();                                 // a build lands before the page's stream is subscribed
    noteServerHello(5, qc);
    await vi.waitFor(() => expect(qc.getQueryData(qk.compile(1))).toBe(2));
    expect(s.reads).toBe(2);

    noteServerHello(5, qc);                    // a reconnect: the server replays, nothing to refetch
    await new Promise(r => setTimeout(r, 0));
    expect(s.reads).toBe(2);
    off();
  });

  it('a query still in flight at the hello is refetched once it has answered, not cancelled', async () => {
    const qc = createQueryClient();
    const { s, read, publish, release } = server();
    s.hold = true;
    const off = watch(qc, qk.messages(3), read);
    await vi.waitFor(() => expect(s.reads).toBe(1));
    publish();
    noteServerHello(5, qc);
    expect(qc.getQueryState(qk.messages(3))?.fetchStatus).toBe('fetching');
    const second = watch(qc, qk.messages(3), read);   // another component mounts meanwhile
    await new Promise(r => setTimeout(r, 0));
    expect(s.reads).toBe(1);                   // not cancelled and sent again: its answer is on the way
    s.hold = false;
    release();                                 // the first answer (read before the event) still arrives
    await vi.waitFor(() => expect(qc.getQueryData(qk.messages(3))).toBe(2));
    expect(s.reads).toBe(2);
    second();
    off();
  });

  it('leaves alone what was fetched after the hello, and data no fetch produced', async () => {
    const qc = createQueryClient();
    const { s, read } = server();
    qc.setQueryData(qk.channelMembers(1), []);            // e.g. seeded from a mutation's answer
    noteServerHello(5, qc);
    const off = watch(qc, qk.compile(2), read);
    await vi.waitFor(() => expect(qc.getQueryData(qk.compile(2))).toBe(1));
    await new Promise(r => setTimeout(r, 0));
    expect(s.reads).toBe(1);
    expect(qc.getQueryState(qk.channelMembers(1))?.isInvalidated).toBe(false);
    off();
  });

  it('marks an inactive early query stale instead of fetching it', async () => {
    const qc = createQueryClient();
    const { s, read } = server();
    const off = watch(qc, qk.project(4), read);
    await vi.waitFor(() => expect(qc.getQueryData(qk.project(4))).toBe(1));
    off();                                                 // the page that used it is gone
    noteServerHello(5, qc);
    await new Promise(r => setTimeout(r, 0));
    expect(s.reads).toBe(1);
    expect(qc.getQueryState(qk.project(4))?.isInvalidated).toBe(true);
  });

  it('a new session after sign-out counts its own first hello', async () => {
    const qc = createQueryClient();
    noteServerHello(5, qc);
    forgetQueryCache(qc, memoryKeyValueStore());
    const { s, read, publish } = server();
    const off = watch(qc, qk.channels(), read);
    await vi.waitFor(() => expect(qc.getQueryData(qk.channels())).toBe(1));
    publish();
    noteServerHello(5, qc);
    await vi.waitFor(() => expect(qc.getQueryData(qk.channels())).toBe(2));
    expect(s.reads).toBe(2);
    off();
  });
});
