// App-wide session state (ARCH §8.3): who I am, everyone's summary, public settings, the SSE connection,
// the compile worker and the unread total shown in the title. One zustand store, owned by WP0; features
// read it (useSession(selector)) and never write to it except through the exported actions.
//
// Data flow:
// - loadSession(): GET /api/auth/me decides authenticated / anonymous; GET /api/users fills `users` once.
// - installSessionHandlers(): keeps the store current from SSE (`user.upsert` → names, colours, roles;
//   `user.presence` → online dots, `settings.updated`, `worker.status`), mirrors the connection state, and
//   reloads users after a resync
//   or when an event names someone the map does not know yet (noteUserIds: a member who just joined).
// - The persisted query cache (query.ts) follows the session: adopted for the user /api/auth/me names,
//   forgotten when the session ends. An explicit signOut() also deletes the user's local file copies and
//   unsent message drafts.
// - Session snapshot (先渲染后校验, ARCH §8.3): me, public settings, epoch and users are kept in IndexedDB
//   under `lt:<userId>:session`. main.tsx restores the last user's snapshot with the query cache, so the gate
//   renders at once with `status: 'authenticated', verified: false`, and GET /api/auth/me checks it in the
//   background: 200 replaces it (verified), 401 ends the session as usual, a network error keeps showing it
//   (offline) until the next SSE hello retries. Deleted, like the query snapshot, on 401 and on sign-out.

import type { Me, PublicSettings, UserSummary } from '@labtex/shared';
import { create } from 'zustand';
import { api } from '../api.ts';
import { draftKeyPrefix } from '../browser-keys.ts';
import { noteServerTime } from '../server-clock.ts';
import { appKeyValueStore, deleteDatabasesWithPrefix, type KeyValueStore } from '../kv.ts';
import {
  adoptQueryCacheUser,
  forgetQueryCache,
  QUERY_HYDRATE_BUDGET_MS,
  QUERY_PERSIST_MAX_AGE_MS,
  QUERY_PERSIST_THROTTLE_MS,
  readLastUser,
} from '../query.ts';
import { onConnectionState, onResync, onServerEvent, type ConnectionState } from '../sse.ts';
import { useNet } from './net.ts';

export type AuthStatus = 'unknown' | 'loading' | 'authenticated' | 'anonymous';
export type WorkerStatus = 'up' | 'down' | 'unknown';

export interface SessionState {
  status: AuthStatus;
  /**
   * Whether `status` was settled by the server in this page (GET /api/auth/me, or a 401 / sign-out). False
   * while 'unknown' / 'loading', and while 'authenticated' rests on the last visit's session snapshot.
   * Pages outside the gate (login, invite) that branch on "signed in" wait for it.
   */
  verified: boolean;
  me: Me | null;
  /** Every user of the site by id (GET /api/users), with live `online` / `lastSeenAt`. */
  users: ReadonlyMap<number, UserSummary>;
  publicSettings: PublicSettings | null;
  /** Server process epoch from GET /api/auth/me; the SSE client compares it with `hello.epoch`. */
  epoch: number | null;
  sse: ConnectionState;
  worker: { status: WorkerStatus; engineImpl: string | null };
  /** Title prefix "(N) " (§8.12): mentions plus unread of channels set to notify = 'all'. */
  unreadTotal: number;

  setAuthenticated(me: Me, settings: PublicSettings, epoch: number): void;
  setAnonymous(): void;
  /** After PATCH /api/me and similar: replaces `me` and its entry in `users`. */
  setMe(me: Me): void;
  setUsers(users: readonly UserSummary[]): void;
  upsertUser(user: UserSummary): void;
  setPresence(userId: number, online: boolean, lastSeenAt: number): void;
  setPublicSettings(settings: PublicSettings): void;
  setSse(state: ConnectionState): void;
  setWorker(status: WorkerStatus, engineImpl: string | null): void;
  setUnreadTotal(n: number): void;
}

const initial = {
  status: 'unknown' as AuthStatus,
  verified: false,
  me: null,
  users: new Map<number, UserSummary>() as ReadonlyMap<number, UserSummary>,
  publicSettings: null,
  epoch: null,
  sse: 'idle' as ConnectionState,
  worker: { status: 'unknown' as WorkerStatus, engineImpl: null },
  unreadTotal: 0,
};

/** Me without the private fields, as it appears in the users map. */
function summaryOf(me: Me): UserSummary {
  const { id, username, displayName, colorIndex, siteRole, disabled, online, lastSeenAt } = me;
  return { id, username, displayName, colorIndex, siteRole, disabled, online, lastSeenAt };
}

export const useSession = create<SessionState>()(set => ({
  ...initial,

  setAuthenticated: (me, settings, epoch) =>
    set(s => ({
      status: 'authenticated',
      verified: true,
      me,
      publicSettings: settings,
      epoch,
      users: withUser(s.users, summaryOf(me)),
      // PublicSettings.engineImpl is null exactly when the worker is offline (§4.7).
      worker: { status: settings.engineImpl === null ? 'down' : 'up', engineImpl: settings.engineImpl },
    })),
  setAnonymous: () => set({ ...initial, status: 'anonymous', verified: true, users: new Map() }),
  setMe: me => set(s => ({ me, users: withUser(s.users, summaryOf(me)) })),
  setUsers: users =>
    set(s => {
      const map = new Map(users.map(u => [u.id, u] as const));
      // GET /api/users may be older than presence events that arrived meanwhile; keep my own record.
      if (s.me && !map.has(s.me.id)) map.set(s.me.id, summaryOf(s.me));
      return { users: map };
    }),
  upsertUser: user => set(s => ({ users: withUser(s.users, user) })),
  setPresence: (userId, online, lastSeenAt) =>
    set(s => {
      const u = s.users.get(userId);
      if (!u) return {};
      const users = withUser(s.users, { ...u, online, lastSeenAt });
      return s.me?.id === userId ? { users, me: { ...s.me, online, lastSeenAt } } : { users };
    }),
  setPublicSettings: settings => set({ publicSettings: settings }),
  setSse: sse => set({ sse }),
  setWorker: (status, engineImpl) => set({ worker: { status, engineImpl } }),
  setUnreadTotal: unreadTotal => set(s => (s.unreadTotal === unreadTotal ? {} : { unreadTotal })),
}));

function withUser(users: ReadonlyMap<number, UserSummary>, user: UserSummary): ReadonlyMap<number, UserSummary> {
  const next = new Map(users);
  next.set(user.id, user);
  return next;
}

// ---------------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------------

let loading: Promise<AuthStatus> | null = null;

/** The store shows a restored session snapshot that the server has not confirmed yet. */
function showsSnapshot(s: SessionState): boolean {
  return s.status === 'authenticated' && !s.verified;
}

/**
 * Loads the session once (concurrent callers share the request). Resolves to the resulting status;
 * a network failure rejects and leaves the status 'unknown' so the gate can offer a retry — or, when a
 * restored snapshot is showing, keeps showing it. A snapshot is validated, not trusted: it counts as unknown.
 * `force` reloads even when the status is already known: after POST /api/auth/login or register.
 */
export function loadSession(opts: { force?: boolean } = {}): Promise<AuthStatus> {
  if (loading) return loading;
  const store = useSession.getState();
  if (!opts.force && store.verified && (store.status === 'authenticated' || store.status === 'anonymous')) {
    return Promise.resolve(store.status);
  }
  // A snapshot keeps the pages up while it is checked; otherwise the gate shows its fallback.
  if (!showsSnapshot(store)) useSession.setState({ status: 'loading' });
  loading = (async () => {
    try {
      const { user, settings, epoch } = await api('GET /api/auth/me', {});
      // Another account's snapshots go (the session one here, the query one in adoptQueryCacheUser) before
      // the store switches to this user.
      const previous = readLastUser();
      if (previous !== null && previous !== user.id) void appKeyValueStore().delete(sessionStorageKey(previous));
      adoptQueryCacheUser(user.id);
      useSession.getState().setAuthenticated(user, settings, epoch);
      void loadUsers();
      return 'authenticated' as const;
    } catch (err) {
      if ((err as { status?: unknown }).status === 401) {
        forgetSessionSnapshot();
        forgetQueryCache();
        useSession.getState().setAnonymous();
        return 'anonymous' as const;
      }
      if (!showsSnapshot(useSession.getState())) useSession.setState({ status: 'unknown' });
      throw err;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** (Re)loads the users map; failures are logged and leave the previous map in place. */
export async function loadUsers(): Promise<void> {
  try {
    const { users } = await api('GET /api/users', {});
    useSession.getState().setUsers(users);
  } catch (err) {
    console.warn('[session] could not load users', err);
  }
}

/** How long noteUserIds() gathers unknown ids before it reloads the users map once. */
export const UNKNOWN_USER_RELOAD_MS = 300;

/** Ids already asked for since the last resync (a deleted account stays unknown: ask once, not per event). */
const askedFor = new Set<number>();
let unknownTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Someone the users map does not know yet turned up (an event names them): reloads the map once, a little
 * later, so a burst of events costs one request. The event stream has no "user created" event (§5.6), so
 * this is how an open tab learns about a member or guest who joined through an invite after it loaded:
 * their first presence event, their channel membership, their message or comment. Ids that are still
 * unknown afterwards (deleted accounts, people a guest may not see) are not asked for again until a resync.
 */
export function noteUserIds(ids: Iterable<number | null | undefined>): void {
  const s = useSession.getState();
  if (s.status !== 'authenticated') return;
  let unknown = false;
  for (const id of ids) {
    if (id == null || id <= 0 || s.users.has(id) || askedFor.has(id)) continue;
    askedFor.add(id);
    unknown = true;
  }
  if (!unknown || unknownTimer !== null) return;
  unknownTimer = setTimeout(() => {
    unknownTimer = null;
    void loadUsers();
  }, UNKNOWN_USER_RELOAD_MS);
}

/**
 * Forgets the session locally: store, cached server data (in memory and the IndexedDB snapshot), measured
 * connection quality. Used when the server says 401 and by signOut(); the session gate then sends the user
 * to /login.
 */
export function clearSession(): void {
  forgetSessionSnapshot();
  forgetQueryCache();
  useNet.getState().reset();
  useSession.getState().setAnonymous();
}

/**
 * Logs out (POST /api/auth/logout) and forgets the session even if the request fails. Unlike an expired
 * session it also deletes what the user kept on this device: the local file copies and the outbox
 * (`lt:<userId>:*` IndexedDB databases, see CollabSession in contracts.ts) and the unsent message drafts
 * (`lt.draft.<userId>.*` in localStorage). Leaving on purpose means nothing of theirs should stay on a
 * shared computer; an expired session (401) keeps them, as they may hold work not sent yet.
 */
export async function signOut(): Promise<void> {
  const userId = useSession.getState().me?.id ?? null;
  try {
    await api('POST /api/auth/logout', {});
  } finally {
    clearSession();
    if (userId !== null) {
      void deleteDatabasesWithPrefix(`lt:${userId}:`);
      deleteLocalStorageWithPrefix(draftKeyPrefix(userId));
    }
  }
}

function deleteLocalStorageWithPrefix(prefix: string): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // storage blocked: nothing was kept there either
  }
}

// ---------------------------------------------------------------------------------------------------
// SSE wiring
// ---------------------------------------------------------------------------------------------------

/** Keeps the store in sync with the event stream. Returns a function that removes the handlers. */
export function installSessionHandlers(): () => void {
  const offs = [
    onServerEvent('user.presence', ev => {
      useSession.getState().setPresence(ev.userId, ev.online, ev.lastSeenAt);
      // A presence event for an unknown id is a new account's first connection (setPresence dropped it).
      noteUserIds([ev.userId]);
    }),
    // A new account, a rename, a colour or role change, disabling (ARCH §5.6): online / lastSeenAt stay ours,
    // they belong to user.presence. My own summary also updates `me` (another tab changed the name).
    onServerEvent('user.upsert', ev => {
      const s = useSession.getState();
      const old = s.users.get(ev.user.id);
      const user = old ? { ...ev.user, online: old.online, lastSeenAt: old.lastSeenAt } : ev.user;
      s.upsertUser(user);
      if (s.me && s.me.id === user.id) {
        s.setMe({ ...s.me, username: user.username, displayName: user.displayName, colorIndex: user.colorIndex, siteRole: user.siteRole, disabled: user.disabled });
      }
    }),
    // Events that name a person: the users map must know them before the rows render their names.
    onServerEvent('channel.member', ev => noteUserIds([ev.role === null ? null : ev.userId])),
    onServerEvent('project.member', ev => noteUserIds([ev.role === null ? null : ev.userId])),
    onServerEvent('message.created', ev => noteUserIds([ev.message.authorId])),
    onServerEvent('thread.upsert', ev => noteUserIds([ev.thread.createdBy])),
    onServerEvent('typing', ev => noteUserIds([ev.userId])),
    onServerEvent('mention', ev => noteUserIds([ev.by])),
    onServerEvent('settings.updated', ev => useSession.getState().setPublicSettings(ev.settings)),
    onServerEvent('worker.status', ev => {
      const s = useSession.getState();
      s.setWorker(ev.status, ev.engineImpl);
      if (s.publicSettings) s.setPublicSettings({ ...s.publicSettings, engineImpl: ev.engineImpl });
    }),
    onServerEvent('hello', ev => {
      noteServerTime(ev.serverTime);
      useSession.setState({ epoch: ev.epoch });
      // The stream is up, so the server is reachable: a snapshot whose check failed offline is checked again.
      if (showsSnapshot(useSession.getState())) loadSession().catch(() => {});
    }),
    onConnectionState(state => useSession.getState().setSse(state)),
    // Presence and new accounts may have been missed while the stream was down.
    onResync(() => {
      askedFor.clear();
      void loadUsers();
    }),
  ];
  return () => {
    for (const off of offs) off();
    if (unknownTimer !== null) clearTimeout(unknownTimer);
    unknownTimer = null;
  };
}

// ---------------------------------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------------------------------

/** A user's summary by id, or null for unknown ids (deleted accounts, not loaded yet). */
export function useUser(id: number | null | undefined): UserSummary | null {
  return useSession(s => (id == null ? null : (s.users.get(id) ?? null)));
}

export function useMe(): Me | null {
  return useSession(s => s.me);
}

// ---------------------------------------------------------------------------------------------------
// Session snapshot (先渲染后校验)
// ---------------------------------------------------------------------------------------------------

/** Bump when the stored shape changes; snapshots of another format are dropped. */
const SESSION_SNAPSHOT_FORMAT = 1;

export const sessionStorageKey = (userId: number) => `lt:${userId}:session` as const;

export interface SessionSnapshot {
  format: number;
  userId: number;
  savedAt: number;
  me: Me;
  settings: PublicSettings;
  /** Server epoch at the time: the SSE client compares it with the first `hello` (§5.6). */
  epoch: number;
  users: UserSummary[];
}

function isSessionSnapshot(v: unknown, userId: number, now: number): v is SessionSnapshot {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Partial<SessionSnapshot>;
  return (
    s.format === SESSION_SNAPSHOT_FORMAT &&
    s.userId === userId &&
    s.me?.id === userId &&
    typeof s.savedAt === 'number' &&
    now - s.savedAt <= QUERY_PERSIST_MAX_AGE_MS &&
    typeof s.epoch === 'number' &&
    typeof s.settings === 'object' &&
    s.settings !== null &&
    Array.isArray(s.users)
  );
}

/**
 * Shows `snap` while nothing better is known (status 'unknown' or 'loading'), and starts checking it. Others'
 * presence is not in it: they show offline until the users map is reloaded after the check.
 */
function applySessionSnapshot(snap: SessionSnapshot): boolean {
  const { status } = useSession.getState();
  if (status !== 'unknown' && status !== 'loading') return false;
  const users = new Map<number, UserSummary>(snap.users.map(u => [u.id, { ...u, online: false }]));
  users.set(snap.me.id, summaryOf(snap.me));
  useSession.setState({
    status: 'authenticated',
    verified: false,
    me: snap.me,
    publicSettings: snap.settings,
    epoch: snap.epoch,
    users,
    worker: { status: 'unknown', engineImpl: snap.settings.engineImpl },
  });
  loadSession().catch(() => {});
  return true;
}

export interface SessionRestoreOptions {
  /** Default: the user remembered by the last session (query.ts readLastUser). */
  userId?: number | null;
  /** Default: QUERY_HYDRATE_BUDGET_MS, the same budget as the query cache it is restored with. */
  budgetMs?: number;
  storage?: KeyValueStore;
  now?: () => number;
}

/**
 * main.tsx, before the first render: puts the last user's session snapshot into the store and starts
 * GET /api/auth/me to check it. Resolves 'restored', 'none' (nothing usable), or 'late' when the budget ran
 * out first — the snapshot is then shown when it arrives, unless the server has answered by then.
 */
export async function restoreSessionSnapshot(opts: SessionRestoreOptions = {}): Promise<'restored' | 'none' | 'late'> {
  const userId = opts.userId === undefined ? readLastUser() : opts.userId;
  if (userId === null) return 'none';
  const storage = opts.storage ?? appKeyValueStore();
  const now = opts.now ?? Date.now;
  const load = (async () => {
    const snap = await storage.get<unknown>(sessionStorageKey(userId));
    if (!isSessionSnapshot(snap, userId, now())) {
      if (snap !== undefined) void storage.delete(sessionStorageKey(userId));
      return 'none' as const;
    }
    return applySessionSnapshot(snap) ? ('restored' as const) : ('none' as const);
  })().catch(err => {
    console.warn('[session] could not restore the session snapshot', err);
    return 'none' as const;
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => (timer = setTimeout(() => resolve('late'), opts.budgetMs ?? QUERY_HYDRATE_BUDGET_MS)));
  const result = await Promise.race([load, late]);
  clearTimeout(timer);
  return result;
}

/** Deletes the session snapshot of the shown (or remembered) user: 401 and sign-out. */
function forgetSessionSnapshot(): void {
  const userId = useSession.getState().me?.id ?? readLastUser();
  if (userId !== null) void appKeyValueStore().delete(sessionStorageKey(userId));
}

export interface SessionPersistOptions {
  storage?: KeyValueStore;
  throttleMs?: number;
  now?: () => number;
  /** Where pagehide / visibilitychange come from (default: window, document). */
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  document?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | null;
}

/**
 * Keeps the session snapshot current while signed in (the session services start it): the first verified
 * state is written at once, later changes (presence, settings, PATCH /api/me) at most every `throttleMs`, and
 * pending ones when the page is hidden or unloaded. Nothing is written while a snapshot is unconfirmed.
 * Returns the function that stops it.
 */
export function startSessionPersistence(opts: SessionPersistOptions = {}): () => void {
  const storage = opts.storage ?? appKeyValueStore();
  const throttleMs = opts.throttleMs ?? QUERY_PERSIST_THROTTLE_MS;
  const now = opts.now ?? Date.now;
  const win = opts.window === undefined ? (typeof window === 'undefined' ? null : window) : opts.window;
  const doc = opts.document === undefined ? (typeof document === 'undefined' ? null : document) : opts.document;
  let dirty = false;
  let lastWrite = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const write = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const s = useSession.getState();
    if (!dirty || !s.verified || s.status !== 'authenticated' || !s.me || !s.publicSettings || s.epoch === null) return;
    dirty = false;
    lastWrite = now();
    const snapshot: SessionSnapshot = {
      format: SESSION_SNAPSHOT_FORMAT,
      userId: s.me.id,
      savedAt: lastWrite,
      me: s.me,
      settings: s.publicSettings,
      epoch: s.epoch,
      users: [...s.users.values()],
    };
    void storage.set(sessionStorageKey(s.me.id), snapshot);
  };
  const schedule = () => {
    dirty = true;
    if (timer !== null) return;
    const wait = lastWrite + throttleMs - now();
    if (wait <= 0) write();
    else timer = setTimeout(write, wait);
  };

  const unsubscribe = useSession.subscribe((s, prev) => {
    if (s.me !== prev.me || s.publicSettings !== prev.publicSettings || s.epoch !== prev.epoch || s.users !== prev.users || s.verified !== prev.verified) {
      schedule();
    }
  });
  const onHidden = () => {
    if (doc?.visibilityState === 'hidden') write();
  };
  win?.addEventListener('pagehide', write);
  doc?.addEventListener('visibilitychange', onHidden);
  // Already verified when the services start (the usual case without a snapshot): write that state now.
  schedule();

  return () => {
    unsubscribe();
    if (timer !== null) clearTimeout(timer);
    timer = null;
    win?.removeEventListener('pagehide', write);
    doc?.removeEventListener('visibilitychange', onHidden);
  };
}

/** Test helper: back to the initial state. */
export function resetSessionForTests(): void {
  loading = null;
  askedFor.clear();
  if (unknownTimer !== null) clearTimeout(unknownTimer);
  unknownTimer = null;
  useSession.setState({ ...initial, users: new Map() });
}
