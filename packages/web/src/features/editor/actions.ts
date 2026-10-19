// The editing actions behind the top-bar menus (DESIGN §2.4 编辑 / 插入 / 格式) and the format toolbar, defined
// once so both show the same labels and shortcuts. Each runs a CodeMirror command on a view; whoever shows
// the action decides which view (the toolbar its own, a menubar item the bus's view of ctx.fileId).

import { selectAll } from '@codemirror/commands';
import { indentLess, indentMore } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import type { Command, EditorView, KeyBinding } from '@codemirror/view';
import { yUndoManagerKeymap } from 'y-codemirror.next';
import { insertList, insertSnippet, setSectionLevel, TEMPLATES, toggleCommand, type SectionCommand } from './commands.ts';

export interface EditorAction {
  id: string;
  label: string;
  /** DESIGN §6.3 notation ('Mod+B'); shown, not bound here (the keymaps live in session.ts). */
  shortcut?: string;
  /** Changes the text: unavailable while read-only. */
  writes: boolean;
  run: Command;
}

const yUndo = yUndoManagerKeymap[0]!.run!;
const yRedo = yUndoManagerKeymap[2]!.run!;

/**
 * Undo / redo through the file's Y.UndoManager. They write to the Y.Text directly, past CodeMirror's
 * readOnly (which only stops input), and a file can turn read-only while it is open with its undo history
 * kept (role lowered, paper archived): so they check it themselves.
 */
export const undo: Command = view => !view.state.readOnly && yUndo(view);
export const redo: Command = view => !view.state.readOnly && yRedo(view);

/** y-codemirror.next's yUndoManagerKeymap with the read-only check (the key is swallowed while read-only). */
export const undoKeymap: readonly KeyBinding[] = [
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
];

/** Runs a command and gives the editor the focus back (menus and toolbar buttons take it away). */
export function runAction(action: EditorAction, view: EditorView): boolean {
  if (action.writes && view.state.readOnly) return false;
  const done = action.run(view);
  view.focus();
  return done;
}

export const ACTIONS = {
  undo: { id: 'undo', label: '撤销', shortcut: 'Mod+Z', writes: true, run: undo },
  redo: { id: 'redo', label: '重做', shortcut: 'Mod+Y', writes: true, run: redo },
  find: { id: 'find', label: '查找', shortcut: 'Mod+F', writes: false, run: openSearchPanel },
  selectAll: { id: 'select-all', label: '全选', shortcut: 'Mod+A', writes: false, run: selectAll },

  bold: { id: 'bold', label: '粗体', shortcut: 'Mod+B', writes: true, run: toggleCommand('\\textbf') },
  italic: { id: 'italic', label: '斜体', shortcut: 'Mod+I', writes: true, run: toggleCommand('\\textit') },
  bulletList: { id: 'list-itemize', label: '无序列表', writes: true, run: insertList('itemize') },
  numberedList: { id: 'list-enumerate', label: '有序列表', writes: true, run: insertList('enumerate') },
  indentMore: { id: 'indent-more', label: '增加缩进', writes: true, run: indentMore },
  indentLess: { id: 'indent-less', label: '减少缩进', writes: true, run: indentLess },

  inlineMath: { id: 'math-inline', label: '行内公式', writes: true, run: insertSnippet(TEMPLATES.inlineMath) },
  displayMath: { id: 'math-display', label: '行间公式', writes: true, run: insertSnippet(TEMPLATES.displayMath) },
  figure: { id: 'figure', label: 'figure 环境', writes: true, run: insertSnippet(TEMPLATES.figure) },
  table: { id: 'table', label: 'table 环境', writes: true, run: insertSnippet(TEMPLATES.table) },
  cite: { id: 'cite', label: '引用', writes: true, run: insertSnippet(TEMPLATES.cite) },
  link: { id: 'link', label: '链接', writes: true, run: insertSnippet(TEMPLATES.link) },
  ref: { id: 'ref', label: '交叉引用', writes: true, run: insertSnippet(TEMPLATES.ref) },
} as const satisfies Record<string, EditorAction>;

/** The sectioning levels of the 节标题 menu, with their Chinese names (DESIGN §2.4 格式 → 节标题). */
export const SECTION_LEVELS: readonly { command: SectionCommand | null; label: string }[] = [
  { command: null, label: '正文' },
  { command: 'part', label: '部分' },
  { command: 'chapter', label: '章' },
  { command: 'section', label: '节' },
  { command: 'subsection', label: '小节' },
  { command: 'subsubsection', label: '小小节' },
  { command: 'paragraph', label: '段落' },
  { command: 'subparagraph', label: '子段落' },
];

export function sectionAction(level: { command: SectionCommand | null; label: string }): EditorAction {
  return { id: `section-${level.command ?? 'none'}`, label: level.label, writes: true, run: setSectionLevel(level.command) };
}

/** Table sizes offered by the toolbar's table ▾ (rows × columns). */
export const TABLE_SIZES: readonly [number, number][] = [[2, 2], [3, 3], [4, 4], [3, 2], [5, 3]];

/** A `table` environment template with `rows × cols` empty cells. */
export function tableTemplate(rows: number, cols: number): string {
  let field = 1;
  const row = () => Array.from({ length: cols }, () => `$${field++}`).join(' & ');
  const body = Array.from({ length: rows }, row).join(' \\\\\n\t\t');
  const spec = Array.from({ length: cols }, () => 'c').join('|');
  return `\\begin{table}\n\t\\centering\n\t\\begin{tabular}{${spec}}\n\t\t${body}\n\t\\end{tabular}\n\t\\caption{\${${field}:Caption}}\n\t\\label{\${${field + 1}:tab:placeholder}}\n\\end{table}`;
}

export function tableAction(rows: number, cols: number): EditorAction {
  return { id: `table-${rows}x${cols}`, label: `${rows} × ${cols}`, writes: true, run: insertSnippet(tableTemplate(rows, cols)) };
}
