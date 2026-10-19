// planRestore / restoredKind (restore.ts): the plan a restore follows, worked out before anything changes.

import { describe, expect, test } from 'vitest';
import type { SnapshotFile } from '../contracts.ts';
import type { LsTreeEntry } from './parse.ts';
import { planRestore, restoredKind, type RestoreInput } from './restore.ts';

let nextId = 1;
function file(path: string, kind: 'text' | 'binary' = 'text'): SnapshotFile {
  return { fileId: nextId++, path, kind, hash: 'h', size: 1, ...(kind === 'text' ? { text: 'x' } : {}) };
}
function entry(path: string): LsTreeEntry {
  return { mode: '100644', type: 'blob', sha: 'a'.repeat(40), size: 1, path };
}
function input(p: Partial<RestoreInput> & Pick<RestoreInput, 'target' | 'files'>): RestoreInput {
  return { folders: new Map(), mainPath: 'main.tex', paths: null, refused: () => false, ...p };
}
const paths = (xs: ReadonlyArray<{ path: string }>) => xs.map(x => x.path);

describe('planRestore', () => {
  test('whole project: files absent from the version go, except the main file and files git cannot store', () => {
    const plan = planRestore(input({
      target: [entry('a.tex')],
      files: [file('main.tex'), file('a.tex'), file('new.tex'), file('.git/notes.txt'), file('sub/GIT~1/x')],
    }));
    expect(paths(plan.deleteFiles)).toEqual(['new.tex']);
    expect(paths(plan.write)).toEqual(['a.tex']);
    expect(plan.deleteFolders).toEqual([]);
  });

  test('a folder where the version has a file is deleted once the files in it are', () => {
    const plan = planRestore(input({
      target: [entry('main.tex'), entry('notes')],
      files: [file('main.tex'), file('notes/a.tex'), file('notes/deep/b.tex')],
      folders: new Map([['notes', 7], ['notes/deep', 8]]),
    }));
    expect(paths(plan.deleteFiles)).toEqual(['notes/a.tex', 'notes/deep/b.tex']);
    expect(plan.deleteFolders).toEqual([{ id: 7, path: 'notes' }]);
    expect(paths(plan.write)).toEqual(['main.tex', 'notes']);
  });

  test('files below the path make it a folder even without a folder row', () => {
    expect(() => planRestore(input({ target: [entry('notes')], files: [file('main.tex'), file('notes/a.tex')], paths: ['notes'] })))
      .toThrow(expect.objectContaining({ code: 'conflict', details: { blocked: [{ path: 'notes', blocking: ['notes/a.tex'] }] } }));
  });

  test('a file git cannot store in the way is named as such (a restore never deletes it)', () => {
    expect(() => planRestore(input({ target: [entry('repo')], files: [file('main.tex'), file('repo/.git/config')] })))
      .toThrow(expect.objectContaining({ code: 'conflict', message: expect.stringContaining('手动删掉') }));
  });

  test('an empty folder in the way is deleted too', () => {
    const plan = planRestore(input({ target: [entry('fig')], files: [file('main.tex')], folders: new Map([['fig', 3]]) }));
    expect(plan.deleteFolders).toEqual([{ id: 3, path: 'fig' }]);
  });

  test('a file where the version needs a folder is deleted before the write', () => {
    const plan = planRestore(input({ target: [entry('notes/a.tex')], files: [file('main.tex'), file('notes')] }));
    expect(paths(plan.deleteFiles)).toEqual(['notes']);
    expect(paths(plan.write)).toEqual(['notes/a.tex']);
  });

  test('selected paths: a blocking file or folder content outside the selection is a 409, before anything', () => {
    const files = [file('main.tex'), file('notes/a.tex'), file('notes/b.tex')];
    const folders = new Map([['notes', 7]]);
    expect(() => planRestore(input({ target: [entry('notes')], files, folders, paths: ['notes', 'notes/a.tex'] })))
      .toThrow(expect.objectContaining({ code: 'conflict', details: { blocked: [{ path: 'notes', blocking: ['notes/b.tex'] }] } }));
    // With everything in the folder selected it goes through.
    const ok = planRestore(input({ target: [entry('notes')], files, folders, paths: ['notes', 'notes/a.tex', 'notes/b.tex'] }));
    expect(paths(ok.deleteFiles)).toEqual(['notes/a.tex', 'notes/b.tex']);
    expect(ok.deleteFolders).toEqual([{ id: 7, path: 'notes' }]);

    expect(() => planRestore(input({ target: [entry('notes/a.tex')], files: [file('main.tex'), file('notes')], paths: ['notes/a.tex'] })))
      .toThrow(expect.objectContaining({ code: 'conflict', message: expect.stringContaining('notes') }));
  });

  test('the main file is never deleted, so a version needing its path as a folder is a 409', () => {
    expect(() => planRestore(input({ target: [entry('main.tex/x.tex')], files: [file('main.tex')] })))
      .toThrow(expect.objectContaining({ code: 'conflict', message: expect.stringContaining('主文件') }));
    expect(() => planRestore(input({
      target: [entry('paper')], files: [file('paper/main.tex')], folders: new Map([['paper', 1]]), mainPath: 'paper/main.tex',
    }))).toThrow(expect.objectContaining({ code: 'conflict' }));
  });

  test('names the project refuses now: skipped by a whole restore, a 409 when asked for', () => {
    const refused = (p: string) => p.startsWith('output.');
    const whole = planRestore(input({ target: [entry('output.log'), entry('a.tex')], files: [file('main.tex')], refused }));
    expect(whole.skipped).toEqual(['output.log']);
    expect(paths(whole.write)).toEqual(['a.tex']);
    expect(() => planRestore(input({ target: [entry('output.log')], files: [file('main.tex')], refused, paths: ['output.log'] })))
      .toThrow(expect.objectContaining({ code: 'conflict', details: { refused: ['output.log'] } }));
  });

  test('selected paths: only those are written or deleted', () => {
    const plan = planRestore(input({
      target: [entry('a.tex'), entry('b.tex')],
      files: [file('main.tex'), file('a.tex'), file('b.tex'), file('c.tex'), file('d.tex')],
      paths: ['a.tex', 'c.tex'],
    }));
    expect(paths(plan.write)).toEqual(['a.tex']);
    expect(paths(plan.deleteFiles)).toEqual(['c.tex']);
  });
});

describe('restoredKind', () => {
  const MAX = 4 * 1024 * 1024;
  const utf8 = (s: string) => new TextEncoder().encode(s);

  test('a file that is text now stays text, whatever its name or size', () => {
    expect(restoredKind('README', utf8('hello\n'), 'text', MAX)).toBe('text');
    expect(restoredKind('Makefile', utf8('all:\n'), 'text', MAX)).toBe('text');
    expect(restoredKind('big.tex', utf8('x'.repeat(64)), 'text', 16)).toBe('text');
  });

  test('bytes that cannot be text make a binary even of a text file', () => {
    expect(restoredKind('a.tex', new Uint8Array([0x61, 0, 0x62]), 'text', MAX)).toBe('binary');
    expect(restoredKind('a.tex', new Uint8Array([0xff, 0xfe]), 'text', MAX)).toBe('binary');
  });

  test('paths that do not exist now, and binaries, follow the §3.4 rule', () => {
    expect(restoredKind('README', utf8('hello\n'), undefined, MAX)).toBe('binary');
    expect(restoredKind('a.tex', utf8('hello\n'), undefined, MAX)).toBe('text');
    expect(restoredKind('a.tex', utf8('x'.repeat(64)), undefined, 16)).toBe('binary');
    expect(restoredKind('data.csv', utf8('1,2\n'), 'binary', MAX)).toBe('text');
    expect(restoredKind('README', utf8('hello\n'), 'binary', MAX)).toBe('binary');
  });
});
