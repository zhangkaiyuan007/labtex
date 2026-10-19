// Startup configuration of core (ARCH §10.4): a JSON file, read once; changing it needs a restart.
// Admin-tunable values live in the `settings` table instead (SettingsStore, settings.ts).
//
// Resolution:
//   file:  --config <path>  >  $LABTEX_CONFIG  >  /etc/labtex/core.json
//   env:   LABTEX_PORT → listen.port, LABTEX_DATA_DIR → dataDir, LABTEX_WORKER_URL → worker.url
// Relative paths inside the file are resolved against the file's directory (so labtex.dev.json's
// "./.data" means <repo>/.data wherever core is started from); relative paths from the environment are
// resolved against the working directory. Unknown keys are rejected so a typo names its field.
//
// WP0.5 addition — "http" (optional; every key has a default):
//   trustedProxies  IPs or CIDRs of the reverse proxies / tunnel endpoints in front of core (Caddy, cloudflared,
//                   frpc, …). Only when the socket peer is one of them is X-Forwarded-For believed: the client
//                   is its right-most hop that is not itself a trusted proxy (http/client-ip.ts). Default
//                   ["127.0.0.1", "::1"] (a proxy on the same host). Put a CDN's published ranges here when it
//                   connects to core directly. [] = never trust X-Forwarded-For.
//   maxBodyBytes    largest request body core reads, in bytes, counted as it streams (chunked uploads
//                   included); default 100 MiB, the request limit of Cloudflare's free plan. Per-route caps
//                   (route(): JSON maxTextFileMb + 1 MiB, multipart maxUploadMb + 1 MiB) apply below it.

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

export const DEFAULT_CONFIG_PATH = '/etc/labtex/core.json';

/** An http(s) origin, e.g. 'http://localhost:5173' (no path, no trailing slash). */
const origin = z.string().refine(v => {
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === v;
  } catch {
    return false;
  }
}, '必须是 http(s) 来源，例如 "http://localhost:5173"（不带路径和结尾的 /）');

const httpUrl = z.string().refine(v => {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}, '必须是 http(s) URL');

export const DEFAULT_TRUSTED_PROXIES: readonly string[] = ['127.0.0.1', '::1'];
export const DEFAULT_MAX_BODY_BYTES = 100 * 1024 * 1024;

/** '10.0.0.1', '::1', '10.0.0.0/8', '2001:db8::/32' (no zone ids, no ports). */
export function isIpOrCidr(v: string): boolean {
  const slash = v.indexOf('/');
  if (slash === -1) return isIP(v) !== 0;
  const family = isIP(v.slice(0, slash));
  const bits = v.slice(slash + 1);
  if (family === 0 || !/^\d{1,3}$/.test(bits)) return false;
  return Number(bits) <= (family === 4 ? 32 : 128);
}

const HttpConfigSchema = z.strictObject({
  trustedProxies: z
    .array(z.string().refine(isIpOrCidr, '必须是 IP 地址或 CIDR，例如 "127.0.0.1"、"10.0.0.0/8"、"::1"'))
    .default([...DEFAULT_TRUSTED_PROXIES]),
  maxBodyBytes: z.int().min(1024).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_BODY_BYTES),
});

export const BootConfigSchema = z.strictObject({
  listen: z.strictObject({
    host: z.string().min(1),
    port: z.int().min(0).max(65_535),               // 0 = any free port (tests)
  }),
  publicUrl: httpUrl,                                // the browser-facing URL; its origin is the only allowed Origin
  devOrigins: z.array(origin).default([]),           // extra allowed Origins in development (Vite)
  dataDir: z.string().min(1),
  webDist: z.string().min(1).nullable().default(null), // Vite build output; null = do not serve the SPA
  cookieSecure: z.boolean(),
  worker: z
    .strictObject({
      runner: z.enum(['http', 'fake']),              // http = Rust labtex-worker; fake = in-process FakeWorker
      url: httpUrl.default('http://127.0.0.1:3101'),
      secretFile: z.string().min(1).nullable().default(null),
    })
    .refine(w => w.runner !== 'http' || w.secretFile !== null, {
      message: 'runner 为 "http" 时必须配置 secretFile',
      path: ['secretFile'],
    }),
  http: HttpConfigSchema.prefault({}),               // WP0.5 addition (see the header)
});

export type BootConfig = z.output<typeof BootConfigSchema>;

/** A config file that cannot be read or does not validate; the message names every bad field. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Validates an already parsed config object; relative paths are resolved against `baseDir`. */
export function parseBootConfig(raw: unknown, baseDir: string): BootConfig {
  const r = BootConfigSchema.safeParse(raw);
  if (!r.success) {
    const lines = r.error.issues.map(i => `  ${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`);
    throw new ConfigError(`invalid core config:\n${lines.join('\n')}`);
  }
  const c = r.data;
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p));
  return {
    ...c,
    dataDir: abs(c.dataDir),
    webDist: c.webDist === null ? null : abs(c.webDist),
    worker: { ...c.worker, secretFile: c.worker.secretFile === null ? null : abs(c.worker.secretFile) },
  };
}

export interface LoadOptions {
  argv?: readonly string[];                          // process.argv.slice(2)
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
}

/** Reads, overrides and validates the startup config (see the header for the precedence rules). */
export function loadBootConfig(opts: LoadOptions = {}): BootConfig {
  const argv = opts.argv ?? process.argv.slice(2);
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();

  let path = env.LABTEX_CONFIG || DEFAULT_CONFIG_PATH;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--config') {
      const v = argv[++i];
      if (v === undefined) throw new ConfigError('--config needs a path');
      path = v;
    } else if (a.startsWith('--config=')) {
      path = a.slice('--config='.length);
    }
  }
  path = resolve(cwd, path);

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`cannot read core config ${path}: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`core config ${path} must be a JSON object`);
  }

  const config = parseBootConfig(applyEnvOverrides(raw as Record<string, unknown>, env), dirname(path));
  // Environment paths are relative to where the process was started, not to the config file.
  if (env.LABTEX_DATA_DIR) config.dataDir = resolve(cwd, env.LABTEX_DATA_DIR);
  return config;
}

function applyEnvOverrides(raw: Record<string, unknown>, env: Readonly<Record<string, string | undefined>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if (env.LABTEX_PORT) {
    const port = Number(env.LABTEX_PORT);
    if (!Number.isInteger(port)) throw new ConfigError(`LABTEX_PORT must be an integer, got ${JSON.stringify(env.LABTEX_PORT)}`);
    out.listen = { ...(asObject(raw.listen)), port };
  }
  if (env.LABTEX_DATA_DIR) out.dataDir = env.LABTEX_DATA_DIR;
  if (env.LABTEX_WORKER_URL) out.worker = { ...(asObject(raw.worker)), url: env.LABTEX_WORKER_URL };
  return out;
}

function asObject(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Reads the worker's Bearer secret (§6.6); null for the fake runner. */
export function readWorkerSecret(config: BootConfig): string | null {
  if (config.worker.secretFile === null) return null;
  const secret = readFileSync(config.worker.secretFile, 'utf8').trim();
  if (!secret) throw new ConfigError(`worker secret file ${config.worker.secretFile} is empty`);
  return secret;
}

/** The single Origin browsers use for this deployment (publicUrl's origin). */
export function publicOrigin(config: BootConfig): string {
  return new URL(config.publicUrl).origin;
}
