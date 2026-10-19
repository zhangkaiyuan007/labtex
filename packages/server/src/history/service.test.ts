// HistoryService against real git and SQLite, with WP0's fakes for documents, events and channels
// (ARCH §11 WP6 acceptance).

import { existsSync, readdirSync } from 'node:fs';
import type { CommitView } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EMPTY_TREE_SHA } from './git.ts';
import { diffCommits, listCommits, treeOf } from './queries.ts';
import { GitHistory } from './service.ts';
import { historyKit, type HistoryKit } from './testkit.ts';

const MAIN = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\section{Intro}',
  'Hello.',
  '\\section{Related work}',
  'Others did things.',
  '\\section{Method}',
  '\\subsection{Data}',
  'We use data.',
  '\\subsection{Setup}',
  'We run each configuration',
  'with a single seed.',
  '\\section{Results}',
  'Numbers.',
  '\\end{document}',
  '',
].join('\n');

let k: HistoryKit;

afterEach(async () => {
  vi.useRealTimers();
  await k?.close();
});

function fileId(projectId: number, path: string): number {
  const id = k.docs.fileId(projectId, path);
  if (id === null) throw new Error(`no ${path}`);
  return id;
}

function commits(projectId: number): CommitView[] {
  return listCommits(k.history, projectId, { limit: 100 }).commits;
}

describe('snapshots and attribution', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  test('author and Co-authored-by trailers read back with %(trailers); <1 % is left out', async () => {
    const alice = k.user({ displayName: 'Alice Wang', email: 'alice@lab.org' });
    const bob = k.user({ displayName: 'Bob Li', email: null, username: 'bobli' });
    const carol = k.user({ displayName: 'Carol' });
    const p = await k.project(alice, { 'main.tex': MAIN });
    const first = await k.history.snapshot(p, 'import', { by: alice.id });
    expect(first).toMatchObject({ trigger: 'import', authorId: alice.id, parentSha: null, filesChanged: 1 });

    const main = fileId(p, 'main.tex');
    k.docs.edit(main, `${MAIN}${'b'.repeat(300)}`, bob.id);       // bob: 300
    k.docs.edit(main, `${MAIN}${'b'.repeat(300)}${'a'.repeat(100)}`, alice.id);   // alice: 100
    k.docs.edit(main, `${MAIN}${'b'.repeat(300)}${'a'.repeat(100)}c`, carol.id);  // carol: 1 (< 1 % of 401)
    const c = await k.history.snapshot(p, 'idle');
    expect(c).toMatchObject({ authorId: bob.id, coauthorIds: [alice.id], parentSha: first!.sha, trigger: 'idle' });

    expect(k.git(p, ['log', '-1', '--format=%an <%ae>', c!.sha]).trim()).toBe('Bob Li <bobli@users.labtex.invalid>');
    expect(k.git(p, ['log', '-1', '--format=%cn <%ce>', c!.sha]).trim()).toBe('labtex <labtex@localhost.invalid>');
    expect(k.git(p, ['log', '-1', '--format=%(trailers:key=Co-authored-by,valueonly)', c!.sha]).trim()).toBe('Alice Wang <alice@lab.org>');
    expect(k.git(p, ['log', '-1', '--format=%(trailers:key=Labtex-Trigger,valueonly)', c!.sha]).trim()).toBe('idle');
    expect(k.git(p, ['log', '-1', '--format=%s', c!.sha]).trim()).toBe('Snapshot: 1 file changed');
  });

  test('a system snapshot without people is authored by the committer', async () => {
    const owner = k.user();
    const p = await k.project(owner, { 'main.tex': MAIN });
    const c = await k.history.snapshot(p, 'import');
    expect(c!.authorId).toBeNull();
    expect(k.git(p, ['log', '-1', '--format=%an <%ae>']).trim()).toBe('labtex <labtex@localhost.invalid>');
  });

  test('no changes: no commit for idle (dirty flag cleared); a labelled manual snapshot labels HEAD', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const head = (await k.history.snapshot(p, 'import'))!;
    k.docs.edit(fileId(p, 'main.tex'), MAIN, u.id);   // a change event, same content
    expect(k.history.dirtySince(p)).not.toBeNull();
    expect(await k.history.snapshot(p, 'idle')).toBeNull();
    expect(k.history.dirtySince(p)).toBeNull();
    expect(commits(p)).toHaveLength(1);

    const labelled = await k.history.snapshot(p, 'manual', { label: '投稿版', by: u.id });
    expect(labelled).toMatchObject({ sha: head.sha, label: '投稿版' });
    expect(commits(p)).toHaveLength(1);
    expect(k.channels.callsOf('postSystem').map(([, ev]) => ev)).toEqual([
      { type: 'version_labeled', projectId: p, sha: head.sha, label: '投稿版', by: u.id },
    ]);
    expect(await k.history.snapshot(p, 'manual', { by: u.id })).toBeNull();
  });

  test('each commit is published as history.commit to the project audience', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const c = await k.history.snapshot(p, 'import');
    expect(k.events.published.at(-1)).toMatchObject({
      ev: { type: 'history.commit', projectId: p, commit: c }, audience: { kind: 'project', projectId: p },
    });
  });

  test('a deleted file is a D; numstat and filesChanged count it', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'old.tex': 'one\ntwo\n' });
    const first = (await k.history.snapshot(p, 'import'))!;
    await k.docs.deleteFile(fileId(p, 'old.tex'), { userId: u.id, reason: 'tree' });
    const c = (await k.history.snapshot(p, 'idle'))!;
    expect(c).toMatchObject({ filesChanged: 1, additions: 0, deletions: 2, authorId: u.id });
    const files = await diffCommits(k.history, p, { from: first.sha, to: c.sha });
    expect(files).toEqual([{ path: 'old.tex', oldPath: null, status: 'D', binary: false, tooLarge: false, oldSize: null, newSize: null,
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: [{ t: '-', s: 'one' }, { t: '-', s: 'two' }] }] }]);
    expect(k.git(p, ['ls-tree', '-r', '--name-only', c.sha]).trim()).toBe('main.tex');
  });

  test('sections: a change inside §3.2 gives ["3.2 Setup"]', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'refs.bib': '@book{x}\n' });
    await k.history.snapshot(p, 'import');
    k.docs.edit(fileId(p, 'main.tex'), MAIN.replace('with a single seed.', 'with three random seeds.'), u.id);
    k.docs.edit(fileId(p, 'refs.bib'), '@book{y}\n', u.id);
    const c = (await k.history.snapshot(p, 'idle'))!;
    expect(c.sections).toEqual(['3.2 Setup']);
    expect(c).toMatchObject({ filesChanged: 2, additions: 2, deletions: 2 });
  });

  test('sections are numbered across the main file\'s \\input tree, as the outline shows them; a removed include renumbers', async () => {
    const u = k.user();
    const main = '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nHi.\n\\input{sections/method}\n\\end{document}\n';
    const method = '\\section{Method}\n\\subsection{Setup}\nWe run each configuration once.\n';
    const p = await k.project(u, { 'main.tex': main, 'sections/method.tex': method, 'notes.tex': '\\section{Notes}\nx\n' });
    await k.history.snapshot(p, 'import');
    k.docs.edit(fileId(p, 'sections/method.tex'), method.replace('once', 'three times'), u.id);
    k.docs.edit(fileId(p, 'notes.tex'), '\\section{Notes}\ny\n', u.id);
    const c = (await k.history.snapshot(p, 'idle'))!;
    // Not "1.1 Setup": the chapter file continues after the main file's Intro. notes.tex is not included: by title.
    expect(c.sections).toEqual(['Notes', '2.1 Setup']);   // git's path order
    // Intro gone from the main file: the old lines are numbered in the old document, the new ones in the new.
    k.docs.edit(fileId(p, 'main.tex'), main.replace('\\section{Intro}\nHi.\n', ''), u.id);
    k.docs.edit(fileId(p, 'sections/method.tex'), method.replace('once', 'twice'), u.id);
    const d = (await k.history.snapshot(p, 'idle'))!;
    expect(d.sections).toEqual(['1 Intro', '2.1 Setup', '1.1 Setup']);   // per hunk: the old lines' label, then the new
  });

  test('binary files round-trip; the diff reports their sizes', async () => {
    const u = k.user();
    const v1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0xff, 0x0a, 0x0d]);
    const v2 = new Uint8Array(3000).map((_, i) => (i * 7) % 256);
    const p = await k.project(u, { 'main.tex': MAIN, 'figs/fig 1.png': v1 });
    const first = (await k.history.snapshot(p, 'import'))!;
    await k.docs.writeFile(p, 'figs/fig 1.png', { kind: 'binary', bytes: v2, mime: 'image/png' }, { userId: u.id, reason: 'upload' });
    const second = (await k.history.snapshot(p, 'idle'))!;

    const [d] = await diffCommits(k.history, p, { from: first.sha, to: second.sha });
    expect(d).toMatchObject({ path: 'figs/fig 1.png', status: 'M', binary: true, oldSize: v1.length, newSize: v2.length, hunks: [] });
    const added = await diffCommits(k.history, p, { from: EMPTY_TREE_SHA, to: first.sha });
    expect(added.find(f => f.path === 'figs/fig 1.png')).toMatchObject({ status: 'A', binary: true, oldSize: null, newSize: v1.length });

    const tree = await treeOf(k.history, p, first.sha, 4);
    expect(tree).toEqual([{ path: 'figs/fig 1.png', kind: 'binary', size: v1.length }, { path: 'main.tex', kind: 'text', size: Buffer.byteLength(MAIN) }]);

    const r = await k.history.restore(p, first.sha, null, u.id);
    expect(r.restored).toEqual(['figs/fig 1.png']);
    const snap = k.docs.getProjectSnapshot(p);
    const fig = snap.files.find(f => f.path === 'figs/fig 1.png')!;
    expect(new Uint8Array(await k.docs.readBytes(fig))).toEqual(v1);
  });

  test('renames are detected by the diff', async () => {
    const u = k.user();
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');
    const p = await k.project(u, { 'main.tex': MAIN, 'a.tex': body });
    const first = (await k.history.snapshot(p, 'import'))!;
    await k.docs.writeFile(p, 'chapters/b.tex', { kind: 'text', text: `${body}line 20\n` }, { userId: u.id, reason: 'tree' });
    await k.docs.deleteFile(fileId(p, 'a.tex'), { userId: u.id, reason: 'tree' });
    const second = (await k.history.snapshot(p, 'idle'))!;
    const files = await diffCommits(k.history, p, { from: first.sha, to: 'HEAD' });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: 'chapters/b.tex', oldPath: 'a.tex', status: 'R', binary: false });
    expect(files[0]!.hunks.flatMap(h => h.lines.filter(l => l.t === '+'))).toEqual([{ t: '+', s: 'line 20' }]);
    // The commit index itself counts without rename detection (§7.4).
    expect(second.filesChanged).toBe(2);
  });

  test('paths with spaces, CJK and quotes commit and restore', async () => {
    const u = k.user();
    const files = { 'main.tex': MAIN, 'my chapter.tex': 'space\n', '章节/引言.tex': '中文\n', '"quoted".tex': 'q\n', "it's \"x\".bib": 'b\n' };
    const p = await k.project(u, files);
    const first = (await k.history.snapshot(p, 'import'))!;
    expect(first.filesChanged).toBe(5);
    for (const path of Object.keys(files)) k.docs.edit(fileId(p, path), 'changed\n', u.id);
    const second = (await k.history.snapshot(p, 'idle'))!;
    expect(second.filesChanged).toBe(5);
    const diff = await diffCommits(k.history, p, { from: first.sha, to: second.sha });
    expect(diff.map(d => d.path).sort()).toEqual(Object.keys(files).sort());

    const r = await k.history.restore(p, first.sha, null, u.id);
    expect(r.restored.sort()).toEqual(Object.keys(files).sort());
    for (const [path, text] of Object.entries(files)) expect(k.docs.getText(fileId(p, path))).toBe(text);
  });

  test('concurrent snapshots are serialised into one line of history', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const main = fileId(p, 'main.tex');
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => {
      k.docs.edit(main, `${MAIN}% edit ${i}\n`, u.id);
      return k.history.snapshot(p, 'manual', { by: u.id });
    }));
    // The first snapshot already contains the last edit; the rest find nothing new.
    const made = results.filter((c): c is CommitView => c !== null);
    expect(made).toHaveLength(1);

    const more = await Promise.all([0, 1, 2].map(async i => {
      await new Promise(r => setTimeout(r, i * 5));
      k.docs.edit(main, `${MAIN}% round two ${i}\n`, u.id);
      return k.history.snapshot(p, 'manual', { by: u.id });
    }));
    const all = commits(p).reverse();
    for (let i = 1; i < all.length; i++) expect(all[i]!.parentSha).toBe(all[i - 1]!.sha);
    expect(k.git(p, ['rev-list', '--count', 'main']).trim()).toBe(String(all.length));
    expect(more.filter(Boolean).length).toBeGreaterThanOrEqual(1);
  });
});

describe('ensureSnapshot (anchor)', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  test('dirty → takes an anchor snapshot; clean → returns the head without a commit', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const head = (await k.history.snapshot(p, 'import'))!.sha;
    expect(await k.history.ensureSnapshot(p)).toBe(head);
    expect(commits(p)).toHaveLength(1);

    k.docs.edit(fileId(p, 'main.tex'), `${MAIN}quoted text\n`, u.id);
    const sha = await k.history.ensureSnapshot(p);
    expect(sha).not.toBe(head);
    expect(commits(p)[0]).toMatchObject({ sha, trigger: 'anchor', authorId: u.id });
    expect(k.git(p, ['show', `${sha}:main.tex`])).toContain('quoted text');
    expect(await k.history.ensureSnapshot(p)).toBe(sha);
  });

  test('a project with content but no snapshot gets one; an empty project returns null', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const sha = await k.history.ensureSnapshot(p);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(commits(p)[0]!.trigger).toBe('anchor');
    const empty = await k.project(u, {});
    expect(await k.history.ensureSnapshot(empty)).toBeNull();
  });

  test('waits for a snapshot in progress and sees edits made meanwhile', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const main = fileId(p, 'main.tex');
    const running = k.history.snapshot(p, 'import');
    await new Promise(r => setImmediate(r));                   // the import has read its snapshot and is in git now
    k.docs.edit(main, `${MAIN}typed while git ran\n`, u.id);
    const sha = await k.history.ensureSnapshot(p);
    const first = await running;
    expect(sha).not.toBe(first!.sha);
    expect(k.git(p, ['show', `${sha}:main.tex`])).toContain('typed while git ran');
  });
});

describe('restore', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  test('change → snapshot → change → restore: text is back, pre-restore and restore commits exist', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'extra.tex': 'extra\n' });
    const main = fileId(p, 'main.tex');
    await k.history.snapshot(p, 'import');
    k.docs.edit(main, MAIN.replace('Hello.', 'Hello, world.'), u.id);
    const target = (await k.history.snapshot(p, 'manual', { by: u.id }))!;
    const wanted = k.docs.getText(main);
    k.docs.edit(main, MAIN.replace('Hello.', 'Something else entirely.'), u.id);
    await k.docs.writeFile(p, 'new.tex', { kind: 'text', text: 'new\n' }, { userId: u.id, reason: 'tree' });

    const r = await k.history.restore(p, target.sha, null, u.id);
    expect(k.docs.getText(main)).toBe(wanted);
    expect(k.docs.fileId(p, 'new.tex')).toBeNull();
    expect(r).toMatchObject({ restored: ['main.tex'], deleted: ['new.tex'] });
    const list = commits(p);
    expect(list.map(c => c.trigger)).toEqual(['restore', 'pre-restore', 'manual', 'import']);
    expect(list[0]).toMatchObject({ label: `Restore ${target.sha.slice(0, 7)}`, sha: r.commit.sha, authorId: u.id });
    expect(k.git(p, ['show', `${list[1]!.sha}:main.tex`])).toContain('Something else entirely.');   // nothing is lost
    expect(k.git(p, ['diff', '--stat', target.sha, r.commit.sha]).trim()).toBe('');

    expect(k.channels.callsOf('postSystem').map(([, ev]) => ev)).toContainEqual(
      { type: 'history_restored', projectId: p, sha: target.sha, paths: null, by: u.id });
    expect(k.db.get<{ action: string; target: string }>(`SELECT action, target FROM audit_log WHERE action = 'history.restore'`))
      .toEqual({ action: 'history.restore', target: `project:${p}` });
  });

  test('restoring selected paths leaves the others alone; a path absent from the version is deleted', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'a.tex': 'a1\n', 'b.tex': 'b1\n' });
    const v1 = (await k.history.snapshot(p, 'import'))!;
    k.docs.edit(fileId(p, 'a.tex'), 'a2\n', u.id);
    k.docs.edit(fileId(p, 'b.tex'), 'b2\n', u.id);
    await k.docs.writeFile(p, 'c.tex', { kind: 'text', text: 'c\n' }, { userId: u.id, reason: 'tree' });
    await k.history.snapshot(p, 'idle');

    const r = await k.history.restore(p, v1.sha, ['a.tex', 'c.tex'], u.id);
    expect(r).toMatchObject({ restored: ['a.tex'], deleted: ['c.tex'] });
    expect(k.docs.getText(fileId(p, 'a.tex'))).toBe('a1\n');
    expect(k.docs.getText(fileId(p, 'b.tex'))).toBe('b2\n');
    expect(k.channels.callsOf('postSystem').at(-1)![1]).toEqual(
      { type: 'history_restored', projectId: p, sha: v1.sha, paths: ['a.tex', 'c.tex'], by: u.id });
  });

  test('the main file is never deleted by a whole-project restore', async () => {
    const u = k.user();
    const p = await k.project(u, { 'old-main.tex': 'x\n' });
    const v1 = (await k.history.snapshot(p, 'import'))!;
    await k.docs.writeFile(p, 'main.tex', { kind: 'text', text: MAIN }, { userId: u.id, reason: 'tree' });
    k.docs.setMainPath(p, 'main.tex');
    const r = await k.history.restore(p, v1.sha, null, u.id);
    expect(r.deleted).toEqual([]);
    expect(k.docs.fileId(p, 'main.tex')).not.toBeNull();
  });

  test('restoring to the current content still answers with the head', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const v1 = (await k.history.snapshot(p, 'import'))!;
    const r = await k.history.restore(p, v1.sha, null, u.id);
    expect(r).toEqual({ commit: v1, restored: [], deleted: [] });
  });

  test('an unknown sha is a 404', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    await expect(k.history.restore(p, 'f'.repeat(40), null, u.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(k.history.restore(p, '--output=/tmp/x', null, u.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

// fast-import applies file commands in order, so a path that turned from a file into a folder (or back)
// within one period must be deleted before the new path is written.
describe('a path changing between file and folder', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  const tree = { userId: null, reason: 'tree' } as const;

  /** HEAD's tree, the live files and history_state.tree_files all list `expected`. */
  function expectConsistent(projectId: number, expected: string[]): void {
    const head = k.git(projectId, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean).sort();
    const live = k.docs.getProjectSnapshot(projectId).files.map(f => f.path).sort();
    const state = k.db.get<{ tree_files: string }>('SELECT tree_files FROM history_state WHERE project_id = ?', projectId)!;
    expect(head).toEqual(expected);
    expect(live).toEqual(expected);
    expect(Object.keys(JSON.parse(state.tree_files) as Record<string, string>).sort()).toEqual(expected);
  }

  test('file → folder in one snapshot', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'fig': 'a file\n' });
    await k.history.snapshot(p, 'import');
    await k.docs.deleteFile(fileId(p, 'fig'), tree);
    await k.docs.writeFile(p, 'fig/a.tex', { kind: 'text', text: 'in a folder\n' }, tree);
    const c = (await k.history.snapshot(p, 'manual', { by: u.id }))!;
    expectConsistent(p, ['fig/a.tex', 'main.tex']);
    expect(k.git(p, ['show', `${c.sha}:fig/a.tex`])).toBe('in a folder\n');
  });

  test('folder → file in one snapshot', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'fig/a.tex': 'in a folder\n', 'fig/b.tex': 'b\n' });
    await k.history.snapshot(p, 'import');
    await k.docs.deleteFile(fileId(p, 'fig/a.tex'), tree);
    await k.docs.deleteFile(fileId(p, 'fig/b.tex'), tree);
    await k.docs.writeFile(p, 'fig', { kind: 'text', text: 'a file\n' }, tree);
    const c = (await k.history.snapshot(p, 'manual', { by: u.id }))!;
    expectConsistent(p, ['fig', 'main.tex']);
    expect(k.git(p, ['show', `${c.sha}:fig`])).toBe('a file\n');
  });

  test('restores across the swap, in both directions, and later snapshots stay complete', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, 'notes/a.tex': 'folder version\n' });
    const asFolder = (await k.history.snapshot(p, 'import'))!;
    await k.docs.deleteFile(fileId(p, 'notes/a.tex'), tree);
    await k.docs.writeFile(p, 'notes', { kind: 'text', text: 'file version\n' }, tree);
    const asFile = (await k.history.snapshot(p, 'manual', { by: u.id }))!;
    expectConsistent(p, ['main.tex', 'notes']);

    const r1 = await k.history.restore(p, asFolder.sha, null, u.id);
    expect(r1).toMatchObject({ restored: ['notes/a.tex'], deleted: ['notes'] });
    expectConsistent(p, ['main.tex', 'notes/a.tex']);
    expect(k.git(p, ['diff', '--stat', asFolder.sha, r1.commit.sha]).trim()).toBe('');

    k.docs.edit(fileId(p, 'main.tex'), `${MAIN}% later\n`, u.id);
    await k.history.snapshot(p, 'idle');
    expectConsistent(p, ['main.tex', 'notes/a.tex']);

    const r2 = await k.history.restore(p, asFile.sha, null, u.id);
    expect(r2).toMatchObject({ restored: ['main.tex', 'notes'], deleted: ['notes/a.tex'] });
    expectConsistent(p, ['main.tex', 'notes']);
    expect(k.git(p, ['diff', '--stat', asFile.sha, r2.commit.sha]).trim()).toBe('');
  });
});

// shared/paths.ts accepts `.git/…` (a zip of a working copy has it); git refuses to store such paths.
describe('paths git cannot store', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  test('are left out of snapshots instead of failing every one of them', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, '.git/config': '[core]\n', 'sub/GIT~1/x.txt': 'x\n', '.gitignore': '*.aux\n' });
    const first = (await k.history.snapshot(p, 'import', { by: u.id }))!;
    expect(k.git(p, ['ls-tree', '-r', '--name-only', first.sha]).split('\n').filter(Boolean)).toEqual(['.gitignore', 'main.tex']);
    const state = k.db.get<{ tree_files: string }>('SELECT tree_files FROM history_state WHERE project_id = ?', p)!;
    expect(Object.keys(JSON.parse(state.tree_files) as object).sort()).toEqual(['.gitignore', 'main.tex']);

    // A change only to such a file is no change for history; anchors and later snapshots keep working.
    k.docs.edit(fileId(p, '.git/config'), '[core]\n\tbare = false\n', u.id);
    expect(await k.history.snapshot(p, 'idle')).toBeNull();
    k.docs.edit(fileId(p, 'main.tex'), MAIN.replace('Hello.', 'Hi.'), u.id);
    const sha = await k.history.ensureSnapshot(p);
    expect(sha).not.toBe(first.sha);
    expect(commits(p).map(c => c.trigger)).toEqual(['anchor', 'import']);
    expect(readdirSync(k.history.repos.dir(p)).filter(n => n.startsWith('fast_import_crash'))).toEqual([]);

    // A whole restore keeps them: no version can say they should not exist.
    const r = await k.history.restore(p, first.sha, null, u.id);
    expect(r.deleted).toEqual([]);
    expect(k.docs.fileId(p, '.git/config')).not.toBeNull();
    expect(k.docs.fileId(p, 'sub/GIT~1/x.txt')).not.toBeNull();
  });

  test('a failed fast-import leaves no crash report behind', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    const bad = {
      author: { name: 'a', email: 'a@b' }, committer: { name: 'a', email: 'a@b' }, time: 0, message: 'm\n', from: null,
      modify: [{ path: '.git/x', bytes: () => new Uint8Array([120]) }], delete: [],
    };
    for (let i = 0; i < 2; i++) await expect(k.history.repos.commit(p, bad)).rejects.toThrow(/invalid path/);
    expect(readdirSync(k.history.repos.dir(p)).filter(n => n.startsWith('fast_import_crash'))).toEqual([]);
  });
});

describe('restoring keeps the kind a file has', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  test('a text file whose name is not on the text whitelist stays text (same file, edited in place)', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, README: 'version one\n' });
    const readme = fileId(p, 'README');
    const v1 = (await k.history.snapshot(p, 'import'))!;
    k.docs.edit(readme, 'version two\n', u.id);
    const r = await k.history.restore(p, v1.sha, ['README'], u.id);
    expect(r.restored).toEqual(['README']);
    expect(k.docs.fileId(p, 'README')).toBe(readme);
    expect(k.docs.getText(readme)).toBe('version one\n');
  });

  test('a version that cannot be restored as asked changes nothing and saves nothing', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN, notes: 'a file\n' });
    const v1 = (await k.history.snapshot(p, 'import'))!;
    await k.docs.deleteFile(fileId(p, 'notes'), { userId: u.id, reason: 'tree' });
    await k.docs.writeFile(p, 'notes/a.tex', { kind: 'text', text: 'a\n' }, { userId: u.id, reason: 'tree' });
    await k.docs.writeFile(p, 'b.tex', { kind: 'text', text: 'b\n' }, { userId: u.id, reason: 'tree' });
    const before = k.docs.version;
    // `notes` needs notes/a.tex gone, which is not selected.
    await expect(k.history.restore(p, v1.sha, ['notes', 'b.tex'], u.id)).rejects.toMatchObject({ code: 'conflict' });
    expect(k.docs.version).toBe(before);
    expect(k.docs.fileId(p, 'b.tex')).not.toBeNull();
    expect(commits(p).map(c => c.trigger)).toEqual(['import']);
  });
});

describe('timers (fake timers)', () => {
  const FAKE = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const };

  test('idle: a snapshot once nobody has typed for idleSnapshotMs', async () => {
    vi.useFakeTimers({ toFake: [...FAKE.toFake] });
    k = await historyKit({ settings: { history: { idleSnapshotMs: 60_000 } } });
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    const main = fileId(p, 'main.tex');
    k.docs.edit(main, `${MAIN}a`, u.id);
    vi.advanceTimersByTime(40_000);
    k.docs.edit(main, `${MAIN}ab`, u.id);
    vi.advanceTimersByTime(40_000);          // 80 s since the first edit, 40 s since the last: not yet
    await k.history.withLock(p, async () => {});
    expect(commits(p)).toHaveLength(1);
    vi.advanceTimersByTime(20_000);          // 60 s idle
    await k.history.withLock(p, async () => {});
    const list = commits(p);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ trigger: 'idle', authorId: u.id });
    expect(k.history.dirtySince(p)).toBeNull();
  });

  test('a lowered idleSnapshotMs applies to timers already running', async () => {
    vi.useFakeTimers({ toFake: [...FAKE.toFake] });
    k = await historyKit({ settings: { history: { idleSnapshotMs: 3_600_000 } } });
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    k.docs.edit(fileId(p, 'main.tex'), `${MAIN}x`, u.id);
    vi.advanceTimersByTime(5_000);
    k.settings.patch({ history: { idleSnapshotMs: 10_000 } }, 0);
    vi.advanceTimersByTime(4_000);           // 9 s since the edit
    await k.history.withLock(p, async () => {});
    expect(commits(p)).toHaveLength(1);
    vi.advanceTimersByTime(1_000);           // 10 s: due under the new value, not after an hour
    await k.history.withLock(p, async () => {});
    expect(commits(p)[0]).toMatchObject({ trigger: 'idle' });
  });

  test('idle without real changes makes no commit', async () => {
    vi.useFakeTimers({ toFake: [...FAKE.toFake] });
    k = await historyKit({ settings: { history: { idleSnapshotMs: 1000 } } });
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    k.docs.edit(fileId(p, 'main.tex'), MAIN, u.id);
    vi.advanceTimersByTime(1000);
    await k.history.withLock(p, async () => {});
    expect(commits(p)).toHaveLength(1);
    expect(k.history.dirtySince(p)).toBeNull();
  });

  test('interval: continuous editing still gets a snapshot every maxSnapshotIntervalMs (checked every 30 s)', async () => {
    vi.useFakeTimers({ toFake: [...FAKE.toFake] });
    k = await historyKit({ settings: { history: { idleSnapshotMs: 60_000, maxSnapshotIntervalMs: 600_000 } } });
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    const main = fileId(p, 'main.tex');
    for (let t = 0; t < 580_000; t += 20_000) {
      k.docs.edit(main, `${MAIN}${t}`, u.id);
      vi.advanceTimersByTime(20_000);
      await k.history.withLock(p, async () => {});
    }
    expect(commits(p).filter(c => c.trigger !== 'import')).toHaveLength(0);
    k.docs.edit(main, `${MAIN}last`, u.id);
    vi.advanceTimersByTime(30_000);           // the next 30 s sweep is past the 10 min mark
    await k.history.withLock(p, async () => {});
    expect(commits(p)[0]).toMatchObject({ trigger: 'interval' });
  });

  test('dirty state and weights are flushed every 10 s and survive a restart', async () => {
    vi.useFakeTimers({ toFake: [...FAKE.toFake] });
    k = await historyKit({ settings: { history: { idleSnapshotMs: 3_600_000 } } });
    const [alice, bob] = [k.user(), k.user()];
    const p = await k.project(alice, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    const main = fileId(p, 'main.tex');
    k.docs.edit(main, `${MAIN}${'x'.repeat(50)}`, bob.id);
    k.docs.edit(main, `${MAIN}${'x'.repeat(50)}${'y'.repeat(10)}`, alice.id);
    const since = k.history.dirtySince(p);
    expect(k.db.get<{ dirty_since: number | null }>(`SELECT dirty_since FROM history_state WHERE project_id = ?`, p)!.dirty_since).toBeNull();
    vi.advanceTimersByTime(10_000);
    expect(k.db.get(`SELECT dirty_since, dirty_authors FROM history_state WHERE project_id = ?`, p))
      .toEqual({ dirty_since: since, dirty_authors: JSON.stringify({ [alice.id]: 10, [bob.id]: 50 }) });

    // A restart with the state only in SQLite: the snapshot still credits bob, then alice.
    k.db.run(`UPDATE history_state SET dirty_since = ? WHERE project_id = ?`, since, p);   // what a crash would leave
    const h2 = new GitHistory(k.deps);
    try {
      expect(h2.dirtySince(p)).toBe(since);
      const c = await h2.snapshot(p, 'idle');
      expect(c).toMatchObject({ authorId: bob.id, coauthorIds: [alice.id] });
    } finally {
      await h2.shutdown();
    }
  });

  test('shutdown takes a shutdown snapshot of every dirty project', async () => {
    k = await historyKit({ settings: { history: { idleSnapshotMs: 3_600_000 } } });
    const u = k.user();
    const [p1, p2, p3] = [await k.project(u, { 'main.tex': MAIN }), await k.project(u, { 'main.tex': MAIN }), await k.project(u, { 'main.tex': MAIN })];
    for (const p of [p1, p2, p3]) await k.history.snapshot(p, 'import');
    k.docs.edit(fileId(p1, 'main.tex'), `${MAIN}1`, u.id);
    k.docs.edit(fileId(p3, 'main.tex'), `${MAIN}3`, u.id);
    await k.history.shutdown();
    expect(commits(p1)[0]!.trigger).toBe('shutdown');
    expect(commits(p2)[0]!.trigger).toBe('import');
    expect(commits(p3)[0]!.trigger).toBe('shutdown');
    // After shutdown changes are no longer tracked.
    k.docs.edit(fileId(p2, 'main.tex'), `${MAIN}2`, u.id);
    expect(k.history.dirtySince(p2)).toBeNull();
  });
});

describe('listing', () => {
  beforeEach(async () => {
    k = await historyKit();
  });

  test('two commits in the same millisecond page without gaps or repeats', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const at = 1_760_000_000_000;
    const shas = Array.from({ length: 7 }, (_, i) => (i.toString(16) + 'e').repeat(20).slice(0, 40));
    for (const [i, sha] of shas.entries()) {
      k.db.run(`INSERT INTO history_commits(project_id, sha, trigger, message, files_changed, additions, deletions, created_at)
                VALUES (?, ?, 'idle', 'Snapshot', 1, 0, 0, ?)`, p, sha, i < 4 ? at : at - 1);
    }
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = listCommits(k.history, p, { before, limit: 2 });
      seen.push(...page.commits.map(c => c.sha));
      if (!page.hasMore) break;
      const last = page.commits.at(-1)!;
      before = `${last.createdAt}:${last.sha}`;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    const sameMs = shas.slice(0, 4).sort().reverse();
    expect(seen.slice(0, 4)).toEqual(sameMs);
  });

  test('commits made within one millisecond still list newest first; labeled=1 filters', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_760_000_000_000);
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const main = fileId(p, 'main.tex');
    const made: string[] = [];
    for (let i = 0; i < 4; i++) {
      k.docs.edit(main, `${MAIN}${i}`, u.id);
      made.push((await k.history.snapshot(p, 'manual', { by: u.id, label: i === 2 ? 'v2' : undefined }))!.sha);
    }
    expect(commits(p).map(c => c.sha)).toEqual(made.reverse());
    expect(listCommits(k.history, p, { labeled: '1' }).commits.map(c => c.label)).toEqual(['v2']);
  });

  test('setLabel sets, clears, and 404s on unknown shas', async () => {
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    const c = (await k.history.snapshot(p, 'import'))!;
    expect(await k.history.setLabel(p, c.sha, '初稿', u.id)).toMatchObject({ sha: c.sha, label: '初稿' });
    expect(await k.history.setLabel(p, c.sha, null, u.id)).toMatchObject({ label: null });
    expect(k.channels.callsOf('postSystem')).toHaveLength(1);
    await expect(k.history.setLabel(p, 'a'.repeat(40), 'x', u.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('purge', () => {
  test('removes the repository and the rows', async () => {
    k = await historyKit();
    const u = k.user();
    const p = await k.project(u, { 'main.tex': MAIN });
    await k.history.snapshot(p, 'import');
    expect(existsSync(k.history.repos.dir(p))).toBe(true);
    await k.history.purge(p);
    expect(existsSync(k.history.repos.dir(p))).toBe(false);
    expect(k.db.get(`SELECT count(*) AS n FROM history_commits WHERE project_id = ?`, p)).toEqual({ n: 0 });
    expect(k.db.get(`SELECT count(*) AS n FROM history_state WHERE project_id = ?`, p)).toEqual({ n: 0 });
  });
});
