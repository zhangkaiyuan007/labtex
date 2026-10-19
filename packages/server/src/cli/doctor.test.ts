import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openDb } from '../db/db.ts';
import type { CheckResult } from './checks.ts';
import { resolveTarget } from './context.ts';
import { runDoctor, TMPFS_MAGIC, type FsStats } from './doctor.ts';
import { runCli } from './main.ts';
import { makeTestData, testIo, type TestData } from './test-data.ts';

const REPO = join(import.meta.dirname, '..', '..', '..', '..');
const HEALTH = readFileSync(join(REPO, 'fixtures', 'protocol', 'worker-health.tectonic.json'), 'utf8');
const SECRET = 'doctor-test-secret';

let t: TestData;
let worker: Server;
let workerUrl: string;
let workerStatus = 200;
let paths: { config: string; workerConfig: string; secret: string; workRoot: string; webDist: string; backups: string };

beforeEach(async () => {
  t = await makeTestData();
  workerStatus = 200;
  worker = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${SECRET}`) {
      res.writeHead(401).end('{"error":"unauthorized"}');
      return;
    }
    res.writeHead(workerStatus, { 'content-type': 'application/json' }).end(workerStatus === 200 ? HEALTH : '{}');
  });
  await new Promise<void>(resolve => worker.listen(0, '127.0.0.1', resolve));
  const port = (worker.address() as AddressInfo).port;
  workerUrl = `http://127.0.0.1:${port}`;

  // The §10.1 layout: dataDir 0750, blobs 2750, builds 2770; everything else private.
  chmodSync(t.dataDir, 0o750);
  chmodSync(join(t.dataDir, 'blobs'), 0o2750);
  mkdirSync(join(t.dataDir, 'builds'));
  chmodSync(join(t.dataDir, 'builds'), 0o2770);
  const etc = join(t.root, 'etc');
  mkdirSync(etc);
  paths = {
    config: join(etc, 'core.json'), workerConfig: join(etc, 'worker.json'), secret: join(etc, 'worker.secret'),
    workRoot: join(t.root, 'work'), webDist: join(t.root, 'dist'), backups: join(t.root, 'backups'),
  };
  writeBackup('2026-10-19', Date.now() - 3_600_000);
  writeFileSync(paths.secret, `${SECRET}\n`, { mode: 0o640 });
  mkdirSync(paths.workRoot);
  mkdirSync(join(paths.webDist, 'assets'), { recursive: true });
  for (const f of ['index.html', 'sw.js', 'assets/index-abc.js', 'assets/index-abc.js.br']) writeFileSync(join(paths.webDist, f), 'x');
  writeConfig({});
  writeFileSync(paths.workerConfig, JSON.stringify({
    workerId: 'box1', listen: `127.0.0.1:${port}`, secretFile: paths.secret,
    blobsDir: join(t.dataDir, 'blobs'), buildsDir: join(t.dataDir, 'builds'), workRoot: paths.workRoot,
    cacheRoot: join(t.root, 'cache'), engine: 'tectonic', sandbox: 'bwrap', limiter: 'auto',
  }));
});
afterEach(async () => {
  await new Promise(resolve => worker.close(resolve));
  t.cleanup();
});

/** A complete backup directory as `labtex backup` leaves it (marker, manifest), as far as doctor reads it. */
function writeBackup(name: string, createdAt: number, complete = true): void {
  mkdirSync(join(paths.backups, name), { recursive: true });
  writeFileSync(join(paths.backups, name, '.labtex-backup'), '');
  if (complete) writeFileSync(join(paths.backups, name, 'manifest.json'), JSON.stringify({ format: 1, createdAt }));
}

function writeConfig(over: Record<string, unknown>): void {
  writeFileSync(paths.config, JSON.stringify({
    listen: { host: '127.0.0.1', port: 3001 }, publicUrl: 'https://tex.lab.example', dataDir: t.dataDir,
    webDist: paths.webDist, cookieSecure: true,
    worker: { runner: 'http', url: workerUrl, secretFile: paths.secret },
    ...over,
  }));
}

const tmpfs: (p: string) => FsStats = () => ({ type: TMPFS_MAGIC, bsize: 4096, blocks: 50_000_000, bavail: 25_000_000 });

async function doctor(o: { statfs?: (p: string) => FsStats; git?: [number, number, number] | null; node?: string; uid?: number; now?: number } = {}): Promise<Record<string, CheckResult>> {
  const io = { ...testIo(), ...(o.uid === undefined ? {} : { uid: o.uid }) };
  const results = await runDoctor({
    target: resolveTarget({ config: paths.config }, io), io, workerConfig: paths.workerConfig, backupRoot: paths.backups, now: o.now,
    statfs: o.statfs ?? tmpfs, gitVersion: async () => (o.git === undefined ? [2, 56, 0] : o.git), nodeVersion: o.node ?? '24.16.0',
  });
  return Object.fromEntries(results.map(r => [r.name, r]));
}

describe('labtex doctor', () => {
  test('a correctly installed system passes every check', async () => {
    const r = await doctor();
    expect(Object.values(r).filter(c => c.status !== 'ok')).toEqual([]);
    expect(Object.keys(r)).toEqual([
      'node', 'git', 'config', 'public URL', 'request limits', 'data directory', 'private files', 'blobs/', 'builds/',
      'disk space', 'database', 'backups', 'worker', 'worker config', 'work directory', 'web build',
    ]);
    expect(r.worker!.detail).toContain('engine tectonic-0.17.0');
    expect(r['private files']!.detail).toMatch(/closed to group and others/);
  });

  test('labtex.db, its WAL and git/ readable by the group fail, and the CLI exits 1', async () => {
    chmodSync(join(t.dataDir, 'labtex.db'), 0o640);
    chmodSync(join(t.dataDir, 'git', `${t.projectId}.git`), 0o750);
    const r = await doctor();
    expect(r['private files']!.status).toBe('fail');
    expect(r['private files']!.problems).toEqual([
      expect.stringMatching(/labtex\.db is 0640: chmod go= /),
      expect.stringMatching(new RegExp(`git/${t.projectId}\\.git is 0750: chmod -R go= `)),
    ]);

    const io = testIo();
    const code = await runCli(['doctor', '--config', paths.config, '--worker-config', paths.workerConfig], io);
    expect(code).toBe(1);
    expect(io.stdout.join('')).toMatch(/FAIL +private files/);
  });

  test('symlinks in dataDir: the target decides, a dangling one fails instead of crashing doctor', async () => {
    // dataDir/tmp on another disk is a legitimate layout; its target must be private like tmp/ itself.
    const elsewhere = join(t.root, 'tmp-elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, join(t.dataDir, 'scratch'));
    expect((await doctor())['private files']!.status).toBe('ok');
    chmodSync(elsewhere, 0o755);
    expect((await doctor())['private files']).toMatchObject({
      status: 'fail', problems: [expect.stringMatching(/scratch is 0755: chmod go= /)],
    });
    chmodSync(elsewhere, 0o700);

    symlinkSync(join(t.root, 'gone'), join(t.dataDir, 'dangling'));
    const r = await doctor();
    expect(r['private files']).toMatchObject({
      status: 'fail', problems: [expect.stringMatching(/dangling is a dangling symlink/)],
    });
    // Every later check still ran.
    expect(r['web build']!.status).toBe('ok');
  });

  test('a check that throws becomes a FAIL row and the other checks still run', async () => {
    chmodSync(join(t.dataDir, 'labtex.db'), 0o000);
    try {
      const r = await doctor();
      expect(r.database).toMatchObject({ status: 'fail', detail: expect.stringContaining('the check itself failed') });
      expect(r.worker!.status).toBe('ok');
      expect(r['web build']!.status).toBe('ok');
    } finally {
      chmodSync(join(t.dataDir, 'labtex.db'), 0o600);
    }
  });

  test('blobs/ readable by others fails; the wrong group bits only warn', async () => {
    chmodSync(join(t.dataDir, 'blobs'), 0o2755);
    expect((await doctor())['blobs/']!.status).toBe('fail');
    chmodSync(join(t.dataDir, 'blobs'), 0o750);
    expect((await doctor())['blobs/']!.status).toBe('warn');
  });

  test('worker: wrong secret, an error answer and an unreachable worker fail', async () => {
    writeFileSync(paths.secret, 'another');
    expect((await doctor()).worker).toMatchObject({ status: 'fail', detail: expect.stringContaining('rejects the secret') });
    writeFileSync(paths.secret, SECRET);
    workerStatus = 503;
    expect((await doctor()).worker).toMatchObject({ status: 'fail', detail: expect.stringContaining('answered 503') });
    writeConfig({ worker: { runner: 'http', url: 'http://127.0.0.1:9', secretFile: paths.secret } });
    expect((await doctor()).worker).toMatchObject({ status: 'fail', detail: expect.stringContaining('not reachable') });
  });

  test('worker config pointing elsewhere fails; a workRoot on disk only warns', async () => {
    const wc = JSON.parse(readFileSync(paths.workerConfig, 'utf8')) as Record<string, unknown>;
    writeFileSync(paths.workerConfig, JSON.stringify({ ...wc, blobsDir: join(t.root, 'elsewhere') }));
    const r = await doctor({ statfs: () => ({ type: 0x9123683e /* btrfs */, bsize: 4096, blocks: 50_000_000, bavail: 25_000_000 }) });
    expect(r['worker config']).toMatchObject({ status: 'fail', problems: [expect.stringContaining('blobsDir')] });
    expect(r['work directory']).toMatchObject({ status: 'warn', detail: expect.stringContaining('not a tmpfs') });
  });

  test('paths worker.json leaves out are the worker\'s defaults, compared like written ones', async () => {
    const { blobsDir: _b, buildsDir: _d, workRoot: _w, ...wc } = JSON.parse(readFileSync(paths.workerConfig, 'utf8')) as Record<string, unknown>;
    writeFileSync(paths.workerConfig, JSON.stringify(wc));
    const r = await doctor();
    // This dataDir is not /var/lib/labtex: the worker would read and write the wrong directories.
    expect(r['worker config']).toMatchObject({
      status: 'fail',
      problems: [
        expect.stringMatching(/^blobsDir \/var\/lib\/labtex\/blobs \(the worker's default\) is not /),
        expect.stringMatching(/^buildsDir \/var\/lib\/labtex\/builds \(the worker's default\) is not /),
      ],
    });
    expect(r['work directory']!.detail).toContain('/var/lib/labtex-work');
  });

  test('as another user than the dataDir\'s owner the database is not opened (it would leave foreign -wal / -shm)', async () => {
    const other = (process.getuid?.() ?? 1000) + 1;
    const r = await doctor({ uid: other });
    expect(r.database).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^not opened: .* belongs to uid \d+, but this is uid /) });
    // The checks that only look at modes and files still answer.
    expect(r['private files']!.status).toBe('ok');
    expect(r['web build']!.status).toBe('ok');
  });

  test('config: http publicUrl with a Secure cookie fails; https without one warns', async () => {
    writeConfig({ publicUrl: 'http://tex.lab.example' });
    expect((await doctor())['public URL']!.status).toBe('fail');
    writeConfig({ cookieSecure: false });
    expect((await doctor())['public URL']!.status).toBe('warn');
  });

  test('no administrator yet, little disk space, old git and node', async () => {
    const db = openDb(join(t.dataDir, 'labtex.db'));
    db.run(`UPDATE users SET site_role = 'member'`);
    db.close();
    const r = await doctor({
      statfs: () => ({ type: TMPFS_MAGIC, bsize: 4096, blocks: 1_000_000, bavail: 100_000 }),
      git: [2, 30, 1], node: '24.1.0',
    });
    expect(r.database).toMatchObject({ status: 'warn', detail: expect.stringContaining('admin:create') });
    expect(r['disk space']!.status).toBe('fail');
    expect(r.git!.status).toBe('fail');
    expect(r.node!.status).toBe('fail');
  });

  test('backups: the newest complete one older than 36 h warns, older than 72 h fails; none at all warns', async () => {
    const hour = 3_600_000;
    const now = Date.now();
    expect((await doctor({ now }))['backups']).toMatchObject({ status: 'ok', detail: expect.stringMatching(/^newest 2026-10-19 .*1\.0 h old$/) });
    // An interrupted run (marker, no manifest) is not a backup, however new.
    writeBackup('2026-10-20', now, false);
    expect((await doctor({ now: now + 40 * hour }))['backups']).toMatchObject({
      status: 'warn', detail: expect.stringContaining('journalctl -u labtex-backup'),
    });
    const late = await doctor({ now: now + 80 * hour });
    expect(late['backups']).toMatchObject({ status: 'fail', detail: expect.stringContaining('3.4 days old') });
    rmSync(paths.backups, { recursive: true });
    expect((await doctor())['backups']).toMatchObject({ status: 'warn', detail: expect.stringContaining('RUNBOOK §4.1') });
    // The CLI finds it under $LABTEX_BACKUP_ROOT or --backup-root (the unit's EnvironmentFile is root's, not doctor's).
    writeBackup('2026-10-19', Date.now());
    const io = testIo({ env: { LABTEX_BACKUP_ROOT: paths.backups } });
    await runCli(['doctor', '--config', paths.config, '--worker-config', paths.workerConfig], io);
    expect(io.stdout.join('')).toMatch(/OK +backups +newest 2026-10-19/);
    const io2 = testIo();
    await runCli(['doctor', '--config', paths.config, '--worker-config', paths.workerConfig, '--backup-root', paths.backups], io2);
    expect(io2.stdout.join('')).toMatch(/OK +backups +newest 2026-10-19/);
  });

  test('a database migrated by a newer labtex fails (an older checkout after an upgrade)', async () => {
    const db = openDb(join(t.dataDir, 'labtex.db'));
    db.run(`INSERT INTO schema_migrations(name, sha256, applied_at) VALUES ('9999-newer.sql', 'x', 0)`);
    db.close();
    expect((await doctor()).database).toMatchObject({ status: 'fail', problems: ['9999-newer.sql'], detail: expect.stringContaining('附录 B.1') });
  });

  test('the fake runner needs no worker; doctor still checks the data', async () => {
    writeConfig({ worker: { runner: 'fake' } });
    const r = await doctor();
    expect(r.worker).toMatchObject({ status: 'ok', detail: expect.stringContaining('runner "fake"') });
  });
});
