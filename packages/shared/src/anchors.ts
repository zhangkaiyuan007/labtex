// Re-attaching a collapsed text anchor (ARCH §8.4, §8.7): one rule for the browser (web/app/anchors.ts)
// and the server's anchor check (WP8's comments/detach.ts), so both decide the same way.
//
// Why it is needed: undoing a deletion in Yjs re-inserts *copies* of the deleted characters. The anchor's
// relative positions still name the deleted originals, which resolve to the collapse point. Only the
// Y.Doc that ran the undo links originals to copies (`item.redone`); that link is not part of any update
// or of the stored state, so other clients, the server and a reloaded document all still see the anchor
// detached after an undo. What every replica does see is the quoted text back in place, right next to
// the point where the anchor collapsed — and that is what this rule checks.

import { QUOTE_MAX_CHARS } from './constants.ts';

/**
 * For an anchor that collapsed at offset `at` of `text`: when the exact `quotedText` sits right after
 * `at` (or right before it), returns that range; null otherwise. A truncated quote (ending in '…' at
 * QUOTE_MAX_CHARS) or an empty one never re-attaches, since it cannot be compared exactly.
 *
 * Consequence (by design): typing the identical text back at the very spot also re-attaches it.
 */
export function reattachCollapsedQuote(text: string, at: number, quotedText: string): { from: number; to: number } | null {
  if (quotedText === '' || isTruncatedQuote(quotedText)) return null;
  if (!Number.isInteger(at) || at < 0 || at > text.length) return null;
  const n = quotedText.length;
  if (text.startsWith(quotedText, at)) return { from: at, to: at + n };
  if (at >= n && text.startsWith(quotedText, at - n)) return { from: at - n, to: at };
  return null;
}

/** Shortest quote repairDamagedQuote works with: below it, a scattered match is too likely to be chance. */
export const QUOTE_REPAIR_MIN_CHARS = 8;

/**
 * For an anchor whose range [from, to) still resolves but no longer holds its quote: the shortest window near it
 * that contains every character of `quotedText` in order (a subsequence: text typed inside the quote is
 * allowed), when there is one; null otherwise — also when the range still holds the quote that way, which is
 * the normal "edited inside" case and stays as it is.
 *
 * Why it is needed: when a collaborator typed inside the quote before it was deleted, an undo of the deletion
 * re-inserts copies of two separately inserted runs, and on every replica but the undoing one (no `item.redone`
 * link, see the file comment) the two ends resolve to different, wrong places — e.g. "very brown fox jumps …"
 * for a quote "quick brown fox" that now reads "quick very brown fox". Not collapsed, so the collapsed rule above
 * never runs, and the highlight would silently cover other text.
 *
 * The window must overlap [from, to), lie within quotedText.length characters of it, and be at most twice as
 * long as the quote. Quotes shorter than QUOTE_REPAIR_MIN_CHARS, truncated quotes and ranges more than four
 * times the quote's length are left alone.
 */
export function repairDamagedQuote(text: string, from: number, to: number, quotedText: string): { from: number; to: number } | null {
  const n = quotedText.length;
  if (n < QUOTE_REPAIR_MIN_CHARS || isTruncatedQuote(quotedText)) return null;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > text.length || from >= to) return null;
  if (to - from > 4 * n) return null;
  if (holdsInOrder(text, from, to, quotedText)) return null;
  const lo = Math.max(0, from - n);
  const hi = Math.min(text.length, to + n);
  let best: { from: number; to: number } | null = null;
  for (let i = lo; i < hi; i++) {
    if (text.charCodeAt(i) !== quotedText.charCodeAt(0)) continue;
    // Forward: the earliest end of a match starting at i; then backward from that end: the latest start.
    let k = 0;
    let j = i;
    for (; j < hi && k < n; j++) if (text.charCodeAt(j) === quotedText.charCodeAt(k)) k++;
    if (k < n) break;                      // no later start can match either
    let start = j;
    for (k = n - 1; k >= 0; ) if (text.charCodeAt(--start) === quotedText.charCodeAt(k)) k--;
    if (j - start <= 2 * n && start < to && j > from && (!best || j - start < best.to - best.from)) best = { from: start, to: j };
    i = start;                             // the next window starts after this one's start
  }
  return best;
}

/** Whether text[from, to) contains every character of `needle` in order. */
function holdsInOrder(text: string, from: number, to: number, needle: string): boolean {
  let k = 0;
  for (let i = from; i < to && k < needle.length; i++) if (text.charCodeAt(i) === needle.charCodeAt(k)) k++;
  return k === needle.length;
}

/** Whether a quotedText was cut to QUOTE_MAX_CHARS with a trailing '…' (makeAnchor's truncation). */
export function isTruncatedQuote(quotedText: string): boolean {
  return quotedText.length >= QUOTE_MAX_CHARS - 1 && quotedText.endsWith('…');
}
