// /healthz and a full disk (final review 2026-10-19, server #10): core must stop reporting itself healthy when
// it cannot write — low free space under dataDir, or a database statement that just failed with SQLITE_FULL.

import { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import type { Deps } from '../contracts.ts';
import { openDb } from '../db/db.ts';
import type { App } from './app.ts';
import { HEALTH_MIN_FREE_BYTES, HEALTH_STORAGE_FAILURE_MS, mountHealth, storageProblem } from './health.ts';

const MIB = 1024 * 1024;
const roomy = () => ({ bavail: 1000, bsize: MIB });

/** A real SQLITE_FULL: the database may not grow past its current size. */
function fullDb() {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE t(x BLOB)');
  const pages = db.get<{ page_count: number }>('PRAGMA page_count')!.page_count;
  db.exec(`PRAGMA max_page_count = ${pages + 2}`);
  let err: unknown = null;
  try {
    for (let i = 0; i < 100; i++) db.run('INSERT INTO t(x) VALUES (?)', new Uint8Array(8192));
  } catch (e) {
    err = e;
  }
  expect((err as { errcode?: number } | null)?.errcode).toBe(13);
  return db;
}

describe('storageProblem', () => {
  test('low free space under dataDir; a recent SQLITE_FULL; otherwise nothing', () => {
    const config = { dataDir: '/data' } as Deps['config'];
    const ok = openDb(':memory:');
    expect(storageProblem({ db: ok, config }, roomy, Date.now())).toBeNull();
    expect(storageProblem({ db: ok, config }, () => ({ bavail: HEALTH_MIN_FREE_BYTES / 4096 - 1, bsize: 4096 }), Date.now())).toBe('low_disk');
    expect(storageProblem({ db: ok, config }, () => { throw new Error('ENOENT'); }, Date.now())).toBeNull();
    const db = fullDb();
    expect(db.storageFailureAt).not.toBeNull();
    expect(storageProblem({ db, config }, roomy, Date.now())).toBe('write_failed');
    expect(storageProblem({ db, config }, roomy, db.storageFailureAt! + HEALTH_STORAGE_FAILURE_MS + 1)).toBeNull();
  });

  test('GET /healthz answers 503 with the problem, 200 without', async () => {
    const compile = { queueView: async () => ({ worker: { slots: 1 } }) };
    const app = (db: ReturnType<typeof openDb>, free: number) => {
      const a = new Hono() as unknown as App;
      mountHealth(a, { db, config: { dataDir: '/data' }, compile } as unknown as Deps, () => ({ bavail: free, bsize: 1 }));
      return a;
    };
    const healthy = await app(openDb(':memory:'), 10 * HEALTH_MIN_FREE_BYTES).request('/healthz');
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ ok: true, worker: 'up', version: expect.any(String) });
    const low = await app(openDb(':memory:'), 1).request('/healthz');
    expect(low.status).toBe(503);
    expect(await low.json()).toMatchObject({ ok: false, storage: 'low_disk' });
    const failing = await app(fullDb(), 10 * HEALTH_MIN_FREE_BYTES).request('/healthz');
    expect(failing.status).toBe(503);
    expect(await failing.json()).toMatchObject({ ok: false, storage: 'write_failed' });
  });
});
