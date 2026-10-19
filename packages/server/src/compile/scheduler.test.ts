// §9.3: the scheduler cases S1–S21 (S2 and S15 also run against the service in service.test.ts, where
// the snapshot and the cache lookup live). Pure state machine: explicit times, no timers.

import type { BuildView, CompileOutcome, Stage, Trigger } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import {
  capacity, effectivePriority, initialState, merge, PRIORITY, step,
  type CacheHits, type PendingJob, type SchedulerCommand, type SchedulerConfig, type SchedulerEvent, type SchedulerState, type StepResult, type Then,
} from './scheduler.ts';

const CFG: SchedulerConfig = { slots: 0, reservedManualSlots: 1, agingMs: 15_000, fullMaxStaleMs: 120_000 };

let buildSeq = 0;
function build(projectId: number, p: { stage?: Stage; outcome?: CompileOutcome; reason?: string | null; key?: string; trigger?: Trigger;
  requestedBy?: number[]; finishedAt?: number; durationMs?: number } = {}): BuildView {
  return {
    buildId: `mgq${String(++buildSeq).padStart(5, '0')}-ab12`, projectId, stage: p.stage ?? 'fast', trigger: p.trigger ?? 'auto',
    requestedBy: p.requestedBy ?? [], outcome: p.outcome ?? 'ok', outcomeReason: p.reason ?? null, hasPdf: true, errors: 0, warnings: 0,
    pageCount: 1, timeoutMs: 60_000, engineImpl: 'fake-1', compiler: 'pdflatex', mainPath: 'main.tex', formatState: 'disabled',
    memoize: false, coldStart: false, cacheKey: p.key ?? 'k', cacheHit: false, queuedMs: 0, durationMs: p.durationMs ?? 1000,
    finishedAt: p.finishedAt ?? 0, snapshotAt: 0, pdfSize: 100, artifacts: ['output.pdf', 'log.json'], firstError: null,
  };
}

/** Drives the machine; `start` commands are answered with `dispatched(started)` right away unless told otherwise. */
class Sim {
  state: SchedulerState = initialState();
  now = 0;
  cfg: SchedulerConfig;
  all: SchedulerCommand[] = [];
  #seen = 0;
  #seq = 0;
  autoDispatch = true;
  /** Key the next dispatched(started) reports, per project. */
  keys = new Map<number, string>();

  constructor(slots: number, cfg: Partial<SchedulerConfig> = {}) {
    this.cfg = { ...CFG, ...cfg };
    this.ev({ t: 'workerHealth', up: true, slots });
  }

  ev(e: SchedulerEvent): StepResult {
    const r = step(this.state, e, this.now, this.cfg);
    this.state = r.state;
    this.all.push(...r.commands);
    if (this.autoDispatch) {
      for (const c of r.commands) {
        if (c.c === 'start') {
          this.ev({ t: 'dispatched', projectId: c.projectId, result: { kind: 'started', buildId: `b${++this.#seq}`, key: this.keys.get(c.projectId) ?? `key-${c.projectId}` } });
        }
      }
    }
    return r;
  }

  request(projectId: number, trigger: Trigger, o: { stage?: Stage; then?: Then; by?: number[]; force?: boolean; key?: string; hits?: CacheHits } = {}): StepResult {
    const stage = o.stage ?? (trigger === 'background' ? 'full' : 'fast');
    return this.ev({ t: 'request', projectId, trigger, stage, then: o.then ?? null, requestedBy: o.by ?? [], force: o.force ?? false,
                     ...(o.key !== undefined ? { key: o.key } : {}), ...(o.hits ? { hits: o.hits } : {}) });
  }

  manualChain(projectId: number, by: number[], o: { key?: string; hits?: CacheHits; force?: boolean } = {}): StepResult {
    return this.request(projectId, 'manual', { stage: 'fast', then: 'full', by, ...o });
  }

  finish(projectId: number, o: Parameters<typeof build>[1] & { formatMissing?: string } = {}): StepResult {
    const run = this.state.projects.get(projectId)!.running!;
    return this.ev({ t: 'finished', projectId, formatMissing: o.formatMissing ? { key: o.formatMissing } : null,
                     build: build(projectId, { stage: run.stage, trigger: run.trigger, requestedBy: run.requestedBy, finishedAt: this.now,
                                               durationMs: this.now - run.startedAt, ...o }) });
  }

  /** Commands emitted since the last call. */
  take(): SchedulerCommand[] {
    const out = this.all.slice(this.#seen);
    this.#seen = this.all.length;
    return out;
  }

  starts(): Array<Extract<SchedulerCommand, { c: 'start' }>> {
    return this.take().filter((c): c is Extract<SchedulerCommand, { c: 'start' }> => c.c === 'start');
  }

  running(projectId: number) {
    return this.state.projects.get(projectId)?.running ?? null;
  }

  pending(projectId: number) {
    return this.state.projects.get(projectId)?.pending ?? null;
  }
}

const startedProjects = (cmds: SchedulerCommand[]) => cmds.filter(c => c.c === 'start').map(c => c.projectId);

describe('§9.3 scheduler', () => {
  test('S1: three autos while running → one pending, exactly one more run', () => {
    const s = new Sim(4);
    s.request(1, 'auto');
    expect(s.starts()).toHaveLength(1);
    s.now = 100;
    for (const u of [1, 2, 3]) s.request(1, 'auto', { by: [u] });
    expect(s.starts()).toHaveLength(0);
    expect(s.pending(1)).toMatchObject({ trigger: 'auto', stage: 'fast', requestedBy: [1, 2, 3], enqueuedAt: 100 });
    s.now = 500;
    s.finish(1);
    expect(s.starts()).toHaveLength(1);
    s.now = 900;
    s.finish(1);
    expect(s.starts()).toHaveLength(0);
    expect(s.running(1)).toBeNull();
  });

  test('S3: W=1, an auto and a manual waiting → the manual goes first', () => {
    const s = new Sim(1);
    s.request(9, 'manual', { stage: 'full' });               // occupies the only slot
    s.take();
    s.now = 10;
    s.request(1, 'auto');
    s.now = 20;
    s.request(2, 'manual', { stage: 'fast' });
    s.now = 30;
    s.finish(9);
    expect(startedProjects(s.take())).toEqual([2]);
  });

  test('S4: W=1, three projects asking for auto all the time → A, B, C, A, B, C', () => {
    const s = new Sim(1);
    for (const p of [1, 2, 3]) {
      s.now++;
      s.request(p, 'auto');
    }
    for (let i = 0; i < 5; i++) {
      const current = [...s.state.projects].find(([, sl]) => sl.running)![0];
      s.now += 100;
      for (const p of [1, 2, 3]) s.request(p, 'auto');       // everyone keeps typing, the running one too
      s.now += 100;
      s.finish(current);
    }
    expect(startedProjects(s.all)).toEqual([1, 2, 3, 1, 2, 3]);
  });

  test('S5: aging — background reaches 1 after 15 s and 0 after 30 s; manual and format never age', () => {
    expect(effectivePriority(2, 0, 14_999, 15_000)).toBe(2);
    expect(effectivePriority(2, 0, 15_000, 15_000)).toBe(1);
    expect(effectivePriority(2, 0, 30_000, 15_000)).toBe(0);
    expect(effectivePriority(1, 0, 90_000, 15_000)).toBe(0);
    expect(effectivePriority(0, 0, 90_000, 15_000)).toBe(0);
    expect(effectivePriority(3, 0, 90_000, 15_000)).toBe(3);
    // An aged background beats a fresher auto for the next slot.
    const s = new Sim(1);
    s.request(9, 'manual', { stage: 'full' });
    s.request(1, 'background');                              // t = 0
    s.now = 20_000;
    s.request(2, 'auto');
    s.now = 31_000;                                          // background eff 0, auto eff 1
    s.take();
    s.finish(9);
    expect(startedProjects(s.take())).toEqual([1]);
  });

  test('S6: W=1, a young background full of P1 is preempted by P2’s manual and comes back at its old place', () => {
    const s = new Sim(1);
    s.now = -1000;
    s.request(1, 'background');
    s.take();
    s.now = 5000;                                            // elapsed 6 s < 0.5 × 20 s
    s.request(2, 'manual', { stage: 'full' });
    const cmds = s.take();
    expect(cmds).toContainEqual({ c: 'abort', projectId: 1, target: 'compile', reason: 'preempted' });
    expect(startedProjects(cmds)).toEqual([]);
    expect(s.pending(1)).toMatchObject({ trigger: 'background', stage: 'full', enqueuedAt: -1000 });
    s.now = 5050;
    s.finish(1, { outcome: 'cancelled', reason: 'preempted' });
    expect(startedProjects(s.take())).toEqual([2]);
  });

  test('S6: past half of its estimate the background full is not preempted; the manual waits', () => {
    const s = new Sim(1);
    s.request(1, 'background');
    s.take();
    s.now = 12_000;
    s.request(2, 'manual', { stage: 'full' });
    expect(s.take().filter(c => c.c === 'abort')).toEqual([]);
    s.now = 15_000;
    s.finish(1, { stage: 'full' });
    expect(startedProjects(s.take())).toEqual([2]);
  });

  test('S7: an auto preempts its own project’s young background full (recent full ok); a later one does not', () => {
    const s = new Sim(2);
    s.ev({ t: 'restore', projectId: 1, lastBuild: null, lastFullOk: { finishedAt: 0, durationMs: 20_000 } });
    s.now = 10_000;
    s.request(1, 'background');
    s.take();
    s.now = 12_000;                                          // elapsed 2 s
    s.request(1, 'auto');
    expect(s.take()).toContainEqual({ c: 'abort', projectId: 1, target: 'compile', reason: 'preempted' });
    expect(s.pending(1)).toMatchObject({ trigger: 'auto', stage: 'fast' });
    s.finish(1, { outcome: 'cancelled', reason: 'preempted', stage: 'full' });
    expect(s.starts()).toMatchObject([{ projectId: 1, trigger: 'auto', stage: 'fast' }]);

    const t = new Sim(2);
    t.ev({ t: 'restore', projectId: 1, lastBuild: null, lastFullOk: { finishedAt: 0, durationMs: 20_000 } });
    t.now = 10_000;
    t.request(1, 'background');
    t.take();
    t.now = 21_000;                                          // elapsed 11 s ≥ 10 s
    t.request(1, 'auto');
    expect(t.take().filter(c => c.c === 'abort')).toEqual([]);
    expect(t.pending(1)).toMatchObject({ trigger: 'auto', stage: 'fast' });
    t.now = 30_000;
    t.finish(1, { stage: 'full' });
    expect(t.starts()).toMatchObject([{ projectId: 1, trigger: 'auto', stage: 'fast' }]);
  });

  test('S8: a manual request whose key has an ok full build → cached, no start, the build is published', () => {
    const s = new Sim(2);
    const full = build(1, { stage: 'full', key: 'K' });
    const r = s.manualChain(1, [7], { key: 'K', hits: { fast: null, full } });
    expect(r.accepted).toEqual({ status: 'cached', build: { ...full, cacheHit: true } });
    const cmds = s.take();
    expect(startedProjects(cmds)).toEqual([]);
    expect(cmds).toContainEqual({ c: 'emitBuild', projectId: 1, build: { ...full, cacheHit: true }, trigger: 'manual', requestedBy: [7] });
  });

  test('S9: a manual request with the running job’s key attaches; requestedBy is merged', () => {
    const s = new Sim(2);
    s.keys.set(1, 'K');
    s.request(1, 'manual', { stage: 'fast', by: [1], key: 'K' });
    s.take();
    const r = s.request(1, 'manual', { stage: 'fast', by: [2], key: 'K' });
    expect(r.accepted).toMatchObject({ status: 'attached', job: { state: 'running', requestedBy: [1, 2] } });
    expect(s.pending(1)).toBeNull();
    expect(s.take()).toEqual([{ c: 'emitJob', projectId: 1, job: expect.objectContaining({ requestedBy: [1, 2] }) }]);
  });

  test('S9: a manual request attaching to a young background full makes it manual: no auto, no other project’s manual preempts it', () => {
    // W = 1: P1’s background full runs; user 42 asks for the same content and attaches.
    const s = new Sim(1);
    s.keys.set(1, 'K');
    s.request(1, 'background', { by: [7] });
    s.take();
    s.now = 1000;
    const r = s.request(1, 'manual', { stage: 'full', by: [42], key: 'K' });
    expect(r.accepted).toMatchObject({ status: 'attached', job: { trigger: 'manual', requestedBy: [7, 42] } });
    expect(s.running(1)).toMatchObject({ trigger: 'manual', priority: 0 });
    s.now = 1500;                                            // elapsed 1.5 s < 0.5 × 20 s
    s.request(2, 'manual', { stage: 'full', by: [43], key: 'Q' });
    expect(s.take().filter(c => c.c === 'abort')).toEqual([]);
    expect(s.pending(1)).toBeNull();
    expect(s.pending(2)).toMatchObject({ trigger: 'manual' });
    s.now = 3000;
    s.finish(1, { stage: 'full' });
    expect(s.starts()).toMatchObject([{ projectId: 2, trigger: 'manual' }]);
    expect(s.state.projects.get(1)!.lastBuild).toMatchObject({ trigger: 'manual', requestedBy: [7, 42] });

    // Same project: a co-author typing (auto) does not abort it either; the auto waits behind it.
    const t = new Sim(4);
    t.keys.set(1, 'K');
    t.request(1, 'background', { by: [7] });
    t.now = 1000;
    t.request(1, 'manual', { stage: 'full', by: [42], key: 'K' });
    t.take();
    t.now = 1500;
    t.request(1, 'auto', { by: [7] });
    expect(t.take().filter(c => c.c === 'abort')).toEqual([]);
    expect(t.running(1)).toMatchObject({ trigger: 'manual', requestedBy: [7, 42], aborting: null });
    expect(t.pending(1)).toMatchObject({ trigger: 'auto', stage: 'fast' });
  });

  test('S9: a job a manual request attached to is no longer counted as background against Wbg', () => {
    // W = 2, Wbg = 1: P1’s background full holds the only background place until a manual joins it.
    const s = new Sim(2);
    s.keys.set(1, 'K');
    s.request(1, 'background');
    s.request(2, 'background');
    expect(s.pending(2)).toMatchObject({ trigger: 'background' });
    s.take();
    s.request(1, 'manual', { stage: 'full', by: [42], key: 'K' });
    expect(s.starts()).toMatchObject([{ projectId: 2, trigger: 'background' }]);
  });

  test('S10: stop aborts the running job and clears pending', () => {
    const s = new Sim(2);
    s.request(1, 'auto');
    s.request(1, 'auto', { by: [3] });
    s.take();
    s.ev({ t: 'stop', projectId: 1 });
    expect(s.take()).toEqual([
      { c: 'abort', projectId: 1, target: 'compile', reason: 'user' },
      { c: 'emitJob', projectId: 1, job: expect.objectContaining({ state: 'running' }) },
    ]);
    expect(s.pending(1)).toBeNull();
    s.finish(1, { outcome: 'cancelled', reason: 'user' });
    expect(s.starts()).toEqual([]);
    expect(s.running(1)).toBeNull();
  });

  describe('S11: format dumps', () => {
    test('a wanted format does not take the project’s running place', () => {
      const s = new Sim(4);
      s.request(1, 'auto');
      s.finish(1, { formatMissing: 'F1' });
      expect(s.take()).toContainEqual({ c: 'startFormat', projectId: 1, key: 'F1' });
      s.request(1, 'auto');
      expect(startedProjects(s.take())).toEqual([1]);       // compiles beside its own dump
      expect(s.state.projects.get(1)!.format).toMatchObject({ key: 'F1' });
    });

    test('only while background + format < Wbg, and one dump per worker', () => {
      const s = new Sim(2);                                  // Wbg = 1
      s.request(1, 'background');
      s.request(2, 'auto');
      s.finish(2, { formatMissing: 'F2' });
      expect(s.take().filter(c => c.c === 'startFormat')).toEqual([]);
      s.finish(1, { stage: 'full' });
      expect(s.take()).toContainEqual({ c: 'startFormat', projectId: 2, key: 'F2' });

      const t = new Sim(8);                                  // Wbg = 4
      t.request(1, 'auto');
      t.request(2, 'auto');
      t.finish(1, { formatMissing: 'F1' });
      t.finish(2, { formatMissing: 'F2' });
      expect(t.take().filter(c => c.c === 'startFormat').map(c => c.projectId)).toEqual([1]);
      t.ev({ t: 'formatFinished', projectId: 1 });
      expect(t.take().filter(c => c.c === 'startFormat').map(c => c.projectId)).toEqual([2]);
    });

    test('an auto of the same project does not preempt the dump; another project’s manual does when no slot is left', () => {
      const s = new Sim(2);                                  // W = 2, R = 0
      s.request(1, 'auto');
      s.finish(1, { formatMissing: 'F1' });
      s.take();
      s.request(1, 'auto');
      expect(s.take().filter(c => c.c === 'abort')).toEqual([]);
      s.request(2, 'manual', { stage: 'full' });             // W used: P1 compile + P1 dump
      expect(s.take()).toContainEqual({ c: 'abort', projectId: 1, target: 'format', reason: 'preempted' });
      s.ev({ t: 'formatFinished', projectId: 1 });
      expect(startedProjects(s.take())).toEqual([2]);
    });
  });

  describe('S12: the merge table', () => {
    const job = (trigger: Trigger, stage: Stage, then: Then, enqueuedAt: number, by: number[], force = false): PendingJob =>
      ({ trigger, stage, then, priority: PRIORITY[trigger], enqueuedAt, requestedBy: by, force });
    const kinds = {
      'auto·fast': (t: number, by: number[]) => job('auto', 'fast', null, t, by),
      'manual·chain': (t: number, by: number[]) => job('manual', 'fast', 'full', t, by),
      'manual·fast': (t: number, by: number[]) => job('manual', 'fast', null, t, by),
      'manual·full': (t: number, by: number[]) => job('manual', 'full', null, t, by),
      'background·full': (t: number, by: number[]) => job('background', 'full', null, t, by),
    } as const;
    type Kind = keyof typeof kinds;
    const table: Record<Kind, Record<Kind, Kind>> = {
      'auto·fast': { 'auto·fast': 'auto·fast', 'manual·chain': 'manual·chain', 'manual·fast': 'manual·fast', 'manual·full': 'manual·chain', 'background·full': 'auto·fast' },
      'manual·chain': { 'auto·fast': 'manual·chain', 'manual·chain': 'manual·chain', 'manual·fast': 'manual·chain', 'manual·full': 'manual·chain', 'background·full': 'manual·chain' },
      'manual·fast': { 'auto·fast': 'manual·fast', 'manual·chain': 'manual·chain', 'manual·fast': 'manual·fast', 'manual·full': 'manual·chain', 'background·full': 'manual·fast' },
      'manual·full': { 'auto·fast': 'manual·chain', 'manual·chain': 'manual·chain', 'manual·fast': 'manual·chain', 'manual·full': 'manual·full', 'background·full': 'manual·full' },
      'background·full': { 'auto·fast': 'auto·fast', 'manual·chain': 'manual·chain', 'manual·fast': 'manual·fast', 'manual·full': 'manual·full', 'background·full': 'background·full' },
    };
    const cells = Object.entries(table).flatMap(([p, row]) => Object.entries(row).map(([n, out]) => [p, n, out] as [Kind, Kind, Kind]));
    test.each(cells)('%s + %s → %s', (p, n, out) => {
      const m = merge(kinds[p](100, [1]), { ...kinds[n](200, [2]), force: true });
      const want = kinds[out](0, []);
      expect({ trigger: m.trigger, stage: m.stage, then: m.then, priority: m.priority })
        .toEqual({ trigger: want.trigger, stage: want.stage, then: want.then, priority: want.priority });
      expect(m.requestedBy).toEqual([1, 2]);                 // always the union
      expect(m.enqueuedAt).toBe(100);                        // always the earlier
      expect(m.force).toBe(true);                            // always or-ed
    });
    test('fast_pass = 0: auto·full + manual·fast follows the general rule (chain)', () => {
      expect(merge(job('auto', 'full', null, 1, []), job('manual', 'fast', null, 2, []))).toMatchObject({ trigger: 'manual', stage: 'fast', then: 'full' });
    });
  });

  test('S13: W=3, R=1 — three autos queued, two run; a manual then starts at once on the reserved slot', () => {
    const s = new Sim(3);
    expect(capacity(s.state, s.cfg)).toEqual({ W: 3, R: 1, Wbg: 1 });
    s.autoDispatch = true;
    for (const p of [1, 2, 3]) s.request(p, 'auto');
    expect(startedProjects(s.take())).toEqual([1, 2]);
    s.request(4, 'manual', { stage: 'fast' });
    expect(startedProjects(s.take())).toEqual([4]);
  });

  test('S14: worker down — running aborted as worker_down, pending dropped, nothing dispatched; up again → pump resumes', () => {
    const s = new Sim(1);
    s.request(1, 'auto');
    s.request(1, 'auto');
    s.request(2, 'auto');
    s.take();
    s.ev({ t: 'workerHealth', up: false, slots: 0 });
    expect(s.take().filter(c => c.c === 'abort')).toEqual([{ c: 'abort', projectId: 1, target: 'compile', reason: 'worker_down' }]);
    expect(s.pending(1)).toBeNull();
    expect(s.pending(2)).toBeNull();
    s.finish(1, { outcome: 'internal', reason: 'worker_down' });
    const r = s.request(3, 'auto');
    expect(r.accepted).toBeUndefined();
    expect(s.starts()).toEqual([]);
    s.ev({ t: 'workerHealth', up: true, slots: 1 });
    s.request(3, 'auto');
    expect(startedProjects(s.take())).toEqual([3]);
  });

  test('S16: an aged auto (effective 0) still cannot use the reserved manual slot', () => {
    const s = new Sim(3);
    s.request(1, 'auto');
    s.request(2, 'auto');
    s.request(3, 'auto');                                    // t = 0, waits
    s.take();
    s.now = 20_000;
    expect(effectivePriority(1, 0, s.now, s.cfg.agingMs)).toBe(0);
    s.ev({ t: 'tick' });
    expect(s.starts()).toEqual([]);
    s.request(4, 'manual', { stage: 'fast' });
    expect(startedProjects(s.take())).toEqual([4]);
  });

  test('S17: under continuous autos a stale background full is no longer preempted and finishes within fullMaxStaleMs + est', () => {
    const s = new Sim(1);
    const est = 20_000;
    s.ev({ t: 'restore', projectId: 1, lastBuild: null, lastFullOk: { finishedAt: 0, durationMs: est } });
    let fullDoneAt: number | null = null;
    let nextAuto = 0;
    for (s.now = 0; s.now <= 400_000 && fullDoneAt === null; s.now += 500) {
      const run = s.running(1);
      if (run && !run.aborting) {
        const dur = run.stage === 'fast' ? 1000 : est;
        if (s.now - run.startedAt >= dur) {
          s.finish(1, { stage: run.stage });
          if (run.stage === 'full') fullDoneAt = s.now;
        }
      } else if (run?.aborting) {
        s.finish(1, { stage: run.stage, outcome: 'cancelled', reason: 'preempted' });
      }
      if (fullDoneAt !== null) break;
      // Every finished preview asks for the background full again (what autotrigger does).
      if (!s.running(1) && !s.pending(1)) s.request(1, 'background');
      if (s.now >= nextAuto) {
        s.request(1, 'auto');
        nextAuto += 2500;
      }
    }
    const aborts = s.all.filter(c => c.c === 'abort').length;
    expect(aborts).toBeGreaterThan(0);                       // it was preempted while the last full was fresh…
    expect(fullDoneAt).not.toBeNull();
    expect(fullDoneAt!).toBeLessThanOrEqual(CFG.fullMaxStaleMs + est + 2500);   // …and finished soon after it went stale
  });

  test('S18: a dump and the same project’s auto·fast run at the same time; the dump ending does not touch the compile', () => {
    const s = new Sim(4);
    s.request(1, 'auto');
    s.finish(1, { formatMissing: 'F' });
    s.take();
    s.request(1, 'auto');
    expect(s.running(1)).not.toBeNull();
    expect(s.state.projects.get(1)!.format).not.toBeNull();
    s.ev({ t: 'formatFinished', projectId: 1 });
    expect(s.state.projects.get(1)!.format).toBeNull();
    expect(s.running(1)).toMatchObject({ stage: 'fast', trigger: 'auto' });
  });

  test('S19: a manual chain starts fast, then manual·full right after it (same requestedBy, same enqueuedAt); a failed fast ends it', () => {
    const s = new Sim(2);
    s.now = 100;
    s.manualChain(1, [5]);
    expect(s.starts()).toMatchObject([{ stage: 'fast', trigger: 'manual', then: 'full', requestedBy: [5] }]);
    s.now = 600;
    s.finish(1);
    expect(s.starts()).toMatchObject([{ stage: 'full', trigger: 'manual', then: null, requestedBy: [5] }]);
    expect(s.running(1)!.enqueuedAt).toBe(100);

    const t = new Sim(2);
    t.manualChain(1, [5]);
    t.take();
    t.finish(1, { outcome: 'failed' });
    expect(t.starts()).toEqual([]);
  });

  test('S20: chain cache — a full build answers the whole chain; a fast build only is shown first, then only full runs', () => {
    const s = new Sim(2);
    const full = build(1, { stage: 'full', key: 'K' });
    expect(s.manualChain(1, [5], { key: 'K', hits: { fast: null, full } }).accepted).toMatchObject({ status: 'cached' });
    expect(s.starts()).toEqual([]);

    const t = new Sim(2);
    const fast = build(1, { stage: 'fast', key: 'K' });
    const r = t.manualChain(1, [5], { key: 'K', hits: { fast, full: null } });
    const cmds = t.take();
    expect(cmds[0]).toEqual({ c: 'emitBuild', projectId: 1, build: { ...fast, cacheHit: true }, trigger: 'manual', requestedBy: [5] });
    expect(startedProjects(cmds)).toEqual([1]);
    expect(cmds.find(c => c.c === 'start')).toMatchObject({ stage: 'full', then: null, trigger: 'manual' });
    expect(r.accepted).toMatchObject({ status: 'running', job: { stage: 'full' } });
  });

  test('S20: cache hits answer only an idle or queued project; behind a running job the request is merged and nothing is published', () => {
    // P1 runs a manual full of older content (key OLD); the request's content (K) has a good full cached.
    const s = new Sim(2);
    s.keys.set(1, 'OLD');
    s.request(1, 'manual', { stage: 'full', by: [1], key: 'OLD' });
    s.take();
    const full = build(1, { stage: 'full', key: 'K' });
    const fast = build(1, { stage: 'fast', key: 'K' });
    const r = s.manualChain(1, [2], { key: 'K', hits: { fast, full } });
    expect(r.accepted).toMatchObject({ status: 'queued', job: { state: 'queued', stage: 'fast', then: 'full', requestedBy: [2] } });
    const cmds = s.take();
    expect(cmds.filter(c => c.c === 'emitBuild' || c.c === 'start' || c.c === 'abort')).toEqual([]);
    expect(s.state.projects.get(1)!.lastBuild).toBeNull();
    // The running build lands first; the pending chain is dispatched after it (index.ts finds the hit then).
    s.autoDispatch = false;
    s.now = 20_000;
    s.finish(1, { stage: 'full', outcome: 'errors', key: 'OLD' });
    expect(s.starts()).toMatchObject([{ projectId: 1, stage: 'fast', then: 'full', trigger: 'manual', requestedBy: [2] }]);
    s.ev({ t: 'dispatched', projectId: 1, result: { kind: 'cacheHit', build: full } });
    expect(s.take()).toContainEqual({ c: 'emitBuild', projectId: 1, build: { ...full, cacheHit: true }, trigger: 'manual', requestedBy: [2] });
    expect(s.state.projects.get(1)).toMatchObject({ running: null, pending: null, lastBuild: { buildId: full.buildId } });

    // Same key: the request joins the running job instead of being answered from a (forced job’s) cache.
    const t = new Sim(2);
    t.keys.set(1, 'K');
    t.request(1, 'manual', { stage: 'full', by: [1], key: 'K', force: true });
    expect(t.request(1, 'manual', { stage: 'full', by: [2], key: 'K', hits: { fast: null, full } }).accepted)
      .toMatchObject({ status: 'attached', job: { requestedBy: [1, 2] } });

    // A job being stopped still has its result to come: the request waits for it too.
    const u = new Sim(2);
    u.keys.set(1, 'OLD');
    u.request(1, 'manual', { stage: 'full', by: [1], key: 'OLD' });
    u.ev({ t: 'stop', projectId: 1 });
    expect(u.manualChain(1, [2], { key: 'K', hits: { fast, full } }).accepted).toMatchObject({ status: 'queued' });
    expect(u.take().filter(c => c.c === 'emitBuild')).toEqual([]);

    // Waiting for a slot only (another project holds it): answered from the cache at once.
    const v = new Sim(1);
    v.request(9, 'manual', { stage: 'full' });
    v.request(1, 'auto');
    expect(v.manualChain(1, [2], { key: 'K', hits: { fast, full } }).accepted).toMatchObject({ status: 'cached', build: { buildId: full.buildId } });
    expect(v.pending(1)).toMatchObject({ trigger: 'auto' });
  });

  test('S21: pending manual·full + manual·fast → manual·chain; running same-key fast + manual·chain → attach, then = full', () => {
    const s = new Sim(1);
    s.request(9, 'manual', { stage: 'full' });               // keep the slot busy
    s.request(1, 'manual', { stage: 'full', by: [1] });
    s.request(1, 'manual', { stage: 'fast', by: [2] });
    expect(s.pending(1)).toMatchObject({ trigger: 'manual', stage: 'fast', then: 'full', requestedBy: [1, 2] });

    const t = new Sim(2);
    t.keys.set(1, 'K');
    t.request(1, 'manual', { stage: 'fast', by: [1], key: 'K' });
    const r = t.manualChain(1, [2], { key: 'K' });
    expect(r.accepted).toMatchObject({ status: 'attached', job: { then: 'full', requestedBy: [1, 2] } });
    t.take();
    t.finish(1);
    expect(t.starts()).toMatchObject([{ stage: 'full', trigger: 'manual', requestedBy: [1, 2] }]);
  });
});

describe('chain fulls under load (final review #8)', () => {
  /**
   * Five people press compile on one paper every 15–35 s for 135 s; a pdflatex pass is 4 s, the full build
   * 12 s, and there are 8 slots. Before the fix a newer manual chain was always merged in front of the
   * running chain's full (fast first), so fulls ran only when nobody had pressed for a whole fast build.
   */
  function load(cfg: Partial<SchedulerConfig> = {}) {
    const s = new Sim(8, cfg);
    s.ev({ t: 'restore', projectId: 1, lastBuild: null, lastFullOk: { finishedAt: 0, durationMs: 12_000 } });
    let seed = 1;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const nextPress = [1, 2, 3, 4, 5].map(() => Math.floor(rand() * 20_000));
    const pressed: number[] = [];
    const fulls: Array<{ startedAt: number; finishedAt: number }> = [];
    for (s.now = 0; s.now <= 135_000; s.now += 100) {
      const run = s.running(1);
      if (run && s.now - run.startedAt >= (run.stage === 'fast' ? 4_000 : 12_000)) {
        if (run.stage === 'full') fulls.push({ startedAt: run.startedAt, finishedAt: s.now });
        s.finish(1, { stage: run.stage });
      }
      for (const [u, at] of nextPress.entries()) {
        if (s.now < at) continue;
        s.manualChain(1, [u + 1]);
        pressed.push(s.now);
        nextPress[u] = s.now + 15_000 + Math.floor(rand() * 20_000);
      }
    }
    return { s, pressed, fulls };
  }

  test('a chain’s full waits behind at most one newer preview; every press gets a full PDF soon', () => {
    const { pressed, fulls } = load({ fullMaxStaleMs: 600_000 });
    expect(fulls.length).toBeGreaterThanOrEqual(5);
    // For each press (but the ones still in flight at the end), the first full started after it finishes within
    // one running full + two previews + its own full.
    for (const at of pressed.filter(t => t < 100_000)) {
      const done = fulls.find(f => f.startedAt >= at);
      expect(done, `press at ${at}`).toBeDefined();
      expect(done!.finishedAt - at).toBeLessThanOrEqual(12_000 + 2 * 4_000 + 12_000 + 200);
    }
  });

  test('a stale last full (fullMaxStaleMs) goes first at once; a chain without competition still runs fast, then full', () => {
    const s = new Sim(2, { fullMaxStaleMs: 60_000 });
    s.ev({ t: 'restore', projectId: 1, lastBuild: null, lastFullOk: { finishedAt: 0, durationMs: 12_000 } });
    s.now = 100_000;
    s.manualChain(1, [1]);
    expect(s.starts()).toMatchObject([{ stage: 'fast', then: 'full' }]);
    s.now += 1000;
    s.manualChain(1, [2]);                     // arrives during the fast
    s.now += 3000;
    s.finish(1);
    expect(s.starts()).toMatchObject([{ stage: 'full', then: null, requestedBy: [1, 2] }]);
    s.now += 12_000;
    s.finish(1, { stage: 'full' });
    expect(s.starts()).toEqual([]);            // the full covered the second request's content too
    s.now += 1000;
    s.manualChain(1, [3]);
    expect(s.starts()).toMatchObject([{ stage: 'fast', then: 'full' }]);
    s.now += 4000;
    s.finish(1);
    expect(s.starts()).toMatchObject([{ stage: 'full', then: null, requestedBy: [3] }]);
  });
});

describe('scheduler details', () => {
  test('step does not modify the state it is given', () => {
    const s = new Sim(1);
    const before = structuredClone(s.state);
    step(s.state, { t: 'request', projectId: 1, trigger: 'auto', stage: 'fast', then: null, requestedBy: [], force: false }, 0, CFG);
    expect(s.state).toEqual(before);
  });

  test('accepted: running when dispatched at once, queued with a position otherwise', () => {
    const s = new Sim(1);
    expect(s.request(1, 'auto').accepted).toMatchObject({ status: 'running', job: { state: 'running', queuePosition: null } });
    expect(s.request(2, 'auto').accepted).toMatchObject({ status: 'queued', job: { state: 'queued', queuePosition: 1 } });
    expect(s.request(3, 'manual').accepted).toMatchObject({ status: 'queued', job: { queuePosition: 1 } });
    expect(s.request(1, 'auto').accepted).toMatchObject({ status: 'queued' });
  });

  test('background requests never change a pending preview, and a preempted build is not remembered as the last one', () => {
    const s = new Sim(1);
    s.request(9, 'manual', { stage: 'full' });
    s.request(1, 'manual', { stage: 'fast', by: [1] });
    s.request(1, 'background', { by: [2] });
    expect(s.pending(1)).toMatchObject({ trigger: 'manual', stage: 'fast', then: null, requestedBy: [1, 2] });
    const last = build(1, { stage: 'full' });
    s.ev({ t: 'restore', projectId: 2, lastBuild: last, lastFullOk: null });
    s.request(2, 'background');
    s.ev({ t: 'stop', projectId: 9 });
    expect(s.state.projects.get(2)!.lastBuild).toEqual(last);
  });

  test('a skipped dispatch frees the slot and ends a chain', () => {
    const s = new Sim(1);
    s.autoDispatch = false;
    s.manualChain(1, [1]);
    s.request(2, 'auto');
    s.take();
    s.ev({ t: 'dispatched', projectId: 1, result: { kind: 'skipped' } });
    expect(startedProjects(s.take())).toEqual([2]);
    expect(s.pending(1)).toBeNull();
  });

  test('a chain whose fast step hits a cached fast build continues with full; a cached full ends it', () => {
    const s = new Sim(1);
    s.autoDispatch = false;
    s.manualChain(1, [1]);
    s.take();
    const fast = build(1, { stage: 'fast', trigger: 'background', requestedBy: [9] });
    s.ev({ t: 'dispatched', projectId: 1, result: { kind: 'cacheHit', build: fast } });
    const cmds = s.take();
    // The hit is published on behalf of the request it answered (the failure cards judge it so, §6.13).
    expect(cmds).toContainEqual({ c: 'emitBuild', projectId: 1, build: { ...fast, cacheHit: true }, trigger: 'manual', requestedBy: [1] });
    expect(cmds.find(c => c.c === 'start')).toMatchObject({ stage: 'full', trigger: 'manual' });

    const t = new Sim(1);
    t.autoDispatch = false;
    t.manualChain(1, [1]);
    t.take();
    t.ev({ t: 'dispatched', projectId: 1, result: { kind: 'cacheHit', build: build(1, { stage: 'full' }) } });
    expect(startedProjects(t.take())).toEqual([]);
  });

  test('forget drops an idle project only', () => {
    const s = new Sim(1);
    s.request(1, 'auto');
    s.ev({ t: 'forget', projectId: 1 });
    expect(s.state.projects.has(1)).toBe(true);
    s.finish(1);
    s.ev({ t: 'forget', projectId: 1 });
    expect(s.state.projects.has(1)).toBe(false);
  });

  test('settings.compile.slots caps the worker’s slots; reservedManual only from W ≥ 3', () => {
    const s = new Sim(8, { slots: 2 });
    expect(capacity(s.state, s.cfg)).toEqual({ W: 2, R: 0, Wbg: 1 });
    const t = new Sim(8);
    expect(capacity(t.state, t.cfg)).toEqual({ W: 8, R: 1, Wbg: 4 });
  });
});
