// A tiny key-value store on IndexedDB for app data that must survive reloads (the persisted query cache,
// app/query.ts, and the session snapshot, app/stores/session.ts). One database `labtex`, one object store
// `kv`, values stored by structured clone. Keys are namespaced per user by the callers (`lt:<userId>:query`,
// `lt:<userId>:session`).
//
// Every operation degrades to "nothing stored" instead of failing: IndexedDB is missing in some private
// modes and in happy-dom, can be blocked by the user, and can fail on quota. Callers treat the store as a
// cache. Tests use memoryKeyValueStore().
//
// Also here: deleting a user's other local databases (y-indexeddb file copies, `lt:<userId>:file:<id>`,
// see CollabSession in contracts.ts) on an explicit logout.

export interface KeyValueStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

const DB_NAME = 'labtex';
const STORE = 'kv';

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/** The app's IndexedDB store. Opens the database lazily, once. */
export function indexedDbKeyValueStore(dbName = DB_NAME): KeyValueStore {
  let db: Promise<IDBDatabase | null> | null = null;

  const open = (): Promise<IDBDatabase | null> => {
    if (db) return db;
    if (!hasIndexedDb()) return (db = Promise.resolve(null));
    db = new Promise<IDBDatabase | null>(resolve => {
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(dbName, 1);
      } catch {
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => {
        const conn = req.result;
        // Another tab deleting or upgrading the database: let it, and reopen on the next call.
        conn.onversionchange = () => {
          conn.close();
          db = null;
        };
        resolve(conn);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return db;
  };

  async function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
    const conn = await open();
    if (!conn) return undefined;
    try {
      const tx = conn.transaction(STORE, mode);
      // A write counts once its transaction committed; listen before the request can finish.
      const committed = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      });
      committed.catch(() => {});     // reported through the awaits below
      const result = await request(op(tx.objectStore(STORE)));
      if (mode === 'readwrite') await committed;
      return result;
    } catch (err) {
      console.warn('[kv] IndexedDB operation failed', err);
      return undefined;
    }
  }

  return {
    get: <T>(key: string) => run('readonly', s => s.get(key) as IDBRequest<T | undefined>),
    set: async (key, value) => {
      await run('readwrite', s => s.put(value, key));
    },
    delete: async key => {
      await run('readwrite', s => s.delete(key));
    },
  };
}

/** An in-memory store with the same semantics (values are structured clones). For tests. */
export function memoryKeyValueStore(): KeyValueStore & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => (data.has(key) ? (structuredClone(data.get(key)) as T) : undefined),
    set: async (key, value) => {
      data.set(key, structuredClone(value));
    },
    delete: async key => {
      data.delete(key);
    },
  };
}

let defaultStore: KeyValueStore | null = null;

/** The store the app uses (IndexedDB; inert where there is none). */
export function appKeyValueStore(): KeyValueStore {
  return (defaultStore ??= indexedDbKeyValueStore());
}

/** Test helper: makes appKeyValueStore() return `store` (e.g. memoryKeyValueStore()); null goes back to IndexedDB. */
export function setAppKeyValueStoreForTests(store: KeyValueStore | null): void {
  defaultStore = store;
}

/**
 * Deletes every IndexedDB database whose name starts with `prefix` (e.g. `lt:12:` — the y-indexeddb file
 * copies of user 12). Needs indexedDB.databases() (all current browsers); a no-op without it.
 */
export async function deleteDatabasesWithPrefix(prefix: string): Promise<number> {
  if (!hasIndexedDb() || typeof indexedDB.databases !== 'function') return 0;
  let deleted = 0;
  try {
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith(prefix)) continue;
      // A database still open in another tab blocks; the deletion then finishes when that tab closes it.
      await new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
      deleted++;
    }
  } catch (err) {
    console.warn('[kv] could not delete local databases', err);
  }
  return deleted;
}
