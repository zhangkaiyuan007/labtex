// The forced password change on the server (ARCH §4.2 item 8). After an admin reset — or `labtex user:create`
// without --password-stdin — an account has must_change_password = 1, and the temporary password is also
// known to whoever passed it on. Until the user picks a new one, their sessions may only see who they are,
// change the password and sign out; everything else is 403 `forbidden` with details.reason
// 'must_change_password'. The SPA asks for the new password on /login; this gate makes the rule hold for every
// client.
//
// authRoutes() installs it before its own routes, and main.ts mounts authRoutes first, so it covers every module
// route (ARCH §4.5). WP0's own /api/events and /api/admin/net are registered before the module routes, and the
// collab WebSocket does not go through Hono: those two are recorded for the integrator in contract-changes
// ("WP1 · 强制改密：服务端门").

import { HttpError } from '@labtex/shared';
import type { MiddlewareHandler } from 'hono';
import type { Db } from '../contracts.ts';
import type { AppEnv } from '../http/app.ts';

export const MUST_CHANGE_PASSWORD = 'must_change_password';

/** What a session that still owes the change may do; public endpoints stay public. */
const ALLOWED: ReadonlyArray<readonly [method: string, path: RegExp]> = [
  ['GET', /^\/api\/auth\/me$/],
  ['POST', /^\/api\/auth\/(?:login|logout|register)$/],
  ['POST', /^\/api\/me\/password$/],
  ['GET', /^\/api\/public\/info$/],
  ['GET', /^\/api\/invites\/lookup\/[^/]+$/],
];

export function isAllowedDuringPasswordChange(method: string, path: string): boolean {
  const m = method === 'HEAD' ? 'GET' : method;
  return ALLOWED.some(([am, re]) => am === m && re.test(path));
}

/** One indexed read per signed-in request; the flag is read from the row, so a reset applies at once. */
export function passwordChangeGate(db: Db): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = c.get('session');
    if (session && !isAllowedDuringPasswordChange(c.req.method, c.req.path)) {
      const row = db.get<{ must_change_password: number }>(`SELECT must_change_password FROM users WHERE id = ?`, session.userId);
      if (row?.must_change_password === 1) {
        throw new HttpError('forbidden', '请先设置新密码', { reason: MUST_CHANGE_PASSWORD });
      }
    }
    await next();
  };
}
