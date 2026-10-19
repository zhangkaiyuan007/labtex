// GET /healthz (ARCH §4.4 #87): public; { ok, worker: 'up' | 'down', version }, plus `storage` when core
// cannot write.
// ok reflects core itself: the database answers, and core can still write — the filesystem of dataDir has more
// than HEALTH_MIN_FREE_BYTES free, and no statement failed with SQLITE_FULL / SQLITE_IOERR in the last
// HEALTH_STORAGE_FAILURE_MS. A full disk used to leave /healthz at 200 while every login, message, upload,
// snapshot and compile failed (storage: 'low_disk' | 'write_failed', 503). The worker state comes from the compile
// service's queue view and is informational — core stays healthy (200) while the worker is down.

import { statfsSync } from 'node:fs';
import type { Deps } from '../contracts.ts';
import { VERSION } from '../config/version.ts';
import { SqliteDb } from '../db/db.ts';
import { log } from '../log.ts';
import type { App } from './app.ts';

const WORKER_PROBE_TIMEOUT_MS = 1000;
/** Below this much free space under dataDir, SQLite, git and the blob store are about to fail. */
export const HEALTH_MIN_FREE_BYTES = 64 * 1024 * 1024;
/** A storage failure of the database counts this long. */
export const HEALTH_STORAGE_FAILURE_MS = 60_000;

export type StorageProblem = 'low_disk' | 'write_failed';

export function mountHealth(app: App, deps: Deps, statfs: (path: string) => { bavail: number; bsize: number } = statfsSync): void {
  app.get('/healthz', async c => {
    let ok = true;
    try {
      deps.db.get('SELECT 1 AS x');
    } catch (err) {
      ok = false;
      log.error('healthz: database check failed', { err });
    }
    const storage = storageProblem(deps, statfs, Date.now());
    if (storage) ok = false;
    const worker = await workerState(deps);
    return c.json({ ok, worker, version: VERSION, ...(storage ? { storage } : {}) }, ok ? 200 : 503, { 'Cache-Control': 'no-store' });
  });
}

export function storageProblem(deps: Pick<Deps, 'db' | 'config'>, statfs: (path: string) => { bavail: number; bsize: number }, now: number): StorageProblem | null {
  try {
    const s = statfs(deps.config.dataDir);
    if (Number(s.bavail) * Number(s.bsize) < HEALTH_MIN_FREE_BYTES) return 'low_disk';
  } catch {
    // dataDir unreadable: the database check above reports what matters.
  }
  const failedAt = deps.db instanceof SqliteDb ? deps.db.storageFailureAt : null;
  if (failedAt !== null && now - failedAt < HEALTH_STORAGE_FAILURE_MS) return 'write_failed';
  return null;
}

async function workerState(deps: Deps): Promise<'up' | 'down'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const view = await Promise.race([
      deps.compile.queueView(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), WORKER_PROBE_TIMEOUT_MS);
      }),
    ]);
    return view.worker ? 'up' : 'down';
  } catch {
    // Not implemented yet, compile service failing, or too slow: report the worker as down.
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}
