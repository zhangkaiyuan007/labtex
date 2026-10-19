// The one place that talks to node:sqlite (ARCH R2: node:sqlite is still a release candidate in Node 24;
// swapping it for better-sqlite3 would only touch this file).
//
// - One synchronous connection per process (core is a single event loop; SQLite serializes writers).
// - Prepared statements are cached per SQL string, LRU-bounded (default 500).
// - tx(): BEGIN IMMEDIATE … COMMIT, rolled back on throw; nested calls become SAVEPOINTs, so a service
//   can call another service's transactional method from inside its own transaction.
// - A database file that does not exist yet is created empty with mode 0600 before SQLite opens it;
//   the -wal and -shm files inherit the main file's permissions (§3.1).
// - The last time a statement failed because the disk is full or failing (SQLITE_FULL, SQLITE_IOERR) is kept
//   in storageFailureAt, which /healthz reports: every write then fails while reads still answer.

import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Db, SqlParam } from '../contracts.ts';

/** Executed on every connection (§3.3). */
const CONNECTION_PRAGMAS = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA foreign_keys = ON',
  'PRAGMA busy_timeout = 5000',
];

export interface OpenDbOptions {
  /** Prepared statements kept per connection (LRU). */
  statementCacheSize?: number;
}

export class SqliteDb implements Db {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #cache = new Map<string, StatementSync>();
  readonly #cacheSize: number;
  #depth = 0;          // 0 = no transaction; n = n nested tx() calls
  #closed = false;
  #storageFailureAt: number | null = null;

  constructor(path: string, opts: OpenDbOptions = {}) {
    this.path = path;
    this.#cacheSize = opts.statementCacheSize ?? 500;
    if (path !== ':memory:' && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.#db = new DatabaseSync(path);
    for (const pragma of CONNECTION_PRAGMAS) this.#db.exec(pragma);
  }

  get<R>(sql: string, ...p: SqlParam[]): R | undefined {
    try {
      return this.#stmt(sql).get(...p) as R | undefined;
    } catch (err) {
      throw this.#noted(err);
    }
  }

  all<R>(sql: string, ...p: SqlParam[]): R[] {
    try {
      return this.#stmt(sql).all(...p) as R[];
    } catch (err) {
      throw this.#noted(err);
    }
  }

  run(sql: string, ...p: SqlParam[]): { changes: number; lastInsertRowid: number } {
    try {
      const r = this.#stmt(sql).run(...p);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    } catch (err) {
      throw this.#noted(err);
    }
  }

  /** When a statement last failed with SQLITE_FULL or SQLITE_IOERR (ms since epoch), or null. */
  get storageFailureAt(): number | null {
    return this.#storageFailureAt;
  }

  /**
   * Runs `fn` atomically. The callback must be synchronous: a transaction cannot stay open across an
   * await (other requests would interleave their statements into it), so a returned Promise is rolled
   * back and reported as a programming error.
   */
  tx<R>(fn: () => R): R {
    const outer = this.#depth === 0;
    const savepoint = `labtex_sp_${this.#depth}`;
    this.#db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.#depth++;
    let result: R;
    try {
      result = fn();
      if (isPromiseLike(result)) {
        // Swallow the rejection of the abandoned promise; the TypeError below is the real report.
        Promise.resolve(result).catch(() => {});
        throw new TypeError('db.tx() callback returned a Promise; transactions must be synchronous');
      }
    } catch (err) {
      this.#depth--;
      if (outer) {
        this.#rollbackQuietly('ROLLBACK');
      } else {
        this.#rollbackQuietly(`ROLLBACK TO ${savepoint}`);
        this.#rollbackQuietly(`RELEASE ${savepoint}`);
      }
      throw err;
    }
    this.#depth--;
    try {
      this.#db.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`);
    } catch (err) {
      // COMMIT can fail (SQLITE_BUSY, disk full); never leave the connection inside a transaction.
      if (outer) this.#rollbackQuietly('ROLLBACK');
      throw this.#noted(err);
    }
    return result;
  }

  /** Runs one or more statements without parameters (migrations, PRAGMAs). Not cached. */
  exec(sql: string): void {
    try {
      this.#db.exec(sql);
    } catch (err) {
      throw this.#noted(err);
    }
  }

  get inTransaction(): boolean {
    return this.#depth > 0;
  }

  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#cache.clear();
    this.#db.close();
  }

  /** Number of cached prepared statements (tests). */
  get cachedStatements(): number {
    return this.#cache.size;
  }

  #stmt(sql: string): StatementSync {
    let st = this.#cache.get(sql);
    if (st) {
      // Map iteration order is insertion order: re-inserting marks the entry most recently used.
      this.#cache.delete(sql);
      this.#cache.set(sql, st);
      return st;
    }
    st = this.#db.prepare(sql);
    this.#cache.set(sql, st);
    if (this.#cache.size > this.#cacheSize) {
      const oldest = this.#cache.keys().next().value as string;
      this.#cache.delete(oldest);
    }
    return st;
  }

  /** Records a disk-full / I/O failure (primary result codes 13 and 10); returns the error unchanged. */
  #noted(err: unknown): unknown {
    const code = typeof err === 'object' && err !== null ? (err as { errcode?: unknown }).errcode : undefined;
    if (typeof code === 'number' && ((code & 0xff) === SQLITE_FULL || (code & 0xff) === SQLITE_IOERR)) this.#storageFailureAt = Date.now();
    return err;
  }

  #rollbackQuietly(sql: string): void {
    try {
      this.#db.exec(sql);
    } catch {
      // SQLite already rolled the transaction back itself (e.g. after SQLITE_FULL); nothing left to undo.
    }
  }
}

export function openDb(path: string, opts?: OpenDbOptions): SqliteDb {
  return new SqliteDb(path, opts);
}

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';
}

// ---------------------------------------------------------------------------------------------------
// Constraint errors. Services map the ones users can cause (duplicate path, slug, username) to 409.
// ---------------------------------------------------------------------------------------------------

/** Primary result codes (sqlite3.h) of a full or failing disk. */
const SQLITE_FULL = 13;
const SQLITE_IOERR = 10;

/** SQLite extended result codes of constraint failures (sqlite3.h). */
export const SQLITE_CONSTRAINT = {
  check: 275,
  foreignKey: 787,
  notNull: 1299,
  primaryKey: 1555,
  unique: 2067,
} as const;

/** True when `err` is a SQLite constraint failure, optionally of one kind. */
export function isConstraintError(err: unknown, kind?: keyof typeof SQLITE_CONSTRAINT): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code !== 'number') return false;
  if (kind) return code === SQLITE_CONSTRAINT[kind];
  return (code & 0xff) === 19; // SQLITE_CONSTRAINT primary code
}

/** True for a UNIQUE or PRIMARY KEY violation (a duplicate). */
export function isUniqueViolation(err: unknown): boolean {
  return isConstraintError(err, 'unique') || isConstraintError(err, 'primaryKey');
}
