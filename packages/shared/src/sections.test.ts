import { describe, expect, it } from 'vitest';
import { extractSections, findAppendix, formatSection, numberSections, sectionIndexAt } from './sections.ts';

/** Headings of a source as 'number title' strings (number '-' when unnumbered). */
const outline = (tex: string) =>
  numberSections(extractSections(tex)).map(s => `${s.number ?? '-'} ${s.title}`);

describe('extractSections', () => {
  it('finds headings with their command, level, 1-based line and star', () => {
    const tex = String.raw`\documentclass{article}
\begin{document}
\section{Intro}
Text.
\subsection*{Aside}
\subsubsection{Deep}
\end{document}
`;
    expect(extractSections(tex)).toEqual([
      { command: 'section', level: 4, title: 'Intro', line: 3, starred: false, appendix: false },
      { command: 'subsection', level: 5, title: 'Aside', line: 5, starred: true, appendix: false },
      { command: 'subsubsection', level: 6, title: 'Deep', line: 6, starred: false, appendix: false },
    ]);
  });

  it('cleans titles: optional args, \\label, \\emph, \\texorpdfstring, ~, escapes', () => {
    const tex = String.raw`\section[Short]{Long \emph{title}\label{sec:x}}
\section{Proof of \texorpdfstring{$\alpha$}{alpha}~bounds}
\section{50\% done \& more}
\section{  spaced
   over lines }
\section{With \footnote{a note} footnote}
`;
    expect(extractSections(tex).map(s => s.title)).toEqual([
      'Long title', 'Proof of alpha bounds', '50% done & more', 'spaced over lines', 'With footnote',
    ]);
  });

  it('keeps line numbers right after multi-line arguments and comments', () => {
    const tex = String.raw`\section{A
B}
% \section{commented out}
\section{C} % trailing \section{in comment}
text 100\% % \section{still a comment}
\section{D}
`;
    expect(extractSections(tex).map(s => [s.title, s.line])).toEqual([['A B', 1], ['C', 4], ['D', 6]]);
  });

  it('skips verbatim-like environments', () => {
    const tex = String.raw`\section{Real}
\begin{verbatim}
\section{Not a heading}
\end{verbatim}
\begin{lstlisting}
\subsection{Nor this}
\end{lstlisting}
\section{Also real}
`;
    expect(extractSections(tex).map(s => [s.title, s.line])).toEqual([['Real', 1], ['Also real', 8]]);
  });

  it('scans only the body when there is a \\begin{document}', () => {
    const tex = String.raw`\documentclass{article}
\newcommand{\mysec}[1]{\section{#1}}
% \begin{document} in a comment does not count
\begin{document}
\section{Body}
\newcommand{\later}[1]{\subsection{#1}}
\end{document}
`;
    expect(extractSections(tex).map(s => s.title)).toEqual(['Body']);
  });

  it('scans included files (no \\begin{document}) whole', () => {
    expect(extractSections(String.raw`\chapter{Two}` + '\n' + String.raw`\section{Setup}`).map(s => s.command))
      .toEqual(['chapter', 'section']);
  });

  it('ignores look-alikes and argument-less uses', () => {
    const tex = String.raw`\sectionmark{x}
\section
\renewcommand\thesection{\Alph{section}}
\section{Kept}
`;
    expect(extractSections(tex).map(s => s.title)).toEqual(['Kept']);
  });

  it('flags headings after \\appendix', () => {
    const s = extractSections(String.raw`\section{A}` + '\n' + String.raw`\appendix` + '\n' + String.raw`\section{B}`);
    expect(s.map(x => x.appendix)).toEqual([false, true]);
  });

  it('caps very long titles', () => {
    const [s] = extractSections(String.raw`\section{` + 'x'.repeat(500) + '}');
    expect(s!.title.length).toBe(200);
    expect(s!.title.endsWith('…')).toBe(true);
  });
});

describe('findAppendix', () => {
  const doc = (preamble: string, body: string) => `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\\end{document}\n`;

  it('is the \appendix extractSections honours: offset of its backslash, and where the scan starts', () => {
    const text = doc('', '\\section{A}\n\\appendix\n\\section{B}\n');
    expect(findAppendix(text)).toEqual({ at: text.indexOf('\\appendix'), documentAt: text.indexOf('\\begin{document}') });
    expect(findAppendix('\\section{A}\n\\appendix\n')).toEqual({ at: 12, documentAt: null });   // an included file: read whole
    expect(findAppendix(doc('', '\\section{A}\n'))).toMatchObject({ at: null });
  });

  it('skips the look-alikes extractSections skips: preamble, comments, escapes, verbatim, heading arguments, longer names', () => {
    const decoys = [
      doc('\\let\\oldappendix\\appendix\n\\newcommand{\\x}{\\appendix}\n', '\\section{A}\n'),
      doc('', '% \\appendix\n\\section{A}\n'),
      doc('', '\\\\appendix, \\%appendix and \\\\ then appendix\n'),
      doc('', '\\begin{verbatim}\n\\appendix\n\\end{verbatim}\n\\section{A}\n'),
      doc('', '\\section{About \\appendix}\n'),
      doc('', '\\appendixname\\appendixpage\n'),
    ];
    for (const text of decoys) {
      const at = findAppendix(text).at;
      const honoured = extractSections(`${text}\\section{Z}\n`).at(-1)!.appendix;
      expect({ text, at: at === null ? null : text.slice(at, at + 9) }).toEqual({ text, at: honoured ? '\\appendix' : null });
      expect({ text, honoured }).toEqual({ text, honoured: false });
    }
    // An escaped backslash before it: `\\` is a line break, the \appendix after it counts.
    const real = doc('', '\\\\\\appendix\n\\section{B}\n');
    expect(findAppendix(real).at).toBe(real.indexOf('\\\\\\appendix') + 2);
    expect(extractSections(real).map(h => h.appendix)).toEqual([true]);
  });

  it('agrees with extractSections\' flags on every heading', () => {
    const text = doc('\\let\\x\\appendix\n', '\\section{A}\n% \\appendix\n\\section{B}\n\\appendix\n\\section{C}\n\\appendix\n\\section{D}\n');
    const { at } = findAppendix(text);
    const lineOf = (offset: number) => text.slice(0, offset).split('\n').length;
    expect(extractSections(text).map(h => h.appendix)).toEqual(extractSections(text).map(h => at !== null && h.line > lineOf(at)));
    expect(outline(text)).toEqual(['1 A', '2 B', 'A C', 'B D']);
  });
});

describe('numberSections', () => {
  it('numbers an article: section, subsection, subsubsection; deeper and starred stay unnumbered', () => {
    const tex = String.raw`\section{Intro}
\subsection{Motivation}
\subsection{Plan}
\subsubsection{Step}
\paragraph{Detail}
\section*{Unnumbered}
\section{Method}
\subsection{Setup}
`;
    expect(outline(tex)).toEqual([
      '1 Intro', '1.1 Motivation', '1.2 Plan', '1.2.1 Step', '- Detail', '- Unnumbered', '2 Method', '2.1 Setup',
    ]);
  });

  it('numbers a report or book from the chapter', () => {
    const tex = String.raw`\chapter{Background}
\section{History}
\subsection{Early}
\subsubsection{Too deep}
\chapter{Results}
\section{Main}
`;
    expect(outline(tex)).toEqual(['1 Background', '1.1 History', '1.1.1 Early', '- Too deep', '2 Results', '2.1 Main']);
  });

  it('numbers parts in Roman numerals without resetting chapters', () => {
    const tex = String.raw`\part{First}
\chapter{A}
\chapter{B}
\part{Second}
\chapter{C}
`;
    expect(outline(tex)).toEqual(['I First', '1 A', '2 B', 'II Second', '3 C']);
  });

  it('switches to letters after \\appendix', () => {
    const tex = String.raw`\section{Intro}
\section{Method}
\appendix
\section{Proofs}
\subsection{Lemma}
\section{Data}
`;
    expect(outline(tex)).toEqual(['1 Intro', '2 Method', 'A Proofs', 'A.1 Lemma', 'B Data']);
  });

  it('fills skipped levels with 0, as LaTeX does', () => {
    expect(outline(String.raw`\section{A}` + '\n' + String.raw`\subsubsection{B}`)).toEqual(['1 A', '1.0.1 B']);
  });

  it('accepts outline items without star or appendix flags (lezer outline, WP7)', () => {
    const items = [
      { title: 'Intro', level: 4, line: 3, from: 40 },
      { title: 'Setup', level: 5, line: 9, from: 120 },
      { title: 'Results', level: 4, line: 20, from: 300 },
    ];
    expect(numberSections(items).map(i => i.number)).toEqual(['1', '1.1', '2']);
    expect(numberSections(items)[1]).toMatchObject({ title: 'Setup', from: 120, number: '1.1' });
  });

  it('copes with empty input and with only unnumbered headings', () => {
    expect(numberSections([])).toEqual([]);
    expect(numberSections([{ level: 4, starred: true }]).map(i => i.number)).toEqual([null]);
  });
});

describe('helpers', () => {
  const items = [{ line: 3 }, { line: 10 }, { line: 25 }];

  it('finds the section in effect at a line', () => {
    expect(sectionIndexAt(items, 1)).toBe(-1);
    expect(sectionIndexAt(items, 3)).toBe(0);
    expect(sectionIndexAt(items, 9)).toBe(0);
    expect(sectionIndexAt(items, 10)).toBe(1);
    expect(sectionIndexAt(items, 1000)).toBe(2);
    expect(sectionIndexAt([], 5)).toBe(-1);
  });

  it('formats labels the way history stores them', () => {
    expect(formatSection({ number: '3.2', title: 'Setup' })).toBe('3.2 Setup');
    expect(formatSection({ number: null, title: 'Acknowledgements' })).toBe('Acknowledgements');
  });
});
