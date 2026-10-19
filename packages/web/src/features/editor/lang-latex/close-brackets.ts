// Bracket auto-closing for LaTeX (ARCH §8.5: "closeBrackets（LaTeX 配置从 Overleaf close-bracket-config.ts 移植）").
//
// The rules of `buildInsert` and `countSurroundingCharacters` are ported from Overleaf
// services/web/frontend/js/features/source-editor/languages/latex/close-bracket-config.ts
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0. Overleaf feeds them to a patched
// @codemirror/autocomplete that calls a `buildInsert` hook; the stock package (6.20.3, ARCH §1.4) has no
// such hook, so labtex runs the same rules from its own input handler. The surrounding machinery (input
// handler, skipping over an auto-inserted closer, deleting an empty pair with Backspace) is labtex's.
//
// Rules: `{` → `{}` but `\{` stays; `[` → `[]`, `\[` → `\[\]`; `(` only closes as `\(` → `\(\)`;
// `$` → `$$` unless escaped, before a command, or when that would leave an odd number of dollars.

import { CharCategory, EditorSelection, Prec, RangeSet, RangeValue, StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

const OPENERS: Record<string, string> = { '$': '$', '[': ']', '{': '}', '(': ')' };

/** One code unit before / after `pos` (the documents here are BMP-only where it matters: ASCII brackets). */
const prevChar = (doc: Text, pos: number) => (pos > 0 ? doc.sliceString(pos - 1, pos) : '');
const nextChar = (doc: Text, pos: number) => doc.sliceString(pos, pos + 1);

/** What typing `open` at an empty cursor inserts (ported rules). Returning `open` alone means "do not close". */
export function buildInsert(state: EditorState, head: number, open: string): string {
  const close = OPENERS[open] ?? '';
  const doc = state.doc;
  switch (open) {
    case '$': {
      const prev = prevChar(doc, head);
      if (prev === '\\') {
        // add an unprefixed closing dollar to \\$, don't auto-close \$
        return prevChar(doc, head - 1) === '\\' ? '$$' : '$';
      }
      if (nextChar(doc, head) === '\\') {
        // avoid auto-closing $ before a TeX command, but close before a control symbol (\\, \,)
        const postNext = doc.sliceString(head + 1, head + 2);
        return state.charCategorizer(head + 1)(postNext) !== CharCategory.Word ? '$$' : '$';
      }
      // avoid creating an odd number of dollar signs
      return countSurroundingCharacters(doc, head, '$') % 2 !== 0 ? '$' : '$$';
    }
    case '[': {
      if (prevChar(doc, head) === '\\') {
        // add an unprefixed closing bracket to \\[
        return prevChar(doc, head - 1) === '\\' ? '[]' : '[\\]';
      }
      return '[]';
    }
    case '(': {
      if (prevChar(doc, head) === '\\') {
        // don't auto-close \\(
        return prevChar(doc, head - 1) === '\\' ? '(' : '(\\)';
      }
      return '(';
    }
    case '{': {
      if (prevChar(doc, head) === '\\') {
        // add an unprefixed closing brace to \\{, don't auto-close \{
        return prevChar(doc, head - 1) === '\\' ? '{}' : '{';
      }
      return open + close;
    }
    default:
      return open + close;
  }
}

function countSurroundingCharacters(doc: Text, pos: number, insert: string): number {
  let count = 0;
  for (let to = pos; to > 0 && doc.sliceString(to - insert.length, to) === insert; to--) count++;
  for (let from = pos; from < doc.length && doc.sliceString(from, from + insert.length) === insert; from++) count++;
  return count;
}

// ---------------------------------------------------------------------------------------------------
// Tracking the closers we inserted, so typing them again steps over them and Backspace removes pairs
// ---------------------------------------------------------------------------------------------------

class CloserMarker extends RangeValue {
  readonly char: string;
  constructor(char: string) {
    super();
    this.char = char;
  }
  override eq(other: RangeValue): boolean {
    return other instanceof CloserMarker && other.char === this.char;
  }
}

const addCloser = StateEffect.define<{ pos: number; char: string }>({
  map: (v, mapping) => ({ pos: mapping.mapPos(v.pos, 1), char: v.char }),
});

const closersField = StateField.define<RangeSet<CloserMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    let value = set.map(tr.changes);
    if (tr.selection) {
      // Forget closers once the cursor leaves their line, like CodeMirror's own closeBrackets.
      const line = tr.state.doc.lineAt(tr.selection.main.head);
      value = value.update({ filter: from => from >= line.from && from <= line.to });
    }
    for (const effect of tr.effects) {
      if (effect.is(addCloser)) value = value.update({ add: [new CloserMarker(effect.value.char).range(effect.value.pos)] });
    }
    return value;
  },
});

function trackedCloserAt(state: EditorState, pos: number): string | null {
  let found: string | null = null;
  state.field(closersField, false)?.between(pos, pos, (from, _to, marker) => {
    if (from === pos) {
      found = marker.char;
      return false;
    }
    return undefined;
  });
  return found;
}

const inputHandler = EditorView.inputHandler.of((view, from, to, text) => {
  const state = view.state;
  if (view.composing || state.readOnly || text.length !== 1) return false;
  const sel = state.selection;
  if (sel.ranges.length !== 1) return false;
  const range = sel.main;

  // Step over a closer we inserted ourselves (not the backslash of `\]`: the user types `\]` in full).
  if (text !== '\\' && range.empty && from === to && from === range.head && trackedCloserAt(state, from) === text && nextChar(state.doc, from) === text) {
    view.dispatch({ selection: EditorSelection.cursor(from + 1), scrollIntoView: true, userEvent: 'input.type' });
    return true;
  }

  const close = OPENERS[text];
  if (close === undefined) return false;

  // Wrap a selection in a pair ($…$, {…}, […]); a lone ( is never paired.
  if (!range.empty) {
    if (text === '(') return false;
    view.dispatch({
      changes: [{ from: range.from, insert: text }, { from: range.to, insert: close }],
      selection: EditorSelection.range(range.anchor + 1, range.head + 1),
      userEvent: 'input.type',
    });
    return true;
  }
  if (from !== range.head || to !== range.head) return false;

  const insert = buildInsert(state, from, text);
  if (insert === text) return false;   // no closing: let the default input handling insert the character
  view.dispatch({
    changes: { from, insert },
    selection: EditorSelection.cursor(from + 1),
    effects: addCloser.of({ pos: from + 1, char: insert.slice(1, 2) }),
    scrollIntoView: true,
    userEvent: 'input.type',
  });
  return true;
});

/** Backspace between an opener and the closer we inserted for it deletes both. */
function deletePair(view: EditorView): boolean {
  const state = view.state;
  if (state.readOnly || state.selection.ranges.length !== 1) return false;
  const { head, empty } = state.selection.main;
  if (!empty || head === 0) return false;
  const before = prevChar(state.doc, head);
  const closer = trackedCloserAt(state, head);
  if (closer === null || OPENERS[before] === undefined) return false;
  // `\[` closes with `\]`: the tracked closer is the backslash, delete both two-character halves.
  const twoChar = closer === '\\' && nextChar(state.doc, head + 1) === OPENERS[before];
  const from = twoChar ? head - 2 : head - 1;
  const to = twoChar ? head + 2 : head + 1;
  if (twoChar && prevChar(state.doc, head - 1) !== '\\') return false;
  if (!twoChar && closer !== OPENERS[before]) return false;
  view.dispatch({ changes: { from, to }, selection: EditorSelection.cursor(from), userEvent: 'delete.backward' });
  return true;
}

/** The LaTeX bracket closing extension (input handler, tracking field, Backspace binding). */
export function latexCloseBrackets(): Extension {
  return [closersField, inputHandler, Prec.high(keymap.of([{ key: 'Backspace', run: deletePair }]))];
}
