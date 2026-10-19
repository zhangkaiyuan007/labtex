// features/pdf/store.ts (ARCH §8.3): per-project PDF view state; zoom remembered per paper, dark pages per
// browser, the PDF to show, retries.

import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SCALE, isValidScaleValue, projectPdf, resetPdfStoreForTests, retryPdf, usePdfStore } from './store.ts';
import { build, PROJECT_ID } from './test-fixtures.ts';

beforeEach(() => {
  localStorage.clear();
  resetPdfStoreForTests();
});

describe('zoom', () => {
  it('accepts the named zooms and 10–999 %', () => {
    for (const v of ['page-width', 'page-fit', 'page-height', 'auto', '0.1', '1', '9.99']) expect(isValidScaleValue(v)).toBe(true);
    for (const v of ['0.09', '10', 'huge', '', 'NaN']) expect(isValidScaleValue(v)).toBe(false);
  });

  it('is remembered per paper and ignores invalid values', () => {
    expect(projectPdf(PROJECT_ID).viewer.scaleValue).toBe(DEFAULT_SCALE);
    usePdfStore.getState().setScaleValue(PROJECT_ID, '1.5');
    usePdfStore.getState().setScaleValue(PROJECT_ID, 'nonsense');
    expect(projectPdf(PROJECT_ID).viewer.scaleValue).toBe('1.5');
    expect(localStorage.getItem(`lt.pdf.scale.${PROJECT_ID}`)).toBe('1.5');
    resetPdfStoreForTests();   // a new tab
    expect(projectPdf(PROJECT_ID).viewer.scaleValue).toBe('1.5');
    expect(projectPdf(PROJECT_ID + 1).viewer.scaleValue).toBe(DEFAULT_SCALE);
  });

  it('ignores a corrupted stored value', () => {
    localStorage.setItem(`lt.pdf.scale.${PROJECT_ID}`, '50');
    expect(projectPdf(PROJECT_ID).viewer.scaleValue).toBe(DEFAULT_SCALE);
  });
});

describe('dark pages', () => {
  it('are remembered per browser', () => {
    usePdfStore.getState().setDark(true);
    expect(localStorage.getItem('lt.pdf.dark')).toBe('1');
    expect(usePdfStore.getState().dark).toBe(true);
  });
});

describe('the PDF to show', () => {
  it('changes only for another build, and clears a load error', () => {
    const b = build();
    usePdfStore.getState().setPdfBuild(PROJECT_ID, b);
    usePdfStore.getState().patch(PROJECT_ID, { loadError: 'x' });
    usePdfStore.getState().setPdfBuild(PROJECT_ID, { ...b });
    expect(projectPdf(PROJECT_ID).pdfBuild).toBe(b);
    expect(projectPdf(PROJECT_ID).loadError).toBe('x');
    usePdfStore.getState().setPdfBuild(PROJECT_ID, build());
    expect(projectPdf(PROJECT_ID).loadError).toBeNull();
  });

  it('retries a failed load with a fresh object for the same build', () => {
    const b = build();
    usePdfStore.getState().setPdfBuild(PROJECT_ID, b);
    usePdfStore.getState().patch(PROJECT_ID, { loadError: '这次编译的 PDF 已经被清理了' });
    retryPdf(PROJECT_ID);
    const p = projectPdf(PROJECT_ID);
    expect(p.pdfBuild).not.toBe(b);
    expect(p.pdfBuild).toEqual(b);
    expect(p.loadError).toBeNull();
  });
});

describe('SyncTeX highlights', () => {
  it('get a new sequence number each time and close the log panel', () => {
    usePdfStore.getState().patch(PROJECT_ID, { logOpen: true });
    usePdfStore.getState().highlight(PROJECT_ID, []);
    const a = projectPdf(PROJECT_ID).highlights!.seq;
    usePdfStore.getState().highlight(PROJECT_ID, []);
    expect(projectPdf(PROJECT_ID).highlights!.seq).toBe(a + 1);
    expect(projectPdf(PROJECT_ID).logOpen).toBe(false);
  });
});
