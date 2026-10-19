// Schema migrations (ARCH §2.2 rule 4, §3.3).
//
// - Files are `db/migrations/*.sql`, applied in lexicographic order of their names. Number ranges are
//   owned per work package (WPn → 0n00–0n99, WP10 → 1000–1099), so parallel WPs never collide.
// - One transaction per file; the file name and sha256 of its bytes go into `schema_migrations`.
// - A file that was applied before and has changed since (different sha256) stops startup: editing an
//   applied migration would leave existing databases and fresh ones with different schemas.
// - Two processes may migrate the same database at once (core and the `labtex` CLI, a restart during an
//   upgrade). Each file's transaction is BEGIN IMMEDIATE and re-checks schema_migrations inside it, so the
//   second process skips a file the first one applied meanwhile instead of running it twice.
// - PRAGMAs that cannot run inside a transaction (foreign_keys, journal_mode) have no effect in a
//   migration file; connection settings belong to db.ts. With foreign keys on, a table rebuild (SQLite's
//   12-step recipe: create new, copy, DROP old, rename) would cascade-delete every child row on the DROP,
//   so a file that mentions DROP TABLE or PRAGMA foreign_keys is refused unless its first lines carry
//   `-- labtex: foreign-keys-off`. Such a file runs with foreign keys off, and `PRAGMA foreign_key_check`
//   must come back empty before its COMMIT.
// - A database that has applied migrations which are not on disk was migrated by a newer labtex: this code
//   would run on a schema it does not know, so startup stops (MigrationError naming them, RUNBOOK 附录 B.1).
//   `allowNewerSchema` (core: LABTEX_ALLOW_NEWER_SCHEMA=1) only logs a warning instead, for emergencies.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../log.ts';
import type { SqliteDb } from './db.ts';

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

export class MigrationError extends Error {
  override readonly name = 'MigrationError';
}

export interface MigrationFile { name: string; sql: string; sha256: string }

/** The opt-in header for a table rebuild (see above); only looked for among the leading comment lines. */
const FOREIGN_KEYS_OFF_RE = /^\s*--\s*labtex:\s*foreign-keys-off\s*$/m;
const NEEDS_FOREIGN_KEYS_OFF_RE = /\bDROP\s+TABLE\b|\bPRAGMA\s+foreign_keys\b/i;

/** The SQL without comments, for the keyword checks (string literals are left alone; good enough here). */
function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** Leading comment and blank lines of a file: where its `-- labtex:` directives live. */
function headerOf(sql: string): string {
  const lines: string[] = [];
  for (const line of sql.split('\n')) {
    if (line.trim() !== '' && !line.trim().startsWith('--')) break;
    lines.push(line);
  }
  return lines.join('\n');
}

/** Whether a migration file asked to run with foreign keys off; throws when it needs to but did not ask. */
export function wantsForeignKeysOff(f: MigrationFile): boolean {
  const optIn = FOREIGN_KEYS_OFF_RE.test(headerOf(f.sql));
  if (!optIn && NEEDS_FOREIGN_KEYS_OFF_RE.test(stripComments(f.sql))) {
    throw new MigrationError(
      `migration ${f.name} contains DROP TABLE or PRAGMA foreign_keys: with foreign keys on, dropping a parent ` +
      'table cascades into its children, and the PRAGMA has no effect inside the migration transaction. ' +
      'Start the file with "-- labtex: foreign-keys-off" to run it with foreign keys off and checked before COMMIT',
    );
  }
  return optIn;
}

/** The migration files of `dir`, sorted by name. */
export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter(name => name.endsWith('.sql'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(name => {
      const bytes = readFileSync(join(dir, name));
      return { name, sql: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
    });
}

export interface MigrateOptions {
  /** Start on a database migrated by a newer labtex instead of refusing (emergencies; see the header). */
  allowNewerSchema?: boolean;
}

/** The environment variable core reads into MigrateOptions.allowNewerSchema. */
export const ALLOW_NEWER_SCHEMA_ENV = 'LABTEX_ALLOW_NEWER_SCHEMA';

/** Applies every pending migration; returns the names applied by this call. */
export function migrate(
  db: SqliteDb, dir: string = MIGRATIONS_DIR, now: () => number = Date.now, opts: MigrateOptions = {},
): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT`);
  const applied = new Map(
    db.all<{ name: string; sha256: string }>(`SELECT name, sha256 FROM schema_migrations`).map(r => [r.name, r.sha256]),
  );
  const files = readMigrations(dir);

  for (const f of files) {
    const sha = applied.get(f.name);
    if (sha !== undefined && sha !== f.sha256) throw changedError(f.name, sha, f.sha256);
  }
  const onDisk = new Set(files.map(f => f.name));
  const unknown = [...applied.keys()].filter(name => !onDisk.has(name)).sort();
  if (unknown.length > 0) {
    if (!opts.allowNewerSchema) {
      throw new MigrationError(
        `the database was migrated by a newer labtex than this checkout (${unknown.join(', ')} not on disk): ` +
        'labtex would run on a schema it does not know. Go back to that version, or roll back with the backup ' +
        `taken before the upgrade (RUNBOOK 附录 B.1). To start anyway (emergencies only): ${ALLOW_NEWER_SCHEMA_ENV}=1`);
    }
    log.warn('starting on a database migrated by a newer labtex', { unknown, override: ALLOW_NEWER_SCHEMA_ENV });
  }

  const done: string[] = [];
  for (const f of files) {
    if (applied.has(f.name)) continue;
    const fkOff = wantsForeignKeysOff(f);
    let ran = false;
    let changed: MigrationError | null = null;
    try {
      if (fkOff) db.exec('PRAGMA foreign_keys = OFF');      // only effective outside a transaction
      try {
        ran = db.tx(() => {
          // Another process may have applied it since we read schema_migrations (BEGIN IMMEDIATE has
          // serialised us behind it by now).
          const row = db.get<{ sha256: string }>(`SELECT sha256 FROM schema_migrations WHERE name = ?`, f.name);
          if (row) {
            if (row.sha256 !== f.sha256) throw (changed = changedError(f.name, row.sha256, f.sha256));
            return false;
          }
          db.exec(f.sql);
          if (fkOff) {
            const violations = db.all<Record<string, unknown>>(`PRAGMA foreign_key_check`);
            if (violations.length > 0) {
              throw new MigrationError(`foreign key violations: ${JSON.stringify(violations.slice(0, 5))}`);
            }
          }
          db.run(`INSERT INTO schema_migrations(name, sha256, applied_at) VALUES (?, ?, ?)`, f.name, f.sha256, now());
          return true;
        });
      } finally {
        if (fkOff) db.exec('PRAGMA foreign_keys = ON');
      }
    } catch (err) {
      if (err === changed) throw err;
      throw new MigrationError(`migration ${f.name} failed: ${(err as Error).message}`, { cause: err });
    }
    if (!ran) {
      log.info('migration already applied by another process', { name: f.name });
      continue;
    }
    done.push(f.name);
    log.info('migration applied', { name: f.name });
  }

  if (done.length > 0) {
    const violations = db.all<Record<string, unknown>>(`PRAGMA foreign_key_check`);
    if (violations.length > 0) {
      throw new MigrationError(`foreign key violations after migrating: ${JSON.stringify(violations.slice(0, 5))}`);
    }
  }
  return done;
}

function changedError(name: string, applied: string, onDisk: string): MigrationError {
  return new MigrationError(
    `migration ${name} was changed after it was applied (sha256 ${applied.slice(0, 12)}… → ${onDisk.slice(0, 12)}…); ` +
    'add a new migration file instead of editing an applied one',
  );
}
