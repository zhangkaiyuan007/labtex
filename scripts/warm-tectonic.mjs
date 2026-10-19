#!/usr/bin/env node
// `npm run warm:tectonic` (ARCH §2.1, §6.8, §9.1; owner WP5): fills tectonic's cache so that the
// worker, which runs tectonic in the sandbox without network and with `--only-cached`, can compile.
//
// Every fixtures/tex/* project is copied to a temporary directory and compiled once OUTSIDE the
// sandbox, with network (first run ≈ 6 minutes, 42–47 MB). A second pass then compiles each one again
// INSIDE the worker's sandbox, with the exact command line the worker runs (`labtex-worker
// tectonic-argv`: bwrap, the read-only cache, no network, `--only-cached --untrusted`), and reports any
// file the cache still lacks. The second pass deliberately does not run tectonic on the host: there it
// has network and the host's certificates, so it passes where the worker fails, and it refreshes the
// cache's weekly bundle-check timestamp on the way, which hides such a failure for another week.
//
//   node scripts/warm-tectonic.mjs [--bin <tectonic>] [--cache-dir <dir>] [--worker <exe>] [--check] [fixture …]
//
//   --bin        tectonic binary (default: /usr/bin/tectonic if present, else `tectonic` on PATH)
//   --cache-dir  cache to fill, passed as TECTONIC_CACHE_DIR (default: ~/.cache/tectonic, which is
//                tectonic's own and what worker.dev.json's tectonic.cacheDir points at)
//   --worker     the labtex-worker executable for the second pass (default: $LABTEX_WORKER_BIN, else the
//                newer of target/{release,debug}/labtex-worker; build it with `cargo build -p labtex-worker`)
//   --check      skip the networked pass; only verify the cache, in the sandbox
//   fixture …    only these fixtures (directory names under fixtures/tex)
//
// Zero dependencies. Exit code 0 when every fixture compiles from the cache alone, 1 otherwise.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'fixtures', 'tex');

/**
 * Fixtures tectonic is expected to fail on, where only a missing file counts as a failure: `error` has a
 * TeX error on purpose; `eps` needs PostScript support, which tectonic lacks (EPS is TeX Live only, §9.7).
 */
const EXPECTED_FAILURES = new Set(['error', 'eps']);

function parseArgs(argv) {
  const opts = { bin: null, cacheDir: null, worker: null, check: false, only: [] };
  const value = i => {
    if (argv[i] === undefined) {
      console.error(`warm-tectonic: ${argv[i - 1]} needs a value`);
      process.exit(2);
    }
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bin') opts.bin = value(++i);
    else if (a === '--cache-dir') opts.cacheDir = resolve(value(++i));
    else if (a === '--worker') opts.worker = resolve(value(++i));
    else if (a === '--check') opts.check = true;
    else if (a === '-h' || a === '--help') {
      console.log('usage: node scripts/warm-tectonic.mjs [--bin <tectonic>] [--cache-dir <dir>] [--worker <exe>] [--check] [fixture …]');
      process.exit(0);
    } else if (a.startsWith('-')) {
      console.error(`warm-tectonic: unknown option ${a}`);
      process.exit(2);
    } else opts.only.push(a);
  }
  // The sandbox binds the binary by path, so a bare name is looked up on PATH here.
  opts.bin = onPath(opts.bin ?? (existsSync('/usr/bin/tectonic') ? '/usr/bin/tectonic' : 'tectonic'));
  // Both passes use the same cache: the one the worker reads (worker.dev.json: ${HOME}/.cache/tectonic).
  opts.cacheDir ??= join(homedir(), '.cache', 'tectonic');
  return opts;
}

/** `name` itself if it has a slash, else its first match on PATH (or `name` unchanged). */
function onPath(name) {
  if (name.includes('/')) return resolve(name);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, name);
    if (dir && existsSync(candidate)) return isAbsolute(candidate) ? candidate : resolve(candidate);
  }
  return name;
}

/** The labtex-worker executable for the sandboxed pass, or null. */
function workerBinary(opts) {
  if (opts.worker) return opts.worker;
  if (process.env.LABTEX_WORKER_BIN) return resolve(process.env.LABTEX_WORKER_BIN);
  const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(ROOT, 'target');
  const built = ['release', 'debug']
    .map(profile => join(target, profile, 'labtex-worker'))
    .filter(p => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return built[0] ?? null;
}

function fixtures(only) {
  const all = readdirSync(FIXTURES)
    .filter(name => statSync(join(FIXTURES, name)).isDirectory() && existsSync(join(FIXTURES, name, 'main.tex')))
    .sort();
  if (only.length === 0) return all;
  for (const name of only) {
    if (!all.includes(name)) {
      console.error(`warm-tectonic: no fixture ${name} (have: ${all.join(', ')})`);
      process.exit(2);
    }
  }
  return only;
}

/**
 * Compiles fixtures/tex/<name>/main.tex in a throwaway copy; returns { status, output, log, pdf, ms }.
 * `worker` null: on the host, with network, filling the cache. Otherwise in the worker's sandbox, with
 * the argv `labtex-worker tectonic-argv` prints for this directory.
 */
function compile(opts, name, worker) {
  const work = mkdtempSync(join(tmpdir(), `labtex-warm-${name}-`));
  try {
    cpSync(join(FIXTURES, name), work, { recursive: true });
    let cmd;
    let args;
    let env = process.env;
    if (worker) {
      const printed = spawnSync(worker, ['tectonic-argv', '--work', work, '--bin', opts.bin, '--cache-dir', opts.cacheDir], { encoding: 'utf8' });
      if (printed.error || printed.status !== 0) {
        return { status: null, output: `labtex-worker tectonic-argv failed: ${printed.error?.message ?? printed.stderr}`, log: '', pdf: false, ms: 0 };
      }
      [cmd, ...args] = JSON.parse(printed.stdout);
    } else {
      // The worker's command line (§6.8, full stage) without --untrusted and --only-cached: we are
      // outside the sandbox, the fixtures are ours, and this pass is the one that downloads.
      cmd = opts.bin;
      args = ['-X', 'compile', 'main.tex', '--outdir', '.', '--synctex', '--keep-logs', '--keep-intermediates'];
      env = { ...process.env, TECTONIC_CACHE_DIR: opts.cacheDir };
    }
    const t = Date.now();
    const r = spawnSync(cmd, args, { cwd: work, env, encoding: 'utf8', timeout: 15 * 60_000 });
    const ms = Date.now() - t;
    // -Z continue-on-errors (sandboxed pass): tectonic exits 0 past TeX errors, so read the log too.
    const log = existsSync(join(work, 'main.log')) ? readFileSync(join(work, 'main.log'), 'utf8') : '';
    const pdf = existsSync(join(work, 'main.pdf'));
    if (r.error) return { status: null, output: String(r.error.message), log, pdf, ms };
    return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}`, log, pdf, ms };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Whether a sandboxed compile of `name` counts as working. */
function sandboxedOk(name, r) {
  if (EXPECTED_FAILURES.has(name)) return r.status !== null && !missingFile(`${r.output}\n${r.log}`);
  return r.status === 0 && r.pdf && !/^! /m.test(r.log);
}

/** tectonic panicked building its HTTPS client: no CA certificates where the sandbox looks. */
function lacksCaCertificates(output) {
  return output.includes('No CA certificates were loaded');
}

/** A file tectonic could not get (from the network, or from the cache with --only-cached). */
function missingFile(output) {
  return /LaTeX Error: File `[^']+' not found|not found in the bundle|failed to (?:download|fetch)|error sending request|dns error/i
    .test(output);
}

/** fontspec looks fonts up by family name through fontconfig: a host font problem, not a cache one. */
function missingSystemFont(output) {
  return /Package fontspec Error: The font "[^"]+" cannot be found/.test(output);
}

function report(name, r, ok) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name} (${(r.ms / 1000).toFixed(1)} s)`);
  if (ok) return;
  console.log(indent(tail(r.output)));
  const errors = (r.log ?? '').split('\n').filter(l => l.startsWith('! ')).slice(0, 3);
  if (errors.length) console.log(indent(errors.join('\n')));
  if (missingSystemFont(`${r.output}\n${r.log ?? ''}`)) {
    console.log('      hint: install that font for fontconfig (TeX Gyre: Debian fonts-texgyre, Arch tex-gyre-fonts);'
      + ' tectonic finds fonts by family name through fontconfig, not in its cache');
  }
  if (lacksCaCertificates(r.output)) {
    console.log('      hint: install the ca-certificates package; the sandbox binds /etc/ssl/certs and /etc/ca-certificates'
      + ' read-only, and tectonic needs them for its weekly bundle check even though that check then fails offline');
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const names = fixtures(opts.only);
  const version = spawnSync(opts.bin, ['--version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) {
    console.error(`warm-tectonic: cannot run ${opts.bin}: ${version.error?.message ?? version.stderr}`);
    process.exit(1);
  }
  console.log(`warm-tectonic: ${version.stdout.trim()}, cache ${opts.cacheDir}`);
  const worker = workerBinary(opts);

  if (!opts.check) {
    console.log('pass 1: compiling with network to fill the cache');
    for (const name of names) {
      const r = compile(opts, name, null);
      report(name, r, r.status === 0 || (EXPECTED_FAILURES.has(name) && !missingFile(r.output)));
    }
  }

  if (!worker) {
    console.error('warm-tectonic: pass 2 runs tectonic in the worker\'s sandbox and needs the labtex-worker executable:'
      + ' build it with `cargo build -p labtex-worker`, or pass --worker <path>');
    process.exit(1);
  }
  console.log(`pass 2: compiling in the worker's sandbox from the cache only (${worker} tectonic-argv)`);
  const incomplete = [];
  const fonts = [];
  for (const name of names) {
    const r = compile(opts, name, worker);
    const ok = sandboxedOk(name, r);
    report(name, r, ok);
    if (!ok) (missingSystemFont(`${r.output}\n${r.log}`) ? fonts : incomplete).push(name);
  }
  if (fonts.length) {
    console.error(`warm-tectonic: ${fonts.join(', ')} need fonts this host's fontconfig cannot find (see the hint above)`);
  }
  if (incomplete.length) {
    console.error(`warm-tectonic: the cache cannot compile ${incomplete.join(', ')}${opts.check ? '; run without --check (needs network)' : ''}`);
  }
  if (fonts.length || incomplete.length) process.exit(1);
  console.log(`warm-tectonic: all ${names.length} fixtures compile from the cache`);
}

function tail(text, lines = 12) {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

function indent(text) {
  return text.split('\n').map(l => `      ${l}`).join('\n');
}

main();
