#!/usr/bin/env node
// `npm run dev` (ARCH §10.3): the whole stack in one terminal, with zero dependencies.
//
//   worker  systemd-run --user --scope --quiet -p Delegate=yes cargo run -p labtex-worker -- serve --config worker.dev.json
//           The scope gives the worker a delegated cgroup, so its limiter runs in `cgroup` mode. Without a reachable
//           user systemd manager the worker is started with plain `cargo run` and its limiter degrades to `rlimit`.
//           Skipped when labtex.dev.json sets `worker.runner` to "fake" (core then compiles with its in-process
//           FakeWorker, so frontend work never needs a Rust build).
//   core    node --watch packages/server/src/main.ts --config labtex.dev.json
//   web     vite on port 5173 (it proxies /api and /collab to core, §8.9)
//
// Before starting anything it creates .data/ (0700) and the worker secret (32 random bytes, base64url, 0600) that
// both core and worker read (§6.6), plus the worker's workRoot and cacheRoot.
//
// Flags: --no-worker, --no-core, --no-web skip one process; --help prints this summary.
// Every child runs in its own process group. Ctrl-C (or SIGTERM/SIGHUP) stops all groups, SIGKILL after 5 s or on
// a second Ctrl-C. When one process exits by itself the others are stopped too, so a crash is never hidden in the
// scrollback of the remaining two. (A crash of core itself does not end the session: `node --watch` keeps running
// and restarts it on the next file change.)

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_CONFIG = 'labtex.dev.json';
const WORKER_CONFIG = 'worker.dev.json';
const DATA_DIR = '.data';
const DEFAULT_SECRET_FILE = '.data/worker.secret';
const VITE_PORT = 5173;
const STOP_GRACE_MS = 5000;
const SYSTEMD_RUN = ['systemd-run', '--user', '--scope', '--quiet', '-p', 'Delegate=yes'];

const USAGE = `usage: node scripts/dev.mjs [--no-worker] [--no-core] [--no-web]

Starts the Rust compile worker, core (node --watch) and Vite (http://localhost:${VITE_PORT}).
The worker is skipped automatically when ${CORE_CONFIG} sets worker.runner = "fake".`;

// ---------------------------------------------------------------------------------------------------------------
// Config helpers (exported for ad-hoc testing; the script itself only runs when executed directly)
// ---------------------------------------------------------------------------------------------------------------

/** Copies the JSON string literal that starts at `text[i]` (a `"`) and returns the index just past it. */
function skipString(text, i) {
  let j = i + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
  return j + 1;
}

/**
 * Parses JSON that may contain `//` and `/* *\/` comments and trailing commas, the dialect of the §10.4 examples.
 * Strict JSON passes through unchanged, so it does not matter which one the config loaders end up accepting.
 */
export function parseJsonc(text) {
  // Pass 1: drop comments. Pass 2: drop commas directly followed (modulo whitespace) by `}` or `]`.
  // Both passes copy string literals verbatim so `"http://x"` and `",]"` inside strings survive.
  let noComments = '';
  for (let i = 0; i < text.length; ) {
    if (text[i] === '"') {
      const end = skipString(text, i);
      noComments += text.slice(i, end);
      i = end;
    } else if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      noComments += ' ';
    } else {
      noComments += text[i++];
    }
  }
  let out = '';
  for (let i = 0; i < noComments.length; ) {
    const c = noComments[i];
    if (c === '"') {
      const end = skipString(noComments, i);
      out += noComments.slice(i, end);
      i = end;
      continue;
    }
    if (c === ',' && /^\s*[}\]]/.test(noComments.slice(i + 1))) {
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

/** `${VAR}` expansion, the same rule the worker applies to its config paths: an unset variable is an error. */
export function expandVars(s, env = process.env) {
  return s.replace(/\$\{([^}]*)\}/g, (_, name) => {
    const value = env[name];
    if (value === undefined) throw new Error(`environment variable ${name} (used in ${JSON.stringify(s)}) is not set`);
    return value;
  });
}

/** Resolves a config path the way the processes do: `${VAR}` expanded, relative paths against the repo root. */
export function configPath(p, root = ROOT, env = process.env) {
  return resolve(root, expandVars(p, env));
}

/** Reads a JSON(C) config file, or returns null when it does not exist. Parse errors are thrown with the file name. */
export function readConfig(file) {
  if (!existsSync(file)) return null;
  try {
    return parseJsonc(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Cross-checks the two dev configs: they must agree on the shared secret, the blob and build directories (the
 * worker reads inputs from core's blob store and writes builds where core finalises them, §6.6) and the address.
 * Returns human-readable warnings; nothing here is fatal because the processes validate their own config.
 */
export function checkConsistency(core, worker, root = ROOT, env = process.env) {
  const warnings = [];
  if (!core || !worker || core.worker?.runner === 'fake') return warnings;
  const path = (p) => {
    try {
      return configPath(p, root, env);
    } catch {
      return p;
    }
  };
  if (core.worker?.secretFile && worker.secretFile && path(core.worker.secretFile) !== path(worker.secretFile)) {
    warnings.push(`worker.secretFile differs: ${CORE_CONFIG} → ${core.worker.secretFile}, ${WORKER_CONFIG} → ${worker.secretFile}`);
  }
  if (core.dataDir) {
    for (const [key, sub] of [['blobsDir', 'blobs'], ['buildsDir', 'builds']]) {
      const expected = join(path(core.dataDir), sub);
      if (worker[key] && path(worker[key]) !== expected) {
        warnings.push(`${WORKER_CONFIG} ${key} is ${worker[key]}, but core keeps it at ${expected}`);
      }
    }
  }
  if (core.worker?.url && worker.listen) {
    const url = new URL(core.worker.url);
    if (`${url.hostname}:${url.port}` !== worker.listen) {
      warnings.push(`core talks to ${core.worker.url}, but the worker listens on ${worker.listen}`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------------------------
// Process supervision
// ---------------------------------------------------------------------------------------------------------------

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const COLORS = { dev: 90, worker: 35, core: 36, web: 33 };
const TAG_WIDTH = 6;

function tag(name) {
  const label = name.padEnd(TAG_WIDTH);
  return useColor ? `\x1b[${COLORS[name] ?? 37}m${label}\x1b[0m │` : `${label} │`;
}

function log(name, message) {
  process.stdout.write(`${tag(name)} ${message}\n`);
}

/** Forwards a child's output line by line, each line prefixed with the process name. */
function pipeLines(stream, name, target) {
  createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => target.write(`${tag(name)} ${line}\n`));
}

/** @type {Map<string, import('node:child_process').ChildProcess>} */
const children = new Map();
let stopping = false;
let exitCode = 0;

function killGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal); // negative pid = the whole process group (cargo → worker, node --watch → core)
  } catch {
    // Already gone.
  }
}

function stopAll(reason) {
  if (stopping) return;
  stopping = true;
  if (reason) log('dev', reason);
  if (children.size === 0) process.exit(exitCode);
  for (const child of children.values()) killGroup(child, 'SIGTERM');
  setTimeout(() => {
    for (const [name, child] of children) {
      log('dev', `${name} did not stop within ${STOP_GRACE_MS / 1000} s, killing it`);
      killGroup(child, 'SIGKILL');
    }
  }, STOP_GRACE_MS).unref();
}

function onChildGone(name, description, code) {
  if (!children.has(name)) return; // 'error' and 'close' can both fire for one child
  children.delete(name);
  if (!stopping) {
    exitCode = code || 1; // nobody asked it to stop, so even a clean exit is a failure of the dev session
    log('dev', `${name} ${description}`);
    stopAll('stopping the other processes');
  }
  if (children.size === 0) process.exit(exitCode);
}

function start(name, argv, env = {}) {
  log('dev', `starting ${name}: ${argv.join(' ')}`);
  const child = spawn(argv[0], argv.slice(1), {
    cwd: ROOT,
    // Children write to pipes, so tell the colour-aware ones (Vite, Node, cargo) that a terminal is reading.
    env: { ...process.env, ...(useColor ? { FORCE_COLOR: '1', CARGO_TERM_COLOR: 'always' } : {}), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // own process group: a terminal Ctrl-C reaches only us, and we stop the whole group
  });
  children.set(name, child);
  pipeLines(child.stdout, name, process.stdout);
  pipeLines(child.stderr, name, process.stderr);
  child.on('error', (err) => onChildGone(name, `could not start: ${err.message}`, 1));
  // 'close' rather than 'exit': it fires once the pipes are drained, so the last lines are printed before we exit.
  child.on('close', (code, signal) => onChildGone(name, signal ? `was killed by ${signal}` : `exited with code ${code}`, code ?? 1));
}

/** True when `systemd-run --user --scope` works here (a user manager is reachable and accepts Delegate=yes). */
function systemdRunUsable() {
  const probe = spawnSync(SYSTEMD_RUN[0], [...SYSTEMD_RUN.slice(1), 'true'], { stdio: 'ignore', timeout: 10_000 });
  return probe.status === 0;
}

/** Creates .data/ and the worker secret if missing. Never overwrites an existing secret. */
function ensureSecret(secretFile) {
  mkdirSync(join(ROOT, DATA_DIR), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(secretFile), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(secretFile, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
    log('dev', `generated ${secretFile}`);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const unknown = args.filter((a) => !['--no-worker', '--no-core', '--no-web'].includes(a));
  if (unknown.length > 0) {
    console.error(`unknown argument ${unknown[0]}\n\n${USAGE}`);
    process.exit(2);
  }
  const want = { worker: !args.includes('--no-worker'), core: !args.includes('--no-core'), web: !args.includes('--no-web') };

  const core = readConfig(join(ROOT, CORE_CONFIG));
  const worker = readConfig(join(ROOT, WORKER_CONFIG));
  if (!core) log('dev', `warning: ${CORE_CONFIG} not found; core will refuse to start`);
  if (core?.worker?.runner === 'fake' && want.worker) {
    log('dev', `${CORE_CONFIG} uses worker.runner = "fake": not starting the Rust worker`);
    want.worker = false;
  }
  if (want.worker && !worker) {
    console.error(`${WORKER_CONFIG} not found`);
    process.exit(1);
  }
  for (const w of checkConsistency(core, worker)) log('dev', `warning: ${w}`);

  // The secret is needed whenever core talks to a real worker, even one started elsewhere (--no-worker).
  ensureSecret(configPath(worker?.secretFile ?? DEFAULT_SECRET_FILE));
  if (want.worker) {
    for (const key of ['workRoot', 'cacheRoot']) {
      if (worker[key]) mkdirSync(configPath(worker[key]), { recursive: true, mode: 0o700 });
    }
  }

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (stopping) {
        for (const child of children.values()) killGroup(child, 'SIGKILL'); // second Ctrl-C: no more waiting
        return;
      }
      stopAll(`received ${signal}, stopping (press Ctrl-C again to kill)`);
    });
  }
  // Last resort if this script dies of an exception: leave no orphaned process groups behind.
  process.on('exit', () => {
    for (const child of children.values()) killGroup(child, 'SIGKILL');
  });

  if (want.worker) {
    const cargo = ['cargo', 'run', '-p', 'labtex-worker', '--', 'serve', '--config', WORKER_CONFIG];
    if (systemdRunUsable()) {
      start('worker', [...SYSTEMD_RUN, ...cargo]);
    } else {
      log('dev', 'systemd-run --user is not usable here; starting the worker directly (limiter falls back to rlimit)');
      start('worker', cargo);
    }
  }
  if (want.core) {
    start('core', [process.execPath, '--watch', 'packages/server/src/main.ts', '--config', CORE_CONFIG]);
  }
  if (want.web) {
    const vite = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    if (!existsSync(vite)) {
      log('dev', 'vite is not installed (node_modules/vite missing); run npm install first');
      exitCode = 1;
      stopAll();
      return;
    }
    start('web', [process.execPath, vite, 'packages/web', '--port', String(VITE_PORT), '--strictPort']);
  }
  if (children.size === 0) {
    log('dev', 'nothing to start');
    return;
  }
  if (want.web) log('dev', `open http://localhost:${VITE_PORT}`);
}

if (import.meta.main) main();
