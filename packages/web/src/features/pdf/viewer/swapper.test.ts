// The order of a build swap (ARCH §8.6; latency-verify.md G4, G7), with PDF.js replaced by fakes: the new
// document goes on screen only when loaded, the reader's place comes back at pagesinit, the old document is
// destroyed after the new one's first frame, and the rest of the file is fetched on idle after that frame.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ViewPosition } from '../local-types.ts';
import { DocumentSwapper, FULL_FETCH_RETRY_MS, type SwapperDeps } from './swapper.ts';

interface FakeDoc { id: string; numPages: number; getData: Mock<() => Promise<unknown>> }
interface FakeTask {
  url: string;
  promise: Promise<FakeDoc>;
  destroy: Mock<() => Promise<void>>;
  resolve(): FakeDoc;
  reject(err: unknown): void;
}

function harness() {
  const tasks: FakeTask[] = [];
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const idleQueue: (() => void)[] = [];
  let current: FakeDoc | null = null;
  const log: string[] = [];
  const position: ViewPosition = { pageNumber: 3, topRatio: 0.4, leftRatio: 0, scaleValue: 'page-width' };

  const deps: SwapperDeps<FakeDoc> = {
    open: url => {
      let resolve!: (d: FakeDoc) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<FakeDoc>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => {});
      const task: FakeTask = {
        url,
        promise,
        destroy: vi.fn(async () => {
          log.push(`destroy ${url}`);
        }),
        resolve: () => {
          const doc: FakeDoc = { id: url, numPages: 3, getData: vi.fn(async () => new Uint8Array(1)) };
          resolve(doc);
          return doc;
        },
        reject: e => reject(e),
      };
      tasks.push(task);
      log.push(`open ${url}`);
      return task;
    },
    eventBus: {
      on: (name, l) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(l);
      },
      off: (name, l) => listeners.get(name)?.delete(l),
    },
    show: doc => {
      current = doc;
      log.push(`show ${doc.id}`);
    },
    current: () => current,
    capture: vi.fn(() => position),
    restore: vi.fn((pos: ViewPosition | null) => {
      log.push(`restore ${pos ? pos.pageNumber : 'none'}`);
    }),
    lockHeight: vi.fn(() => {
      log.push('lock');
      return () => log.push('unlock');
    }),
    idle: cb => {
      idleQueue.push(cb);
      return () => {
        const i = idleQueue.indexOf(cb);
        if (i >= 0) idleQueue.splice(i, 1);
      };
    },
    onShown: vi.fn(({ buildId }: { buildId: string }) => {
      log.push(`shown ${buildId}`);
    }),
    onFullyLoaded: vi.fn(),
    onError: vi.fn(),
  };
  const emit = (name: string) => {
    for (const l of [...(listeners.get(name) ?? [])]) l({});
  };
  const flush = () => new Promise<void>(r => setTimeout(r, 0));
  const runIdle = () => {
    for (const cb of idleQueue.splice(0)) cb();
  };
  /** Loads `id`, resolves its task and lets the viewer draw it. */
  const swapIn = async (s: DocumentSwapper<FakeDoc>, id: string) => {
    s.load(id, `/pdf/${id}`);
    const doc = tasks.at(-1)!.resolve();
    await flush();
    emit('pagesinit');
    emit('pagerendered');
    return doc;
  };
  return { deps, tasks, emit, flush, runIdle, idleQueue, log, position, swapIn, current: () => current };
}

let h: ReturnType<typeof harness>;
let swapper: DocumentSwapper<FakeDoc>;

beforeEach(() => {
  h = harness();
  swapper = new DocumentSwapper(h.deps);
});

describe('one document', () => {
  it('shows it once loaded, restores the place at pagesinit and fetches the rest only on idle after the first frame', async () => {
    swapper.load('b1', '/pdf/b1');
    expect(h.log).toEqual(['open /pdf/b1']);
    const doc = h.tasks[0]!.resolve();
    await h.flush();
    expect(h.log).toEqual(['open /pdf/b1', 'lock', 'show /pdf/b1']);

    h.emit('pagesinit');
    expect(h.deps.restore).toHaveBeenCalledWith(h.position);
    expect(h.log.slice(-2)).toEqual(['restore 3', 'unlock']);
    // Not rendered yet: the first screen is still loading by Range requests.
    expect(h.idleQueue).toHaveLength(0);
    expect(doc.getData).not.toHaveBeenCalled();

    h.emit('pagerendered');
    expect(h.deps.onShown).toHaveBeenCalledWith({ buildId: 'b1', doc });
    expect(swapper.shownBuildId).toBe('b1');
    // Scheduled for idle time, not called during the render.
    expect(doc.getData).not.toHaveBeenCalled();
    expect(h.idleQueue).toHaveLength(1);

    h.runIdle();
    expect(doc.getData).toHaveBeenCalledTimes(1);
    await h.flush();
    expect(h.deps.onFullyLoaded).toHaveBeenCalledWith({ buildId: 'b1' });
  });

  it('does nothing when asked for the build it already shows or loads', async () => {
    await h.swapIn(swapper, 'b1');
    swapper.load('b1', '/pdf/b1');
    expect(h.tasks).toHaveLength(1);
    swapper.load('b2', '/pdf/b2');
    swapper.load('b2', '/pdf/b2');
    expect(h.tasks).toHaveLength(2);
  });

  it('reports a failed load and loads again when asked again', async () => {
    swapper.load('b1', '/pdf/b1');
    const err = Object.assign(new Error('Missing PDF'), { status: 404 });
    h.tasks[0]!.reject(err);
    await h.flush();
    expect(h.deps.onError).toHaveBeenCalledWith(err, 'b1');
    swapper.load('b1', '/pdf/b1');
    expect(h.tasks).toHaveLength(2);
  });

  it('ignores render events of other documents', async () => {
    swapper.load('b1', '/pdf/b1');
    h.tasks[0]!.resolve();
    await h.flush();
    h.deps.show({ id: 'someone else', numPages: 1, getData: vi.fn() });   // the viewer shows another document
    h.emit('pagesinit');
    h.emit('pagerendered');
    expect(h.deps.restore).not.toHaveBeenCalled();
    expect(h.deps.onShown).not.toHaveBeenCalled();
  });
});

describe('replacing the document', () => {
  it('destroys the old document only after the new one drew its first page', async () => {
    await h.swapIn(swapper, 'b1');
    const oldTask = h.tasks[0]!;

    swapper.load('b2', '/pdf/b2');
    h.tasks[1]!.resolve();
    await h.flush();
    expect(h.current()?.id).toBe('/pdf/b2');
    h.emit('pagesinit');
    expect(oldTask.destroy).not.toHaveBeenCalled();   // the old pages may still be what is visible

    h.emit('pagerendered');
    expect(oldTask.destroy).toHaveBeenCalledTimes(1);
    expect(swapper.shownBuildId).toBe('b2');
    expect(h.tasks[1]!.destroy).not.toHaveBeenCalled();
  });

  it('abandons a load that a newer build overtook, without reporting its error', async () => {
    await h.swapIn(swapper, 'b1');
    swapper.load('b2', '/pdf/b2');
    swapper.load('b3', '/pdf/b3');
    expect(h.tasks[1]!.destroy).toHaveBeenCalledTimes(1);
    h.tasks[1]!.reject(new Error('Loading aborted'));
    await h.flush();
    expect(h.deps.onError).not.toHaveBeenCalled();
    // b1 stays on screen until b3 is drawn.
    expect(h.tasks[0]!.destroy).not.toHaveBeenCalled();
    h.tasks[2]!.resolve();
    await h.flush();
    h.emit('pagesinit');
    h.emit('pagerendered');
    expect(h.tasks[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(swapper.shownBuildId).toBe('b3');
  });

  it('keeps a document the viewer already holds until its successor replaces it on screen', async () => {
    await h.swapIn(swapper, 'b1');
    swapper.load('b2', '/pdf/b2');
    h.tasks[1]!.resolve();
    await h.flush();   // b2 handed to the viewer, not drawn yet
    swapper.load('b3', '/pdf/b3');
    // b2 is referenced by the viewer: not destroyed; b1 (no longer referenced) is.
    expect(h.tasks[1]!.destroy).not.toHaveBeenCalled();
    expect(h.tasks[0]!.destroy).toHaveBeenCalledTimes(1);
    h.tasks[2]!.resolve();
    await h.flush();
    h.emit('pagesinit');
    h.emit('pagerendered');
    expect(h.tasks[1]!.destroy).toHaveBeenCalledTimes(1);
    expect(swapper.shownBuildId).toBe('b3');
  });

  it('handles three builds in a row: each loads, each predecessor is destroyed once, after the next first frame', async () => {
    const docs = [await h.swapIn(swapper, 'b1'), await h.swapIn(swapper, 'b2'), await h.swapIn(swapper, 'b3')];
    expect(swapper.shownBuildId).toBe('b3');
    expect(h.tasks.map(t => t.destroy.mock.calls.length)).toEqual([1, 1, 0]);
    expect(h.deps.onError).not.toHaveBeenCalled();
    expect(h.log.filter(l => l.startsWith('destroy') || l.startsWith('shown'))).toEqual([
      'shown b1', 'destroy /pdf/b1', 'shown b2', 'destroy /pdf/b2', 'shown b3',
    ]);
    // Each new first frame cancels the previous document's pending background fetch.
    h.runIdle();
    expect(docs.map(d => d.getData.mock.calls.length)).toEqual([0, 0, 1]);
  });

  it('skips the background fetch when a newer document is on screen by the time the browser is idle', async () => {
    const first = await h.swapIn(swapper, 'b1');
    const pending = [...h.idleQueue];
    await h.swapIn(swapper, 'b2');
    for (const cb of pending) cb();   // the first document's idle callback fires late
    expect(first.getData).not.toHaveBeenCalled();
  });
});

describe('the background fetch waits for a build that stays (auto compile while typing)', () => {
  afterEach(() => vi.useRealTimers());

  it('does not fetch the whole file while another build is on its way, and does once the builds have settled', async () => {
    let busy = true;
    swapper = new DocumentSwapper({ ...h.deps, busy: () => busy });
    const doc = await h.swapIn(swapper, 'b1');
    vi.useFakeTimers();
    h.runIdle();
    expect(doc.getData).not.toHaveBeenCalled();
    // Still busy at the next look: still nothing.
    vi.advanceTimersByTime(FULL_FETCH_RETRY_MS);
    h.runIdle();
    expect(doc.getData).not.toHaveBeenCalled();
    busy = false;
    vi.advanceTimersByTime(FULL_FETCH_RETRY_MS);
    h.runIdle();
    expect(doc.getData).toHaveBeenCalledTimes(1);
  });

  it('never fetches a build that a newer one replaces while it waits (five builds in a row: one fetch, of the last)', async () => {
    let busy = true;
    swapper = new DocumentSwapper({ ...h.deps, busy: () => busy });
    const docs = [];
    for (const id of ['b1', 'b2', 'b3', 'b4']) {
      docs.push(await h.swapIn(swapper, id));
      h.runIdle();   // idle comes between builds; the next build is already scheduled (busy)
    }
    busy = false;
    docs.push(await h.swapIn(swapper, 'b5'));
    h.runIdle();
    expect(docs.map(d => d.getData.mock.calls.length)).toEqual([0, 0, 0, 0, 1]);
  });

  it('waits while the next build is already loading, then lets it take over', async () => {
    const first = await h.swapIn(swapper, 'b1');
    swapper.load('b2', '/pdf/b2');   // its PDF is on the way
    vi.useFakeTimers();
    h.runIdle();
    expect(first.getData).not.toHaveBeenCalled();
    vi.useRealTimers();
    const second = h.tasks[1]!.resolve();
    await h.flush();
    h.emit('pagesinit');
    h.emit('pagerendered');
    h.runIdle();
    expect(first.getData).not.toHaveBeenCalled();
    expect(second.getData).toHaveBeenCalledTimes(1);
  });
});

describe('destroy', () => {
  it('destroys every document it holds and stops reacting', async () => {
    await h.swapIn(swapper, 'b1');
    swapper.load('b2', '/pdf/b2');
    await swapper.destroy();
    expect(h.tasks[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(h.tasks[1]!.destroy).toHaveBeenCalledTimes(1);
    expect(h.idleQueue).toHaveLength(0);
    swapper.load('b3', '/pdf/b3');
    expect(h.tasks).toHaveLength(2);
  });
});
