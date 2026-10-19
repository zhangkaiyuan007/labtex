// Sign-in endpoints (ARCH §4.4 #1–4, #101; §4.2):
//   POST /api/auth/login      public, 10 attempts / minute / (client IP + username)
//   POST /api/auth/logout     ends this session: row deleted, its SSE streams and collab sockets closed
//   GET  /api/auth/me         who am I, the public settings, the event epoch
//   POST /api/auth/register   public, with an invite (register.ts)
//   GET  /api/public/info     public, the group name for the login page
// The session cookie is `labtex_sid` (HttpOnly; SameSite=Lax; Secure when configured), set by login and
// register; the session row records the client's real address (clientIp, §4.1) for the devices list.

import { HttpError } from '@labtex/shared';
import type { Context } from 'hono';
import { VERSION } from '../../config/version.ts';
import type { AppEnv, App } from '../../http/app.ts';
import { clientIp } from '../../http/client-ip.ts';
import { route } from '../../http/route.ts';
import { clearSessionCookie, sessionCookie } from '../../http/session.ts';
import { dummyPasswordHash, verifyPassword } from '../password.ts';
import { registerWithInvite } from '../register.ts';
import type { AuthCore } from '../service.ts';
import { getUser, getUserByName, toMe } from '../users.ts';

/** Login limiter key: the client address plus the account (§4.1); usernames are case-insensitive. */
export function loginKey(ip: string | null, username: string): string {
  return `${ip ?? 'no-ip'}\n${username.toLowerCase()}`;
}

/** Creates a session for `userId` on this request and sets its cookie. */
export function startSession(core: AuthCore, c: Context<AppEnv>, userId: number): void {
  const { token } = core.deps.sessions.create(userId, { userAgent: c.req.header('User-Agent') ?? null, ip: clientIp(c) });
  c.header('Set-Cookie', sessionCookie(token, core.deps.config.cookieSecure));
}

export function sessionRoutes(app: App, core: AuthCore): void {
  const { deps } = core;

  route(app, 'POST /api/auth/login', { perm: { public: true } }, async ({ body, c }) => {
    core.limit(core.loginLimiter, loginKey(clientIp(c), body.username));
    const row = getUserByName(deps.db, body.username);
    // Unknown names pay the same scrypt as wrong passwords: timing does not tell which names exist.
    const ok = await verifyPassword(body.password, row?.password_hash ?? (await dummyPasswordHash()));
    if (!row || !ok) throw new HttpError('unauthenticated', '用户名或密码不对');
    if (row.disabled_at !== null) throw new HttpError('forbidden', '这个账号已停用，请联系管理员');
    startSession(core, c, row.id);
    return { user: toMe(row, core.onlineSet()) };
  });

  route(app, 'POST /api/auth/logout', { perm: {} }, ({ session, c }) => {
    // Sessions.destroy evicts the cached session at once and closes the session's SSE and collab connections.
    deps.sessions.destroy(session.sessionId);
    c.header('Set-Cookie', clearSessionCookie(deps.config.cookieSecure));
    return { ok: true };
  });

  route(app, 'GET /api/auth/me', { perm: {} }, async ({ session }) => {
    const row = getUser(deps.db, session.userId);
    if (!row) throw new HttpError('unauthenticated', '请先登录');
    return { user: toMe(row, core.onlineSet()), settings: await core.publicSettings(), epoch: core.epoch() };
  });

  route(app, 'POST /api/auth/register', { perm: { public: true } }, async ({ body, c }) => {
    const { user, redirect } = await registerWithInvite(core, body);
    startSession(core, c, user.id);
    return { user: toMe(user, core.onlineSet()), redirect };
  });

  route(app, 'GET /api/public/info', { perm: { public: true } }, () => ({
    groupName: deps.settings.get().site.groupName,
    version: VERSION,
  }));
}
