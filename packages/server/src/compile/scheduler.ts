// The compile scheduler (ARCH §6.4): a pure state machine. `step(state, event, now, cfg)` returns the next
// state and the commands index.ts / service.ts must execute; it never does IO and never reads a clock, so
// every rule (S1–S21, §9.3) is tested by feeding events with explicit times.
//
// Per project there is at most one compile job running (`running`) and one waiting (`pending`, always the
// union of everything asked since, §6.4 merge table), plus an independent format-dump slot. Across projects
// `pump` hands out the worker's slots by (effective priority, enqueuedAt, projectId), keeps
// `reservedManualSlots` for manual jobs, caps background + format at half the slots, ages auto and
// background jobs by one priority level per `agingMs`, and lets a waiting manual job take a slot from a
// format dump or a young background full of another project.
//
// labtex additions to the §6.4 sketch (internal to WP4): request events carry the cache hits index.ts
// found for the request's key (`hits`, used only while the project has no running job) and a list
// `requestedBy`; `dispatched` may be `skipped` (nothing to compile: project gone or no main file);
// commands include `emitBuild` (publish a cache hit); `restore` seeds a project's last build after a
// restart; `forget` drops an idle project (purge); jobs being aborted keep their slot until `finished`
// arrives and are marked `aborting`; a manual chain's full waits behind a newer preview at most once, then
// runs as a full build that answers the waiting previews too (continueChain, `fullDeferred` / `fullFirst`).

import type { BuildView, CompileAccepted, CompileJobView, CompileQueueView, Stage, Trigger, WorkerHealth } from '@labtex/shared';

/** manual 0 > auto 1 > background 2 > format 3. */
export type Pri = 0 | 1 | 2 | 3;
/** 'full' = this is the first (fast) step of a manual chain; a manual·full follows when it succeeds. */
export type Then = 'full' | null;
export type AbortReason = 'user' | 'preempted' | 'worker_down';

export const PRIORITY: Readonly<Record<Trigger, Pri>> = { manual: 0, auto: 1, background: 2 };
/** est(p) when a project has no successful full build yet (§6.4). */
export const DEFAULT_FULL_ESTIMATE_MS = 20_000;

export interface SchedulerConfig {
  /** settings.compile.slots; 0 = use the worker's slots. */
  slots: number;
  reservedManualSlots: number;
  agingMs: number;
  fullMaxStaleMs: number;
}

export interface RunningJob {
  buildId: string | null;            // null while dispatching (snapshot, key and cache lookup not done yet)
  key: string | null;
  stage: Stage; priority: Pri; trigger: Trigger; then: Then;
  requestedBy: number[];             // sorted, unique
  enqueuedAt: number; startedAt: number; force: boolean;
  aborting: AbortReason | null;
  /** This fast step carries a chain full that already waited behind a newer preview once (see continueChain). */
  fullDeferred?: true;
}

export interface PendingJob {
  stage: Stage; priority: Pri; trigger: Trigger; then: Then;
  requestedBy: number[]; enqueuedAt: number; force: boolean;
  /** The chain full this job carries was deferred once already (continueChain); it is not deferred again. */
  fullDeferred?: true;
  /** Run as a full build, previews included (a full build of the newest content answers them too). */
  fullFirst?: true;
}

export interface FormatJob { key: string; startedAt: number; aborting: AbortReason | null }

export interface ProjectSlot {
  running: RunningJob | null;
  pending: PendingJob | null;
  format: FormatJob | null;          // runs beside `running` (hard-linked copy, §6.11), never in its place
  formatWanted: { key: string; since: number } | null;
  lastBuild: BuildView | null;
  lastFullOk: { finishedAt: number; durationMs: number } | null;   // last full with outcome ok | errors
}

export interface SchedulerState {
  projects: Map<number, ProjectSlot>;
  worker: { up: boolean; slots: number };
}

/** What the cache holds for a manual request's content; `request` ignores it while the project has a running job. */
export interface CacheHits {
  /** The newest cacheable fast build for the request's key (outcome rules of §6.3 already applied). */
  fast: BuildView | null;
  /** The newest cacheable full build for the key. */
  full: BuildView | null;
}

export type SchedulerEvent =
  | { t: 'restore'; projectId: number; lastBuild: BuildView | null; lastFullOk: ProjectSlot['lastFullOk'] }
  | { t: 'request'; projectId: number; trigger: Trigger; stage: Stage; then: Then; requestedBy: number[]; force: boolean;
      key?: string; hits?: CacheHits }
  | { t: 'dispatched'; projectId: number;
      result: { kind: 'cacheHit'; build: BuildView } | { kind: 'started'; buildId: string; key: string } | { kind: 'skipped' } }
  | { t: 'finished'; projectId: number; build: BuildView; formatMissing: { key: string } | null }
  | { t: 'formatFinished'; projectId: number }
  | { t: 'stop'; projectId: number }
  | { t: 'workerHealth'; slots: number; up: boolean }
  | { t: 'forget'; projectId: number }
  | { t: 'tick' };

export type SchedulerCommand =
  | { c: 'start'; projectId: number; stage: Stage; trigger: Trigger; then: Then; requestedBy: number[]; force: boolean }
  | { c: 'startFormat'; projectId: number; key: string }
  | { c: 'abort'; projectId: number; target: 'compile' | 'format'; reason: AbortReason }
  | { c: 'emitJob'; projectId: number; job: CompileJobView | null }
  /** A cache hit (cacheHit: true) to publish; `trigger` and `requestedBy` are those of the request it answered. */
  | { c: 'emitBuild'; projectId: number; build: BuildView; trigger: Trigger; requestedBy: number[] };

export interface StepResult {
  state: SchedulerState;
  commands: SchedulerCommand[];
  /** Set for `request` events (undefined when the worker is down: index.ts answers those itself). */
  accepted?: CompileAccepted;
}

export function initialState(): SchedulerState {
  return { projects: new Map(), worker: { up: false, slots: 0 } };
}

function emptySlot(): ProjectSlot {
  return { running: null, pending: null, format: null, formatWanted: null, lastBuild: null, lastFullOk: null };
}

// ---------------------------------------------------------------------------------------------------
// Requests: (stage, then) and the merge table
// ---------------------------------------------------------------------------------------------------

type Wants = { fast: boolean; full: boolean };

function wantsOf(stage: Stage, then: Then): Wants {
  return stage === 'fast' ? { fast: true, full: then === 'full' } : { fast: false, full: true };
}

function fromWants(w: Wants): { stage: Stage; then: Then } {
  if (w.fast && w.full) return { stage: 'fast', then: 'full' };
  return w.fast ? { stage: 'fast', then: null } : { stage: 'full', then: null };
}

const unionIds = (a: readonly number[], b: readonly number[]): number[] => [...new Set([...a, ...b])].sort((x, y) => x - y);

/**
 * merge(P, N), the §6.4 table: priority = min (the trigger follows it), wanted products = union,
 * requestedBy = union, enqueuedAt = earliest, force = or. Two exceptions: a new background request never
 * changes a non-background pending job, and a pending background job is replaced by any new non-background
 * request (requestedBy, enqueuedAt and force are still combined).
 */
export function merge(p: PendingJob | null, n: PendingJob): PendingJob {
  if (!p) return { ...n, requestedBy: unionIds([], n.requestedBy) };
  const combined = {
    requestedBy: unionIds(p.requestedBy, n.requestedBy),
    enqueuedAt: Math.min(p.enqueuedAt, n.enqueuedAt),
    force: p.force || n.force,
  };
  if (n.trigger === 'background' && p.trigger !== 'background') return { ...p, ...combined };
  if (p.trigger === 'background' && n.trigger !== 'background') return { ...n, ...combined };
  const top = n.priority < p.priority ? n : p;
  const a = wantsOf(p.stage, p.then);
  const b = wantsOf(n.stage, n.then);
  const w = { fast: a.fast || b.fast, full: a.full || b.full };
  // The anti-starvation marks of continueChain survive later merges: fullFirst turns the union into a full build.
  const fullFirst = (p.fullFirst || n.fullFirst) && w.full;
  const marks = { ...(p.fullDeferred || n.fullDeferred ? { fullDeferred: true as const } : {}), ...(fullFirst ? { fullFirst: true as const } : {}) };
  return { ...fromWants(fullFirst ? { fast: false, full: true } : w), priority: top.priority, trigger: top.trigger, ...combined, ...marks };
}

// ---------------------------------------------------------------------------------------------------
// Slots, aging, preemption
// ---------------------------------------------------------------------------------------------------

/** W, R and Wbg of §6.4. */
export function capacity(state: SchedulerState, cfg: SchedulerConfig): { W: number; R: number; Wbg: number } {
  const ws = state.worker.up ? state.worker.slots : 0;
  const W = cfg.slots > 0 ? Math.min(cfg.slots, ws) : ws;
  const R = W >= 3 ? cfg.reservedManualSlots : 0;
  return { W, R, Wbg: Math.max(1, Math.floor(W / 2)) };
}

/** Effective priority after aging: auto and background gain a level per agingMs waited; manual and format never change. */
export function effectivePriority(priority: Pri, enqueuedAt: number, now: number, agingMs: number): number {
  if (priority !== 1 && priority !== 2) return priority;
  return Math.max(0, priority - Math.floor((now - enqueuedAt) / Math.max(1, agingMs)));
}

function estimate(slot: ProjectSlot): number {
  return slot.lastFullOk?.durationMs ?? DEFAULT_FULL_ESTIMATE_MS;
}

/** May `by` (manual or auto) abort this running background full? Formats are handled in pump. */
export function preemptible(job: RunningJob, by: Trigger, slot: ProjectSlot, now: number, cfg: SchedulerConfig): boolean {
  if (job.trigger !== 'background' || job.aborting) return false;
  if (now - job.startedAt >= 0.5 * estimate(slot)) return false;          // more than half done: let it finish
  const staleFull = now - (slot.lastFullOk?.finishedAt ?? 0) > cfg.fullMaxStaleMs;
  if (by === 'auto' && staleFull) return false;                           // cross-refs have been ?? for too long
  return by === 'manual' || by === 'auto';
}

interface Candidate { projectId: number; kind: 'compile' | 'format'; priority: Pri; enqueuedAt: number; eff: number }

function candidates(state: SchedulerState, now: number, cfg: SchedulerConfig): Candidate[] {
  const out: Candidate[] = [];
  for (const [projectId, s] of state.projects) {
    if (s.pending && !s.running) {
      out.push({ projectId, kind: 'compile', priority: s.pending.priority, enqueuedAt: s.pending.enqueuedAt,
                 eff: effectivePriority(s.pending.priority, s.pending.enqueuedAt, now, cfg.agingMs) });
    }
    if (s.formatWanted && !s.format) {
      out.push({ projectId, kind: 'format', priority: 3, enqueuedAt: s.formatWanted.since, eff: 3 });
    }
  }
  return out.sort((a, b) => a.eff - b.eff || a.enqueuedAt - b.enqueuedAt || a.projectId - b.projectId
    || (a.kind === b.kind ? 0 : a.kind === 'compile' ? -1 : 1));
}

// ---------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------

function runningView(projectId: number, r: RunningJob): CompileJobView {
  return { projectId, state: 'running', stage: r.stage, trigger: r.trigger, then: r.then, requestedBy: [...r.requestedBy],
           queuedAt: r.enqueuedAt, startedAt: r.startedAt, queuePosition: null, buildId: r.buildId };
}

/** 1-based position of a project's pending job among all pending compile jobs, in pump order. */
function queuePosition(state: SchedulerState, projectId: number, now: number, cfg: SchedulerConfig): number | null {
  const queued = candidates(state, now, cfg).filter(c => c.kind === 'compile');
  const i = queued.findIndex(c => c.projectId === projectId);
  return i < 0 ? null : i + 1;
}

function pendingView(state: SchedulerState, projectId: number, p: PendingJob, now: number, cfg: SchedulerConfig): CompileJobView {
  return { projectId, state: 'queued', stage: p.stage, trigger: p.trigger, then: p.then, requestedBy: [...p.requestedBy],
           queuedAt: p.enqueuedAt, startedAt: null,
           // A pending job behind its own project's running one is not a pump candidate yet: it comes next.
           queuePosition: queuePosition(state, projectId, now, cfg) ?? 1, buildId: null };
}

/** What `compile.job` shows for a project: the running job, else the pending one, else null (idle). */
export function jobView(state: SchedulerState, projectId: number, now: number, cfg: SchedulerConfig): CompileJobView | null {
  const s = state.projects.get(projectId);
  if (!s) return null;
  if (s.running) return runningView(projectId, s.running);
  if (s.pending) return pendingView(state, projectId, s.pending, now, cfg);
  return null;
}

export function queueView(state: SchedulerState, now: number, cfg: SchedulerConfig, worker: WorkerHealth | null): CompileQueueView {
  const { W, R } = capacity(state, cfg);
  const running: CompileJobView[] = [];
  const queued: CompileJobView[] = [];
  const formatRunning: number[] = [];
  for (const [projectId, s] of state.projects) {
    if (s.running) running.push(runningView(projectId, s.running));
    if (s.pending) queued.push(pendingView(state, projectId, s.pending, now, cfg));
    if (s.format) formatRunning.push(projectId);
  }
  running.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.projectId - b.projectId);
  queued.sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0) || a.projectId - b.projectId);
  return { worker, slots: W, reservedManual: R, running, queued, formatRunning: formatRunning.sort((a, b) => a - b) };
}

// ---------------------------------------------------------------------------------------------------
// step
// ---------------------------------------------------------------------------------------------------

class Stepper {
  readonly commands: SchedulerCommand[] = [];
  readonly touched = new Set<number>();
  accepted: CompileAccepted | undefined;
  readonly s: SchedulerState;
  readonly now: number;
  readonly cfg: SchedulerConfig;

  constructor(s: SchedulerState, now: number, cfg: SchedulerConfig) {
    this.s = s;
    this.now = now;
    this.cfg = cfg;
  }

  slot(projectId: number): ProjectSlot {
    let p = this.s.projects.get(projectId);
    if (!p) this.s.projects.set(projectId, (p = emptySlot()));
    return p;
  }

  touch(projectId: number): void {
    this.touched.add(projectId);
  }

  abortCompile(projectId: number, slot: ProjectSlot, reason: AbortReason): void {
    if (!slot.running || slot.running.aborting) return;
    slot.running.aborting = reason;
    slot.running.then = null;                     // an aborted chain never continues
    this.commands.push({ c: 'abort', projectId, target: 'compile', reason });
  }

  abortFormat(projectId: number, slot: ProjectSlot, reason: AbortReason): void {
    if (!slot.format || slot.format.aborting) return;
    slot.format.aborting = reason;
    this.commands.push({ c: 'abort', projectId, target: 'format', reason });
  }

  /**
   * A manual request joins the running job of its content (§6.4 RUNNING + request). The job becomes a manual
   * one, as a merge would make it (priority = min, the trigger follows it): a background full someone is now
   * waiting for can no longer be preempted (§6.4 "manual 永远不可抢占"), and its build counts as a manual
   * compile (§6.13 posts the failure card at once).
   */
  attach(projectId: number, run: RunningJob, requestedBy: readonly number[]): void {
    run.requestedBy = unionIds(run.requestedBy, requestedBy);
    run.priority = 0;
    run.trigger = 'manual';
    this.touch(projectId);
  }

  /**
   * The chain continues with manual·full after a successful first step (§6.4 `finished`).
   *
   * When a newer request already waits for a preview, the merge would run that preview first and carry the full
   * along again — under steady load (several people pressing compile) the full then never ran, and nobody got
   * bibliography or cross-references. So a chain full is deferred behind a newer preview at most once: the
   * second time (`fullDeferred`), or at once when the last good full is older than fullMaxStaleMs, the pending job
   * becomes a full build (`fullFirst`), which also answers the waiting previews with the newest content.
   */
  continueChain(slot: ProjectSlot, r: RunningJob): void {
    const full: PendingJob = {
      stage: 'full', then: null, priority: 0, trigger: 'manual', requestedBy: r.requestedBy, enqueuedAt: r.enqueuedAt, force: r.force,
    };
    const p = slot.pending;
    if (p && wantsOf(p.stage, p.then).fast) {
      const stale = this.now - (slot.lastFullOk?.finishedAt ?? -Infinity) > this.cfg.fullMaxStaleMs;
      if (r.fullDeferred || stale) full.fullFirst = true;
      else full.fullDeferred = true;
    }
    slot.pending = merge(p, full);
  }

  noteBuild(slot: ProjectSlot, build: BuildView): void {
    if (build.outcome === 'cancelled' && build.outcomeReason === 'preempted') return;   // not a result anyone asked for
    slot.lastBuild = build;
    if (build.stage === 'full' && (build.outcome === 'ok' || build.outcome === 'errors')
        && build.finishedAt >= (slot.lastFullOk?.finishedAt ?? -Infinity)) {
      slot.lastFullOk = { finishedAt: build.finishedAt, durationMs: build.durationMs };
    }
  }

  request(ev: Extract<SchedulerEvent, { t: 'request' }>): void {
    if (!this.s.worker.up) return;                // index.ts answers 503 (manual) or drops it (auto, background)
    const slot = this.slot(ev.projectId);
    let r: PendingJob = {
      stage: ev.stage, then: ev.then, priority: PRIORITY[ev.trigger], trigger: ev.trigger,
      requestedBy: unionIds([], ev.requestedBy), enqueuedAt: this.now, force: ev.force,
    };

    // §6.3 cache hit for the request's content (manual requests come with their key and hits), only while
    // nothing of this project is running (§6.4 IDLE row; a project that only waits for a slot is answered
    // too, since its pending job snapshots at dispatch and so is never older). A running job may be
    // compiling older content: answered now, the hit would be overtaken by that job's result, which would
    // become lastBuild and reopen the failure period. The request is merged instead, and the dispatch-time
    // lookup (`dispatched(cacheHit)`) publishes the hit after the running build.
    if (!ev.force && ev.hits && !slot.running) {
      const w = wantsOf(r.stage, r.then);
      const hit = w.full ? ev.hits.full : (ev.hits.full ?? ev.hits.fast);
      const answered = { trigger: r.trigger, requestedBy: r.requestedBy };
      if (hit) {
        this.accepted = { status: 'cached', build: { ...hit, cacheHit: true } };
        this.commands.push({ c: 'emitBuild', projectId: ev.projectId, build: { ...hit, cacheHit: true }, ...answered });
        this.noteBuild(slot, hit);
        return;
      }
      if (w.fast && w.full && ev.hits.fast) {
        // A chain whose preview is already built: show it now, then only the full build is left.
        this.commands.push({ c: 'emitBuild', projectId: ev.projectId, build: { ...ev.hits.fast, cacheHit: true }, ...answered });
        this.noteBuild(slot, ev.hits.fast);
        r = { ...r, stage: 'full', then: null };
      }
    }

    const run = slot.running;
    if (run && !run.aborting) {
      const sameKey = ev.key !== undefined && run.key !== null && run.key === ev.key;
      const w = wantsOf(r.stage, r.then);
      const covers = !w.full || run.stage === 'full';
      const extendsChain = w.fast && w.full && run.stage === 'fast';
      if (r.trigger === 'manual' && sameKey && (covers || extendsChain)) {
        this.attach(ev.projectId, run, r.requestedBy);
        if (!covers) run.then = 'full';
        this.accepted = { status: 'attached', job: runningView(ev.projectId, run) };
        this.pump();                              // a background job turned manual frees a place under Wbg
        return;
      }
      if ((r.trigger === 'manual' || r.trigger === 'auto') && preemptible(run, r.trigger, slot, this.now, this.cfg)) {
        this.abortCompile(ev.projectId, slot, 'preempted');
      }
    }
    const hadRunning = slot.running !== null;
    slot.pending = merge(slot.pending, r);
    this.touch(ev.projectId);
    this.pump();
    if (!hadRunning && slot.running && !slot.pending) {
      this.accepted = { status: 'running', job: runningView(ev.projectId, slot.running) };
    } else if (slot.pending) {
      this.accepted = { status: 'queued', job: pendingView(this.s, ev.projectId, slot.pending, this.now, this.cfg) };
    } else if (slot.running) {
      this.accepted = { status: 'running', job: runningView(ev.projectId, slot.running) };
    }
  }

  dispatched(ev: Extract<SchedulerEvent, { t: 'dispatched' }>): void {
    const slot = this.s.projects.get(ev.projectId);
    const run = slot?.running;
    if (!slot || !run || run.buildId !== null) return;
    this.touch(ev.projectId);
    const res = ev.result;
    if (res.kind === 'started') {
      run.buildId = res.buildId;
      run.key = res.key;
      return;
    }
    slot.running = null;
    if (res.kind === 'cacheHit') {
      this.commands.push({ c: 'emitBuild', projectId: ev.projectId, build: { ...res.build, cacheHit: true },
                           trigger: run.trigger, requestedBy: [...run.requestedBy] });
      this.noteBuild(slot, res.build);
      if (run.then === 'full' && res.build.stage !== 'full' && !run.aborting) this.continueChain(slot, run);
    }
  }

  finished(ev: Extract<SchedulerEvent, { t: 'finished' }>): void {
    const slot = this.s.projects.get(ev.projectId);
    if (!slot) return;
    const run = slot.running;
    this.touch(ev.projectId);
    this.noteBuild(slot, ev.build);
    if (ev.formatMissing && slot.format?.key !== ev.formatMissing.key && this.s.worker.up) {
      slot.formatWanted = { key: ev.formatMissing.key, since: this.now };
    }
    if (run && run.then === 'full' && (ev.build.outcome === 'ok' || ev.build.outcome === 'errors')) {
      this.continueChain(slot, run);
    }
    slot.running = null;
  }

  stop(projectId: number): void {
    const slot = this.s.projects.get(projectId);
    if (!slot) return;
    this.touch(projectId);
    this.abortCompile(projectId, slot, 'user');
    this.abortFormat(projectId, slot, 'user');
    slot.pending = null;
    slot.formatWanted = null;
  }

  workerHealth(up: boolean, slots: number): void {
    this.s.worker = { up, slots: up ? slots : 0 };
    if (up) return;
    for (const [projectId, slot] of this.s.projects) {
      this.abortCompile(projectId, slot, 'worker_down');
      this.abortFormat(projectId, slot, 'worker_down');
      if (slot.pending) this.touch(projectId);
      slot.pending = null;
      slot.formatWanted = null;
    }
  }

  /** Starts what fits (§6.4 pump), then lets a waiting manual job take a slot from a format or a young background full. */
  pump(): void {
    if (!this.s.worker.up) return;
    const { W, R, Wbg } = capacity(this.s, this.cfg);
    let used = 0;
    let bgUsed = 0;
    let dumps = 0;
    for (const slot of this.s.projects.values()) {
      if (slot.running) {
        used++;
        if (slot.running.trigger === 'background') bgUsed++;
      }
      if (slot.format) {
        used++;
        bgUsed++;
        dumps++;
      }
    }
    while (used < W) {
      const c = candidates(this.s, this.now, this.cfg).find(x =>
        (x.priority === 0 || used < W - R)
        && (x.priority <= 1 || bgUsed < Wbg)
        && (x.kind !== 'format' || dumps === 0));
      if (!c) break;
      const slot = this.s.projects.get(c.projectId)!;
      if (c.kind === 'format') {
        slot.format = { key: slot.formatWanted!.key, startedAt: this.now, aborting: null };
        slot.formatWanted = null;
        dumps++;
        bgUsed++;
        this.commands.push({ c: 'startFormat', projectId: c.projectId, key: slot.format.key });
      } else {
        const p = slot.pending!;
        slot.running = { buildId: null, key: null, stage: p.stage, priority: p.priority, trigger: p.trigger, then: p.then,
                         requestedBy: p.requestedBy, enqueuedAt: p.enqueuedAt, startedAt: this.now, force: p.force, aborting: null,
                         ...(p.fullDeferred && p.then === 'full' ? { fullDeferred: true as const } : {}) };
        slot.pending = null;
        if (p.trigger === 'background') bgUsed++;
        this.touch(c.projectId);
        this.commands.push({ c: 'start', projectId: c.projectId, stage: p.stage, trigger: p.trigger, then: p.then,
                             requestedBy: [...p.requestedBy], force: p.force });
      }
      used++;
    }
    if (used >= W && W > 0) this.preemptForManual();
  }

  preemptForManual(): void {
    const waiting = candidates(this.s, this.now, this.cfg).filter(c => c.kind === 'compile' && c.priority === 0).length;
    if (waiting === 0) return;
    let freeing = 0;
    for (const slot of this.s.projects.values()) {
      if (slot.running?.aborting) freeing++;
      if (slot.format?.aborting) freeing++;
    }
    if (freeing >= waiting) return;                // slots are already on their way back
    for (const [projectId, slot] of this.s.projects) {
      if (slot.format && !slot.format.aborting) {
        this.abortFormat(projectId, slot, 'preempted');   // dropped; the next build reports `missing` again
        return;
      }
    }
    let victim: { projectId: number; slot: ProjectSlot; elapsed: number } | null = null;
    for (const [projectId, slot] of this.s.projects) {
      const r = slot.running;
      if (!r || !preemptible(r, 'manual', slot, this.now, this.cfg)) continue;
      const elapsed = this.now - r.startedAt;
      if (!victim || elapsed < victim.elapsed) victim = { projectId, slot, elapsed };
    }
    if (!victim) return;
    const r = victim.slot.running!;
    this.abortCompile(victim.projectId, victim.slot, 'preempted');
    // Its project gets the background full back, at its old place in the queue.
    victim.slot.pending = merge(victim.slot.pending, {
      stage: r.stage, then: null, priority: 2, trigger: 'background', requestedBy: r.requestedBy, enqueuedAt: r.enqueuedAt, force: r.force,
    });
    this.touch(victim.projectId);
  }

  finish(): StepResult {
    for (const projectId of [...this.touched].sort((a, b) => a - b)) {
      this.commands.push({ c: 'emitJob', projectId, job: jobView(this.s, projectId, this.now, this.cfg) });
    }
    return { state: this.s, commands: this.commands, ...(this.accepted ? { accepted: this.accepted } : {}) };
  }
}

/** One transition. `state` is not modified. */
export function step(state: SchedulerState, event: SchedulerEvent, now: number, cfg: SchedulerConfig): StepResult {
  const st = new Stepper(structuredClone(state), now, cfg);
  switch (event.t) {
    case 'restore': {
      const slot = st.slot(event.projectId);
      if (event.lastBuild) st.noteBuild(slot, event.lastBuild);
      if (event.lastFullOk && event.lastFullOk.finishedAt >= (slot.lastFullOk?.finishedAt ?? -Infinity)) slot.lastFullOk = event.lastFullOk;
      return { state: st.s, commands: [] };
    }
    case 'request':
      st.request(event);
      break;
    case 'dispatched':
      st.dispatched(event);
      st.pump();
      break;
    case 'finished':
      st.finished(event);
      st.pump();
      break;
    case 'formatFinished': {
      const slot = st.s.projects.get(event.projectId);
      if (slot) slot.format = null;
      st.pump();
      break;
    }
    case 'stop':
      st.stop(event.projectId);
      st.pump();
      break;
    case 'workerHealth':
      st.workerHealth(event.up, event.slots);
      st.pump();
      break;
    case 'forget': {
      const slot = st.s.projects.get(event.projectId);
      if (slot && !slot.running && !slot.format) st.s.projects.delete(event.projectId);
      return { state: st.s, commands: [] };
    }
    case 'tick':
      st.pump();
      break;
  }
  return st.finish();
}
