// §9.3 autotrigger cases, on fake timers.

import { DEFAULT_RUNTIME_SETTINGS, type BuildView, type CompileStateView, type Stage } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AutoTrigger, type AutoTriggerHost } from './autotrigger.ts';

const P = 1;

class Host implements AutoTriggerHost {
  start = Date.now();
  viewers = 1;
  up = true;
  stale = false;
  project_ = { autoCompile: true, fastPass: true, archived: false };
  compile = { ...DEFAULT_RUNTIME_SETTINGS.compile };
  autos: Array<{ at: number; userId: number | null; stage: Stage }> = [];
  backgrounds: Array<{ at: number; stage: Stage; requestedBy: number[] }> = [];
  states: Array<{ at: number; state: CompileStateView }> = [];

  t(): number {
    return Date.now() - this.start;
  }
  now(): number {
    return Date.now();
  }
  settings() {
    return this.compile;
  }
  project() {
    return this.project_;
  }
  pdfViewers() {
    return this.viewers;
  }
  workerUp() {
    return this.up;
  }
  requestAuto(_p: number, userId: number | null, stage: Stage) {
    this.autos.push({ at: this.t(), userId, stage });
  }
  requestBackground(_p: number, stage: Stage, requestedBy: number[]) {
    this.backgrounds.push({ at: this.t(), stage, requestedBy });
  }
  resultStale() {
    return this.stale;
  }
  emitState(_p: number, state: CompileStateView) {
    this.states.push({ at: this.t(), state });
  }
}

function fastBuild(p: Partial<BuildView> = {}): BuildView {
  return {
    buildId: 'mgq00001-ab12', projectId: P, stage: 'fast', trigger: 'auto', requestedBy: [7], outcome: 'ok', outcomeReason: null,
    hasPdf: true, errors: 0, warnings: 0, pageCount: 1, timeoutMs: 60_000, engineImpl: 'fake-1', compiler: 'pdflatex',
    mainPath: 'main.tex', formatState: 'disabled', memoize: false, coldStart: false, cacheKey: 'k', cacheHit: false, queuedMs: 0,
    durationMs: 100, finishedAt: 0, snapshotAt: 0, pdfSize: 10, artifacts: ['output.pdf'], firstError: null, ...p,
  };
}

let host: Host;
let auto: AutoTrigger;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  host = new Host();
  auto = new AutoTrigger(host);
});

afterEach(() => {
  auto.dispose();
  vi.useRealTimers();
});

describe('§9.3 autotrigger', () => {
  test('a change every second for 12 s fires at 5 s and 10 s (maxWait), then 2.5 s after the last change', () => {
    for (let i = 0; i < 12; i++) {
      auto.onProjectChanged(P, 3);
      vi.advanceTimersByTime(1000);
    }
    vi.advanceTimersByTime(5000);
    expect(host.autos.map(a => a.at)).toEqual([5000, 10_000, 13_500]);
  });

  test('a single change fires once after autoIdleMs, in the project’s stage', () => {
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(2499);
    expect(host.autos).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(host.autos).toEqual([{ at: 2500, userId: 3, stage: 'fast' }]);
    host.project_.fastPass = false;
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(2500);
    expect(host.autos[1]!.stage).toBe('full');
  });

  test('nobody has the PDF open → no auto compile; requirePdfViewerForAuto = false lifts that', () => {
    host.viewers = 0;
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(10_000);
    expect(host.autos).toEqual([]);
    expect(auto.state(P)).toMatchObject({ dirty: true, autoAt: null });
    host.compile.requirePdfViewerForAuto = false;
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(2500);
    expect(host.autos).toHaveLength(1);
  });

  test('auto compile off, or archived → nothing fires', () => {
    host.project_.autoCompile = false;
    auto.onProjectChanged(P, 3);
    host.project_ = { autoCompile: true, fastPass: true, archived: true };
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(10_000);
    expect(host.autos).toEqual([]);
  });

  test('the PDF viewer count going 0 → 1 fires at once when the result is out of date, not otherwise', () => {
    host.viewers = 0;
    auto.onProjectChanged(P, 3);                          // dirty, nothing armed
    host.viewers = 1;
    auto.onPdfViewers(P, 0, 1);
    expect(host.autos).toEqual([{ at: 0, userId: 3, stage: 'fast' }]);

    auto.onSnapshotTaken(P, Date.now());                  // compiled: clean
    host.viewers = 0;
    auto.onPdfViewers(P, 1, 0);
    host.viewers = 1;
    auto.onPdfViewers(P, 0, 1);
    expect(host.autos).toHaveLength(1);
    host.viewers = 0;
    auto.onPdfViewers(P, 1, 0);
    host.stale = true;                                    // e.g. the last build was for other content
    host.viewers = 1;
    auto.onPdfViewers(P, 0, 1);
    expect(host.autos).toHaveLength(2);
    auto.onPdfViewers(P, 1, 2);                           // a second viewer: nothing
    expect(host.autos).toHaveLength(2);
  });

  test('the last viewer leaving disarms a pending auto compile', () => {
    auto.onProjectChanged(P, 3);
    host.viewers = 0;
    auto.onPdfViewers(P, 1, 0);
    vi.advanceTimersByTime(10_000);
    expect(host.autos).toEqual([]);
    expect(auto.state(P).autoAt).toBeNull();
  });

  test('a successful fast build → background full after fullAfterIdleMs; a change in between cancels it', () => {
    auto.onBuildFinished(P, fastBuild({ requestedBy: [4] }), { then: null }, 0);
    vi.advanceTimersByTime(4999);
    expect(host.backgrounds).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(host.backgrounds).toEqual([{ at: 5000, stage: 'full', requestedBy: [4] }]);

    auto.onBuildFinished(P, fastBuild(), { then: null }, 0);
    vi.advanceTimersByTime(3000);
    host.viewers = 0;                                     // (no auto compile in between, just the change)
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(10_000);
    expect(host.backgrounds).toHaveLength(1);
  });

  test('a failed fast build schedules nothing; a full build schedules nothing', () => {
    auto.onBuildFinished(P, fastBuild({ outcome: 'failed' }), { then: null }, 0);
    auto.onBuildFinished(P, fastBuild({ stage: 'full' }), { then: null }, 0);
    vi.advanceTimersByTime(10_000);
    expect(host.backgrounds).toEqual([]);
  });

  test('a cold-start fast build → background full at once; the fast step of a manual chain → no background full', () => {
    auto.onBuildFinished(P, fastBuild({ coldStart: true, requestedBy: [9] }), { then: null }, 0);
    expect(host.backgrounds).toEqual([{ at: 0, stage: 'full', requestedBy: [9] }]);
    auto.onBuildFinished(P, fastBuild({ coldStart: true, trigger: 'manual' }), { then: 'full' }, 0);
    auto.onBuildFinished(P, fastBuild({ trigger: 'manual' }), { then: 'full' }, 0);
    vi.advanceTimersByTime(10_000);
    expect(host.backgrounds).toHaveLength(1);
  });

  test('memoize extracted new externs → a background build of the same stage at once', () => {
    auto.onBuildFinished(P, fastBuild({ stage: 'full', memoize: true, requestedBy: [2] }), { then: null }, 2);
    expect(host.backgrounds).toEqual([{ at: 0, stage: 'full', requestedBy: [2] }]);
    auto.onBuildFinished(P, fastBuild({ stage: 'full', memoize: true }), { then: null }, 0);
    expect(host.backgrounds).toHaveLength(1);
  });

  test('compile.state: a change → dirty with the right autoAt; the dispatch snapshot → clean', () => {
    const t0 = Date.now();
    auto.onProjectChanged(P, 3);
    expect(host.states.at(-1)!.state).toEqual({ dirty: true, dirtySince: t0, autoAt: t0 + 2500, lastEditorId: 3 });
    vi.advanceTimersByTime(2500);                         // fires; autoAt cleared
    expect(auto.state(P)).toEqual({ dirty: true, dirtySince: t0, autoAt: null, lastEditorId: 3 });
    auto.onSnapshotTaken(P, Date.now());
    expect(auto.state(P)).toEqual({ dirty: false, dirtySince: null, autoAt: null, lastEditorId: 3 });
    vi.advanceTimersByTime(1000);
    expect(host.states.at(-1)!.state).toEqual({ dirty: false, dirtySince: null, autoAt: null, lastEditorId: 3 });
  });

  test('a snapshot older than the last change leaves the project dirty', () => {
    const before = Date.now();
    vi.advanceTimersByTime(10);
    auto.onProjectChanged(P, 3);
    auto.onSnapshotTaken(P, before);
    expect(auto.state(P).dirty).toBe(true);
  });

  test('compile.state is sent at most twice a second per project, the latest state last', () => {
    for (let i = 0; i < 20; i++) {
      auto.onProjectChanged(P, i);                        // lastEditorId changes every time
      vi.advanceTimersByTime(50);
    }
    vi.advanceTimersByTime(1000);
    const times = host.states.map(s => s.at);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(500);
    expect(host.states.length).toBeLessThanOrEqual(4);
    expect(host.states.at(-1)!.state).toEqual(auto.state(P));
  });

  test('the auto request carries the last editor', () => {
    auto.onProjectChanged(P, 3);
    vi.advanceTimersByTime(1000);
    auto.onProjectChanged(P, 8);
    vi.advanceTimersByTime(2500);
    expect(host.autos).toEqual([{ at: 3500, userId: 8, stage: 'fast' }]);
    auto.onProjectChanged(P, null);                       // a server-side change keeps the last known editor
    vi.advanceTimersByTime(2500);
    expect(host.autos[1]!.userId).toBe(8);
  });

  test('worker down: changes do not fire; back up → one catch-up compile for dirty projects someone is viewing', () => {
    host.up = false;
    auto.onWorkerDown();
    auto.onProjectChanged(P, 3);
    auto.onProjectChanged(2, 5);
    vi.advanceTimersByTime(10_000);
    expect(host.autos).toEqual([]);
    host.up = true;
    host.viewers = 1;
    auto.onWorkerUp();
    expect(host.autos.map(a => a.userId).sort()).toEqual([3, 5]);
  });

  test('worker down while armed clears the countdown', () => {
    auto.onProjectChanged(P, 3);
    host.up = false;
    auto.onWorkerDown();
    vi.advanceTimersByTime(10_000);
    expect(host.autos).toEqual([]);
    expect(auto.state(P).autoAt).toBeNull();
  });
});
