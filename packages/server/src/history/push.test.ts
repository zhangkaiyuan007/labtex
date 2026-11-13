// planPush (§7.6): the three-way decision per path, conflicts, and what the project refuses.

import { describe, expect, test } from 'vitest';
import { parseRawChanges, planPush, type LiveFile, type PushPlanInput, type PushedEntry, type RawChange } from './push.ts';

const sha = (c: string) => c.repeat(40);
const B = sha('b');   // base
const T = sha('t');   // theirs (the push)
const W = sha('w');   // the web's own edit

function input(changes: RawChange[], live: Array<[string, string, ('text' | 'binary')?]>, extra: Partial<PushPlanInput> = {}): PushPlanInput {
  const pushed = new Map<string, PushedEntry>();
  for (const c of changes) {
    if (c.newPath) pushed.set(c.newPath, { path: c.newPath, mode: c.newMode ?? '100644', type: 'blob', sha: c.newSha ?? T, size: 10 });
  }
  return {
    changes, pushed,
    live: new Map(live.map(([path, blobId, kind], k): [string, LiveFile] => [path, { fileId: k + 1, path, kind: kind ?? 'text', blobId }])),
    folders: new Map(), mainPath: 'main.tex', refused: () => false, ...extra,
  };
}
const M = (path: string, from = B, to = T): RawChange => ({ status: 'M', oldPath: path, newPath: path, oldSha: from, newSha: to, newMode: '100644' });
const A = (path: string, to = T, mode = '100644'): RawChange => ({ status: 'A', oldPath: null, newPath: path, oldSha: null, newSha: to, newMode: mode });
const D = (path: string, from = B): RawChange => ({ status: 'D', oldPath: path, newPath: null, oldSha: from, newSha: null, newMode: null });
const R = (from: string, to: string, a = B, b = B): RawChange => ({ status: 'R', oldPath: from, newPath: to, oldSha: a, newSha: b, newMode: '100644' });

describe('planPush', () => {
  test('live == base takes the push; live == theirs does nothing; both changed text merges; binary conflicts', () => {
    const plan = planPush(input([M('a.tex'), M('b.tex'), M('c.tex'), M('d.png')],
      [['a.tex', B], ['b.tex', T], ['c.tex', W], ['d.png', W, 'binary'], ['main.tex', sha('m')]]));
    expect(plan.actions).toEqual([
      { op: 'write', path: 'a.tex', sha: T, baseSha: B },
      { op: 'merge', path: 'c.tex', fileId: 3, baseSha: B, sha: T },
    ]);
    expect(plan.conflicts).toEqual(['d.png']);
    expect(plan.problems).toEqual([]);
  });

  test('adds, deletes and their clashes with the web', () => {
    const plan = planPush(input([A('new.tex'), A('both.tex'), D('gone.tex'), D('edited.tex'), D('already.tex'), M('deleted-on-web.tex')],
      [['both.tex', W], ['gone.tex', B], ['edited.tex', W], ['main.tex', sha('m')]]));
    expect(plan.actions).toEqual([
      { op: 'delete', path: 'gone.tex', fileId: 2 },
      { op: 'write', path: 'new.tex', sha: T, baseSha: null },
    ]);
    expect(plan.conflicts.sort()).toEqual(['both.tex', 'deleted-on-web.tex', 'edited.tex']);
  });

  test('renames move the file (keeping its id); a renamed and edited file is moved, then written or merged', () => {
    const plan = planPush(input([R('a.tex', 'x.tex'), R('b.tex', 'y.tex', B, T), R('c.tex', 'z.tex', B, T)],
      [['a.tex', B], ['b.tex', B], ['c.tex', W], ['main.tex', sha('m')]]));
    expect(plan.actions).toEqual([
      { op: 'move', from: 'a.tex', to: 'x.tex', fileId: 1 },
      { op: 'move', from: 'b.tex', to: 'y.tex', fileId: 2 },
      { op: 'move', from: 'c.tex', to: 'z.tex', fileId: 3 },
      { op: 'write', path: 'y.tex', sha: T, baseSha: B },
      { op: 'merge', path: 'z.tex', fileId: 3, baseSha: B, sha: T },
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  test('refused: the main file deleted, symlinks, submodules, reserved and malformed names', () => {
    const changes = [D('main.tex', sha('m')), A('link.tex', T, '120000'), A('sub', T, '160000'), A('.labtex-x'), A('a//b.tex')];
    const i = input(changes, [['main.tex', sha('m')]]);
    (i.pushed as Map<string, PushedEntry>).set('sub', { path: 'sub', mode: '160000', type: 'commit', sha: T, size: 0 });
    const plan = planPush({ ...i, refused: p => p.startsWith('.labtex') });
    expect(plan.actions).toEqual([]);
    expect(plan.problems.join('\n')).toMatch(/主文件 main\.tex/);
    expect(plan.problems.join('\n')).toMatch(/link\.tex 是符号链接/);
    expect(plan.problems.join('\n')).toMatch(/sub 是子模块/);
    expect(plan.problems.join('\n')).toMatch(/\.labtex-x 是保留的名字/);
    expect(plan.problems).toHaveLength(5);
  });

  test('files and folders in each other’s way', () => {
    const a = planPush(input([A('figs/a.png')], [['figs', W], ['main.tex', sha('m')]]));
    expect(a.problems).toEqual(['figs/a.png 要放进文件夹 figs，但 figs 是一个文件']);
    const b = planPush(input([A('notes')], [['notes/a.tex', W], ['main.tex', sha('m')]], { folders: new Map([['notes', 9]]) }));
    expect(b.problems[0]).toMatch(/notes 在网页上是一个文件夹/);
    const c = planPush(input([A('notes')], [['main.tex', sha('m')]], { folders: new Map([['notes', 9]]) }));
    expect(c.actions).toEqual([{ op: 'deleteFolder', path: 'notes', folderId: 9 }, { op: 'write', path: 'notes', sha: T, baseSha: null }]);
  });
});

describe('parseRawChanges', () => {
  test('git diff --raw -z -M --no-abbrev', () => {
    const z = '0'.repeat(40);
    const out = Buffer.from([
      `:000000 100644 ${z} ${T} A`, 'new.tex',
      `:100644 100644 ${B} ${T} M`, 'a b.tex',
      `:100644 000000 ${B} ${z} D`, '中文.tex',
      `:100644 100644 ${B} ${T} R087`, 'old.tex', 'new name.tex',
      '',
    ].join('\0'));
    expect(parseRawChanges(out)).toEqual([
      { status: 'A', oldPath: null, newPath: 'new.tex', oldSha: null, newSha: T, newMode: '100644' },
      { status: 'M', oldPath: 'a b.tex', newPath: 'a b.tex', oldSha: B, newSha: T, newMode: '100644' },
      { status: 'D', oldPath: '中文.tex', newPath: null, oldSha: B, newSha: null, newMode: null },
      { status: 'R', oldPath: 'old.tex', newPath: 'new name.tex', oldSha: B, newSha: T, newMode: '100644' },
    ]);
  });
});
