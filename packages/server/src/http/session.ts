// Sessions (ARCH §2.3, §4.2): cookie sessions with a server-side table and an in-memory LRU.
//
// - The token (32 random bytes, base64url) lives only in the `labtex_sid` cookie; the table stores
//   sha256(token). lookup() caches by that hash for 60 s, at most 500 entries, and keeps a
//   userId → hashes index so destroy() / destroyAllForUser() / refresh() evict synchronously: a revoked
//   cookie is rejected by the very next request, never 60 s later.
// - Sliding expiry: once last_used_at is more than an hour old, a lookup moves it to now and expires_at to
//   now + 30 days (at most one write per session per hour). That lookup reports `renewed`, and the HTTP
//   middleware then re-issues the cookie, so the browser's Max-Age slides along with the server's expiry.
// - A Cookie header may carry several labtex_sid values (another site on the same host can plant one on a
//   more specific path, which browsers send first); sessionFromCookieHeader() tries each of them.
// - A disabled user's sessions are invalid even before they are deleted.

import { createHash, randomBytes } from 'node:crypto';
import { SESSION_COOKIE, SESSION_MAX_AGE_S, SESSION_RENEW_AFTER_MS } from '@labtex/shared';
import type { ColorIndex, SiteRole } from '@labtex/shared';
import type { Deps, SessionInfo, Sessions } from '../contracts.ts';
import { log } from '../log.ts';

export const SESSION_LRU_TTL_MS = 60_000;
export const SESSION_LRU_MAX = 500;
const SESSION_TTL_MS = SESSION_MAX_AGE_S * 1000;

interface CacheEntry {
  info: SessionInfo;
  expiresAt: number;
  lastUsedAt: number;
  cachedAt: number;
}

interface SessionRow {
  id: number; user_id: number; expires_at: number; last_used_at: number;
  username: string; display_name: string; color_index: number; site_role: SiteRole;
  disabled_at: number | null; last_seen_at: number | null;
}

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** A successful lookup; `renewed` = this lookup extended the session (re-issue the cookie). */
export interface SessionLookup { info: SessionInfo; renewed: boolean }

/** What Sessions needs from Deps; `events` and `collab` are read late (they are built after sessions). */
export type SessionDeps = Pick<Deps, 'db' | 'events'> & { collab?: Deps['collab'] };

export class SqlSessions implements Sessions {
  readonly #deps: SessionDeps;
  readonly #now: () => number;
  readonly #lru = new Map<string, CacheEntry>();          // token hash (hex) → entry, oldest first
  readonly #byUser = new Map<number, Set<string>>();
  readonly #bySession = new Map<number, string>();

  constructor(deps: SessionDeps, opts: { now?: () => number } = {}) {
    this.#deps = deps;
    this.#now = opts.now ?? Date.now;
  }

  create(userId: number, meta: { userAgent: string | null; ip: string | null }): { token: string; sessionId: number } {
    const token = newSessionToken();
    const now = this.#now();
    const { lastInsertRowid } = this.#deps.db.run(
      `INSERT INTO sessions(token_hash, user_id, created_at, last_used_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      hashSessionToken(token), userId, now, now, now + SESSION_TTL_MS,
      meta.userAgent?.slice(0, 512) ?? null, meta.ip?.slice(0, 64) ?? null);
    return { token, sessionId: lastInsertRowid };
  }

  lookup(token: string): SessionInfo | null {
    return this.lookupRenewing(token)?.info ?? null;
  }

  /** lookup(), also telling whether this call renewed the session (the sliding expiry above). */
  lookupRenewing(token: string): SessionLookup | null {
    if (!token || token.length > 256) return null;
    const hash = hashSessionToken(token);
    const key = hash.toString('hex');
    const now = this.#now();

    let entry = this.#lru.get(key);
    if (entry && now - entry.cachedAt >= SESSION_LRU_TTL_MS) {
      this.#evict(key);
      entry = undefined;
    }
    if (!entry) {
      const row = this.#deps.db.get<SessionRow>(
        `SELECT s.id, s.user_id, s.expires_at, s.last_used_at,
                u.username, u.display_name, u.color_index, u.site_role, u.disabled_at, u.last_seen_at
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ?`, hash);
      if (!row || row.disabled_at !== null || row.expires_at <= now) return null;
      entry = {
        info: {
          sessionId: row.id,
          userId: row.user_id,
          user: {
            id: row.user_id, username: row.username, displayName: row.display_name, colorIndex: row.color_index as ColorIndex,
            siteRole: row.site_role, disabled: false,
            online: this.#isOnline(row.user_id), lastSeenAt: row.last_seen_at,
          },
        },
        expiresAt: row.expires_at,
        lastUsedAt: row.last_used_at,
        cachedAt: now,
      };
      this.#insert(key, entry);
    } else {
      // Most recently used goes to the end of the Map's iteration order.
      this.#lru.delete(key);
      this.#lru.set(key, entry);
    }

    if (entry.expiresAt <= now) {
      this.#evict(key);
      return null;
    }
    let renewed = false;
    if (now - entry.lastUsedAt > SESSION_RENEW_AFTER_MS) {
      entry.lastUsedAt = now;
      entry.expiresAt = now + SESSION_TTL_MS;
      this.#deps.db.run(`UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?`,
        now, entry.expiresAt, entry.info.sessionId);
      renewed = true;
    }
    return { info: entry.info, renewed };
  }

  destroy(sessionId: number): void {
    this.#deps.db.run(`DELETE FROM sessions WHERE id = ?`, sessionId);
    const key = this.#bySession.get(sessionId);
    if (key) this.#evict(key);
    this.#disconnect(sessionId);
  }

  destroyAllForUser(userId: number, exceptSessionId?: number): void {
    const ids = this.#deps.db.all<{ id: number }>(`SELECT id FROM sessions WHERE user_id = ?`, userId)
      .map(r => r.id)
      .filter(id => id !== exceptSessionId);
    this.#deps.db.run(`DELETE FROM sessions WHERE user_id = ? AND id IS NOT ?`, userId, exceptSessionId ?? null);
    for (const key of [...(this.#byUser.get(userId) ?? [])]) {
      if (this.#lru.get(key)?.info.sessionId !== exceptSessionId) this.#evict(key);
    }
    for (const id of ids) this.#disconnect(id);
  }

  refresh(userId: number): void {
    for (const key of [...(this.#byUser.get(userId) ?? [])]) this.#evict(key);
  }

  /** Cached entries (tests). */
  get cacheSize(): number {
    return this.#lru.size;
  }

  #insert(key: string, entry: CacheEntry): void {
    this.#lru.set(key, entry);
    let keys = this.#byUser.get(entry.info.userId);
    if (!keys) this.#byUser.set(entry.info.userId, (keys = new Set()));
    keys.add(key);
    this.#bySession.set(entry.info.sessionId, key);
    while (this.#lru.size > SESSION_LRU_MAX) this.#evict(this.#lru.keys().next().value as string);
  }

  #evict(key: string): void {
    const entry = this.#lru.get(key);
    if (!entry) return;
    this.#lru.delete(key);
    this.#bySession.delete(entry.info.sessionId);
    const keys = this.#byUser.get(entry.info.userId);
    keys?.delete(key);
    if (keys && keys.size === 0) this.#byUser.delete(entry.info.userId);
  }

  /** Ends the session's live channels: its SSE streams and its collab connections. Failures only log. */
  #disconnect(sessionId: number): void {
    try {
      this.#deps.events.closeSession(sessionId);
    } catch (err) {
      log.warn('closing SSE of a destroyed session failed', { sessionId, err });
    }
    try {
      this.#deps.collab?.disconnectSession(sessionId);
    } catch (err) {
      log.warn('disconnecting collab of a destroyed session failed', { sessionId, err });
    }
  }

  #isOnline(userId: number): boolean {
    try {
      return this.#deps.events.connectedUserIds().includes(userId);
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Cookies (§4.2): labtex_sid=<token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000[; Secure]
// ---------------------------------------------------------------------------------------------------

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_S}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Every value of cookie `name` in a Cookie header, in header order (browsers put longer paths first). */
export function readCookies(header: string | null | undefined, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    const value = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
    try {
      out.push(decodeURIComponent(value));
    } catch {
      out.push(value);
    }
  }
  return out;
}

/** The first value of one cookie from a Cookie header; null when absent. */
export function readCookie(header: string | null | undefined, name: string): string | null {
  return readCookies(header, name)[0] ?? null;
}

/** At most this many labtex_sid values are tried per request (each one is a hash and maybe a query). */
const MAX_SESSION_COOKIES = 4;

/**
 * The session a Cookie header belongs to: the first labtex_sid value that is a live session, so a
 * bogus cookie shadowing the real one (planted by a sibling site for a more specific path) does not log
 * the user out. Used by the HTTP middleware and by the /collab WebSocket authentication (WP3).
 */
export function sessionFromCookieHeader(sessions: Sessions, header: string | null | undefined):
  (SessionLookup & { token: string }) | null {
  for (const token of readCookies(header, SESSION_COOKIE).slice(0, MAX_SESSION_COOKIES)) {
    const found = sessions instanceof SqlSessions ? sessions.lookupRenewing(token) : lookupPlain(sessions, token);
    if (found) return { ...found, token };
  }
  return null;
}

function lookupPlain(sessions: Sessions, token: string): SessionLookup | null {
  const info = sessions.lookup(token);
  return info ? { info, renewed: false } : null;
}
