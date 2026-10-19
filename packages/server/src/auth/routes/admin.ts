// Site administration (ARCH §4.4 #18–23; every route is perm { admin: true }, so non-admins get 403):
//   GET   /api/admin/settings                        RuntimeSettings + the read-only BootInfo
//   PATCH /api/admin/settings                        validated against SETTINGS_META's ranges by the store;
//                                                    the audit row comes from the store, `settings.updated`
//                                                    from AuthCore's onChange subscription
//   GET   /api/admin/users                           everyone, disabled accounts included
//   PATCH /api/admin/users/:userId                   site role, disabled (disabling ends every session at once)
//   POST  /api/admin/users/:userId/reset-password    a temporary password, shown once; forced change on login
//   GET   /api/admin/audit?before&limit              newest first, `before` = an audit id
// GET /api/admin/net (#102) is WP0's (netq/routes.ts); GET /api/admin/compile (#24) is WP4's.

import { HttpError } from '@labtex/shared';
import type { AuditEntry, SiteRole } from '@labtex/shared';
import type { App } from '../../http/app.ts';
import { route } from '../../http/route.ts';
import { log } from '../../log.ts';
import { audit } from '../audit.ts';
import { generateTempPassword, hashPassword } from '../password.ts';
import type { AuthCore } from '../service.ts';
import { getUser, projectCounts, toAdminUserView, USER_COLUMNS, type UserRow } from '../users.ts';
import { publishUserUpsert } from '../visibility.ts';

const AUDIT_PAGE_DEFAULT = 100;

export function adminRoutes(app: App, core: AuthCore): void {
  const { deps } = core;
  const { db } = deps;

  route(app, 'GET /api/admin/settings', { perm: { admin: true } }, async () => ({
    settings: deps.settings.get(),
    boot: await core.bootInfo(),
  }));

  route(app, 'PATCH /api/admin/settings', { perm: { admin: true } }, ({ body, session }) => ({
    settings: deps.settings.patch(body, session.userId),
  }));

  route(app, 'GET /api/admin/users', { perm: { admin: true } }, () => {
    const counts = projectCounts(db);
    const online = core.onlineSet();
    return {
      users: db.all<UserRow>(`SELECT ${USER_COLUMNS} FROM users ORDER BY created_at, id`)
        .map(r => toAdminUserView(r, online, counts.get(r.id) ?? 0)),
    };
  });

  route(app, 'PATCH /api/admin/users/:userId', { perm: { admin: true } }, ({ params, body, session }) => {
    const target = getUser(db, params.userId);
    if (!target) throw new HttpError('not_found', '用户不存在');
    const siteRole: SiteRole | undefined = body.siteRole !== undefined && body.siteRole !== target.site_role ? body.siteRole : undefined;
    const wasDisabled = target.disabled_at !== null;
    const disabled = body.disabled !== undefined && body.disabled !== wasDisabled ? body.disabled : undefined;
    const losesAdmin = target.site_role === 'admin' && !wasDisabled && ((siteRole !== undefined && siteRole !== 'admin') || disabled === true);

    if (losesAdmin) {
      if (target.id === session.userId) throw new HttpError('conflict', '不能取消自己的管理员身份，也不能停用自己');
      const { n } = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM users WHERE site_role = 'admin' AND disabled_at IS NULL AND id <> ?`, target.id)!;
      if (n === 0) throw new HttpError('conflict', '至少要保留一位管理员');
    }

    const now = core.now();
    if (siteRole !== undefined || disabled !== undefined) {
      db.tx(() => {
        if (siteRole !== undefined) db.run(`UPDATE users SET site_role = ? WHERE id = ?`, siteRole, target.id);
        if (disabled !== undefined) db.run(`UPDATE users SET disabled_at = ? WHERE id = ?`, disabled ? now : null, target.id);
        audit(db, session.userId, 'user.update', `user:${target.id}`, {
          ...(siteRole !== undefined ? { siteRole } : {}), ...(disabled !== undefined ? { disabled } : {}),
        }, now);
      });
      deps.access.invalidate({ userId: target.id });
      // Disabling ends every session at once (their SSE and collab connections with them); a role change
      // only drops the cached session copies, whose user carries the site role route() checks.
      if (disabled === true) deps.sessions.destroyAllForUser(target.id);
      else deps.sessions.refresh(target.id);
      // Collab connections were authorised with the old role (readOnly, derived roles): reconnect them.
      try {
        deps.collab.disconnectUser(null, target.id);
      } catch (err) {
        log.warn('collab.disconnectUser failed after an admin change', { err, userId: target.id });
      }
      publishUserUpsert(deps, target.id);
    }
    const counts = projectCounts(db);
    return { user: toAdminUserView(getUser(db, target.id)!, core.onlineSet(), counts.get(target.id) ?? 0) };
  });

  route(app, 'POST /api/admin/users/:userId/reset-password', { perm: { admin: true } }, async ({ params, session }) => {
    const target = getUser(db, params.userId);
    if (!target) throw new HttpError('not_found', '用户不存在');
    if (target.id === session.userId) throw new HttpError('conflict', '请在个人设置里修改自己的密码');
    const tempPassword = generateTempPassword();
    const hash = await hashPassword(tempPassword);
    db.run(`UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?`, hash, target.id);
    audit(db, session.userId, 'user.reset-password', `user:${target.id}`, undefined, core.now());
    deps.sessions.destroyAllForUser(target.id);
    return { tempPassword };
  });

  route(app, 'GET /api/admin/audit', { perm: { admin: true } }, ({ body }) => {
    const rows = db.all<{ id: number; user_id: number | null; action: string; target: string | null; data: string | null; at: number }>(
      `SELECT id, user_id, action, target, data, at FROM audit_log WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`,
      body.before ?? null, body.before ?? null, body.limit ?? AUDIT_PAGE_DEFAULT);
    const entries: AuditEntry[] = rows.map(r => ({
      id: r.id, userId: r.user_id, action: r.action, target: r.target, data: parseData(r.data), at: r.at,
    }));
    return { entries };
  });
}

function parseData(data: string | null): unknown {
  if (data === null) return null;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}
