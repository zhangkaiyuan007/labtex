// Personal access tokens (ARCH §7.6, §7.7; DESIGN §2.9 访问令牌): what `git clone` / `git push` over HTTPS and
// an MCP client (Claude Code, Codex) present instead of the session cookie.
//
// - A token is `ltx_` + 32 random bytes in base64url. It is shown once, in the response that creates it; the
//   table keeps sha256(token) (access_tokens.token_hash, 0000-init), like sessions and invites.
// - Scopes: git:read (clone, fetch, pull), git:write (push; includes git:read), mcp (the MCP endpoint). A token
//   never grants more than its owner has: every request is still checked against the owner's project roles.
// - Revoking sets revoked_at; a disabled owner's tokens stop working at once (the lookup joins users).
// - last_used_at is written at most once a minute per token.
// - Guessing: a client IP whose wrong tokens reach TOKEN_FAILURES_PER_MIN in a minute is refused (429) until
//   the window passes, also for a right token; a 47-character random token is not guessable anyway, this
//   keeps a scanner from hammering the endpoints.

import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from '@labtex/shared';
import type { AccessTokenView, TokenScope } from '@labtex/shared';
import type { Db, TokenInfo } from '../contracts.ts';
import type { SlidingWindowLimiter } from './rate-limit.ts';
import { getUser, toUserSummary } from './users.ts';

export const TOKEN_PREFIX = 'ltx_';
const TOKEN_RE = /^ltx_[A-Za-z0-9_-]{43}$/;
/** Live (not revoked) tokens one person may hold. */
export const MAX_TOKENS_PER_USER = 20;
/** Wrong tokens per client IP per minute before that IP is refused for the rest of the minute. */
export const TOKEN_FAILURES_PER_MIN = 10;
const LAST_USED_WRITE_MS = 60_000;

interface TokenRow { id: number; user_id: number; name: string; scopes: string; created_at: number; last_used_at: number | null }

export function hashToken(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

function parseScopes(json: string): TokenScope[] {
  try {
    const v: unknown = JSON.parse(json);
    if (Array.isArray(v)) return v.filter((s): s is TokenScope => s === 'git:read' || s === 'git:write' || s === 'mcp');
  } catch {
    // a row written by hand: no scopes
  }
  return [];
}

function toView(r: TokenRow): AccessTokenView {
  return { id: r.id, name: r.name, scopes: parseScopes(r.scopes), createdAt: r.created_at, lastUsedAt: r.last_used_at };
}

/** Whether `scopes` allow `wanted`; git:write includes git:read. */
export function hasScope(scopes: readonly TokenScope[], wanted: TokenScope): boolean {
  return scopes.includes(wanted) || (wanted === 'git:read' && scopes.includes('git:write'));
}

export class AccessTokens {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #failures: SlidingWindowLimiter;

  constructor(db: Db, failures: SlidingWindowLimiter, now: () => number) {
    this.#db = db;
    this.#failures = failures;
    this.#now = now;
  }

  list(userId: number): AccessTokenView[] {
    return this.#db.all<TokenRow>(
      `SELECT id, user_id, name, scopes, created_at, last_used_at FROM access_tokens
        WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC`, userId).map(toView);
  }

  create(userId: number, name: string, scopes: readonly TokenScope[]): { token: AccessTokenView; secret: string } {
    const secret = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    // Stored in a fixed order, so a token reads the same however the form listed its boxes.
    const ordered = (['git:read', 'git:write', 'mcp'] as const).filter(s => scopes.includes(s));
    const now = this.#now();
    const id = this.#db.tx(() => {
      const { n } = this.#db.get<{ n: number }>(
        `SELECT count(*) AS n FROM access_tokens WHERE user_id = ? AND revoked_at IS NULL`, userId)!;
      if (n >= MAX_TOKENS_PER_USER) {
        throw new HttpError('limit_reached', `每人最多 ${MAX_TOKENS_PER_USER} 个令牌，先吊销用不到的`, { limit: MAX_TOKENS_PER_USER });
      }
      return this.#db.run(
        `INSERT INTO access_tokens(user_id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)`,
        userId, name, hashToken(secret), JSON.stringify(ordered), now).lastInsertRowid;
    });
    const row = this.#db.get<TokenRow>(
      `SELECT id, user_id, name, scopes, created_at, last_used_at FROM access_tokens WHERE id = ?`, id)!;
    return { token: toView(row), secret };
  }

  /** Revokes one of the user's own tokens; false when there is no such live token. */
  revoke(userId: number, tokenId: number): boolean {
    return this.#db.run(
      `UPDATE access_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      this.#now(), tokenId, userId).changes > 0;
  }

  /** AuthService.verifyAccessToken (§2.3). */
  verify(secret: string, ip: string | null, online: ReadonlySet<number>): TokenInfo | null {
    const key = `token:${ip ?? '-'}`;
    if (this.#failures.blocked(key)) {
      throw new HttpError('rate_limited', '令牌错误次数过多，请稍后再试', { retryAfterMs: this.#failures.retryAfter(key) });
    }
    const row = TOKEN_RE.test(secret)
      ? this.#db.get<TokenRow & { disabled_at: number | null }>(
        `SELECT t.id, t.user_id, t.name, t.scopes, t.created_at, t.last_used_at, u.disabled_at
           FROM access_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.token_hash = ? AND t.revoked_at IS NULL`, hashToken(secret))
      : undefined;
    if (!row || row.disabled_at !== null) {
      this.#failures.hit(key);
      return null;
    }
    const now = this.#now();
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_WRITE_MS) {
      this.#db.run(`UPDATE access_tokens SET last_used_at = ? WHERE id = ?`, now, row.id);
    }
    const user = getUser(this.#db, row.user_id);
    if (!user) return null;
    return { tokenId: row.id, userId: row.user_id, user: toUserSummary(user, online), scopes: parseScopes(row.scopes) };
  }
}
