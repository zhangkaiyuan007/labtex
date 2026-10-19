// `labtex backup <dir>`, `labtex backup:prune <root>` and `labtex restore <dir>` (ARCH §10.6, §10.7).
//
// A backup directory:
//   .labtex-backup          marker; backup:prune only ever deletes directories that carry it
//   labtex.db               VACUUM INTO: a consistent copy taken while core keeps running
//   blobs/<h0h1>/<h2h3>/<h> the blobs the copied database references, hard-linked (they are immutable and
//                           content-addressed) to the live store, or to the previous backup when the live store
//                           is on another filesystem, so successive backups only add new blobs
//   git/<projectId>.bundle  `git bundle create --all` of every project repository; a repository whose refs are
//                           the ones in the previous backup's bundle (most papers on most days) gets that bundle
//                           hard-linked instead of another full copy
//   manifest.json           written last: a directory without it is an incomplete backup
// builds/ is not backed up (rebuilt by compiling), nor is anything outside dataDir (/etc/labtex: back it up
// separately; the worker secret can simply be regenerated). `restore` therefore drops the `compiles` rows,
// whose artifacts would all be missing (restoreBackup).
//
// Order matters for consistency: the database is copied first, the repositories after it. A history snapshot
// committed in between is then in a bundle but not in history_commits, which is harmless (the next snapshot
// builds on the ref). The reverse order could leave history_commits pointing at commits no bundle contains.
// The CLI cannot take core's per-project git lock (an in-process mutex in the history module), and does not
// need it: fast-import writes the objects before it moves the ref, and `bundle create` resolves the refs
// before packing what they reach, so a concurrent snapshot is either fully in the bundle or not at all.
//
// Core's daily GC (projects/gc.ts) may run while a backup does, and both of its destructive steps act on the
// files before the rows. The copy can therefore hold a state GC was half-way through, which the backup
// completes in the copy the way GC would have, so the backup restores to a consistent dataDir:
//   - BlobStore.gc unlinks unreferenced blob files, then deletes their `blobs` rows. A `blobs` row that no
//     file and no attachment refers to and whose file is gone is dropped from the copy (manifest
//     blobs.droppedRows). A blob a file or an attachment refers to must be there: a missing one fails the backup.
//   - A purge removes the repository of a deleted project (history.purge), then its history rows, then the
//     project row. A deleted project whose repository disappears before it is bundled loses its history rows
//     in the copy, as history.purge would have done (manifest purgedDuringBackup); GC purges the project row
//     itself after a restore.

import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { VERSION } from '../config/version.ts';
import { openDb, type SqliteDb } from '../db/db.ts';
import { CliError } from './args.ts';
import { assertRunAsOwner, dbPath, openExisting, type CliIo } from './context.ts';
import { blobPath, isEmptyDir, sha256File, walkBlobs, writeFileAtomic } from './files.ts';
import { listRepos, runGit, type GitResult } from './git.ts';

export const BACKUP_MARKER = '.labtex-backup';
export const MANIFEST_FILE = 'manifest.json';
export const BACKUP_FORMAT = 1;

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  labtexVersion: string;
  createdAt: number;
  /** dataDir the backup was taken from. */
  source: string;
  db: { file: 'labtex.db'; bytes: number; sha256: string; integrity: string; migrations: string[] };
  counts: { users: number; channels: number; projects: number; files: number; messages: number };
  /** droppedRows: unreferenced `blobs` rows whose file GC had already removed, dropped from the copy (header). */
  blobs: { count: number; bytes: number; linked: number; linkedFromPrevious: number; copied: number; droppedRows: number };
  /** linkedFrom: the earlier backup (directory name) whose identical bundle this one hard-links. */
  git: Array<{ projectId: number; file: string; bytes: number; sha256: string; linkedFrom?: string }>;
  /** Repositories without any commit (`git bundle` refuses those); nothing to restore for them. */
  emptyRepos: number[];
  /** Deleted projects GC purged while the backup ran: their history rows were dropped from the copy (header). */
  purgedDuringBackup: number[];
  /** Directory name of the sibling backup blobs were linked from, when the live store was not linkable. */
  previous: string | null;
}

/** Hard-link function; injectable so tests can simulate a backup disk that is another filesystem. */
export type LinkFn = (existing: string, created: string) => void;

const DIR_PRIVATE = 0o700;
const BLOB_FILE_MODE = 0o440;
/** link(2) errors that mean "cannot hard-link here", as opposed to a missing source. */
const UNLINKABLE = new Set(['EXDEV', 'EPERM', 'EMLINK', 'EACCES']);

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** Hard-links `src` to `dst`, or copies it when the two cannot share an inode. Returns how it went. */
function linkOrCopy(src: string, dst: string, link: LinkFn, fallback?: string): 'linked' | 'linkedFromPrevious' | 'copied' {
  try {
    link(src, dst);
    return 'linked';
  } catch (err) {
    if (!UNLINKABLE.has(errno(err) ?? '')) throw err;
  }
  if (fallback !== undefined && existsSync(fallback)) {
    try {
      link(fallback, dst);
      return 'linkedFromPrevious';
    } catch (err) {
      if (!UNLINKABLE.has(errno(err) ?? '')) throw err;
    }
  }
  copyFileSync(src, dst);
  chmodSync(dst, BLOB_FILE_MODE);
  return 'copied';
}

export function readManifest(dir: string): BackupManifest | null {
  const file = join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  const m = JSON.parse(readFileSync(file, 'utf8')) as BackupManifest;
  if (m.format !== BACKUP_FORMAT) throw new CliError(`${file}: unsupported backup format ${String(m.format)}`);
  return m;
}

/** The most recent complete backup among `dest`'s siblings, if any. */
function previousBackup(dest: string): { dir: string; manifest: BackupManifest } | null {
  const parent = dirname(dest);
  let best: { dir: string; manifest: BackupManifest } | null = null;
  for (const e of readdirSync(parent, { withFileTypes: true })) {
    const dir = join(parent, e.name);
    if (!e.isDirectory() || dir === dest || !existsSync(join(dir, BACKUP_MARKER))) continue;
    let manifest: BackupManifest | null;
    try {
      manifest = readManifest(dir);
    } catch {
      continue;     // another format or a damaged manifest: not usable as a link source
    }
    if (manifest && (!best || manifest.createdAt > best.manifest.createdAt)) best = { dir, manifest };
  }
  return best;
}

export interface BackupOptions {
  dataDir: string;
  dest: string;
  io: CliIo;
  now?: () => number;
  link?: LinkFn;
  progress?: (line: string) => void;
}

export async function createBackup(o: BackupOptions): Promise<BackupManifest> {
  const now = o.now ?? Date.now;
  const link = o.link ?? linkSync;
  const say = o.progress ?? (() => {});
  const dest = resolve(o.dest);
  const dataDir = resolve(o.dataDir);
  if (dest === dataDir || dest.startsWith(`${dataDir}/`)) throw new CliError('the backup directory must be outside dataDir');
  if (!isEmptyDir(dest)) throw new CliError(`${dest} already exists and is not empty`);

  const live = openExisting(dataDir, o.io);
  mkdirSync(dirname(dest), { recursive: true, mode: DIR_PRIVATE });
  mkdirSync(dest, { recursive: true, mode: DIR_PRIVATE });
  writeFileAtomic(join(dest, BACKUP_MARKER), `labtex backup, started ${new Date(now()).toISOString()}\n`);
  const createdAt = now();

  // 1. The database, consistent as of this statement.
  const dbFile = dbPath(dest);
  try {
    say('copying the database (VACUUM INTO)');
    live.run('VACUUM INTO ?', dbFile);
  } finally {
    live.close();
  }
  chmodSync(dbFile, 0o600);

  // Everything below describes the copy, not the live database, which keeps changing.
  const copy = openDb(dbFile);
  let integrity: string;
  let migrations: string[];
  let counts: BackupManifest['counts'];
  let required: string[];
  let unreferenced: string[];
  let deletedProjects: Set<number>;
  let deletedWithHistory: number[];
  try {
    integrity = integrityOf(copy);
    if (integrity !== 'ok') throw new CliError(`the copied database fails integrity_check: ${integrity}`);
    migrations = copy.all<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name').map(r => r.name);
    const count = (table: string) => copy.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
    counts = {
      users: count('users'), channels: count('channels'), projects: count('projects'), files: count('files'),
      messages: count('messages'),
    };
    // The blobs GC keeps are exactly these two kinds of reference (projects/gc.ts).
    required = copy.all<{ h: string }>(
      `SELECT blob_hash AS h FROM files WHERE blob_hash IS NOT NULL
       UNION SELECT blob_hash FROM message_attachments`).map(r => r.h);
    unreferenced = copy.all<{ h: string }>(
      `SELECT hash AS h FROM blobs
       WHERE hash NOT IN (SELECT blob_hash FROM files WHERE blob_hash IS NOT NULL)
         AND hash NOT IN (SELECT blob_hash FROM message_attachments)`).map(r => r.h);
    const deleted = copy.all<{ id: number; history: number }>(
      `SELECT id, EXISTS (SELECT 1 FROM history_commits h WHERE h.project_id = p.id)
                  OR EXISTS (SELECT 1 FROM history_state s WHERE s.project_id = p.id) AS history
       FROM projects p WHERE deleted_at IS NOT NULL`);
    deletedProjects = new Set(deleted.map(r => r.id));
    deletedWithHistory = deleted.filter(r => r.history === 1).map(r => r.id);
  } finally {
    copy.close();       // closing the last connection checkpoints and removes -wal / -shm
  }

  // 2. Blobs.
  const prev = previousBackup(dest);
  const liveBlobs = join(dataDir, 'blobs');
  const outBlobs = join(dest, 'blobs');
  const blobs = { count: 0, bytes: 0, linked: 0, linkedFromPrevious: 0, copied: 0, droppedRows: 0 };
  const missing: string[] = [];
  const dropRows: string[] = [];
  say(`linking ${required.length + unreferenced.length} blob(s)`);
  const isRequired = new Set(required);
  for (const hash of [...required, ...unreferenced]) {
    const src = blobPath(liveBlobs, hash);
    const dst = blobPath(outBlobs, hash);
    let size: number;
    try {
      size = statSync(src).size;
    } catch (err) {
      if (errno(err) !== 'ENOENT') throw err;
      (isRequired.has(hash) ? missing : dropRows).push(hash);
      continue;
    }
    mkdirSync(dirname(dst), { recursive: true, mode: DIR_PRIVATE });
    const how = linkOrCopy(src, dst, link, prev ? blobPath(join(prev.dir, 'blobs'), hash) : undefined);
    blobs[how]++;
    blobs.count++;
    blobs.bytes += size;
  }
  if (missing.length > 0) {
    throw new CliError(`${missing.length} blob(s) referenced by the database are missing from ${liveBlobs} ` +
      `(first: ${missing.slice(0, 3).join(', ')}); run \`labtex verify\`. The backup in ${dest} is incomplete.`);
  }

  // 3. Repositories, after the database (see the header).
  const git: BackupManifest['git'] = [];
  const emptyRepos: number[] = [];
  const repos = listRepos(dataDir);
  if (repos.length > 0) mkdirSync(join(dest, 'git'), { mode: DIR_PRIVATE });
  for (const repo of repos) {
    const file = join(dest, 'git', `${repo.projectId}.bundle`);
    say(`bundling project ${repo.projectId}`);
    /** git in the repository; null once a purge has removed it (header), which only a deleted project's can be. */
    const gitIn = async (args: string[]): Promise<GitResult | null> => {
      const purged = () => deletedProjects.has(repo.projectId) && !existsSync(repo.path);
      try {
        const r = await runGit(args, { dataDir, cwd: repo.path });
        return r.code !== 0 && purged() ? null : r;
      } catch (err) {
        if (purged()) return null;
        // runGit's spawn error for a missing cwd would read "git is not installed".
        if (!existsSync(repo.path)) throw new CliError(`${repo.path} disappeared while the backup ran (project ${repo.projectId} is not deleted)`);
        throw err;
      }
    };
    const heads = await gitIn(['for-each-ref', '--count=1', '--format=%(refname)']);
    if (heads === null) continue;
    if (heads.code !== 0) throw new CliError(`git for-each-ref in ${repo.path} failed: ${heads.stderr.trim()}`);
    if (heads.stdout.trim() === '') {
      emptyRepos.push(repo.projectId);
      continue;
    }
    const reused = prev ? await linkUnchangedBundle(repo, prev, file, link, gitIn) : false;
    if (reused === null) continue;
    if (reused) {
      git.push({
        projectId: repo.projectId, file: `git/${basename(file)}`, bytes: statSync(file).size, sha256: await sha256File(file),
        linkedFrom: basename(prev!.dir),
      });
      continue;
    }
    const created = await gitIn(['bundle', 'create', '--quiet', file, '--all']);
    const verified = created?.code === 0 ? await gitIn(['bundle', 'verify', '--quiet', file]) : created;
    if (created === null || verified === null) {
      rmSync(file, { force: true });
      continue;
    }
    if (created.code !== 0) throw new CliError(`git bundle create for ${repo.path} failed: ${created.stderr.trim()}`);
    if (verified.code !== 0) throw new CliError(`git bundle verify ${file} failed: ${verified.stderr.trim()}`);
    git.push({ projectId: repo.projectId, file: `git/${basename(file)}`, bytes: statSync(file).size, sha256: await sha256File(file) });
  }

  // 4. Finish in the copy what GC was doing while it was taken (header).
  const bundled = new Set([...git.map(g => g.projectId), ...emptyRepos]);
  const purgedDuringBackup: number[] = [];
  const purgeCandidates = deletedWithHistory.filter(id => !bundled.has(id));
  if (dropRows.length > 0 || purgeCandidates.length > 0) {
    const db = openDb(dbFile);
    try {
      db.tx(() => {
        for (const hash of dropRows) blobs.droppedRows += db.run('DELETE FROM blobs WHERE hash = ?', hash).changes;
        for (const id of purgeCandidates) {
          // The same two statements as history.purge (history/store.ts).
          const n = db.run('DELETE FROM history_commits WHERE project_id = ?', id).changes +
            db.run('DELETE FROM history_state WHERE project_id = ?', id).changes;
          if (n > 0) purgedDuringBackup.push(id);
        }
      });
      integrity = integrityOf(db);
      if (integrity !== 'ok') throw new CliError(`the copied database fails integrity_check after dropping GC leftovers: ${integrity}`);
    } finally {
      db.close();
    }
  }
  const dbBytes = statSync(dbFile).size;
  const dbSha = await sha256File(dbFile);

  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    labtexVersion: VERSION,
    createdAt,
    source: dataDir,
    db: { file: 'labtex.db', bytes: dbBytes, sha256: dbSha, integrity, migrations },
    counts,
    blobs,
    git,
    emptyRepos,
    purgedDuringBackup,
    previous: blobs.linkedFromPrevious > 0 && prev ? basename(prev.dir) : null,
  };
  writeFileAtomic(join(dest, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function integrityOf(db: SqliteDb): string {
  return db.all<{ integrity_check: string }>('PRAGMA integrity_check').map(r => r.integrity_check).join('; ');
}

/**
 * Hard-links the previous backup's bundle of `repo` to `file` when the repository's refs (and HEAD) are exactly
 * the ones that bundle lists: the same refs reach the same objects, so the bundle restores the same repository.
 * false = build a new bundle (changed, no earlier bundle, or not linkable); null = the repository was purged
 * meanwhile (see createBackup).
 */
async function linkUnchangedBundle(
  repo: { projectId: number; path: string },
  prev: { dir: string; manifest: BackupManifest },
  file: string,
  link: LinkFn,
  gitIn: (args: string[]) => Promise<GitResult | null>,
): Promise<boolean | null> {
  const entry = prev.manifest.git.find(g => g.projectId === repo.projectId);
  const prevFile = entry ? join(prev.dir, entry.file) : null;
  if (!prevFile || !existsSync(prevFile)) return false;
  const refs = await gitIn(['for-each-ref', '--format=%(objectname) %(refname)']);
  const head = await gitIn(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const listed = await gitIn(['bundle', 'list-heads', prevFile]);
  if (refs === null || head === null || listed === null) return null;
  if (refs.code !== 0 || listed.code !== 0) return false;
  const lines = (text: string) => text.split('\n').map(l => l.trim()).filter(Boolean).sort();
  const now = lines(refs.stdout);
  if (head.code === 0 && head.stdout.trim() !== '') now.push(`${head.stdout.trim()} HEAD`);
  if (JSON.stringify(now.sort()) !== JSON.stringify(lines(listed.stdout))) return false;
  try {
    link(prevFile, file);
    return true;
  } catch (err) {
    if (UNLINKABLE.has(errno(err) ?? '')) return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------
// backup:prune — keep the newest backup of each of the last N days and of the last M ISO weeks
// ---------------------------------------------------------------------------------------------------

export interface BackupEntry { name: string; path: string; createdAt: number }

/** Local calendar day, 'YYYY-MM-DD'. */
function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** ISO 8601 week of the local date, 'YYYY-Www' (weeks start on Monday; week 1 holds the year's first Thursday). */
export function isoWeekKey(t: number): string {
  const d = new Date(t);
  // The Thursday of d's week decides the ISO year.
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const year = thursday.getFullYear();
  // Days between the two Thursdays are a multiple of 7 (up to a DST hour, hence the rounding).
  const week = 1 + Math.round((thursday.getTime() - weekThursday(year).getTime()) / (7 * 86_400_000));
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Thursday of ISO week 1 of `year` (the week containing January 4th). */
function weekThursday(year: number): Date {
  const jan4 = new Date(year, 0, 4);
  return new Date(year, 0, 4 + 3 - ((jan4.getDay() + 6) % 7));
}

/**
 * Grandfather-father style retention: the newest backup of each of the `daily` most recent days that have one,
 * plus the newest of each of the `weekly` most recent ISO weeks. Everything else is removed.
 */
export function planPrune(entries: readonly BackupEntry[], keep: { daily: number; weekly: number }): { keep: BackupEntry[]; remove: BackupEntry[] } {
  const sorted = [...entries].sort((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1));
  const kept = new Set<BackupEntry>();
  const pick = (key: (t: number) => string, n: number) => {
    const seen = new Set<string>();
    for (const e of sorted) {
      if (seen.size >= n) break;
      const k = key(e.createdAt);
      if (seen.has(k)) continue;
      seen.add(k);
      kept.add(e);
    }
  };
  pick(dayKey, keep.daily);
  pick(isoWeekKey, keep.weekly);
  return { keep: sorted.filter(e => kept.has(e)), remove: sorted.filter(e => !kept.has(e)) };
}

/** An interrupted backup (marker, no manifest) is removed once it is this old: it can never be restored. */
export const PARTIAL_BACKUP_MAX_AGE_MS = 24 * 3_600_000;

export interface PruneResult { kept: string[]; removed: string[]; removedPartial: string[] }

export function pruneBackups(root: string, keep: { daily: number; weekly: number }, o: { dryRun: boolean; now?: number }): PruneResult {
  if (!existsSync(root)) throw new CliError(`${root} does not exist`);
  const now = o.now ?? Date.now();
  const complete: BackupEntry[] = [];
  const partial: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, e.name);
    if (!e.isDirectory() || !existsSync(join(path, BACKUP_MARKER))) continue;   // not ours: never touched
    let manifest: BackupManifest | null = null;
    try {
      manifest = readManifest(path);
    } catch {
      continue;     // unknown format: leave it to a human
    }
    if (manifest) complete.push({ name: e.name, path, createdAt: manifest.createdAt });
    else if (now - statSync(path).mtimeMs > PARTIAL_BACKUP_MAX_AGE_MS) partial.push(path);
  }
  const plan = planPrune(complete, keep);
  if (!o.dryRun) {
    for (const e of plan.remove) rmSync(e.path, { recursive: true, force: true });
    for (const p of partial) rmSync(p, { recursive: true, force: true });
  }
  return { kept: plan.keep.map(e => e.name), removed: plan.remove.map(e => e.name), removedPartial: partial.map(p => basename(p)) };
}

// ---------------------------------------------------------------------------------------------------
// restore — the reverse of backup, into an empty dataDir (§10.7 step 3)
// ---------------------------------------------------------------------------------------------------

export interface RestoreOptions {
  src: string;
  dataDir: string;
  io: CliIo;
  link?: LinkFn;
  progress?: (line: string) => void;
}

export interface RestoreResult {
  manifest: BackupManifest;
  blobs: { linked: number; copied: number };
  repos: number;
  /** `compiles` rows dropped: their build directories are not part of a backup. */
  compiles: number;
}

/** Modes of a freshly installed dataDir (§3.1, §10.1). */
const LAYOUT: ReadonlyArray<readonly [name: string, mode: number]> = [
  ['blobs', 0o2750], ['builds', 0o2770], ['git', 0o700], ['git-home', 0o700], ['tmp', 0o700],
];

export async function restoreBackup(o: RestoreOptions): Promise<RestoreResult> {
  const link = o.link ?? linkSync;
  const say = o.progress ?? (() => {});
  const src = resolve(o.src);
  const dataDir = resolve(o.dataDir);
  const manifest = readManifest(src);
  if (!manifest) throw new CliError(`${src} is not a complete labtex backup (no ${MANIFEST_FILE})`);

  say('checking the backup database');
  const backupDb = join(src, manifest.db.file);
  if ((await sha256File(backupDb)) !== manifest.db.sha256) {
    throw new CliError(`${backupDb} does not match the sha256 in ${MANIFEST_FILE}: the backup is damaged`);
  }

  // The target is a new or freshly prepared dataDir: the directories from the install steps may exist, empty.
  if (existsSync(dataDir)) {
    assertRunAsOwner(dataDir, o.io);
    for (const f of ['labtex.db', 'labtex.db-wal', 'labtex.db-shm']) {
      if (existsSync(join(dataDir, f))) throw new CliError(`${join(dataDir, f)} exists: restore only into an empty dataDir`);
    }
    for (const d of ['blobs', 'git']) {
      if (!isEmptyDir(join(dataDir, d))) throw new CliError(`${join(dataDir, d)} is not empty: restore only into an empty dataDir`);
    }
  } else {
    if (!existsSync(dirname(dataDir))) throw new CliError(`${dirname(dataDir)} does not exist`);
    mkdirSync(dataDir);
    // Explicitly, past the CLI's umask 0077: the worker (another user in the labtex group) must be able to
    // enter dataDir to reach blobs/ and builds/ (§3.1, §10.1).
    chmodSync(dataDir, 0o750);
  }
  for (const [name, mode] of LAYOUT) {
    mkdirSync(join(dataDir, name), { recursive: true });
    chmodSync(join(dataDir, name), mode);
  }

  say('restoring the database');
  const target = dbPath(dataDir);
  copyFileSync(backupDb, target);
  chmodSync(target, 0o600);
  const db = openDb(target);
  let compiles: number;
  try {
    const integrity = db.all<{ integrity_check: string }>('PRAGMA integrity_check').map(r => r.integrity_check).join('; ');
    if (integrity !== 'ok') throw new CliError(`the restored database fails integrity_check: ${integrity}`);
    // builds/ is not in the backup, so no build these rows describe has its files any more. Kept, the newest
    // would still be what each paper shows (its PDF and SyncTeX a 404) and a cache hit for the unchanged sources,
    // so neither opening the paper nor the compile button would build it again. Without them the papers have
    // not been compiled here yet: opening one with its PDF shown compiles it (autotrigger), as after an import.
    // Open failure periods (compile_episodes) stay; their cards close with the next good build.
    compiles = db.run('DELETE FROM compiles').changes;
  } finally {
    db.close();
  }

  say('restoring blobs');
  const outBlobs = join(dataDir, 'blobs');
  const blobs = { linked: 0, copied: 0 };
  for (const b of walkBlobs(join(src, 'blobs'))) {
    const dst = blobPath(outBlobs, b.hash);
    for (const dir of [dirname(dirname(dst)), dirname(dst)]) {
      if (!existsSync(dir)) {
        mkdirSync(dir);
        chmodSync(dir, 0o2750);
      }
    }
    const how = linkOrCopy(b.path, dst, link);
    chmodSync(dst, BLOB_FILE_MODE);
    if (how === 'copied') blobs.copied++;
    else blobs.linked++;
  }

  for (const g of manifest.git) {
    const bundle = join(src, g.file);
    const repo = join(dataDir, 'git', `${g.projectId}.git`);
    say(`restoring the repository of project ${g.projectId}`);
    if ((await sha256File(bundle)) !== g.sha256) throw new CliError(`${bundle} does not match its sha256 in ${MANIFEST_FILE}`);
    const cloned = await runGit(['clone', '--mirror', '--quiet', bundle, repo], { dataDir });
    if (cloned.code !== 0) throw new CliError(`git clone --mirror ${bundle} failed: ${cloned.stderr.trim()}`);
    // The clone remembers the bundle as "origin"; the live repository has no remote.
    const unlinked = await runGit(['remote', 'remove', 'origin'], { dataDir, cwd: repo });
    if (unlinked.code !== 0) throw new CliError(`git remote remove origin in ${repo} failed: ${unlinked.stderr.trim()}`);
    chmodSync(repo, 0o700);
  }
  for (const projectId of manifest.emptyRepos) {
    const repo = join(dataDir, 'git', `${projectId}.git`);
    const init = await runGit(['init', '--quiet', '--bare', '-b', 'main', repo], { dataDir });
    if (init.code !== 0) throw new CliError(`git init ${repo} failed: ${init.stderr.trim()}`);
  }

  return { manifest, blobs, repos: manifest.git.length + manifest.emptyRepos.length, compiles };
}
