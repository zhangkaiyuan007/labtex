// Section numbers across the include tree (sections.ts numberInDocument, sectionsInDocument): a paper whose main file only \input's its
// section files numbers them as LaTeX does — sections/s03.tex's first subsection is 4.1, not 1.1.

import { describe, expect, it } from 'vitest';
import { numberInDocument, resolveIncludePath, scanIncludes, sectionsInDocument, textTokens, type DocToken } from './sections.ts';

const resolve = (arg: string) => (/\.[a-z]+$/.test(arg) ? arg : `${arg}.tex`);

/** A project as path → text; tokens read from text, the current file's from its text too (refs = heading order). */
function numbers(files: Record<string, string>, current: string, main = 'main.tex') {
  let ref = 0;
  const currentTokens: DocToken[] = textTokens(files[current]!, resolve).map(t => (t.kind === 'heading' ? { ...t, ref: ref++ } : t));
  const result = numberInDocument(main, current, currentTokens, path => (path in files ? textTokens(files[path]!, resolve) : null));
  return result instanceof Map ? [...result.values()] : result;
}

const MAIN = [
  '\\documentclass{article}',
  '\\input{macros}',
  '\\begin{document}',
  '\\input{sections/s00}',
  '\\input{sections/s01}',
  '% \\input{sections/old}',
  '\\include{sections/s02}',
  '\\appendix',
  '\\input{sections/a}',
  '\\end{document}',
].join('\n');

const FILES = {
  'main.tex': MAIN,
  'macros.tex': '\\newcommand{\\sec}[1]{\\section{#1}}',
  'sections/s00.tex': '\\section{Introduction}\nText.',
  'sections/s01.tex': '\\section{Background}\n\\subsection{Prior work}\n\\subsection{Gap}',
  'sections/s02.tex': '\\section{Profiling}\n\\subsection{Profiling part 1}\n\\input{sections/s02-detail}\n\\subsection{Profiling part 3}',
  'sections/s02-detail.tex': '\\subsection{Profiling part 2}',
  'sections/a.tex': '\\section{Proofs}\n\\subsection{Lemma 1}',
  'sections/old.tex': '\\section{Old}',
  'notes.tex': '\\section{Scratch}',
};

describe('numberInDocument', () => {
  it('carries the counters across \\input / \\include, as the PDF numbers them', () => {
    expect(numbers(FILES, 'sections/s01.tex')).toEqual(['2', '2.1', '2.2']);
    // An include inside the file being edited sits between its headings.
    expect(numbers(FILES, 'sections/s02.tex')).toEqual(['3', '3.1', '3.3']);
    expect(numbers(FILES, 'sections/s02-detail.tex')).toEqual(['3.2']);
  });

  it('\\appendix in the main file between two includes letters what follows', () => {
    expect(numbers(FILES, 'sections/a.tex')).toEqual(['A', 'A.1']);
  });

  it('a file the main file does not reach (or only in a comment) is not numbered', () => {
    expect(numbers(FILES, 'notes.tex')).toBe('unreachable');
    expect(numbers(FILES, 'sections/old.tex')).toBe('unreachable');
  });

  it('the main file itself, and a single-file paper, number as before', () => {
    const single = { 'main.tex': '\\begin{document}\n\\section{A}\n\\subsection{B}\n\\section*{C}\n\\section{D}\n\\end{document}' };
    expect(numbers(single, 'main.tex')).toEqual(['1', '1.1', null, '2']);
  });

  it('waits while a file on the way has not been read; a cycle does not loop', () => {
    let ref = 0;
    const current = textTokens(FILES['sections/s01.tex'], resolve).map(t => (t.kind === 'heading' ? { ...t, ref: ref++ } : t));
    expect(numberInDocument('main.tex', 'sections/s01.tex', current, path => (path === 'sections/s00.tex' ? undefined : path in FILES ? textTokens(FILES[path as keyof typeof FILES], resolve) : null)))
      .toBe('pending');
    const loop = { 'main.tex': '\\input{a}', 'a.tex': '\\section{A}\n\\input{b}', 'b.tex': '\\section{B}\n\\input{a}' };
    expect(numbers(loop, 'b.tex')).toEqual(['2']);
  });

  it('chapters per file: a thesis numbers 3.1 in its third chapter file', () => {
    const thesis = {
      'main.tex': '\\documentclass{report}\n\\begin{document}\n\\include{ch1}\n\\include{ch2}\n\\include{ch3}\n\\end{document}',
      'ch1.tex': '\\chapter{One}\n\\section{A}', 'ch2.tex': '\\chapter{Two}\n\\section{B}', 'ch3.tex': '\\chapter{Three}\n\\section{C}\n\\section{D}',
    };
    expect(numbers(thesis, 'ch3.tex')).toEqual(['3', '3.1', '3.2']);
  });
});

describe('scanIncludes', () => {
  it('finds \\input, \\include and \\subfile outside comments, with their lines', () => {
    expect(scanIncludes('a\n\\input{x} % \\input{y}\n%\\include{z}\n\\subfile{ s/w }\n\\include {v}')).toEqual([
      { arg: 'x', line: 2 }, { arg: 's/w', line: 4 }, { arg: 'v', line: 5 },
    ]);
  });
});

describe('resolveIncludePath', () => {
  it('resolves against the main file\'s directory, adds .tex, and prefers a spelling that exists', () => {
    expect(resolveIncludePath('sections/intro', '')).toBe('sections/intro.tex');
    expect(resolveIncludePath(' ./sections/../intro ', 'paper')).toBe('paper/intro.tex');
    expect(resolveIncludePath('fig.pdf_tex', '', new Set(['fig.pdf_tex']))).toBe('fig.pdf_tex');
    expect(resolveIncludePath('table.inc', '')).toBe('table.inc');
    expect(resolveIncludePath('notes.v2', '', new Set(['notes.v2.tex']))).toBe('notes.v2.tex');
    expect(resolveIncludePath('data', '', new Set(['data']))).toBe('data');
  });
});

describe('sectionsInDocument (the server: comment digests)', () => {
  const project: Record<string, string> = {
    'paper/main.tex': '\\begin{document}\n\\section{Intro}\n\\input{sections/m}\n\\end{document}',
    'paper/sections/m.tex': '\\section{Method}\n\\subsection{Setup}',
    'paper/loose.tex': '\\section{Loose}',
    'paper/fig.png': '',
  };
  const textOf = (path: string) => (path.endsWith('.png') ? null : project[path] ?? null);
  const paths = new Set(Object.keys(project));
  const nums = (main: string | null, path: string) => sectionsInDocument(main, path, textOf, paths).map(h => [h.number, h.title, h.line]);

  it('numbers a file along the main file\'s include tree, with its own lines and titles', () => {
    expect(nums('paper/main.tex', 'paper/sections/m.tex')).toEqual([['2', 'Method', 1], ['2.1', 'Setup', 2]]);
    expect(nums('paper/main.tex', 'paper/main.tex')).toEqual([['1', 'Intro', 2]]);
  });

  it('a file the main file does not reach is unnumbered; without a main file it is numbered on its own', () => {
    expect(nums('paper/main.tex', 'paper/loose.tex')).toEqual([[null, 'Loose', 1]]);
    expect(nums(null, 'paper/sections/m.tex')).toEqual([['1', 'Method', 1], ['1.1', 'Setup', 2]]);
  });
});
