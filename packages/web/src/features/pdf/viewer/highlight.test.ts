// SyncTeX boxes ↔ page pixels (ARCH §6.2, §6.14; DESIGN §2.4). The server answers in big points from the
// page's top-left corner with `v` at the box top; the viewer draws in CSS px relative to the page's content
// box. The viewport is PDF.js's own transform (test-fixtures.ts pdfViewport).

import type { PdfPosition } from '@labtex/shared';
import { describe, expect, it } from 'vitest';
import { pdfViewport } from '../test-fixtures.ts';
import { highlightRect, normalizeRect, pagePointAt, toViewportRect } from './highlight.ts';

const A4: [number, number, number, number] = [0, 0, 595, 842];
const CSS = 96 / 72;   // PDF.js viewports are in CSS px: PDF units × scale × 96/72

/** The fake engine's SyncTeX box for line L of a section starting at line 1 (ARCH §6.15). */
const fakeBox = (line: number, page = 1): PdfPosition => ({ page, h: 72, v: 72 + 14 * (line - 1), width: 451, height: 10 });

function expectRect(actual: ReturnType<typeof highlightRect>, expected: { left: number; top: number; width: number; height: number }) {
  expect(actual).not.toBeNull();
  for (const k of ['left', 'top', 'width', 'height'] as const) expect(actual![k]).toBeCloseTo(expected[k], 6);
}

describe('highlightRect', () => {
  it('scales a box from bp to px, measured from the top-left of the page', () => {
    for (const zoom of [0.5, 1, 1.5, 2.25]) {
      const s = zoom * CSS;
      const vp = pdfViewport(A4, s);
      expectRect(highlightRect(fakeBox(3), vp, vp.width, vp.height), { left: 72 * s, top: (72 + 28) * s, width: 451 * s, height: 10 * s });
    }
  });

  it('is independent of where the view box starts (cropped pages)', () => {
    const vp = pdfViewport([36, 50, 559, 792], 1.5);
    expectRect(highlightRect({ page: 1, h: 100, v: 200, width: 50, height: 12 }, vp, vp.width, vp.height), {
      left: 150, top: 300, width: 75, height: 18,
    });
  });

  it('follows page rotation', () => {
    // Rotated 90° clockwise: the page's top edge becomes its right edge, so a box near the top-left corner
    // ends up near the top-right, tall instead of wide.
    const vp = pdfViewport(A4, 1, 90);
    const r = highlightRect({ page: 1, h: 72, v: 100, width: 200, height: 10 }, vp, vp.width, vp.height)!;
    expectRect(r, { left: vp.width - 110, top: 72, width: 10, height: 200 });
  });

  it('clips to the page and gives up on boxes entirely outside it', () => {
    const vp = pdfViewport(A4, 1);
    expectRect(highlightRect({ page: 1, h: 500, v: 830, width: 200, height: 30 }, vp, vp.width, vp.height), {
      left: 500, top: 830, width: 95, height: 12,
    });
    expect(highlightRect({ page: 1, h: 700, v: 100, width: 50, height: 10 }, vp, vp.width, vp.height)).toBeNull();
    expect(highlightRect({ page: 1, h: 10, v: -40, width: 50, height: 20 }, vp, vp.width, vp.height)).toBeNull();
  });
});

describe('pagePointAt', () => {
  it('is the inverse of the box conversion: a click inside a box asks for a point inside it', () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      const vp = pdfViewport(A4, 1.25 * CSS, rotation);
      const box = fakeBox(5);
      const r = highlightRect(box, vp, vp.width, vp.height)!;
      const p = pagePointAt(1, vp, r.left + r.width / 2, r.top + r.height / 2);
      expect(p.page).toBe(1);
      expect(p.h).toBeCloseTo(box.h + box.width / 2, 1);
      expect(p.v).toBeCloseTo(box.v + box.height / 2, 1);
    }
  });

  it('rounds to hundredths of a bp', () => {
    const p = pagePointAt(2, pdfViewport(A4, 1.337), 100, 100);
    expect(p.h).toBe(Math.round(p.h * 100) / 100);
    expect(p.v).toBe(Math.round(p.v * 100) / 100);
    expect(p.page).toBe(2);
  });
});

describe('rect helpers', () => {
  it('toViewportRect converts both corners like convertToViewportRectangle did', () => {
    const vp = pdfViewport(A4, 2);
    expect(toViewportRect(vp, [0, 0, 595, 842])).toEqual([0, 1684, 1190, 0]);
  });

  it('normalizeRect orders the corners', () => {
    expect(normalizeRect([10, 40, 5, 20])).toEqual([5, 20, 10, 40]);
  });
});
