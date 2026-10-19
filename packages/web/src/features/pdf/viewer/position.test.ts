// Keeping the reader's place across builds (ARCH §8.6): capturePosition on the old layout, restoreTarget for
// the new document, and then exactly what PDF.js does with that target — scrollPageIntoView converts the XYZ
// point with the page viewport and scrollIntoView adds the page div's offset (pdf_viewer.mjs). The round
// trip must land where the reader was.

import { describe, expect, it } from 'vitest';
import { pdfViewport } from '../test-fixtures.ts';
import { capturePosition, measurePages, restoreTarget, type PageGeometry, type RestoreTarget } from './position.ts';

const A4: [number, number, number, number] = [0, 0, 595, 842];
const MARGIN = 12;   // DESIGN §2.4: pages 12 apart

/** PDFViewer's vertical layout: page divs one under another, `MARGIN` above each, centred horizontally. */
function layout(viewBoxes: readonly (readonly [number, number, number, number])[], scale: number, containerWidth = 800): PageGeometry[] {
  let top = 0;
  return viewBoxes.map((vb, i) => {
    const vp = pdfViewport([...vb] as [number, number, number, number], scale);
    top += MARGIN;
    const g = { pageNumber: i + 1, top, left: Math.max(0, (containerWidth - vp.width) / 2), width: vp.width, height: vp.height };
    top += vp.height;
    return g;
  });
}

/** Where PDF.js scrolls for `target` (scrollPageIntoView with allowNegativeOffset, then scrollIntoView). */
function pdfjsScroll(target: RestoreTarget, viewBox: [number, number, number, number], page: PageGeometry, scale: number) {
  const [, , x, y] = target.destArray;
  const [left = 0, top = 0] = pdfViewport(viewBox, scale).convertToViewportPoint(x, y);
  return { scrollTop: page.top + top, scrollLeft: page.left + left };
}

describe('capturePosition', () => {
  it('records the page under the top edge and the fraction of it scrolled past', () => {
    const pages = layout([A4, A4, A4], 1.5);
    const p2 = pages[1]!;
    const pos = capturePosition(p2.top + p2.height * 0.25, 0, pages, 'page-width');
    expect(pos).toEqual({ pageNumber: 2, topRatio: 0.25, leftRatio: 0, scaleValue: 'page-width' });
  });

  it('gives a negative ratio when the edge is in the gap above a page', () => {
    const pages = layout([A4, A4], 1);
    const pos = capturePosition(pages[1]!.top - 6, 0, pages, '1')!;
    expect(pos.pageNumber).toBe(2);
    expect(pos.topRatio).toBeCloseTo(-6 / pages[1]!.height);
  });

  it('measures horizontal scrolling of a page wider than the pane, and none for a centred page', () => {
    const wide = layout([A4], 2, 600);   // 1190 px wide in a 600 px pane: starts at 0
    expect(capturePosition(MARGIN, 300, wide, '2')!.leftRatio).toBeCloseTo(300 / wide[0]!.width);
    const narrow = layout([A4], 0.5, 600);
    expect(capturePosition(MARGIN, 0, narrow, '0.5')!.leftRatio).toBe(0);
  });

  it('falls back to the last page below the end and returns null without pages', () => {
    const pages = layout([A4, A4], 1);
    expect(capturePosition(1e6, 0, pages, 'auto')!.pageNumber).toBe(2);
    expect(capturePosition(0, 0, [], 'auto')).toBeNull();
  });
});

describe('restoreTarget → PDF.js scroll', () => {
  it('lands exactly where the reader was in a document of the same layout', () => {
    const scale = 1.25 * (96 / 72);
    const pages = layout([A4, A4, A4, A4], scale);
    for (const [pageIndex, frac] of [[0, 0], [1, 0.4], [2, 0.999], [3, 0.5]] as const) {
      const p = pages[pageIndex]!;
      const scrollTop = p.top + p.height * frac;
      const pos = capturePosition(scrollTop, 0, pages, String(scale))!;
      const target = restoreTarget(pos, A4, pages.length);
      expect(target.pageNumber).toBe(pageIndex + 1);
      expect(pdfjsScroll(target, A4, pages[target.pageNumber - 1]!, scale).scrollTop).toBeCloseTo(scrollTop, 6);
    }
  });

  it('keeps the same spot of the page when the new layout has another zoom (page-width in a resized pane)', () => {
    const before = layout([A4, A4, A4], 1.2);
    const pos = capturePosition(before[1]!.top + before[1]!.height * 0.6, 0, before, 'page-width')!;
    const after = layout([A4, A4, A4], 1.7);
    const target = restoreTarget(pos, A4, 3);
    const { scrollTop } = pdfjsScroll(target, A4, after[1]!, 1.7);
    expect((scrollTop - after[1]!.top) / after[1]!.height).toBeCloseTo(0.6, 9);
  });

  it('is within a pixel when pages before the reader changed size (a figure grew on page 1)', () => {
    const scale = 1.5;
    const before = layout([A4, A4, A4], scale);
    const scrollTop = before[2]!.top + 100;
    const pos = capturePosition(scrollTop, 0, before, '1.5')!;
    const after = layout([[0, 0, 595, 1000], A4, A4], scale);
    const { scrollTop: restored } = pdfjsScroll(restoreTarget(pos, A4, 3), A4, after[2]!, scale);
    // The same 100 px into page 3, wherever page 3 now starts.
    expect(restored - after[2]!.top).toBeCloseTo(100, 6);
  });

  it('restores the gap above a page (negative offsets are allowed)', () => {
    const pages = layout([A4, A4], 1);
    const scrollTop = pages[1]!.top - 5;
    const target = restoreTarget(capturePosition(scrollTop, 0, pages, '1')!, A4, 2);
    expect(target.allowNegativeOffset).toBe(true);
    expect(pdfjsScroll(target, A4, pages[1]!, 1).scrollTop).toBeCloseTo(scrollTop, 6);
  });

  it('restores horizontal scrolling', () => {
    const pages = layout([A4], 2, 600);
    const pos = capturePosition(MARGIN + 40, 250, pages, '2')!;
    const { scrollLeft } = pdfjsScroll(restoreTarget(pos, A4, 1), A4, pages[0]!, 2);
    expect(scrollLeft).toBeCloseTo(250, 6);
  });

  it('honours a view box that does not start at the origin (cropped pages)', () => {
    const cropped: [number, number, number, number] = [50, 80, 545, 762];
    const pages = layout([cropped, cropped], 1.3);
    const scrollTop = pages[1]!.top + pages[1]!.height * 0.3;
    const target = restoreTarget(capturePosition(scrollTop, 0, pages, '1.3')!, cropped, 2);
    expect(pdfjsScroll(target, cropped, pages[1]!, 1.3).scrollTop).toBeCloseTo(scrollTop, 6);
  });

  it('goes to the top of the last page when the new document is shorter', () => {
    const before = layout([A4, A4, A4, A4], 1);
    const pos = capturePosition(before[3]!.top + 200, 0, before, '1')!;
    const target = restoreTarget(pos, A4, 2);
    expect(target.pageNumber).toBe(2);
    const after = layout([A4, A4], 1);
    expect(pdfjsScroll(target, A4, after[1]!, 1).scrollTop).toBeCloseTo(after[1]!.top, 6);
  });
});

describe('measurePages', () => {
  it('reads page boxes relative to the scrolled content, inside their borders', () => {
    const container = document.createElement('div');
    const page = document.createElement('div');
    page.className = 'page';
    page.dataset.pageNumber = '3';
    container.append(page);
    document.body.append(container);
    const rect = (r: Partial<DOMRect>) => () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {}, ...r }) as DOMRect;
    container.getBoundingClientRect = rect({ top: 100, left: 10 });
    Object.defineProperty(container, 'scrollTop', { value: 500 });
    Object.defineProperty(container, 'scrollLeft', { value: 0 });
    page.getBoundingClientRect = rect({ top: -88, left: 110 });   // 188 px above the container's top edge
    Object.defineProperty(page, 'clientTop', { value: 1 });
    Object.defineProperty(page, 'clientLeft', { value: 1 });
    Object.defineProperty(page, 'clientWidth', { value: 893 });
    Object.defineProperty(page, 'clientHeight', { value: 1263 });
    expect(measurePages(container)).toEqual([{ pageNumber: 3, top: 500 - 188 + 1, left: 100 + 1, width: 893, height: 1263 }]);
    container.remove();
  });
});
