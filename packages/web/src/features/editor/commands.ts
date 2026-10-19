// Editing commands behind the format toolbar, the top-bar menus and the shortcuts of DESIGN §6.3.
// Partly modelled on Overleaf's extensions/toolbar/commands.ts, sections.ts, lists.ts and
// commands/ranges.ts (https://github.com/overleaf/overleaf, commit e039ad2, AGPL-3.0): wrapping and
// toggling \textbf / \textit, changing the sectioning command of a line, case changes, line duplication.
// The implementations here are labtex's own, smaller versions.

import { snippet } from '@codemirror/autocomplete';
import {
  cursorDocEnd, cursorDocStart, cursorGroupBackward, cursorGroupForward, cursorPageUp, deleteGroupForward, emacsStyleKeymap,
  indentLess, indentMore, selectAll, selectDocEnd, selectDocStart, selectGroupBackward, selectGroupForward, selectPageUp,
} from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { openSearchPanel } from '@codemirror/search';
import { EditorSelection, type SelectionRange } from '@codemirror/state';
import type { Command, EditorView, KeyBinding } from '@codemirror/view';
import { prepareSnippetTemplate } from './lang-latex/complete.ts';

const writable = (view: EditorView) => !view.state.readOnly;

/**
 * Wraps each selection range in `\cmd{…}`, or unwraps it when the range is exactly the argument of that
 * command already (Overleaf's toggleRanges for bold / italic). An empty cursor gets `\cmd{}` with the
 * cursor inside.
 */
export const toggleCommand = (command: string): Command => view => {
  if (!writable(view)) return false;
  const prefix = `${command}{`;
  view.dispatch(view.state.changeByRange(range => {
    const before = view.state.sliceDoc(range.from - prefix.length, range.from);
    const after = view.state.sliceDoc(range.to, range.to + 1);
    if (before === prefix && after === '}') {
      return {
        changes: [{ from: range.from - prefix.length, to: range.from }, { from: range.to, to: range.to + 1 }],
        range: EditorSelection.range(range.anchor - prefix.length, range.head - prefix.length),
      };
    }
    return {
      changes: [{ from: range.from, insert: prefix }, { from: range.to, insert: '}' }],
      range: EditorSelection.range(range.anchor + prefix.length, range.head + prefix.length),
    };
  }), { scrollIntoView: true, userEvent: 'input.format' });
  return true;
};

/**
 * Inserts a snippet (Ace-style `$1` fields) at the main selection. Selected text becomes the content of
 * field 1, with its braces escaped so CodeMirror's snippet syntax keeps it literal.
 */
export const insertSnippet = (template: string): Command => view => {
  if (!writable(view)) return false;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  let prepared = prepareSnippetTemplate(template);
  if (selected) prepared = prepared.replace(/[#$]\{1(?::[^}]*)?\}/, () => selected.replace(/[{}]/g, m => `\\${m}`));
  snippet(prepared)(view, null, from, to);
  return true;
};

export const SECTION_COMMANDS = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'] as const;
export type SectionCommand = (typeof SECTION_COMMANDS)[number];

const HEADING_LINE_RE = /^(\s*)\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)(\*?)\s*\{(.*)\}(\s*)$/;

/**
 * Makes the cursor's line a heading of `command` (or plain text for null): an existing heading changes its
 * command, other text is wrapped (Overleaf toolbar/sections.ts, simplified to one line).
 */
export const setSectionLevel = (command: SectionCommand | null): Command => view => {
  if (!writable(view)) return false;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const m = HEADING_LINE_RE.exec(line.text);
  let insert: string;
  if (m) {
    insert = command === null ? `${m[1]}${m[4]}${m[5]}` : `${m[1]}\\${command}${m[3]}{${m[4]}}${m[5]}`;
  } else {
    if (command === null) return false;
    const indent = /^\s*/.exec(line.text)![0];
    insert = `${indent}\\${command}{${line.text.slice(indent.length)}}`;
  }
  // Cursor at the end of the title (inside the braces), or of the plain text.
  const close = insert.lastIndexOf('}');
  const head = line.from + (command === null || close < 0 ? insert.trimEnd().length : close);
  view.dispatch({ changes: { from: line.from, to: line.to, insert }, selection: { anchor: head }, scrollIntoView: true, userEvent: 'input.format' });
  return true;
};

/** The heading command of the cursor's line ('section', …) or null — the format toolbar shows it. */
export function currentSectionLevel(view: EditorView): SectionCommand | null {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  return (HEADING_LINE_RE.exec(line.text)?.[2] as SectionCommand | undefined) ?? null;
}

/** Wraps the selected lines in a list environment, one \item per non-empty line. */
export const insertList = (env: 'itemize' | 'enumerate'): Command => view => {
  if (!writable(view)) return false;
  const { from, to, empty } = view.state.selection.main;
  if (empty) return insertSnippet(`\\begin{${env}}\n\t\\item $1\n\\end{${env}}`)(view);
  const first = view.state.doc.lineAt(from);
  const last = view.state.doc.lineAt(to);
  const lines = view.state.sliceDoc(first.from, last.to).split('\n');
  const body = lines.map(l => (l.trim() ? `\t\\item ${l.trim()}` : l)).join('\n');
  const insert = `\\begin{${env}}\n${body}\n\\end{${env}}`;
  view.dispatch({ changes: { from: first.from, to: last.to, insert }, selection: { anchor: first.from + insert.length }, userEvent: 'input.format' });
  return true;
};

/** Upper / lower case of the selection (Ctrl+U / Ctrl+Shift+U). */
export const changeCase = (upper: boolean): Command => view => {
  if (!writable(view)) return false;
  view.dispatch(view.state.changeByRange(range => {
    if (range.empty) return { range };
    const text = view.state.sliceDoc(range.from, range.to);
    return { range, changes: { from: range.from, to: range.to, insert: upper ? text.toUpperCase() : text.toLowerCase() } };
  }), { userEvent: 'input.case' });
  return true;
};

/** Duplicates the selection, or the line when nothing is selected (Mod+Shift+D). */
export const duplicateSelection: Command = view => {
  if (!writable(view)) return false;
  view.dispatch(view.state.changeByRange(range => {
    if (range.empty) {
      const line = view.state.doc.lineAt(range.head);
      return { range: EditorSelection.cursor(range.head + line.length + 1), changes: { from: line.to, insert: `\n${line.text}` } };
    }
    const text = view.state.sliceDoc(range.from, range.to);
    return { range: EditorSelection.range(range.to, range.to + text.length), changes: { from: range.to, insert: text } };
  }), { userEvent: 'input.duplicate' });
  return true;
};

/** Adds a cursor on the line above or below the main one, same column (Ctrl/⌘+Alt+↑/↓). */
export const addCursorVertically = (down: boolean): Command => view => {
  const state = view.state;
  const ranges = [...state.selection.ranges];
  const head = down ? ranges.reduce((a, b) => (b.head > a.head ? b : a)) : ranges.reduce((a, b) => (b.head < a.head ? b : a));
  const line = state.doc.lineAt(head.head);
  const target = down ? line.number + 1 : line.number - 1;
  if (target < 1 || target > state.doc.lines) return false;
  const next = state.doc.line(target);
  const pos = Math.min(next.from + (head.head - line.from), next.to);
  view.dispatch({ selection: EditorSelection.create([...ranges, EditorSelection.cursor(pos)] as SelectionRange[], ranges.length), scrollIntoView: true });
  return true;
};

/** Tab: indentation at an empty cursor (spaces of the indent unit), indent the lines of a selection. */
export const indentOrInsert: Command = view => {
  if (!writable(view)) return false;
  if (view.state.selection.ranges.some(r => !r.empty)) return indentMore(view);
  view.dispatch(view.state.replaceSelection(view.state.facet(indentUnit)), { scrollIntoView: true, userEvent: 'input' });
  return true;
};

export { indentLess, indentMore, openSearchPanel, selectAll };

/**
 * EditorPrefs.keymap = 'emacs' (DESIGN §2.9 键位): CodeMirror's emacsStyleKeymap (C-a C-e C-b C-f C-p C-n C-d
 * C-h C-k C-o C-t) plus word and document motion on Meta. Ctrl-v (page down) is left out: without a kill ring
 * there is no C-y, and it would take away paste. These take precedence over the default bindings they
 * collide with (C-b bold, C-d delete line, C-f search on Linux and Windows), as in Overleaf's Emacs mode.
 */
export const emacsKeymap: readonly KeyBinding[] = [
  ...emacsStyleKeymap.filter(b => b.key !== 'Ctrl-v').map(b => ({ ...b, preventDefault: true })),
  { key: 'Alt-f', run: cursorGroupForward, shift: selectGroupForward, preventDefault: true },
  { key: 'Alt-b', run: cursorGroupBackward, shift: selectGroupBackward, preventDefault: true },
  { key: 'Alt-d', run: deleteGroupForward, preventDefault: true },
  { key: 'Alt-v', run: cursorPageUp, shift: selectPageUp, preventDefault: true },
  { key: 'Alt-<', run: cursorDocStart, shift: selectDocStart, preventDefault: true },
  { key: 'Alt->', run: cursorDocEnd, shift: selectDocEnd, preventDefault: true },
];

/** The environment and inline templates of the insert menu and the format toolbar. */
export const TEMPLATES = {
  inlineMath: '$$1$',
  displayMath: '\\[\n\t$1\n\\]',
  figure: '\\begin{figure}\n\t\\centering\n\t\\includegraphics[width=0.5\\linewidth]{$1}\n\t\\caption{${2:Caption}}\n\t\\label{${3:fig:placeholder}}\n\\end{figure}',
  table: '\\begin{table}\n\t\\centering\n\t\\begin{tabular}{${1:c|c}}\n\t\t$2 & $3 \\\\\n\t\t$4 & $5\n\t\\end{tabular}\n\t\\caption{${6:Caption}}\n\t\\label{${7:tab:placeholder}}\n\\end{table}',
  cite: '\\cite{$1}',
  ref: '\\ref{$1}',
  link: '\\href{${2:url}}{$1}',
} as const;
