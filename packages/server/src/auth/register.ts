// POST /api/auth/register (ARCH §4.2 item 6, "次数的并发安全"): an account can only be created with an
// invite. The order is fixed because scrypt is asynchronous:
//   ① cheap checks without side effects (token known, invite still usable, username free), so an unusable
//      link costs no hashing;
//   ② scrypt;
//   ③ one transaction: count the use with the conditional UPDATE (a concurrent redemption that took the
//      last use makes this one 410), insert the user, the invite_uses row and grant the role.
// Site invites register as their role (member or admin); project and channel invites register guests
// (§4.3), who only get the role the invite grants. A missing colorIndex takes the least used colour.
// The bootstrap invite (in memory, AuthCore.bootstrapIfEmpty) registers the first admin; its "use" is the
// users table being empty inside the transaction.

import { HttpError } from '@labtex/shared';
import type { Api, SiteRole } from '@labtex/shared';
import { isUniqueViolation } from '../db/db.ts';
import { audit } from './audit.ts';
import {
  afterGrant, findInviteByToken, goneError, goneReason, grantInvite, redeemUse, redirectFor, type GrantOutcome, type InviteRow,
} from './invites.ts';
import { hashPassword } from './password.ts';
import type { AuthCore } from './service.ts';
import { defaultColorIndex, getUser, getUserByName, type UserRow } from './users.ts';
import { publishUserUpsert } from './visibility.ts';

type RegisterBody = Api['POST /api/auth/register']['req'];

function usernameTaken(): HttpError {
  return new HttpError('conflict', '用户名已被占用', [{ path: ['username'], message: '用户名已被占用' }]);
}

export async function registerWithInvite(core: AuthCore, body: RegisterBody): Promise<{ user: UserRow; redirect: string }> {
  const { deps } = core;
  const { db } = deps;

  // ① Which invite, and is it usable at all?
  const bootstrap = core.bootstrap.matches(body.inviteToken);
  const invite = bootstrap ? null : findInviteByToken(db, body.inviteToken);
  if (!bootstrap && !invite) throw new HttpError('not_found', '邀请链接无效');
  const pre = core.now();
  if (bootstrap) {
    if (core.bootstrap.used || db.get<{ n: number }>(`SELECT count(*) AS n FROM users`)!.n > 0) throw goneError('used_up');
    if (core.bootstrap.expired(pre)) throw goneError('expired');
  } else {
    const reason = goneReason(db, invite!, pre);
    if (reason) throw goneError(reason);
  }
  if (getUserByName(db, body.username)) throw usernameTaken();

  // ②
  const hash = await hashPassword(body.password);

  // ③
  const now = core.now();
  const siteRole: SiteRole = bootstrap ? 'admin' : invite!.kind === 'site' ? (invite!.role as SiteRole) : 'guest';
  const created: { userId: number; row: InviteRow | null; outcome: GrantOutcome | null } = db.tx(() => {
    if (bootstrap) {
      if (core.bootstrap.expired(now)) throw goneError('expired');
      if (db.get<{ n: number }>(`SELECT count(*) AS n FROM users`)!.n > 0) throw goneError('used_up');
    } else {
      redeemUse(db, invite!.id, now);
    }
    let userId: number;
    try {
      userId = db.run(
        `INSERT INTO users(username, display_name, password_hash, site_role, color_index, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        body.username, body.displayName, hash, siteRole, body.colorIndex ?? defaultColorIndex(db), now).lastInsertRowid;
    } catch (err) {
      // The same name registered while this request was hashing (the column is UNIQUE COLLATE NOCASE).
      if (isUniqueViolation(err)) throw usernameTaken();
      throw err;
    }
    if (bootstrap) return { userId, row: null, outcome: null };
    db.run(`INSERT INTO invite_uses(invite_id, user_id, used_at) VALUES (?, ?, ?)`, invite!.id, userId, now);
    return { userId, row: invite!, outcome: grantInvite(deps, invite!, userId) };
  });

  if (bootstrap) core.bootstrap.consume();
  deps.access.invalidate({ userId: created.userId });
  // Before afterGrant's channel.member / member_joined: open tabs learn the name before the rows that show it.
  publishUserUpsert(deps, created.userId);
  if (created.row && created.outcome) afterGrant(deps, created.row, created.userId, created.outcome);
  audit(db, created.userId, 'user.register', `user:${created.userId}`,
    bootstrap ? { bootstrap: true } : { inviteId: invite!.id, kind: invite!.kind }, now);
  return { user: getUser(db, created.userId)!, redirect: created.row ? redirectFor(created.row) : '/' };
}
