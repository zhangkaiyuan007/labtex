// Where the outbox (outbox.ts) keeps its items: the per-user IndexedDB database `lt:<userId>:outbox`
// (signOut() deletes it with the user's other `lt:<userId>:*` databases), one record per item keyed by the
// item's nonce.
//
// One record per item rather than one array: every tab of the same user runs its own Outbox over this
// database, and a tab only ever writes the items it touches. With a single array, the last tab to write
// replaced the list and silently dropped what another tab had queued. replace() also never brings back an
// item that another tab has meanwhile sent or discarded (read and write in one readwrite transaction,
// which IndexedDB serializes across tabs).
//
// Every method rejects when the database cannot be used (no IndexedDB, blocked, quota…); the outbox then
// keeps working in memory for this page.

import type { OutboxItem } from '../local-types.ts';

export interface OutboxStore {
  /** Every stored item, oldest first. */
  all(): Promise<OutboxItem[]>;
  /** The stored copy of one item, or null when no tab has it any more. */
  get(nonce: string): Promise<OutboxItem | null>;
  /** Stores a new item. */
  add(item: OutboxItem): Promise<void>;
  /** Overwrites an item that is still stored; false (and nothing written) when it is gone. */
  replace(item: OutboxItem): Promise<boolean>;
  remove(nonce: string): Promise<void>;
}

const DB_VERSION = 2;
const STORE = 'items';
/** Version 1 used app/kv.ts's layout: object store `kv`, the whole queue as one array under `items`. */
const LEGACY_STORE = 'kv';
const LEGACY_KEY = 'items';

/** Whether a stored value looks like an outbox item (the database outlives code versions). */
export function isOutboxItem(v: unknown): v is OutboxItem {
  if (typeof v !== 'object' || v === null) return false;
  const i = v as Partial<OutboxItem>;
  return typeof i.nonce === 'string' && typeof i.topicId === 'number' && typeof i.body === 'string' && Array.isArray(i.files)
    && typeof i.createdAt === 'number';
}

const byAge = (a: OutboxItem, b: OutboxItem) => a.createdAt - b.createdAt;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export function indexedDbOutboxStore(dbName: string): OutboxStore {
  let db: Promise<IDBDatabase> | null = null;

  const open = (): Promise<IDBDatabase> => db ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || indexedDB === null) throw new Error('IndexedDB is not available');
    let gaveUp = false;
    const req = indexedDB.open(dbName, DB_VERSION);
    req.onupgradeneeded = () => {
      const conn = req.result;
      const tx = req.transaction!;
      if (!conn.objectStoreNames.contains(STORE)) conn.createObjectStore(STORE, { keyPath: 'nonce' });
      if (!conn.objectStoreNames.contains(LEGACY_STORE)) return;
      // Move a version-1 queue over item by item, then drop the old store (same versionchange transaction).
      const legacy = tx.objectStore(LEGACY_STORE).get(LEGACY_KEY);
      legacy.onsuccess = () => {
        const items = tx.objectStore(STORE);
        if (Array.isArray(legacy.result)) for (const i of legacy.result) if (isOutboxItem(i)) items.put(i);
        conn.deleteObjectStore(LEGACY_STORE);
      };
    };
    req.onsuccess = () => {
      const conn = req.result;
      if (gaveUp) {
        conn.close();
        return;
      }
      // Another tab upgrading or signOut() deleting the database: let it, and reopen on the next call.
      conn.onversionchange = () => {
        conn.close();
        db = null;
      };
      resolve(conn);
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    // A tab still holding an older version open: fail this call rather than hang the outbox; try again later.
    req.onblocked = () => {
      gaveUp = true;
      reject(new Error('IndexedDB open blocked'));
    };
  }).catch((err: unknown) => {
    db = null;
    throw err;
  });

  /** Runs `op` in one transaction; a write resolves once the transaction has committed. */
  async function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    const conn = await open();
    const tx = conn.transaction(STORE, mode);
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    });
    committed.catch(() => {});     // reported through the await below
    const result = await op(tx.objectStore(STORE));
    await committed;
    return result;
  }

  return {
    all: async () => (await run('readonly', s => request(s.getAll() as IDBRequest<unknown[]>))).filter(isOutboxItem).sort(byAge),
    get: async nonce => {
      const v = await run('readonly', s => request(s.get(nonce) as IDBRequest<unknown>));
      return isOutboxItem(v) ? v : null;
    },
    add: item => run('readwrite', s => request(s.put(item)).then(() => {})),
    replace: item => run('readwrite', s => new Promise<boolean>((resolve, reject) => {
      const present = s.count(item.nonce);
      present.onsuccess = () => {
        if (present.result === 0) {
          resolve(false);
          return;
        }
        // Still inside the transaction's request callback, so the put belongs to the same transaction.
        s.put(item);
        resolve(true);
      };
      present.onerror = () => reject(present.error ?? new Error('IndexedDB request failed'));
    })),
    remove: nonce => run('readwrite', s => request(s.delete(nonce)).then(() => {})),
  };
}

/** An in-memory store with the same semantics (values are structured clones). Share one between Outbox instances to play two tabs. */
export function memoryOutboxStore(): OutboxStore & { readonly data: Map<string, OutboxItem> } {
  const data = new Map<string, OutboxItem>();
  return {
    data,
    all: async () => [...data.values()].map(i => structuredClone(i)).sort(byAge),
    get: async nonce => {
      const i = data.get(nonce);
      return i ? structuredClone(i) : null;
    },
    add: async item => {
      data.set(item.nonce, structuredClone(item));
    },
    replace: async item => {
      if (!data.has(item.nonce)) return false;
      data.set(item.nonce, structuredClone(item));
      return true;
    },
    remove: async nonce => {
      data.delete(nonce);
    },
  };
}
