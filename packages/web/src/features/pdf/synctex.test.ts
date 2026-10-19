// SyncTeX requests (ARCH §6.14, §8.6; #75, #76): both directions use the build on screen; the reverse search
// opens the source through the EditorBus with a flash.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBus } from '../../app/contracts.ts';
import { stubJsonFetch } from '../../app/testing/fixtures.ts';
import { projectPdf, resetPdfStoreForTests, usePdfStore } from './store.ts';
import { syncToCode, syncToPdf, synctexBuildId } from './synctex.ts';
import { build, PROJECT_ID } from './test-fixtures.ts';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../app/ui/index.ts', async importOriginal => ({ ...(await importOriginal<object>()), toast }));

function bus(): EditorBus & { openFile: ReturnType<typeof vi.fn> } {
  return {
    openFile: vi.fn(), getCursor: () => null, onCursor: () => () => {}, getView: () => null, getSelection: () => null, sectionAt: () => null,
    requestCompile: vi.fn(), showInPdf: vi.fn(),
  } as EditorBus & { openFile: ReturnType<typeof vi.fn> };
}

/** Puts `b` on screen, as the viewer does after its first page. */
function show(b = build()) {
  usePdfStore.getState().setPdfBuild(PROJECT_ID, b);
  usePdfStore.getState().patch(PROJECT_ID, { shownBuildId: b.buildId });
  return b;
}

beforeEach(() => {
  resetPdfStoreForTests();
  toast.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('which build', () => {
  it('is the one on screen, and only with SyncTeX data', () => {
    const b = build();
    usePdfStore.getState().setPdfBuild(PROJECT_ID, b);
    expect(synctexBuildId(PROJECT_ID)).toBeNull();   // still loading: positions would be for another PDF
    usePdfStore.getState().patch(PROJECT_ID, { shownBuildId: b.buildId });
    expect(synctexBuildId(PROJECT_ID)).toBe(b.buildId);
    show(build({ artifacts: ['output.pdf', 'log.json'] }));
    expect(synctexBuildId(PROJECT_ID)).toBeNull();
  });
});

describe('source → PDF', () => {
  it('flashes the boxes the server finds', async () => {
    const b = show();
    const positions = [{ page: 2, h: 72, v: 128, width: 451, height: 10 }];
    const { calls, fn } = stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/code`]: { positions } });
    usePdfStore.getState().patch(PROJECT_ID, { logOpen: true });
    expect(await syncToPdf(PROJECT_ID, 101, 12, 0)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(fn.mock.calls[0]![0]).toBe(`/api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/code?fileId=101&line=12`);
    expect(projectPdf(PROJECT_ID).highlights?.positions).toEqual(positions);
    expect(projectPdf(PROJECT_ID).logOpen).toBe(false);   // the boxes must be visible
    expect(projectPdf(PROJECT_ID).syncing.toPdf).toBe(false);
  });

  it('re-flashes when asked again for the same place', async () => {
    const b = show();
    stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/code`]: { positions: [{ page: 1, h: 1, v: 1, width: 1, height: 1 }] } });
    await syncToPdf(PROJECT_ID, 101, 1, 0);
    const first = projectPdf(PROJECT_ID).highlights!.seq;
    await syncToPdf(PROJECT_ID, 101, 1, 0);
    expect(projectPdf(PROJECT_ID).highlights!.seq).toBeGreaterThan(first);
  });

  it('explains why nothing happened', async () => {
    expect(await syncToPdf(PROJECT_ID, 101, 1, 0)).toBe(false);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: '还没有可以定位的 PDF' }));
    show(build({ artifacts: ['output.pdf'] }));
    expect(await syncToPdf(PROJECT_ID, 101, 1, 0)).toBe(false);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: '这次编译没有 SyncTeX 数据' }));
    const b = show();
    stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/code`]: { positions: [] } });
    expect(await syncToPdf(PROJECT_ID, 101, 1, 0)).toBe(false);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'PDF 里没有找到这一行' }));
  });
});

describe('PDF → source', () => {
  it('opens the file at the line and column, with a flash', async () => {
    const b = show();
    const { fn } = stubJsonFetch({
      [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/pdf`]: { location: { fileId: 102, path: 'sections/method.tex', line: 214, column: 7 } },
    });
    const editor = bus();
    expect(await syncToCode(PROJECT_ID, { page: 3, h: 120.5, v: 300.25 }, editor)).toBe(true);
    expect(fn.mock.calls[0]![0]).toBe(`/api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/pdf?page=3&h=120.5&v=300.25`);
    expect(editor.openFile).toHaveBeenCalledWith(102, { line: 214, column: 7, flash: true });
  });

  it('reports places without a source file in the paper', async () => {
    const b = show();
    stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/pdf`]: { location: { fileId: null, path: 'article.cls', line: 1, column: 0 } } });
    const editor = bus();
    expect(await syncToCode(PROJECT_ID, { page: 1, h: 1, v: 1 }, editor)).toBe(false);
    expect(editor.openFile).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: '源文件 article.cls 不在这篇论文里' }));
    stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/pdf`]: { location: null } });
    expect(await syncToCode(PROJECT_ID, { page: 1, h: 1, v: 1 }, editor)).toBe(false);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: '没有找到对应的源码位置' }));
  });

  it('does nothing without an editor (the read-only phone page)', async () => {
    show();
    const { calls } = stubJsonFetch({});
    expect(await syncToCode(PROJECT_ID, { page: 1, h: 1, v: 1 }, null)).toBe(false);
    expect(calls).toEqual([]);
  });
});
