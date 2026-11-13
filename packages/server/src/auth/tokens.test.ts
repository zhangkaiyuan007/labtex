// Personal access tokens (§7.6; GET|POST /api/me/tokens, DELETE /api/me/tokens/:tokenId; AuthService.verifyAccessToken).

import './test-isolation.ts';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { errorOf, startAuthTestServer, type AuthTestServer } from './test-helpers.ts';
import { hasScope, MAX_TOKENS_PER_USER, TOKEN_FAILURES_PER_MIN } from './tokens.ts';

let t: AuthTestServer;

beforeAll(async () => {
  t = await startAuthTestServer();
});
afterAll(async () => {
  await t?.close();
});

describe('personal access tokens', () => {
  test('create shows the secret once; the list never does; verify finds the owner; revoke ends it', async () => {
    const u = await t.s.createUser();
    const { token, secret } = await u.api('POST /api/me/tokens', {}, { name: '  laptop  ', scopes: ['mcp', 'git:write'] });
    expect(secret).toMatch(/^ltx_[A-Za-z0-9_-]{43}$/);
    expect(token).toMatchObject({ name: 'laptop', scopes: ['git:write', 'mcp'], lastUsedAt: null });

    const listed = await u.api('GET /api/me/tokens', {});
    expect(listed.tokens).toEqual([token]);
    expect(JSON.stringify(listed)).not.toContain(secret);
    const stored = t.s.deps.db.get<{ token_hash: Uint8Array }>(`SELECT token_hash FROM access_tokens WHERE id = ?`, token.id)!;
    expect(Buffer.from(stored.token_hash).toString('utf8')).not.toContain(secret.slice(4));

    const info = t.s.deps.auth.verifyAccessToken(secret, '203.0.113.1');
    expect(info).toMatchObject({ tokenId: token.id, userId: u.id, scopes: ['git:write', 'mcp'] });
    expect(info?.user.username).toBe(u.username);
    expect((await u.api('GET /api/me/tokens', {})).tokens[0]!.lastUsedAt).not.toBeNull();

    await u.api('DELETE /api/me/tokens/:tokenId', { tokenId: token.id });
    expect(t.s.deps.auth.verifyAccessToken(secret, '203.0.113.1')).toBeNull();
    expect((await u.api('GET /api/me/tokens', {})).tokens).toEqual([]);
    const again = await u.fetch(`/api/me/tokens/${token.id}`, { method: 'DELETE' });
    expect(again.status).toBe(404);
  });

  test('one cannot see or revoke another person’s tokens', async () => {
    const a = await t.s.createUser();
    const b = await t.s.createUser();
    const { token, secret } = await a.api('POST /api/me/tokens', {}, { name: 'a', scopes: ['git:read'] });
    expect((await b.api('GET /api/me/tokens', {})).tokens).toEqual([]);
    expect((await b.fetch(`/api/me/tokens/${token.id}`, { method: 'DELETE' })).status).toBe(404);
    expect(t.s.deps.auth.verifyAccessToken(secret, null)?.userId).toBe(a.id);
  });

  test('a disabled owner’s tokens stop working at once', async () => {
    const admin = await t.s.createUser({ siteRole: 'admin' });
    const u = await t.s.createUser();
    const { secret } = await u.api('POST /api/me/tokens', {}, { name: 'x', scopes: ['mcp'] });
    expect(t.s.deps.auth.verifyAccessToken(secret, null)).not.toBeNull();
    await admin.api('PATCH /api/admin/users/:userId', { userId: u.id }, { disabled: true });
    expect(t.s.deps.auth.verifyAccessToken(secret, null)).toBeNull();
  });

  test('validation: a name, at least one known scope, no repeats; at most MAX_TOKENS_PER_USER live tokens', async () => {
    const u = await t.s.createUser();
    for (const bad of [{ name: '', scopes: ['mcp'] }, { name: 'x', scopes: [] }, { name: 'x', scopes: ['admin'] },
      { name: 'x', scopes: ['mcp', 'mcp'] }, { name: 'x'.repeat(65), scopes: ['mcp'] }]) {
      const r = await u.fetch('/api/me/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bad) });
      expect(r.status, JSON.stringify(bad)).toBe(422);
    }
    for (let i = 0; i < MAX_TOKENS_PER_USER; i++) await u.api('POST /api/me/tokens', {}, { name: `t${i}`, scopes: ['git:read'] });
    const over = await u.fetch('/api/me/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'one more', scopes: ['git:read'] }),
    });
    expect(over.status).toBe(403);
    expect((await errorOf(over)).code).toBe('limit_reached');
  });

  test('guessing: an IP with too many wrong tokens is refused for the rest of the minute, even with a right one', async () => {
    const u = await t.s.createUser();
    const { secret } = await u.api('POST /api/me/tokens', {}, { name: 'x', scopes: ['git:read'] });
    const ip = '198.51.100.7';
    for (let i = 0; i < TOKEN_FAILURES_PER_MIN; i++) expect(t.s.deps.auth.verifyAccessToken(`ltx_${'a'.repeat(43)}`, ip)).toBeNull();
    expect(() => t.s.deps.auth.verifyAccessToken(secret, ip)).toThrow(expect.objectContaining({ code: 'rate_limited' }));
    // Other addresses are not affected.
    expect(t.s.deps.auth.verifyAccessToken(secret, '198.51.100.8')?.userId).toBe(u.id);
  });

  test('git:write includes git:read; mcp is separate', () => {
    expect(hasScope(['git:write'], 'git:read')).toBe(true);
    expect(hasScope(['git:read'], 'git:write')).toBe(false);
    expect(hasScope(['git:write'], 'mcp')).toBe(false);
    expect(hasScope(['mcp'], 'mcp')).toBe(true);
  });
});
