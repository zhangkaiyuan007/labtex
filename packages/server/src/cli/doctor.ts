// `labtex doctor` (ARCH §10.6, R8): is this installation set up the way §3.1 and §10 say? Prints a table and
// exits non-zero when any check fails. What it looks at:
//
//   node, git            versions core needs (Node ≥ 24.16 as verified, git ≥ 2.32)
//   config               core.json loads; publicUrl and cookieSecure agree; maxBodyBytes vs. the 100 MB proxies
//   permissions          everything in dataDir except blobs/ and builds/ (and worker directories configured
//                        inside it) is closed to group and others — the worker runs in the labtex group, and a
//                        sandbox escape must not reach labtex.db (-wal, -shm), git/ or tmp/ (§3.1); blobs/ is
//                        2750 and builds/ 2770
//   disk                 free space under dataDir
//   database             present and migrated (not by a newer labtex); whether an administrator exists yet
//   backups              the newest complete backup under the backup root (--backup-root, $LABTEX_BACKUP_ROOT,
//                        /var/backups/labtex): WARN after 36 h, FAIL after 72 h — a nightly job that fails
//                        every night (full disk, revoked key, …) is otherwise noticed only when it is needed
//   worker               GET /v1/health with the shared secret; engine, sandbox, limiter
//   worker config        (worker.json, when found) points at the same blobs/, builds/ and secret as core;
//                        workRoot is a tmpfs
//   web build            webDist has index.html and sw.js, precompressed

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkerHealthSchema, type WorkerHealth } from '@labtex/shared/worker-protocol';
import { DEFAULT_MAX_BODY_BYTES } from '../config/boot.ts';
import { openDb } from '../db/db.ts';
import { fail, ok, warn, capProblems, type CheckResult } from './checks.ts';
import { CliError } from './args.ts';
import { BACKUP_MARKER, readManifest } from './backup.ts';
import { assertRunAsOwner, dbPath, pendingMigrations, unknownMigrations, type CliIo, type Resolved } from './context.ts';
import { formatBytes } from './files.ts';
import { gitVersion as realGitVersion } from './git.ts';
import { loadWorkerConfig, type LoadedWorkerConfig, type WorkerConfig } from './worker-config.ts';

export const MIN_NODE: readonly [number, number] = [24, 16];
export const MIN_GIT: readonly [number, number] = [2, 32];
/** statfs(2) f_type of tmpfs (linux/magic.h). */
export const TMPFS_MAGIC = 0x01021994;
export const DISK_FAIL_BYTES = 1024 ** 3;
export const DISK_WARN_BYTES = 5 * 1024 ** 3;
export const DEFAULT_WORKER_CONFIG = '/etc/labtex/worker.json';
/** deploy/labtex-backup.sh's default LABTEX_BACKUP_ROOT. */
export const DEFAULT_BACKUP_ROOT = '/var/backups/labtex';
export const BACKUP_WARN_MS = 36 * 3_600_000;
export const BACKUP_FAIL_MS = 72 * 3_600_000;

export interface FsStats { type: number; bsize: number; blocks: number; bavail: number }

export interface DoctorOptions {
  target: Resolved;
  io: CliIo;
  /** --worker-config; otherwise $LABTEX_WORKER_CONFIG, then /etc/labtex/worker.json when it exists. */
  workerConfig?: string;
  /** --backup-root; otherwise $LABTEX_BACKUP_ROOT, then DEFAULT_BACKUP_ROOT. */
  backupRoot?: string;
  now?: number;
  fetch?: typeof fetch;
  statfs?: (path: string) => FsStats;
  gitVersion?: () => Promise<[number, number, number] | null>;
  nodeVersion?: string;
}

const mode = (m: number) => (m & 0o7777).toString(8).padStart(4, '0');

export async function runDoctor(o: DoctorOptions): Promise<CheckResult[]> {
  const { config, dataDir } = o.target;
  const statfs = o.statfs ?? ((p: string) => statfsSync(p) as FsStats);
  const results: CheckResult[] = [];

  results.push(checkNode(o.nodeVersion ?? process.versions.node));
  results.push(await checkGit(o.gitVersion ?? realGitVersion));
  results.push(...checkConfig(o.target));

  let workerCfg: LoadedWorkerConfig | null = null;
  const wcPath = o.workerConfig ?? o.io.env.LABTEX_WORKER_CONFIG
    ?? (existsSync(DEFAULT_WORKER_CONFIG) ? DEFAULT_WORKER_CONFIG : undefined);
  if (wcPath !== undefined) {
    try {
      workerCfg = loadWorkerConfig(resolve(o.io.cwd, wcPath), o.io.env);
    } catch (err) {
      results.push(fail('worker config', (err as Error).message));
    }
  }

  const httpRunner = config?.worker.runner === 'http';
  if (!existsSync(dataDir)) {
    results.push(fail('data directory', `${dataDir} does not exist`));
    return results;
  }
  results.push(...await guarded('private files', () => checkPermissions(dataDir, httpRunner, workerCfg)));
  results.push(...await guarded('disk space', () => [checkDisk(dataDir, statfs)]));
  results.push(...await guarded('database', () => [checkDatabase(dataDir, o.io)]));
  const backupRoot = resolve(o.io.cwd, o.backupRoot ?? o.io.env.LABTEX_BACKUP_ROOT ?? DEFAULT_BACKUP_ROOT);
  results.push(...await guarded('backups', () => [checkBackups(backupRoot, o.now ?? Date.now())]));
  if (config) results.push(...await guarded('worker', async () => [await checkWorker(o.target, o.fetch ?? fetch)]));
  if (workerCfg) results.push(...await guarded('worker config', () => checkWorkerConfig(workerCfg, o.target, statfs)));
  else if (httpRunner) results.push(warn('worker config', `no worker.json found (looked for ${DEFAULT_WORKER_CONFIG}); pass --worker-config to check it`));
  if (config) results.push(...await guarded('web build', () => [checkWebDist(config.webDist)]));
  return results;
}

/**
 * Runs one group of checks; an unexpected error (an unreadable file, a corrupt database) becomes a FAIL row
 * named `name` instead of ending the whole run: the operator still gets every other answer.
 */
async function guarded(name: string, run: () => CheckResult[] | Promise<CheckResult[]>): Promise<CheckResult[]> {
  try {
    return await run();
  } catch (err) {
    return [fail(name, `the check itself failed: ${(err as Error).message}`)];
  }
}

function versionAtLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i]!;
  }
  return true;
}

function checkNode(version: string): CheckResult {
  const v = version.split('.').map(Number);
  return versionAtLeast(v, MIN_NODE)
    ? ok('node', `v${version}`)
    : fail('node', `v${version}; core needs ≥ ${MIN_NODE.join('.')} (node:sqlite, type stripping, import.meta.main)`);
}

async function checkGit(get: () => Promise<[number, number, number] | null>): Promise<CheckResult> {
  const v = await get();
  if (!v) return fail('git', 'git is not installed or not on PATH (the history module needs it)');
  return versionAtLeast(v, MIN_GIT)
    ? ok('git', `${v.join('.')}`)
    : fail('git', `${v.join('.')}; need ≥ ${MIN_GIT.join('.')}`);
}

function checkConfig(t: Resolved): CheckResult[] {
  const c = t.config;
  if (!c) return [warn('config', `no core config; checking ${t.dataDir} only (pass --config for the full check)`)];
  const out: CheckResult[] = [ok('config', `${t.configPath} (worker runner: ${c.worker.runner})`)];
  const url = new URL(c.publicUrl);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'http:' && c.cookieSecure) {
    out.push(fail('public URL', `${c.publicUrl} is plain http but cookieSecure is true: browsers never send the session cookie back`));
  } else if (url.protocol === 'https:' && !c.cookieSecure) {
    out.push(warn('public URL', `${c.publicUrl} with cookieSecure false: set it to true so the session cookie is never sent over http`));
  } else if (url.protocol === 'http:' && !local) {
    out.push(warn('public URL', `${c.publicUrl} is plain http: no Service Worker (offline shell), passwords cross the network in clear`));
  } else {
    out.push(ok('public URL', c.publicUrl));
  }
  const proxies = c.http.trustedProxies.length ? c.http.trustedProxies.join(', ') : 'none';
  out.push(c.http.maxBodyBytes > DEFAULT_MAX_BODY_BYTES
    ? warn('request limits', `maxBodyBytes ${formatBytes(c.http.maxBodyBytes)} exceeds 100 MiB (Cloudflare's free plan); Caddy's request_body max_size must be at least this; trusted proxies: ${proxies}`)
    : ok('request limits', `maxBodyBytes ${formatBytes(c.http.maxBodyBytes)}; trusted proxies: ${proxies}`));
  return out;
}

/** Entries of dataDir that belong to the worker's configuration and are therefore not core's to close. */
function workerOwned(dataDir: string, w: LoadedWorkerConfig | null): Set<string> {
  const names = new Set<string>();
  if (!w) return names;
  const root = realpathSync(dataDir);
  for (const p of [w.paths.workRoot, w.paths.cacheRoot]) {
    const abs = existsSync(p) ? realpathSync(p) : resolve(p);
    if (abs.startsWith(`${root}/`)) names.add(abs.slice(root.length + 1).split('/')[0]!);
  }
  return names;
}

function checkPermissions(dataDir: string, httpRunner: boolean, w: LoadedWorkerConfig | null): CheckResult[] {
  const out: CheckResult[] = [];
  const st = statSync(dataDir);
  if (st.mode & 0o007) {
    out.push(fail('data directory', `${dataDir} is ${mode(st.mode)}: others can enter it; chmod o= ${dataDir}`));
  } else if (httpRunner && !(st.mode & 0o010)) {
    out.push(warn('data directory', `${dataDir} is ${mode(st.mode)}: a worker running as another user (§10.1) cannot reach blobs/ and builds/; chmod 0750`));
  } else {
    out.push(ok('data directory', `${dataDir} (${mode(st.mode)})`));
  }

  // Everything but the two shared directories must be closed to group and others (§3.1).
  const shared = new Set(['blobs', 'builds', ...workerOwned(dataDir, w)]);
  const open: string[] = [];
  let checked = 0;
  const inspect = (p: string, fix: string) => {
    checked++;
    const m = modeBehind(p);
    if (m === null) open.push(`${p} is a dangling symlink: remove it or restore its target`);
    else if (m & 0o077) open.push(`${p} is ${mode(m)}: ${fix} ${p}`);
  };
  for (const name of readdirSync(dataDir)) {
    if (!shared.has(name)) inspect(join(dataDir, name), 'chmod go=');
  }
  const gitRoot = join(dataDir, 'git');
  if (existsSync(gitRoot)) {
    for (const name of readdirSync(gitRoot)) inspect(join(gitRoot, name), 'chmod -R go=');
  }
  out.push(open.length === 0
    ? ok('private files', `${checked} entr${checked === 1 ? 'y' : 'ies'} (labtex.db, git/, tmp/, …) closed to group and others`)
    : fail('private files', 'readable by the worker\'s group or by others (§3.1)', capProblems(open)));

  out.push(checkSharedDir(join(dataDir, 'blobs'), 0o2750, httpRunner));
  out.push(checkSharedDir(join(dataDir, 'builds'), 0o2770, httpRunner));
  return out;
}

/**
 * The mode that decides who can read `p`: its own, or its target's when it is a symlink (dataDir/git on
 * another disk, say). null for a symlink whose target is gone.
 */
function modeBehind(p: string): number | null {
  const l = lstatSync(p);
  if (!l.isSymbolicLink()) return l.mode;
  try {
    return statSync(p).mode;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function checkSharedDir(dir: string, want: number, httpRunner: boolean): CheckResult {
  const name = `${dir.split('/').pop()}/`;
  if (!existsSync(dir)) {
    return httpRunner ? warn(name, `${dir} does not exist yet (core creates it)`) : ok(name, 'not created yet (core creates it)');
  }
  const m = statSync(dir).mode & 0o7777;
  if (m & 0o007) return fail(name, `${dir} is ${mode(m)}: others can read it; chmod ${mode(want)} ${dir}`);
  if (m !== want) {
    const detail = `${dir} is ${mode(m)}, expected ${mode(want)} (setgid so new files keep the labtex group the worker reads through)`;
    return httpRunner ? warn(name, detail) : ok(name, `${mode(m)} (fine with the in-process fake runner)`);
  }
  return ok(name, `${dir} (${mode(m)})`);
}

function checkDisk(dataDir: string, statfs: (p: string) => FsStats): CheckResult {
  const s = statfs(dataDir);
  const free = s.bavail * s.bsize;
  const total = s.blocks * s.bsize;
  const pct = total > 0 ? (100 * free) / total : 0;
  const detail = `${formatBytes(free)} free of ${formatBytes(total)} (${pct.toFixed(0)} %) under ${dataDir}`;
  if (free < DISK_FAIL_BYTES) return fail('disk space', detail);
  if (free < DISK_WARN_BYTES || pct < 10) return warn('disk space', detail);
  return ok('disk space', detail);
}

function checkDatabase(dataDir: string, io: CliIo): CheckResult {
  const file = dbPath(dataDir);
  if (!existsSync(file)) return warn('database', `${file} does not exist yet (core creates it at its first start)`);
  // Opening the database (even only to read it) creates -wal / -shm owned by whoever opens it; run as root,
  // that leaves files core can no longer open. Like every other command, doctor touches it only as the owner.
  try {
    assertRunAsOwner(dataDir, io);
  } catch (err) {
    if (err instanceof CliError) return fail('database', `not opened: ${err.message}`);
    throw err;
  }
  const db = openDb(file);
  try {
    const pending = pendingMigrations(db);
    const unknown = unknownMigrations(db);
    const admins = db.get<{ n: number }>(`SELECT count(*) AS n FROM users WHERE site_role = 'admin' AND disabled_at IS NULL`)!.n;
    const users = db.get<{ n: number }>('SELECT count(*) AS n FROM users')!.n;
    if (unknown.length > 0) {
      return fail('database', 'migrated by a newer labtex than this checkout: this code does not know the schema; ' +
        'go back to that version, or roll back with the pre-upgrade backup (RUNBOOK 附录 B.1)', unknown);
    }
    if (pending.length > 0) return warn('database', `${pending.length} migration(s) pending; core applies them at its next start`, pending);
    if (admins === 0) {
      return warn('database', `${users} user(s), no administrator: open the invite link core printed at its first start ` +
        '(journalctl -u labtex-core) or run `labtex admin:create --username <name>`');
    }
    return ok('database', `${users} user(s), ${admins} administrator(s); schema up to date`);
  } finally {
    db.close();
  }
}

function formatAge(ms: number): string {
  const h = Math.max(0, ms) / 3_600_000;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;
}

function checkBackups(root: string, now: number): CheckResult {
  if (!existsSync(root)) {
    return warn('backups', `${root} does not exist: set up the daily backup (RUNBOOK §4.1); another root: --backup-root`);
  }
  let newest: { name: string; createdAt: number } | null = null;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || !existsSync(join(root, e.name, BACKUP_MARKER))) continue;
    let createdAt: number | undefined;
    try {
      createdAt = readManifest(join(root, e.name))?.createdAt;
    } catch {
      continue;     // another format or a damaged manifest
    }
    if (createdAt !== undefined && (!newest || createdAt > newest.createdAt)) newest = { name: e.name, createdAt };
  }
  if (!newest) return warn('backups', `no complete backup in ${root} yet: enable labtex-backup.timer (RUNBOOK §4.1)`);
  const age = now - newest.createdAt;
  const detail = `newest ${newest.name} (${root}), ${formatAge(age)} old`;
  const why = 'the nightly backup keeps failing or does not run: journalctl -u labtex-backup; systemctl list-timers labtex-backup.timer';
  if (age > BACKUP_FAIL_MS) return fail('backups', `${detail}: ${why}`);
  if (age > BACKUP_WARN_MS) return warn('backups', `${detail}: ${why}`);
  return ok('backups', detail);
}

async function checkWorker(t: Resolved, fetchImpl: typeof fetch): Promise<CheckResult> {
  const c = t.config!;
  if (c.worker.runner === 'fake') return ok('worker', 'runner "fake": compiles in-process, no worker to check');
  const secretFile = c.worker.secretFile!;
  let secret: string;
  try {
    const m = statSync(secretFile).mode;
    if (m & 0o007) return fail('worker', `${secretFile} is ${mode(m)}: others can read the worker secret; chmod 0640`);
    secret = readFileSync(secretFile, 'utf8').trim();
  } catch (err) {
    return fail('worker', `cannot read the worker secret ${secretFile}: ${(err as Error).message}`);
  }
  let health: WorkerHealth;
  try {
    const res = await fetchImpl(new URL('/v1/health', c.worker.url), {
      headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401) return fail('worker', `${c.worker.url} rejects the secret in ${secretFile} (core and worker must read the same file)`);
    if (!res.ok) return fail('worker', `${c.worker.url}/v1/health answered ${res.status}`);
    const parsed = WorkerHealthSchema.safeParse(await res.json());
    if (!parsed.success) return fail('worker', `${c.worker.url}/v1/health is not a protocol-1 WorkerHealth (versions out of step?)`);
    health = parsed.data;
  } catch (err) {
    return fail('worker', `${c.worker.url} is not reachable (${(err as Error).message}); systemctl status labtex-worker`);
  }
  const detail = `${health.workerId}: engine ${health.engineImpl}, sandbox ${health.sandbox}, limiter ${health.limiter}, ` +
    `${health.slots} slot(s), ${health.busy} busy, workRoot ${formatBytes(health.workRootFreeMb * 1024 * 1024)} free`;
  if (health.sandbox === 'none') return warn('worker', `${detail} — no sandbox: only acceptable for the fake engine in development`);
  if (health.limiter === 'rlimit') return warn('worker', `${detail} — no cgroup delegation: memory and process limits are rlimit only (Delegate=yes in the unit)`);
  return ok('worker', detail);
}

function sameDir(a: string, b: string): boolean {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : resolve(p));
  return real(a) === real(b);
}

function checkWorkerConfig(w: LoadedWorkerConfig, t: Resolved, statfs: (p: string) => FsStats): CheckResult[] {
  const out: CheckResult[] = [];
  const problems: string[] = [];
  const { paths } = w;
  // Unset paths are the worker's defaults (parseWorkerConfig fills them in), compared like any other.
  const unset = (key: keyof WorkerConfig) => (w.config[key] === undefined ? ' (the worker\'s default)' : '');
  if (!sameDir(paths.blobsDir, join(t.dataDir, 'blobs'))) problems.push(`blobsDir ${paths.blobsDir}${unset('blobsDir')} is not ${join(t.dataDir, 'blobs')}`);
  if (!sameDir(paths.buildsDir, join(t.dataDir, 'builds'))) problems.push(`buildsDir ${paths.buildsDir}${unset('buildsDir')} is not ${join(t.dataDir, 'builds')}`);
  const c = t.config;
  if (c?.worker.runner === 'http') {
    if (c.worker.secretFile && !sameDir(paths.secretFile, c.worker.secretFile)) problems.push(`secretFile ${paths.secretFile} is not core's ${c.worker.secretFile}`);
    const u = new URL(c.worker.url);
    const listen = w.config.listen;
    const port = listen.slice(listen.lastIndexOf(':') + 1);
    if (u.port !== port) problems.push(`listens on ${listen} but core calls ${c.worker.url}`);
  }
  out.push(problems.length === 0
    ? ok('worker config', `${w.file}: engine ${w.config.engine}, same blobs/, builds/ and secret as core`)
    : fail('worker config', `${w.file} does not match core's config`, problems));

  const root = paths.workRoot;
  if (!existsSync(root)) {
    out.push(warn('work directory', `${root} does not exist (the tmpfs line in /etc/fstab, §10.1)`));
  } else {
    const s = statfs(root);
    out.push(s.type === TMPFS_MAGIC
      ? ok('work directory', `${root} is a tmpfs (${formatBytes(s.blocks * s.bsize)})`)
      : warn('work directory', `${root} is not a tmpfs: incremental syncs and aux files hit the disk (§6.7, /etc/fstab line in §10.1)`));
  }
  return out;
}

function checkWebDist(webDist: string | null): CheckResult {
  if (webDist === null) return warn('web build', 'webDist is null: core does not serve the web app');
  const missing = ['index.html', 'sw.js'].filter(f => !existsSync(join(webDist, f)));
  if (missing.length > 0) return fail('web build', `${webDist} lacks ${missing.join(', ')}: run \`npm run build:web\``);
  const assets = join(webDist, 'assets');
  const js = existsSync(assets) ? readdirSync(assets).filter(f => f.endsWith('.js')) : [];
  const compressed = js.filter(f => existsSync(join(assets, `${f}.br`))).length;
  if (js.length > 0 && compressed === 0) {
    return warn('web build', `${webDist} is not precompressed: run \`npm run build:web\` (it runs scripts/precompress.mjs)`);
  }
  return ok('web build', `${webDist}: ${js.length} script(s), ${compressed} with .br`);
}
