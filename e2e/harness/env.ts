// Where the e2e harness keeps its state, which core it starts, and who the seeded users are (ARCH §9.6).
//
// Imported by three runtimes, so it stays plain erasable TypeScript with no project imports at runtime:
//   - e2e/harness/server.mjs under plain Node (type stripping), started by Playwright's webServer;
//   - playwright.config.ts, e2e/harness/global-setup.ts and the specs, under Playwright's loader.
// They agree because each computes everything from the same environment: Playwright hands its own env to the
// webServer command.
//
// Environment (all optional):
//   LABTEX_E2E_RUNNER      fake (default) | worker | tectonic | texlive — see server.mjs
//   LABTEX_E2E_PORT        core's port (default 4310, ARCH §9.6); another value lets two runs share a machine,
//                          `auto` picks a free one (set LABTEX_E2E_DIR as well: the default directory is named
//                          after the port, so every auto run would leave its own behind)
//   LABTEX_E2E_DIR         state directory (default <tmp>/labtex-e2e-<port>)
//   LABTEX_E2E_WEB_DIST    web build to serve (default packages/web/dist); the webServer command builds into it
//   LABTEX_E2E_SKIP_BUILD  1 = serve the existing build (scripts/ci.sh builds once for both runners)
//   LABTEX_E2E_WORKER_BIN  labtex-worker binary for the worker runners (default: `cargo build`, then target/debug)
//   LABTEX_TEXLIVE_ROOT    the TeX Live of the texlive runner (default /usr/local/texlive/2026), the same variable
//                          as the worker's own `cargo test -- --ignored texlive`
//
// Layout of E2E_DIR (wiped by server.mjs on every start; Playwright starts the webServer before global setup, so
// the wipe cannot live in global-setup while core already holds the database open):
//   .labtex-e2e    marker: only a directory carrying it is ever wiped
//   core.json      the core startup config (§10.4) written by server.mjs
//   worker.json    the worker config (worker runners only)
//   worker.secret  shared by core and worker
//   worker/        the worker's workRoot and cacheRoot (worker runners only)
//   data/          core's dataDir
//   auth/<name>.json  Playwright storageState per seeded user (global-setup)
//   seed.json      the seeded users with their ids (global-setup), read by specs through seededUsers()
//   fresh-*/       freshServer() instances (fresh.ts), removed when they close

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ColorIndex, DeepPartial, RuntimeSettings, SiteRole } from '@labtex/shared';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const E2E_HOST = '127.0.0.1';

/**
 * A loopback port nobody listens on right now, found synchronously (module scope cannot await): a child Node
 * binds port 0 and prints what it got. The port is free again when this returns, so another process could
 * take it before core does; then core fails to listen and the run fails loudly rather than testing the wrong
 * server (Playwright's webServer also refuses a URL that already answers).
 */
function pickFreePort(): number {
  const r = spawnSync(process.execPath, ['-e', `
    const s = require('node:net').createServer();
    s.listen(0, ${JSON.stringify(E2E_HOST)}, () => { process.stdout.write(String(s.address().port)); s.close(); });
  `], { encoding: 'utf8', timeout: 10_000 });
  const port = Number(r.stdout);
  if (r.status !== 0 || !Number.isInteger(port) || port <= 0) throw new Error(`could not find a free port: ${r.stderr || r.stdout}`);
  return port;
}

function portFromEnv(v: string | undefined): number {
  if (v === undefined || v === '') return 4310;
  if (v === 'auto') {
    // Every process of the run must agree on the port: Playwright's workers and the webServer command inherit
    // process.env from the runner, which loads this module first, so the choice is written back for them.
    const port = pickFreePort();
    process.env.LABTEX_E2E_PORT = String(port);
    return port;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw new Error(`LABTEX_E2E_PORT=${v} is not a port number (or "auto")`);
  return n;
}

export const E2E_PORT = portFromEnv(process.env.LABTEX_E2E_PORT);
export const BASE_URL = `http://${E2E_HOST}:${E2E_PORT}`;

export const E2E_DIR = process.env.LABTEX_E2E_DIR
  ? resolve(process.env.LABTEX_E2E_DIR)
  : join(tmpdir(), `labtex-e2e-${E2E_PORT}`);

export const E2E_PATHS = {
  marker: join(E2E_DIR, '.labtex-e2e'),
  config: join(E2E_DIR, 'core.json'),
  workerConfig: join(E2E_DIR, 'worker.json'),
  secret: join(E2E_DIR, 'worker.secret'),
  worker: join(E2E_DIR, 'worker'),
  data: join(E2E_DIR, 'data'),
  auth: join(E2E_DIR, 'auth'),
  seed: join(E2E_DIR, 'seed.json'),
} as const;

/** The labtex operations CLI (§10.6); global setup seeds users with it. */
export const CLI = join(REPO_ROOT, 'packages', 'server', 'src', 'cli', 'main.ts');

// ---------------------------------------------------------------------------------------------------------------
// Runner and web build
// ---------------------------------------------------------------------------------------------------------------

/**
 * fake     core's in-process FakeWorker: no Rust, no TeX (what every work package develops against);
 * worker   the Rust labtex-worker with its fake engine (protocol, blobs and builds through the real process);
 * tectonic the Rust worker compiling for real with tectonic in bwrap;
 * texlive  the Rust worker compiling for real with TeX Live (latexmk, §6.8) in bwrap, from TEXLIVE_ROOT.
 */
export const E2E_RUNNERS = ['fake', 'worker', 'tectonic', 'texlive'] as const;
export type E2eRunner = (typeof E2E_RUNNERS)[number];

export function e2eRunner(): E2eRunner {
  const v = process.env.LABTEX_E2E_RUNNER ?? 'fake';
  if (!(E2E_RUNNERS as readonly string[]).includes(v)) {
    throw new Error(`LABTEX_E2E_RUNNER=${v}: expected one of ${E2E_RUNNERS.join(', ')}`);
  }
  return v as E2eRunner;
}

/**
 * The TeX engine behind the runner: the fake engine of §6.15 (in core or in the Rust worker), whose PDFs, logs
 * and timings specs can steer with `%!fake` directives, or a real one, which compiles what the paper says.
 */
export type E2eEngine = 'fake' | 'tectonic' | 'texlive';

export function e2eEngine(): E2eEngine {
  const runner = e2eRunner();
  return runner === 'fake' || runner === 'worker' ? 'fake' : runner;
}

/** The TeX Live installation the texlive runner compiles with (its bin/x86_64-linux holds latexmk). */
export const TEXLIVE_ROOT = resolve(process.env.LABTEX_TEXLIVE_ROOT || '/usr/local/texlive/2026');

export const DEFAULT_WEB_DIST = join(REPO_ROOT, 'packages', 'web', 'dist');
export const WEB_DIST = process.env.LABTEX_E2E_WEB_DIST ? resolve(process.env.LABTEX_E2E_WEB_DIST) : DEFAULT_WEB_DIST;

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Playwright's webServer command: build the web app, then start core (server.mjs). The default is ARCH §9.6's
 * `npm run build:web && node e2e/harness/server.mjs`; a private LABTEX_E2E_WEB_DIST is built the same way
 * (vite + precompress) into that directory instead of packages/web/dist.
 */
export function webServerCommand(): string {
  const serve = 'node e2e/harness/server.mjs';
  if (process.env.LABTEX_E2E_SKIP_BUILD === '1') return serve;
  if (WEB_DIST === DEFAULT_WEB_DIST) return `npm run build:web && ${serve}`;
  const out = shellQuote(WEB_DIST);
  return `npx vite build packages/web --outDir ${out} --emptyOutDir && node scripts/precompress.mjs ${out} && ${serve}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Seeded users
// ---------------------------------------------------------------------------------------------------------------

export type SeedName = 'alice' | 'bob' | 'carol' | 'guest';

export interface SeedSpec {
  username: string;
  displayName: string;
  siteRole: SiteRole;
  colorIndex: ColorIndex;
}

/** alice is the site admin, bob and carol are members, guest is a guest (§4.3). Colours are fixed for stable UI. */
export const SEED_USERS: Readonly<Record<SeedName, SeedSpec>> = {
  alice: { username: 'alice', displayName: 'Alice', siteRole: 'admin', colorIndex: 0 },
  bob: { username: 'bob', displayName: 'Bob', siteRole: 'member', colorIndex: 1 },
  carol: { username: 'carol', displayName: 'Carol', siteRole: 'member', colorIndex: 2 },
  guest: { username: 'guest', displayName: 'Guest', siteRole: 'guest', colorIndex: 3 },
};

/** Every seeded user has this password, for specs that log in through the form instead of using storageState. */
export const SEED_PASSWORD = 'labtex-e2e-password';

export interface SeededUser extends SeedSpec {
  id: number;
  password: string;
  /** Path of the Playwright storageState file holding this user's session cookie. */
  storageState: string;
}

export function storageStatePath(name: SeedName): string {
  return join(E2E_PATHS.auth, `${name}.json`);
}

/** The users global-setup inserted, with their database ids. Throws if global setup has not run. */
export function seededUsers(): Record<SeedName, SeededUser> {
  return JSON.parse(readFileSync(E2E_PATHS.seed, 'utf8')) as Record<SeedName, SeededUser>;
}

// ---------------------------------------------------------------------------------------------------------------
// Runtime settings
// ---------------------------------------------------------------------------------------------------------------

/** Shorter auto-compile timings for e2e (§9.6); all inside the §10.5 ranges. */
export const E2E_SETTINGS = {
  compile: { autoIdleMs: 300, autoMaxWaitMs: 600, fullAfterIdleMs: 500 },
} as const satisfies DeepPartial<RuntimeSettings>;
