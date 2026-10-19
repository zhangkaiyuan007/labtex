// SyncTeX queries (ARCH §6.14) over a parsed file (parse.ts).
//
//   forward  (file, line) → up to 5 rectangles, one per page: the boxes of that line, merged per page.
//            A line without records falls through to the next line that has some (at most +20).
//   reverse  (page, h, v) → file, line: the innermost horizontal box containing the point (the closest
//            one vertically when none does), refined to the record inside it nearest to the left of h.
//
// "The boxes of a line": horizontal boxes linked to the line, plus — for glyph runs, glue, kerns and math
// linked to it — the horizontal box they sit in (an input line rarely has a box of its own: TeX builds
// the line boxes of a paragraph when the paragraph ends). Vertical boxes are used only when a line has
// nothing else, so a line never highlights a whole page body.
// Engine paths are mapped to project files by the caller (`TagFile` per input tag).

import type { CodeLocation, PdfPosition } from '@labtex/shared';
import { F, FIELDS, KIND, type SynctexData } from './parse.ts';

export const FORWARD_MAX_LINES_AHEAD = 20;
export const FORWARD_MAX_RESULTS = 5;
const REVERSE_MAX_BOXES = 64;

/** What an input tag is in the project: its path and fileId, or null for a distribution file. */
export type TagFile = { path: string; fileId: number | null } | null;

interface Rect { page: number; left: number; top: number; right: number; bottom: number }

const isHbox = (kind: number) => kind === KIND.hbox || kind === KIND.voidHbox;
const isVbox = (kind: number) => kind === KIND.vbox || kind === KIND.voidVbox;

function rectOf(d: SynctexData, i: number): Rect {
  const o = i * FIELDS;
  const h = d.rec[o + F.h]!;
  const w = d.rec[o + F.width]!;
  const v = d.rec[o + F.v]!;
  const left = Math.min(h, h + w);
  return { page: d.rec[o + F.page]!, left, right: left + Math.abs(w), top: v - d.rec[o + F.height]!, bottom: v + d.rec[o + F.depth]! };
}

/** First index in byLine whose (tag, line) is ≥ the given one. */
function lowerBound(d: SynctexData, tag: number, line: number): number {
  let lo = 0;
  let hi = d.count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const o = d.byLine[mid]! * FIELDS;
    const t = d.rec[o + F.tag]!;
    if (t < tag || (t === tag && d.rec[o + F.line]! < line)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function recordsOf(d: SynctexData, tag: number, line: number): number[] {
  const out: number[] = [];
  for (let k = lowerBound(d, tag, line); k < d.count; k++) {
    const i = d.byLine[k]!;
    const o = i * FIELDS;
    if (d.rec[o + F.tag] !== tag || d.rec[o + F.line] !== line) break;
    out.push(i);
  }
  return out;
}

function boxesForLine(d: SynctexData, tags: readonly number[], line: number): Rect[] {
  const boxes = new Set<number>();
  const vboxes = new Set<number>();
  for (const tag of tags) {
    for (const i of recordsOf(d, tag, line)) {
      const kind = d.rec[i * FIELDS + F.kind]!;
      if (isHbox(kind)) boxes.add(i);
      else if (isVbox(kind)) vboxes.add(i);
      else {
        const parent = d.rec[i * FIELDS + F.parent]!;
        if (parent >= 0 && isHbox(d.rec[parent * FIELDS + F.kind]!)) boxes.add(parent);
      }
    }
  }
  const chosen = boxes.size ? boxes : vboxes;
  return [...chosen].map(i => rectOf(d, i)).filter(r => r.right > r.left || r.bottom > r.top);
}

/** Forward search: positions in the PDF for `line` of the file whose input tags are `tags`. */
export function forward(d: SynctexData, tags: readonly number[], line: number): PdfPosition[] {
  if (tags.length === 0) return [];
  for (let l = line; l <= line + FORWARD_MAX_LINES_AHEAD; l++) {
    const rects = boxesForLine(d, tags, l);
    if (rects.length === 0) continue;
    const byPage = new Map<number, Rect>();
    for (const r of rects) {
      const u = byPage.get(r.page);
      byPage.set(r.page, u ? { page: r.page, left: Math.min(u.left, r.left), top: Math.min(u.top, r.top),
                                right: Math.max(u.right, r.right), bottom: Math.max(u.bottom, r.bottom) } : r);
    }
    return [...byPage.values()]
      .sort((a, b) => a.page - b.page)
      .slice(0, FORWARD_MAX_RESULTS)
      .map(r => ({ page: r.page, h: r.left, v: r.top, width: r.right - r.left, height: r.bottom - r.top }));
  }
  return [];
}

/** Reverse search: the source location of point (h, v) on `page` (bp, top-left origin). */
export function reverse(d: SynctexData, tagFiles: readonly TagFile[], page: number, h: number, v: number): CodeLocation | null {
  if (page < 1 || page > d.pages) return null;
  const first = d.pageRanges[2 * page]!;
  const end = d.pageRanges[2 * page + 1]!;
  const containing: Array<{ i: number; level: number; area: number }> = [];
  const others: Array<{ i: number; dv: number; dh: number }> = [];
  for (let i = first; i < end; i++) {
    if (!isHbox(d.rec[i * FIELDS + F.kind]!)) continue;
    const r = rectOf(d, i);
    const dv = v < r.top ? r.top - v : v > r.bottom ? v - r.bottom : 0;
    const dh = h < r.left ? r.left - h : h > r.right ? h - r.right : 0;
    if (dv === 0 && dh === 0) containing.push({ i, level: d.rec[i * FIELDS + F.level]!, area: (r.right - r.left) * (r.bottom - r.top) });
    else others.push({ i, dv, dh });
  }
  containing.sort((a, b) => b.level - a.level || a.area - b.area || a.i - b.i);
  others.sort((a, b) => a.dv - b.dv || a.dh - b.dh || a.i - b.i);
  const order = [...containing.map(c => c.i), ...others.map(o => o.i)].slice(0, REVERSE_MAX_BOXES);
  for (const box of order) {
    const loc = locate(d, tagFiles, box, h);
    if (loc) return loc;
  }
  return null;
}

/** The project location for a point inside `box`: the box's own record nearest to the left of h, else the box. */
function locate(d: SynctexData, tagFiles: readonly TagFile[], box: number, h: number): CodeLocation | null {
  let best = -1;
  let bestH = -Infinity;
  let firstChild = -1;
  const end = d.rec[box * FIELDS + F.end]!;
  for (let j = box + 1; j < end; j++) {
    const o = j * FIELDS;
    if (d.rec[o + F.parent] !== box || !tagFiles[d.rec[o + F.tag]!]) continue;
    if (firstChild < 0) firstChild = j;
    const x = d.rec[o + F.h]!;
    if (x <= h && x >= bestH) {
      best = j;
      bestH = x;
    }
  }
  for (const i of [best, firstChild, box]) {
    if (i < 0) continue;
    const o = i * FIELDS;
    const file = tagFiles[d.rec[o + F.tag]!];
    if (!file) continue;
    const column = d.rec[o + F.column]!;
    return { fileId: file.fileId, path: file.path, line: d.rec[o + F.line]!, column: column > 0 ? column : 0 };
  }
  return null;
}
