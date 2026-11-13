// SQLite side of the history module (ARCH §3.3): history_commits is the index of every snapshot (list,
// authors, labels), history_state the per-project head, tree and dirty bookkeeping. git holds content.

import type { CommitView, SnapshotTrigger } from '@labtex/shared';
import type { Db } from '../contracts.ts';

export interface CommitRow {
  project_id: number; sha: string; parent_sha: string | null; author_id: number | null; coauthor_ids: string;
  trigger: SnapshotTrigger; label: string | null; message: string; sections: string; files_changed: number;
  additions: number; deletions: number; created_at: number;
  /** 1 = holds edits an MCP client made (0601). */
  via_agent: number;
}

export interface StateRow {
  project_id: number; head_sha: string | null; tree_files: string; dirty_since: number | null;
  last_change_at: number | null; dirty_authors: string; dirty_agent: number;
}

/** Page size of GET …/history when the client gives none, and the most it may ask for (§7.5). */
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 100;

function jsonArray<T>(s: string): T[] {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

export function commitView(r: CommitRow): CommitView {
  return {
    sha: r.sha, parentSha: r.parent_sha, authorId: r.author_id, coauthorIds: jsonArray<number>(r.coauthor_ids), trigger: r.trigger,
    label: r.label, message: r.message, filesChanged: r.files_changed, additions: r.additions, deletions: r.deletions,
    createdAt: r.created_at, sections: jsonArray<string>(r.sections), viaAgent: r.via_agent === 1,
  };
}

/** `{path: gitSha}` of the head tree; tolerant of a damaged value (treated as empty → everything re-added). */
export function parseTree(s: string | undefined): Record<string, string> {
  if (!s) return {};
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** `{userId: weight}` → Map. */
export function parseAuthors(s: string | undefined): Map<number, number> {
  const m = new Map<number, number>();
  if (!s) return m;
  try {
    const v: unknown = JSON.parse(s);
    if (v && typeof v === 'object') {
      for (const [k, w] of Object.entries(v as Record<string, unknown>)) {
        const id = Number(k);
        if (Number.isSafeInteger(id) && id > 0 && typeof w === 'number' && Number.isFinite(w) && w > 0) m.set(id, w);
      }
    }
  } catch {
    // a damaged value only loses attribution weights
  }
  return m;
}

export function authorsJson(m: ReadonlyMap<number, number>): string {
  return JSON.stringify(Object.fromEntries([...m].sort((a, b) => a[0] - b[0])));
}

export class HistoryStore {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  state(projectId: number): StateRow | undefined {
    return this.db.get<StateRow>(`SELECT * FROM history_state WHERE project_id = ?`, projectId);
  }

  head(projectId: number): string | null {
    return this.db.get<{ head_sha: string | null }>(`SELECT head_sha FROM history_state WHERE project_id = ?`, projectId)?.head_sha ?? null;
  }

  dirtyStates(): StateRow[] {
    return this.db.all<StateRow>(`SELECT * FROM history_state WHERE dirty_since IS NOT NULL`);
  }

  commit(projectId: number, sha: string): CommitRow | undefined {
    return this.db.get<CommitRow>(`SELECT * FROM history_commits WHERE project_id = ? AND sha = ?`, projectId, sha);
  }

  /** The time for a new commit: now, but strictly after the project's latest one, so list order = commit order. */
  nextCommitTime(projectId: number, now: number): number {
    const last = this.db.get<{ m: number | null }>(`SELECT max(created_at) AS m FROM history_commits WHERE project_id = ?`, projectId)?.m ?? null;
    return last === null ? now : Math.max(now, last + 1);
  }

  /** Writes the dirty bookkeeping only (the periodic flush and no-change snapshots). */
  saveDirty(projectId: number, dirtySince: number | null, lastChangeAt: number | null, authors: ReadonlyMap<number, number>, agent = false): void {
    this.db.run(
      `INSERT INTO history_state(project_id, dirty_since, last_change_at, dirty_authors, dirty_agent) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET dirty_since = excluded.dirty_since, last_change_at = excluded.last_change_at,
                                             dirty_authors = excluded.dirty_authors, dirty_agent = excluded.dirty_agent`,
      projectId, dirtySince, lastChangeAt, authorsJson(authors), agent ? 1 : 0);
  }

  /** The new commit row and the new head, tree and (remaining) dirty state, atomically. */
  recordCommit(row: CommitRow, tree: Record<string, string>,
               dirty: { since: number | null; lastChangeAt: number | null; authors: ReadonlyMap<number, number>; agent?: boolean }): void {
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO history_commits(project_id, sha, parent_sha, author_id, coauthor_ids, trigger, label, message, sections,
                                     files_changed, additions, deletions, created_at, via_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.project_id, row.sha, row.parent_sha, row.author_id, row.coauthor_ids, row.trigger, row.label, row.message, row.sections,
        row.files_changed, row.additions, row.deletions, row.created_at, row.via_agent);
      this.db.run(
        `INSERT INTO history_state(project_id, head_sha, tree_files, dirty_since, last_change_at, dirty_authors, dirty_agent) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET head_sha = excluded.head_sha, tree_files = excluded.tree_files,
           dirty_since = excluded.dirty_since, last_change_at = excluded.last_change_at, dirty_authors = excluded.dirty_authors,
           dirty_agent = excluded.dirty_agent`,
        row.project_id, row.sha, JSON.stringify(tree), dirty.since, dirty.lastChangeAt, authorsJson(dirty.authors), dirty.agent ? 1 : 0);
    });
  }

  setLabel(projectId: number, sha: string, label: string | null): CommitRow | undefined {
    const { changes } = this.db.run(`UPDATE history_commits SET label = ? WHERE project_id = ? AND sha = ?`, label, projectId, sha);
    return changes === 0 ? undefined : this.commit(projectId, sha);
  }

  /**
   * One page, newest first: ORDER BY created_at DESC, sha DESC with the composite cursor
   * `<createdAt>:<sha>` (exclusive), so commits sharing a millisecond are neither skipped nor repeated.
   */
  page(projectId: number, q: { before?: { at: number; sha: string }; limit: number; labeled: boolean }): { rows: CommitRow[]; hasMore: boolean } {
    const where = ['project_id = ?'];
    const params: Array<number | string> = [projectId];
    if (q.labeled) where.push('label IS NOT NULL');
    if (q.before) {
      where.push('(created_at < ? OR (created_at = ? AND sha < ?))');
      params.push(q.before.at, q.before.at, q.before.sha);
    }
    const rows = this.db.all<CommitRow>(
      `SELECT * FROM history_commits WHERE ${where.join(' AND ')} ORDER BY created_at DESC, sha DESC LIMIT ?`, ...params, q.limit + 1);
    return { rows: rows.slice(0, q.limit), hasMore: rows.length > q.limit };
  }

  /**
   * The project's folder rows (path → file id). ProjectSnapshot leaves folders out, and a restore must
   * know where one stands in the way of a file (restore.ts). Read-only, from WP3's `files` table (§3.3).
   */
  folders(projectId: number): Map<string, number> {
    const rows = this.db.all<{ id: number; path: string }>(`SELECT id, path FROM files WHERE project_id = ? AND kind = 'folder'`, projectId);
    return new Map(rows.map(r => [r.path, r.id]));
  }

  users(ids: readonly number[]): Map<number, { id: number; username: string; displayName: string; email: string | null }> {
    const out = new Map<number, { id: number; username: string; displayName: string; email: string | null }>();
    const unique = [...new Set(ids)];
    if (unique.length === 0) return out;
    const rows = this.db.all<{ id: number; username: string; display_name: string; email: string | null }>(
      `SELECT id, username, display_name, email FROM users WHERE id IN (${unique.map(() => '?').join(',')})`, ...unique);
    for (const r of rows) out.set(r.id, { id: r.id, username: r.username, displayName: r.display_name, email: r.email });
    return out;
  }

  audit(userId: number | null, action: string, target: string, data: unknown, at: number): void {
    this.db.run(`INSERT INTO audit_log(user_id, action, target, data, at) VALUES (?, ?, ?, ?, ?)`, userId, action, target, JSON.stringify(data), at);
  }

  purge(projectId: number): void {
    this.db.tx(() => {
      this.db.run(`DELETE FROM history_commits WHERE project_id = ?`, projectId);
      this.db.run(`DELETE FROM history_state WHERE project_id = ?`, projectId);
    });
  }
}
