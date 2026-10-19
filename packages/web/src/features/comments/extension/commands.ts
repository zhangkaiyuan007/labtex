// Editor commands of the comments feature (DESIGN §2.5, §6.3): start a comment on the selection
// (Ctrl/⌘+Shift+C, the floating button, the 插入 menu), toggle the review panel (Mod+J), and focus a
// thread's card and anchor.

import { can, type ProjectRole } from '@labtex/shared';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useComments } from '../store.ts';
import { draftField, setDraft, setFocusThread, threadRangesField } from './state.ts';

/**
 * Opens the draft card for [from, to): the panel opens on "本文件", the range is highlighted and the card's
 * box takes focus once it is positioned (DESIGN §2.5 点[批注]之后). With a draft already open it moves that
 * draft to the new range; the card, and the text typed into it, stay.
 */
export function startDraft(view: EditorView, from: number, to: number): void {
  if (from >= to) return;
  const store = useComments.getState();
  store.setScope('file');
  store.select(null);
  store.setPanelOpen(true);   // a draft shows the panel by itself (ReviewColumn)
  view.dispatch({ effects: [setDraft.of({ from, to, quotedText: view.state.sliceDoc(from, to) }), setFocusThread.of({ selected: null })] });
}

export function cancelDraft(view: EditorView): void {
  if (view.state.field(draftField, false)) view.dispatch({ effects: setDraft.of(null) });
}

/**
 * The add-comment command for a role. An empty selection takes the word at the cursor, as Overleaf does;
 * without a word there is nothing to comment on and the key does nothing.
 */
export function addCommentCommand(role: ProjectRole): (view: EditorView) => boolean {
  return view => {
    if (!can(role, 'comment.write')) return false;
    let { from, to } = view.state.selection.main;
    if (from === to) {
      const word = view.state.wordAt(from);
      if (!word) return false;
      ({ from, to } = word);
      view.dispatch({ selection: EditorSelection.range(from, to) });
    }
    startDraft(view, from, to);
    return true;
  };
}

/** Mod+J in the editor of `fileId`: opened by hand there, the panel shows even without comments. */
export function togglePanelCommand(fileId?: number): () => boolean {
  return () => {
    useComments.getState().togglePanel(fileId);
    return true;
  };
}

/**
 * Makes `threadId` the active card: selected in the store and in the editor, the cursor moved to its
 * anchor and that line scrolled to the middle (DESIGN §2.5 卡片排布). Does nothing to the text when the
 * thread has no range in this editor.
 */
export function focusThread(view: EditorView, threadId: number, opts: { scroll?: boolean } = {}): void {
  useComments.getState().select(threadId);
  const r = view.state.field(threadRangesField).ranges.find(x => x.id === threadId);
  if (!r) {
    view.dispatch({ effects: setFocusThread.of({ selected: threadId }) });
    return;
  }
  view.dispatch({
    selection: EditorSelection.cursor(r.from),
    effects: [setFocusThread.of({ selected: threadId }), ...(opts.scroll === false ? [] : [EditorView.scrollIntoView(r.from, { y: 'center' })])],
  });
}
