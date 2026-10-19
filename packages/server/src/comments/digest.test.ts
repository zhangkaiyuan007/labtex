// The section a comment digest line names (sectionOfFile): numbered across the main file's \input / \include
// tree, as the editor's outline shows it (final review "per-file numbering"), not restarting at 1 per file.

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { sectionOfFile } from './digest.ts';
import { StoredDocs, unitDeps, type UnitDeps } from './test-support.ts';

const MAIN = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\section{Introduction}',
  '\\input{sections/method}',
  '\\appendix',
  '\\include{sections/proofs}',
  '\\end{document}',
].join('\n');
const METHOD = '\\section{Method}\n\\subsection{Setup}\nWe run each configuration three times.\n';
const PROOFS = '\\section{Proofs}\nLemma.\n';
const NOTES = '\\section{Loose notes}\nNot part of the paper.\n';

let deps: UnitDeps;

beforeEach(() => {
  deps = unitDeps();
});
afterEach(() => {
  deps.db.close();
});

async function project(files: Record<string, string>, mainPath?: string) {
  const owner = insertUser(deps.db, { username: `u${Math.random().toString(36).slice(2, 8)}` }).id;
  const ch = insertChannel(deps.db, owner, { visibility: 'private' });
  const p = await insertProject(deps.db, owner, { channelId: ch.id, files, ...(mainPath ? { mainPath } : {}) });
  return (path: string) => p.files.find(f => f.path === path)!.id;
}

describe('sectionOfFile', () => {
  test('a file the main file includes goes on from the sections before it, appendix included', async () => {
    const id = await project({ 'main.tex': MAIN, 'sections/method.tex': METHOD, 'sections/proofs.tex': PROOFS, 'notes.tex': NOTES });
    expect(sectionOfFile(deps, id('main.tex'), 3)).toEqual({ number: '1', title: 'Introduction' });
    expect(sectionOfFile(deps, id('sections/method.tex'), 1)).toEqual({ number: '2', title: 'Method' });
    expect(sectionOfFile(deps, id('sections/method.tex'), 3)).toEqual({ number: '2.1', title: 'Setup' });
    expect(sectionOfFile(deps, id('sections/proofs.tex'), 2)).toEqual({ number: 'A', title: 'Proofs' });
    // Not reached from the main file: unnumbered, not "1".
    expect(sectionOfFile(deps, id('notes.tex'), 2)).toEqual({ number: null, title: 'Loose notes' });
    // Before the first heading.
    expect(sectionOfFile(deps, id('main.tex'), 1)).toBeNull();
    expect(sectionOfFile(deps, null, 1)).toBeNull();
  });

  test('the live text counts (a file loaded in the collaboration layer), and includes resolve from the main file\'s directory', async () => {
    const id = await project({ 'paper/main.tex': MAIN, 'paper/sections/method.tex': METHOD, 'paper/sections/proofs.tex': PROOFS }, 'paper/main.tex');
    expect(sectionOfFile(deps, id('paper/sections/method.tex'), 3)).toEqual({ number: '2.1', title: 'Setup' });
    // Someone added a section to the main file before the include: the chapter's numbers move with it.
    (deps.docs as StoredDocs).texts.set(id('paper/main.tex'), MAIN.replace('\\section{Introduction}', '\\section{Introduction}\n\\section{Related work}'));
    expect(sectionOfFile(deps, id('paper/sections/method.tex'), 3)).toEqual({ number: '3.1', title: 'Setup' });
  });

  test('without a main file the file is numbered on its own', async () => {
    const id = await project({ 'sections/method.tex': METHOD, 'readme.txt': 'x' }, undefined);
    deps.db.run(`UPDATE projects SET main_file_id = NULL`);
    expect(sectionOfFile(deps, id('sections/method.tex'), 3)).toEqual({ number: '1.1', title: 'Setup' });
  });
});
