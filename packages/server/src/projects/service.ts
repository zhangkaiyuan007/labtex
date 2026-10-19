// ProjectService (ARCH §2.3) and the membership rules shared by the HTTP routes and other modules
// (WP1's invite acceptance calls addMember).

import { HttpError, PROJECT_ROLE_RANK, type FileKind, type ProjectRole, type ProjectRow } from '@labtex/shared';
import type { Deps, ProjectService } from '../contracts.ts';
import { publishMember } from './events.ts';
import { loadProjectRow, toProjectRow, topicIdOf } from './views.ts';

export class SqlProjectService implements ProjectService {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  get(projectId: number): ProjectRow | null {
    const r = loadProjectRow(this.#deps.db, projectId);
    return r ? toProjectRow(r) : null;
  }

  /**
   * Grants an explicit role, never lowering an existing one ("只升不降", invites): a user who already holds
   * this role or a higher one keeps it. Counts against limits.maxCollaboratorsPerProject when it adds a
   * new explicit member.
   */
  addMember(projectId: number, userId: number, role: Exclude<ProjectRole, 'owner'>, by: number): void {
    setMemberRole(this.#deps, projectId, userId, role, by, { onlyRaise: true });
  }

  topicIdOf(projectId: number): number | null {
    return topicIdOf(this.#deps.db, projectId);
  }

  pathOf(fileId: number): { projectId: number; path: string; kind: FileKind } | null {
    const r = this.#deps.db.get<{ project_id: number; path: string; kind: FileKind }>(
      `SELECT project_id, path, kind FROM files WHERE id = ?`, fileId);
    return r ? { projectId: r.project_id, path: r.path, kind: r.kind } : null;
  }
}

/** Explicit members other than the owner: what limits.maxCollaboratorsPerProject counts (§2.8). */
export function collaboratorCount(deps: Deps, projectId: number): number {
  return deps.db.get<{ n: number }>(
    `SELECT count(*) AS n FROM project_members WHERE project_id = ? AND role <> 'owner'`, projectId)!.n;
}

/**
 * Sets a user's explicit role (PUT members, invites). Returns whether anything changed and whether the user
 * is a new explicit member. The owner's role only changes through a transfer (409). Publishes
 * `project.member` and reconnects the user's collaboration sockets, so their read-only state follows.
 */
export function setMemberRole(deps: Deps, projectId: number, userId: number, role: Exclude<ProjectRole, 'owner'>, by: number,
                              opts: { onlyRaise?: boolean } = {}): { changed: boolean; added: boolean } {
  const project = loadProjectRow(deps.db, projectId);
  if (!project || project.deleted_at !== null) throw new HttpError('not_found', '论文不存在');
  const user = deps.db.get<{ disabled_at: number | null }>(`SELECT disabled_at FROM users WHERE id = ?`, userId);
  if (!user || user.disabled_at !== null) throw new HttpError('not_found', '用户不存在');
  const current = deps.db.get<{ role: ProjectRole }>(
    `SELECT role FROM project_members WHERE project_id = ? AND user_id = ?`, projectId, userId)?.role ?? null;
  if (current === 'owner') {
    if (opts.onlyRaise) return { changed: false, added: false };
    throw new HttpError('conflict', '所有者的角色只能通过转让所有权改变');
  }
  if (current === role || (opts.onlyRaise && current !== null && PROJECT_ROLE_RANK[current] >= PROJECT_ROLE_RANK[role])) {
    return { changed: false, added: false };
  }
  if (current === null) {
    const limit = deps.settings.get().limits.maxCollaboratorsPerProject;
    if (limit > 0 && collaboratorCount(deps, projectId) >= limit) {
      throw new HttpError('limit_reached', `已达管理员设定的上限（${limit} 位协作者）`, { limit });
    }
  }
  deps.db.run(
    `INSERT INTO project_members(project_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`, projectId, userId, role, by, Date.now());
  deps.access.invalidate({ projectId });
  publishMember(deps, projectId, userId);
  deps.collab.disconnectUser(projectId, userId);
  return { changed: true, added: current === null };
}
