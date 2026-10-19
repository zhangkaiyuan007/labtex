// SyncTeX coordinates ↔ the PDF viewer (ARCH §6.14, §8.6; DESIGN §2.4 "SyncTeX").
//
// The server answers in SyncTeX's frame: big points, origin at the top-left corner of the page, `v` the
// top of the box (PdfPosition, ARCH §6.2). PDF.js page viewports work in PDF user space (origin bottom-left,
// y up) and convert to CSS px with convertToViewportPoint / convertToPdfPoint, which also take care of
// zoom and rotation. These helpers do the frame change in between; the idea follows Overleaf's
// util/highlights.ts, without its `+ 10` fudge, which compensated for a baseline-based `v` that our
// contract does not have.

import type { PdfPosition } from '@labtex/shared';
import type { PagePoint } from '../local-types.ts';

/**
 * The subset of PDF.js PageViewport used here. ARCH §8.6 names convertToViewportRectangle, which pdfjs-dist
 * 6.x dropped; a rectangle is converted corner by corner with convertToViewportPoint instead (what the old
 * method did internally).
 */
export interface ViewportLike {
  /** [x0, y0, x1, y1] of the page in PDF units. */
  readonly viewBox: readonly number[];
  convertToViewportPoint(x: number, y: number): number[];
  convertToPdfPoint(x: number, y: number): number[];
}

/** A PDF-space rectangle [x1, y1, x2, y2] in viewport px, as convertToViewportRectangle returned it. */
export function toViewportRect(viewport: ViewportLike, rect: readonly number[]): [number, number, number, number] {
  const [a = 0, b = 0, c = 0, d = 0] = rect;
  const [x1 = 0, y1 = 0] = viewport.convertToViewportPoint(a, b);
  const [x2 = 0, y2 = 0] = viewport.convertToViewportPoint(c, d);
  return [x1, y1, x2, y2];
}

export interface PxRect { left: number; top: number; width: number; height: number }

/** [x1, y1, x2, y2] with x1 ≤ x2 and y1 ≤ y2 (PDF.js Util.normalizeRect). */
export function normalizeRect(r: readonly number[]): [number, number, number, number] {
  const [a = 0, b = 0, c = 0, d = 0] = r;
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

/**
 * The CSS px rectangle, relative to the page's content box, that covers a SyncTeX box. Clamped to the
 * page (`pageWidth` × `pageHeight` px); null when nothing of it is on the page.
 */
export function highlightRect(pos: PdfPosition, viewport: ViewportLike, pageWidth: number, pageHeight: number): PxRect | null {
  const [x0 = 0, , , y1 = 0] = viewport.viewBox;
  const pdfRect = [x0 + pos.h, y1 - pos.v - pos.height, x0 + pos.h + pos.width, y1 - pos.v];
  const [l, t, r, b] = normalizeRect(toViewportRect(viewport, pdfRect));
  const left = Math.max(l, 0);
  const top = Math.max(t, 0);
  const right = Math.min(r, pageWidth);
  const bottom = Math.min(b, pageHeight);
  if (right <= left || bottom <= top) return null;
  return { left, top, width: right - left, height: bottom - top };
}

/** The SyncTeX point under (`x`, `y`) px from the top-left of page `page`'s content box. */
export function pagePointAt(page: number, viewport: ViewportLike, x: number, y: number): PagePoint {
  const [x0 = 0, , , y1 = 0] = viewport.viewBox;
  const [px = 0, py = 0] = viewport.convertToPdfPoint(x, y);
  return { page, h: round2(px - x0), v: round2(y1 - py) };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
