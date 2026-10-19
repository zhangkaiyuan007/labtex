// Which people a guest may see (ARCH §4.3 "guest"): `GET /api/users` returns, and `user.presence` reaches
// a guest for, only the people they work with —
//   - themselves;
//   - everyone with access to a project the guest is an explicit member of (explicit members, channel
//     members who derive a role, site admins: AccessService.usersForProject), because those are the people
//     whose cursors, comments and paper-topic messages the guest sees;
//   - the members of every channel the guest belongs to (only members can post there).
// Non-guests see everyone. Group sizes are small (tens of users, a handful of guests), so this is computed
// on demand from the access caches rather than maintained incrementally.

import type { ServerEvent } from '@labtex/shared';
import type { Deps } from '../contracts.ts';
import { log } from '../log.ts';
import { enabledNonGuestIds, getUser, toUserSummary } from './users.ts';

export function guestVisibleUserIds(deps: Pick<Deps, 'db' | 'access'>, guestId: number): Set<number> {
  const out = new Set<number>([guestId]);
  for (const { project_id } of deps.db.all<{ project_id: number }>(
    `SELECT pm.project_id FROM project_members pm JOIN projects p ON p.id = pm.project_id
      WHERE pm.user_id = ? AND p.deleted_at IS NULL`, guestId)) {
    for (const u of deps.access.usersForProject(project_id)) out.add(u);
  }
  for (const { user_id } of deps.db.all<{ user_id: number }>(
    `SELECT DISTINCT other.user_id FROM channel_members mine
       JOIN channel_members other ON other.channel_id = mine.channel_id
      WHERE mine.user_id = ?`, guestId)) {
    out.add(user_id);
  }
  return out;
}

/** The enabled guests who may see `userId` (the guest part of a `user.presence` audience). */
export function guestsSeeing(deps: Pick<Deps, 'db' | 'access'>, userId: number): number[] {
  const guests = deps.db.all<{ id: number }>(`SELECT id FROM users WHERE site_role = 'guest' AND disabled_at IS NULL`);
  return guests.map(g => g.id).filter(g => guestVisibleUserIds(deps, g).has(userId));
}

/**
 * `user.upsert` (ARCH §5.6, final review): a user's summary changed or the user is new — registered, renamed,
 * recoloured, given another site role, disabled or enabled. Same audience as `user.presence` (every enabled
 * non-guest, the guests who may see them), plus the user's own other tabs. Never throws: the change stands,
 * and open tabs catch up at their next resync anyway.
 */
export function publishUserUpsert(deps: Pick<Deps, 'db' | 'access' | 'events'>, userId: number): void {
  try {
    const row = getUser(deps.db, userId);
    if (!row) return;
    let online: Set<number>;
    try {
      online = new Set(deps.events.connectedUserIds());
    } catch {
      online = new Set();
    }
    const audience = new Set(enabledNonGuestIds(deps.db));
    for (const g of guestsSeeing(deps, userId)) audience.add(g);
    if (row.disabled_at === null) audience.add(userId);
    const ev: ServerEvent = { type: 'user.upsert', user: toUserSummary(row, online) };
    deps.events.publish(ev, { kind: 'users', userIds: [...audience] });
  } catch (err) {
    log.warn('user.upsert not published', { err, userId });
  }
}
