// Types local to WP8's web feature (ARCH §2.2 rule 3: new types live in the feature, not in the frozen
// contracts). Listed in docs/wp/WP8.md.

import type { CommentThread } from '@labtex/shared';

/** A thread as the thread.upsert event carries it (no messages). */
export type ThreadInfo = Omit<CommentThread, 'messages'>;

/** Which threads the review column lists: the current file (positioned cards) or the whole paper. */
export type ReviewScope = 'file' | 'all';

/** A thread's anchor resolved in the open editor (CodeMirror offsets = Y.Text offsets). */
export interface ThreadRange { id: number; from: number; to: number }

/** The range a comment is being written for (the draft card), in editor offsets. */
export interface DraftRange {
  from: number;
  to: number;
  /** The text the comment was started on; if it is deleted and comes back (undo), the draft re-attaches. */
  quotedText: string;
  /**
   * Set when the commented text was deleted while the comment was being written: `from` = `to` is where the
   * deletion was, `offset` how far into the deleted text the commented text began (where an undo puts it
   * back). The card stays, with what was typed, and asks for a new selection; nothing is highlighted.
   */
  collapsed?: { offset: number };
}
