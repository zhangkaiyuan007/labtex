// Playwright global setup (ARCH §9.6, §10.6).
//
// Runs after the webServer (e2e/harness/server.mjs) answers /healthz, so core has already created and migrated
// the database. It then:
//   1. creates alice (admin), bob, carol (members) and a guest with the operations CLI —
//      `labtex user:create … --password-stdin --json`, the same command an administrator runs — so the seed
//      path exercises the CLI and works while the auth module is still a stub;
//   2. inserts one session per user straight into SQLite (the row Sessions.create writes) and writes a Playwright
//      storageState per user (the session cookie) and seed.json with their ids. Specs that test the login form
//      log in with SEED_PASSWORD instead;
//   3. checks the shortened auto-compile timings (§9.6). server.mjs stored them in the database before core
//      started, so they are in effect already; once WP1 serves PATCH /api/admin/settings, the same values are
//      sent through it as a check of that route (a wrong answer fails the run). Before WP1 a notice is printed.

import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CSRF_HEADER, SESSION_COOKIE, SESSION_MAX_AGE_S } from '@labtex/shared';
import { openDb } from '../../packages/server/src/db/db.ts';
import { insertSession } from '../../packages/server/src/testing/factories.ts';
import {
  BASE_URL, CLI, E2E_HOST, E2E_PATHS, E2E_SETTINGS, REPO_ROOT, SEED_PASSWORD, SEED_USERS, storageStatePath,
  type SeedName, type SeededUser, type SeedSpec,
} from './env.ts';

/** The subset of Playwright's storageState format we write: one session cookie, no origin storage. */
interface StorageState {
  cookies: Array<{
    name: string; value: string; domain: string; path: string; expires: number;
    httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None';
  }>;
  origins: [];
}

/** `labtex user:create` for one seed user; returns the new id. */
function createWithCli(spec: SeedSpec): number {
  const role = spec.siteRole === 'admin' ? ['--admin'] : spec.siteRole === 'guest' ? ['--guest'] : [];
  const env = { ...process.env };
  for (const key of ['LABTEX_CONFIG', 'LABTEX_DATA_DIR']) delete env[key];
  const r = spawnSync(process.execPath, [
    CLI, 'user:create', '--data-dir', E2E_PATHS.data, '--username', spec.username, '--display-name', spec.displayName,
    ...role, '--color', String(spec.colorIndex), '--password-stdin', '--json',
  ], { cwd: REPO_ROOT, env, input: `${SEED_PASSWORD}\n`, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`e2e global setup: labtex user:create ${spec.username} exited ${r.status}: ${r.stderr || r.stdout}`);
  }
  return (JSON.parse(r.stdout) as { id: number }).id;
}

interface Seeded {
  user: SeededUser;
  token: string;
  expiresAt: number;
}

function seed(): Record<SeedName, Seeded> {
  const dbFile = join(E2E_PATHS.data, 'labtex.db');
  // A missing database means core is not the one we configured (the CLI would refuse to create one elsewhere).
  if (!existsSync(dbFile)) throw new Error(`e2e global setup: ${dbFile} does not exist; did server.mjs start core?`);
  const ids = {} as Record<SeedName, number>;
  for (const name of Object.keys(SEED_USERS) as SeedName[]) ids[name] = createWithCli(SEED_USERS[name]);

  const db = openDb(dbFile);
  try {
    return db.tx(() => {
      const out = {} as Record<SeedName, Seeded>;
      for (const name of Object.keys(SEED_USERS) as SeedName[]) {
        const now = Date.now();
        const expiresAt = now + SESSION_MAX_AGE_S * 1000;
        const { token } = insertSession(db, ids[name], { now, expiresAt, userAgent: 'labtex-e2e' });
        out[name] = {
          user: { ...SEED_USERS[name], id: ids[name], password: SEED_PASSWORD, storageState: storageStatePath(name) },
          token,
          expiresAt,
        };
      }
      return out;
    });
  } finally {
    db.close();
  }
}

function storageState(token: string, expiresAt: number): StorageState {
  return {
    // Matches the cookie core sets on login (§4.2) for a plain-http deployment (cookieSecure = false).
    cookies: [{
      name: SESSION_COOKIE, value: token, domain: E2E_HOST, path: '/', expires: Math.floor(expiresAt / 1000),
      httpOnly: true, secure: false, sameSite: 'Lax',
    }],
    origins: [],
  };
}

/**
 * PATCH /api/admin/settings as `token`'s user, as a check: the timings are already in effect (server.mjs), so the
 * response must carry them. Only a route that does not exist yet (404) or a stub throwing NotImplementedError
 * (500 "这个功能还没有实现", http/errors.ts) is tolerated.
 */
async function checkE2eSettings(token: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/api/admin/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${token}`, [CSRF_HEADER]: '1' },
    body: JSON.stringify(E2E_SETTINGS),
  });
  const body = await res.text();
  const stub = res.status === 500 && body.includes('这个功能还没有实现');
  if (res.status === 404 || stub) {
    console.warn(`e2e global setup: PATCH /api/admin/settings → ${res.status} (WP1 not there yet); timings were seeded at startup`);
    return;
  }
  if (!res.ok) throw new Error(`e2e global setup: PATCH /api/admin/settings → ${res.status}: ${body}`);
  const compile = (JSON.parse(body) as { settings?: { compile?: Record<string, unknown> } }).settings?.compile ?? {};
  for (const [key, value] of Object.entries(E2E_SETTINGS.compile)) {
    if (compile[key] !== value) {
      throw new Error(`e2e global setup: PATCH /api/admin/settings answered compile.${key} = ${String(compile[key])}, expected ${value}`);
    }
  }
}

export default async function globalSetup(): Promise<void> {
  const seeded = seed();
  const users = {} as Record<SeedName, SeededUser>;
  for (const [name, s] of Object.entries(seeded) as Array<[SeedName, Seeded]>) {
    writeFileSync(storageStatePath(name), `${JSON.stringify(storageState(s.token, s.expiresAt), null, 2)}\n`, { mode: 0o600 });
    users[name] = s.user;
  }
  writeFileSync(E2E_PATHS.seed, `${JSON.stringify(users, null, 2)}\n`);
  await checkE2eSettings(seeded.alice.token);
}
