// The composition root as a real process (§11 WP0 acceptance): `node packages/server/src/main.ts --config …`
// with the fake runner starts, answers /healthz, and stops cleanly on SIGTERM.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { openDb } from './db/db.ts';
import { migrate } from './db/migrate.ts';
import { FakeCollabAdmin, FakeCompile, FakeHistory } from './testing/fakes.ts';
import { startTestServer } from './testing/server.ts';

const MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));

test('main.ts boots from a config file, serves /healthz, and exits 0 on SIGTERM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'labtex-main-'));
  try {
    const config = join(dir, 'core.json');
    writeFileSync(config, JSON.stringify({
      listen: { host: '127.0.0.1', port: 0 }, publicUrl: 'http://localhost', dataDir: './data', webDist: null,
      cookieSecure: false, worker: { runner: 'fake' },
    }));
    const child = spawn(process.execPath, [MAIN, '--config', config], {
      env: { ...process.env, LABTEX_LOG_LEVEL: 'info' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stderr.on('data', (b: Buffer) => (out += b.toString()));
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no listening line: ${out}`)), 10_000);
      child.stdout.on('data', (b: Buffer) => {
        out += b.toString();
        const m = /"msg":"labtex core listening","url":"([^"]+)"/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child.once('exit', code => reject(new Error(`exited ${code}: ${out}`)));
    });

    const res = await fetch(`${url}/healthz`);
    expect(res.status).toBe(200);
    // runner 'fake': the in-process FakeWorker is up from the start (WP4).
    expect(await res.json()).toEqual({ ok: true, worker: 'up', version: expect.any(String) });
    // umask 0077 and the explicit modes (§3.1).
    expect(statSync(join(dir, 'data')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'data', 'labtex.db')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'data', 'blobs')).mode & 0o7777).toBe(0o2750);

    const exit = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    child.kill('SIGTERM');
    expect(await exit).toBe(0);
    expect(out).toContain('"msg":"shutting down"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a bad config is refused with the field named and exit code 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'labtex-main-'));
  try {
    const config = join(dir, 'core.json');
    writeFileSync(config, JSON.stringify({ listen: { host: '127.0.0.1', port: 'x' } }));
    const child = spawn(process.execPath, [MAIN, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const code = await new Promise<number | null>(resolve => child.once('exit', c => resolve(c)));
    expect(code).toBe(2);
    expect(err).toContain('listen.port');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a database migrated by a newer labtex stops startup, unless LABTEX_ALLOW_NEWER_SCHEMA=1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'labtex-main-'));
  try {
    mkdirSync(join(dir, 'data'), { mode: 0o700 });
    const db = openDb(join(dir, 'data', 'labtex.db'));
    migrate(db);
    db.run(`INSERT INTO schema_migrations(name, sha256, applied_at) VALUES ('9900-from-the-future.sql', 'x', 0)`);
    db.close();
    const config = join(dir, 'core.json');
    writeFileSync(config, JSON.stringify({
      listen: { host: '127.0.0.1', port: 0 }, publicUrl: 'http://localhost', dataDir: './data', webDist: null,
      cookieSecure: false, worker: { runner: 'fake' },
    }));
    const run = (env: NodeJS.ProcessEnv) => {
      const child = spawn(process.execPath, [MAIN, '--config', config], {
        env: { ...process.env, LABTEX_LOG_LEVEL: 'info', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (out += b.toString()));
      return { child, out: () => out };
    };

    const refused = run({ LABTEX_ALLOW_NEWER_SCHEMA: '' });
    const code = await new Promise<number | null>(resolve => refused.child.once('exit', c => resolve(c)));
    expect(code).toBe(1);
    expect(refused.out()).toContain('9900-from-the-future.sql');
    expect(refused.out()).toContain('附录 B.1');
    expect(refused.out()).toContain('LABTEX_ALLOW_NEWER_SCHEMA=1');
    expect(refused.out()).not.toContain('labtex core listening');

    const allowed = run({ LABTEX_ALLOW_NEWER_SCHEMA: '1' });
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no listening line: ${allowed.out()}`)), 10_000);
      allowed.child.stdout.on('data', () => {
        const m = /"msg":"labtex core listening","url":"([^"]+)"/.exec(allowed.out());
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      allowed.child.once('exit', c => reject(new Error(`exited ${c}: ${allowed.out()}`)));
    });
    expect(allowed.out()).toContain('starting on a database migrated by a newer labtex');
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    const exit = new Promise<number | null>(resolve => allowed.child.once('exit', c => resolve(c)));
    allowed.child.kill('SIGTERM');
    expect(await exit).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('graceful close follows the SIGTERM order: no new compile jobs first, the database last', async () => {
  const order: string[] = [];
  const compile = new FakeCompile();
  const history = new FakeHistory();
  const collabAdmin = new FakeCollabAdmin();
  const s = await startTestServer({ overrides: { compile, history } });
  // Record each step where close() calls it (it reads deps at close time).
  const record = <O extends object>(name: string, obj: O, key: keyof O & string) => {
    const orig = (obj[key] as (...a: unknown[]) => unknown).bind(obj);
    (obj as Record<string, unknown>)[key] = (...a: unknown[]) => {
      order.push(name);
      return orig(...a);
    };
  };
  s.deps.collab = collabAdmin;
  record('server.close', s.core.server, 'close');
  record('compile', compile, 'shutdown');
  record('hub', s.core.hub, 'close');
  record('collab', collabAdmin, 'shutdown');
  record('history', history, 'shutdown');
  record('closeAllConnections', s.core.server, 'closeAllConnections');
  record('db', s.core.db, 'close');
  await s.close();
  expect(order).toEqual(['server.close', 'compile', 'hub', 'collab', 'history', 'closeAllConnections', 'db']);
  expect(collabAdmin.shutdowns).toBe(1);
});
