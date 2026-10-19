// Users and invites (ARCH §4.4 #12–17):
//   GET    /api/users                     everyone (guests: only the people they work with, visibility.ts)
//   POST   /api/invites                   create; the URL is in this response only
//   GET    /api/invites?kind&targetId     the target's usable invites (no URLs)
//   DELETE /api/invites/:inviteId         revoke
//   GET    /api/invites/lookup/:token     public, 30 / minute / client IP
//   POST   /api/invites/accept/:token     signed in
// The permission rules of #13–15 depend on the invite's kind and target, so they live in invites.ts rather
// than in route() perms.

import type { App } from '../../http/app.ts';
import { clientIp } from '../../http/client-ip.ts';
import { route } from '../../http/route.ts';
import { acceptInvite, createInvite, listInvites, lookupInvite, revokeInvite } from '../invites.ts';
import type { AuthCore } from '../service.ts';
import { USER_COLUMNS, toUserSummary, type UserRow } from '../users.ts';
import { guestVisibleUserIds } from '../visibility.ts';

export function inviteRoutes(app: App, core: AuthCore): void {
  const { deps } = core;

  route(app, 'GET /api/users', { perm: {} }, ({ session }) => {
    const rows = deps.db.all<UserRow>(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`);
    const visible = session.user.siteRole === 'guest' ? guestVisibleUserIds(deps, session.userId) : null;
    const online = core.onlineSet();
    return { users: rows.filter(r => !visible || visible.has(r.id)).map(r => toUserSummary(r, online)) };
  });

  route(app, 'POST /api/invites', { perm: {} }, ({ body, session }) => createInvite(core, session, body));

  route(app, 'GET /api/invites', { perm: {} }, ({ body, session }) => ({
    invites: listInvites(core, session, body.kind, body.targetId),
  }));

  route(app, 'DELETE /api/invites/:inviteId', { perm: {} }, ({ params, session }) => {
    revokeInvite(core, session, params.inviteId);
    return { ok: true };
  });

  route(app, 'GET /api/invites/lookup/:token', { perm: { public: true } }, ({ params, session, c }) => {
    core.limit(core.lookupLimiter, clientIp(c) ?? 'no-ip');
    return lookupInvite(core, params.token, session);
  });

  route(app, 'POST /api/invites/accept/:token', { perm: {} }, ({ params, session }) => acceptInvite(core, params.token, session));
}
