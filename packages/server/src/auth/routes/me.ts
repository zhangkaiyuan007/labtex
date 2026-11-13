// The signed-in user's own account (ARCH §4.4 #5–11, DESIGN §2.9 个人设置):
//   PATCH  /api/me                       display name, email, colour, editor preferences (merged)
//   POST   /api/me/password              old + new; every other session of the user ends
//   GET    /api/me/sessions              the devices list (one row per live session)
//   DELETE /api/me/sessions/:sessionId   sign out one device (only one's own)
//   GET    /api/me/dictionary            the personal spelling dictionary
//   PUT    /api/me/dictionary/:word      add a word (idempotent)
//   DELETE /api/me/dictionary/:word      remove a word (idempotent)
//   GET    /api/me/tokens                personal access tokens (§7.6): live ones, newest first
//   POST   /api/me/tokens                a new token; its secret is in this response only
//   DELETE /api/me/tokens/:tokenId       revoke one of one's own tokens

import { HttpError } from '@labtex/shared';
import type { SessionView } from '@labtex/shared';
import type { App } from '../../http/app.ts';
import { clientIp } from '../../http/client-ip.ts';
import { route } from '../../http/route.ts';
import { clearSessionCookie } from '../../http/session.ts';
import { audit } from '../audit.ts';
import { hashPassword, verifyPassword } from '../password.ts';
import type { AuthCore } from '../service.ts';
import { getUser, parseEditorPrefs, toMe } from '../users.ts';
import { publishUserUpsert } from '../visibility.ts';
import { loginKey } from './session.ts';

/** A personal dictionary is a word list for the spell checker, not storage: this many words at most. */
export const DICTIONARY_MAX_WORDS = 10_000;

function fieldError(field: string, message: string): HttpError {
  return new HttpError('invalid', message, [{ path: [field], message }]);
}

export function meRoutes(app: App, core: AuthCore): void {
  const { deps } = core;
  const { db } = deps;

  route(app, 'PATCH /api/me', { perm: {} }, ({ body, session }) => {
    const row = getUser(db, session.userId);
    if (!row) throw new HttpError('unauthenticated', '请先登录');
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (body.displayName !== undefined) {
      sets.push('display_name = ?');
      args.push(body.displayName);
    }
    if (body.email !== undefined) {
      sets.push('email = ?');
      args.push(body.email === null || body.email.trim() === '' ? null : body.email.trim());
    }
    if (body.colorIndex !== undefined) {
      sets.push('color_index = ?');
      args.push(body.colorIndex);
    }
    if (body.editorPrefs !== undefined) {
      sets.push('editor_prefs = ?');
      args.push(JSON.stringify({ ...parseEditorPrefs(row.editor_prefs), ...body.editorPrefs }));
    }
    if (sets.length > 0) {
      db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...args, session.userId);
      // SessionInfo.user carries the name and colour; drop the cached copies.
      deps.sessions.refresh(session.userId);
      // What others see of me (UserSummary) changed: their open tabs update the name and colour at once.
      if ((body.displayName !== undefined && body.displayName !== row.display_name)
          || (body.colorIndex !== undefined && body.colorIndex !== row.color_index)) publishUserUpsert(deps, session.userId);
    }
    return { user: toMe(getUser(db, session.userId)!, core.onlineSet()) };
  });

  route(app, 'POST /api/me/password', { perm: {} }, async ({ body, session, c }) => {
    const row = getUser(db, session.userId);
    if (!row) throw new HttpError('unauthenticated', '请先登录');
    // Guessing the current password from a hijacked session is a login attempt like any other.
    core.limit(core.loginLimiter, loginKey(clientIp(c), row.username));
    if (!(await verifyPassword(body.oldPassword, row.password_hash))) throw fieldError('oldPassword', '当前密码不对');
    if (body.newPassword === body.oldPassword) throw fieldError('newPassword', '新密码不能和当前密码相同');
    const hash = await hashPassword(body.newPassword);
    db.run(`UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?`, hash, session.userId);
    // Every other device is signed out (§4.4 #6); this one stays.
    deps.sessions.destroyAllForUser(session.userId, session.sessionId);
    return { ok: true };
  });

  route(app, 'GET /api/me/sessions', { perm: {} }, ({ session }) => {
    const rows = db.all<{ id: number; user_agent: string | null; ip: string | null; created_at: number; last_used_at: number }>(
      `SELECT id, user_agent, ip, created_at, last_used_at FROM sessions
        WHERE user_id = ? AND expires_at > ? ORDER BY last_used_at DESC, id DESC`, session.userId, core.now());
    const sessions: SessionView[] = rows.map(r => ({
      id: r.id, current: r.id === session.sessionId, userAgent: r.user_agent, ip: r.ip, createdAt: r.created_at, lastUsedAt: r.last_used_at,
    }));
    return { sessions };
  });

  route(app, 'DELETE /api/me/sessions/:sessionId', { perm: {} }, ({ params, session, c }) => {
    const own = db.get<{ id: number }>(`SELECT id FROM sessions WHERE id = ? AND user_id = ?`, params.sessionId, session.userId);
    if (!own) throw new HttpError('not_found', '登录设备不存在');
    deps.sessions.destroy(own.id);
    if (own.id === session.sessionId) c.header('Set-Cookie', clearSessionCookie(deps.config.cookieSecure));
    return { ok: true };
  });

  route(app, 'GET /api/me/dictionary', { perm: {} }, ({ session }) => ({
    words: db.all<{ word: string }>(`SELECT word FROM user_dictionary WHERE user_id = ? ORDER BY word`, session.userId).map(r => r.word),
  }));

  route(app, 'PUT /api/me/dictionary/:word', { perm: {} }, ({ params, session }) => {
    const word = params.word.normalize('NFC');
    const exists = db.get(`SELECT 1 AS x FROM user_dictionary WHERE user_id = ? AND word = ?`, session.userId, word);
    if (!exists) {
      const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM user_dictionary WHERE user_id = ?`, session.userId)!;
      if (n >= DICTIONARY_MAX_WORDS) {
        throw new HttpError('limit_reached', `个人词典最多 ${DICTIONARY_MAX_WORDS} 个词`, { limit: DICTIONARY_MAX_WORDS });
      }
      db.run(`INSERT OR IGNORE INTO user_dictionary(user_id, word) VALUES (?, ?)`, session.userId, word);
    }
    return { ok: true };
  });

  route(app, 'DELETE /api/me/dictionary/:word', { perm: {} }, ({ params, session }) => {
    db.run(`DELETE FROM user_dictionary WHERE user_id = ? AND word = ?`, session.userId, params.word.normalize('NFC'));
    return { ok: true };
  });

  route(app, 'GET /api/me/tokens', { perm: {} }, ({ session }) => ({ tokens: core.tokens.list(session.userId) }));

  route(app, 'POST /api/me/tokens', { perm: {} }, ({ body, session }) => {
    const created = core.tokens.create(session.userId, body.name, body.scopes);
    audit(db, session.userId, 'token.create', `token:${created.token.id}`, { name: created.token.name, scopes: created.token.scopes }, core.now());
    return created;
  });

  route(app, 'DELETE /api/me/tokens/:tokenId', { perm: {} }, ({ params, session }) => {
    if (!core.tokens.revoke(session.userId, params.tokenId)) throw new HttpError('not_found', '令牌不存在');
    audit(db, session.userId, 'token.revoke', `token:${params.tokenId}`, null, core.now());
    return { ok: true };
  });
}
