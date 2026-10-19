import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { parser as bibtexParser } from '../lang-bibtex/bibtex.mjs';
import { buildInsert, latexCloseBrackets } from './close-brackets.ts';
import { bibKeysIn, labelsIn, prepareSnippetTemplate } from './complete.ts';
import { latex } from './index.ts';
import { parser } from './latex.mjs';

// Overleaf examples ported into ./corpus (≥ 10 files, WP7 acceptance: they parse without errors).
const corpus = import.meta.glob<string>('./corpus/*.tex', { query: '?raw', import: 'default', eager: true });

describe('lezer-latex grammar', () => {
  it('parses the ported Overleaf corpus without error nodes (strict mode)', () => {
    const files = Object.entries(corpus);
    expect(files.length).toBeGreaterThanOrEqual(10);
    const strict = parser.configure({ strict: true });
    for (const [name, text] of files) {
      expect(() => strict.parse(text), name).not.toThrow();
      let errors = 0;
      parser.parse(text).iterate({ enter: n => void (n.type.isError && errors++) });
      expect(errors, name).toBe(0);
    }
  });

  it('builds a CodeMirror language that highlights commands, math and comments', () => {
    const state = EditorState.create({ doc: '\\section{Intro} $x^2$ % note', extensions: [latex()] });
    const names = new Set<string>();
    parser.parse(state.doc.toString()).iterate({ enter: n => void names.add(n.type.name) });
    expect(names).toContain('SectioningCommand');
    expect(names).toContain('InlineMath');
    expect(names).toContain('Comment');
  });

  it('parses BibTeX entries', () => {
    const tree = bibtexParser.parse('@article{knuth84, author = {Donald Knuth}, year = 1984}\n@string{x = "y"}');
    const keys: string[] = [];
    const text = '@article{knuth84, author = {Donald Knuth}, year = 1984}\n@string{x = "y"}';
    tree.iterate({ enter: n => void (n.type.name === 'CitationKey' && keys.push(text.slice(n.from, n.to))) });
    expect(keys).toEqual(['knuth84']);
  });
});

describe('bracket closing rules (ported from Overleaf close-bracket-config.ts)', () => {
  const at = (doc: string) => {
    const head = doc.indexOf('|');
    return { state: EditorState.create({ doc: doc.replace('|', '') }), head };
  };
  const insert = (doc: string, open: string) => {
    const { state, head } = at(doc);
    return buildInsert(state, head, open);
  };

  it('pairs braces, brackets and dollars', () => {
    expect(insert('a|', '{')).toBe('{}');
    expect(insert('a|', '[')).toBe('[]');
    expect(insert('a |', '$')).toBe('$$');
  });

  it('does not close escaped characters, closes the display-math forms', () => {
    expect(insert('\\|', '{')).toBe('{');
    expect(insert('\\|', '$')).toBe('$');
    expect(insert('\\|', '[')).toBe('[\\]');
    expect(insert('\\|', '(')).toBe('(\\)');
    expect(insert('a|', '(')).toBe('(');
    expect(insert('\\\\|', '{')).toBe('{}');
  });

  it('avoids an odd number of dollar signs and does not close before a command', () => {
    expect(insert('$|', '$')).toBe('$');
    expect(insert('|\\alpha', '$')).toBe('$');
    expect(insert('|\\,', '$')).toBe('$$');
  });
});

describe('completion helpers', () => {
  it('converts Ace placeholders to CodeMirror fields', () => {
    expect(prepareSnippetTemplate('\\section{$1}')).toBe('\\section{#{1}}${}');
  });

  it('collects labels and BibTeX keys', () => {
    expect(labelsIn('\\label{sec:a} text \\label{ eq:1 }')).toEqual(['sec:a', 'eq:1']);
    expect(bibKeysIn('@article{a1,\n title={x}}\n@String{s = "y"}\n@inproceedings{ b-2 ,}')).toEqual(['a1', 'b-2']);
  });
});

describe('bracket closing in the editor (input handler)', () => {
  function editor(doc: string, at = doc.length) {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc, selection: EditorSelection.cursor(at), extensions: [latexCloseBrackets()] }),
    });
    const type = (text: string) => {
      const { from, to } = view.state.selection.main;
      const handled = view.state.facet(EditorView.inputHandler).some(h => h(view, from, to, text, () => view.state.update({ changes: { from, to, insert: text } })));
      if (!handled) view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
    };
    return { view, type };
  }

  it('inserts the pair, steps over the closer it added, and Backspace removes an empty pair', () => {
    const { view, type } = editor('x');
    type('{');
    expect(view.state.doc.toString()).toBe('x{}');
    type('a');
    type('}');
    expect(view.state.doc.toString()).toBe('x{a}');
    expect(view.state.selection.main.head).toBe(4);
    type('[');
    expect(view.state.doc.toString()).toBe('x{a}[]');
    runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Backspace' }), 'editor');
    expect(view.state.doc.toString()).toBe('x{a}');
    view.destroy();
  });

  it('wraps a selection, and leaves a lone ( alone', () => {
    const { view, type } = editor('see this');
    view.dispatch({ selection: { anchor: 4, head: 8 } });
    type('$');
    expect(view.state.doc.toString()).toBe('see $this$');
    view.dispatch({ selection: { anchor: 0 } });
    type('(');
    expect(view.state.doc.toString()).toBe('(see $this$');
    view.destroy();
  });

  it('does nothing in a read-only editor', () => {
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: '', extensions: [latexCloseBrackets(), EditorState.readOnly.of(true)] }) });
    const handled = view.state.facet(EditorView.inputHandler).some(h => h(view, 0, 0, '{', () => view.state.update({})));
    expect(handled).toBe(false);
    view.destroy();
  });
});
