// Garbage collection (ARCH §3.4 GC): every day at 04:00, and once five minutes after start.
//
//   1. projects soft-deleted more than 7 days ago are purged: compile.purge, history.purge, then in one
//      transaction their paper topic becomes an ordinary discussion (the chat stays) and the row goes,
//      taking files, doc_state, members, threads … with it (ON DELETE CASCADE); zip imports abandoned
//      half-way (still hidden after an hour, no paper topic) go the same way;
//   2. attachments never bound to a message for 24 h, and those of deleted messages (a soft delete clears
//      the body and the API stops serving them; without this their blobs stayed in blobs/ and in every
//      backup forever — also a file deleted because it was posted by mistake);
//   3. blobs no file and no attachment refers to, older than 24 h (BlobStore.gc);
//   4. expired sessions;
//   5. compiles rows beyond the latest 500 of each project.
// Every step is independent: one failing is logged and the others still run.

import { PROJECT_UNDELETE_DAYS } from '@labtex/shared';
import type { Deps } from '../contracts.ts';
import { log as rootLog } from '../log.ts';
import { isDbClosed } from '../collab/db-closed.ts';

const log = rootLog.child({ module: 'gc' });

const DAY_MS = 86_400_000;
const UNBOUND_ATTACHMENT_MS = DAY_MS;
const BLOB_MIN_AGE_MS = DAY_MS;
const COMPILES_KEPT = 500;
/** An import still hidden after this long was abandoned (an import takes seconds; a crash leaves it). */
const UNFINISHED_IMPORT_MS = 3_600_000;
const FIRST_RUN_DELAY_MS = 5 * 60_000;
const DAILY_AT_HOUR = 4;

export interface GcReport {
  projectsPurged: number;
  attachmentsRemoved: number;
  blobsRemoved: number;
  blobBytes: number;
  sessionsRemoved: number;
  compilesRemoved: number;
}


export async function runGc(deps: Deps, now = Date.now()): Promise<GcReport> {
  const report: GcReport = { projectsPurged: 0, attachmentsRemoved: 0, blobsRemoved: 0, blobBytes: 0, sessionsRemoved: 0, compilesRemoved: 0 };
  const step = async (what: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (err) {
      log.error(`gc step failed: ${what}`, { err });
    }
  };
  const { db } = deps;

  await step('projects', async () => {
    const cutoff = now - PROJECT_UNDELETE_DAYS * DAY_MS;
    // Also imports that never finished (core stopped half-way, import.ts): hidden like a deleted paper but
    // without a paper topic, which every revealed paper has. They never show up in a recycle bin.
    for (const { id, channel_id } of db.all<{ id: number; channel_id: number }>(
      `SELECT id, channel_id FROM projects p WHERE deleted_at IS NOT NULL AND (deleted_at < ? OR (deleted_at < ?
         AND NOT EXISTS (SELECT 1 FROM topics t WHERE t.project_id = p.id)))`, cutoff, now - UNFINISHED_IMPORT_MS)) {
      await deps.compile.purge(id);
      await deps.history.purge(id);
      db.tx(() => {
        // Both columns at once: topics CHECK ((kind = 'paper') = (project_id IS NOT NULL)).
        db.run(`UPDATE topics SET kind = 'discussion', project_id = NULL WHERE project_id = ?`, id);
        db.run(`DELETE FROM projects WHERE id = ?`, id);
      });
      deps.access.invalidate({ projectId: id, channelId: channel_id });
      report.projectsPurged++;
      log.info('project purged', { projectId: id });
    }
  });

  await step('attachments', () => {
    report.attachmentsRemoved = db.run(
      `DELETE FROM message_attachments WHERE message_id IS NULL AND created_at < ?`, now - UNBOUND_ATTACHMENT_MS).changes;
    // Their blobs go in the next step, under the same 24 h rule as any other unreferenced blob.
    report.attachmentsRemoved += db.run(
      `DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE deleted_at IS NOT NULL)`).changes;
  });

  await step('blobs', async () => {
    const referenced = new Set<string>([
      ...db.all<{ h: string }>(`SELECT DISTINCT blob_hash AS h FROM files WHERE blob_hash IS NOT NULL`).map(r => r.h),
      ...db.all<{ h: string }>(`SELECT DISTINCT blob_hash AS h FROM message_attachments`).map(r => r.h),
    ]);
    const r = await deps.blobs.gc(h => referenced.has(h) || isStillReferenced(deps, h), BLOB_MIN_AGE_MS);
    report.blobsRemoved = r.removed;
    report.blobBytes = r.bytes;
  });

  await step('sessions', () => {
    report.sessionsRemoved = db.run(`DELETE FROM sessions WHERE expires_at < ?`, now).changes;
  });

  await step('compiles', () => {
    report.compilesRemoved = db.run(
      `DELETE FROM compiles WHERE id IN (
         SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY id DESC) AS rn FROM compiles) WHERE rn > ?)`,
      COMPILES_KEPT).changes;
  });

  log.info('gc done', { ...report });
  return report;
}

/** A blob referenced after the snapshot above was taken (an upload committed while gc runs). */
function isStillReferenced(deps: Deps, hash: string): boolean {
  return deps.db.get(`SELECT 1 AS x FROM files WHERE blob_hash = ? UNION ALL SELECT 1 FROM message_attachments WHERE blob_hash = ? LIMIT 1`,
    hash, hash) !== undefined;
}

/** Milliseconds until the next local DAILY_AT_HOUR:00. */
export function msUntilDailyRun(now: Date): number {
  const next = new Date(now);
  next.setHours(DAILY_AT_HOUR, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** Starts the schedule; returns the function that stops it. Timers never keep the process alive. */
export function scheduleGc(deps: Deps): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const run = async () => {
    if (stopped || isDbClosed(deps.db)) return;
    try {
      await runGc(deps);
    } catch (err) {
      log.error('gc failed', { err });
    }
  };
  const daily = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void run().then(daily);
    }, msUntilDailyRun(new Date()));
    timer.unref();
  };
  const first = setTimeout(() => void run(), FIRST_RUN_DELAY_MS);
  first.unref();
  daily();
  return () => {
    stopped = true;
    clearTimeout(first);
    if (timer) clearTimeout(timer);
  };
}
