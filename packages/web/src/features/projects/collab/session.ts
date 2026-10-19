// CollabSessionImpl (ARCH §5.5): the realtime connection of one paper workspace.
//
// - One socket (transport.ts) carries the `presence:<projectId>` provider, opened with the session, and up
//   to FILE_PROVIDER_LRU `file:<fileId>` providers. Handles are reference counted; a file nobody holds stays
//   open until it is the least recently used one beyond the limit and has nothing unsynced.
// - Local first: every file's Y.Doc also has a local copy (local.ts, y-indexeddb). openFile() loads the copy
//   first; when it had content, openFile resolves right away with serverSynced = false and the server state
//   merges in when the provider's first `synced` arrives. Without a copy it resolves on that first sync.
//   The provider is attached as soon as the copy has loaded (at most LOCAL_LOAD_BUDGET_MS later): attached
//   earlier, it would send the whole loaded copy to the server as one update on every open and count it as
//   an unsynced change; attached after the load, the sync handshake exchanges only the differences.
//   Before a copy is loaded, the project claims it (claimLocalCopy): a copy recorded for another paper is
//   never merged into this one.
// - Connection quality: the NetPing loop (app/netping.ts) runs on the presence provider and feeds
//   app/stores/net.ts; the socket state goes to useNet.setTransportUp(status !== 'offline'). Pings wait
//   until the presence document has synced after each (re)connect: the server holds a document's messages
//   until its authentication is done, and a ping sent earlier would time that, not the round trip.
// - Network changes (app/net.ts): with an open socket, probe first and reconnect only when the probe fails;
//   without one, dial at once instead of sitting out the provider's backoff. A scheduled ping that times out
//   reconnects as well. Never on a plain visibilitychange.
// - Status: 'connecting' until the socket first opens; 'connected' while it is open; 'offline' after it
//   closed (and while redialling) or when the browser reports no network.
// - Scope changes (a role change or archiving while the paper is open: the server reconnects the socket
//   and grants the documents another scope) reach the holders of a handle at once (onReadOnlyChange), not
//   only through a reload of the project. A file whose scope turned read-only while this tab holds local
//   changes the server has not taken (typed offline, or in the moment before the role change arrived) is
//   started afresh from the server: Hocuspocus answers a read-only connection's SyncStep2 with "not
//   applied", and without this the rejected text would stay in the Y.Doc and its local copy, and reach
//   everyone the day the role is restored. The text from before goes to onDiscarded (the page offers it).
// - Unsynced edits survive a reload in the count too: whenever the server has acknowledged everything of a
//   file (read-write, synced, nothing unacknowledged), its state vector is recorded in the local copy; a
//   copy loaded with edits beyond the recorded vector holds changes the server has not seen (typed
//   offline, then reloaded), and counts as unsynced until the server has taken them.

import {
  can, FILE_PROVIDER_LRU, fileDoc, presenceDoc, YDOC_RECENT, YDOC_TEXT,
  type AwarenessUser, type ProjectDetail, type ProjectPresenceState, type RecentEdit,
} from '@labtex/shared';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { CollabSession, CollabStatus, FileHandle } from '../../../app/contracts.ts';
import { onNetworkChange, type NetworkChange } from '../../../app/net.ts';
import { createNetPinger, type NetPinger, type NetPingerOptions } from '../../../app/netping.ts';
import { useNet } from '../../../app/stores/net.ts';
import type { LocalCopy, LocalStore } from './local.ts';
import { localFileDbName } from './local.ts';
import type { AuthorizedScope, CollabTransport, ProviderPort, SocketStatus } from './transport.ts';

/** How long openFile waits for the local copy before going to the server without it. */
export const LOCAL_LOAD_BUDGET_MS = 300;
/**
 * After a read-only handshake synced, how long the server has to acknowledge the client's own SyncStep2
 * (unsyncedChanges back to 0). Still unacknowledged then: the client holds changes the server refused.
 */
export const REJECTED_SETTLE_MS = 2000;
/** The acknowledged state vector is written to the local copy at most this often. */
export const ACK_RECORD_MS = 500;

/** Whether state vector `sv` has anything beyond `base` (a client with a higher clock, or one `base` lacks). */
export function stateVectorAhead(sv: Uint8Array, base: Uint8Array): boolean {
  const b = Y.decodeStateVector(base);
  for (const [client, clock] of Y.decodeStateVector(sv)) if (clock > (b.get(client) ?? 0)) return true;
  return false;
}

export interface CollabSessionOptions {
  userId: number;
  /** Written to every awareness (the server replaces it with what it knows anyway). */
  user: AwarenessUser;
  transport: CollabTransport;
  /** null: no local copies (no IndexedDB). */
  local: LocalStore | null;
  /**
   * Records that this paper's file gets a local copy and says whether the copy on disk may be loaded into
   * it (local.ts claimLocalFile): false for a copy that belongs to another paper. Absent: every copy loads.
   */
  claimLocalCopy?(fileId: number): Promise<boolean>;
  /** Read-only by role before the server has answered (ProjectDetail.myRole, archived); null = unknown. */
  readOnlyHint?(): boolean | null;
  /** The server granted a file a different scope than before (a role change): reload what depends on it. */
  onScopeChange?(): void;
  /**
   * A file was started afresh because the server refused its local changes (read-only now): `text` is what
   * the file held before, called only when it differs from the server's text.
   */
  onDiscarded?(fileId: number, text: string): void;
  /** A document refused this session (session expired, access revoked). */
  onDenied?(reason: string): void;
  network?(cb: (c: NetworkChange) => void): () => void;
  pinger?(opts: NetPingerOptions): NetPinger;
  net?: { setTransportUp(up: boolean): void };
  /** beforeunload target (default window; null for none). */
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  tabId?: string;
  lru?: number;
  localBudgetMs?: number;
  rejectedSettleMs?: number;
  now?(): number;
}

interface FileEntry {
  fileId: number;
  doc: Y.Doc;
  awareness: Awareness;
  local: LocalCopy | null;
  provider: ProviderPort | null;
  offs: Array<() => void>;
  refs: number;
  lastUsed: number;
  serverSynced: boolean;
  whenServerSynced: Promise<void>;
  markServerSynced(): void;
  /** openFile may resolve (local copy loaded, or first server sync). */
  ready: Promise<void>;
  scope: AuthorizedScope | undefined;
  closed: boolean;
  /** Started afresh (#discard): no longer in #files; the document lives until its last handle is released. */
  discarded: boolean;
  readOnlyListeners: Set<() => void>;
  replacedListeners: Set<() => void>;
  /** The pending "did the server take my SyncStep2" check of a read-only handshake, and its listeners. */
  rejectTimer: ReturnType<typeof setTimeout> | null;
  rejectOff: (() => void) | null;
  /** The provider's latest sync is from the current connection (cleared when the socket goes down). */
  syncedNow: boolean;
  /** The local copy held edits beyond the state vector the server last acknowledged (see ACK_RECORD_MS). */
  pendingFromDisk: boolean;
  /** An acknowledged state vector was recorded since the file opened (the copy's own record is older). */
  ackedSinceOpen: boolean;
  /** When the acknowledged state vector was last written (#now()). */
  ackedAt: number;
  ackTimer: ReturnType<typeof setTimeout> | null;
}

/** Sessions alive in this tab, so `project.removed` can close their local copies before deleting them. */
const liveSessions = new Set<CollabSessionImpl>();

export function sessionsOf(projectId: number): CollabSessionImpl[] {
  return [...liveSessions].filter(s => s.projectId === projectId);
}

function newTabId(): string {
  const c = globalThis.crypto;
  return typeof c?.randomUUID === 'function' ? c.randomUUID() : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function isPresenceState(v: unknown): v is ProjectPresenceState {
  return typeof v === 'object' && v !== null && (v as { v?: unknown }).v === 1 && typeof (v as { user?: unknown }).user === 'object';
}

/** Read-only by role (ARCH §4.3: viewers and commenters, and everyone in an archived paper). */
export function readOnlyFromDetail(d: Pick<ProjectDetail, 'myRole' | 'archived'> | undefined | null): boolean | null {
  return d ? !can(d.myRole, 'file.write', { archived: d.archived }) : null;
}

export class CollabSessionImpl implements CollabSession {
  readonly projectId: number;
  readonly tabId: string;
  readonly presence: CollabSession['presence'];

  readonly #o: CollabSessionOptions;
  readonly #lru: number;
  readonly #budget: number;
  readonly #settleMs: number;
  readonly #now: () => number;
  readonly #files = new Map<number, FileEntry>();
  /** Discarded entries whose documents are still held by someone. */
  readonly #discarded = new Set<FileEntry>();
  readonly #presenceDoc = new Y.Doc();
  readonly #presenceProvider: ProviderPort;
  readonly #pinger: NetPinger;
  readonly #statusListeners = new Set<(s: CollabStatus) => void>();
  readonly #unsyncedListeners = new Set<() => void>();
  readonly #offs: Array<() => void> = [];
  #status: CollabStatus = 'connecting';
  /** The presence document has synced since the socket last opened: pings now measure the round trip only. */
  #presenceSynced = false;
  #probing: Promise<void> | null = null;
  /** The presence document refused this session: no point in pinging or redialling for it. */
  #denied = false;
  /** closeLocalCopies() ran (the paper is gone): no local copy is opened again. */
  #localClosed = false;
  #destroyed = false;

  constructor(projectId: number, o: CollabSessionOptions) {
    this.projectId = projectId;
    this.#o = o;
    this.tabId = o.tabId ?? newTabId();
    this.#lru = o.lru ?? FILE_PROVIDER_LRU;
    this.#budget = o.localBudgetMs ?? LOCAL_LOAD_BUDGET_MS;
    this.#settleMs = o.rejectedSettleMs ?? REJECTED_SETTLE_MS;
    this.#now = o.now ?? Date.now;

    // ---- presence document: awareness only, always read-only on the server (ARCH §5.2)
    const awareness = new Awareness(this.#presenceDoc);
    awareness.setLocalState({
      v: 1, user: o.user, tabId: this.tabId, fileId: null, cursor: null, section: null, viewport: null, mode: 'viewing',
      pdfOpen: false, following: null, followPaused: false, lastInputAt: this.#now(),
    } satisfies ProjectPresenceState);
    this.presence = {
      awareness,
      states: () => {
        const out = new Map<number, ProjectPresenceState>();
        for (const [clientId, st] of awareness.getStates()) if (isPresenceState(st)) out.set(clientId, st);
        return out;
      },
      setLocal: p => {
        if (this.#destroyed) return;
        const cur = awareness.getLocalState();
        awareness.setLocalState({ ...(isPresenceState(cur) ? cur : {}), ...p, v: 1, user: o.user, tabId: this.tabId });
      },
      onChange: cb => {
        const h = () => cb();
        awareness.on('change', h);
        return () => awareness.off('change', h);
      },
    };
    this.#presenceProvider = o.transport.provider(presenceDoc(projectId), this.#presenceDoc, awareness);
    this.#presenceProvider.on('authenticationFailed', reason => {
      this.#denied = true;
      this.#pinger.stop();
      o.onDenied?.(reason);
    });
    this.#presenceProvider.on('authenticated', () => {
      if (!this.#denied) return;
      this.#denied = false;   // let in again (a role restored): ping as before
      this.#pinger.start();
    });

    // ---- connection state
    const socket = o.transport.socket;
    this.#status = socket.status === 'connected' ? 'connected' : 'connecting';
    this.#offs.push(socket.onStatus(s => this.#onSocketStatus(s)));
    this.#reportTransport();

    // ---- NetPing on the presence document (ARCH §5.5)
    this.#pinger = (o.pinger ?? createNetPinger)({
      send: payload => this.#presenceProvider.sendStateless(payload),
      isConnected: () => socket.status === 'connected' && this.#presenceSynced,
      onTimeout: () => this.#reconnect('ping timeout'),
    });
    this.#offs.push(
      this.#presenceProvider.on('stateless', payload => {
        this.#pinger.receive(payload);
      }),
      this.#presenceProvider.on('synced', () => {
        if (this.#presenceSynced) return;
        this.#presenceSynced = true;
        // A fresh round trip for the indicator right away, instead of up to one ping interval later.
        void this.#probe();
      }),
    );
    this.#pinger.start();

    // ---- network changes
    this.#offs.push((o.network ?? onNetworkChange)(c => this.#onNetwork(c)));

    // ---- leaving the page with edits the server has not acknowledged
    const win = o.window === undefined ? (typeof window === 'undefined' ? null : window) : o.window;
    if (win) {
      const onBeforeUnload = (e: BeforeUnloadEvent) => {
        if (this.unsyncedCount() === 0) return;
        e.preventDefault();
        e.returnValue = '';   // older browsers show the prompt only with a returnValue
      };
      win.addEventListener('beforeunload', onBeforeUnload as EventListener);
      this.#offs.push(() => win.removeEventListener('beforeunload', onBeforeUnload as EventListener));
    }

    liveSessions.add(this);
  }

  // ------------------------------------------------------------------------------------------- files

  async openFile(fileId: number): Promise<FileHandle> {
    if (this.#destroyed) throw new Error('CollabSession destroyed');
    const e = this.#files.get(fileId) ?? this.#create(fileId);
    e.refs++;
    e.lastUsed = this.#now();
    await e.ready;
    return this.#handle(e);
  }

  #create(fileId: number, before: Promise<unknown> = Promise.resolve()): FileEntry {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    // y-codemirror.next reads `user`; `tabId` matches the presence state of this tab (follow mode, ARCH §5.3).
    awareness.setLocalState({ user: this.#o.user, tabId: this.tabId });
    let resolveSynced!: () => void;
    const e: FileEntry = {
      fileId, doc, awareness, local: null, provider: null, offs: [], refs: 0, lastUsed: this.#now(),
      serverSynced: false,
      whenServerSynced: new Promise<void>(r => (resolveSynced = r)),
      markServerSynced: () => {
        if (e.serverSynced) return;
        e.serverSynced = true;
        resolveSynced();
      },
      ready: Promise.resolve(),
      scope: undefined,
      closed: false,
      discarded: false,
      readOnlyListeners: new Set(),
      replacedListeners: new Set(),
      rejectTimer: null,
      rejectOff: null,
      syncedNow: false,
      pendingFromDisk: false,
      ackedSinceOpen: false,
      ackedAt: Number.NEGATIVE_INFINITY,
      ackTimer: null,
    };
    this.#files.set(fileId, e);

    e.ready = (async () => {
      await before;
      const hadLocal = this.#o.local ? await this.#withinBudget(this.#loadLocal(e, this.#o.local)) : false;
      if (e.closed) return new Promise<void>(() => {});
      this.#attach(e);
      if (!hadLocal) await e.whenServerSynced;
    })();
    this.#evict();
    return e;
  }

  /**
   * Claims the file's local copy for this paper, then opens and loads it. True when it had content. Past
   * the budget the copy still opens (edits made from now on are kept locally); its content then reaches
   * the document after the provider attached and merges like any update.
   */
  async #loadLocal(e: FileEntry, store: LocalStore): Promise<boolean> {
    const claimed = this.#o.claimLocalCopy ? await this.#o.claimLocalCopy(e.fileId).catch(() => false) : true;
    if (!claimed || e.closed || this.#localClosed || this.#destroyed) return false;
    const local = store.open(localFileDbName(this.#o.userId, e.fileId), e.doc);
    e.local = local;
    // Off the opening path: does the copy hold edits the server never acknowledged?
    void local.loaded.then(async had => {
      if (!had || !local.readAcked) return;
      const acked = await local.readAcked();
      if (acked === null || e.local !== local || e.closed || e.discarded || e.ackedSinceOpen) return;
      if (stateVectorAhead(Y.encodeStateVector(e.doc), acked)) {
        e.pendingFromDisk = true;
        this.#emitUnsynced();
      }
    });
    return local.loaded;
  }

  /** Everything of the file is on the server: this connection synced it and acknowledged all local changes. */
  #fullyAcked(e: FileEntry): boolean {
    return !!e.provider && e.syncedNow && e.scope === 'read-write' && e.provider.unsyncedChanges === 0;
  }

  /**
   * Records the acknowledged state vector in the local copy: at once when the last record is older than
   * ACK_RECORD_MS (a page reloaded a moment after it synced still leaves one), else once at the end of that
   * interval (typing acknowledged keystroke by keystroke writes at most every ACK_RECORD_MS).
   */
  #scheduleAck(e: FileEntry): void {
    if (!e.local?.writeAcked || !this.#fullyAcked(e) || e.ackTimer !== null) return;
    const write = () => {
      e.ackedAt = this.#now();
      e.local?.writeAcked?.(Y.encodeStateVector(e.doc));
      e.ackedSinceOpen = true;
    };
    const wait = e.ackedAt + ACK_RECORD_MS - this.#now();
    if (wait <= 0) {
      write();
      return;
    }
    e.ackTimer = setTimeout(() => {
      e.ackTimer = null;
      if (!e.closed && !e.discarded && this.#fullyAcked(e)) write();
    }, wait);
  }

  #clearAck(e: FileEntry): void {
    if (e.ackTimer !== null) clearTimeout(e.ackTimer);
    e.ackTimer = null;
  }

  /** The local load, or false once the budget is spent (a slow or blocked IndexedDB does not hold the file up). */
  #withinBudget(loaded: Promise<boolean>): Promise<boolean> {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), this.#budget);
      void loaded.then(ok => {
        clearTimeout(timer);
        resolve(ok);
      });
    });
  }

  #attach(e: FileEntry): void {
    const p = this.#o.transport.provider(fileDoc(e.fileId), e.doc, e.awareness);
    e.provider = p;
    // Registered after the provider's own update handler, which counts a local change first: a change that
    // leaves the count at 0 came from the server.
    const onUpdate = () => this.#scheduleAck(e);
    e.doc.on('update', onUpdate);
    e.offs.push(
      () => e.doc.off('update', onUpdate),
      p.on('synced', () => {
        e.markServerSynced();
        e.syncedNow = true;
        this.#scheduleAck(e);
      }),
      p.on('unsyncedChanges', n => {
        if (n === 0 && this.#fullyAcked(e) && e.pendingFromDisk) e.pendingFromDisk = false;   // the server took the copy's edits
        this.#emitUnsynced();
        this.#scheduleAck(e);
        if (this.#files.size > this.#lru) this.#evict();
      }),
      p.on('authenticated', scope => {
        const before = e.scope;
        const wasReadOnly = before !== undefined ? before === 'readonly' : (this.#o.readOnlyHint?.() ?? false);
        e.scope = scope;
        const hinted = this.#o.readOnlyHint?.() ?? null;
        // The role behind readOnly changed (or differs from what the page believed): the page reloads the
        // project, and the holders of the file's handles hear it at once.
        if ((before !== undefined && before !== scope) || (before === undefined && hinted !== null && hinted !== (scope === 'readonly'))) {
          this.#o.onScopeChange?.();
        }
        if (wasReadOnly !== (scope === 'readonly')) for (const cb of [...e.readOnlyListeners]) cb();
        e.rejectOff?.();
        e.rejectOff = scope === 'readonly' ? this.#checkRejected(e, p) : null;
      }),
      p.on('authenticationFailed', reason => this.#o.onDenied?.(reason)),
    );
  }

  /**
   * After a read-only handshake: once synced, the server answers the client's SyncStep2 — "applied" when it
   * held nothing new (unsyncedChanges back to 0), "not applied" otherwise (no event). Still waiting after
   * REJECTED_SETTLE_MS: this tab holds changes the server refused, and the file starts afresh.
   */
  #checkRejected(e: FileEntry, p: ProviderPort): () => void {
    const arm = () => {
      this.#clearRejectCheck(e);
      e.rejectTimer = setTimeout(() => {
        e.rejectTimer = null;
        if (!e.closed && !e.discarded && e.provider === p && e.scope === 'readonly' && p.unsyncedChanges > 0) this.#discard(e);
      }, this.#settleMs);
    };
    const offSynced = p.on('synced', arm);
    const offCount = p.on('unsyncedChanges', n => {
      if (n === 0) this.#clearRejectCheck(e);
    });
    return () => {
      offSynced();
      offCount();
      this.#clearRejectCheck(e);
    };
  }

  #clearRejectCheck(e: FileEntry): void {
    if (e.rejectTimer !== null) clearTimeout(e.rejectTimer);
    e.rejectTimer = null;
  }

  #stopRejectCheck(e: FileEntry): void {
    e.rejectOff?.();
    e.rejectOff = null;
  }

  /**
   * Drops a file's document and its local copy and starts the file again from the server (its holders are
   * told to reopen it). The document stays alive until its last handle is released.
   */
  #discard(e: FileEntry): void {
    const before = e.doc.getText(YDOC_TEXT).toString();
    e.discarded = true;
    this.#files.delete(e.fileId);
    this.#discarded.add(e);
    for (const off of e.offs) off();
    e.offs = [];
    this.#stopRejectCheck(e);
    this.#clearAck(e);
    e.pendingFromDisk = false;
    e.provider?.destroy();   // nothing more goes up from this document; destroys the awareness too
    e.provider = null;
    e.local?.destroy();
    e.local = null;
    const local = this.#o.local;
    const name = localFileDbName(this.#o.userId, e.fileId);
    // The copy goes before the fresh entry opens it again (IndexedDB queues the open behind the delete).
    const removed = local?.remove ? local.remove(name) : Promise.resolve();
    const fresh = this.#create(e.fileId, removed);
    void fresh.whenServerSynced.then(() => {
      if (this.#destroyed || fresh.closed) return;
      if (fresh.doc.getText(YDOC_TEXT).toString() !== before) this.#o.onDiscarded?.(e.fileId, before);
    });
    for (const cb of [...e.replacedListeners]) cb();
    this.#emitUnsynced();
    if (e.refs <= 0) this.#dropDiscarded(e);
  }

  #dropDiscarded(e: FileEntry): void {
    if (!this.#discarded.delete(e)) return;
    e.closed = true;
    e.readOnlyListeners.clear();
    e.replacedListeners.clear();
    e.awareness.destroy();
    e.doc.destroy();
  }

  #handle(e: FileEntry): FileHandle {
    const hint = () => this.#o.readOnlyHint?.() ?? false;
    let released = false;
    const listen = (set: Set<() => void>) => (cb: () => void) => {
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    };
    return {
      fileId: e.fileId,
      doc: e.doc,
      text: e.doc.getText(YDOC_TEXT),
      recent: e.doc.getArray<RecentEdit>(YDOC_RECENT),
      awareness: e.awareness,
      // What the server granted on the latest handshake; the role from the project before that.
      get readOnly() {
        return e.scope !== undefined ? e.scope === 'readonly' : hint();
      },
      get serverSynced() {
        return e.serverSynced;
      },
      whenServerSynced: () => e.whenServerSynced,
      onReadOnlyChange: listen(e.readOnlyListeners),
      onReplaced: listen(e.replacedListeners),
      get unsyncedChanges() {
        return (e.provider?.unsyncedChanges ?? 0) + (e.pendingFromDisk ? 1 : 0);
      },
      release: () => {
        if (released) return;
        released = true;
        e.refs--;
        e.lastUsed = this.#now();
        if (e.discarded) {
          if (e.refs <= 0) this.#dropDiscarded(e);
          return;
        }
        this.#evict();
      },
    };
  }

  /** Closes the least recently used files beyond the limit that nobody holds and that have nothing unsynced. */
  #evict(): void {
    if (this.#files.size <= this.#lru) return;
    const candidates = [...this.#files.values()]
      .filter(e => e.refs === 0 && e.provider !== null && e.provider.unsyncedChanges === 0)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const e of candidates) {
      if (this.#files.size <= this.#lru) break;
      this.#close(e);
    }
  }

  #close(e: FileEntry): void {
    if (e.closed) return;
    e.closed = true;
    this.#files.delete(e.fileId);
    this.#stopRejectCheck(e);
    this.#clearAck(e);
    for (const off of e.offs) off();
    if (e.provider) e.provider.destroy();   // destroys the awareness too
    else e.awareness.destroy();
    e.local?.destroy();
    e.doc.destroy();
  }

  /** File ids that are open (held or kept in the LRU). */
  openFileIds(): number[] {
    return [...this.#files.keys()];
  }

  /** Closes the local copies of every open file (before `project.removed` deletes them). */
  closeLocalCopies(): void {
    this.#localClosed = true;
    for (const e of this.#files.values()) {
      e.local?.destroy();
      e.local = null;
    }
  }

  // ---------------------------------------------------------------------------------------- syncing

  unsyncedCount(): number {
    let n = 0;
    // A read-only connection's changes are never accepted, so they are not "waiting" for anything.
    for (const e of this.#files.values()) if (e.scope !== 'readonly') n += (e.provider?.unsyncedChanges ?? 0) + (e.pendingFromDisk ? 1 : 0);
    return n;
  }

  /** How many files hold changes the server has not acknowledged (the offline banner's count). */
  unsyncedFiles(): number {
    let n = 0;
    for (const e of this.#files.values()) {
      if (e.scope !== 'readonly' && ((e.provider?.unsyncedChanges ?? 0) > 0 || e.pendingFromDisk)) n++;
    }
    return n;
  }

  waitForSynced(timeoutMs: number): Promise<boolean> {
    if (this.unsyncedCount() === 0) return Promise.resolve(true);
    return new Promise(resolve => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#unsyncedListeners.delete(check);
        resolve(ok);
      };
      const check = () => {
        if (this.unsyncedCount() === 0) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.#unsyncedListeners.add(check);
    });
  }

  #emitUnsynced(): void {
    for (const cb of [...this.#unsyncedListeners]) cb();
  }

  // ------------------------------------------------------------------------------------- connection

  status(): CollabStatus {
    return this.#status;
  }

  onStatus(cb: (s: CollabStatus) => void): () => void {
    this.#statusListeners.add(cb);
    return () => {
      this.#statusListeners.delete(cb);
    };
  }

  #setStatus(s: CollabStatus): void {
    if (s === this.#status || this.#destroyed) return;
    this.#status = s;
    this.#reportTransport();
    for (const cb of [...this.#statusListeners]) cb(s);
  }

  #reportTransport(): void {
    (this.#o.net ?? useNet.getState()).setTransportUp(this.#status !== 'offline');
  }

  #onSocketStatus(s: SocketStatus): void {
    if (s !== 'connected') {
      this.#presenceSynced = false;
      for (const e of this.#files.values()) e.syncedNow = false;
    }
    if (s === 'connected') {
      this.#setStatus('connected');
    } else if (s === 'disconnected') {
      this.#setStatus('offline');
    } else if (this.#status !== 'offline') {
      this.#setStatus('connecting');
    }
  }

  #onNetwork(c: NetworkChange): void {
    if (this.#destroyed) return;
    if (c === 'offline') {
      this.#setStatus('offline');
      return;
    }
    if (this.#o.transport.socket.status !== 'connected') {
      // Nothing to probe: dial now rather than waiting out the backoff (1 s doubling to 8 s).
      this.#o.transport.socket.connectNow();
      return;
    }
    void this.#probe();
  }

  /** One ping; the socket is reconnected when its pong does not come back in time. */
  #probe(): Promise<void> {
    if (this.#denied) return Promise.resolve();
    this.#probing ??= this.#pinger.probe().then(ok => {
      this.#probing = null;
      if (this.#destroyed) return;
      if (!ok) this.#reconnect('probe failed');
      else if (this.#o.transport.socket.status === 'connected') this.#setStatus('connected');
    });
    return this.#probing;
  }

  #reconnect(reason: string): void {
    if (this.#destroyed || this.#denied) return;
    this.#o.transport.socket.reconnect(reason);
  }

  // ---------------------------------------------------------------------------------------- lifetime

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    liveSessions.delete(this);
    this.#pinger.stop();
    for (const off of this.#offs) off();
    for (const e of [...this.#files.values()]) this.#close(e);
    for (const e of [...this.#discarded]) this.#dropDiscarded(e);
    this.#presenceProvider.destroy();
    this.#presenceDoc.destroy();
    this.#o.transport.socket.destroy();
    // The indicator is not shown outside a workspace; leave it neutral for the next one.
    (this.#o.net ?? useNet.getState()).setTransportUp(true);
    this.#statusListeners.clear();
    this.#unsyncedListeners.clear();
  }
}
