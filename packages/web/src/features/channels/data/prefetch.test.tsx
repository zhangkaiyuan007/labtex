// Prefetching the workspace (ARCH §8.13; §11 WP2 acceptance, fake timers): resting 150 ms on a paper row
// only issues the REST requests and the chunk imports — no WebSocket, no openFile / createCollabSession;
// sweeping across (< 150 ms) does nothing, nor does a paper the reader has no role on; with "save data"
// the idle prefetch is skipped.

import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { qk } from '../../../app/query.ts';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import { HOVER_PREFETCH_MS, IDLE_MIN_DELAY_MS, prefetchPaper, setChunkLoadersForTests, useHoverPrefetch, useIdlePrefetch } from './prefetch.ts';

function Row({ projectId, qc }: { projectId: number | null; qc: QueryClient }) {
  const hover = useHoverPrefetch(projectId, qc);
  return <a href="/p/7" {...hover}>主稿 v3</a>;
}

function Idle() {
  useIdlePrefetch();
  return null;
}

function IdleWith({ qc }: { qc: QueryClient }) {
  useIdlePrefetch(true, qc);
  return null;
}

/** A chunk loader as prefetch.ts calls it: `() => import(…)`. */
type Loader = Mock<() => Promise<unknown>>;
const loader = (mod: unknown = {}): Loader => vi.fn(async () => mod);

const project = { id: 7, name: '主稿 v3', channelId: 1, topicId: 70, files: [], members: [], settings: {} };

describe('hover prefetch', () => {
  let qc: QueryClient;
  let collab: ReturnType<typeof vi.fn>;
  let loaders: { projects: Loader; editor: Loader; pdf: Loader };
  let sockets: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(qk.projects(), [{ ...project, myRole: 'editor' }]);   // the reader's papers (#48), as ChannelList loads them
    collab = vi.fn();
    // What importing the chunks gives: modules whose factories must not be called by a prefetch.
    loaders = {
      projects: loader({ createCollabSession: collab }),
      editor: loader({ createEditorBus: vi.fn() }),
      pdf: loader(),
    };
    setChunkLoadersForTests(loaders);
    sockets = vi.fn();
    vi.stubGlobal('WebSocket', sockets);
  });

  afterEach(() => {
    setChunkLoadersForTests(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('150 ms on the row: the REST queries and the chunk imports, nothing else', async () => {
    const { calls } = stubJsonFetch({
      'GET /api/projects/7': { project },
      'GET /api/projects/7/compile': { build: null, job: null, state: { dirty: false, autoAt: null }, worker: 'up' },
    });
    render(<Row projectId={7} qc={qc} />);
    fireEvent.pointerEnter(screen.getByText('主稿 v3'), { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(HOVER_PREFETCH_MS - 1);
    });
    expect(calls).toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(calls.sort()).toEqual(['GET /api/projects/7', 'GET /api/projects/7/compile']);
    expect(loaders.projects).toHaveBeenCalledTimes(1);
    expect(loaders.editor).toHaveBeenCalledTimes(1);
    expect(loaders.pdf).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);   // let the responses land (not the 5 min gc)
    });
    expect(qc.getQueryData(['project', 7])).toEqual(project);
    expect(sockets).not.toHaveBeenCalled();
    expect(collab).not.toHaveBeenCalled();
  });

  test('sweeping across in less than 150 ms does nothing', async () => {
    const { calls } = stubJsonFetch({});
    render(<Row projectId={7} qc={qc} />);
    const row = screen.getByText('主稿 v3');
    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(HOVER_PREFETCH_MS - 10);
    });
    fireEvent.pointerLeave(row, { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(calls).toEqual([]);
    expect(loaders.projects).not.toHaveBeenCalled();
    expect(loaders.editor).not.toHaveBeenCalled();
  });

  test('touch does not prefetch, and rows without a readable paper never do', async () => {
    const { calls } = stubJsonFetch({});
    const view = render(<Row projectId={7} qc={qc} />);
    fireEvent.pointerEnter(screen.getByText('主稿 v3'), { pointerType: 'touch' });
    view.rerender(<Row projectId={null} qc={qc} />);
    fireEvent.pointerEnter(screen.getByText('主稿 v3'), { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(calls).toEqual([]);
  });

  test('a paper the reader has no role on (or no paper list yet) is not prefetched', async () => {
    const { calls } = stubJsonFetch({});
    const view = render(<Row projectId={8} qc={qc} />);
    fireEvent.pointerEnter(screen.getByText('主稿 v3'), { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    qc.removeQueries({ queryKey: qk.projects() });
    view.rerender(<Row projectId={7} qc={qc} />);
    fireEvent.pointerEnter(screen.getByText('主稿 v3'), { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(calls).toEqual([]);                                 // nor is the paper list fetched by the hook
    expect(loaders.projects).not.toHaveBeenCalled();
  });

  test('fresh queries are not fetched again; chunks are imported once', async () => {
    const { calls } = stubJsonFetch({
      'GET /api/projects/7': { project },
      'GET /api/projects/7/compile': { build: null, job: null, state: { dirty: false, autoAt: null }, worker: 'up' },
    });
    await act(async () => {
      prefetchPaper(7, qc);
      await vi.advanceTimersByTimeAsync(10);   // let the responses land (not the 5 min gc)
    });
    await act(async () => {
      prefetchPaper(7, qc);
      await vi.advanceTimersByTimeAsync(10);   // let the responses land (not the 5 min gc)
    });
    expect(calls).toHaveLength(2);
    expect(loaders.editor).toHaveBeenCalledTimes(1);
  });
});

describe('idle prefetch', () => {
  let loaders: { projects: Loader; editor: Loader; pdf: Loader };

  beforeEach(() => {
    loaders = { projects: loader(), editor: loader(), pdf: loader() };
    setChunkLoadersForTests(loaders);
  });

  afterEach(() => {
    setChunkLoadersForTests(null);
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'connection');
  });

  afterEach(() => vi.useRealTimers());

  test('the editor chunk is imported once the page has its data and the main thread is idle (not the PDF one)', () => {
    vi.useFakeTimers();
    const idle = vi.fn((cb: () => void) => {
      cb();
      return 1;
    });
    vi.stubGlobal('requestIdleCallback', idle);
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    render(<Idle />);
    // Not while the page is still loading: an idle main thread on a cold load is only waiting for the network.
    act(() => vi.advanceTimersByTime(IDLE_MIN_DELAY_MS - 1));
    expect(idle).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(idle).toHaveBeenCalledTimes(1);
    expect(loaders.editor).toHaveBeenCalledTimes(1);
    expect(loaders.pdf).not.toHaveBeenCalled();
  });

  test('it waits for the page\'s requests to finish', async () => {
    vi.useFakeTimers();
    const idle = vi.fn((cb: () => void) => {
      cb();
      return 1;
    });
    vi.stubGlobal('requestIdleCallback', idle);
    const qc = new QueryClient();
    let answer!: (v: unknown) => void;
    void qc.fetchQuery({ queryKey: ['slow'], queryFn: () => new Promise(r => (answer = r)) });
    render(<IdleWith qc={qc} />);
    act(() => vi.advanceTimersByTime(IDLE_MIN_DELAY_MS + 5000));
    expect(idle).not.toHaveBeenCalled();
    await act(async () => {
      answer(1);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(idle).toHaveBeenCalledTimes(1);
  });

  test('a first visit whose Service Worker installs now does not prefetch (it precaches the chunks itself)', () => {
    vi.useFakeTimers();
    const idle = vi.fn(() => 1);
    vi.stubGlobal('requestIdleCallback', idle);
    Object.defineProperty(navigator, 'serviceWorker', { value: { controller: null }, configurable: true });
    const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    try {
      const { rerender } = render(<Idle />);
      act(() => vi.advanceTimersByTime(IDLE_MIN_DELAY_MS));
      // The new worker claims the page during the visit (controller set), and the page renders again: still
      // nothing, the worker precaches the chunk itself.
      Object.defineProperty(navigator, 'serviceWorker', { value: { controller: {} }, configurable: true });
      rerender(<Idle />);
      act(() => vi.advanceTimersByTime(IDLE_MIN_DELAY_MS * 3));
      expect(idle).not.toHaveBeenCalled();
      expect(loaders.editor).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker');
      if (secure) Object.defineProperty(window, 'isSecureContext', secure);
      else Reflect.deleteProperty(window, 'isSecureContext');
    }
  });

  test('without requestIdleCallback a 2 s timer stands in', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    render(<Idle />);
    act(() => vi.advanceTimersByTime(IDLE_MIN_DELAY_MS));
    expect(loaders.editor).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(2000));
    expect(loaders.editor).toHaveBeenCalledTimes(1);
  });

  test('"save data" turns it off', () => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true });
    const idle = vi.fn((cb: () => void) => {
      cb();
      return 1;
    });
    vi.stubGlobal('requestIdleCallback', idle);
    render(<Idle />);
    expect(idle).not.toHaveBeenCalled();
    expect(loaders.editor).not.toHaveBeenCalled();
  });
});
