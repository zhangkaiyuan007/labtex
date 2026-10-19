// WP1 · 认证、用户、邀请、管理 — module entry (ARCH §2.4, §11 WP1).
//
//   createAuth(deps)       the AuthService of §2.3 (bootstrapIfEmpty), plus the module's own state
//                          (service.ts: limiters, presence → user.presence, settings → settings.updated)
//   authRoutes(app, deps)  §4.4 #1–23 and #101, all through route() (http/route.ts), behind the forced
//                          password change gate that also covers the module routes mounted after it
//
// Files: password.ts (scrypt), rate-limit.ts (sliding window), users.ts (rows → API shapes),
// visibility.ts (whom a guest sees), invites.ts (invite rules and redemption), register.ts (sign-up),
// password-gate.ts (must_change_password on the server), audit.ts, routes/*.ts. No migrations: everything
// fits the 0000-init schema.

import type { App } from '../http/app.ts';
import type { AuthService, Deps } from '../contracts.ts';
import { passwordChangeGate } from './password-gate.ts';
import { adminRoutes } from './routes/admin.ts';
import { inviteRoutes } from './routes/invites.ts';
import { meRoutes } from './routes/me.ts';
import { sessionRoutes } from './routes/session.ts';
import { authCoreFor } from './service.ts';

export { AuthCore, authCoreFor } from './service.ts';

export function createAuth(deps: Deps): AuthService {
  return authCoreFor(deps);
}

/** §4.4 #1–23, #101. */
export function authRoutes(app: App, deps: Deps): void {
  // The same AuthCore as createAuth's; a fresh one only when a test replaced deps.auth with a fake.
  const core = authCoreFor(deps);
  // First, so that it runs before these routes and every module route main.ts mounts after them.
  app.use('/api/*', passwordChangeGate(deps.db));
  sessionRoutes(app, core);
  meRoutes(app, core);
  inviteRoutes(app, core);
  adminRoutes(app, core);
}
