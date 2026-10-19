import { EditorSelection, EditorState } from '@codemirror/state';
import { expect, test } from 'vitest';
import { columnKey } from './column.tsx';
import { commentsState, setDraft, setFocusThread, setThreadRanges } from './state.ts';

test('typing moves anchors without changing what the column shows; structure changes do', () => {
  let s = EditorState.create({ doc: 'alpha beta gamma delta', extensions: commentsState });
  s = s.update({ effects: setThreadRanges.of({ ranges: [{ id: 1, from: 6, to: 10 }, { id: 2, from: 17, to: 22 }], detached: [] }) }).state;
  const key = columnKey(s);

  // A keystroke before both anchors: positions move, the key stays (relayout only, no render).
  const typed = s.update({ changes: { from: 0, insert: 'x' } }).state;
  expect(columnKey(typed)).toBe(key);

  // Deleting a quoted range (the card moves to the detached group), a draft, a selection, the cursor
  // entering a range: each changes what the column renders.
  expect(columnKey(s.update({ changes: { from: 6, to: 10 } }).state)).not.toBe(key);
  const drafted = s.update({ effects: setDraft.of({ from: 0, to: 5, quotedText: 'alpha' }) }).state;
  expect(columnKey(drafted)).not.toBe(key);
  // … and so does deleting the draft's text (the card then says so).
  expect(columnKey(drafted.update({ changes: { from: 0, to: 5 } }).state)).not.toBe(columnKey(drafted));
  expect(columnKey(s.update({ effects: setFocusThread.of({ selected: 2 }) }).state)).not.toBe(key);
  expect(columnKey(s.update({ selection: EditorSelection.cursor(8) }).state)).not.toBe(key);
  // Hovering a card only restyles the text (decorations), not the column.
  expect(columnKey(s.update({ effects: setFocusThread.of({ hovered: 1 }) }).state)).toBe(key);
});
