// SQL for comment_threads (ARCH §3.3) and the row → API mapping. The thread's messages live in the shared
// `messages` table and are read through MessageRepo; this file only knows the thread rows.

import type * as T from '@labtex/shared';
import type { Db } from '../contracts.ts';
import { encodeAnchorPosition } from './codec.ts';

export interface ThreadRow {
  id: number;
  project_id: number;
  file_id: number | null;
  anchor_from: Uint8Array;
  anchor_to: Uint8Array;
  quoted_text: string;
  line_hint: number;
  path_hint: string;
  detached_at: number | null;
  snapshot_sha: string | null;
  created_by: number;
  created_at: number;
  resolved_at: number | null;
  resolved_by: number | null;
  promoted_message_id: number | null;
  origin_message_id: number | null;
  last_message_at: number;
  message_count: number;
  /** The file's current path (renames included); null when the file is gone. */
  file_path: string | null;
}

const SELECT = `SELECT t.id, t.project_id, t.file_id, t.anchor_from, t.anchor_to, t.quoted_text, t.line_hint, t.path_hint,
  t.detached_at, t.snapshot_sha, t.created_by, t.created_at, t.resolved_at, t.resolved_by, t.promoted_message_id,
  t.origin_message_id, t.last_message_at, t.message_count, f.path AS file_path
  FROM comment_threads t LEFT JOIN files f ON f.id = t.file_id`;

export function getThreadRow(db: Db, id: number): ThreadRow | null {
  return db.get<ThreadRow>(`${SELECT} WHERE t.id = ?`, id) ?? null;
}

export type ThreadStatus = 'open' | 'resolved' | 'all';

/** Threads of a project, oldest first; `status` filters on resolution, `fileId` on the anchored file. */
export function listThreadRows(db: Db, projectId: number, q: { status: ThreadStatus; fileId?: number }): ThreadRow[] {
  // Every variant keeps the project_id prefix of comment_threads_project(project_id, resolved_at, file_id).
  const where = ['t.project_id = ?'];
  const params: number[] = [projectId];
  if (q.status === 'open') where.push('t.resolved_at IS NULL');
  else if (q.status === 'resolved') where.push('t.resolved_at IS NOT NULL');
  if (q.fileId !== undefined) {
    where.push('t.file_id = ?');
    params.push(q.fileId);
  }
  return db.all<ThreadRow>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY t.id`, ...params);
}

export interface NewThreadRow {
  projectId: number; fileId: number | null; from: Uint8Array; to: Uint8Array; quotedText: string; lineHint: number;
  pathHint: string; detachedAt: number | null; snapshotSha: string | null; createdBy: number; createdAt: number;
  originMessageId: number | null;
}

export function insertThreadRow(db: Db, t: NewThreadRow): number {
  return db.run(
    `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, detached_at,
                                 snapshot_sha, created_by, created_at, origin_message_id, last_message_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    t.projectId, t.fileId, t.from, t.to, t.quotedText, Math.max(1, t.lineHint), t.pathHint, t.detachedAt, t.snapshotSha,
    t.createdBy, t.createdAt, t.originMessageId, t.createdAt,
  ).lastInsertRowid;
}

/** The API view of a row, without messages (the shape of the thread.upsert event). */
export function threadView(r: ThreadRow): Omit<T.CommentThread, 'messages'> {
  return {
    id: r.id,
    projectId: r.project_id,
    fileId: r.file_id,
    from: encodeAnchorPosition(r.anchor_from),
    to: encodeAnchorPosition(r.anchor_to),
    quotedText: r.quoted_text,
    lineHint: r.line_hint,
    pathHint: r.file_path ?? r.path_hint,
    // A thread whose file is gone is detached even before the sweep has stamped it (§8.7).
    detachedAt: r.detached_at ?? (r.file_id === null ? r.created_at : null),
    snapshotSha: r.snapshot_sha,
    createdBy: r.created_by,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    promotedMessageId: r.promoted_message_id,
    originMessageId: r.origin_message_id,
  };
}
