import type { FileEntry } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { buildTree, errorsOf, inServerClock, moveTarget, peopleByFile, peopleOf, targetDir, visibleRows } from './tree.ts';
import { presenceState } from '../../../app/testing/FakeCollabSession.ts';

const f = (id: number, path: string, kind: FileEntry['kind'] = path.includes('.') ? 'text' : 'folder'): FileEntry =>
  ({ id, path, kind, size: 1, contentHash: null, updatedAt: 0 });

describe('file tree', () => {
  const files = [f(1, 'main.tex'), f(2, 'sections'), f(3, 'sections/ch10.tex'), f(4, 'sections/ch2.tex'), f(5, 'fig', 'folder'),
    f(6, 'fig/a.png', 'binary'), f(7, 'refs.bib'), f(8, 'sections/deep'), f(9, 'sections/deep/x.tex')];

  test('nests, folders first, natural name order', () => {
    const rows = visibleRows(buildTree(files), new Set());
    expect(rows.map(r => `${'  '.repeat(r.depth)}${r.node.name}`)).toEqual([
      'fig', '  a.png', 'sections', '  deep', '    x.tex', '  ch2.tex', '  ch10.tex', 'main.tex', 'refs.bib',
    ]);
  });

  test('collapsed folders hide their subtree; a missing parent row is synthesised', () => {
    const rows = visibleRows(buildTree(files), new Set(['sections']));
    expect(rows.map(r => r.node.path)).toEqual(['fig', 'fig/a.png', 'sections', 'main.tex', 'refs.bib']);
    const orphan = buildTree([f(1, 'a/b.tex')]);
    expect(orphan[0]).toMatchObject({ id: -1, path: 'a', kind: 'folder' });
  });

  test('target folders and drop targets', () => {
    expect(targetDir(null)).toBe('');
    expect(targetDir({ kind: 'folder', path: 'sections' })).toBe('sections');
    expect(targetDir({ kind: 'text', path: 'sections/ch2.tex' })).toBe('sections');
    expect(moveTarget({ path: 'main.tex', name: 'main.tex', kind: 'text' }, 'sections')).toBe('sections/main.tex');
    expect(moveTarget({ path: 'sections/ch2.tex', name: 'ch2.tex', kind: 'text' }, 'sections')).toBeNull();
    expect(moveTarget({ path: 'sections', name: 'sections', kind: 'folder' }, 'sections/deep')).toBeNull();
    expect(moveTarget({ path: 'sections/deep', name: 'deep', kind: 'folder' }, '')).toBe('deep');
  });

  test('presence: one entry per user (latest tab), idle after the threshold, union under a collapsed folder', () => {
    const now = 100_000;
    const a = { id: 2, name: '张三', colorIndex: 1 as const };
    const b = { id: 3, name: '李四', colorIndex: 2 as const };
    const states = [
      presenceState(a, 't1', { fileId: 3, lastInputAt: now - 1000, mode: 'editing' }),
      presenceState(a, 't2', { fileId: 9, lastInputAt: now - 500, mode: 'editing' }),
      presenceState(b, 't3', { fileId: 3, lastInputAt: now - 90_000, mode: 'editing' }),
    ];
    const byFile = peopleByFile(states, now, 60_000);
    expect(byFile.get(9)?.map(p => p.userId)).toEqual([2]);
    expect(byFile.get(3)).toEqual([{ userId: 3, name: '李四', colorIndex: 2, mode: 'idle', lastInputAt: now - 90_000 }]);
    const tree = buildTree(files);
    const sections = tree.find(n => n.path === 'sections')!;
    expect(peopleOf(sections, true, byFile).map(p => p.userId).sort()).toEqual([2, 3]);
    expect(peopleOf(sections, false, byFile)).toEqual([]);
  });

  test('presence in the server clock: a local clock 3 min fast does not make people idle; my own tab is shifted', () => {
    const offset = -180_000;              // serverTime − localTime
    const localNow = 500_000;
    const serverNow = localNow + offset;
    const a = { id: 2, name: '张三', colorIndex: 1 as const };
    const me = { id: 1, name: '我', colorIndex: 3 as const };
    const states: [number, ReturnType<typeof presenceState>][] = [
      [11, presenceState(a, 't1', { fileId: 3, lastInputAt: serverNow - 5_000, mode: 'editing' })],   // server-stamped
      [12, presenceState(me, 't2', { fileId: 3, lastInputAt: localNow - 2_000, mode: 'editing' })],   // this tab, local clock
    ];
    const byFile = peopleByFile(inServerClock(states, 12, offset), serverNow, 60_000);
    expect(byFile.get(3)).toEqual([
      { userId: 1, name: '我', colorIndex: 3, mode: 'editing', lastInputAt: serverNow - 2_000 },
      { userId: 2, name: '张三', colorIndex: 1, mode: 'editing', lastInputAt: serverNow - 5_000 },
    ]);
    // Without an offset the states pass through unchanged.
    expect(inServerClock(states, 12, 0)).toEqual(states.map(([, st]) => st));
  });

  test('compile errors: a file shows its own, a collapsed folder the sum below it, an open folder none', () => {
    const tree = buildTree(files);
    const sections = tree.find(n => n.path === 'sections')!;
    const byFile = { 3: 2, 9: 1, 7: 4 };
    expect(errorsOf(sections, true, byFile)).toBe(3);
    expect(errorsOf(sections, false, byFile)).toBe(0);
    expect(errorsOf(tree.find(n => n.path === 'refs.bib')!, false, byFile)).toBe(4);
    expect(errorsOf(tree.find(n => n.path === 'main.tex')!, false, byFile)).toBe(0);
  });
});
