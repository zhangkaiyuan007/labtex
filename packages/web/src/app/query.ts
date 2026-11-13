// Server data cache (ARCH §8.3): one TanStack QueryClient for the app and the only place query keys are
// defined. SSE handlers of different features patch the same entries (qc.setQueryData), so besides the
// key each factory documents the shape stored under it; a feature that fills an entry must store exactly
// that shape. Keys are flat tuples with a distinct first element, so invalidating one kind of data never
// touches another by prefix accident.
//
// Persistence (WP0.5; REQUIREMENTS 访问速度, latency-verify.md G8): the entries whose keys a feature
// registered with registerPersistedQueryKeys() are written to IndexedDB under `lt:<userId>:query` and put
// back before the first render of the next visit, so the channel list, topics and the like paint at once
// instead of after a round trip per query. The flow:
//   main.tsx          restoreQueryCache()              snapshot of the last signed-in user, ≤ 150 ms budget
//                                                      (with the session snapshot, stores/session.ts)
//   loadSession()     adoptQueryCacheUser(me.id)       another user's snapshot is dropped before any render
//   session services  startQueryPersistence(…)         throttled writes (5 s) plus one on pagehide / hidden
//                     noteServerHello(epoch)           first SSE hello: refetch what came from the snapshot and
//                                                      what was fetched before the stream was up; all queries
//                                                      when the server epoch changed meanwhile
//   401 / logout      forgetQueryCache()               cache, snapshot and the remembered user are gone
// A snapshot is data the user could already see; it is a cache, never a source of truth: everything restored
// is refetched once the event stream is up, and SSE keeps it current from then on.
//
// The same holds for a query fetched during page load, before the first stream subscribed: an event published
// between the server's read and the subscription is in neither (a fresh stream has no Last-Event-ID to replay
// from). So the first hello also refetches, in the background, every query whose fetch started before it — one
// extra request per such query on a cold load, in exchange for never missing a build or a message.

import {
  dehydrate,
  hashKey,
  hydrate,
  partialMatchKey,
  QueryClient,
  type DehydratedState,
  type Query,
  type QueryKey,
} from '@tanstack/react-query';
import { isTransientError } from './api.ts';
import { appKeyValueStore, type KeyValueStore } from './kv.ts';

/** Queries that have started a fetch (any QueryClient made by createQueryClient), for the first hello. */
const fetchedQueries = new WeakSet<Query>();

/**
 * Retries transient failures (network, 5xx) twice; a 4xx answer is final. Records which queries start a
 * fetch (noteServerHello).
 */
export function createQueryClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        // SSE keeps the cache fresh and a resync invalidates everything, so refetching on focus would only
        // add load; stale entries are still refetched when a component mounts after a minute.
        staleTime: 60_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: false,
        retry: (failures, error) => failures < 2 && isTransientError(error),
      },
      mutations: { retry: false },
    },
  });
  qc.getQueryCache().subscribe(e => {
    if (e.type === 'updated' && e.action.type === 'fetch') fetchedQueries.add(e.query);
  });
  return qc;
}

export const queryClient = createQueryClient();

type Filter = Readonly<Record<string, string | number | boolean | null | undefined>>;

export const qk = {
  // ---------- session and site ----------
  /** `{ groupName, version }` of GET /api/public/info (login page) */
  publicInfo: () => ['publicInfo'] as const,
  /** UserSummary[] (the session store keeps the live map; this key is for pages that list users) */
  users: () => ['users'] as const,
  /** SessionView[] */
  sessions: () => ['sessions'] as const,
  /** string[] — the personal spelling dictionary */
  dictionary: () => ['dictionary'] as const,
  /** AccessTokenView[] — the personal access tokens (§7.6) */
  tokens: () => ['tokens'] as const,

  // ---------- channels, topics, messages ----------
  /** Channel[] */
  channels: () => ['channels'] as const,
  /** ChannelMember[] */
  channelMembers: (channelId: number) => ['channelMembers', channelId] as const,
  /** ChannelProjectRow[] */
  channelProjects: (channelId: number) => ['channelProjects', channelId] as const,
  /** Topic[] of one channel (closed ones included only when the page asked for them) */
  topics: (channelId: number) => ['topics', channelId] as const,
  /** GET /api/topics/recent rows: Array<Topic & { participantIds; participated }> */
  recentTopics: (filter?: Filter) => (filter ? (['recentTopics', filter] as const) : (['recentTopics'] as const)),
  /** infinite query, pages of { messages; hasMoreBefore; hasMoreAfter }, cursor = message id */
  messages: (topicId: number) => ['messages', topicId] as const,
  /** infinite query like `messages`, the channel's "全部消息" timeline (#89) */
  channelMessages: (channelId: number) => ['channelMessages', channelId] as const,
  /** ProjectPresence[] of GET /api/live */
  live: () => ['live'] as const,
  /** SearchHit[] */
  search: (filter: Filter) => ['search', filter] as const,

  // ---------- projects ----------
  /** ProjectSummary[] for one list filter ({ archived?: '1', deleted?: '1' }) */
  projects: (filter?: Filter) => (filter ? (['projects', filter] as const) : (['projects'] as const)),
  /** ProjectDetail */
  project: (projectId: number) => ['project', projectId] as const,
  /** Message[] (kind = 'quote') of one file, or of the whole project when fileId is null */
  quotes: (projectId: number, fileId: number | null) => ['quotes', projectId, fileId] as const,
  /** CommentThread[] */
  threads: (projectId: number) => ['threads', projectId] as const,

  // ---------- compile ----------
  /** { build; job; state; worker } of GET /api/projects/:id/compile, patched by compile.* events */
  compile: (projectId: number) => ['compile', projectId] as const,
  /** BuildView[] */
  builds: (projectId: number) => ['builds', projectId] as const,

  // ---------- history ----------
  /** infinite query, pages of { commits; hasMore; dirtySince } */
  history: (projectId: number) => ['history', projectId] as const,

  // ---------- invites and admin ----------
  /** InviteView[] for one target */
  invites: (kind: string, targetId: number | null) => ['invites', kind, targetId] as const,
  /** { settings; boot } */
  adminSettings: () => ['adminSettings'] as const,
  /** AdminUserView[] */
  adminUsers: () => ['adminUsers'] as const,
  /** infinite query of AuditEntry pages */
  audit: () => ['audit'] as const,
  /** CompileQueueView */
  adminCompile: () => ['adminCompile'] as const,
} as const;

export type QueryKeyName = keyof typeof qk;

// ---------------------------------------------------------------------------------------------------
// Persistence (WP0.5)
// ---------------------------------------------------------------------------------------------------

/** At most one write per this interval while the cache changes. */
export const QUERY_PERSIST_THROTTLE_MS = 5000;
/** How long the first render waits for IndexedDB (main.tsx); later arrivals still hydrate. */
export const QUERY_HYDRATE_BUDGET_MS = 150;
/** Older snapshots are dropped instead of restored. */
export const QUERY_PERSIST_MAX_AGE_MS = 7 * 24 * 3_600_000;
/** gcTime of persisted entries: they must outlive a page's 5 minutes unobserved to reach the next write. */
export const PERSISTED_QUERY_GC_MS = 24 * 3_600_000;
/** Bump when the stored shape changes; snapshots of another format are dropped. */
const SNAPSHOT_FORMAT = 1;
/** localStorage: the user whose snapshot main.tsx restores before the session is known. */
export const LAST_USER_STORAGE_KEY = 'lt.lastUser';

export const queryCacheStorageKey = (userId: number) => `lt:${userId}:query` as const;

export interface QueryCacheSnapshot {
  format: number;
  userId: number;
  /** Server epoch when it was written (hello.epoch / GET /api/auth/me). */
  epoch: number | null;
  savedAt: number;
  /** The registered prefixes at that time, kept registered after a restore (see registerPersistedQueryKeys). */
  prefixes: QueryKey[];
  state: DehydratedState;
}

// ---------- registry ----------

const persistedPrefixes = new Map<string, QueryKey>();

/**
 * Marks query keys for persistence: every entry whose key starts with one of `prefixes`, matched the way
 * TanStack's query filters match (partialMatchKey: `['topics']` covers every channel's topic list,
 * `qk.channels()` exactly the channel list). Features call it at module load. Prefixes restored from a snapshot stay registered for the session even when their feature's chunk is
 * not loaded yet, so a visit that never opens that page does not erase its entries from the next snapshot.
 * Returns a function that unregisters them.
 */
export function registerPersistedQueryKeys(prefixes: readonly QueryKey[]): () => void {
  const added: string[] = [];
  for (const prefix of prefixes) {
    const h = hashKey(prefix);
    if (!persistedPrefixes.has(h)) {
      persistedPrefixes.set(h, prefix);
      added.push(h);
    }
  }
  return () => {
    for (const h of added) persistedPrefixes.delete(h);
  };
}

export function isPersistedQueryKey(key: QueryKey): boolean {
  for (const prefix of persistedPrefixes.values()) if (partialMatchKey(key, prefix)) return true;
  return false;
}

// ---------- state of this page ----------

const persist = {
  /** User whose snapshot was restored (or is being restored), null when none. */
  restoredUser: null as number | null,
  /** Epoch of the restored snapshot; undefined when nothing was restored. */
  snapshotEpoch: undefined as number | null | undefined,
  /** queryHash of every entry that came from the snapshot. */
  hydrated: new Set<string>(),
  helloSeen: false,
  /** Epoch of the latest hello, for a snapshot that arrives after it. */
  helloEpoch: null as number | null,
  /** Bumped by adopt / forget, so a restore still in flight cannot apply a snapshot that was given up. */
  generation: 0,
  stop: null as (() => void) | null,
};

/**
 * The user the last signed-in session left behind (localStorage `lt.lastUser`), whose snapshots main.tsx
 * restores before the session is known; null when there is none. The session snapshot (stores/session.ts)
 * uses the same user.
 */
export function readLastUser(): number | null {
  try {
    const v = Number(localStorage.getItem(LAST_USER_STORAGE_KEY));
    return Number.isSafeInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function writeLastUser(userId: number | null): void {
  try {
    if (userId === null) localStorage.removeItem(LAST_USER_STORAGE_KEY);
    else localStorage.setItem(LAST_USER_STORAGE_KEY, String(userId));
  } catch {
    // storage blocked: the next visit simply starts without a snapshot
  }
}

function isSnapshot(v: unknown, userId: number, now: number): v is QueryCacheSnapshot {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Partial<QueryCacheSnapshot>;
  return (
    s.format === SNAPSHOT_FORMAT &&
    s.userId === userId &&
    typeof s.savedAt === 'number' &&
    now - s.savedAt <= QUERY_PERSIST_MAX_AGE_MS &&
    Array.isArray(s.prefixes) &&
    typeof s.state === 'object' &&
    s.state !== null &&
    Array.isArray(s.state.queries)
  );
}

/**
 * Refetches what came from the snapshot, or everything when the server restarted since it was taken. Returns
 * whether it invalidated everything.
 */
function invalidateRestored(qc: QueryClient, epoch: number): boolean {
  if (persist.snapshotEpoch === undefined) return false;
  const everything = persist.snapshotEpoch !== epoch;
  if (everything) {
    void qc.invalidateQueries();
  } else if (persist.hydrated.size > 0) {
    const hydrated = new Set(persist.hydrated);
    void qc.invalidateQueries({ predicate: q => hydrated.has(q.queryHash) });
  }
  persist.hydrated.clear();
  persist.snapshotEpoch = undefined;
  return everything;
}

/**
 * Refetches in the background (active queries; the others are marked stale) every query whose fetch started
 * before the stream's first hello, except `skip` (the snapshot's, refetched already). One still in flight is
 * refetched once it settles: cancelling it would only delay the first paint.
 */
function refetchEarlyFetches(qc: QueryClient, skip: ReadonlySet<string>): void {
  const cache = qc.getQueryCache();
  const settled = new Set<Query>();
  const inFlight = new Set<Query>();
  for (const q of cache.getAll()) {
    if (!fetchedQueries.has(q) || skip.has(q.queryHash)) continue;
    (q.state.fetchStatus === 'fetching' ? inFlight : settled).add(q);
  }
  const refetch = (queries: ReadonlySet<Query>) => void qc.invalidateQueries({ predicate: q => queries.has(q), refetchType: 'active' });
  if (settled.size > 0) refetch(settled);
  if (inFlight.size === 0) return;
  const off = cache.subscribe(e => {
    if (!inFlight.has(e.query)) return;
    const removed = e.type === 'removed';
    // Wait for the fetch's own outcome (success or error; a paused fetch is still under way), not for any other
    // event of the query, such as a component subscribing meanwhile.
    if (!removed && (e.type !== 'updated' || e.query.state.fetchStatus !== 'idle')) return;
    inFlight.delete(e.query);
    if (inFlight.size === 0) off();
    // Not from inside the cache's notification: the refetch dispatches to the same listeners.
    if (!removed) queueMicrotask(() => refetch(new Set([e.query])));
  });
}

export interface RestoreOptions {
  /** Default: the user remembered in localStorage by the last session. */
  userId?: number | null;
  budgetMs?: number;
  storage?: KeyValueStore;
  now?: () => number;
}

/**
 * Puts the last snapshot of `userId` into the cache. Resolves 'restored', 'none' (nothing usable), or 'late'
 * when the budget ran out first — the snapshot is then applied whenever it arrives, unless the session moved
 * on meanwhile (another user, logout). Hydration never overwrites newer data already in the cache.
 */
export async function restoreQueryCache(qc: QueryClient = queryClient, opts: RestoreOptions = {}): Promise<'restored' | 'none' | 'late'> {
  const userId = opts.userId === undefined ? readLastUser() : opts.userId;
  if (userId === null) return 'none';
  const storage = opts.storage ?? appKeyValueStore();
  const now = opts.now ?? Date.now;
  const generation = persist.generation;
  persist.restoredUser = userId;

  const load = (async () => {
    const snap = await storage.get<unknown>(queryCacheStorageKey(userId));
    if (generation !== persist.generation) return 'none' as const;
    if (!isSnapshot(snap, userId, now())) {
      if (snap !== undefined) void storage.delete(queryCacheStorageKey(userId));
      return 'none' as const;
    }
    registerPersistedQueryKeys(snap.prefixes);
    hydrate(qc, snap.state, { defaultOptions: { queries: { gcTime: PERSISTED_QUERY_GC_MS } } });
    for (const q of snap.state.queries) persist.hydrated.add(q.queryHash);
    persist.snapshotEpoch = snap.epoch;
    return 'restored' as const;
  })().catch(err => {
    console.warn('[query] could not restore the cache', err);
    return 'none' as const;
  });

  const budget = opts.budgetMs ?? QUERY_HYDRATE_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => (timer = setTimeout(() => resolve('late'), budget)));
  const result = await Promise.race([load, late]);
  clearTimeout(timer);
  if (result === 'late') {
    // If the stream said hello before the snapshot arrived, refetch the restored entries right away.
    void load.then(r => {
      if (r === 'restored' && persist.helloEpoch !== null) invalidateRestored(qc, persist.helloEpoch);
    });
  }
  return result;
}

/**
 * Called with the epoch of every SSE `hello`; only the session's first one does anything (later ones are
 * reconnects, whose missed events the server replays or answers with a resync): it refetches what came from
 * the snapshot, and what was fetched before the stream was up.
 */
export function noteServerHello(epoch: number, qc: QueryClient = queryClient): void {
  persist.helloEpoch = epoch;
  if (persist.helloSeen) return;
  persist.helloSeen = true;
  const restored = new Set(persist.hydrated);
  if (!invalidateRestored(qc, epoch)) refetchEarlyFetches(qc, restored);
}

/**
 * The session is known: GET /api/auth/me answered for `userId`. A snapshot restored for someone else is
 * dropped from the cache and from storage before anything renders; `userId` is remembered for the next visit.
 */
export function adoptQueryCacheUser(userId: number, qc: QueryClient = queryClient, storage: KeyValueStore = appKeyValueStore()): void {
  const previous = persist.restoredUser ?? readLastUser();
  if (previous !== null && previous !== userId) {
    persist.generation++;
    qc.clear();
    persist.hydrated.clear();
    persist.snapshotEpoch = undefined;
    void storage.delete(queryCacheStorageKey(previous));
  }
  persist.restoredUser = userId;
  writeLastUser(userId);
}

/**
 * Signed out or the session expired (401): stops persisting, clears the cache, deletes the snapshot and
 * forgets the remembered user.
 */
export function forgetQueryCache(qc: QueryClient = queryClient, storage: KeyValueStore = appKeyValueStore()): void {
  persist.stop?.();
  persist.generation++;
  const userId = persist.restoredUser ?? readLastUser();
  qc.clear();
  persist.hydrated.clear();
  persist.snapshotEpoch = undefined;
  persist.restoredUser = null;
  // The next session's stream starts afresh: its first hello counts again.
  persist.helloSeen = false;
  persist.helloEpoch = null;
  if (userId !== null) void storage.delete(queryCacheStorageKey(userId));
  writeLastUser(null);
}

export interface PersistOptions {
  userId: number;
  /** The server epoch to record with each snapshot. */
  getEpoch(): number | null;
  storage?: KeyValueStore;
  throttleMs?: number;
  now?: () => number;
  /** Where pagehide / visibilitychange come from (default: window, document). */
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  document?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | null;
}

/** The persisted part of the cache, normalised: a failed background refetch must not store an error state. */
export function snapshotQueries(qc: QueryClient): DehydratedState {
  const state = dehydrate(qc, {
    shouldDehydrateQuery: (q: Query) => q.state.data !== undefined && isPersistedQueryKey(q.queryKey),
    shouldDehydrateMutation: () => false,
  });
  return {
    mutations: [],
    queries: state.queries.map(q => ({
      ...q,
      state: { ...q.state, status: 'success', error: null, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: 'idle' },
    })),
  };
}

/**
 * Writes the registered part of the cache to storage at most every `throttleMs` while it changes, and at once
 * when the page is hidden or unloaded. Returns the function that stops it (pending changes are dropped).
 */
export function startQueryPersistence(qc: QueryClient, opts: PersistOptions): () => void {
  persist.stop?.();
  const storage = opts.storage ?? appKeyValueStore();
  const throttleMs = opts.throttleMs ?? QUERY_PERSIST_THROTTLE_MS;
  const now = opts.now ?? Date.now;
  const win = opts.window === undefined ? (typeof window === 'undefined' ? null : window) : opts.window;
  const doc = opts.document === undefined ? (typeof document === 'undefined' ? null : document) : opts.document;
  const key = queryCacheStorageKey(opts.userId);
  let dirty = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const write = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (stopped || !dirty) return;
    dirty = false;
    const snapshot: QueryCacheSnapshot = {
      format: SNAPSHOT_FORMAT,
      userId: opts.userId,
      epoch: opts.getEpoch(),
      savedAt: now(),
      prefixes: [...persistedPrefixes.values()],
      state: snapshotQueries(qc),
    };
    void storage.set(key, snapshot);
  };

  const unsubscribe = qc.getQueryCache().subscribe(event => {
    const relevant =
      (event.type === 'updated' && (event.action.type === 'success' || event.action.type === 'setState')) || event.type === 'removed';
    if (!relevant || !isPersistedQueryKey(event.query.queryKey)) return;
    dirty = true;
    timer ??= setTimeout(write, throttleMs);
  });
  const onHidden = () => {
    if (doc?.visibilityState === 'hidden') write();
  };
  win?.addEventListener('pagehide', write);
  doc?.addEventListener('visibilitychange', onHidden);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    if (timer !== null) clearTimeout(timer);
    win?.removeEventListener('pagehide', write);
    doc?.removeEventListener('visibilitychange', onHidden);
    if (persist.stop === stop) persist.stop = null;
  };
  persist.stop = stop;
  return stop;
}

/** Test helper: forget the registry and this page's persistence state. */
export function resetQueryPersistenceForTests(): void {
  persist.stop?.();
  persistedPrefixes.clear();
  persist.restoredUser = null;
  persist.snapshotEpoch = undefined;
  persist.hydrated.clear();
  persist.helloSeen = false;
  persist.helloEpoch = null;
  persist.generation++;
  writeLastUser(null);
}
