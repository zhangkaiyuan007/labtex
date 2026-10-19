// Project events (ARCH §5.6) and the system lines WP3 posts in the paper topic (§4.7).
// Audience `project` resolves to everyone with an effective role; people who just lost access are added
// explicitly where the event concerns them.

import type { ProjectRole, SystemEvent } from '@labtex/shared';
import type { Deps } from '../contracts.ts';
import { log } from '../log.ts';
import { loadProjectRow, summaryBase, toSettings, topicIdOf } from './views.ts';

export function publishUpsert(deps: Deps, projectId: number): void {
  const row = loadProjectRow(deps.db, projectId);
  if (!row) return;
  deps.events.publish({ type: 'project.upsert', project: summaryBase(deps.db, row) }, { kind: 'project', projectId });
}

export function publishSettings(deps: Deps, projectId: number, by: number): void {
  const row = loadProjectRow(deps.db, projectId);
  if (!row) return;
  deps.events.publish({ type: 'project.settings', projectId, settings: toSettings(row), by }, { kind: 'project', projectId });
}

/** `project.member` with the user's effective role after the change, to the project and to that user. */
export function publishMember(deps: Deps, projectId: number, userId: number): ProjectRole | null {
  const role = deps.access.projectRole(userId, projectId);
  const userIds = [...new Set([...deps.access.usersForProject(projectId), userId])];
  deps.events.publish({ type: 'project.member', projectId, userId, role }, { kind: 'users', userIds });
  return role;
}

export function publishRemoved(deps: Deps, projectId: number, userIds: readonly number[], reason: 'deleted' | 'access_revoked'): void {
  if (userIds.length === 0) return;
  deps.events.publish({ type: 'project.removed', projectId, reason }, { kind: 'users', userIds: [...userIds] });
}

/**
 * A system line in the paper topic (project_created, project_renamed, project_archived, member_joined).
 * Best effort: the change it reports has already happened, so a failure is logged, not returned.
 */
export function postSystemLine(deps: Deps, projectId: number, ev: SystemEvent): void {
  const topicId = topicIdOf(deps.db, projectId) ?? deps.projects.topicIdOf(projectId);
  if (topicId === null) return;
  try {
    deps.channels.postSystem(topicId, ev);
  } catch (err) {
    log.warn('system line not posted', { err, projectId, type: ev.type });
  }
}
