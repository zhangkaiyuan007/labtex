// Local copies of files (ARCH §5.5 local-first): one y-indexeddb database per user and file,
// `lt:<userId>:file:<fileId>`, on the same Y.Doc as the file's provider. Edits land in it before they go
// out, so closing the tab while offline loses nothing, and a file opened again renders from it at once.
//
// Database names carry no project, so which project a copy belongs to is recorded separately (key-value
// store, `lt:<userId>:localFiles`): when a project is deleted or access to it is revoked (`project.removed`)
// its copies are deleted. Logging out deletes all of a user's databases (stores/session.ts signOut); an
// expired session keeps them, they may hold edits the server has not seen.
//
// A copy is only ever loaded into the file it was made from. File ids are not reused on the server
// (migration 0300), but databases older than that may hold ids that were: so a session claims each copy
// for its project before loading it (claimLocalFile), and a copy recorded for another project is deleted
// instead of being merged into this one.

import { IndexeddbPersistence } from 'y-indexeddb';
import type * as Y from 'yjs';
import { appKeyValueStore, type KeyValueStore } from '../../../app/kv.ts';

export const localFileDbName = (userId: number, fileId: number) => `lt:${userId}:file:${fileId}` as const;
export const localFilesKey = (userId: number) => `lt:${userId}:localFiles` as const;

export interface LocalCopy {
  /** Settles when the stored updates have been applied: true when there were any (the file has a local copy). Never rejects. */
  readonly loaded: Promise<boolean>;
  /** Stops writing to the database and closes it; the data stays. */
  destroy(): void;
  /**
   * The state vector the server had acknowledged in full when it was last recorded (writeAcked), or null
   * (never recorded, or unreadable). Edits beyond it are local changes the server has not seen, even after
   * a reload. Never rejects.
   */
  readAcked?(): Promise<Uint8Array | null>;
  writeAcked?(sv: Uint8Array): void;
}

/** Key of the acknowledged state vector in a copy's key-value store (y-indexeddb's `custom` store). */
export const ACKED_KEY = 'lt-acked';

export interface LocalStore {
  open(name: string, doc: Y.Doc): LocalCopy;
  /** Deletes a copy (its database); resolves once a later open() will find it gone. */
  remove?(name: string): Promise<void>;
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

/** y-indexeddb, or null where the browser has no IndexedDB (the session then works online only). */
export function indexedDbLocalStore(): LocalStore | null {
  if (!hasIndexedDb()) return null;
  return {
    open(name, doc) {
      const persistence = new IndexeddbPersistence(name, doc);
      // The document is new and empty when the copy opens: whatever it holds after the load came from disk.
      const loaded = persistence.whenSynced.then(() => doc.store.clients.size > 0, () => false);
      let destroyed = false;
      return {
        loaded,
        destroy: () => {
          destroyed = true;
          void persistence.destroy().catch(() => {});
        },
        // Stored as an ArrayBuffer (what y-indexeddb's key-value store is typed for).
        readAcked: () => persistence.get(ACKED_KEY).then(v => (v instanceof ArrayBuffer ? new Uint8Array(v) : null), () => null),
        writeAcked: sv => {
          if (!destroyed) void persistence.set(ACKED_KEY, new Uint8Array(sv).buffer).catch(() => {});
        },
      };
    },
    // The delete request is issued at once: IndexedDB runs it once the closing connection is gone (it may
    // report "blocked" first), and a later open of the same name waits behind it.
    remove: name => deleteDatabases([name]),
  };
}

/** Deletes IndexedDB databases by exact name (a prefix would also hit `…file:10` for `…file:1`). */
export async function deleteDatabases(names: readonly string[]): Promise<void> {
  if (!hasIndexedDb() || names.length === 0) return;
  await Promise.all(names.map(name => new Promise<void>(resolve => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      // Another tab still has it open: it goes once that tab closes it; nothing to wait for here.
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  })));
}

type Registry = Record<string, number[]>;

/** Writes of one tab are queued, so two files opened together do not overwrite each other's entry. */
let registryQueue: Promise<unknown> = Promise.resolve();

function updateRegistry(userId: number, store: KeyValueStore, fn: (r: Registry) => Registry | null): Promise<void> {
  const run = registryQueue.then(async () => {
    const key = localFilesKey(userId);
    const current = (await store.get<Registry>(key)) ?? {};
    const next = fn({ ...current });
    if (next) await store.set(key, next);
  });
  registryQueue = run.catch(() => {});
  return run.catch(() => {});
}

/** Records that `fileId` of `projectId` has a local copy for `userId`. */
export function rememberLocalFile(userId: number, projectId: number, fileId: number, store: KeyValueStore = appKeyValueStore()): Promise<void> {
  return updateRegistry(userId, store, r => {
    const ids = r[projectId] ?? [];
    if (ids.includes(fileId)) return null;
    r[projectId] = [...ids, fileId];
    return r;
  });
}

/**
 * Records `fileId` as a file of `projectId` with a local copy, and says whether the copy on disk may be
 * loaded into it: false when it was recorded for another project — a file id the server handed out again —
 * in which case that copy is deleted (it belongs to a file that no longer exists) and the file opens
 * without one this time. Resolves true when the record cannot be read (nothing contradicts the copy).
 */
export async function claimLocalFile(userId: number, projectId: number, fileId: number,
                                     store: KeyValueStore = appKeyValueStore()): Promise<boolean> {
  let foreign = false;
  await updateRegistry(userId, store, r => {
    for (const key of Object.keys(r)) {
      const ids = r[key]!;
      if (Number(key) === projectId || !ids.includes(fileId)) continue;
      foreign = true;
      r[key] = ids.filter(id => id !== fileId);
    }
    const mine = r[projectId] ?? [];
    if (!mine.includes(fileId)) r[projectId] = [...mine, fileId];
    else if (!foreign) return null;
    return r;
  });
  if (!foreign) return true;
  await deleteDatabases([localFileDbName(userId, fileId)]);
  return false;
}

/**
 * Deletes the copies recorded for `projectId` whose files are gone from its tree, given a fresh list of the
 * project's file ids (`live`). File ids only grow, so an id below the largest live one that is not live was
 * deleted; ids above it may be files created since the list was fetched, and are kept. `keep` are files
 * open right now. Returns the ids deleted.
 */
export async function pruneLocalFiles(userId: number, projectId: number, live: readonly number[], keep: readonly number[] = [],
                                      store: KeyValueStore = appKeyValueStore()): Promise<number[]> {
  if (live.length === 0) return [];
  const liveSet = new Set(live);
  const newest = Math.max(...live);
  let gone: number[] = [];
  await updateRegistry(userId, store, r => {
    const ids = r[projectId];
    if (!ids) return null;
    gone = ids.filter(id => id < newest && !liveSet.has(id) && !keep.includes(id));
    if (gone.length === 0) return null;
    r[projectId] = ids.filter(id => !gone.includes(id));
    return r;
  });
  await deleteDatabases(gone.map(id => localFileDbName(userId, id)));
  return gone;
}

/**
 * Deletes the local copies of a project's files: those recorded for it plus `alsoFileIds` (the files the
 * caller knows of, e.g. from the cached ProjectDetail), and forgets the record. Returns the file ids.
 */
export async function forgetLocalProject(userId: number, projectId: number, alsoFileIds: readonly number[] = [],
                                         store: KeyValueStore = appKeyValueStore()): Promise<number[]> {
  let recorded: number[] = [];
  await updateRegistry(userId, store, r => {
    recorded = r[projectId] ?? [];
    if (!(projectId in r)) return null;
    delete r[projectId];
    return r;
  });
  const ids = [...new Set([...recorded, ...alsoFileIds])];
  await deleteDatabases(ids.map(id => localFileDbName(userId, id)));
  return ids;
}

/** Projects that have local copies recorded for `userId`. */
export async function recordedProjects(userId: number, store: KeyValueStore = appKeyValueStore()): Promise<number[]> {
  const r = (await store.get<Registry>(localFilesKey(userId))) ?? {};
  return Object.keys(r).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
}

/** Deletes the local copies of single files (deleted from the tree). */
export async function forgetLocalFiles(userId: number, projectId: number, fileIds: readonly number[],
                                       store: KeyValueStore = appKeyValueStore()): Promise<void> {
  if (fileIds.length === 0) return;
  await updateRegistry(userId, store, r => {
    const ids = r[projectId];
    if (!ids) return null;
    r[projectId] = ids.filter(id => !fileIds.includes(id));
    return r;
  });
  await deleteDatabases(fileIds.map(id => localFileDbName(userId, id)));
}
