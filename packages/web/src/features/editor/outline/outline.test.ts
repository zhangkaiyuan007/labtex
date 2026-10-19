import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { extractSections, findAppendix, numberSections } from '@labtex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { latex } from '../lang-latex/index.ts';
import { mapAppendix, refreshAppendix, UNSCANNED } from './appendix.ts';
import { INCLUDE_LEVEL, nestOutline, updateProjection } from './extract.ts';
import {
  dirOf, headingIndexAt, OUTLINE_DELAY_MS, outlineExtension, outlineField, refreshOutline, resolveIncludePath, toOutlineItems,
} from './field.ts';

const corpus = import.meta.glob<string>('../lang-latex/corpus/*.tex', { query: '?raw', import: 'default', eager: true });

const book = [
  '\\documentclass{report}',
  '\\newcommand{\\fake}[1]{\\section{#1}}',
  '\\begin{document}',
  '\\part{Foundations}',
  '\\chapter{Intro}',
  '\\section{Motivation \\label{sec:m}}',
  'Text.',
  '\\subsection{Goals}',
  '\\subsubsection{Fine}',
  '\\section*{Unnumbered}',
  '\\section[Short]{Long \\texorpdfstring{$\\alpha$}{alpha} title}',
  '\\input{chapters/setup}',
  '\\chapter{Method}',
  '\\appendix',
  '\\chapter{Proofs}',
  '\\section{Lemma}',
  '\\end{document}',
].join('\n');

function outlineOf(doc: string) {
  const state = EditorState.create({ doc, extensions: [latex(), outlineField] });
  return { state, value: refreshOutline(state) };
}

describe('outline extraction', () => {
  it('finds part, chapter, section, subsection, subsubsection (starred too) with lines and levels', () => {
    const { value } = outlineOf(book);
    expect(value.status).toBe('complete');
    const headings = value.items.filter(i => i.kind === 'section');
    expect(headings.map(h => [h.line, h.level, h.title, h.starred])).toEqual([
      [4, 2, 'Foundations', false],
      [5, 3, 'Intro', false],
      [6, 4, 'Motivation', false],
      [8, 5, 'Goals', false],
      [9, 6, 'Fine', false],
      [10, 4, 'Unnumbered', true],
      [11, 4, 'Long alpha title', false],
      [13, 3, 'Method', false],
      [15, 3, 'Proofs', false],
      [16, 4, 'Lemma', false],
    ]);
  });

  it('numbers headings like LaTeX: starred unnumbered, parts in Roman numerals, appendix lettered', () => {
    const { value } = outlineOf(book);
    const items = toOutlineItems(value, arg => resolveIncludePath(arg, ''));
    const numbers = Object.fromEntries(items.filter(i => i.includePath === null).map(i => [i.title, i.number]));
    expect(numbers).toEqual({
      Foundations: 'I',
      Intro: '1',
      Motivation: '1.1',
      Goals: '1.1.1',
      Fine: null,                 // fourth tier below chapter: unnumbered (secnumdepth)
      Unnumbered: null,
      'Long alpha title': '1.2',
      Method: '2',
      Proofs: 'A',
      Lemma: 'A.1',
    });
  });

  it('records \\input / \\include lines with the resolved project path', () => {
    const { value } = outlineOf(book);
    const paths = new Set(['main.tex', 'chapters/setup.tex']);
    const items = toOutlineItems(value, arg => resolveIncludePath(arg, '', paths));
    const include = items.find(i => i.includePath !== null)!;
    expect(include).toMatchObject({ line: 12, includePath: 'chapters/setup.tex', number: null, level: INCLUDE_LEVEL });
  });

  it('ignores headings inside \\newcommand bodies', () => {
    const { value } = outlineOf(book);
    expect(value.items.some(i => i.line === 2)).toBe(false);
  });

  it('includes beamer frames, unnumbered', () => {
    const { value } = outlineOf('\\begin{document}\n\\begin{frame}{Overview}\nx\n\\end{frame}\n\\end{document}');
    const items = toOutlineItems(value, a => a);
    expect(items).toEqual([expect.objectContaining({ title: 'Overview', line: 2, number: null, level: 9 })]);
  });

  it('maps items through edits and re-extracts only the changed range', () => {
    const { state } = outlineOf(book);
    const first = state.update({ effects: [] }).state;
    const fresh = refreshOutline(first);
    // Insert two lines at the top: every heading moves down by two lines.
    const tr = first.update({ changes: { from: 0, insert: '% a\n% b\n' } });
    const mapped = tr.state.field(outlineField);
    expect(mapped.dirty).not.toBeNull();
    const again = updateProjection(tr.state, mapped.dirty!.from, mapped.dirty!.to, { ...fresh, items: fresh.items.map(i => ({ ...i, from: tr.changes.mapPos(i.from), to: tr.changes.mapPos(i.to), line: i.line + 2, toLine: i.toLine + 2 })) }, 20);
    expect(again.items.filter(i => i.kind === 'section').map(i => i.line)).toEqual([6, 7, 8, 10, 11, 12, 13, 15, 17, 18]);
    // Renaming a heading is picked up.
    const pos = tr.state.doc.toString().indexOf('Goals');
    const renamed = tr.state.update({ changes: { from: pos, to: pos + 5, insert: 'Aims' } });
    const next = refreshOutline(renamed.state.update({ effects: [] }).state);
    expect(next.items.find(i => i.line === 10)?.title).toBe('Aims');
  });

  it('nests the flat outline by level', () => {
    const nested = nestOutline([{ level: 3, t: 'a' }, { level: 4, t: 'b' }, { level: 5, t: 'c' }, { level: 4, t: 'd' }, { level: 3, t: 'e' }]);
    expect(nested.map(n => [n.item.t, n.children.map(c => [c.item.t, c.children.map(g => g.item.t)])])).toEqual([
      ['a', [['b', ['c']], ['d', []]]],
      ['e', []],
    ]);
  });
});

// ARCH §8.5: outline numbers come from the same algorithm as the history snapshots (shared/sections.ts),
// `\appendix` included.
describe('outline numbering = history numbering (shared extractSections + numberSections)', () => {
  const outlineNumbers = (text: string) => {
    const state = EditorState.create({ doc: text, extensions: [latex(), outlineField] });
    ensureSyntaxTree(state, state.doc.length, 5000);
    return toOutlineItems(refreshOutline(state), a => a).filter(i => i.includePath === null).map(i => `${i.line}:${i.number}`);
  };
  const historyNumbers = (text: string) => numberSections(extractSections(text)).map(s => `${s.line}:${s.number}`);
  const doc = (preamble: string, body: string) => `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\\section{One}\n\\section{Two}\n\\end{document}\n`;

  const lookAlikes: Record<string, string> = {
    'the real thing': doc('', '\\section{Zero}\n\\appendix\n'),
    '\\let in the preamble': doc('\\let\\oldappendix\\appendix\n', ''),
    '\\newcommand body in the preamble': doc('\\newcommand{\\myapp}{\\appendix}\n', ''),
    'verbatim environment': doc('', '\\begin{verbatim}\n\\appendix\n\\end{verbatim}\n'),
    'lstlisting, spaced \\begin': doc('', '\\begin {lstlisting}\n\\appendix\n\\end{lstlisting}\n'),
    'comment': doc('', 'Text. % \\appendix later\n'),
    'escaped backslash': doc('', 'a line break\\\\appendix\n'),
    'longer command name': doc('', '\\appendixname\n'),
    'inside a heading title': doc('', '\\section{About \\appendix}\n'),
    'inline \\verb (counted, as shared does)': doc('', 'Use \\verb|\\appendix| before the appendices.\n'),
    'commented \\begin{document}': `% \\begin{document}\n\\appendix\n\\section{A}\n`,
    'chapter file without \\begin{document}': '\\section{Main}\n\\appendix\n\\section{Extra}\n',
  };
  for (const [name, text] of Object.entries({ ...corpus, ...lookAlikes })) {
    it(name.replace(/^.*\//, ''), () => {
      expect(outlineNumbers(text)).toEqual(historyNumbers(text));
    });
  }

  it('the shared scan gives the field the positions it maps (\\appendix, \\begin{document})', () => {
    const text = lookAlikes['the real thing']!;
    expect(findAppendix(text)).toEqual({ at: text.indexOf('\\appendix'), documentAt: text.indexOf('\\begin{document}') });
    expect(findAppendix(lookAlikes['verbatim environment']!).at).toBeNull();
    expect(findAppendix(lookAlikes['chapter file without \\begin{document}']!)).toMatchObject({ at: 15, documentAt: null });
    // While a heading's argument is still open, everything after it is its title (lezer recovers sooner, so
    // the headings themselves differ there; the scan follows shared).
    expect(findAppendix(doc('', '\\section{Open\n\\appendix\n')).at).toBeNull();
  });
});

describe('\\appendix through edits (outline field)', () => {
  afterEach(() => vi.useRealTimers());

  it('rescans only after changes that can matter', () => {
    let state = EditorState.create({ doc: book });
    let value = refreshAppendix(UNSCANNED, state.doc, null);
    expect(value).toMatchObject({ at: book.indexOf('\\appendix'), mentioned: true, stale: false });
    const edit = (from: number, insert: string) => {
      const tr = state.update({ changes: { from, insert } });
      state = tr.state;
      return (value = mapAppendix(value, tr));
    };
    // Prose: nothing the scan reacts to.
    expect(edit(book.indexOf('Text.') + 4, ' More').stale).toBe(false);
    // A line with a command, a comment sign, a blank line: rescan.
    expect(edit(book.indexOf('\\chapter{Intro}') + 9, 'x').stale).toBe(true);
    value = refreshAppendix(value, state.doc, 0);
    expect(edit(state.doc.line(7).to, ' 100%').stale).toBe(true);
    value = refreshAppendix(value, state.doc, 0);
    expect(edit(state.doc.line(7).to, '\n').stale).toBe(true);
    // A file that never mentions \appendix is not scanned again until a change writes one.
    let plain = EditorState.create({ doc: '\\begin{document}\n\\section{A}\n' });
    let pv = refreshAppendix(UNSCANNED, plain.doc, null);
    expect(pv).toMatchObject({ at: null, mentioned: false });
    let tr = plain.update({ changes: { from: plain.doc.length, insert: '\\section{B}\n' } });
    pv = mapAppendix(pv, tr);
    expect(pv).toMatchObject({ stale: true, mentioned: false });
    expect(refreshAppendix(pv, tr.state.doc, 0)).toMatchObject({ at: null, stale: false });
    plain = tr.state;
    tr = plain.update({ changes: { from: plain.doc.length, insert: '\\appendix\n' } });
    pv = mapAppendix(pv, tr);
    expect(pv.mentioned).toBe(true);
    expect(refreshAppendix(pv, tr.state.doc, plain.doc.length).at).toBe(plain.doc.length);
  });

  it('agrees with a fresh scan after random edits (the field and its scheduler, as the editor runs them)', () => {
    vi.useFakeTimers();
    // Deterministic pseudo-random sequence (mulberry32).
    let seed = 7;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]!;
    const snippets = ['\\appendix', '\\appendix\n', '%', '% ', '\\', '\\begin{verbatim}\n', '\\end{verbatim}\n', '\\begin{document}\n',
      '\\section{', '}', '{', '[', ']', '\n', '\n\n', ' ', 'x', 'Text ', '\\section{New}\n', '\\cite{k}'];
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: book, extensions: [latex(), outlineExtension()] }) });
    // The answers seen, to make sure the edits moved, removed and brought back the appendix.
    const seen = { moved: 0, none: 0, some: 0 };
    let last: number | null = null;
    try {
      for (let step = 0; step < 400; step++) {
        const length = view.state.doc.length;
        const from = Math.floor(random() * (length + 1));
        const to = random() < 0.35 ? Math.min(length, from + Math.floor(random() * 14)) : from;
        view.dispatch({ changes: { from, to, insert: random() < 0.8 ? pick(snippets) : '' } });
        // Several edits may land between two refreshes, as when people type at once.
        if (random() < 0.5) {
          vi.advanceTimersByTime(OUTLINE_DELAY_MS + 1);
          const field = view.state.field(outlineField);
          expect({ step, at: field.appendix.at }).toEqual({ step, at: findAppendix(view.state.doc.toString()).at });
          if (field.appendix.at === null) seen.none++;
          else seen.some++;
          if (field.appendix.at !== last) seen.moved++;
          last = field.appendix.at;
        }
      }
    } finally {
      view.destroy();
    }
    expect(seen.none).toBeGreaterThan(10);
    expect(seen.some).toBeGreaterThan(10);
    expect(seen.moved).toBeGreaterThan(20);
  });
});

describe('outline helpers', () => {
  it('resolves include paths relative to the main file directory', () => {
    expect(resolveIncludePath('chapters/intro', 'paper')).toBe('paper/chapters/intro.tex');
    expect(resolveIncludePath('./a.tex', '')).toBe('a.tex');
    expect(resolveIncludePath('../shared/macros', 'paper')).toBe('shared/macros.tex');
    expect(resolveIncludePath('fig/plot.pgf', '')).toBe('fig/plot.pgf');
    expect(resolveIncludePath('data', '', new Set(['data']))).toBe('data');
    expect(dirOf('paper/main.tex')).toBe('paper');
    expect(dirOf('main.tex')).toBe('');
  });

  it('finds the heading in effect at a line, skipping include lines', () => {
    const items = [
      { title: 'A', number: '1', level: 4, line: 3, from: 0, includePath: null },
      { title: 'x', number: null, level: INCLUDE_LEVEL, line: 5, from: 0, includePath: 'x.tex' },
      { title: 'B', number: '2', level: 4, line: 9, from: 0, includePath: null },
    ];
    expect(headingIndexAt(items, 1)).toBe(-1);
    expect(headingIndexAt(items, 3)).toBe(0);
    expect(headingIndexAt(items, 6)).toBe(0);
    expect(headingIndexAt(items, 9)).toBe(2);
  });
});
