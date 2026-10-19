import { beforeEach, describe, expect, test } from 'vitest';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { insertSession, insertUser } from '../testing/factories.ts';
import { FakeCollabAdmin, FakeEventHub } from '../testing/fakes.ts';
import { startTestServer } from '../testing/server.ts';
import {
  clearSessionCookie, readCookie, readCookies, SESSION_LRU_MAX, sessionCookie, sessionFromCookieHeader, SqlSessions,
} from './session.ts';

let db: SqliteDb;
let clock: number;
let events: FakeEventHub;
let collab: FakeCollabAdmin;
let sessions: SqlSessions;

const DAY = 86_400_000;
const meta = { userAgent: 'test', ip: '127.0.0.1' };

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  clock = 1_800_000_000_000;
  events = new FakeEventHub();
  collab = new FakeCollabAdmin();
  sessions = new SqlSessions({ db, events, collab }, { now: () => clock });
});

describe('SqlSessions', () => {
  test('create → lookup returns the session and the user summary; only the token hash is stored', () => {
    const u = insertUser(db, { displayName: 'Alice', colorIndex: 3 });
    events.connected = [u.id];
    const { token, sessionId } = sessions.create(u.id, meta);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessions.lookup(token)).toEqual({
      sessionId, userId: u.id,
      user: { id: u.id, username: u.username, displayName: 'Alice', colorIndex: 3, siteRole: 'member', disabled: false, online: true, lastSeenAt: null },
    });
    const row = db.get<{ token_hash: Uint8Array; expires_at: number }>('SELECT token_hash, expires_at FROM sessions WHERE id = ?', sessionId)!;
    expect(row.token_hash).toHaveLength(32);
    expect(Buffer.from(row.token_hash).toString('base64url')).not.toBe(token);
    expect(row.expires_at).toBe(clock + 30 * DAY);
    expect(sessions.lookup('nope')).toBeNull();
    expect(sessions.lookup('')).toBeNull();
    expect(sessions.lookup('x'.repeat(300))).toBeNull();
  });

  test('destroy evicts synchronously and closes SSE and collab of that session', () => {
    const u = insertUser(db);
    const a = sessions.create(u.id, meta);
    const b = sessions.create(u.id, meta);
    expect(sessions.lookup(a.token)).not.toBeNull();         // cached
    sessions.destroy(a.sessionId);
    expect(sessions.lookup(a.token)).toBeNull();
    expect(sessions.lookup(b.token)).not.toBeNull();
    expect(events.closedSessions).toEqual([a.sessionId]);
    expect(collab.disconnectedSessions).toEqual([a.sessionId]);
  });

  test('destroyAllForUser keeps the current session when asked to', () => {
    const u = insertUser(db);
    const other = insertUser(db);
    const [a, b, c] = [sessions.create(u.id, meta), sessions.create(u.id, meta), sessions.create(u.id, meta)];
    const o = sessions.create(other.id, meta);
    for (const s of [a, b, c, o]) sessions.lookup(s.token);
    sessions.destroyAllForUser(u.id, b.sessionId);
    expect([a, b, c, o].map(s => sessions.lookup(s.token) !== null)).toEqual([false, true, false, true]);
    expect(events.closedSessions.sort()).toEqual([a.sessionId, c.sessionId].sort());
    sessions.destroyAllForUser(u.id);
    expect(sessions.lookup(b.token)).toBeNull();
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM sessions WHERE user_id = ?', u.id)!.n).toBe(0);
  });

  test('disabled users: refused on load; refresh() drops a cached entry', () => {
    const u = insertUser(db);
    const s = sessions.create(u.id, meta);
    expect(sessions.lookup(s.token)).not.toBeNull();
    db.run('UPDATE users SET disabled_at = 1 WHERE id = ?', u.id);
    expect(sessions.lookup(s.token)).not.toBeNull();           // the cache still holds it…
    sessions.refresh(u.id);
    expect(sessions.lookup(s.token)).toBeNull();               // …until the user's entries are dropped
  });

  test('refresh() picks up profile changes', () => {
    const u = insertUser(db, { displayName: 'Old' });
    const s = sessions.create(u.id, meta);
    expect(sessions.lookup(s.token)!.user.displayName).toBe('Old');
    db.run(`UPDATE users SET display_name = 'New' WHERE id = ?`, u.id);
    sessions.refresh(u.id);
    expect(sessions.lookup(s.token)!.user.displayName).toBe('New');
  });

  test('cache entries live 60 s; expiry is enforced; renewal slides at most hourly', () => {
    const u = insertUser(db);
    const s = sessions.create(u.id, meta);
    sessions.lookup(s.token);
    db.run('DELETE FROM sessions WHERE id = ?', s.sessionId);  // behind the cache's back
    expect(sessions.lookup(s.token)).not.toBeNull();
    clock += 61_000;
    expect(sessions.lookup(s.token)).toBeNull();

    const t = sessions.create(u.id, meta);
    const created = clock;
    clock += 30 * 60_000;                                      // 30 min: no write
    sessions.lookup(t.token);
    expect(db.get<{ expires_at: number }>('SELECT expires_at FROM sessions WHERE id = ?', t.sessionId)!.expires_at).toBe(created + 30 * DAY);
    clock += 31 * 60_000;                                      // 61 min after the last use: slide
    sessions.lookup(t.token);
    expect(db.get('SELECT last_used_at, expires_at FROM sessions WHERE id = ?', t.sessionId)).toEqual({ last_used_at: clock, expires_at: clock + 30 * DAY });

    const x = sessions.create(u.id, meta);
    clock += 30 * DAY + 1;
    expect(sessions.lookup(x.token)).toBeNull();
  });

  test('the LRU holds at most 500 entries', () => {
    const u = insertUser(db);
    const tokens = Array.from({ length: SESSION_LRU_MAX + 20 }, () => sessions.create(u.id, meta).token);
    for (const t of tokens) expect(sessions.lookup(t)).not.toBeNull();
    expect(sessions.cacheSize).toBe(SESSION_LRU_MAX);
    sessions.destroyAllForUser(u.id);
    expect(sessions.cacheSize).toBe(0);
  });

  test('a failing collab disconnect does not block logout', () => {
    const u = insertUser(db);
    const failing = new FakeCollabAdmin();
    failing.disconnectSession = () => {
      throw new Error('collab is down');
    };
    const broken = new SqlSessions({ db, events, collab: failing }, { now: () => clock });
    const s = broken.create(u.id, meta);
    expect(() => broken.destroy(s.sessionId)).not.toThrow();
    expect(broken.lookup(s.token)).toBeNull();
  });
});

describe('cookies', () => {
  test('format and parsing', () => {
    expect(sessionCookie('tok', false)).toBe('labtex_sid=tok; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000');
    expect(sessionCookie('tok', true)).toBe('labtex_sid=tok; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure');
    expect(clearSessionCookie(true)).toContain('Max-Age=0');
    expect(readCookie('a=1; labtex_sid=abc-_d; b=2', 'labtex_sid')).toBe('abc-_d');
    expect(readCookie('labtex_sidx=1', 'labtex_sid')).toBeNull();
    expect(readCookie('x="quoted"', 'x')).toBe('quoted');
    expect(readCookie(null, 'x')).toBeNull();
    expect(readCookies('labtex_sid=a; x=1; labtex_sid="b"', 'labtex_sid')).toEqual(['a', 'b']);
  });

  test('a bogus labtex_sid in front of the real one does not shadow it', () => {
    const u = insertUser(db);
    const { token, sessionId } = sessions.create(u.id, meta);
    for (const header of [`labtex_sid=bogus; labtex_sid=${token}`, `labtex_sid=${token}; labtex_sid=bogus`]) {
      expect(sessionFromCookieHeader(sessions, header)).toMatchObject({ token, renewed: false, info: { sessionId } });
    }
    expect(sessionFromCookieHeader(sessions, 'labtex_sid=bogus')).toBeNull();
    expect(sessionFromCookieHeader(sessions, undefined)).toBeNull();
  });

  test('lookupRenewing reports the sliding renewal once per hour', () => {
    const u = insertUser(db);
    const { token } = sessions.create(u.id, meta);
    expect(sessions.lookupRenewing(token)?.renewed).toBe(false);
    clock += 61 * 60_000;
    expect(sessions.lookupRenewing(token)?.renewed).toBe(true);
    expect(sessions.lookupRenewing(token)?.renewed).toBe(false);
  });
});

describe('over HTTP', () => {
  test('a renewed session gets its cookie re-issued; a fresh one and a logged-out one do not', async () => {
    const s = await startTestServer();
    try {
      const u = insertUser(s.deps.db);
      const old = insertSession(s.deps.db, u.id, { now: Date.now() - 29 * DAY, expiresAt: Date.now() + DAY });
      const res = await fetch(`${s.url}/api/events`, { method: 'HEAD', headers: { Cookie: `labtex_sid=bogus; ${old.cookie}` } });
      expect(res.status).toBe(200);
      expect(res.headers.get('Set-Cookie')).toBe(sessionCookie(old.token, false));
      const again = await fetch(`${s.url}/api/events`, { method: 'HEAD', headers: { Cookie: old.cookie } });
      expect(again.headers.get('Set-Cookie')).toBeNull();      // renewed less than an hour ago
      const anonymous = await fetch(`${s.url}/api/events`, { method: 'HEAD' });
      expect(anonymous.headers.get('Set-Cookie')).toBeNull();
    } finally {
      await s.close();
    }
  });
});
