// GET /api/live (ARCH §4.4 #47, §5.7): every paper with someone present, for the "正在编辑" section's first
// paint; afterwards the client follows `presence.project` events.
//
// Each summary comes from PresenceService.forViewer, the same filter and redaction the SSE event goes through
// (access/redact.ts): a viewer sees a paper when they have a role on it or can read its channel, the people
// only with a role (otherwise `users = null`), and never a deleted paper or one without its paper topic.

import type * as T from '@labtex/shared';
import type { PresenceService } from '../contracts.ts';

/** #47 */
export function livePresence(deps: { presence: PresenceService }, viewerId: number): { projects: T.ProjectPresence[] } {
  const projects: T.ProjectPresence[] = [];
  for (const projectId of deps.presence.activeProjectIds()) {
    const p = deps.presence.forViewer(viewerId, projectId);
    if (p && p.userCount > 0) projects.push(p);
  }
  return { projects };
}
