import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BINARY, type BuildView } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { MINIMAL_MAIN } from '../compile/test-harness.ts';
import { openDb } from '../db/db.ts';
import { startTestServer, waitFor, type TestServer } from '../testing/server.ts';
import {
  BACKUP_MARKER, createBackup, isoWeekKey, MANIFEST_FILE, planPrune, pruneBackups, restoreBackup, type BackupEntry, type LinkFn,
} from './backup.ts';
import { blobPath } from './files.ts';
import { gitEnv } from './git.ts';
import { runCli } from './main.ts';
import { makeTestData, testIo, type TestData } from './test-data.ts';
import { verifyDataDir } from './verify.ts';

let t: TestData;
beforeEach(async () => {
  t = await makeTestData();
});
afterEach(() => t.cleanup());

const io = testIo();
const backups = () => join(t.root, 'backups');
/** One statement against the live database, as core would run it. */
const sqlLive = (s: string, ...p: Array<string | number>) => {
  const db = openDb(join(t.dataDir, 'labtex.db'));
  try {
    db.run(s, ...p);
  } finally {
    db.close();
  }
};
const ino = (p: string) => statSync(p).ino;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv(null), encoding: 'utf8' }).trim();

/** A link(2) that fails like a different filesystem for sources under `prefix`. */
function crossDevice(prefix: string): LinkFn {
  return (existing, created) => {
    if (existing.startsWith(prefix)) throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' });
    linkSync(existing, created);
  };
}

describe('labtex backup', () => {
  test('database copy passes integrity_check; blobs are hard links; every repository is bundled', async () => {
    const dest = join(backups(), 'day1');
    const m = await createBackup({ dataDir: t.dataDir, dest, io });

    const db = openDb(join(dest, 'labtex.db'));
    try {
      expect(db.all<{ integrity_check: string }>('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
      expect(db.get<{ n: number }>('SELECT count(*) AS n FROM doc_updates')!.n).toBe(2);
    } finally {
      db.close();
    }
    expect(m.db.integrity).toBe('ok');
    expect(m.counts).toMatchObject({ users: 1, channels: 1, projects: 2 });
    expect(m.blobs).toMatchObject({ count: 2, linked: 2, linkedFromPrevious: 0, copied: 0 });
    for (const h of t.blobHashes) expect(ino(blobPath(join(dest, 'blobs'), h))).toBe(ino(blobPath(join(t.dataDir, 'blobs'), h)));
    expect(m.git).toEqual([expect.objectContaining({ projectId: t.projectId, file: `git/${t.projectId}.bundle` })]);
    expect(m.emptyRepos).toEqual([t.emptyProjectId]);
    expect(git(dest, 'bundle', 'list-heads', join(dest, m.git[0]!.file))).toContain(`${t.headSha} refs/heads/main`);
    expect(statSync(join(dest, 'labtex.db')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dest, 'labtex.db-wal'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dest, MANIFEST_FILE), 'utf8'))).toEqual(m);
  });

  test('when the live store cannot be linked, blobs are linked from the previous backup, else copied', async () => {
    const first = await createBackup({ dataDir: t.dataDir, dest: join(backups(), 'day1'), io, now: () => 1000 });
    expect(first.previous).toBeNull();

    const liveBlobs = join(t.dataDir, 'blobs');
    const second = await createBackup({ dataDir: t.dataDir, dest: join(backups(), 'day2'), io, link: crossDevice(liveBlobs), now: () => 2000 });
    expect(second.blobs).toMatchObject({ linked: 0, linkedFromPrevious: 2, copied: 0 });
    expect(second.previous).toBe('day1');
    for (const h of t.blobHashes) {
      expect(ino(blobPath(join(backups(), 'day2', 'blobs'), h))).toBe(ino(blobPath(join(backups(), 'day1', 'blobs'), h)));
    }

    const third = await createBackup({ dataDir: t.dataDir, dest: join(backups(), 'day3'), io, link: crossDevice('/'), now: () => 3000 });
    expect(third.blobs).toMatchObject({ linked: 0, linkedFromPrevious: 0, copied: 2 });
    const copy = blobPath(join(backups(), 'day3', 'blobs'), t.blobHashes[0]!);
    expect(statSync(copy).mode & 0o777).toBe(0o440);
    expect(readFileSync(copy)).toEqual(readFileSync(blobPath(join(t.dataDir, 'blobs'), t.blobHashes[0]!)));
  });

  test('a repository unchanged since the previous backup gets its bundle hard-linked; a changed one a new bundle', async () => {
    const day1 = await createBackup({ dataDir: t.dataDir, dest: join(backups(), 'day1'), io, now: () => 1000 });
    expect(day1.git[0]!.linkedFrom).toBeUndefined();
    const day2 = await createBackup({ dataDir: t.dataDir, dest: join(backups(), 'day2'), io, now: () => 2000 });
    const bundle = (day: string) => join(backups(), day, 'git', `${t.projectId}.bundle`);
    expect(ino(bundle('day2'))).toBe(ino(bundle('day1')));
    expect(day2.git).toEqual([{ ...day1.git[0], linkedFrom: 'day1' }]);

    // Any ref that moves or appears (a snapshot, a named version) means a new bundle.
    const repo = join(t.dataDir, 'git', `${t.projectId}.git`);
    git(repo, 'tag', 'v-named', t.headSha);
    const day3 = await createBackup({ dataDir: t.dataDir, dest: join(backups(), 'day3'), io, now: () => 3000 });
    expect(day3.git[0]!.linkedFrom).toBeUndefined();
    expect(ino(bundle('day3'))).not.toBe(ino(bundle('day2')));
    expect(git(repo, 'bundle', 'list-heads', bundle('day3'))).toContain('refs/tags/v-named');

    // Pruning the backup a bundle was first written in leaves the later one whole, and it restores.
    rmSync(join(backups(), 'day1'), { recursive: true });
    const target = join(t.root, 'restored');
    await restoreBackup({ src: join(backups(), 'day2'), dataDir: target, io });
    expect(git(join(target, 'git', `${t.projectId}.git`), 'rev-parse', 'refs/heads/main')).toBe(t.headSha);
  });

  test('refuses a non-empty destination and one inside dataDir', async () => {
    mkdirSync(join(backups(), 'busy'), { recursive: true });
    writeFileSync(join(backups(), 'busy', 'x'), '');
    await expect(createBackup({ dataDir: t.dataDir, dest: join(backups(), 'busy'), io })).rejects.toThrow(/not empty/);
    await expect(createBackup({ dataDir: t.dataDir, dest: join(t.dataDir, 'tmp', 'b'), io })).rejects.toThrow(/outside dataDir/);
  });

  test('a referenced blob missing from the store fails the backup and leaves no manifest', async () => {
    const dest = join(backups(), 'day1');
    const [figure] = t.blobHashes as [string];
    const live = blobPath(join(t.dataDir, 'blobs'), figure);
    execFileSync('rm', ['-f', live]);
    await expect(createBackup({ dataDir: t.dataDir, dest, io })).rejects.toThrow(/1 blob\(s\) referenced by the database are missing/);
    expect(existsSync(join(dest, BACKUP_MARKER))).toBe(true);
    expect(existsSync(join(dest, MANIFEST_FILE))).toBe(false);
  });

  test('an unreferenced blobs row whose file GC already removed is dropped from the copy, not a failure', async () => {
    // GC's state between its two loops (BlobStore.gc): file unlinked, row not yet deleted.
    const orphan = 'e'.repeat(64);
    sqlLive(`INSERT INTO blobs(hash, size, mime, created_at) VALUES (?, 3, NULL, 0)`, orphan);
    const dest = join(backups(), 'day1');
    const m = await createBackup({ dataDir: t.dataDir, dest, io });
    expect(m.blobs).toMatchObject({ count: 2, droppedRows: 1 });
    expect(m.db.integrity).toBe('ok');
    const copy = openDb(join(dest, 'labtex.db'));
    try {
      expect(copy.get('SELECT 1 AS x FROM blobs WHERE hash = ?', orphan)).toBeUndefined();
      expect(copy.get<{ n: number }>('SELECT count(*) AS n FROM blobs')!.n).toBe(2);
    } finally {
      copy.close();
    }
    const target = join(t.root, 'restored');
    await restoreBackup({ src: dest, dataDir: target, io });
    expect((await verifyDataDir({ dataDir: target, io, full: true })).map(c => c.status)).toEqual(Array(6).fill('ok'));
  });

  test.each([
    ['before the repositories are listed', 'linking'],
    ['while its repository is being bundled', 'bundling project'],
  ])('a deleted project GC purges %s loses its history rows in the copy; the restore verifies clean', async (_when, at) => {
    sqlLive(`UPDATE projects SET deleted_at = 1 WHERE id = ?`, t.projectId);
    const repo = join(t.dataDir, 'git', `${t.projectId}.git`);
    const purge = () => {
      // history.purge (repository, then history rows), then the project row: what projects/gc.ts does.
      rmSync(repo, { recursive: true, force: true });
      sqlLive(`DELETE FROM history_commits WHERE project_id = ?`, t.projectId);
      sqlLive(`DELETE FROM history_state WHERE project_id = ?`, t.projectId);
    };
    const dest = join(backups(), 'day1');
    const m = await createBackup({
      dataDir: t.dataDir, dest, io,
      progress: line => { if (line.startsWith(at) && existsSync(repo)) purge(); },
    });
    expect(m.purgedDuringBackup).toEqual([t.projectId]);
    expect(m.git).toEqual([]);
    expect(m.emptyRepos).toEqual([t.emptyProjectId]);
    expect(existsSync(join(dest, 'git', `${t.projectId}.bundle`))).toBe(false);
    const copy = openDb(join(dest, 'labtex.db'));
    try {
      expect(copy.get<{ n: number }>('SELECT count(*) AS n FROM history_commits')!.n).toBe(0);
      expect(copy.get<{ n: number }>('SELECT count(*) AS n FROM projects WHERE id = ?', t.projectId)!.n).toBe(1);
    } finally {
      copy.close();
    }
    const target = join(t.root, 'restored');
    await restoreBackup({ src: dest, dataDir: target, io });
    expect((await verifyDataDir({ dataDir: target, io, full: true })).map(c => c.status)).toEqual(Array(6).fill('ok'));
  });

  test('a repository of a project that is not deleted vanishing mid-backup is an error, not a purge', async () => {
    const repo = join(t.dataDir, 'git', `${t.projectId}.git`);
    await expect(createBackup({
      dataDir: t.dataDir, dest: join(backups(), 'day1'), io,
      progress: line => { if (line.startsWith('bundling project')) rmSync(repo, { recursive: true, force: true }); },
    })).rejects.toThrow(/disappeared while the backup ran/);
  });

  test('through the CLI, with --json', async () => {
    const out = testIo();
    expect(await runCli(['backup', join(backups(), 'cli'), '--data-dir', t.dataDir, '--json'], out)).toBe(0);
    expect(JSON.parse(out.stdout.join(''))).toMatchObject({ format: 1, db: { integrity: 'ok' } });
  });
});

describe('labtex restore', () => {
  test('backup → restore into an empty dataDir → verify --full passes; layout and modes as installed', async () => {
    const dest = join(backups(), 'day1');
    await createBackup({ dataDir: t.dataDir, dest, io });
    const target = join(t.root, 'restored');

    const r = await restoreBackup({ src: dest, dataDir: target, io });
    expect(r).toMatchObject({ blobs: { linked: 2, copied: 0 }, repos: 2 });
    expect((await verifyDataDir({ dataDir: target, io, full: true })).every(c => c.status === 'ok')).toBe(true);

    // Created by restore (it did not exist): 0750 whatever the umask, or the worker cannot reach blobs/ and builds/.
    expect(statSync(target).mode & 0o7777).toBe(0o750);
    expect(statSync(join(target, 'blobs')).mode & 0o7777).toBe(0o2750);
    expect(statSync(join(target, 'builds')).mode & 0o7777).toBe(0o2770);
    expect(statSync(join(target, 'labtex.db')).mode & 0o777).toBe(0o600);
    const h = t.blobHashes[0]!;
    expect(statSync(blobPath(join(target, 'blobs'), h)).mode & 0o777).toBe(0o440);
    expect(statSync(join(target, 'blobs', h.slice(0, 2))).mode & 0o7777).toBe(0o2750);
    const repo = join(target, 'git', `${t.projectId}.git`);
    expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(t.headSha);
    expect(git(repo, 'remote')).toBe('');
    expect(git(join(target, 'git', `${t.emptyProjectId}.git`), 'rev-parse', '--is-bare-repository')).toBe('true');
  });

  test('through the CLI: restore runs verify --full and reports it', async () => {
    const dest = join(backups(), 'day1');
    await createBackup({ dataDir: t.dataDir, dest, io });
    const out = testIo();
    expect(await runCli(['restore', dest, '--data-dir', join(t.root, 'restored')], out)).toBe(0);
    expect(out.stdout.join('')).toMatch(/labtex verify --full[\s\S]*6 ok, 0 warning\(s\), 0 failure\(s\)/);
  });

  test('drops the compile records: their build directories are not in the backup', async () => {
    sqlLive(`INSERT INTO compiles(project_id, build_id, cache_key, stage, trigger, engine, compiler, main_path, format_state,
               outcome, has_pdf, queued_at, started_at, finished_at, artifacts, view)
             VALUES (?, 'mve28fcb-2297', 'k', 'full', 'manual', 'fake-1', 'pdflatex', 'main.tex', 'used', 'ok', 1, 1, 2, 3,
               '["output.pdf","output.log"]', '{}')`, t.projectId);
    const dest = join(backups(), 'day1');
    await createBackup({ dataDir: t.dataDir, dest, io });
    const r = await restoreBackup({ src: dest, dataDir: join(t.root, 'restored'), io });
    expect(r.compiles).toBe(1);
    const db = openDb(join(t.root, 'restored', 'labtex.db'));
    try {
      expect(db.get<{ n: number }>('SELECT count(*) AS n FROM compiles')!.n).toBe(0);
    } finally {
      db.close();
    }
    // The backup itself keeps them (a faithful copy of the database).
    const kept = openDb(join(dest, 'labtex.db'));
    try {
      expect(kept.get<{ n: number }>('SELECT count(*) AS n FROM compiles')!.n).toBe(1);
    } finally {
      kept.close();
    }
  });

  test('refuses a dataDir that already has data, and a damaged backup', async () => {
    const dest = join(backups(), 'day1');
    await createBackup({ dataDir: t.dataDir, dest, io });
    await expect(restoreBackup({ src: dest, dataDir: t.dataDir, io })).rejects.toThrow(/labtex\.db exists/);

    const db = join(dest, 'labtex.db');
    const bytes = readFileSync(db);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(db, bytes);
    await expect(restoreBackup({ src: dest, dataDir: join(t.root, 'restored'), io })).rejects.toThrow(/sha256.*damaged/);
    await expect(restoreBackup({ src: t.root, dataDir: join(t.root, 'other'), io })).rejects.toThrow(/not a complete labtex backup/);
  });
});

describe('labtex backup:prune', () => {
  const at = (y: number, m: number, d: number, h = 3) => new Date(y, m - 1, d, h, 30).getTime();

  test('ISO weeks', () => {
    expect(isoWeekKey(at(2026, 1, 1))).toBe('2026-W01');     // Thursday
    expect(isoWeekKey(at(2024, 12, 30))).toBe('2025-W01');   // Monday of the week holding 2025-01-02
    expect(isoWeekKey(at(2021, 1, 3))).toBe('2020-W53');     // Sunday
    expect(isoWeekKey(at(2026, 10, 15))).toBe('2026-W42');
  });

  test('keeps the newest per day for N days and per ISO week for M weeks', () => {
    const entries: BackupEntry[] = [];
    // Daily backups for 40 days up to 2026-10-15, plus a manual second one on the last day.
    for (let i = 0; i < 40; i++) {
      const t0 = at(2026, 10, 15 - i);
      entries.push({ name: `d${i}`, path: `/b/d${i}`, createdAt: t0 });
    }
    entries.push({ name: 'manual', path: '/b/manual', createdAt: at(2026, 10, 15, 14) });
    const plan = planPrune(entries, { daily: 7, weekly: 4 });
    const kept = plan.keep.map(e => e.name);
    // 7 days: manual (newest of 10-15), d1..d6; weeks: W42 (manual), W41 (d4 = 10-11, Sunday), W40 (d11), W39 (d18).
    expect(kept).toEqual(['manual', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd11', 'd18']);
    expect(plan.remove).toHaveLength(entries.length - kept.length);
  });

  test('only touches marked backup directories; removes interrupted ones after a day; --dry-run removes nothing', async () => {
    const root = backups();
    for (const [name, createdAt] of [['a', 1], ['b', 2], ['c', 3]] as const) {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, BACKUP_MARKER), '');
      writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({ format: 1, createdAt: Date.UTC(2026, 0, createdAt) }));
    }
    mkdirSync(join(root, 'unrelated'));
    mkdirSync(join(root, 'partial-old'));
    writeFileSync(join(root, 'partial-old', BACKUP_MARKER), '');
    const old = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(root, 'partial-old'), old, old);
    mkdirSync(join(root, 'partial-new'));
    writeFileSync(join(root, 'partial-new', BACKUP_MARKER), '');

    const dry = pruneBackups(root, { daily: 1, weekly: 0 }, { dryRun: true });
    expect(dry).toEqual({ kept: ['c'], removed: ['b', 'a'], removedPartial: ['partial-old'] });
    expect(existsSync(join(root, 'a'))).toBe(true);

    const out = testIo();
    expect(await runCli(['backup:prune', root, '--keep-daily', '1', '--keep-weekly', '0'], out)).toBe(0);
    expect(out.stdout.join('')).toContain('removed 2: b, a');
    for (const gone of ['a', 'b', 'partial-old']) expect(existsSync(join(root, gone))).toBe(false);
    for (const kept of ['c', 'unrelated', 'partial-new']) expect(existsSync(join(root, kept))).toBe(true);
  });

  test('--keep-daily must be at least 1', async () => {
    const out = testIo();
    expect(await runCli(['backup:prune', backups(), '--keep-daily', '0'], out)).toBe(2);
    expect(out.stderr.join('')).toContain('--keep-daily must be between 1 and 3650');
  });
});

describe('restore, then core (RUNBOOK §4.3 / §5.3)', () => {
  test('a restored paper shows no build whose files are gone, and the compile button builds it again', async () => {
    const dirA = join(t.root, 'core-a');
    const dirB = join(t.root, 'core-b');
    mkdirSync(dirA, { mode: 0o750 });
    let projectId: number;
    let a: TestServer | undefined = await startTestServer({ dataDir: dirA });
    let b: TestServer | undefined;
    try {
      const owner = await a.createUser({ username: 'owner' });
      projectId = (await a.createProject(owner, { files: { 'main.tex': MINIMAL_MAIN } })).id;
      await owner.api('POST /api/projects/:projectId/compile', { projectId }, { mode: 'full' });
      let built: BuildView | null = null;
      await waitFor(async () => {
        built = (await owner.api('GET /api/projects/:projectId/compile', { projectId })).build;
        return built?.stage === 'full' && built.hasPdf;
      }, 10_000, 'a full build with a PDF');
      expect((await owner.fetch(BINARY.artifact(projectId, built!.buildId, 'output.pdf'))).status).toBe(200);
      // The nightly backup runs while core does.
      await createBackup({ dataDir: dirA, dest: join(backups(), 'day1'), io });
      await a.close();
      a = undefined;

      const r = await restoreBackup({ src: join(backups(), 'day1'), dataDir: dirB, io });
      expect(r.compiles).toBeGreaterThan(0);
      b = await startTestServer({ dataDir: dirB });
      const user = await b.createUser({ username: 'restorer' });
      b.addProjectMember(projectId, user, 'editor');
      // Before: the old build, hasPdf true, state not dirty → the PDF pane fetched a 404 and nothing recompiled,
      // and the compile button answered `cached` with that same build.
      expect((await user.api('GET /api/projects/:projectId/compile', { projectId })).build).toBeNull();
      const accepted = await user.api('POST /api/projects/:projectId/compile', { projectId }, {});
      expect(accepted.status).not.toBe('cached');
      let rebuilt: BuildView | null = null;
      await waitFor(async () => {
        rebuilt = (await user.api('GET /api/projects/:projectId/compile', { projectId })).build;
        return rebuilt?.hasPdf === true && rebuilt.artifacts.includes('output.pdf');
      }, 10_000, 'a new build with a PDF');
      expect(rebuilt!.buildId).not.toBe(built!.buildId);
      expect((await user.fetch(BINARY.artifact(projectId, rebuilt!.buildId, 'output.pdf'))).status).toBe(200);
    } finally {
      await a?.close();
      await b?.close();
    }
  });
});
