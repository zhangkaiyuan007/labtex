import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { tableTemplate } from './actions.ts';
import {
  addCursorVertically, changeCase, currentSectionLevel, duplicateSelection, indentOrInsert, insertList, insertSnippet, setSectionLevel,
  toggleCommand,
} from './commands.ts';

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

/** A view on `doc`, where `[` and `]` mark the selection (or `|` a cursor). */
function view(doc: string, readOnly = false): EditorView {
  let anchor = doc.indexOf('[');
  let head: number;
  if (anchor >= 0) {
    head = doc.indexOf(']') - 1;
    doc = doc.replace('[', '').replace(']', '');
  } else {
    anchor = head = Math.max(doc.indexOf('|'), 0);
    doc = doc.replace('|', '');
  }
  const v = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [EditorState.allowMultipleSelections.of(true), EditorState.readOnly.of(readOnly)] }),
  });
  views.push(v);
  return v;
}
const text = (v: EditorView) => v.state.doc.toString();
const sel = (v: EditorView) => v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);

describe('editing commands', () => {
  it('toggles \\textbf around the selection, and back', () => {
    const v = view('a [bold] word');
    expect(toggleCommand('\\textbf')(v)).toBe(true);
    expect(text(v)).toBe('a \\textbf{bold} word');
    expect(sel(v)).toBe('bold');
    toggleCommand('\\textbf')(v);
    expect(text(v)).toBe('a bold word');
    const empty = view('x|y');
    toggleCommand('\\textit')(empty);
    expect(text(empty)).toBe('x\\textit{}y');
    expect(empty.state.selection.main.head).toBe(9);
  });

  it('refuses to write in a read-only editor', () => {
    const v = view('a [b] c', true);
    for (const cmd of [toggleCommand('\\textbf'), setSectionLevel('section'), insertList('itemize'), changeCase(true), duplicateSelection, indentOrInsert]) {
      expect(cmd(v)).toBe(false);
    }
    expect(text(v)).toBe('a b c');
  });

  it('changes the heading level of the line, or turns a line into a heading', () => {
    const v = view('\\section*{Intro|}');
    expect(currentSectionLevel(v)).toBe('section');
    setSectionLevel('subsection')(v);
    expect(text(v)).toBe('\\subsection*{Intro}');
    setSectionLevel(null)(v);
    expect(text(v)).toBe('Intro');
    setSectionLevel('chapter')(v);
    expect(text(v)).toBe('\\chapter{Intro}');
    expect(currentSectionLevel(v)).toBe('chapter');
  });

  it('wraps selected lines in a list, one \\item each', () => {
    const v = view('[apples\npears]');
    insertList('enumerate')(v);
    expect(text(v)).toBe('\\begin{enumerate}\n\t\\item apples\n\t\\item pears\n\\end{enumerate}');
  });

  it('inserts snippets, with the selection as the first field', () => {
    const v = view('see [this]');
    insertSnippet('\\href{${2:url}}{$1}')(v);
    expect(text(v)).toBe('see \\href{url}{this}');
    const m = view('|');
    insertSnippet('$$1$')(m);
    expect(text(m)).toBe('$$');
    expect(m.state.selection.main.head).toBe(1);
  });

  it('changes case, duplicates, adds cursors vertically, indents', () => {
    const c = view('[MiXed]');
    changeCase(true)(c);
    expect(text(c)).toBe('MIXED');
    changeCase(false)(c);
    expect(text(c)).toBe('mixed');

    const d = view('line|');
    duplicateSelection(d);
    expect(text(d)).toBe('line\nline');

    const m = view('ab|c\ndef\ngh');
    addCursorVertically(true)(m);
    expect(m.state.selection.ranges.map(r => r.head)).toEqual([2, 6]);
    expect(addCursorVertically(false)(view('|x'))).toBe(false);

    const t = view('|x');
    indentOrInsert(t);
    expect(text(t)).toBe('  x');   // indentUnit default (2 spaces) without the editor's facet
  });

  it('builds table templates of any size', () => {
    expect(tableTemplate(2, 3)).toContain('\\begin{tabular}{c|c|c}\n\t\t$1 & $2 & $3 \\\\\n\t\t$4 & $5 & $6\n\t\\end{tabular}');
    expect(tableTemplate(2, 3)).toContain('\\caption{${7:Caption}}');
  });
});
