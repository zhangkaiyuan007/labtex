// Anchor positions on the server side (ARCH §3.3, §8.7): the two Y.RelativePositions of a comment thread
// are stored as raw bytes (comment_threads.anchor_from / anchor_to); the API and quote messages carry
// them as standard base64 (TextAnchor.from / .to). `from` uses assoc 0, `to` assoc −1 — the same
// convention as web/app/anchors.ts makeAnchor(), so positions rebuilt here behave like the browser's.

import { QUOTE_MAX_CHARS, YDOC_TEXT } from '@labtex/shared';
import * as Y from 'yjs';

/**
 * Bytes of a base64 relative position, or null when the string is not strict base64 or the bytes are not
 * an encoded Y.RelativePosition. The request schemas only check the alphabet; this is the full check
 * behind "非法的 base64 锚点返回 422".
 */
export function decodeAnchorPosition(b64: string): Uint8Array | null {
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  // Buffer ignores what it cannot decode; a round trip proves every character was meaningful.
  if (Buffer.from(bytes).toString('base64') !== b64) return null;
  return relativePositionOf(bytes) ? bytes : null;
}

export function encodeAnchorPosition(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** Decodes stored bytes; null for garbage (a valid encoding names an item or a root type). */
export function relativePositionOf(bytes: Uint8Array): Y.RelativePosition | null {
  if (bytes.length === 0) return null;
  try {
    const rel = Y.decodeRelativePosition(bytes);
    return rel.item || rel.type || rel.tname !== null ? rel : null;
  } catch {
    return null;
  }
}

/** Offset of a stored position in the document's content text, or null when it does not resolve there. */
export function absoluteOffset(doc: Y.Doc, bytes: Uint8Array): number | null {
  const rel = relativePositionOf(bytes);
  if (!rel) return null;
  const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
  if (!abs || abs.type !== doc.getText(YDOC_TEXT)) return null;
  return abs.index;
}

/** New anchor bytes for the range [from, to) of the document's content (from assoc 0, to assoc −1). */
export function anchorBytesAt(doc: Y.Doc, from: number, to: number): { from: Uint8Array; to: Uint8Array } {
  const text = doc.getText(YDOC_TEXT);
  return {
    from: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from, 0)),
    to: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, to, -1)),
  };
}

/** 1-based line of a UTF-16 offset (the convention of TextAnchor.lineHint). */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** Last line of a quote that starts on `lineHint`; a trailing line break does not reach the next line. */
export function lineEndOf(lineHint: number, quotedText: string): number {
  const body = quotedText.endsWith('\n') ? quotedText.slice(0, -1) : quotedText;
  let n = 0;
  for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) n++;
  return lineHint + n;
}

/**
 * `TextAnchor.quotedText` as makeAnchor() writes it: at most QUOTE_MAX_CHARS UTF-16 units, cut with '…'
 * and never in the middle of a surrogate pair. The same rule as web/app/anchors.ts truncateQuote(), so
 * "is this still the quoted text?" compares like with like for long quotes.
 */
export function truncateQuote(s: string): string {
  if (s.length <= QUOTE_MAX_CHARS) return s;
  let cut = QUOTE_MAX_CHARS - 1;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return `${s.slice(0, cut)}…`;
}
