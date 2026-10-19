// FakeCollabSession (ARCH §5.5): the CollabSession contract on local Y.Docs, without a network.
// WP7 and WP8 develop and unit-test against it; WP3's real implementation must behave the same way.
//
// - openFile(id) resolves on the next microtask with a FileHandle on that file's Y.Doc (content in
//   Y.Text 'content', recent edits in Y.Array 'recent'); a file opened again shares the same doc, and
//   the doc outlives release(), like the server copy does.
// - Local-first (WP0.5): files listed in `local` behave as if IndexedDB held them — openFile resolves with
//   serverSynced = false, and the server sync follows on a later task (syncMode 'instant', the default) or
//   when the test calls completeServerSync() (syncMode 'manual', in which files that are not local also
//   wait for it before openFile resolves, as the real session waits for the first server sync).
// - waitForSynced() resolves true at once; unsyncedCount() and status() are whatever the test set
//   (setUnsyncedCount, plus each file's setUnsyncedChanges); unsyncedFiles() counts the files given changes.
// - setReadOnly(fileId, ro) changes a file's scope as a role change or archiving does: every open handle's
//   readOnly follows and its onReadOnlyChange listeners run. replace(fileId) starts the file afresh "from the
//   server" (as the real session does with refused local changes): the file gets a new document, and the
//   handles of the old one hear onReplaced (their document is dead; release and open again). Peers added
//   earlier stay linked to the old document.
// - addPeer() simulates another collaborator: its own Y.Docs and awareness, wired to this session's in
//   both directions (document updates and awareness updates), as two browsers behind a server would be.

import {
  awarenessColors,
  YDOC_RECENT,
  YDOC_TEXT,
  type AwarenessUser,
  type ColorIndex,
  type ProjectPresenceState,
  type RecentEdit,
} from '@labtex/shared';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { CollabSession, CollabStatus, FileHandle } from '../contracts.ts';

export interface FakeUser { id: number; name: string; colorIndex: ColorIndex }

export interface FakeCollabOptions {
  /** Initial text of each file by id; files not listed start empty. */
  files?: Readonly<Record<number, string>>;
  /** The local user (default: id 1, "Alice", colour 0). */
  user?: FakeUser;
  /** FileHandle.readOnly, for everything or per file (commenter / viewer roles). */
  readOnly?: boolean | ((fileId: number) => boolean);
  /** The tab id written to both the presence and the file awareness. */
  tabId?: string;
  /** Initial status (default 'connected'). */
  status?: CollabStatus;
  /** Files whose content IndexedDB already holds (local-first open). */
  local?: readonly number[] | ((fileId: number) => boolean);
  /**
   * When the first server sync of a file completes: 'instant' (default) — at once for files that are not
   * local, on the next task for local ones; 'manual' — only when the test calls completeServerSync().
   */
  syncMode?: 'instant' | 'manual';
}

let tabCounter = 0;

export function awarenessUser(u: FakeUser): AwarenessUser {
  return { id: u.id, name: u.name, colorIndex: u.colorIndex, ...awarenessColors(u.colorIndex) };
}

/** A complete presence state for `user`, with the given fields overridden. */
export function presenceState(user: FakeUser, tabId: string, p: Partial<ProjectPresenceState> = {}): ProjectPresenceState {
  return {
    v: 1,
    user: awarenessUser(user),
    tabId,
    fileId: null,
    cursor: null,
    section: null,
    viewport: null,
    mode: 'viewing',
    pdfOpen: false,
    following: null,
    followPaused: false,
    lastInputAt: Date.now(),
    ...p,
  };
}

function isPresenceState(v: unknown): v is ProjectPresenceState {
  return typeof v === 'object' && v !== null && (v as { v?: unknown }).v === 1 && typeof (v as { user?: unknown }).user === 'object';
}

/** Mirrors awareness `a` into `b` (one direction). Returns the unsubscribe function. */
function linkAwareness(a: Awareness, b: Awareness): () => void {
  const onUpdate = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === b) return;   // came from b; do not echo it back
    applyAwarenessUpdate(b, encodeAwarenessUpdate(a, [...added, ...updated, ...removed]), a);
  };
  a.on('update', onUpdate);
  return () => a.off('update', onUpdate);
}

/** Mirrors document `a` into `b` (one direction). */
function linkDoc(a: Y.Doc, b: Y.Doc): () => void {
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== b) Y.applyUpdate(b, update, a);
  };
  a.on('update', onUpdate);
  return () => a.off('update', onUpdate);
}

interface FileEntry {
  doc: Y.Doc;
  awareness: Awareness;
  refs: number;
  /** setReadOnly's value; undefined: the constructor option decides. */
  readOnly: boolean | undefined;
  unsyncedChanges: number;
  readOnlyListeners: Set<() => void>;
  replacedListeners: Set<() => void>;
  /** The first server sync of this file happened (FileHandle.serverSynced). */
  synced: boolean;
  whenSynced: Promise<void>;
  markSynced(): void;
}

export class FakeCollabSession implements CollabSession {
  readonly projectId: number;
  readonly user: FakeUser;
  readonly tabId: string;
  readonly presence: CollabSession['presence'];

  #presenceDoc = new Y.Doc();
  #files = new Map<number, FileEntry>();
  /** Entries replace() took out: their documents live until destroy(), as old handles may still read them. */
  #retired: [number, FileEntry][] = [];
  #initial: Readonly<Record<number, string>>;
  #readOnly: (fileId: number) => boolean;
  #local: (fileId: number) => boolean;
  #syncMode: 'instant' | 'manual';
  #status: CollabStatus;
  #statusListeners = new Set<(s: CollabStatus) => void>();
  #unsynced = 0;
  #peers = new Set<FakePeer>();
  #destroyed = false;

  constructor(projectId: number, opts: FakeCollabOptions = {}) {
    this.projectId = projectId;
    this.user = opts.user ?? { id: 1, name: 'Alice', colorIndex: 0 };
    this.tabId = opts.tabId ?? `fake-tab-${++tabCounter}`;
    this.#initial = opts.files ?? {};
    const ro = opts.readOnly ?? false;
    this.#readOnly = typeof ro === 'function' ? ro : () => ro;
    const local = opts.local ?? [];
    this.#local = typeof local === 'function' ? local : id => local.includes(id);
    this.#syncMode = opts.syncMode ?? 'instant';
    this.#status = opts.status ?? 'connected';

    const awareness = new Awareness(this.#presenceDoc);
    awareness.setLocalState(presenceState(this.user, this.tabId));
    this.presence = {
      awareness,
      states: () => {
        const out = new Map<number, ProjectPresenceState>();
        for (const [clientId, state] of awareness.getStates()) if (isPresenceState(state)) out.set(clientId, state);
        return out;
      },
      setLocal: p => {
        const cur = awareness.getLocalState();
        awareness.setLocalState({ ...(isPresenceState(cur) ? cur : presenceState(this.user, this.tabId)), ...p });
      },
      onChange: cb => {
        const h = () => cb();
        awareness.on('change', h);
        return () => awareness.off('change', h);
      },
    };
  }

  async openFile(fileId: number): Promise<FileHandle> {
    if (this.#destroyed) throw new Error('FakeCollabSession destroyed');
    await Promise.resolve();
    const entry = this.#entry(fileId);
    if (!entry.synced) {
      if (this.#local(fileId)) {
        // The local copy is there at once; the server answers a little later (a later task, so the caller
        // sees serverSynced = false first).
        if (this.#syncMode === 'instant') setTimeout(() => this.completeServerSync(fileId), 0);
      } else if (this.#syncMode === 'instant') {
        entry.markSynced();
      } else {
        await entry.whenSynced;
      }
    }
    entry.refs++;
    let released = false;
    const readOnly = () => entry.readOnly ?? this.#readOnly(fileId);
    // A test may also write handle.readOnly directly (this handle only, no event), as on a plain object.
    let own: boolean | undefined;
    const listen = (set: Set<() => void>) => (cb: () => void) => {
      const h = () => cb();
      set.add(h);
      return () => {
        set.delete(h);
      };
    };
    return {
      fileId,
      doc: entry.doc,
      text: entry.doc.getText(YDOC_TEXT),
      recent: entry.doc.getArray<RecentEdit>(YDOC_RECENT),
      awareness: entry.awareness,
      get readOnly() {
        return own ?? readOnly();
      },
      set readOnly(v: boolean) {
        own = v;
      },
      get serverSynced() {
        return entry.synced;
      },
      get unsyncedChanges() {
        return entry.unsyncedChanges;
      },
      whenServerSynced: () => entry.whenSynced,
      onReadOnlyChange: listen(entry.readOnlyListeners),
      onReplaced: listen(entry.replacedListeners),
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
      },
    };
  }

  /** Test control: the server granted the file another scope (role change, archiving); open handles follow. */
  setReadOnly(fileId: number, readOnly: boolean): void {
    const entry = this.#entry(fileId);
    const before = entry.readOnly ?? this.#readOnly(fileId);
    entry.readOnly = readOnly;
    if (before !== readOnly) for (const cb of [...entry.readOnlyListeners]) cb();
  }

  /**
   * Test control: the file is started afresh from the server (`serverText`, default the file's initial text):
   * a new document from now on, and the old one's handles hear onReplaced.
   */
  replace(fileId: number, serverText?: string): void {
    const old = this.#files.get(fileId);
    this.#files.delete(fileId);
    const fresh = this.#entry(fileId, serverText);
    fresh.markSynced();
    if (!old) return;
    this.#retired.push([fileId, old]);
    fresh.readOnly = old.readOnly;
    for (const cb of [...old.replacedListeners]) cb();
  }

  /**
   * onReadOnlyChange + onReplaced subscriptions still registered on a file's handles, those of documents
   * replace() retired included (lets tests assert that holders unsubscribe).
   */
  handleListeners(fileId: number): number {
    const entries = [...this.#retired.filter(([id]) => id === fileId).map(([, e]) => e), ...(this.#files.has(fileId) ? [this.#files.get(fileId)!] : [])];
    return entries.reduce((n, e) => n + e.readOnlyListeners.size + e.replacedListeners.size, 0);
  }

  /** Test control: local changes of a file the server has not acknowledged (FileHandle.unsyncedChanges). */
  setUnsyncedChanges(fileId: number, n: number): void {
    this.#entry(fileId).unsyncedChanges = n;
  }

  /**
   * Test control: the first server sync of a file arrives. `remote` applies what the server had beyond the
   * local copy (edits made elsewhere meanwhile), with origin 'fake-server'. No-op once the file is synced.
   */
  completeServerSync(fileId: number, remote?: (text: Y.Text, doc: Y.Doc) => void): void {
    if (this.#destroyed) return;
    const entry = this.#entry(fileId);
    if (entry.synced) return;
    if (remote) entry.doc.transact(() => remote(entry.doc.getText(YDOC_TEXT), entry.doc), 'fake-server');
    entry.markSynced();
  }

  /** How many handles of a file are not released yet (lets tests assert that components release). */
  openCount(fileId: number): number {
    return this.#files.get(fileId)?.refs ?? 0;
  }

  /** The file's document, creating it if needed (tests use it to inspect or seed content). */
  doc(fileId: number): Y.Doc {
    return this.#entry(fileId).doc;
  }

  /** The local awareness of a file (what FileHandle.awareness is), creating the file if needed. */
  fileAwareness(fileId: number): Awareness {
    return this.#entry(fileId).awareness;
  }

  waitForSynced(_timeoutMs: number): Promise<boolean> {
    return Promise.resolve(true);
  }

  unsyncedCount(): number {
    let n = this.#unsynced;
    for (const e of this.#files.values()) n += e.unsyncedChanges;
    return n;
  }

  unsyncedFiles(): number {
    let n = 0;
    for (const e of this.#files.values()) if (e.unsyncedChanges > 0) n++;
    return n;
  }

  setUnsyncedCount(n: number): void {
    this.#unsynced = n;
  }

  status(): CollabStatus {
    return this.#status;
  }

  onStatus(cb: (s: CollabStatus) => void): () => void {
    this.#statusListeners.add(cb);
    return () => {
      this.#statusListeners.delete(cb);
    };
  }

  /** Test control: changes the connection status and notifies onStatus listeners. */
  setStatus(s: CollabStatus): void {
    if (s === this.#status) return;
    this.#status = s;
    for (const cb of [...this.#statusListeners]) cb(s);
  }

  /** Adds a simulated remote collaborator in another tab. */
  addPeer(user: FakeUser, presence: Partial<ProjectPresenceState> = {}): FakePeer {
    const peer = new FakePeer(this, user, presence);
    this.#peers.add(peer);
    return peer;
  }

  /** @internal FakePeer bookkeeping. */
  forgetPeer(peer: FakePeer): void {
    this.#peers.delete(peer);
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    for (const peer of [...this.#peers]) peer.leave();
    for (const { doc, awareness } of [...this.#files.values(), ...this.#retired.map(([, e]) => e)]) {
      awareness.destroy();
      doc.destroy();
    }
    this.#files.clear();
    this.#retired = [];
    this.presence.awareness.destroy();
    this.#presenceDoc.destroy();
    this.#statusListeners.clear();
  }

  #entry(fileId: number, text?: string): FileEntry {
    let entry = this.#files.get(fileId);
    if (!entry) {
      const doc = new Y.Doc();
      const initial = text ?? this.#initial[fileId];
      if (initial) doc.transact(() => doc.getText(YDOC_TEXT).insert(0, initial), 'fake-init');
      const awareness = new Awareness(doc);
      awareness.setLocalState({ user: awarenessUser(this.user), tabId: this.tabId });
      let resolveSynced!: () => void;
      const whenSynced = new Promise<void>(resolve => (resolveSynced = resolve));
      const created: FileEntry = {
        doc,
        awareness,
        refs: 0,
        readOnly: undefined,
        unsyncedChanges: 0,
        readOnlyListeners: new Set(),
        replacedListeners: new Set(),
        synced: false,
        whenSynced,
        markSynced: () => {
          created.synced = true;
          resolveSynced();
        },
      };
      entry = created;
      this.#files.set(fileId, entry);
    }
    return entry;
  }
}

/** A remote collaborator of a FakeCollabSession: separate docs and awareness, linked both ways. */
export class FakePeer {
  readonly user: FakeUser;
  readonly tabId: string;
  readonly presence: Awareness;

  #session: FakeCollabSession;
  #presenceDoc = new Y.Doc();
  #files = new Map<number, { doc: Y.Doc; awareness: Awareness }>();
  #unlink: (() => void)[] = [];
  #left = false;

  constructor(session: FakeCollabSession, user: FakeUser, presence: Partial<ProjectPresenceState>) {
    this.#session = session;
    this.user = user;
    this.tabId = `fake-tab-${++tabCounter}`;
    this.presence = new Awareness(this.#presenceDoc);
    const local = session.presence.awareness;
    this.#unlink.push(linkAwareness(this.presence, local), linkAwareness(local, this.presence));
    // Bring both sides up to date: the peer learns the session's states and vice versa.
    applyAwarenessUpdate(this.presence, encodeAwarenessUpdate(local, [...local.getStates().keys()]), local);
    this.presence.setLocalState(presenceState(user, this.tabId, presence));
  }

  /** Awareness client id of the peer's presence (the key in session.presence.states()). */
  get clientId(): number {
    return this.presence.clientID;
  }

  setPresence(p: Partial<ProjectPresenceState>): void {
    const cur = this.presence.getLocalState();
    this.presence.setLocalState({ ...(isPresenceState(cur) ? cur : presenceState(this.user, this.tabId)), ...p });
  }

  /** The peer's copy of a file, synced with the session's copy in both directions. */
  file(fileId: number): { doc: Y.Doc; text: Y.Text; recent: Y.Array<RecentEdit>; awareness: Awareness } {
    let f = this.#files.get(fileId);
    if (!f) {
      const remote = this.#session.doc(fileId);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote), remote);
      const awareness = new Awareness(doc);
      awareness.setLocalState({ user: awarenessUser(this.user), tabId: this.tabId });
      const remoteAw = this.#session.fileAwareness(fileId);
      this.#unlink.push(linkDoc(doc, remote), linkDoc(remote, doc), linkAwareness(awareness, remoteAw), linkAwareness(remoteAw, awareness));
      applyAwarenessUpdate(remoteAw, encodeAwarenessUpdate(awareness, [awareness.clientID]), awareness);
      applyAwarenessUpdate(awareness, encodeAwarenessUpdate(remoteAw, [...remoteAw.getStates().keys()]), remoteAw);
      f = { doc, awareness };
      this.#files.set(fileId, f);
    }
    return { doc: f.doc, text: f.doc.getText(YDOC_TEXT), recent: f.doc.getArray<RecentEdit>(YDOC_RECENT), awareness: f.awareness };
  }

  /** Leaves: the peer's awareness states disappear from the session, its docs are destroyed. */
  leave(): void {
    if (this.#left) return;
    this.#left = true;
    this.presence.setLocalState(null);
    for (const f of this.#files.values()) f.awareness.setLocalState(null);
    for (const off of this.#unlink) off();
    for (const f of this.#files.values()) {
      f.awareness.destroy();
      f.doc.destroy();
    }
    this.presence.destroy();
    this.#presenceDoc.destroy();
    this.#session.forgetPeer(this);
  }
}
