// §9.5 #13 with WP3's real DocService and Hocuspocus: an idle snapshot credits the person typing in a
// Y document, and restoring one file brings the Y text back while a RelativePosition anchor outside the
// restored span stays attached (restore goes through docs.replaceText: prefix/suffix diff, §7.5).
//
// Restore against WP3's DocService, which keeps folder rows and refuses a file where a folder stands
// (and the reverse): file ↔ folder swaps, a restore that cannot be done (nothing may change), text files
// outside the extension whitelist, and project files git cannot store.

import { readdirSync } from 'node:fs';
import { PATH_PROBLEM_MESSAGES } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { GitHistory } from './service.ts';

const TEXT = 'First paragraph stays.\n\nSecond paragraph, original.\n';

let s: TestServer | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

/** Starts a server with the real modules (WP3's collab included) and a short idle-snapshot delay. */
function realServer(): Promise<TestServer> {
  return startTestServer({ settings: { history: { idleSnapshotMs: 200 } } });
}

describe('history with the real collab module (§9.5 #13) @integration', () => {
  test('idle snapshot credits the typist; a single-file restore keeps an anchor outside the change attached', async () => {
    s = await realServer();
    const alice = await s.createUser();
    const bob = await s.createUser();
    const p = await s.createProject(alice, { files: { 'main.tex': TEXT, 'other.tex': 'other\n' } });
    s.addProjectMember(p.id, bob, 'editor');
    const fileId = p.files.find(f => f.path === 'main.tex')!.id;

    const v1 = await alice.api('POST /api/projects/:projectId/history/snapshot', { projectId: p.id }, { label: 'v1' });
    const base = v1.commit!.sha;

    const B = await s.connectDoc(bob, `file:${fileId}`);
    const anchorFrom = Y.createRelativePositionFromTypeIndex(B.text, 0, 0);
    const anchorTo = Y.createRelativePositionFromTypeIndex(B.text, 'First paragraph'.length, -1);
    const at = B.text.toString().indexOf('original');
    B.text.delete(at, 'original'.length);
    B.text.insert(at, 'rewritten by Bob');
    await waitFor(() => B.provider.unsyncedChanges === 0);

    await waitFor(async () => {
      const r = await alice.api('GET /api/projects/:projectId/history', { projectId: p.id }, {});
      return r.commits[0]?.sha !== base;
    }, 5000, 'idle snapshot');
    const latest = (await alice.api('GET /api/projects/:projectId/history', { projectId: p.id }, {})).commits[0]!;
    expect(latest).toMatchObject({ trigger: 'idle', authorId: bob.id });

    const r = await alice.api('POST /api/projects/:projectId/history/restore', { projectId: p.id }, { sha: base, paths: ['main.tex'] });
    expect(r.restored).toEqual(['main.tex']);
    await waitFor(() => B.text.toString() === TEXT, 5000, 'restored text in the Y document');
    expect(s.deps.docs.getText(fileId)).toBe(TEXT);

    const from = Y.createAbsolutePositionFromRelativePosition(anchorFrom, B.doc);
    const to = Y.createAbsolutePositionFromRelativePosition(anchorTo, B.doc);
    expect(from?.index).toBe(0);
    expect(to?.index).toBe('First paragraph'.length);
    B.destroy();
  });
});

describe('restore with WP3\'s DocService (folder rows, kinds) @integration', () => {
  const tree = (u: TestUser) => ({ userId: u.id, reason: 'tree' as const });

  /** The project's rows, folders with a trailing '/'. */
  function rows(projectId: number): string[] {
    return s!.deps.db.all<{ path: string; kind: string }>(`SELECT path, kind FROM files WHERE project_id = ? ORDER BY path`, projectId)
      .map(r => (r.kind === 'folder' ? `${r.path}/` : r.path));
  }
  async function snapshot(u: TestUser, projectId: number): Promise<string> {
    const r = await u.api('POST /api/projects/:projectId/history/snapshot', { projectId }, {});
    return r.commit!.sha;
  }
  async function triggers(u: TestUser, projectId: number): Promise<string[]> {
    return (await u.api('GET /api/projects/:projectId/history', { projectId }, {})).commits.map(c => c.trigger);
  }

  test('a file ↔ folder swap restores in both directions; the folder row in the way is removed', async () => {
    s = await realServer();
    const alice = await s.createUser();
    const p = await s.createProject(alice, { files: { 'main.tex': TEXT, notes: 'notes as a file\n' } });
    const asFile = await snapshot(alice, p.id);
    await s.deps.docs.deleteFile(p.files.find(f => f.path === 'notes')!.id, tree(alice));
    await s.deps.docs.writeFile(p.id, 'notes/deep/a.tex', { kind: 'text', text: 'in a folder\n' }, tree(alice));
    const asFolder = await snapshot(alice, p.id);

    const r1 = await alice.api('POST /api/projects/:projectId/history/restore', { projectId: p.id }, { sha: asFile });
    expect(r1).toMatchObject({ restored: ['notes'], deleted: ['notes/deep/a.tex'] });
    expect(rows(p.id)).toEqual(['main.tex', 'notes']);

    const r2 = await alice.api('POST /api/projects/:projectId/history/restore', { projectId: p.id }, { sha: asFolder });
    expect(r2).toMatchObject({ restored: ['notes/deep/a.tex'], deleted: ['notes'] });
    expect(rows(p.id)).toEqual(['main.tex', 'notes/', 'notes/deep/', 'notes/deep/a.tex']);
    expect(await triggers(alice, p.id)).toEqual(['restore', 'restore', 'manual', 'manual']);   // no change since each, so no pre-restore
  });

  test('a restore that cannot be done as asked is a 409 and changes nothing', async () => {
    s = await realServer();
    const alice = await s.createUser();
    const p = await s.createProject(alice, { files: { 'main.tex': TEXT, notes: 'notes as a file\n', 'b.tex': 'b1\n' } });
    const v1 = await snapshot(alice, p.id);
    await s.deps.docs.deleteFile(p.files.find(f => f.path === 'notes')!.id, tree(alice));
    await s.deps.docs.writeFile(p.id, 'notes/a.tex', { kind: 'text', text: 'a\n' }, tree(alice));
    await s.deps.docs.replaceText(p.files.find(f => f.path === 'b.tex')!.id, 'b2\n', { userId: alice.id, reason: 'edit' });
    await snapshot(alice, p.id);
    const before = rows(p.id);

    // `notes` was a file then; now the folder holds notes/a.tex, which is not selected.
    const res = await alice.fetch(`/api/projects/${p.id}/history/restore`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha: v1, paths: ['b.tex', 'notes'] }),
    });
    expect(res.status).toBe(409);
    expect((await res.json() as { error: { message: string } }).error.message).toContain('notes/a.tex');
    expect(rows(p.id)).toEqual(before);
    expect(s.deps.docs.getText(p.files.find(f => f.path === 'b.tex')!.id)).toBe('b2\n');
    expect(await triggers(alice, p.id)).toEqual(['manual', 'manual']);

    // Selecting the file in the way too makes it work.
    const ok = await alice.api('POST /api/projects/:projectId/history/restore', { projectId: p.id }, { sha: v1, paths: ['b.tex', 'notes', 'notes/a.tex'] });
    expect(ok).toMatchObject({ restored: ['b.tex', 'notes'], deleted: ['notes/a.tex'] });
    expect(rows(p.id)).toEqual(['b.tex', 'main.tex', 'notes']);
  });

  test('a text file outside the extension whitelist is restored in place and stays text', async () => {
    s = await realServer();
    const alice = await s.createUser();
    const p = await s.createProject(alice, { files: { 'main.tex': TEXT } });
    const made = await alice.fetch(`/api/projects/${p.id}/files`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'README', kind: 'text', text: 'version one\n' }),
    });
    const readme = (await made.json() as { file: { id: number; kind: string } }).file;
    expect(readme.kind).toBe('text');
    const v1 = await snapshot(alice, p.id);
    await s.deps.docs.replaceText(readme.id, 'version two\n', { userId: alice.id, reason: 'edit' });

    const r = await alice.api('POST /api/projects/:projectId/history/restore', { projectId: p.id }, { sha: v1, paths: ['README'] });
    expect(r.restored).toEqual(['README']);
    const row = s.deps.db.get<{ id: number; kind: string }>(`SELECT id, kind FROM files WHERE project_id = ? AND path = 'README'`, p.id);
    expect(row).toEqual({ id: readme.id, kind: 'text' });
    expect(s.deps.docs.getText(readme.id)).toBe('version one\n');
  });

  test('a file under .git/ is refused at the source; one from before that rule does not stop history', async () => {
    s = await realServer();
    const alice = await s.createUser();
    // A paper that already holds such a file (made before shared/paths.ts reserved .git; the factory writes rows directly).
    const p = await s.createProject(alice, { files: { 'main.tex': TEXT, '.git/notes.txt': 'x\n' } });
    const made = await alice.fetch(`/api/projects/${p.id}/files`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '.git/other.txt', kind: 'text', text: 'x\n' }),
    });
    expect(made.status).toBe(422);
    expect((await made.json() as { error: { details: Array<{ message: string }> } }).error.details)
      .toEqual([expect.objectContaining({ message: PATH_PROBLEM_MESSAGES.git_dir })]);
    const v1 = await snapshot(alice, p.id);
    await s.deps.docs.replaceText(p.files.find(f => f.path === 'main.tex')!.id, `${TEXT}more\n`, { userId: alice.id, reason: 'edit' });
    const v2 = await snapshot(alice, p.id);
    expect(v2).not.toBe(v1);
    expect(await s.deps.history.ensureSnapshot(p.id)).toBe(v2);
    const tree = await alice.api('GET /api/projects/:projectId/history/tree', { projectId: p.id }, { sha: v2 });
    expect(tree.entries.map(e => e.path)).toEqual(['main.tex']);
    const h = s.deps.history as GitHistory;
    expect(readdirSync(h.repos.dir(p.id)).filter(n => n.startsWith('fast_import_crash'))).toEqual([]);

    const r = await alice.api('POST /api/projects/:projectId/history/restore', { projectId: p.id }, { sha: v1 });
    expect(r.deleted).toEqual([]);
    expect(rows(p.id)).toContain('.git/notes.txt');
  });
});
