// The signed-in user's own account (§4.4 #5–11).

import './test-isolation.ts';
import { DEFAULT_EDITOR_PREFS } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { insertSession } from '../testing/factories.ts';
import { DICTIONARY_MAX_WORDS } from './routes/me.ts';
import { errorOf, fetchWithCookie, login, sessionTokenOf, startAuthTestServer, VALID_PASSWORD, type AuthTestServer } from './test-helpers.ts';
import { parseEditorPrefs } from './users.ts';

let t: AuthTestServer;

beforeAll(async () => {
  t = await startAuthTestServer();
});
afterAll(async () => {
  await t?.close();
});

function patchMe(u: { fetch: (p: string, i?: RequestInit) => Promise<Response> }, body: unknown) {
  return u.fetch('/api/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

describe('PATCH /api/me', () => {
  test('changes name, email and colour; merges editor preferences; the session’s cached user follows', async () => {
    const u = await t.s.createUser({ displayName: 'Before', colorIndex: 1 });
    await u.api('GET /api/auth/me', {});                               // cache the session (LRU)
    const r1 = await u.api('PATCH /api/me', {}, { displayName: '  张三  ', email: 'zhang@example.org', colorIndex: 4, editorPrefs: { fontSize: 18, keymap: 'emacs' } });
    expect(r1.user).toMatchObject({ displayName: '张三', email: 'zhang@example.org', colorIndex: 4 });
    expect(r1.user.editorPrefs).toMatchObject({ fontSize: 18, keymap: 'emacs', theme: 'system', sendOnEnter: true });
    const r2 = await u.api('PATCH /api/me', {}, { editorPrefs: { theme: 'dark' }, email: null });
    expect(r2.user.editorPrefs).toMatchObject({ fontSize: 18, keymap: 'emacs', theme: 'dark' });
    expect(r2.user.email).toBeNull();
    expect(t.s.deps.sessions.lookup(u.token)?.user).toMatchObject({ displayName: '张三', colorIndex: 4 });
  });

  test('validation: unknown preference values, bad colours and unknown keys are 422', async () => {
    const u = await t.s.createUser();
    for (const bad of [{ colorIndex: 9 }, { editorPrefs: { fontSize: 15 } }, { editorPrefs: { theme: 'sepia' } }, { email: 'not-an-email' },
      { displayName: '' }, { siteRole: 'admin' }, { editorPrefs: { keymap: 'vim' } }]) {
      expect((await patchMe(u, bad)).status, JSON.stringify(bad)).toBe(422);
    }
  });
});

describe('stored preferences', () => {
  test('a stored keymap \'vim\' (no longer an option, D9) reads as \'default\'; the other preferences are kept', async () => {
    const u = await t.s.createUser();
    t.s.deps.db.run(`UPDATE users SET editor_prefs = ? WHERE id = ?`,
      JSON.stringify({ keymap: 'vim', fontSize: 18, theme: 'dark', sendOnEnter: false }), u.id);
    const { user } = await u.api('GET /api/auth/me', {});
    expect(user.editorPrefs).toEqual({ ...DEFAULT_EDITOR_PREFS, keymap: 'default', fontSize: 18, theme: 'dark', sendOnEnter: false });
    // A later change of another preference stores the cleaned value.
    await u.api('PATCH /api/me', {}, { editorPrefs: { fontSize: 20 } });
    expect(JSON.parse(t.s.deps.db.get<{ p: string }>(`SELECT editor_prefs AS p FROM users WHERE id = ?`, u.id)!.p))
      .toMatchObject({ keymap: 'default', fontSize: 20, theme: 'dark' });
  });

  test('parseEditorPrefs: each key on its own; broken JSON gives the defaults', () => {
    expect(parseEditorPrefs(JSON.stringify({ keymap: 'vim', lineHeight: 'wide' }))).toEqual({ ...DEFAULT_EDITOR_PREFS, lineHeight: 'wide' });
    expect(parseEditorPrefs(JSON.stringify({ keymap: 'emacs', fontSize: 15 }))).toEqual({ ...DEFAULT_EDITOR_PREFS, keymap: 'emacs' });
    expect(parseEditorPrefs('{')).toEqual(DEFAULT_EDITOR_PREFS);
  });
});

describe('POST /api/me/password', () => {
  test('needs the current password; afterwards every other session of the user is signed out', async () => {
    const u = await t.s.createUser();
    const other = t.s.newSession(u);
    expect((await other.fetch('/api/auth/me')).status).toBe(200);
    const wrong = await errorOf(await u.fetch('/api/me/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oldPassword: 'wrong-wrong', newPassword: VALID_PASSWORD }),
    }));
    expect(wrong).toMatchObject({ status: 422, details: [{ path: ['oldPassword'] }] });
    const same = await errorOf(await u.fetch('/api/me/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oldPassword: u.password, newPassword: u.password }),
    }));
    expect(same).toMatchObject({ status: 422, details: [{ path: ['newPassword'] }] });

    await u.api('POST /api/me/password', {}, { oldPassword: u.password, newPassword: VALID_PASSWORD });
    expect((await other.fetch('/api/auth/me')).status).toBe(401);       // immediately, not after the LRU's 60 s
    expect((await u.fetch('/api/auth/me')).status).toBe(200);
    expect(t.fakes.collab.disconnectedSessions).toContain(other.sessionId);
    expect((await login(t.s, u.username, u.password)).status).toBe(401);
    expect((await login(t.s, u.username, VALID_PASSWORD)).status).toBe(200);
  });

  test('clears must_change_password', async () => {
    const u = await t.s.createUser();
    t.s.deps.db.run(`UPDATE users SET must_change_password = 1 WHERE id = ?`, u.id);
    expect((await u.api('GET /api/auth/me', {})).user.mustChangePassword).toBe(true);
    await u.api('POST /api/me/password', {}, { oldPassword: u.password, newPassword: VALID_PASSWORD });
    expect((await u.api('GET /api/auth/me', {})).user.mustChangePassword).toBe(false);
  });
});

describe('sessions (devices list)', () => {
  test('lists the live sessions, marks the current one; a device can be signed out; others’ sessions are 404', async () => {
    const u = await t.s.createUser();
    const res = await login(t.s, u.username, u.password, { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0' });
    const token = sessionTokenOf(res)!;
    insertSession(t.s.deps.db, u.id, { expiresAt: Date.now() - 1 });     // expired: not listed
    const list = (await (await fetchWithCookie(t.s, '/api/me/sessions', token)).json()) as { sessions: Array<{ id: number; current: boolean; userAgent: string; ip: string }> };
    expect(list.sessions).toHaveLength(2);
    const current = list.sessions.find(s => s.current)!;
    expect(current).toMatchObject({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0', ip: '127.0.0.1' });
    expect(list.sessions.find(s => !s.current)!.id).toBe(u.sessionId);

    const stranger = await t.s.createUser();
    expect((await stranger.fetch(`/api/me/sessions/${u.sessionId}`, { method: 'DELETE' })).status).toBe(404);
    expect((await fetchWithCookie(t.s, `/api/me/sessions/${u.sessionId}`, token, { method: 'DELETE' })).status).toBe(200);
    expect((await u.fetch('/api/auth/me')).status).toBe(401);
    expect(t.fakes.collab.disconnectedSessions).toContain(u.sessionId);

    // Signing out the current device clears the cookie too.
    const del = await fetchWithCookie(t.s, `/api/me/sessions/${current.id}`, token, { method: 'DELETE' });
    expect(del.headers.getSetCookie().some(c => c.startsWith('labtex_sid=;'))).toBe(true);
    expect((await fetchWithCookie(t.s, '/api/auth/me', token)).status).toBe(401);
  });
});

describe('personal dictionary', () => {
  test('add (idempotent), list sorted, remove; Unicode words; malformed words are 404', async () => {
    const u = await t.s.createUser();
    for (const w of ['labtex', 'Overleaf', '协同', 'labtex']) {
      expect((await u.fetch(`/api/me/dictionary/${encodeURIComponent(w)}`, { method: 'PUT' })).status).toBe(200);
    }
    expect((await u.api('GET /api/me/dictionary', {})).words).toEqual(['Overleaf', 'labtex', '协同']);
    expect((await u.fetch(`/api/me/dictionary/${encodeURIComponent('协同')}`, { method: 'DELETE' })).status).toBe(200);
    expect((await u.fetch('/api/me/dictionary/missing', { method: 'DELETE' })).status).toBe(200);
    expect((await u.api('GET /api/me/dictionary', {})).words).toEqual(['Overleaf', 'labtex']);
    expect((await u.fetch(`/api/me/dictionary/${encodeURIComponent('two words')}`, { method: 'PUT' })).status).toBe(404);
    expect((await u.fetch(`/api/me/dictionary/${'x'.repeat(65)}`, { method: 'PUT' })).status).toBe(404);
    // Another user's dictionary is separate.
    const v = await t.s.createUser();
    expect((await v.api('GET /api/me/dictionary', {})).words).toEqual([]);
  });

  test(`at most ${DICTIONARY_MAX_WORDS} words`, async () => {
    const u = await t.s.createUser();
    t.s.deps.db.tx(() => {
      for (let i = 0; i < DICTIONARY_MAX_WORDS; i++) t.s.deps.db.run(`INSERT INTO user_dictionary(user_id, word) VALUES (?, ?)`, u.id, `w${i}`);
    });
    expect((await errorOf(await u.fetch('/api/me/dictionary/onemore', { method: 'PUT' }))).code).toBe('limit_reached');
    expect((await u.fetch('/api/me/dictionary/w1', { method: 'PUT' })).status).toBe(200);   // already there: fine
  });
});
