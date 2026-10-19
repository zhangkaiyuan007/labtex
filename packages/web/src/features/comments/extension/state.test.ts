import { EditorSelection, EditorState } from '@codemirror/state';
import { describe, expect, test } from 'vitest';
import {
  commentDecorations, commentsState, cursorThreadId, draftField, focusField, mapDraft, mapRange, setDraft, setFocusThread, setThreadRanges, threadRangesField,
} from './state.ts';

const doc = 'Prior work on retrieval focuses on single-hop settings.';
const at = (s: string) => doc.indexOf(s);

function stateWith(ranges: Array<{ id: number; from: number; to: number }>, detached: number[] = []) {
  const s = EditorState.create({ doc, extensions: commentsState });
  return s.update({ effects: setThreadRanges.of({ ranges, detached }) }).state;
}

/** [from, to, attributes] of every decoration. */
function marks(state: EditorState) {
  const out: Array<[number, number, Record<string, string>]> = [];
  commentDecorations(state).between(0, state.doc.length, (from, to, d) => {
    out.push([from, to, { ...(d.spec.attributes as Record<string, string>) }]);
  });
  return out;
}

describe('mapRange: like the anchor relative positions (from assoc 0, to assoc −1)', () => {
  const base = EditorState.create({ doc: 'abcXYZdef' });
  const r = { from: 3, to: 6 };
  test('text typed right before or right after stays outside; inside it grows', () => {
    expect(mapRange(r, base.update({ changes: { from: 3, insert: '__' } }).changes)).toEqual({ from: 5, to: 8 });
    expect(mapRange(r, base.update({ changes: { from: 6, insert: '__' } }).changes)).toEqual({ from: 3, to: 6 });
    expect(mapRange(r, base.update({ changes: { from: 4, insert: '__' } }).changes)).toEqual({ from: 3, to: 8 });
  });
  test('deleting the whole range collapses it (null)', () => {
    expect(mapRange(r, base.update({ changes: { from: 2, to: 7 } }).changes)).toBeNull();
    expect(mapRange(r, base.update({ changes: { from: 3, to: 5 } }).changes)).toEqual({ from: 3, to: 4 });
  });
});

describe('threadRangesField', () => {
  test('ranges follow edits; a range whose text is deleted counts as detached until the next resolve', () => {
    let s = stateWith([{ id: 1, from: at('retrieval'), to: at('retrieval') + 9 }, { id: 2, from: at('single'), to: at('single') + 10 }]);
    s = s.update({ changes: { from: 0, insert: 'NEW ' } }).state;
    expect(s.field(threadRangesField).ranges.map(r => [r.id, s.sliceDoc(r.from, r.to)])).toEqual([[1, 'retrieval'], [2, 'single-hop']]);
    const r1 = s.field(threadRangesField).ranges[0]!;
    s = s.update({ changes: { from: r1.from, to: r1.to } }).state;
    expect(s.field(threadRangesField).ranges.map(r => r.id)).toEqual([2]);
    expect([...s.field(threadRangesField).detached]).toEqual([1]);
    // The resolver's answer replaces the mapped guess.
    s = s.update({ effects: setThreadRanges.of({ ranges: [{ id: 1, from: 0, to: 3 }], detached: [] }) }).state;
    expect(s.field(threadRangesField).detached.size).toBe(0);
  });

  test('the draft range is mapped too and cleared with setDraft(null)', () => {
    let s = EditorState.create({ doc, extensions: commentsState });
    s = s.update({ effects: setDraft.of({ from: at('work'), to: at('work') + 4, quotedText: 'work' }) }).state;
    s = s.update({ changes: { from: 0, insert: '>> ' } }).state;
    const d = s.field(draftField)!;
    expect(s.sliceDoc(d.from, d.to)).toBe('work');
    expect(s.update({ effects: setDraft.of(null) }).state.field(draftField)).toBeNull();
  });

  test('deleting the draft\'s text keeps the draft, collapsed where the text was, and undoing brings it back', () => {
    const w = at('retrieval');
    let s = EditorState.create({ doc, extensions: commentsState });
    s = s.update({ effects: setDraft.of({ from: w, to: w + 9, quotedText: 'retrieval' }) }).state;
    // A co-author deletes "on retrieval focuses".
    const del = s.update({ changes: { from: at('on '), to: at(' on single') } }).state;
    expect(del.field(draftField)).toEqual({ from: at('on '), to: at('on '), quotedText: 'retrieval', collapsed: { offset: 3 } });
    expect(marks(del)).toEqual([]);   // nothing to highlight
    // Edits elsewhere move the spot; typing other text there does not re-attach it.
    let t = del.update({ changes: { from: 0, insert: '>> ' } }).state;
    expect(t.field(draftField)).toMatchObject({ from: at('on ') + 3, collapsed: { offset: 3 } });
    t = t.update({ changes: { from: at('on ') + 3, insert: 'search ' } }).state;
    expect(t.field(draftField)?.collapsed).toBeDefined();
    // Undo (the deleted text inserted again at the spot): the draft is back on "retrieval".
    const undone = del.update({ changes: { from: at('on '), insert: 'on retrieval focuses' } }).state;
    const d = undone.field(draftField)!;
    expect(d.collapsed).toBeUndefined();
    expect(undone.sliceDoc(d.from, d.to)).toBe('retrieval');
    expect(marks(undone)).toEqual([[d.from, d.to, { 'data-active': '', 'data-draft': '' }]]);
  });

  test('inside an undone larger deletion only a text of 8 characters or more is matched at its old place', () => {
    let s = EditorState.create({ doc: 'Prior work on it here.', extensions: commentsState });
    s = s.update({ effects: setDraft.of({ from: 11, to: 13, quotedText: 'on' }) }).state;
    const del = s.update({ changes: { from: 6, to: 16 } }).state;   // "work on it"
    expect(del.field(draftField)?.collapsed).toEqual({ offset: 5 });
    const undone = del.update({ changes: { from: 6, insert: 'work on it' } }).state;
    expect(undone.field(draftField)?.collapsed).toBeDefined();
  });

  test('mapDraft: the same text pasted or typed back at the spot re-attaches the draft', () => {
    const gone = { from: 4, to: 4, quotedText: 'XYZ', collapsed: { offset: 0 } };
    const base = EditorState.create({ doc: 'abc def' });
    const pasted = base.update({ changes: { from: 4, insert: 'XYZ' } });
    expect(mapDraft(gone, pasted.changes, pasted.newDoc)).toEqual({ from: 4, to: 7, quotedText: 'XYZ' });
    // Key by key: collapsed until the whole text is there.
    let d: ReturnType<typeof mapDraft> = gone;
    let s = base;
    for (const [i, ch] of [...'XYZ'].entries()) {
      expect(d.collapsed).toBeDefined();
      const tr = s.update({ changes: { from: 4 + i, insert: ch } });
      d = mapDraft(d, tr.changes, tr.newDoc);
      s = tr.state;
    }
    expect(d).toEqual({ from: 4, to: 7, quotedText: 'XYZ' });
  });
});

describe('highlight decorations (DESIGN §2.5 正文里的高亮)', () => {
  const r1 = { id: 1, from: at('retrieval'), to: at('retrieval') + 9 };
  const r2 = { id: 2, from: at('single'), to: at('single') + 10 };

  test('one mark per attached thread; detached ones have none', () => {
    const s = stateWith([r1], [2]);
    expect(marks(s)).toEqual([[r1.from, r1.to, { 'data-thread': '1' }]]);
  });

  test('the cursor inside a range, a hovered card or the selected card make it active (drawn twice as strong)', () => {
    let s = stateWith([r1, r2]);
    expect(marks(s).map(m => m[2]['data-active'])).toEqual([undefined, undefined]);
    s = s.update({ selection: EditorSelection.cursor(r2.from + 2) }).state;
    expect(cursorThreadId(s)).toBe(2);
    expect(marks(s).map(m => m[2]['data-active'] !== undefined)).toEqual([false, true]);
    s = s.update({ selection: EditorSelection.cursor(0), effects: setFocusThread.of({ hovered: 1 }) }).state;
    expect(marks(s).map(m => m[2]['data-active'] !== undefined)).toEqual([true, false]);
    s = s.update({ effects: setFocusThread.of({ hovered: null, selected: 2 }) }).state;
    expect(marks(s).map(m => m[2]['data-active'] !== undefined)).toEqual([false, true]);
  });

  test('the draft range is highlighted as active', () => {
    const s = stateWith([]).update({ effects: setDraft.of({ from: 0, to: 5, quotedText: 'Prior' }) }).state;
    expect(marks(s)).toEqual([[0, 5, { 'data-active': '', 'data-draft': '' }]]);
  });
});

test('a card picked by hand stays active until the user moves the cursor', () => {
  let s = stateWith([{ id: 1, from: at('retrieval'), to: at('retrieval') + 9 }, { id: 2, from: at('single'), to: at('single') + 10 }]);
  s = s.update({ selection: EditorSelection.cursor(at('retrieval')), effects: setFocusThread.of({ selected: 1 }) }).state;
  expect(s.field(focusField).selected).toBe(1);
  // A programmatic cursor move (focusThread, remote edits) keeps the pick.
  s = s.update({ selection: EditorSelection.cursor(0) }).state;
  expect(s.field(focusField).selected).toBe(1);
  s = s.update({ selection: EditorSelection.cursor(at('single') + 1), userEvent: 'select.pointer' }).state;
  expect(s.field(focusField).selected).toBeNull();
  expect(cursorThreadId(s)).toBe(2);
});
