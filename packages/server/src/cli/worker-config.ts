// The worker's startup config (`/etc/labtex/worker.json`, ARCH §10.4), as `labtex doctor` reads it.
//
// LOCAL TYPE (docs/wp/WP10.md): the authoritative parser is the worker's serde struct (crates/labtex-worker,
// `deny_unknown_fields`); this zod mirror only exists so doctor can find workRoot, blobsDir, buildsDir and the
// secret, and so tests can check deploy/worker.example.json without a Rust build. It accepts exactly the §10.4
// keys with the same types. Path strings expand ${VAR} like the worker does; relative paths are resolved
// against the file's directory (the worker resolves them against its working directory, which is the same
// directory in development and unused in production, where every path is absolute).

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { CliError } from './args.ts';

const path = z.string().min(1);

export const WorkerConfigSchema = z.strictObject({
  workerId: z.string().min(1),
  listen: z.string().regex(/^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):\d{1,5}$/, 'host:port, e.g. "127.0.0.1:3101"'),
  secretFile: path,
  blobsDir: path.optional(),
  buildsDir: path.optional(),
  workRoot: path.optional(),
  cacheRoot: path.optional(),
  engine: z.enum(['texlive', 'tectonic', 'fake']),
  sandbox: z.enum(['bwrap', 'none']).optional(),
  limiter: z.enum(['auto', 'cgroup', 'systemd-run', 'rlimit']).optional(),
  slots: z.int().min(0).max(0xffff_ffff).optional(),
  maxWarmProjects: z.int().min(0).max(0xffff_ffff).optional(),
  maxProjectWorkMb: z.int().min(0).optional(),
  fmtCacheMaxMb: z.int().min(0).optional(),
  tz: z.string().min(1).optional(),
  texlive: z.strictObject({
    root: path.optional(), bin: path.optional(), latexmkrc: path.optional(), texmfVarSeed: path.optional(),
    engineImpl: z.string().min(1).optional(),
  }).optional(),
  tectonic: z.strictObject({ bin: path.optional(), cacheDir: path.optional() }).optional(),
});

export type WorkerConfig = z.output<typeof WorkerConfigSchema>;

/** `${VAR}` expansion; an unset variable is an error, as in the worker. */
export function expandVars(s: string, env: Readonly<Record<string, string | undefined>>): string {
  return s.replace(/\$\{([^}]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined) throw new CliError(`environment variable ${name} (used in ${JSON.stringify(s)}) is not set`);
    return v;
  });
}

/**
 * What the worker uses for a path the file leaves out (crates/labtex-worker/src/config.rs, `resolve()`): doctor
 * must compare those, not skip them, or a worker.json without blobsDir next to a non-default dataDir passes.
 */
export const WORKER_PATH_DEFAULTS = {
  blobsDir: '/var/lib/labtex/blobs',
  buildsDir: '/var/lib/labtex/builds',
  workRoot: '/var/lib/labtex-work',
  cacheRoot: '/var/cache/labtex-worker',
} as const;

export interface LoadedWorkerConfig {
  file: string;
  config: WorkerConfig;
  /** Absolute, expanded paths of the directories and files doctor looks at, the worker's defaults filled in. */
  paths: { secretFile: string; blobsDir: string; buildsDir: string; workRoot: string; cacheRoot: string };
}

export function parseWorkerConfig(raw: unknown, file: string, env: Readonly<Record<string, string | undefined>>): LoadedWorkerConfig {
  const r = WorkerConfigSchema.safeParse(raw);
  if (!r.success) {
    const lines = r.error.issues.map(i => `  ${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`);
    throw new CliError(`invalid worker config ${file}:\n${lines.join('\n')}`);
  }
  const c = r.data;
  const abs = (p: string) => {
    const x = expandVars(p, env);
    return isAbsolute(x) ? x : resolve(dirname(file), x);
  };
  const opt = (key: keyof typeof WORKER_PATH_DEFAULTS) => abs(c[key] ?? WORKER_PATH_DEFAULTS[key]);
  return {
    file,
    config: c,
    paths: {
      secretFile: abs(c.secretFile), blobsDir: opt('blobsDir'), buildsDir: opt('buildsDir'),
      workRoot: opt('workRoot'), cacheRoot: opt('cacheRoot'),
    },
  };
}

export function loadWorkerConfig(file: string, env: Readonly<Record<string, string | undefined>>): LoadedWorkerConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new CliError(`cannot read worker config ${file}: ${(err as Error).message}`);
  }
  return parseWorkerConfig(raw, file, env);
}
