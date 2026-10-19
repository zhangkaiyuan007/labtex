import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { SqlParam } from '../contracts.ts';
import { isConstraintError, isUniqueViolation, openDb, type SqliteDb } from './db.ts';
import { migrate, MigrationError } from './migrate.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'labtex-db-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function memDb(): SqliteDb {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE) STRICT');
  return db;
}

describe('SqliteDb', () => {
  test('get / all / run with every parameter type', () => {
    const db = openDb(':memory:');
    db.exec('CREATE TABLE x(a INTEGER, b TEXT, c BLOB, d INTEGER) STRICT');
    const r = db.run('INSERT INTO x VALUES (?, ?, ?, ?)', 1, 'two', new Uint8Array([3]), 4n);
    expect(r).toEqual({ changes: 1, lastInsertRowid: 1 });
    db.run('INSERT INTO x VALUES (?, ?, ?, ?)', null, null, null, null);
    expect(db.get<{ a: number; c: Uint8Array }>('SELECT a, c FROM x WHERE a = ?', 1)).toMatchObject({ a: 1, c: new Uint8Array([3]) });
    expect(db.all('SELECT * FROM x')).toHaveLength(2);
    expect(db.get('SELECT * FROM x WHERE a = ?', 99)).toBeUndefined();
  });

  test('tx commits, and rolls back on throw', () => {
    const db = memDb();
    db.tx(() => db.run(`INSERT INTO t(v) VALUES ('a')`));
    expect(() => db.tx(() => {
      db.run(`INSERT INTO t(v) VALUES ('b')`);
      throw new Error('boom');
    })).toThrow('boom');
    expect(db.all<{ v: string }>('SELECT v FROM t').map(r => r.v)).toEqual(['a']);
    expect(db.inTransaction).toBe(false);
  });

  test('nested tx uses savepoints: an inner failure undoes only the inner work', () => {
    const db = memDb();
    const result = db.tx(() => {
      db.run(`INSERT INTO t(v) VALUES ('outer')`);
      expect(() => db.tx(() => {
        db.run(`INSERT INTO t(v) VALUES ('inner')`);
        db.run(`INSERT INTO t(v) VALUES ('outer')`);          // UNIQUE violation
      })).toThrow(/UNIQUE/);
      db.tx(() => db.run(`INSERT INTO t(v) VALUES ('inner2')`));
      return 'done';
    });
    expect(result).toBe('done');
    expect(db.all<{ v: string }>('SELECT v FROM t ORDER BY id').map(r => r.v)).toEqual(['outer', 'inner2']);
  });

  test('an outer failure undoes committed inner savepoints too', () => {
    const db = memDb();
    expect(() => db.tx(() => {
      db.tx(() => db.run(`INSERT INTO t(v) VALUES ('inner')`));
      throw new Error('outer');
    })).toThrow('outer');
    expect(db.all('SELECT * FROM t')).toEqual([]);
  });

  test('an async callback is refused and rolled back', () => {
    const db = memDb();
    expect(() => db.tx((async () => {
      db.run(`INSERT INTO t(v) VALUES ('x')`);
    }) as unknown as () => void)).toThrow(/synchronous/);
    expect(db.all('SELECT * FROM t')).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  test('the statement cache is LRU-bounded', () => {
    const db = openDb(':memory:', { statementCacheSize: 3 });
    for (let i = 0; i < 10; i++) db.get(`SELECT ${i} AS x`);
    expect(db.cachedStatements).toBe(3);
    expect(db.get<{ x: number }>('SELECT 9 AS x')!.x).toBe(9);
  });

  test('a new database file is created 0600, and its WAL keeps that mode', () => {
    const path = join(dir, 'sub', 'labtex.db');
    const db = openDb(path);
    db.exec('CREATE TABLE a(x INTEGER) STRICT');
    db.run('INSERT INTO a VALUES (1)');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(`${path}-wal`).mode & 0o777).toBe(0o600);
    expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')!.journal_mode).toBe('wal');
    db.close();
    expect(db.closed).toBe(true);
  });

  test('constraint error helpers', () => {
    const db = memDb();
    db.run(`INSERT INTO t(v) VALUES ('a')`);
    let err: unknown;
    try {
      db.run(`INSERT INTO t(v) VALUES ('a')`);
    } catch (e) {
      err = e;
    }
    expect(isUniqueViolation(err)).toBe(true);
    expect(isConstraintError(err)).toBe(true);
    expect(isConstraintError(err, 'check')).toBe(false);
    expect(isConstraintError(new Error('x'))).toBe(false);
  });
});

describe('migrate', () => {
  const migDir = () => {
    const d = join(dir, 'migrations');
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d, { recursive: true });
    return d;
  };

  test('applies files in lexicographic order, once each, and records them', () => {
    const d = migDir();
    writeFileSync(join(d, '0100-b.sql'), 'CREATE TABLE b(x INTEGER REFERENCES a(x)) STRICT;');
    writeFileSync(join(d, '0000-a.sql'), 'CREATE TABLE a(x INTEGER PRIMARY KEY) STRICT;');
    writeFileSync(join(d, 'README.md'), 'not a migration');
    const db = openDb(':memory:');
    expect(migrate(db, d)).toEqual(['0000-a.sql', '0100-b.sql']);
    expect(migrate(db, d)).toEqual([]);
    expect(db.all<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name').map(r => r.name)).toEqual(['0000-a.sql', '0100-b.sql']);
  });

  test('refuses to start when an applied migration changed', () => {
    const d = migDir();
    writeFileSync(join(d, '0000-a.sql'), 'CREATE TABLE a(x INTEGER) STRICT;');
    const db = openDb(':memory:');
    migrate(db, d);
    writeFileSync(join(d, '0000-a.sql'), 'CREATE TABLE a(x INTEGER, y TEXT) STRICT;');
    expect(() => migrate(db, d)).toThrow(MigrationError);
  });

  test('refuses a database migrated by a newer labtex (applied files not on disk), unless allowed', () => {
    const d = migDir();
    writeFileSync(join(d, '0000-a.sql'), 'CREATE TABLE a(x INTEGER) STRICT;');
    writeFileSync(join(d, '0100-b.sql'), 'CREATE TABLE b(x INTEGER) STRICT;');
    const db = openDb(':memory:');
    migrate(db, d);
    rmSync(join(d, '0100-b.sql'));
    writeFileSync(join(d, '0050-c.sql'), 'CREATE TABLE c(x INTEGER) STRICT;');
    expect(() => migrate(db, d)).toThrow(MigrationError);
    expect(() => migrate(db, d)).toThrow(/0100-b\.sql not on disk.*附录 B\.1.*LABTEX_ALLOW_NEWER_SCHEMA=1/);
    // Nothing was applied by the refused call.
    expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'c'`)!.n).toBe(0);
    expect(migrate(db, d, Date.now, { allowNewerSchema: true })).toEqual(['0050-c.sql']);
  });

  test('a failing migration is rolled back as a whole and not recorded', () => {
    const d = migDir();
    writeFileSync(join(d, '0000-a.sql'), 'CREATE TABLE a(x INTEGER) STRICT;\nCREATE TABLE a(y INTEGER) STRICT;');
    const db = openDb(':memory:');
    expect(() => migrate(db, d)).toThrow(/0000-a\.sql failed/);
    expect(db.get(`SELECT name FROM sqlite_master WHERE name = 'a'`)).toBeUndefined();
    expect(db.all('SELECT * FROM schema_migrations')).toEqual([]);
  });

  test('a file another process applied after our first read is skipped, not run twice', () => {
    const d = migDir();
    writeFileSync(join(d, '0000-a.sql'), 'CREATE TABLE a(x INTEGER) STRICT;');
    const path = join(dir, 'race.db');
    const a = openDb(path);
    const b = openDb(path);
    migrate(a, d);
    migrate(b, d);
    writeFileSync(join(d, '0200-b.sql'), 'ALTER TABLE a ADD COLUMN extra TEXT;');
    // b read schema_migrations just before a committed 0200 …
    const stale = b.all<{ name: string; sha256: string }>('SELECT name, sha256 FROM schema_migrations');
    const realAll = b.all.bind(b);
    b.all = ((sql: string, ...p: SqlParam[]) =>
      (sql.startsWith('SELECT name, sha256 FROM schema_migrations') ? stale : realAll(sql, ...p))) as SqliteDb['all'];
    expect(migrate(a, d)).toEqual(['0200-b.sql']);
    // … and still believes 0200 is pending: inside its own transaction it sees the row and skips it.
    expect(migrate(b, d)).toEqual([]);
    a.close();
    b.close();
  });

  test('a table rebuild needs the foreign-keys-off header; then child rows survive and are checked', () => {
    const d = migDir();
    writeFileSync(join(d, '0000-a.sql'), `
      CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT NOT NULL CHECK (length(name) <= 10)) STRICT;
      CREATE TABLE c(id INTEGER PRIMARY KEY, p_id INTEGER NOT NULL REFERENCES p(id) ON DELETE CASCADE) STRICT;`);
    const db = openDb(':memory:');
    migrate(db, d);
    db.run(`INSERT INTO p VALUES (1, 'x')`);
    db.run(`INSERT INTO c VALUES (1, 1)`);
    const rebuild = `
      CREATE TABLE p_new(id INTEGER PRIMARY KEY, name TEXT NOT NULL CHECK (length(name) <= 200)) STRICT;
      INSERT INTO p_new SELECT * FROM p;
      DROP TABLE p;
      ALTER TABLE p_new RENAME TO p;`;

    // The sqlite.org recipe as written would cascade into c: refused.
    writeFileSync(join(d, '0100-b.sql'), `PRAGMA foreign_keys = OFF;${rebuild}`);
    expect(() => migrate(db, d)).toThrow(/foreign-keys-off/);
    expect(db.get(`SELECT count(*) AS n FROM c`)).toEqual({ n: 1 });

    writeFileSync(join(d, '0100-b.sql'), `-- labtex: foreign-keys-off\n-- loosen p.name${rebuild}`);
    expect(migrate(db, d)).toEqual(['0100-b.sql']);
    expect(db.get(`SELECT count(*) AS n FROM c`)).toEqual({ n: 1 });
    expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });

    // A rebuild that leaves dangling children is rolled back.
    writeFileSync(join(d, '0200-c.sql'), `-- labtex: foreign-keys-off\nDROP TABLE p;\nCREATE TABLE p(id INTEGER PRIMARY KEY) STRICT;`);
    expect(() => migrate(db, d)).toThrow(/0200-c\.sql failed: foreign key violations/);
    expect(db.get(`SELECT name FROM p`)).toEqual({ name: 'x' });
    expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
  });

  test('the real migrations run on :memory:', () => {
    const db = openDb(':memory:');
    expect(migrate(db)).toContain('0000-init.sql');
    expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'messages'`)!.n).toBe(1);
  });
});
