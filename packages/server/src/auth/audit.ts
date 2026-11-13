// audit_log rows written by the auth module (ARCH §3.3; shown on /admin/audit, DESIGN §2.9). Action
// names are dotted and untranslated ('invite.create'); targets follow WP0's 'kind:id' form ('user:7').
//
//   user.register        a new account through an invite            target user:<id>, data { inviteId, kind }
//   invite.create        an invite link was generated                target invite:<id>, data { kind, targetId, role }
//   invite.revoke        an invite link was revoked                  target invite:<id>
//   invite.accept        a signed-in user accepted an invite         target invite:<id>, data { userId }
//   user.update          an admin changed a site role or disabled    target user:<id>, data { siteRole?, disabled? }
//   user.reset-password  an admin issued a temporary password        target user:<id>
//   token.create         a personal access token was created         target token:<id>, data { name, scopes }
//   token.revoke         its owner revoked it                        target token:<id>
// settings.update is written by SettingsStore.patch itself (config/settings.ts).

import type { Db } from '../contracts.ts';

export function audit(db: Db, userId: number | null, action: string, target: string | null, data?: unknown, at = Date.now()): void {
  db.run(`INSERT INTO audit_log(user_id, action, target, data, at) VALUES (?, ?, ?, ?, ?)`,
    userId, action, target, data === undefined ? null : JSON.stringify(data), at);
}
