#!/usr/bin/env node
// Playwright's webServer (ARCH §9.6): a throwaway core on 127.0.0.1:<E2E_PORT> serving the built web app.
//
// LABTEX_E2E_RUNNER picks how core compiles (env.ts):
//   fake      core's in-process FakeWorker (default): no Rust, no TeX;
//   worker    the Rust labtex-worker with its fake engine, as a child process;
//   tectonic  the Rust labtex-worker compiling with tectonic inside bwrap (after `npm run warm:tectonic`);
//   texlive   the Rust labtex-worker compiling with TeX Live's latexmk inside bwrap: the installation under
//             LABTEX_TEXLIVE_ROOT and the site latexmkrc deploy/latexmkrc, as in production (§10.4).
// The worker runners build the worker with `cargo build -p labtex-worker` unless LABTEX_E2E_WORKER_BIN names a
// binary, start it on loopback port 0 with a fresh secret (the worker logs the port it bound; its log is passed
// through), wait for /v1/health, and only then start core.
//
// Every start wipes E2E_DIR, writes the startup configs (§10.4), and creates and migrates the database with the
// shortened e2e compile timings (§9.6) already in the settings table, so every spec runs with them without
// depending on any module's HTTP API. Core runs in the foreground; Playwright waits for /healthz, and
// global-setup.ts then seeds the users with the `labtex user:create` CLI. The process exits with core's status
// and passes SIGTERM/SIGINT/SIGHUP on to core and the worker.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteSettingsStore } from '../../packages/server/src/config/settings.ts';
import { openDb } from '../../packages/server/src/db/db.ts';
import { migrate } from '../../packages/server/src/db/migrate.ts';
import { workerListening } from '../../packages/server/src/testing/worker-process.ts';
import { BASE_URL, E2E_DIR, E2E_HOST, E2E_PATHS, E2E_PORT, E2E_SETTINGS, REPO_ROOT, TEXLIVE_ROOT, WEB_DIST, e2eEngine, e2eRunner } from './env.ts';

/** @type {import('./env.ts').E2eRunner} */
let runner;
try {
  runner = e2eRunner();
} catch (err) {
  console.error(`e2e harness: ${err.message}`);
  process.exit(2);
}

if (!existsSync(join(WEB_DIST, 'index.html'))) {
  console.error(`e2e harness: ${WEB_DIST}/index.html is missing; run \`npm run build:web\` first`);
  process.exit(1);
}

const TEXLIVE_BIN = join(TEXLIVE_ROOT, 'bin', 'x86_64-linux');
if (runner === 'texlive' && !existsSync(join(TEXLIVE_BIN, 'latexmk'))) {
  console.error(`e2e harness: no latexmk in ${TEXLIVE_BIN}; point LABTEX_TEXLIVE_ROOT at a TeX Live installation`);
  process.exit(1);
}

/**
 * Empties E2E_DIR, refusing to touch a non-empty directory that this harness did not create: LABTEX_E2E_DIR may
 * point anywhere, and a typo there must not turn into `rm -rf` of somebody's files.
 */
function resetE2eDir() {
  if (existsSync(E2E_DIR) && !existsSync(E2E_PATHS.marker) && readdirSync(E2E_DIR).length > 0) {
    console.error(`e2e harness: ${E2E_DIR} is not empty and was not created by the harness; refusing to wipe it`);
    process.exit(1);
  }
  rmSync(E2E_DIR, { recursive: true, force: true });
  mkdirSync(E2E_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(E2E_PATHS.marker, 'labtex e2e harness state; wiped on every run\n');
  mkdirSync(E2E_PATHS.data, { mode: 0o700 });
  mkdirSync(E2E_PATHS.auth, { mode: 0o700 });
  writeFileSync(E2E_PATHS.secret, randomBytes(32).toString('base64url'), { mode: 0o600 });
}

/**
 * Settings the runner needs on top of E2E_SETTINGS, or null. The texlive runner compiles with whatever TeX Live
 * LABTEX_TEXLIVE_ROOT names. One without memoize (scheme-basic, say) fails every compile on the injected
 * \usepackage[extract=no]{memoize} (§6.8), so the site's TikZ cache is switched off for the run, which says so.
 * A production worker never meets that TeX Live: its selftest fails without memoize-extract.pl (§10.1 item 7).
 */
function runnerSettings() {
  if (runner !== 'texlive') return null;
  const found = spawnSync(join(TEXLIVE_BIN, 'kpsewhich'), ['memoize.sty'], { encoding: 'utf8' });
  if (found.status === 0 && found.stdout.trim() !== '') return null;
  console.log(`e2e harness: ${TEXLIVE_ROOT} has no memoize.sty; compile.memoize is off for this run`);
  return { compile: { memoize: false } };
}

/**
 * Creates the database core is about to open, migrated, with E2E_SETTINGS (and runnerSettings()) stored as the
 * system user, and the two directories core shares with the worker (§3.1), which the worker may need before
 * core first writes them.
 */
function prepareData() {
  const db = openDb(join(E2E_PATHS.data, 'labtex.db'));
  try {
    migrate(db);
    const settings = new SqliteSettingsStore(db);
    settings.patch(E2E_SETTINGS, 0);
    const extra = runnerSettings();
    if (extra) settings.patch(extra, 0);
  } finally {
    db.close();
  }
  for (const [name, mode] of [['blobs', 0o2750], ['builds', 0o2770]]) {
    mkdirSync(join(E2E_PATHS.data, name));
    chmodSync(join(E2E_PATHS.data, name), mode);
  }
}

function workerBinary() {
  if (process.env.LABTEX_E2E_WORKER_BIN) return process.env.LABTEX_E2E_WORKER_BIN;
  console.log('e2e harness: cargo build -p labtex-worker');
  const r = spawnSync('cargo', ['build', '-p', 'labtex-worker'], { cwd: REPO_ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('e2e harness: building labtex-worker failed');
    process.exit(1);
  }
  return join(process.env.CARGO_TARGET_DIR ?? join(REPO_ROOT, 'target'), 'debug', 'labtex-worker');
}

/** Starts labtex-worker for the worker runners and resolves with its URL once /v1/health answers. */
async function startWorker() {
  const bin = workerBinary();
  const engine = e2eEngine();
  const work = join(E2E_PATHS.worker, 'work');
  const cache = join(E2E_PATHS.worker, 'cache');
  mkdirSync(work, { recursive: true, mode: 0o700 });
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const config = {
    workerId: 'e2e',
    listen: `${E2E_HOST}:0`,   // the kernel picks the port; the worker logs which (workerListening)
    secretFile: E2E_PATHS.secret,
    blobsDir: join(E2E_PATHS.data, 'blobs'),
    buildsDir: join(E2E_PATHS.data, 'builds'),
    workRoot: work,
    cacheRoot: cache,
    engine,
    // The fake engine needs no sandbox (and the worker allows "none" only with it and --insecure-dev);
    // tectonic and TeX Live run in bwrap exactly as in production.
    sandbox: engine === 'fake' ? 'none' : 'bwrap',
    limiter: 'rlimit',
    ...(engine === 'tectonic' ? { tectonic: { bin: '/usr/bin/tectonic', cacheDir: '${HOME}/.cache/tectonic' } } : {}),
    ...(engine === 'texlive' ? { texlive: { root: TEXLIVE_ROOT, bin: TEXLIVE_BIN, latexmkrc: join(REPO_ROOT, 'deploy', 'latexmkrc') } } : {}),
  };
  writeFileSync(E2E_PATHS.workerConfig, `${JSON.stringify(config, null, 2)}\n`);
  const args = ['serve', '--config', E2E_PATHS.workerConfig, ...(engine === 'fake' ? ['--insecure-dev'] : [])];
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'inherit'], env: withoutLabtexOverrides(process.env) });

  let url;
  try {
    // Its log goes on to our stdout as before; the "listening" line names the address.
    url = await workerListening(child, { timeoutMs: 30_000, onLine: line => process.stdout.write(`${line}\n`) });
    const secret = readFileSync(E2E_PATHS.secret, 'utf8');
    const res = await fetch(`${url}/v1/health`, { headers: { authorization: `Bearer ${secret}` } });
    if (!res.ok) throw new Error(`labtex-worker /v1/health answered ${res.status}`);
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
  return { child, url };
}

/** Overrides from the developer's shell would silently point the e2e processes somewhere else (§10.4). */
function withoutLabtexOverrides(env) {
  const out = { ...env };
  for (const key of ['LABTEX_CONFIG', 'LABTEX_PORT', 'LABTEX_DATA_DIR', 'LABTEX_WORKER_URL', 'LABTEX_WORKER_CONFIG', 'LABTEX_ENGINE']) delete out[key];
  return out;
}

resetE2eDir();
prepareData();

let worker = null;
let workerUrl = 'http://127.0.0.1:3101';
if (runner !== 'fake') {
  try {
    const w = await startWorker();
    worker = w.child;
    workerUrl = w.url;
  } catch (err) {
    console.error(`e2e harness: ${err.message}`);
    process.exit(1);
  }
}

const coreConfig = {
  listen: { host: E2E_HOST, port: E2E_PORT },
  publicUrl: BASE_URL,
  devOrigins: [],
  dataDir: E2E_PATHS.data,
  webDist: WEB_DIST,
  cookieSecure: false, // plain http on loopback; a Secure cookie would never be sent back
  worker: { runner: runner === 'fake' ? 'fake' : 'http', url: workerUrl, secretFile: E2E_PATHS.secret },
};
writeFileSync(E2E_PATHS.config, `${JSON.stringify(coreConfig, null, 2)}\n`);

console.log(`e2e harness: core on ${BASE_URL}, runner ${runner}, web ${WEB_DIST}, state in ${E2E_DIR}`);
const core = spawn(process.execPath, ['packages/server/src/main.ts', '--config', E2E_PATHS.config], {
  cwd: REPO_ROOT,
  env: withoutLabtexOverrides(process.env),
  stdio: 'inherit',
});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    core.kill(signal);
    worker?.kill(signal);
  });
}
worker?.on('exit', (code, signal) => {
  if (core.exitCode !== null) return;
  console.error(`e2e harness: labtex-worker stopped (${signal ?? code}); stopping core`);
  core.kill('SIGTERM');
});
core.on('error', (err) => {
  console.error(`e2e harness: could not start core: ${err.message}`);
  worker?.kill('SIGTERM');
  process.exit(1);
});
core.on('exit', (code, signal) => {
  if (signal) console.error(`e2e harness: core was killed by ${signal}`);
  worker?.kill('SIGTERM');
  process.exit(code ?? 1);
});
