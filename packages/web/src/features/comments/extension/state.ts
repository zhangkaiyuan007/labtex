// Editor state of the comments extension (ARCH §8.7, DESIGN §2.5 "正文里的高亮"):
//   threadRangesField  where each open thread of this file sits (set by the resolver, mapped through edits)
//   draftField         the range of the comment being written (the draft card), mapped through edits;
//                      it collapses (and keeps the card) when its text is deleted
//   focusField         the selected card and the hovered card
// and the mark decorations drawn from them. Resolved threads and collapsed (detached) anchors get no mark.

import { reattachCollapsedQuote } from '@labtex/shared';
import { EditorState, StateEffect, StateField, type ChangeDesc, type Text } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type { DraftRange, ThreadRange } from '../local-types.ts';

export interface ThreadRanges {
  /** Attached threads of this file with their current range, sorted by `from`. */
  ranges: readonly ThreadRange[];
  /** Open threads of this file whose anchor does not resolve here (local view of "游离"). */
  detached: ReadonlySet<number>;
}

export const setThreadRanges = StateEffect.define<{ ranges: readonly ThreadRange[]; detached: readonly number[] }>();
export const setDraft = StateEffect.define<DraftRange | null>();
export const setFocusThread = StateEffect.define<{ selected?: number | null; hovered?: number | null }>();

/**
 * Maps a quoted range through an edit the way its relative positions behave (ARCH §8.4): the start sticks
 * to the first quoted character (text typed just before stays outside), the end to the last one (text
 * typed just after stays outside). Null when the range collapsed.
 */
export function mapRange<R extends { from: number; to: number }>(r: R, changes: ChangeDesc): R | null {
  const from = changes.mapPos(r.from, 1);
  const to = changes.mapPos(r.to, -1);
  return from < to ? { ...r, from, to } : null;
}

const byFrom = (a: ThreadRange, b: ThreadRange) => a.from - b.from || a.id - b.id;

export const threadRangesField = StateField.define<ThreadRanges>({
  create: () => ({ ranges: [], detached: new Set() }),
  update(value, tr) {
    let v = value;
    if (tr.docChanged && v.ranges.length > 0) {
      const ranges: ThreadRange[] = [];
      const detached = new Set(v.detached);
      for (const r of v.ranges) {
        const m = mapRange(r, tr.changes);
        if (m) ranges.push(m);
        else detached.add(r.id);   // the quoted text was deleted; the resolver confirms after its debounce
      }
      v = { ranges, detached };
    }
    for (const e of tr.effects) {
      if (e.is(setThreadRanges)) v = { ranges: [...e.value.ranges].sort(byFrom), detached: new Set(e.value.detached) };
    }
    return v;
  },
});

/**
 * Maps the draft through an edit. When its text is deleted the draft does not go away — the card holds what
 * the user has typed — it collapses at the spot instead, and re-attaches when the same text is back: right
 * at the spot (the rule of shared/anchors.ts that threads follow too), or where it sat inside a larger
 * deletion that was undone (a co-author deleted the whole sentence, then pressed Ctrl+Z).
 */
export function mapDraft(d: DraftRange, changes: ChangeDesc, doc: Text): DraftRange {
  let gone = d.collapsed;
  const justDeleted = !gone;
  if (!gone) {
    const m = mapRange(d, changes);
    if (m) return m;
    let offset = 0;
    changes.iterChangedRanges((fromA, toA) => {
      if (fromA <= d.from && d.from <= toA) offset = d.from - fromA;
    });
    gone = { offset };
  }
  const at = changes.mapPos(d.from, -1);
  // Inside the deletion's own edit, the text at the offset is whatever followed it, not the text back.
  const back = textBackAt(doc, at, justDeleted ? 0 : gone.offset, d.quotedText);
  return back ? { ...back, quotedText: d.quotedText } : { from: at, to: at, quotedText: d.quotedText, collapsed: gone };
}

/**
 * The shortest text matched at its old place inside an undone deletion (the server's "原文至少 8 个字符"
 * of §8.7): a short word could just happen to be there.
 */
const UNDO_MATCH_MIN_CHARS = 8;

/** Where `quoted` is back for a draft collapsed at `at`; only the text around the spot is read. */
function textBackAt(doc: Text, at: number, offset: number, quoted: string): { from: number; to: number } | null {
  const n = quoted.length;
  const start = Math.max(0, at - n);
  const adjacent = reattachCollapsedQuote(doc.sliceString(start, Math.min(doc.length, at + n)), at - start, quoted);
  if (adjacent) return { from: start + adjacent.from, to: start + adjacent.to };
  if (offset > 0 && n >= UNDO_MATCH_MIN_CHARS && doc.sliceString(at + offset, at + offset + n) === quoted) {
    return { from: at + offset, to: at + offset + n };
  }
  return null;
}

export const draftField = StateField.define<DraftRange | null>({
  create: () => null,
  update(value, tr) {
    let v = value && tr.docChanged ? mapDraft(value, tr.changes, tr.newDoc) : value;
    for (const e of tr.effects) if (e.is(setDraft)) v = e.value;
    return v;
  },
});

/** User actions after which a card picked by hand stops being the active one: the cursor takes over again. */
const CURSOR_TAKES_OVER = ['select', 'input', 'delete', 'move'] as const;

export const focusField = StateField.define<{ selected: number | null; hovered: number | null }>({
  create: () => ({ selected: null, hovered: null }),
  update(value, tr) {
    let v = value;
    // DESIGN §2.5: the active card is the one picked by hand, else the one the cursor is in. Moving the
    // cursor yourself ends the pick (focusThread's own cursor move is not a user event).
    if (v.selected !== null && tr.selection && CURSOR_TAKES_OVER.some(e => tr.isUserEvent(e))) v = { ...v, selected: null };
    for (const e of tr.effects) if (e.is(setFocusThread)) v = { ...v, ...e.value };
    return v;
  },
});

/** The thread whose range holds the main cursor (the "光标所在的" card), or null. */
export function cursorThreadId(state: EditorState): number | null {
  const head = state.selection.main.head;
  for (const r of state.field(threadRangesField).ranges) if (r.from <= head && head <= r.to) return r.id;
  return null;
}

const draftMark = Decoration.mark({ class: 'lt-comment-hl', attributes: { 'data-active': '', 'data-draft': '' } });
const marks = new Map<string, Decoration>();
/** One mark per thread and state, cached: equal decorations let CodeMirror skip redrawing the text. */
function markFor(threadId: number, active: boolean): Decoration {
  const key = `${threadId}:${active ? 1 : 0}`;
  let m = marks.get(key);
  if (!m) {
    m = Decoration.mark({ class: 'lt-comment-hl', attributes: active ? { 'data-thread': String(threadId), 'data-active': '' } : { 'data-thread': String(threadId) } });
    marks.set(key, m);
  }
  return m;
}

/** The highlight of every attached thread and of the draft; the active one (hover, selection, cursor) twice as strong. */
export function commentDecorations(state: EditorState): DecorationSet {
  const { ranges } = state.field(threadRangesField);
  const focus = state.field(focusField);
  const cursor = cursorThreadId(state);
  const out = ranges.map(r => markFor(r.id, r.id === focus.hovered || r.id === focus.selected || r.id === cursor).range(r.from, r.to));
  const draft = state.field(draftField);
  if (draft && !draft.collapsed) out.push(draftMark.range(draft.from, draft.to));
  return Decoration.set(out, true);
}

export const commentDecorationsExtension = EditorView.decorations.compute(
  [threadRangesField, draftField, focusField, 'selection'],
  commentDecorations,
);

/** The fields and the decorations: everything state-only the comments extension adds to an editor. */
export const commentsState = [threadRangesField, draftField, focusField, commentDecorationsExtension];
