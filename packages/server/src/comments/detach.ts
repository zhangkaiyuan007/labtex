// Server-side anchor check (ARCH §8.7): after every store of a text file, decide for each comment thread
// and each quote message anchored in it whether its range is still there — in both directions, so a thread
// that was detached comes back on its own.
//
//   threads (unresolved, detached ones included)
//     1. both ends resolve and from < to                  → attached (detached_at cleared)
//        … unless the range no longer holds the quote (in order) and the shortest window next to it that does
//        exists                                          → re-attached there (an undo of a deletion after
//                                                          someone typed inside the quote: the ends resolve
//                                                          beside the restored text on this replica)
//        both resolve but collapsed, and the exact quoted text sits right at the collapse point
//                                                        → re-attached there (what an undo of the deletion
//                                                          looks like on the server: Yjs' followUndoneDeletions
//                                                          only works in the Y.Doc that ran the undo)
//     2. still detached, quotedText ≥ 8 characters and found exactly once in the file
//                                                        → re-attached there ("cut, paste back elsewhere")
//     otherwise                                           → detached (detached_at set)
//   quote messages
//     resolve and from < to: text unchanged → 'ok', changed → 'modified' (a damaged range is repaired first,
//     as for threads); collapsed with the quote right at the collapse point → 'ok' (re-attached); otherwise →
//     'detached'.
//
// Re-attaching rebuilds the relative positions (from assoc 0, to assoc −1) and writes them back, so the
// next check, the browser and the jump target all see the restored range. The rule for collapsed anchors
// is @labtex/shared reattachCollapsedQuote, the one web/app/anchors.ts resolveAnchor() applies too; the rule for
// damaged ranges is @labtex/shared repairDamagedQuote.

import { isTruncatedQuote, reattachCollapsedQuote, repairDamagedQuote } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type * as Y from 'yjs';
import type { Deps } from '../contracts.ts';
import { log } from '../log.ts';
import {
  absoluteOffset, anchorBytesAt, decodeAnchorPosition, encodeAnchorPosition, lineAt, lineEndOf, truncateQuote,
} from './codec.ts';

/** Shortest quoted text that may be re-attached by a whole-file search (§8.7 step 2). */
export const REATTACH_SEARCH_MIN_CHARS = 8;

export type ThreadJudgement =
  | { kind: 'attached'; from: number; to: number }
  | { kind: 'reattached'; from: number; to: number; how: 'collapsed' | 'unique' | 'repaired' }
  | { kind: 'detached' };

/** §8.7 steps 1 and 2 for one thread anchor against the stored document. */
export function judgeThread(doc: Y.Doc, text: string, a: { from: Uint8Array; to: Uint8Array; quotedText: string }): ThreadJudgement {
  const from = absoluteOffset(doc, a.from);
  const to = absoluteOffset(doc, a.to);
  if (from !== null && to !== null) {
    if (from < to) {
      const fixed = repairDamagedQuote(text, from, to, a.quotedText);
      return fixed ? { kind: 'reattached', ...fixed, how: 'repaired' } : { kind: 'attached', from, to };
    }
    const back = reattachCollapsedQuote(text, from, a.quotedText);
    if (back) return { kind: 'reattached', ...back, how: 'collapsed' };
  }
  if (a.quotedText.length >= REATTACH_SEARCH_MIN_CHARS && !isTruncatedQuote(a.quotedText)) {
    const at = uniqueOccurrence(text, a.quotedText);
    if (at !== null) return { kind: 'reattached', from: at, to: at + a.quotedText.length, how: 'unique' };
  }
  return { kind: 'detached' };
}

export interface QuoteJudgement { state: T.AnchorState; reattach: { from: number; to: number } | null }

/** §8.7 step 3 for one quote anchor (base64 positions, as stored in the message's TextAnchor). */
export function judgeQuote(doc: Y.Doc, text: string, a: { from: string; to: string; quotedText: string }): QuoteJudgement {
  const fromBytes = decodeAnchorPosition(a.from);
  const toBytes = decodeAnchorPosition(a.to);
  const from = fromBytes && absoluteOffset(doc, fromBytes);
  const to = toBytes && absoluteOffset(doc, toBytes);
  if (from === null || to === null) return { state: 'detached', reattach: null };
  if (from < to) {
    const fixed = repairDamagedQuote(text, from, to, a.quotedText);
    const r = fixed ?? { from, to };
    return { state: quoteMatches(text.slice(r.from, r.to), a.quotedText) ? 'ok' : 'modified', reattach: fixed };
  }
  const back = reattachCollapsedQuote(text, from, a.quotedText);
  return back ? { state: 'ok', reattach: back } : { state: 'detached', reattach: null };
}

/** Whether the text now in the range is still the quote (a truncated quote compares truncated). */
function quoteMatches(current: string, quotedText: string): boolean {
  return isTruncatedQuote(quotedText) ? truncateQuote(current) === quotedText : current === quotedText;
}

/** Offset of the only occurrence of `needle` (overlapping ones count), or null for none or several. */
export function uniqueOccurrence(text: string, needle: string): number | null {
  if (needle === '') return null;
  const first = text.indexOf(needle);
  if (first === -1) return null;
  return text.indexOf(needle, first + 1) === -1 ? first : null;
}

// =====================================================================================================
// The watcher: applies the judgements to the database and announces what changed
// =====================================================================================================

interface ThreadAnchorRow {
  id: number; anchor_from: Uint8Array; anchor_to: Uint8Array; quoted_text: string; line_hint: number; detached_at: number | null;
}

export interface AnchorWatcherHooks {
  now(): number;
  /** A thread's stored state changed: send thread.upsert to the project audience. */
  threadChanged(threadId: number): void;
}

export class AnchorWatcher {
  readonly #deps: Deps;
  readonly #hooks: AnchorWatcherHooks;

  constructor(deps: Deps, hooks: AnchorWatcherHooks) {
    this.#deps = deps;
    this.#hooks = hooks;
  }

  /** Subscribes to DocService; returns the unsubscribe function. */
  attach(): () => void {
    const offStored = this.#deps.docs.onDocStored(ev => this.#guard('docStored', () => this.checkFile(ev.projectId, ev.fileId, ev.doc, ev.text)));
    const offChanged = this.#deps.docs.onProjectChanged(ev => {
      if (ev.kind === 'tree') this.#guard('treeChanged', () => this.sweepTree(ev.projectId));
    });
    return () => {
      offStored();
      offChanged();
    };
  }

  /** Runs §8.7 steps 1–3 for one stored file. */
  checkFile(projectId: number, fileId: number, doc: Y.Doc, text: string): void {
    const { db } = this.#deps;
    const now = this.#hooks.now();
    const rows = db.all<ThreadAnchorRow>(
      `SELECT id, anchor_from, anchor_to, quoted_text, line_hint, detached_at FROM comment_threads
       WHERE project_id = ? AND resolved_at IS NULL AND file_id = ?`, projectId, fileId);
    const changed: number[] = [];
    db.tx(() => {
      for (const t of rows) {
        const j = judgeThread(doc, text, { from: t.anchor_from, to: t.anchor_to, quotedText: t.quoted_text });
        if (j.kind === 'attached') {
          const line = lineAt(text, j.from);
          if (t.detached_at !== null) {
            db.run(`UPDATE comment_threads SET detached_at = NULL, line_hint = ? WHERE id = ?`, line, t.id);
            changed.push(t.id);
          } else if (line !== t.line_hint) {
            // Only a hint (fallback jumps): kept fresh quietly, not worth an event per store.
            db.run(`UPDATE comment_threads SET line_hint = ? WHERE id = ?`, line, t.id);
          }
        } else if (j.kind === 'reattached') {
          const bytes = anchorBytesAt(doc, j.from, j.to);
          db.run(`UPDATE comment_threads SET anchor_from = ?, anchor_to = ?, detached_at = NULL, line_hint = ? WHERE id = ?`,
            bytes.from, bytes.to, lineAt(text, j.from), t.id);
          changed.push(t.id);
        } else if (t.detached_at === null) {
          db.run(`UPDATE comment_threads SET detached_at = ? WHERE id = ?`, now, t.id);
          changed.push(t.id);
        }
      }
    });
    for (const id of changed) this.#hooks.threadChanged(id);

    for (const m of this.#deps.messages.listQuotes(projectId, fileId)) {
      if (!m.anchor) continue;
      const j = judgeQuote(doc, text, m.anchor);
      let anchor: T.TextAnchor | undefined;
      if (j.reattach) {
        const bytes = anchorBytesAt(doc, j.reattach.from, j.reattach.to);
        const lineHint = lineAt(text, j.reattach.from);
        anchor = {
          ...m.anchor, from: encodeAnchorPosition(bytes.from), to: encodeAnchorPosition(bytes.to),
          lineHint, lineEnd: lineEndOf(lineHint, m.anchor.quotedText),
        };
      }
      if (j.state === m.anchorState && !anchor) continue;
      this.#deps.messages.update(m.id, anchor ? { anchorState: j.state, anchor } : { anchorState: j.state });
      this.#deps.channels.publishMessageUpdated(m.id);
    }
  }

  /**
   * After a file-tree change: threads whose file was deleted (file_id became NULL through the foreign key)
   * are detached, and quotes pointing at a file that no longer exists are 'detached' (§8.7, last item).
   * Threads of a renamed or moved file get the new path_hint, so the card's "来自 …" is current and, should
   * the file be deleted later, a detached card still names where its text was.
   */
  sweepTree(projectId: number): void {
    const { db } = this.#deps;
    const changed = new Set<number>();
    db.tx(() => {
      for (const r of db.all<{ id: number }>(
        `UPDATE comment_threads AS t SET path_hint = f.path FROM files AS f
         WHERE f.id = t.file_id AND t.project_id = ? AND t.path_hint <> f.path RETURNING id`, projectId)) changed.add(r.id);
      for (const r of db.all<{ id: number }>(
        `UPDATE comment_threads SET detached_at = ? WHERE project_id = ? AND file_id IS NULL AND detached_at IS NULL RETURNING id`,
        this.#hooks.now(), projectId)) changed.add(r.id);
    });
    for (const id of [...changed].sort((a, b) => a - b)) this.#hooks.threadChanged(id);

    const quotes = this.#deps.messages.listQuotes(projectId).filter(m => m.anchorState !== 'detached');
    if (quotes.length === 0) return;
    const live = new Set(db.all<{ id: number }>(`SELECT id FROM files WHERE project_id = ?`, projectId).map(r => r.id));
    for (const m of quotes) {
      if (m.anchor?.fileId != null && live.has(m.anchor.fileId)) continue;
      this.#deps.messages.update(m.id, { anchorState: 'detached' });
      this.#deps.channels.publishMessageUpdated(m.id);
    }
  }

  /** The check runs inside WP3's store hook: it must never throw into it. */
  #guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log.error(`comments: anchor check (${what}) failed`, { err });
    }
  }
}
