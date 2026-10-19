// Where a `labtex` command finds its data, and the safety rules every command shares (ARCH §10.6).
//
// Configuration: the same file core reads (--config > $LABTEX_CONFIG > /etc/labtex/core.json, with the
// LABTEX_* environment overrides of config/boot.ts). `--data-dir` overrides dataDir and makes the file
// optional, so backups can be restored and verified on a machine that has no core.json yet.
//
// Rules:
//   - The CLI runs as the owner of dataDir. Run as root, SQLite would leave a root-owned -wal/-shm next to
//     labtex.db (core then fails to open it), and backups would belong to root.
//   - umask 0077, like core: nothing the CLI creates is readable by the worker's group unless chmod'ed.
//   - A database with migrations pending is not written to: core migrates at startup (§10.1), and the upgrade
//     procedure (RUNBOOK 附录 B.1) takes a `labtex backup` right before that; the CLI must not migrate behind its
//     back. A database that does not exist yet (fresh install, `admin:create` before core's first start) is
//     created and migrated.
//   - Nor is a database migrated by a newer labtex (applied migrations this checkout does not have): this code
//     would write rows into a schema it does not know. That is what checking out an older version after an
//     upgrade leads to; the way back is the pre-upgrade backup (RUNBOOK 附录 B.1). Reading (backup, verify,
//     doctor) still works, so the failed state can be backed up first.

import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ConfigError, DEFAULT_CONFIG_PATH, loadBootConfig, type BootConfig } from '../config/boot.ts';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate, readMigrations } from '../db/migrate.ts';
import { CliError } from './args.ts';

/** What the process environment gives a command; injectable for tests. */
export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** Everything on stdin (for --password-stdin). */
  readStdin(): Promise<string>;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** Effective uid, or null where the platform has none. */
  uid: number | null;
}

export interface GlobalOptions {
  config?: string;
  dataDir?: string;
}

export interface Resolved {
  /** null when --data-dir was given and no config file was found (or given). */
  config: BootConfig | null;
  configPath: string | null;
  dataDir: string;
}

/**
 * Loads core's config and resolves dataDir. With --data-dir the config is optional: an explicitly named file
 * must still load, but a missing default file is fine.
 */
export function resolveTarget(g: GlobalOptions, io: CliIo): Resolved {
  const explicit = g.config ?? io.env.LABTEX_CONFIG;
  const path = resolve(io.cwd, explicit ?? DEFAULT_CONFIG_PATH);
  let config: BootConfig | null = null;
  if (explicit !== undefined || existsSync(path) || g.dataDir === undefined) {
    try {
      config = loadBootConfig({ argv: ['--config', path], env: io.env, cwd: io.cwd });
    } catch (err) {
      if (err instanceof ConfigError) {
        throw new CliError(g.dataDir === undefined
          ? `${err.message}\n(pass --config <core.json>, or --data-dir <dir> for commands that only need the data)`
          : err.message);
      }
      throw err;
    }
  }
  const dataDir = g.dataDir !== undefined ? resolve(io.cwd, g.dataDir) : config!.dataDir;
  return { config, configPath: config ? path : null, dataDir };
}

/** Refuses to run as a different user than the one owning `dir` (see the header). */
export function assertRunAsOwner(dir: string, io: CliIo): void {
  if (io.uid === null) return;
  const owner = statSync(dir).uid;
  if (owner === io.uid) return;
  const hint = io.uid === 0
    ? 'run it as that user, e.g. `runuser -u labtex -- labtex …` (deploy/labtex does this for you)'
    : 'run it as that user';
  throw new CliError(`${dir} belongs to uid ${owner}, but this is uid ${io.uid}: ${hint}`);
}

export function dbPath(dataDir: string): string {
  return join(dataDir, 'labtex.db');
}

/** Migrations the database has applied that are not on disk: it was migrated by a newer labtex. */
export function unknownMigrations(db: SqliteDb): string[] {
  const hasTable = db.get<{ n: number }>(
    `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)!.n > 0;
  if (!hasTable) return [];
  const onDisk = new Set(readMigrations().map(f => f.name));
  return db.all<{ name: string }>(`SELECT name FROM schema_migrations ORDER BY name`).map(r => r.name).filter(n => !onDisk.has(n));
}

/** Migration files on disk that the database has not applied. */
export function pendingMigrations(db: SqliteDb): string[] {
  const hasTable = db.get<{ n: number }>(
    `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)!.n > 0;
  const applied = new Set(hasTable
    ? db.all<{ name: string }>(`SELECT name FROM schema_migrations`).map(r => r.name)
    : []);
  return readMigrations().map(f => f.name).filter(name => !applied.has(name));
}

/**
 * Opens dataDir's database for writing. A missing database is created and migrated (dataDir itself must
 * exist); an existing one must be fully migrated (see the header).
 */
export function openForWrite(dataDir: string, io: CliIo): SqliteDb {
  if (!existsSync(dataDir)) throw new CliError(`data directory ${dataDir} does not exist`);
  assertRunAsOwner(dataDir, io);
  const file = dbPath(dataDir);
  const fresh = !existsSync(file);
  const db = openDb(file);
  try {
    if (fresh) {
      migrate(db);
      return db;
    }
    const unknown = unknownMigrations(db);
    if (unknown.length > 0) {
      throw new CliError(
        `the database was migrated by a newer labtex than this checkout (${unknown.join(', ')} not on disk): ` +
        'this code would write into a schema it does not know. Go back to that version, or roll back with the ' +
        'backup taken before the upgrade (RUNBOOK 附录 B.1)');
    }
    const pending = pendingMigrations(db);
    if (pending.length > 0) {
      throw new CliError(
        `the database has ${pending.length} migration(s) pending (${pending.join(', ')}): ` +
        'start or restart labtex-core first (it migrates at startup; take a `labtex backup` before upgrading)');
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Opens an existing database without changing its schema (backup, verify, doctor). */
export function openExisting(dataDir: string, io: CliIo): SqliteDb {
  const file = dbPath(dataDir);
  if (!existsSync(file)) throw new CliError(`${file} does not exist (has core ever started with this dataDir?)`);
  assertRunAsOwner(dataDir, io);
  return openDb(file);
}
