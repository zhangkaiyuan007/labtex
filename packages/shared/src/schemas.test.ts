import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { API_SCHEMAS, DEFAULT_EDITOR_PREFS, EditorPrefsSchema } from './schemas.ts';

const ok = (key: keyof typeof API_SCHEMAS, v: unknown) => API_SCHEMAS[key].safeParse(v).success;

describe('API_SCHEMAS', () => {
  it('has exactly one schema per Api key', () => {
    const apiSource = readFileSync(new URL('./api.ts', import.meta.url), 'utf8');
    const keys = [...apiSource.matchAll(/^\s*'((?:GET|POST|PUT|PATCH|DELETE) [^']+)':/gm)].map(m => m[1]);
    expect(keys.length).toBeGreaterThan(90);
    expect(Object.keys(API_SCHEMAS).sort()).toEqual([...keys].sort());
  });

  it('treats empty requests as {} and rejects stray keys', () => {
    expect(ok('POST /api/auth/logout', {})).toBe(true);
    expect(ok('POST /api/auth/logout', { x: 1 })).toBe(false);
    expect(ok('POST /api/auth/login', { username: 'kai', password: 'pw' })).toBe(true);
    expect(ok('POST /api/auth/login', { username: 'kai', password: 'pw', remember: true })).toBe(false);
  });

  it('coerces query-string numbers and flags for GET', () => {
    const r = API_SCHEMAS['GET /api/topics/:topicId/messages'].safeParse({ before: '120', limit: '50' });
    expect(r.data).toEqual({ before: 120, limit: 50 });
    expect(ok('GET /api/topics/:topicId/messages', { limit: '101' })).toBe(false);
    expect(ok('GET /api/topics/:topicId/messages', { before: '5', after: '9' })).toBe(false);
    expect(ok('GET /api/channels/:channelId/topics', { includeClosed: '1' })).toBe(true);
    expect(ok('GET /api/channels/:channelId/topics', { includeClosed: 'true' })).toBe(false);
    expect(API_SCHEMAS['GET /api/projects/:projectId/builds/:buildId/synctex/pdf'].parse({ page: '2', h: '72.5', v: '100' }))
      .toEqual({ page: 2, h: 72.5, v: 100 });
  });

  it('validates registration', () => {
    const reg = { inviteToken: 't', username: 'kai.zhang', displayName: '张凯', password: 'correct horse' };
    expect(ok('POST /api/auth/register', reg)).toBe(true);
    expect(ok('POST /api/auth/register', { ...reg, password: 'short' })).toBe(false);
    expect(ok('POST /api/auth/register', { ...reg, username: 'Kai' })).toBe(false);
    expect(ok('POST /api/auth/register', { ...reg, colorIndex: 8 })).toBe(false);
  });

  it('validates messages', () => {
    expect(ok('POST /api/topics/:topicId/messages', { body: 'hi', clientNonce: 'n1' })).toBe(true);
    expect(ok('POST /api/topics/:topicId/messages', { body: '  ', clientNonce: 'n1' })).toBe(false);
    expect(ok('POST /api/topics/:topicId/messages', { body: '', clientNonce: 'n1', attachmentIds: [4] })).toBe(true);
    expect(ok('POST /api/topics/:topicId/messages', { body: 'x', clientNonce: 'n1', attachmentIds: Array.from({ length: 11 }, (_, i) => i + 1) })).toBe(false);
    const quote = { projectId: 1, fileId: 2, pathHint: 'main.tex', lineHint: 3, lineEnd: 4, from: 'AQID', to: 'BAUG', quotedText: 'x', section: null };
    expect(ok('POST /api/topics/:topicId/messages', { body: '', clientNonce: 'n2', quote })).toBe(true);
    expect(ok('POST /api/topics/:topicId/messages', { body: '', clientNonce: 'n2', quote: { ...quote, from: 'not base64!' } })).toBe(false);
  });

  it('validates invites against the kind/role/target combinations of the invites table', () => {
    const base = { expiresInHours: 72, maxUses: null };
    expect(ok('POST /api/invites', { ...base, kind: 'site', role: 'member' })).toBe(true);
    expect(ok('POST /api/invites', { ...base, kind: 'site', role: 'member', targetId: 1 })).toBe(false);
    expect(ok('POST /api/invites', { ...base, kind: 'channel', role: 'admin', targetId: 1 })).toBe(true);
    expect(ok('POST /api/invites', { ...base, kind: 'channel', role: 'editor', targetId: 1 })).toBe(false);
    expect(ok('POST /api/invites', { ...base, kind: 'project', role: 'viewer', targetId: 9 })).toBe(true);
    expect(ok('POST /api/invites', { ...base, kind: 'project', role: 'viewer' })).toBe(false);
    expect(ok('POST /api/invites', { ...base, kind: 'project', role: 'owner', targetId: 9 })).toBe(false);
    expect(ok('POST /api/invites', { ...base, kind: 'project', role: 'viewer', targetId: 9, maxUses: 0 })).toBe(false);
  });

  it('normalises and checks project paths', () => {
    const r = API_SCHEMAS['POST /api/projects/:projectId/files'].safeParse({ path: 'e\u0301.tex', kind: 'text', text: '' });
    expect(r.data).toEqual({ path: '\u00e9.tex', kind: 'text', text: '' });
    expect(ok('POST /api/projects/:projectId/files', { path: '../x.tex', kind: 'text' })).toBe(false);
    expect(ok('POST /api/projects/:projectId/files', { path: 'figs', kind: 'folder', text: 'x' })).toBe(false);
    expect(ok('PATCH /api/files/:fileId', { path: 'a//b.tex' })).toBe(false);
  });

  it('validates project settings patches', () => {
    expect(ok('PATCH /api/projects/:projectId', { compiler: 'xelatex', includeOnly: ['chapters/intro'], compileTimeoutMs: null })).toBe(true);
    expect(ok('PATCH /api/projects/:projectId', { includeOnlyBy: 3 })).toBe(false);
    expect(ok('PATCH /api/projects/:projectId', { compileTimeoutMs: 100 })).toBe(false);
    expect(ok('PATCH /api/projects/:projectId', { channelRole: 'owner' })).toBe(false);
  });

  it('validates history cursors; sha fields are only bounded (the handler answers 404 for a malformed one)', () => {
    expect(ok('GET /api/projects/:projectId/history', { before: `1760430000000:${'a'.repeat(40)}`, limit: '20' })).toBe(true);
    expect(ok('GET /api/projects/:projectId/history', { before: '1760430000000' })).toBe(false);
    expect(ok('GET /api/projects/:projectId/history/diff', { from: 'a'.repeat(40), to: 'HEAD' })).toBe(true);
    // A malformed sha must read like an unknown one (404 from history/queries.ts resolveSha), so it passes here…
    expect(ok('GET /api/projects/:projectId/history/diff', { from: 'main', to: 'HEAD' })).toBe(true);
    expect(ok('GET /api/projects/:projectId/history/tree', { sha: '--output=/tmp/x' })).toBe(true);
    expect(ok('POST /api/projects/:projectId/history/restore', { sha: 'A'.repeat(40) })).toBe(true);
    // …within a bound, as a string, with the other fields still checked.
    expect(ok('GET /api/projects/:projectId/history/diff', { from: 'a'.repeat(65), to: 'HEAD' })).toBe(false);
    expect(ok('GET /api/projects/:projectId/history/diff', { from: 'a'.repeat(40) })).toBe(false);
    expect(ok('GET /api/projects/:projectId/history/tree', { sha: 'a'.repeat(40), extra: '1' })).toBe(false);
    expect(ok('POST /api/projects/:projectId/history/restore', { sha: 40 })).toBe(false);
    expect(ok('POST /api/projects/:projectId/history/restore', { sha: 'a'.repeat(40), paths: ['../x'] })).toBe(false);
    expect(ok('GET /api/projects/:projectId/history/commits/:sha', {})).toBe(true);
    expect(ok('GET /api/projects/:projectId/history/commits/:sha', { sha: 'a'.repeat(40) })).toBe(false);
  });

  it('accepts runtime-settings patches and partial editor prefs', () => {
    expect(ok('PATCH /api/admin/settings', { limits: { maxUploadMb: 50 } })).toBe(true);
    expect(ok('PATCH /api/admin/settings', { limits: { maxUploadMb: 0 } })).toBe(false);
    expect(ok('PATCH /api/me', { editorPrefs: { fontSize: 16 } })).toBe(true);
    expect(ok('PATCH /api/me', { editorPrefs: { fontSize: 15 } })).toBe(false);
    expect(ok('PATCH /api/me', { email: null })).toBe(true);
    expect(ok('PATCH /api/me', { email: 'not an email' })).toBe(false);
    expect(EditorPrefsSchema.safeParse(DEFAULT_EDITOR_PREFS).success).toBe(true);
  });

  it('accepts FormData only for multipart routes', () => {
    expect(ok('POST /api/attachments', new FormData())).toBe(true);
    expect(ok('POST /api/attachments', {})).toBe(false);
  });
});
