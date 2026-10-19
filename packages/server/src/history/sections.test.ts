import { describe, expect, test } from 'vitest';
import { MAX_SECTIONS, touchedSections } from './sections.ts';

const DOC = [
  '\\documentclass{article}',       // 1
  '\\begin{document}',              // 2
  '\\section{Intro}',               // 3
  'Hello.',                         // 4
  '\\section{Method}',              // 5
  '\\subsection{Data}',             // 6
  'We use data.',                   // 7
  '\\subsection{Setup}',            // 8
  'We run each configuration',      // 9
  'with a single seed.',            // 10
  '\\section{Results}',             // 11
  'Numbers.',                       // 12
  '\\end{document}',                // 13
].join('\n');

describe('touchedSections', () => {
  test('a changed line inside §2.2 gives that section only', () => {
    const next = DOC.replace('with a single seed.', 'with three seeds.');
    expect(touchedSections([{ hunks: [{ oldStart: 10, oldLines: 1, newStart: 10, newLines: 1, lines: [] }], oldText: DOC, newText: next }]))
      .toEqual(['2.2 Setup']);
  });

  test('insertions are looked up in the new text, deletions in the old one', () => {
    const inserted = DOC.replace('Numbers.', 'Numbers.\nMore.\n\\section{Discussion}\nTalk.');
    expect(touchedSections([{ hunks: [{ oldStart: 12, oldLines: 0, newStart: 13, newLines: 3, lines: [] }], oldText: DOC, newText: inserted }]))
      .toEqual(['3 Results', '4 Discussion']);
    expect(touchedSections([{ hunks: [{ oldStart: 4, oldLines: 1, newStart: 3, newLines: 0, lines: [] }], oldText: DOC, newText: null }]))
      .toEqual(['1 Intro']);
  });

  test('a hunk across headings lists each section once, in order; the preamble has none', () => {
    const files = [{
      hunks: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [] },
        { oldStart: 6, oldLines: 4, newStart: 6, newLines: 4, lines: [] },
        { oldStart: 9, oldLines: 1, newStart: 9, newLines: 1, lines: [] },
      ],
      oldText: DOC, newText: DOC,
    }];
    expect(touchedSections(files)).toEqual(['2.1 Data', '2.2 Setup']);
  });

  test('a new file counts its new sections; at most eight labels', () => {
    const many = ['\\begin{document}', ...Array.from({ length: 12 }, (_, i) => `\\section{S${i + 1}}\ntext`), '\\end{document}'].join('\n');
    const labels = touchedSections([{ hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 26, lines: [] }], oldText: null, newText: many }]);
    expect(labels).toHaveLength(MAX_SECTIONS);
    expect(labels[0]).toBe('1 S1');
  });

  test('unnumbered headings appear by title', () => {
    const t = '\\section*{Acknowledgements}\nThanks.';
    expect(touchedSections([{ hunks: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: [] }], oldText: t, newText: t }]))
      .toEqual(['Acknowledgements']);
  });
});
