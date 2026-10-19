// PdfPane (ARCH §8.6; DESIGN §2.4, §2.6): pdfOpen presence, logs fetched only when there is something in
// them, banners and empty states, the compile shortcuts outside the editor, and the two EditorBus methods
// WP9 implements. The PDF.js viewer chunk is replaced by a stub that "renders" whatever build it is given.

import type { BuildView } from '@labtex/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import type { CollabSession, EditorBus } from '../../../app/contracts.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { getBusImpl, resetRegistryForTests } from '../../../app/registry.ts';
import { resetSessionForTests } from '../../../app/stores/session.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { installCompileEvents, resetCompileEventsForTests } from '../compile/data.ts';
import { resetWorkspacesForTests } from '../compile/workspace.ts';
import { resetLogStoreForTests } from '../logs/log-data.ts';
import { projectPdf, resetPdfStoreForTests, usePdfStore, useProjectPdf } from '../store.ts';
import { build, job, PROJECT_ID, projectDetail, signIn, snapshot } from '../test-fixtures.ts';
import { LOG_LINK_STATE, PdfPane } from './PdfPane.tsx';

// The viewer stub: "draws" the build the store asks for, as the real viewer reports after the first page.
vi.mock('../viewer/load.ts', () => {
  function StubViewer({ projectId }: { projectId: number }) {
    const b = useProjectPdf(projectId, p => p.pdfBuild);
    useEffect(() => {
      if (b) usePdfStore.getState().patch(projectId, { shownBuildId: b.buildId });
    }, [b, projectId]);
    return <div data-testid="pdf-viewer" data-build={b?.buildId} />;
  }
  return {
    loadViewer: async () => ({ default: StubViewer }),
    peekViewer: () => null,
    preloadViewer: vi.fn(),
    prefetchViewerWhenIdle: vi.fn(),
  };
});

// IntersectionObserver under test control (happy-dom's never reports).
class FakeIO {
  static all: FakeIO[] = [];
  readonly cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
    FakeIO.all.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
  fire(isIntersecting: boolean) {
    act(() => this.cb([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
}
const setVisibility = (v: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
};

interface Route { status?: number; body: unknown }
let requests: { method: string; url: string; body: unknown }[];
let routes: Record<string, Route>;

beforeEach(() => {
  resetCompileEventsForTests();
  resetPdfStoreForTests();
  resetSessionForTests();
  resetLogStoreForTests();
  resetWorkspacesForTests();
  resetRegistryForTests();
  queryClient.clear();
  installCompileEvents();
  signIn();
  FakeIO.all = [];
  vi.stubGlobal('IntersectionObserver', FakeIO);
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  requests = [];
  routes = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const r = routes[`${method} ${url.split('?')[0]}`];
      if (!r) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function bus(): EditorBus & { openFile: ReturnType<typeof vi.fn> } {
  return {
    openFile: vi.fn(), getCursor: () => ({ fileId: 101, line: 3, column: 0 }), onCursor: () => () => {}, getView: () => null,
    getSelection: () => null, sectionAt: () => null, requestCompile: vi.fn(), showInPdf: vi.fn(),
  } as EditorBus & { openFile: ReturnType<typeof vi.fn> };
}

function mount(snap = snapshot({ build: build() }), opts: { collab?: CollabSession | null; bus?: EditorBus | null } = {}) {
  queryClient.setQueryData(qk.compile(PROJECT_ID), snap);
  queryClient.setQueryData(qk.project(PROJECT_ID), projectDetail());
  const collab = opts.collab === undefined ? new FakeCollabSession(PROJECT_ID) : opts.collab;
  const b = opts.bus === undefined ? bus() : opts.bus;
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CollabSessionContext.Provider value={collab}>
        <EditorBusContext.Provider value={b}>
          <PdfPane projectId={PROJECT_ID} />
        </EditorBusContext.Provider>
      </CollabSessionContext.Provider>
    </QueryClientProvider>,
  );
  return { collab, bus: b, ...view };
}

const pdfOpen = (c: CollabSession) => [...c.presence.states().values()][0]!.pdfOpen;
const logRequests = () => requests.filter(r => r.url.includes('/files/log.json'));

describe('pdfOpen in the project presence', () => {
  it('is true while the pane is in view on a visible page, false otherwise', () => {
    const { collab, unmount } = mount();
    expect(pdfOpen(collab!)).toBe(false);
    FakeIO.all[0]!.fire(true);
    expect(pdfOpen(collab!)).toBe(true);
    setVisibility('hidden');
    expect(pdfOpen(collab!)).toBe(false);
    setVisibility('visible');
    expect(pdfOpen(collab!)).toBe(true);
    FakeIO.all[0]!.fire(false);
    expect(pdfOpen(collab!)).toBe(false);
    FakeIO.all[0]!.fire(true);
    unmount();
    expect(pdfOpen(collab!)).toBe(false);
  });

  it('is never reported by someone who switched off "触发自动编译"', () => {
    signIn({ autoCompileTrigger: false });
    const { collab } = mount();
    FakeIO.all[0]!.fire(true);
    expect(pdfOpen(collab!)).toBe(false);
  });
});

describe('logs on demand', () => {
  it('does not request log.json for a build without errors or warnings', async () => {
    mount(snapshot({ build: build({ outcome: 'ok', errors: 0, warnings: 0 }) }));
    await screen.findByTestId('pdf-viewer');
    await new Promise(r => setTimeout(r, 20));
    expect(logRequests()).toEqual([]);
  });

  it('requests the summary for a build with warnings, and for any build once the panel is open', async () => {
    const warned = build({ warnings: 2 });
    routes[`GET /api/projects/${PROJECT_ID}/builds/${warned.buildId}/files/log.json`] = { body: { entries: [], errors: 0, warnings: 2, typesetting: 0, truncated: false, rawBytes: 1 } };
    mount(snapshot({ build: warned }));
    await waitFor(() => expect(logRequests().map(r => r.url)).toEqual([`/api/projects/${PROJECT_ID}/builds/${warned.buildId}/files/log.json?view=summary`]));
  });

  it('fetches a clean build’s log when the reader opens the panel', async () => {
    const clean = build();
    mount(snapshot({ build: clean }));
    await screen.findByTestId('pdf-viewer');
    expect(logRequests()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '日志和输出文件' }));
    await waitFor(() => expect(logRequests()).toHaveLength(1));
    expect(screen.getByRole('region', { name: '编译日志' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '返回 PDF' })).toBeTruthy();
  });
});

describe('the ?logs=1 deep link (ARCH §8.1)', () => {
  const logRegion = () => screen.queryByRole('region', { name: '编译日志' });
  afterEach(() => history.replaceState(null, '', '/'));

  it('opens the log panel once per history entry', async () => {
    history.replaceState(null, '', `/p/${PROJECT_ID}?logs=1`);
    const first = mount();
    await waitFor(() => expect(logRegion()).toBeTruthy());
    expect(projectPdf(PROJECT_ID).logOpen).toBe(true);
    expect((history.state as Record<string, unknown>)[LOG_LINK_STATE]).toBe(true);

    // The reader closes it; a remount (a layout change) on the same entry leaves it closed.
    fireEvent.click(screen.getByRole('button', { name: '返回 PDF' }));
    expect(logRegion()).toBeNull();
    first.unmount();
    mount();
    await screen.findByTestId('pdf-viewer');
    expect(projectPdf(PROJECT_ID).logOpen).toBe(false);

    // Following the link again is a new entry: the panel opens again.
    act(() => history.pushState(null, '', `/p/${PROJECT_ID}?logs=1`));
    await waitFor(() => expect(logRegion()).toBeTruthy());
  });

  it('keeps what else history.state holds, and ignores links without the flag', async () => {
    history.replaceState({ key: 'k1' }, '', `/p/${PROJECT_ID}?file=3&line=9`);
    mount();
    await screen.findByTestId('pdf-viewer');
    expect(projectPdf(PROJECT_ID).logOpen).toBe(false);
    expect(history.state).toEqual({ key: 'k1' });
    act(() => history.replaceState({ key: 'k2' }, '', `/p/${PROJECT_ID}?file=3&line=9&logs=1`));
    await waitFor(() => expect(projectPdf(PROJECT_ID).logOpen).toBe(true));
    expect(history.state).toEqual({ key: 'k2', [LOG_LINK_STATE]: true });
  });
});

describe('what the canvas shows', () => {
  it('keeps the last good PDF after a failure and says so', async () => {
    const good = build({ finishedAt: 1000 });
    const failed = build({ outcome: 'errors', errors: 3, hasPdf: false, artifacts: ['output.log', 'log.json'] });
    routes[`GET /api/projects/${PROJECT_ID}/builds`] = { body: { builds: [failed, good] } };
    routes[`GET /api/projects/${PROJECT_ID}/builds/${failed.buildId}/files/log.json`] = { body: { entries: [], errors: 3, warnings: 0, typesetting: 0, truncated: false, rawBytes: 1 } };
    mount(snapshot({ build: failed }));
    const viewer = await screen.findByTestId('pdf-viewer');
    await waitFor(() => expect(viewer.dataset.build).toBe(good.buildId));
    const banner = screen.getByText(/编译失败/);
    expect(banner.textContent).toBe('✖ 编译失败 · 3 个错误 · 显示的是上一次成功的 PDF');
    fireEvent.click(screen.getByRole('button', { name: '查看日志' }));
    expect(screen.getByRole('region', { name: '编译日志' })).toBeTruthy();
  });

  it('says the compile service is offline', async () => {
    mount(snapshot({ build: build(), worker: 'down' }));
    expect(await screen.findByText('编译服务暂时不可用，显示的是上一次的 PDF')).toBeTruthy();
  });

  it('offers a first compile when there was none', async () => {
    routes[`POST /api/projects/${PROJECT_ID}/compile`] = { body: { status: 'queued', job: job({ state: 'queued' }) } };
    mount(snapshot({ build: null }));
    expect(screen.getByText('还没有编译过这篇论文。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '编译' }));
    await waitFor(() => expect(requests.filter(r => r.method === 'POST')).toHaveLength(1));
  });

  it('switches to the newest PDF a compile.build brings', async () => {
    mount();
    const viewer = await screen.findByTestId('pdf-viewer');
    const next = build();
    const { dispatchServerEvent } = await import('../../../app/sse.ts');
    act(() => dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: next }));
    await waitFor(() => expect(viewer.dataset.build).toBe(next.buildId));
    expect(projectPdf(PROJECT_ID).shownBuildId).toBe(next.buildId);
  });
});

describe('shortcuts outside the editor', () => {
  beforeEach(() => {
    routes[`POST /api/projects/${PROJECT_ID}/compile`] = { body: { status: 'queued', job: job({ state: 'queued' }) } };
  });
  const posts = () => requests.filter(r => r.method === 'POST').map(r => r.body);

  it('compiles on Ctrl+Enter and Shift+Ctrl+Enter anywhere but text fields', async () => {
    mount();
    fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(posts()).toEqual([{ mode: 'chain' }]));
    fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(posts()).toEqual([{ mode: 'chain' }, { mode: 'fast' }]));
  });

  it('leaves Ctrl+Enter to text fields but still catches Ctrl+S there', async () => {
    mount();
    const field = document.createElement('textarea');
    document.body.append(field);
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
    await new Promise(r => setTimeout(r, 20));
    expect(posts()).toEqual([]);
    const save = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(save);
    expect(save.defaultPrevented).toBe(true);
    await waitFor(() => expect(posts()).toEqual([{ mode: 'chain' }]));
    field.remove();
  });
});

describe('the EditorBus methods WP9 implements', () => {
  it('requestCompile waits for the edits, then compiles in the workspace on screen', async () => {
    const { registerPdfIntegrations } = await import('../index.ts');
    registerPdfIntegrations();
    routes[`POST /api/projects/${PROJECT_ID}/compile`] = { body: { status: 'queued', job: job({ state: 'queued' }) } };
    const { collab } = mount();
    const synced = vi.spyOn(collab as FakeCollabSession, 'waitForSynced');
    getBusImpl('requestCompile')!();
    await waitFor(() => expect(requests.filter(r => r.method === 'POST').map(r => r.body)).toEqual([{ mode: 'chain' }]));
    expect(synced).toHaveBeenCalledWith(1000);
    getBusImpl('requestCompile')!('fast');
    await waitFor(() => expect(requests.filter(r => r.method === 'POST')).toHaveLength(2));
    expect(requests.at(-1)!.body).toEqual({ mode: 'fast' });
  });

  it('showInPdf asks SyncTeX about the build on screen and flashes the boxes', async () => {
    const { registerPdfIntegrations } = await import('../index.ts');
    registerPdfIntegrations();
    const shown: BuildView = build();
    routes[`GET /api/projects/${PROJECT_ID}/builds/${shown.buildId}/synctex/code`] = {
      body: { positions: [{ page: 1, h: 72, v: 100, width: 451, height: 10 }] },
    };
    mount(snapshot({ build: shown }));
    await waitFor(() => expect(projectPdf(PROJECT_ID).shownBuildId).toBe(shown.buildId));
    getBusImpl('showInPdf')!(101, 5, 3);
    await waitFor(() => expect(projectPdf(PROJECT_ID).highlights?.positions).toHaveLength(1));
    expect(requests.at(-1)!.url).toBe(`/api/projects/${PROJECT_ID}/builds/${shown.buildId}/synctex/code?fileId=101&line=5&column=3`);
  });
});
