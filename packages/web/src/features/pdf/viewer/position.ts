// Keeping the reader's place when a new build replaces the PDF (ARCH §8.6 "编译期间保留旧 PDF 和滚动位置").
//
// Before the swap the viewer records which page is at the top edge of the scroll container and how far
// into that page the edge is, as a fraction of the page (so a zoom change or a page that grew does not
// throw it off). After the new document's `pagesinit` the zoom is put back first, then the fraction is
// turned into a PDF-space XYZ destination for PDFViewer.scrollPageIntoView. Pure functions; the tests run
// them against the arithmetic PDFViewer uses (pdf_viewer.mjs: scrollPageIntoView → scrollIntoView).

import type { ViewPosition } from '../local-types.ts';

/**
 * A rendered page's content box (inside its border) in the coordinates of the scroll container's content,
 * i.e. `div.offsetTop + div.clientTop` and so on, in CSS px.
 */
export interface PageGeometry {
  pageNumber: number;
  top: number;
  left: number;
  width: number;
  height: number;
}

/** PDF.js explicit destination `[ref, { name: 'XYZ' }, left, top, zoom]`; zoom null keeps the current one. */
export type XyzDestination = [null, { name: 'XYZ' }, number, number, null];

export interface RestoreTarget {
  pageNumber: number;
  destArray: XyzDestination;
  /** The edge may sit in the margin above the page (negative ratio); PDF.js clamps that to 0 otherwise. */
  allowNegativeOffset: true;
}

/**
 * The position of the viewport's top-left corner. The page is the first one whose bottom is below the top
 * edge; when the edge is in the gap above it the ratio is negative, so the gap is restored too.
 */
export function capturePosition(
  scrollTop: number,
  scrollLeft: number,
  pages: readonly PageGeometry[],
  scaleValue: string,
): ViewPosition | null {
  const page = pages.find(p => p.top + p.height > scrollTop) ?? pages.at(-1);
  if (!page || page.height <= 0 || page.width <= 0) return null;
  return {
    pageNumber: page.pageNumber,
    topRatio: (scrollTop - page.top) / page.height,
    // A page narrower than the container is centred: scrolled "before" it means not scrolled at all.
    leftRatio: Math.max(0, (scrollLeft - page.left) / page.width),
    scaleValue,
  };
}

/**
 * The scrollPageIntoView arguments that put `pos` back on a document whose page `pos.pageNumber` has the
 * given view box (`[x0, y0, x1, y1]` in PDF units, y up). Past the end of a shorter document it lands on
 * the top of the last page.
 */
export function restoreTarget(pos: ViewPosition, viewBox: readonly number[], pageCount: number): RestoreTarget {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = viewBox;
  const beyond = pos.pageNumber > pageCount;
  const pageNumber = Math.max(1, Math.min(pos.pageNumber, pageCount));
  const topRatio = beyond ? 0 : pos.topRatio;
  const leftRatio = beyond ? 0 : pos.leftRatio;
  return {
    pageNumber,
    // PDF space grows upwards from y0, the viewport downwards from y1.
    destArray: [null, { name: 'XYZ' }, x0 + leftRatio * (x1 - x0), y1 - topRatio * (y1 - y0), null],
    allowNegativeOffset: true,
  };
}

/**
 * Reads the page boxes of a PDFViewer's page divs (`.page[data-page-number]`) relative to the content of
 * the scroll container, whatever positioned elements sit in between.
 */
export function measurePages(container: HTMLElement): PageGeometry[] {
  const box = container.getBoundingClientRect();
  const originTop = box.top + container.clientTop - container.scrollTop;
  const originLeft = box.left + container.clientLeft - container.scrollLeft;
  const out: PageGeometry[] = [];
  for (const div of container.querySelectorAll<HTMLElement>('.page[data-page-number]')) {
    const r = div.getBoundingClientRect();
    out.push({
      pageNumber: Number(div.dataset.pageNumber),
      top: r.top - originTop + div.clientTop,
      left: r.left - originLeft + div.clientLeft,
      width: div.clientWidth,
      height: div.clientHeight,
    });
  }
  return out;
}
