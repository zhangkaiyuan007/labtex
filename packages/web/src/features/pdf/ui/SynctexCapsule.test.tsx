// The SyncTeX capsule (DESIGN §2.4): by the splitter on the PDF side, 130 px from the pane's top, only while
// the build on screen has SyncTeX data and an editor is showing. ← asks for the source at the top of the PDF
// view, → shows the editor cursor in the PDF. A cursor report that changes nothing re-renders nothing.

import type { EditorView } from '@codemirror/view';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef, Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBus } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import type { PdfViewerController } from '../local-types.ts';
import { projectPdf, resetPdfStoreForTests, usePdfStore } from '../store.ts';
import { build, PROJECT_ID } from '../test-fixtures.ts';
import { SynctexCapsule } from './SynctexCapsule.tsx';

const rect = (r: Partial<DOMRect>) => () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {}, ...r }) as DOMRect;

function editorBus(visible = true): EditorBus & { openFile: ReturnType<typeof vi.fn> } {
  const dom = document.createElement('div');
  document.body.append(dom);
  dom.getBoundingClientRect = rect(visible ? { width: 600, height: 800 } : {});
  return {
    openFile: vi.fn(),
    getCursor: () => ({ fileId: 101, line: 40, column: 2 }),
    onCursor: () => () => {},
    getView: () => ({ dom }) as unknown as EditorView,
    getSelection: () => null, sectionAt: () => null,
    requestCompile: vi.fn(),
    showInPdf: vi.fn(),
  } as EditorBus & { openFile: ReturnType<typeof vi.fn> };
}

function pane() {
  const ref = createRef<HTMLDivElement>();
  const el = document.createElement('div');
  el.getBoundingClientRect = rect({ left: 700, top: 76, width: 640, height: 900 });
  (ref as { current: HTMLDivElement | null }).current = el;
  return ref;
}

function show(b = build()) {
  act(() => {
    usePdfStore.getState().setPdfBuild(PROJECT_ID, b);
    usePdfStore.getState().patch(PROJECT_ID, { shownBuildId: b.buildId });
  });
  return b;
}

beforeEach(() => {
  resetPdfStoreForTests();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => vi.unstubAllGlobals());

describe('SynctexCapsule', () => {
  it('sits right of the splitter, on the PDF side, 130 px below the top of the PDF pane', () => {
    show();
    render(<SynctexCapsule projectId={PROJECT_ID} bus={editorBus()} paneRef={pane()} />);
    const group = screen.getByRole('group', { name: 'SyncTeX' });
    expect(group.style.left).toBe(`${700 + 4}px`);   // the pane's left edge is the splitter's right edge
    expect(group.style.top).toBe(`${76 + 130}px`);
  });

  it('a cursor move without a layout change does not re-render it; a moved pane does', () => {
    show();
    let report: (() => void) | null = null;
    const bus = { ...editorBus(), onCursor: (cb: () => void) => ((report = cb), () => {}) } as unknown as EditorBus;
    const ref = pane();
    const commits = vi.fn();
    render(
      <Profiler id="capsule" onRender={commits}>
        <SynctexCapsule projectId={PROJECT_ID} bus={bus} paneRef={ref} />
      </Profiler>,
    );
    expect(screen.getByRole('group', { name: 'SyncTeX' })).toBeTruthy();
    const settled = commits.mock.calls.length;
    for (let i = 0; i < 10; i++) act(() => report!());
    expect(commits).toHaveBeenCalledTimes(settled);

    ref.current!.getBoundingClientRect = rect({ left: 520, top: 76, width: 820, height: 900 });
    act(() => report!());
    expect(commits.mock.calls.length).toBeGreaterThan(settled);
    expect(screen.getByRole('group', { name: 'SyncTeX' }).style.left).toBe(`${520 + 4}px`);
  });

  it('is absent without SyncTeX data, without a PDF on screen, or with the editor hidden', () => {
    show(build({ artifacts: ['output.pdf', 'log.json'] }));
    const { unmount } = render(<SynctexCapsule projectId={PROJECT_ID} bus={editorBus()} paneRef={pane()} />);
    expect(screen.queryByRole('group', { name: 'SyncTeX' })).toBeNull();
    unmount();

    resetPdfStoreForTests();
    act(() => usePdfStore.getState().setPdfBuild(PROJECT_ID, build()));   // loading, not on screen yet
    const second = render(<SynctexCapsule projectId={PROJECT_ID} bus={editorBus()} paneRef={pane()} />);
    expect(screen.queryByRole('group', { name: 'SyncTeX' })).toBeNull();
    second.unmount();

    show();
    render(<SynctexCapsule projectId={PROJECT_ID} bus={editorBus(false)} paneRef={pane()} />);
    expect(screen.queryByRole('group', { name: 'SyncTeX' })).toBeNull();
  });

  it('is hidden while the log panel covers the canvas (it would cover the first glyphs of the log text)', () => {
    show();
    render(<SynctexCapsule projectId={PROJECT_ID} bus={editorBus()} paneRef={pane()} />);
    expect(screen.getByRole('group', { name: 'SyncTeX' })).toBeTruthy();
    act(() => usePdfStore.getState().patch(PROJECT_ID, { logOpen: true }));
    expect(screen.queryByRole('group', { name: 'SyncTeX' })).toBeNull();
    act(() => usePdfStore.getState().patch(PROJECT_ID, { logOpen: false }));
    expect(screen.getByRole('group', { name: 'SyncTeX' })).toBeTruthy();
  });

  it('→ shows the editor cursor in the PDF', async () => {
    const b = show();
    const { fn } = stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/code`]: { positions: [{ page: 1, h: 72, v: 72, width: 451, height: 10 }] } });
    render(<SynctexCapsule projectId={PROJECT_ID} bus={editorBus()} paneRef={pane()} />);
    fireEvent.click(screen.getByTestId(T.synctexForward));
    await vi.waitFor(() => expect(projectPdf(PROJECT_ID).highlights).not.toBeNull());
    expect(fn.mock.calls[0]![0]).toBe(`/api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/code?fileId=101&line=40&column=2`);
  });

  it('← opens the source of the point 72 px below the top of the PDF view', async () => {
    const b = show();
    const topPoint = vi.fn(() => ({ page: 2, h: 297.5, v: 120 }));
    act(() => usePdfStore.getState().setController({ projectId: PROJECT_ID, api: { topPoint } as unknown as PdfViewerController }));
    stubJsonFetch({ [`GET /api/projects/${PROJECT_ID}/builds/${b.buildId}/synctex/pdf`]: { location: { fileId: 102, path: 'sections/method.tex', line: 9, column: 0 } } });
    const editor = editorBus();
    render(<SynctexCapsule projectId={PROJECT_ID} bus={editor} paneRef={pane()} />);
    fireEvent.click(screen.getByRole('button', { name: '跳到 PDF 这里对应的源码' }));
    expect(topPoint).toHaveBeenCalledWith(72);
    await vi.waitFor(() => expect(editor.openFile).toHaveBeenCalledWith(102, { line: 9, flash: true }));
  });
});
