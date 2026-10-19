// Text anchors on Yjs relative positions (ARCH §8.4), shared by WP2's "发到频道" and WP8's comments.
//
// An anchor is a pair of Y.RelativePosition, base64-encoded (`TextAnchor.from` / `.to`):
// - `from` uses assoc 0: it sticks to the first quoted character, so text typed just before the quote
//   stays outside it;
// - `to` uses assoc −1: it sticks to the last quoted character, so text typed just after stays outside.
// Both survive any concurrent edit around them. When the whole quoted range is deleted, both ends
// collapse onto the same point (from ≥ to) and the anchor is "detached".
//
// Undo: Yjs's followUndoneDeletions only helps in the one Y.Doc that ran the undo (the original→copy
// link, item.redone, is never sent or stored). Every other replica — collaborators, the server, a
// reloaded document — sees the restored text but a still-collapsed anchor. So a detached anchor whose
// exact quotedText sits right at its collapse point is re-attached to that text
// (reattachCollapsedQuote in @labtex/shared); the server (WP8's comments/detach.ts, §8.7) applies the
// same rule and then rewrites the stored positions. Keep the two in step.
//
// The same undo, when someone had typed inside the quote before it was deleted, leaves the two ends on
// other replicas at different, wrong places (not collapsed): repairDamagedQuote (@labtex/shared) takes the
// shortest window near the range that still holds the quote's characters in order. The server applies it
// too and writes the repaired anchor back at its next store; doing it here shows the repair at once.

import { QUOTE_MAX_CHARS, reattachCollapsedQuote, repairDamagedQuote, type AnchorInput, type SectionRef } from '@labtex/shared';
import * as Y from 'yjs';
import type { FileHandle } from './contracts.ts';

export interface ResolvedAnchor { from: number; to: number; detached: boolean }

/**
 * Captures the range [from, to) of `f.text` as an anchor. Positions are UTF-16 offsets into the
 * Y.Text, the same offsets CodeMirror uses. Throws a RangeError for an empty or out-of-range selection.
 */
export function makeAnchor(f: FileHandle, from: number, to: number, meta: { pathHint: string; section: SectionRef | null }): AnchorInput {
  const length = f.text.length;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > length || from >= to) {
    throw new RangeError(`invalid anchor range [${from}, ${to}) for a text of length ${length}`);
  }
  const text = f.text.toString();
  const relFrom = Y.createRelativePositionFromTypeIndex(f.text, from, 0);
  const relTo = Y.createRelativePositionFromTypeIndex(f.text, to, -1);
  // The last line is that of the last quoted character: a quote that ends with a line break does not
  // reach into the following line.
  const lastChar = text[to - 1] === '\n' && to - 1 > from ? to - 2 : to - 1;
  return {
    fileId: f.fileId,
    pathHint: meta.pathHint,
    lineHint: lineAt(text, from),
    lineEnd: lineAt(text, lastChar),
    from: toBase64(Y.encodeRelativePosition(relFrom)),
    to: toBase64(Y.encodeRelativePosition(relTo)),
    quotedText: truncateQuote(text.slice(from, to)),
    section: meta.section,
  };
}

/**
 * Resolves an anchor against the current document.
 *
 * - `null`: `from` / `to` are not encoded relative positions at all (corrupt or foreign data).
 * - `detached: true`: a position cannot be resolved in this document (not this file's text, or the doc
 *   has not received the referenced content yet), or both ends resolve but from ≥ to (the quoted text
 *   was deleted). Where a position resolved, it is returned so the UI can mark the spot; otherwise 0.
 * - otherwise `{ from, to, detached: false }` with from < to, offsets into `f.text`.
 *
 * Passing the anchor's `quotedText` (any TextAnchor has it) lets a collapsed anchor re-attach to that
 * exact text at its collapse point — what an undo of the deletion looks like on every replica.
 */
export function resolveAnchor(f: FileHandle, a: { from: string; to: string; quotedText?: string }): ResolvedAnchor | null {
  const relFrom = decodeRelPos(a.from);
  const relTo = decodeRelPos(a.to);
  if (!relFrom || !relTo) return null;
  const from = absoluteIndex(f, relFrom);
  const to = absoluteIndex(f, relTo);
  if (from === null && to === null) return { from: 0, to: 0, detached: true };
  if (from !== null && to !== null && from < to) {
    const fixed = a.quotedText === undefined ? null : repairDamagedQuote(textOf(f.text), from, to, a.quotedText);
    return fixed ? { ...fixed, detached: false } : { from, to, detached: false };
  }
  // Collapsed, or one end not resolvable here: try the restored-in-place rule at the point we have.
  const at = from ?? to!;
  if (from !== null && to !== null && a.quotedText !== undefined) {
    const back = reattachCollapsedQuote(textOf(f.text), at, a.quotedText);
    if (back) return { ...back, detached: false };
  }
  return { from: at, to: at, detached: true };
}

/**
 * The text of a Y.Text, kept until its document's next transaction: every quote and thread of a file is
 * resolved against the same string (resolveAnchor runs per anchor, also from measure passes), not one
 * toString() per anchor. Dropped at 'beforeObserverCalls', which Yjs emits once a transaction's changes are
 * in and before any observer runs, so a resolve from an observer (y-codemirror's, say) never sees old text.
 */
const texts = new WeakMap<Y.Text, string | null>();
function textOf(t: Y.Text): string {
  const doc = t.doc;
  if (!doc) return t.toString();
  let s = texts.get(t);
  if (s === undefined) doc.on('beforeObserverCalls', () => texts.set(t, null));
  if (s == null) texts.set(t, (s = t.toString()));
  return s;
}

function absoluteIndex(f: FileHandle, rel: Y.RelativePosition): number | null {
  const abs = Y.createAbsolutePositionFromRelativePosition(rel, f.doc);
  if (!abs || abs.type !== f.text) return null;
  return abs.index;
}

function decodeRelPos(b64: string): Y.RelativePosition | null {
  const bytes = fromBase64(b64);
  if (!bytes || bytes.length === 0) return null;
  try {
    const rel = Y.decodeRelativePosition(bytes);
    // A valid encoding names either an item or a type; anything else is garbage that decoded by luck.
    return rel.item || rel.type || rel.tname !== null ? rel : null;
  } catch {
    return null;
  }
}

/** 1-based line number of a UTF-16 offset. */
function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** `TextAnchor.quotedText`: at most QUOTE_MAX_CHARS UTF-16 units, truncated with '…' (never mid-surrogate). */
export function truncateQuote(s: string): string {
  if (s.length <= QUOTE_MAX_CHARS) return s;
  let cut = QUOTE_MAX_CHARS - 1;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;   // do not keep a lone high surrogate
  return `${s.slice(0, cut)}…`;
}

// Standard base64 with padding, the alphabet the server's schema accepts (shared/schemas.ts).
export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function fromBase64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
