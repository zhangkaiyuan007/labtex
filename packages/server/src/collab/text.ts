// Y.Doc helpers of the collaboration layer (ARCH §3.2, §5.4.1): minimal text replacement, the expiry of
// the "recently inserted" ranges, and reading who caused a Hocuspocus transaction.

import { RecentEditSchema, YDOC_RECENT, YDOC_TEXT, type RecentEdit } from '@labtex/shared';
import * as Y from 'yjs';
import type { ChangeOrigin } from '../contracts.ts';

/**
 * Replaces the content of `text` with `next`, touching only what differs (a restore, a text upload over an
 * existing file; §5.4.1): textEdits() finds every changed run of lines, and each one is applied as its own
 * delete + insert, from the end of the document backwards, in one transaction. The unchanged lines between
 * two changes keep their Yjs items, so relative positions in them (comment anchors, other people's carets,
 * the recent-insert tints) keep resolving to the same characters, and someone typing there while a restore
 * lands keeps typing where they were. Returns whether anything changed.
 */
export function replaceRange(text: Y.Text, next: string): boolean {
  const prev = text.toString();
  if (prev === next) return false;
  const edits = textEdits(prev, next);
  const doc = text.doc;
  const apply = () => {
    // Back to front: an edit never moves the offsets of the ones before it.
    for (let i = edits.length - 1; i >= 0; i--) {
      const e = edits[i]!;
      if (e.del > 0) text.delete(e.at, e.del);
      if (e.ins.length > 0) text.insert(e.at, e.ins);
    }
  };
  if (doc) doc.transact(apply);
  else apply();
  return true;
}

/** One replacement, in offsets of the old text: delete `del` UTF-16 code units at `at`, insert `ins` there. */
export interface TextEdit { at: number; del: number; ins: string }

/**
 * Myers' line diff gives up beyond this many inserted + deleted lines (its memory grows with the square of
 * it); a larger rewrite is matched on unique lines first (patience), and Myers then runs between them.
 */
const LINE_DIFF_MAX_D = 2000;
/** And beyond this many steps (diagonals visited + lines compared): a restore runs on core's event loop. */
const LINE_DIFF_MAX_WORK = 20_000_000;

/**
 * The edits that turn `prev` into `next`, in document order and non-overlapping (adjacent ones may touch).
 *
 *   1. Both texts are cut into lines (each keeping its '\n'); equal leading and trailing lines are skipped.
 *   2. The lines in between are diffed (Myers, O((N+M)·D); a very large D falls back to unique-line anchors
 *      with Myers in the gaps, and a gap that is still too different becomes one hunk).
 *   3. Each run of changed lines becomes edits of characters: with as many lines on both sides, line by
 *      line; otherwise the run as a whole. Either way only the part between their common prefix and suffix
 *      is replaced, so a word changed inside a line deletes and inserts only that word.
 *
 * Offsets are UTF-16 code units, like Y.Text indexes. A cut never splits a surrogate pair (it would delete
 * half a character and insert the other half): lines end at '\n', and the prefix/suffix rule steps back.
 */
export function textEdits(prev: string, next: string): TextEdit[] {
  if (prev === next) return [];
  const a = splitLines(prev);
  const b = splitLines(next);
  // Offset of each old line, and one past the end.
  const aAt = new Array<number>(a.length + 1);
  aAt[0] = 0;
  for (let i = 0; i < a.length; i++) aAt[i + 1] = aAt[i]! + a[i]!.length;

  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let hiA = a.length;
  let hiB = b.length;
  while (hiA > lo && hiB > lo && a[hiA - 1] === b[hiB - 1]) {
    hiA--;
    hiB--;
  }

  const edits: TextEdit[] = [];
  const hunk = (i0: number, i1: number, j0: number, j1: number) => {
    if (i0 === i1 && j0 === j1) return;
    if (i1 - i0 === j1 - j0) {
      for (let k = 0; k < i1 - i0; k++) pushCharEdit(edits, aAt[i0 + k]!, a[i0 + k]!, b[j0 + k]!);
    } else {
      pushCharEdit(edits, aAt[i0]!, a.slice(i0, i1).join(''), b.slice(j0, j1).join(''));
    }
  };
  if (lo < hiA || lo < hiB) {
    const ids = new Map<string, number>();
    const idOf = (line: string) => {
      let id = ids.get(line);
      if (id === undefined) ids.set(line, (id = ids.size));
      return id;
    };
    const ia = Int32Array.from(a.slice(lo, hiA), idOf);
    const ib = Int32Array.from(b.slice(lo, hiB), idOf);
    let i = 0;
    let j = 0;
    for (const [mi, mj, len] of lineMatches(ia, ib)) {
      hunk(lo + i, lo + mi, lo + j, lo + mj);
      i = mi + len;
      j = mj + len;
    }
    hunk(lo + i, hiA, lo + j, hiB);
  }
  return edits;
}

/** Lines with their '\n' (the last one without, when the text does not end in one). '' → []. */
function splitLines(s: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const nl = s.indexOf('\n', from);
    if (nl < 0) break;
    out.push(s.slice(from, nl + 1));
    from = nl + 1;
  }
  if (from < s.length) out.push(s.slice(from));
  return out;
}

/** The edit replacing `old` (at offset `at`) by `neu`, narrowed to the part between their common prefix and suffix. */
function pushCharEdit(out: TextEdit[], at: number, old: string, neu: string): void {
  if (old === neu) return;
  const max = Math.min(old.length, neu.length);
  let start = 0;
  while (start < max && old.charCodeAt(start) === neu.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(old.charCodeAt(start - 1))) start--;
  let end = 0;   // length of the common suffix, not overlapping the prefix
  while (end < max - start && old.charCodeAt(old.length - 1 - end) === neu.charCodeAt(neu.length - 1 - end)) end++;
  if (end > 0 && isLowSurrogate(old.charCodeAt(old.length - end))) end--;
  out.push({ at: at + start, del: old.length - start - end, ins: neu.slice(start, neu.length - end) });
}

/** Matching runs [aStart, bStart, length] of two id sequences, increasing in both. */
function lineMatches(a: Int32Array, b: Int32Array): Array<[number, number, number]> {
  const exact = myers(a, b, 0, a.length, 0, b.length, LINE_DIFF_MAX_D);
  if (exact) return exact;
  // Patience anchors: lines that occur exactly once on each side, kept in increasing order on both (LIS).
  const out: Array<[number, number, number]> = [];
  let i = 0;
  let j = 0;
  const gap = (i1: number, j1: number) => {
    if (i < i1 && j < j1) {
      const inner = myers(a, b, i, i1, j, j1, LINE_DIFF_MAX_D);
      if (inner) out.push(...inner);   // else: the whole gap is one hunk
    }
  };
  for (const [ai, bj] of uniqueAnchors(a, b)) {
    gap(ai, bj);
    const last = out.at(-1);
    if (last && last[0] + last[2] === ai && last[1] + last[2] === bj) last[2]++;
    else out.push([ai, bj, 1]);
    i = ai + 1;
    j = bj + 1;
  }
  gap(a.length, b.length);
  return out;
}

/** Pairs (i, j) with a[i] = b[j] occurring exactly once in each, longest chain increasing in both. */
function uniqueAnchors(a: Int32Array, b: Int32Array): Array<[number, number]> {
  const count = new Map<number, { na: number; nb: number; ia: number; ib: number }>();
  a.forEach((id, i) => {
    const c = count.get(id) ?? { na: 0, nb: 0, ia: -1, ib: -1 };
    c.na++;
    c.ia = i;
    count.set(id, c);
  });
  b.forEach((id, j) => {
    const c = count.get(id);
    if (!c) return;
    c.nb++;
    c.ib = j;
  });
  const pairs: Array<[number, number]> = [];
  for (const c of count.values()) if (c.na === 1 && c.nb === 1) pairs.push([c.ia, c.ib]);
  pairs.sort((x, y) => x[0] - y[0]);
  // Longest increasing subsequence on j (patience sorting).
  const tails: number[] = [];
  const prevOf = new Array<number>(pairs.length).fill(-1);
  for (let k = 0; k < pairs.length; k++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < pairs[k]![1]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevOf[k] = tails[lo - 1]!;
    tails[lo] = k;
  }
  const chain: Array<[number, number]> = [];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = prevOf[k]!) chain.push(pairs[k]!);
  return chain.reverse();
}

/**
 * Myers' O((N+M)·D) shortest edit script between a[a0, a1) and b[b0, b1), as matching runs in absolute
 * indexes; null when more than `maxD` lines would have to be inserted or deleted, or the search takes more than
 * LINE_DIFF_MAX_WORK steps. A move leaving the grid is never taken, so every recorded endpoint is a real one and
 * the backtrack retraces the forward choices.
 */
function myers(a: Int32Array, b: Int32Array, a0: number, a1: number, b0: number, b1: number, maxD: number): Array<[number, number, number]> | null {
  const n = a1 - a0;
  const m = b1 - b0;
  const limit = Math.min(maxD, n + m);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3).fill(-1);
  const trace: Int32Array[] = [];   // trace[d][k + d] = furthest x on diagonal k after d edits (-1: unreachable)
  let work = 0;
  const snake = (x: number, y: number) => {
    const x0 = x;
    while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
      x++;
      y++;
    }
    work += x - x0 + 1;
    return x;
  };
  /** The forward choice for diagonal k at step d, from the previous step's row: [x after the move, came from k+1?]. */
  const choose = (prev: (k: number) => number, d: number, k: number): [number, boolean] => {
    let x = -1;
    let down = false;
    if (k + 1 <= d - 1) {
      const xd = prev(k + 1);                      // insert: same x, one more y
      if (xd >= 0 && xd - k <= m) {
        x = xd;
        down = true;
      }
    }
    if (k - 1 >= -(d - 1)) {
      const xr = prev(k - 1);                      // delete: one more x
      if (xr >= 0 && xr + 1 <= n && xr + 1 > x) {
        x = xr + 1;
        down = false;
      }
    }
    return [x, down];
  };
  let found = -1;
  v[off] = snake(0, 0);
  trace.push(v.slice(off, off + 1));
  if (v[off] === n && n === m) found = 0;
  for (let d = 1; found < 0 && d <= limit && work <= LINE_DIFF_MAX_WORK; d++) {
    const row = trace[d - 1]!;
    const prev = (k: number) => row[k + d - 1]!;
    for (let k = -d; k <= d; k += 2) {
      const [x0] = choose(prev, d, k);
      if (x0 < 0) {
        v[off + k] = -1;
        continue;
      }
      const x = snake(x0, x0 - k);
      v[off + k] = x;
      if (x === n && x - k === m) found = d;
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return null;

  const runs: Array<[number, number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d - 1]!;
    const k = x - y;
    const [xs, down] = choose(kk => row[kk + d - 1]!, d, k);
    if (x > xs) runs.push([a0 + xs, b0 + xs - k, x - xs]);
    const px = down ? xs : xs - 1;
    const pk = down ? k + 1 : k - 1;
    x = px;
    y = px - pk;
  }
  if (x > 0) runs.push([a0, b0, x]);   // the leading snake of d = 0
  return runs.reverse();
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * Drops the entries of Y.Array('recent') that are older than the window (or malformed), as the server does
 * when it loads a document (§5.3). Runs in one transaction with `origin`, so the caller decides whether it
 * counts as an edit. Returns how many entries were removed.
 */
export function pruneRecent(doc: Y.Doc, windowMin: number, now: number, origin: unknown = null): number {
  const recent = doc.getArray<RecentEdit>(YDOC_RECENT);
  const cutoff = now - windowMin * 60_000;
  const stale: number[] = [];
  recent.toArray().forEach((e, i) => {
    if (!RecentEditSchema.safeParse(e).success || e.at < cutoff) stale.push(i);
  });
  if (stale.length === 0) return 0;
  doc.transact(() => {
    // Back to front, so earlier indexes stay valid; consecutive indexes go in one delete.
    for (let k = stale.length - 1; k >= 0; ) {
      let first = stale[k]!;
      let n = 1;
      while (k - n >= 0 && stale[k - n] === first - 1) {
        first--;
        n++;
      }
      recent.delete(first, n);
      k -= n;
    }
  }, origin);
  return stale.length;
}

/** The characters a Y.Text change touched: inserted plus deleted (retains do not count). */
export function changedChars(delta: ReadonlyArray<{ insert?: unknown; delete?: number }>): number {
  let n = 0;
  for (const op of delta) {
    if (typeof op.insert === 'string') n += op.insert.length;
    else if (op.insert !== undefined) n += 1;   // an embed
    if (op.delete) n += op.delete;
  }
  return n;
}

/**
 * The user behind a Hocuspocus transaction origin (§5.4 originUserId): a client connection → its context's
 * userId; a server-side change (DirectConnection, `{ source: 'local', context }`) → the context's userId
 * (null for system writes such as a restore without an author); anything else → null.
 */
export function originUserId(origin: unknown): number | null {
  if (typeof origin !== 'object' || origin === null) return null;
  const o = origin as { source?: unknown; connection?: { context?: { userId?: unknown } }; context?: { userId?: unknown } };
  const id = o.source === 'connection' ? o.connection?.context?.userId : o.source === 'local' ? o.context?.userId : undefined;
  return typeof id === 'number' ? id : null;
}

/** Why a server-side write happened (ChangeOrigin.reason of a DirectConnection); a client's keystroke is 'edit'. */
export function originReason(origin: unknown): ChangeOrigin['reason'] {
  if (typeof origin !== 'object' || origin === null) return 'edit';
  const o = origin as { source?: unknown; context?: { reason?: unknown } };
  const r = o.source === 'local' ? o.context?.reason : undefined;
  return r === 'restore' || r === 'upload' || r === 'import' || r === 'tree' || r === 'push' || r === 'agent' ? r : 'edit';
}

/** Y.encodeStateAsUpdate of a fresh document whose content is `text` (§5.4.1, new text files). */
export function initialYState(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText(YDOC_TEXT).insert(0, text);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}
