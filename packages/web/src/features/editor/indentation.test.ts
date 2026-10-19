import { indentUnit } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDecorations, calculateIndent, guideColumns, indentationMarkers, updateDecorations } from './indentation.ts';

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

/** Line start → the style of its hanging-indent decoration. */
function styles(set: ReturnType<typeof buildDecorations>, state: EditorState): Map<number, string> {
  const out = new Map<number, string>();
  set.between(0, state.doc.length, (from, _to, deco) => {
    out.set(state.doc.lineAt(from).number, String((deco.spec as { attributes?: { style?: string } }).attributes?.style));
  });
  return out;
}

describe('hanging indentation of wrapped lines (ported from Overleaf line-wrapping-indentation.ts)', () => {
  it('measures leading spaces and tabs in columns, capped', () => {
    expect(calculateIndent('    \\item x', 4)).toBe(4);
    expect(calculateIndent('\t\\item', 4)).toBe(4);
    expect(calculateIndent('  \tx', 4)).toBe(4);   // a tab goes to the next tab stop
    expect(calculateIndent('\t\t  x', 4)).toBe(10);
    expect(calculateIndent('x', 4)).toBe(0);
    expect(calculateIndent('        x', 4, 5)).toBe(5);
  });

  it('gives each indented line text-indent −N ch and N ch more padding, so wrapped rows line up', () => {
    const state = EditorState.create({ doc: 'a\n    b\n\tc\nd' });
    const lines = styles(buildDecorations(state, 100), state);
    expect([...lines.keys()]).toEqual([2, 3]);
    expect(lines.get(2)).toBe('text-indent: -4ch; padding-left: calc(4ch + 6px)');
    expect(lines.get(3)).toBe('text-indent: -4ch; padding-left: calc(4ch + 6px)');
    // No room (maxIndent 0, before the first measurement): no decorations.
    expect(buildDecorations(state, 0).size).toBe(0);
  });

  it('updates only the changed lines', () => {
    let last: ViewUpdate | null = null;
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: 'a\n    b\nc', extensions: EditorView.updateListener.of(u => (last = u)) }),
    });
    views.push(view);
    let set = buildDecorations(view.state, 100);
    view.dispatch({ changes: [{ from: 0, insert: '  ' }, { from: view.state.doc.line(2).from, to: view.state.doc.line(2).from + 4 }] });
    set = updateDecorations(set, last!, 100);
    expect(styles(set, view.state)).toEqual(new Map([[1, 'text-indent: -2ch; padding-left: calc(2ch + 6px)']]));
    view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\t\td' } });
    set = updateDecorations(set, last!, 100);
    expect([...styles(set, view.state).keys()]).toEqual([1, 4]);
  });
});

describe('indentation guides', () => {
  it('draws a guide at every indent level inside the leading whitespace, none in the first column', () => {
    expect(guideColumns(0, 4)).toEqual([]);
    expect(guideColumns(4, 4)).toEqual([]);
    expect(guideColumns(5, 4)).toEqual([4]);
    expect(guideColumns(12, 4)).toEqual([4, 8]);
    expect(guideColumns(12, 0)).toEqual([]);
  });

  it('decorates the visible lines; blank lines take the smaller indentation of their neighbours', () => {
    const doc = ['\\begin{itemize}', '    \\item a', '        nested', '', '        more', '    \\item b', '', '\\end{itemize}'].join('\n');
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc, extensions: [indentUnit.of('    '), indentationMarkers()] }),
    });
    views.push(view);
    const guided = [...view.contentDOM.querySelectorAll('.cm-line')].map(line =>
      line.classList.contains('lt-indent-guides') ? (line.getAttribute('style') ?? '').match(/calc\([^)]*\)/g)?.join(' ') : null);
    expect(guided).toEqual([null, null, 'calc(4ch + 6px)', 'calc(4ch + 6px)', 'calc(4ch + 6px)', null, null, null]);
    // Indenting a line updates its guides.
    view.dispatch({ changes: { from: view.state.doc.line(6).from, insert: '    ' } });
    expect(view.contentDOM.querySelectorAll('.cm-line')[5]!.classList.contains('lt-indent-guides')).toBe(true);
  });
});
