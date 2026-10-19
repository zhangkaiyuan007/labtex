// CompileServiceImpl (ARCH §6): runs the scheduler's commands against the world.
//
//   requests ──► scheduler.step ──► commands ──► start:       snapshot → cache key → cache lookup → worker
//      ▲                                        startFormat: preamble dump on the worker
//      │                                        abort:       cancel a job or a dump
//      └── dispatched / finished / … ◄──────── emitJob / emitBuild: SSE to the project audience
//
// Events are applied through a trampoline (#apply / #drain): a command that produces another event (a
// dispatch that hits the cache) queues that event's commands behind the ones still pending, so SSE
// events always leave in the order the state changed. The synchronous part of a dispatch — snapshot,
// key, cache lookup, `dispatched` — happens in the same tick as the command, so a manual request that
// arrives a moment later can attach to the job by its key (§6.4 RUNNING + request).
//
// A finished job is finalized here (buildstore.ts): logs parsed (buildlog.ts), the directory renamed,
// the `compiles` row written; then compile.build goes out, SyncTeX is prewarmed for open PDFs, failure
// cards are updated (episodes.ts), the scheduler learns `finished` (which may dispatch the next job and
// publish its cache hit right away, so it comes after the cards), the autotrigger hears about it
// (background full, memoize re-run) and old build directories are pruned. A cache hit (emitBuild) is
// published, prewarmed and shown to the failure cards the same way.

import {
  HttpError, type ArtifactName, type BuildView, type CodeLocation, type CompileAccepted, type CompileJobView, type CompileOutcome,
  type CompileQueueView, type CompileStateView, type Compiler, type PdfPosition, type ProjectRow, type RuntimeSettings,
  type ServerEvent, type ShellEscape, type Stage, type Trigger,
} from '@labtex/shared';
import {
  WORKER_PROTOCOL, type FormatRequest, type JobLimits, type JobRequest, type JobResult, type WorkerHealth,
} from '@labtex/shared/worker-protocol';
import { join } from 'node:path';
import type { CompileService, Deps, ProjectSnapshot, WorkerPort } from '../contracts.ts';
import { log } from '../log.ts';
import { AutoTrigger } from './autotrigger.ts';
import { buildLog } from './buildlog.ts';
import { BuildStore, newBuildId } from './buildstore.ts';
import { buildableSnapshot, cacheKey, type CacheKeyParams } from './cachekey.ts';
import { Episodes } from './episodes.ts';
import {
  initialState, jobView, queueView, step, type AbortReason, type CacheHits, type SchedulerCommand, type SchedulerConfig,
  type SchedulerEvent, type SchedulerState, type StepResult, type Then,
} from './scheduler.ts';
import { SynctexCache, type LoadedSynctex, type SynctexSource } from './synctex/cache.ts';
import { SynctexUnreadableError } from './synctex/read.ts';
import { ThreadPool } from './threads.ts';
import { WorkerError, WorkerMonitor, workerDownError } from './worker-client.ts';
import { regularFileSize } from './worker-files.ts';

/** How long shutdown() waits for aborted jobs to be finalized before the database closes. */
export const SHUTDOWN_WAIT_MS = 10_000;
/** How long purge() waits for the project's aborted job before deleting its directories. */
const PURGE_WAIT_MS = 10_000;

type StopReason = AbortReason | 'shutdown';

/** Everything a dispatched job needs until it is finalized. */
interface ActiveJob {
  projectId: number;
  buildId: string;
  key: string;
  stage: Stage;
  trigger: Trigger;
  project: ProjectRow;
  health: WorkerHealth;
  params: JobParams;
  snapshot: ProjectSnapshot;
  fileIds: Record<string, number>;
  request: JobRequest;
  controller: AbortController;
  stopReason: StopReason | null;
  /** Who asked, at dispatch (attaching requests are added to the scheduler's copy). */
  requestedBy: number[];
  queuedAt: number;
  startedAt: number;
  done: Promise<void>;
}

/** The per-job decisions of §6.3, §6.8, §6.11 and §6.16 for one project, stage and worker. */
export interface JobParams {
  compiler: Compiler;
  shellEscape: ShellEscape;
  includeOnly: string[] | null;
  memoize: boolean;
  formatPolicy: 'off' | 'use';
  timeoutMs: number;
  engineImpl: string;
  rcHash: string;
}

export interface CompileServiceOptions {
  now?: () => number;
  /** Health probe interval and failure threshold (tests). */
  monitor?: { intervalMs?: number; failuresDown?: number };
}

export class CompileServiceImpl implements CompileService {
  readonly store: BuildStore;
  readonly synctex: SynctexCache;
  readonly monitor: WorkerMonitor;
  readonly worker: WorkerPort;
  readonly #deps: Deps;
  readonly #now: () => number;
  readonly #threads = new ThreadPool();
  readonly #auto: AutoTrigger;
  readonly #episodes: Episodes;
  #state: SchedulerState = initialState();
  readonly #restored = new Set<number>();
  readonly #jobs = new Map<number, ActiveJob>();
  readonly #formats = new Map<number, AbortController>();
  readonly #mainPaths = new Map<number, string>();
  readonly #inflight = new Set<Promise<void>>();
  readonly #queue: SchedulerCommand[] = [];
  readonly #unsubscribe: Array<() => void> = [];
  #draining = false;
  #closed = false;

  constructor(deps: Deps, worker: WorkerPort, opts: CompileServiceOptions = {}) {
    this.#deps = deps;
    this.worker = worker;
    this.#now = opts.now ?? Date.now;
    this.store = new BuildStore(deps.db, deps.config.dataDir);
    this.store.init();
    this.synctex = new SynctexCache(this.#threads);

    this.#auto = new AutoTrigger({
      now: this.#now,
      settings: () => this.#deps.settings.get().compile,
      project: pid => {
        const p = this.#project(pid);
        return p ? { autoCompile: p.autoCompile, fastPass: p.fastPass, archived: p.archivedAt !== null } : null;
      },
      pdfViewers: pid => this.#pdfViewers(pid),
      workerUp: () => this.monitor.up && !this.#closed,
      requestAuto: (pid, userId, stage) => {
        this.#submit(pid, 'auto', stage, null, userId === null ? [] : [userId], false);
      },
      requestBackground: (pid, stage, requestedBy) => {
        this.#submit(pid, 'background', stage, null, requestedBy, false);
      },
      resultStale: pid => this.#resultStale(pid),
      emitState: (pid, state) => this.#publishState(pid, state),
    });

    this.#episodes = new Episodes({
      db: deps.db,
      now: this.#now,
      settings: () => this.#deps.settings.get().channels,
      topicIdOf: pid => this.#deps.projects.topicIdOf(pid),
      upsertSystem: (key, topicId, ev) => {
        this.#deps.channels.upsertSystem(key, topicId, ev);
      },
      lastEditorId: pid => this.#auto.state(pid).lastEditorId,
      build: id => this.store.byId(id),
    });
    this.#episodes.resume();

    this.monitor = new WorkerMonitor(worker, {
      ...opts.monitor,
      onChange: (up, health) => this.#onWorkerChange(up, health),
      onHealth: health => {
        if (this.#state.worker.up && this.#state.worker.slots !== health.slots) {
          this.#apply({ t: 'workerHealth', up: true, slots: health.slots });
        }
      },
    });

    this.#unsubscribe.push(
      deps.docs.onProjectChanged(ev => this.#auto.onProjectChanged(ev.projectId, ev.userId)),
      deps.presence.onChanged((pid, v) => this.#auto.onPdfViewers(pid, v.before, v.after)),
      deps.settings.onChange(() => {
        if (!this.#closed) this.#apply({ t: 'tick' });
      }),
    );
    this.monitor.start();
  }

  // ---------------------------------------------------------------------------------------------------
  // CompileService
  // ---------------------------------------------------------------------------------------------------

  request(r: { projectId: number; userId: number | null; trigger: 'manual' | 'auto'; mode?: 'chain' | 'fast' | 'full'; force?: boolean }): CompileAccepted {
    if (this.#closed) throw new HttpError('unavailable', '编译服务正在停止');
    const project = this.#project(r.projectId);
    if (!project) throw new HttpError('not_found', '论文不存在');
    const health = this.monitor.health;
    if (!health) throw workerDownError();

    let stage: Stage;
    let then: Then = null;
    if (r.trigger === 'manual') {
      const mode = r.mode ?? 'chain';
      if (mode === 'chain') [stage, then] = project.fastPass ? ['fast', 'full'] : ['full', null];
      else stage = mode;
    } else {
      stage = r.mode === 'fast' || r.mode === 'full' ? r.mode : project.fastPass ? 'fast' : 'full';
    }
    const requestedBy = r.userId === null ? [] : [r.userId];
    const force = r.force === true;
    if (r.trigger !== 'manual') {
      const accepted = this.#submit(r.projectId, r.trigger, stage, then, requestedBy, force);
      if (!accepted) throw workerDownError();
      return accepted;
    }

    // A manual request comes with its content's key: the cache answers it at once when the project has no
    // running job, it attaches to a running job of the same content, or it waits behind one of other
    // content and the cache is asked again when it is dispatched (§6.3, §6.4).
    const snapshot = this.#snapshot(r.projectId);
    if (!snapshot?.mainPath || !snapshot.files.some(f => f.path === snapshot.mainPath)) {
      throw new HttpError('conflict', '这篇论文还没有主文件，无法编译');
    }
    const keys = this.#keys(snapshot, project, health);
    this.#ensureRestored(r.projectId);
    const running = this.#state.projects.get(r.projectId)?.running;
    const key = (running?.stage ?? stage) === 'full' ? keys.full : keys.fast;
    const hits = force ? undefined : this.#hits(r.projectId, keys, 'manual');
    const res = this.#apply({ t: 'request', projectId: r.projectId, trigger: 'manual', stage, then, requestedBy, force, key, ...(hits ? { hits } : {}) });
    let accepted = res.accepted;
    if (!accepted) throw workerDownError();
    if (accepted.status === 'running' || accepted.status === 'attached') {
      // The step answered while the job was still dispatching; by now it has its buildId.
      const job = jobView(this.#state, r.projectId, this.#now(), this.#cfg());
      if (job?.state === 'running') accepted = { status: accepted.status, job };
    }
    // A build of this snapshot was shown from the cache (the whole request, or a chain's preview): compiled.
    if (res.commands.some(c => c.c === 'emitBuild')) this.#auto.onSnapshotTaken(r.projectId, snapshot.takenAt);
    if (accepted.status === 'cached') this.#afterCacheHit(r.projectId, accepted.build, then);
    return accepted;
  }

  stop(projectId: number, _userId: number): void {
    if (this.#closed) return;
    this.#apply({ t: 'stop', projectId });
  }

  status(projectId: number): { build: BuildView | null; job: CompileJobView | null; state: CompileStateView } {
    this.#ensureRestored(projectId);
    return {
      build: this.#state.projects.get(projectId)?.lastBuild ?? null,
      job: jobView(this.#state, projectId, this.#now(), this.#cfg()),
      state: this.#auto.state(projectId),
    };
  }

  async queueView(): Promise<CompileQueueView> {
    return queueView(this.#state, this.#now(), this.#cfg(), this.monitor.health);
  }

  async clearCache(projectId: number): Promise<void> {
    if (!this.monitor.up) throw workerDownError();
    try {
      await this.worker.dropProject(projectId);
    } catch (err) {
      log.warn('compile: clearing the worker cache failed', { projectId, err });
      throw workerDownError();
    }
  }

  artifactPath(projectId: number, buildId: string, name: ArtifactName): string | null {
    return this.store.artifactPath(projectId, buildId, name);
  }

  async synctexCode(projectId: number, buildId: string, q: { fileId: number; line: number; column?: number }): Promise<PdfPosition[]> {
    return (await this.#loadSynctex(projectId, buildId)).forward(q.fileId, q.line);
  }

  async synctexPdf(projectId: number, buildId: string, q: { page: number; h: number; v: number }): Promise<CodeLocation | null> {
    return (await this.#loadSynctex(projectId, buildId)).reverse(q.page, q.h, q.v);
  }

  async purge(projectId: number): Promise<void> {
    if (!this.#closed) this.#apply({ t: 'stop', projectId });
    const job = this.#jobs.get(projectId);
    if (job) await Promise.race([job.done, sleep(PURGE_WAIT_MS)]);
    for (const b of this.store.list(projectId, 1000)) this.synctex.delete(b.buildId);
    if (!this.#closed) this.#apply({ t: 'forget', projectId });
    this.#restored.delete(projectId);
    this.#mainPaths.delete(projectId);
    this.#auto.forget(projectId);
    this.#episodes.forget(projectId);
    await this.store.removeProject(projectId);
    if (this.monitor.up) {
      await this.worker.dropProject(projectId).catch(err => log.warn('compile: dropping a purged project on the worker failed', { projectId, err }));
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.monitor.stop();
    this.#auto.dispose();
    this.#episodes.dispose();
    for (const off of this.#unsubscribe.splice(0)) off();
    for (const job of this.#jobs.values()) this.#abortJob(job, 'shutdown');
    for (const c of this.#formats.values()) c.abort();
    if (this.#inflight.size) await Promise.race([Promise.allSettled([...this.#inflight]), sleep(SHUTDOWN_WAIT_MS)]);
    await this.#threads.close();
  }

  // ---------------------------------------------------------------------------------------------------
  // Extras (tests)
  // ---------------------------------------------------------------------------------------------------

  /** Resolves after the first worker health probe has answered (or failed). */
  whenWorkerProbed(): Promise<void> {
    return this.monitor.ready();
  }

  /** Resolves when every job and dump in flight has been finalized. */
  async idle(): Promise<void> {
    while (this.#inflight.size) await Promise.allSettled([...this.#inflight]);
  }

  /** The scheduler state (read-only view for tests). */
  get schedulerState(): SchedulerState {
    return this.#state;
  }

  // ---------------------------------------------------------------------------------------------------
  // Scheduler plumbing
  // ---------------------------------------------------------------------------------------------------

  #cfg(): SchedulerConfig {
    const c = this.#deps.settings.get().compile;
    return { slots: c.slots, reservedManualSlots: c.reservedManualSlots, agingMs: c.agingMs, fullMaxStaleMs: c.fullMaxStaleMs };
  }

  /** Seeds a project's last build and last good full from the database the first time it is touched. */
  #ensureRestored(projectId: number): void {
    if (this.#restored.has(projectId)) return;
    this.#restored.add(projectId);
    const ev: SchedulerEvent = {
      t: 'restore', projectId, lastBuild: this.store.lastBuild(projectId), lastFullOk: this.store.lastFullOk(projectId),
    };
    this.#state = step(this.#state, ev, this.#now(), this.#cfg()).state;
  }

  #apply(ev: SchedulerEvent): StepResult {
    if ('projectId' in ev) this.#ensureRestored(ev.projectId);
    const r = step(this.#state, ev, this.#now(), this.#cfg());
    this.#state = r.state;
    this.#queue.push(...r.commands);
    this.#drain();
    return r;
  }

  #drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#queue.length) {
        const cmd = this.#queue.shift()!;
        try {
          this.#execute(cmd);
        } catch (err) {
          log.error('compile: scheduler command failed', { cmd: cmd.c, projectId: 'projectId' in cmd ? cmd.projectId : null, err });
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  #execute(cmd: SchedulerCommand): void {
    switch (cmd.c) {
      case 'start':
        this.#dispatch(cmd);
        return;
      case 'startFormat':
        this.#startFormat(cmd.projectId, cmd.key);
        return;
      case 'abort':
        if (cmd.target === 'compile') {
          const job = this.#jobs.get(cmd.projectId);
          if (job) this.#abortJob(job, cmd.reason);
        } else {
          this.#formats.get(cmd.projectId)?.abort();
        }
        return;
      case 'emitJob':
        this.#publish({ type: 'compile.job', projectId: cmd.projectId, job: cmd.job }, cmd.projectId);
        return;
      case 'emitBuild':
        // A cache hit: published like a finished build, and a result for the failure card too (§6.13).
        this.#publish({ type: 'compile.build', projectId: cmd.projectId, build: cmd.build }, cmd.projectId);
        this.#prewarm(cmd.build, null);
        this.#episodes.onCacheHit(cmd.build, cmd.trigger, cmd.requestedBy);
        return;
    }
  }

  /** An internal request (auto, background); undefined while the worker is down (dropped, §6.5). */
  #submit(projectId: number, trigger: Trigger, stage: Stage, then: Then, requestedBy: number[], force: boolean): CompileAccepted | undefined {
    if (this.#closed || !this.#project(projectId)) return undefined;
    return this.#apply({ t: 'request', projectId, trigger, stage, then, requestedBy, force }).accepted;
  }

  #onWorkerChange(up: boolean, health: WorkerHealth | null): void {
    if (this.#closed) return;
    this.#apply({ t: 'workerHealth', up, slots: health?.slots ?? 0 });
    this.#deps.events.publish({ type: 'worker.status', status: up ? 'up' : 'down', engineImpl: health?.engineImpl ?? null }, { kind: 'all' });
    if (up) this.#auto.onWorkerUp();
    else this.#auto.onWorkerDown();
  }

  // ---------------------------------------------------------------------------------------------------
  // Dispatch and finalize
  // ---------------------------------------------------------------------------------------------------

  #dispatch(cmd: Extract<SchedulerCommand, { c: 'start' }>): void {
    const pid = cmd.projectId;
    const skip = (why: string) => {
      log.info('compile: nothing to dispatch', { projectId: pid, why });
      this.#apply({ t: 'dispatched', projectId: pid, result: { kind: 'skipped' } });
    };
    const project = this.#closed ? null : this.#project(pid);
    const health = this.monitor.health;
    if (!project || !health) return skip(this.#closed ? 'shutting down' : !project ? 'project gone' : 'worker down');
    const snapshot = this.#snapshot(pid);
    const mainPath = snapshot?.mainPath;
    if (!snapshot || !mainPath || !snapshot.files.some(f => f.path === mainPath)) return skip('no main file');

    const params = this.#params(project, health, cmd.stage);
    const keys = this.#keys(snapshot, project, health);
    const key = cmd.stage === 'full' ? keys.full : keys.fast;
    this.#mainPaths.set(pid, mainPath);
    this.#auto.onSnapshotTaken(pid, snapshot.takenAt);

    if (!cmd.force) {
      const hits = this.#hits(pid, keys, cmd.trigger);
      const hit = cmd.stage === 'full' ? hits.full : (hits.full ?? hits.fast);
      if (hit) {
        const then = this.#state.projects.get(pid)?.running?.then ?? cmd.then;
        this.#apply({ t: 'dispatched', projectId: pid, result: { kind: 'cacheHit', build: hit } });
        this.#afterCacheHit(pid, hit, then);
        return;
      }
    }

    const running = this.#state.projects.get(pid)?.running;
    const now = this.#now();
    let buildId = newBuildId(now);
    while (this.store.byId(buildId)) buildId = newBuildId(now);
    const fileIds = Object.fromEntries(snapshot.files.map(f => [f.path, f.fileId]));
    const s = this.#deps.settings.get().compile;
    const limits: JobLimits = {
      timeoutMs: params.timeoutMs, memoryMb: s.memoryMb, cpuPercent: s.cpuPercent, tasksMax: s.tasksMax,
      fsizeMb: s.fsizeMb, tmpMb: s.tmpMb, outputMaxMb: s.outputMaxMb,
    };
    const request: JobRequest = {
      protocol: WORKER_PROTOCOL, jobId: buildId, projectId: pid, stage: cmd.stage, compiler: params.compiler, mainPath,
      shellEscape: params.shellEscape, includeOnly: params.includeOnly, formatPolicy: params.formatPolicy, memoize: params.memoize,
      allowProjectLatexmkrc: s.allowProjectLatexmkrc,
      manifest: snapshot.files.map(f => ({ path: f.path, hash: f.hash, size: f.size })),
      outDir: this.store.outDirRel(pid, buildId), limits,
    };
    const job: ActiveJob = {
      projectId: pid, buildId, key, stage: cmd.stage, trigger: cmd.trigger, project, health, params, snapshot, fileIds, request,
      controller: new AbortController(), stopReason: null, requestedBy: [...(running?.requestedBy ?? cmd.requestedBy)],
      queuedAt: running?.enqueuedAt ?? now, startedAt: running?.startedAt ?? now,
      done: Promise.resolve(),
    };
    this.#jobs.set(pid, job);
    this.#apply({ t: 'dispatched', projectId: pid, result: { kind: 'started', buildId, key } });
    job.done = this.#track(this.#runJob(job));
  }

  async #runJob(job: ActiveJob): Promise<void> {
    let result: JobResult | null = null;
    let workerFailed = true;
    try {
      await this.store.ensureProjectDir(job.projectId);
      await this.#deps.docs.ensureBlobs(job.snapshot);
      if (job.controller.signal.aborted) {
        result = cancelledResult(job.buildId);                 // never sent: nothing to cancel on the worker
      } else {
        result = await this.worker.run(job.request, job.controller.signal);
      }
    } catch (err) {
      workerFailed = err instanceof WorkerError;
      if (workerFailed && (err as WorkerError).status === null) void this.monitor.probe();
      log.warn('compile: job failed to run', { projectId: job.projectId, buildId: job.buildId, err });
    }
    await this.#finish(job, result, workerFailed);
  }

  /**
   * `result` null: the job did not run — the worker could not be reached or answered with an HTTP error
   * (`workerFailed`), or core failed before sending it (writing the snapshot's blobs).
   */
  async #finish(job: ActiveJob, result: JobResult | null, workerFailed: boolean): Promise<void> {
    const pid = job.projectId;
    const run = this.#state.projects.get(pid)?.running;
    const mine = run?.buildId === job.buildId;
    const then: Then = mine ? run!.then : null;
    // A manual request that attached while the job ran made it a manual job (scheduler.ts `attach`).
    const trigger: Trigger = mine ? run!.trigger : job.trigger;
    const requestedBy = mine ? [...run!.requestedBy] : job.requestedBy;
    const finishedAt = this.#now();
    const { outcome, outcomeReason } = outcomeOf(result, job.stopReason, workerFailed);
    const dir = this.store.tmpDir(pid, job.buildId);
    const mainText = job.snapshot.files.find(f => f.path === job.request.mainPath)?.text ?? null;

    let view: BuildView;
    let formatMissing: { key: string } | null = null;
    try {
      const artifacts: JobResult['artifacts'] = [];
      for (const name of result?.artifacts ?? []) if ((await regularFileSize(join(dir, name))) !== null) artifacts.push(name);
      const hasPdf = result?.status === 'finished' && result.hasPdf && artifacts.includes('output.pdf');
      const logs = await buildLog({
        dir, artifacts, mainPath: job.request.mainPath, mainText, fileIds: job.fileIds, compiler: job.params.compiler,
        stage: job.stage, hasPdf, format: result ? { state: result.format.state, hint: result.format.hint } : null,
        medians: () => this.store.medianDurations(pid, job.stage),
      }, this.#threads);
      const errors = logs.parsed?.errors ?? 0;
      const first = logs.parsed?.entries.find(e => e.level === 'error');
      let finalOutcome: CompileOutcome = outcome;
      let finalReason = outcomeReason;
      if (result?.status === 'finished') {
        if (!hasPdf) {
          finalOutcome = 'failed';
          finalReason = result.reason;
        } else {
          finalOutcome = errors > 0 ? 'errors' : 'ok';
          finalReason = (result.memoize?.extracted ?? 0) > 0 ? 'memoize_externs' : null;
        }
      }
      if (result?.format.state === 'missing' && result.format.key && job.params.formatPolicy === 'use') {
        formatMissing = { key: result.format.key };
      }
      view = await this.store.finalize({
        view: {
          buildId: job.buildId, projectId: pid, stage: job.stage, trigger, requestedBy, outcome: finalOutcome,
          outcomeReason: finalReason, hasPdf, errors, warnings: logs.parsed?.warnings ?? 0, pageCount: hasPdf ? logs.pageCount : null,
          timeoutMs: job.params.timeoutMs, engineImpl: job.health.engineImpl, compiler: job.params.compiler, mainPath: job.request.mainPath,
          formatState: result?.format.state ?? 'disabled', memoize: job.params.memoize, coldStart: result?.coldStart ?? false,
          cacheKey: job.key, cacheHit: false, queuedMs: Math.max(0, job.startedAt - job.queuedAt),
          durationMs: Math.max(0, finishedAt - job.startedAt), finishedAt, snapshotAt: job.snapshot.takenAt,
          pdfSize: hasPdf ? await regularFileSize(join(dir, 'output.pdf')) : null, artifacts,
          firstError: first ? { path: first.path, fileId: first.fileId, line: first.line, message: first.message } : null,
        },
        log: logs.parsed, fileIds: job.fileIds, queuedAt: job.queuedAt, startedAt: job.startedAt,
        timings: result?.timings ?? {},
      });
    } catch (err) {
      log.error('compile: finalizing a build failed', { projectId: pid, buildId: job.buildId, err });
      view = {
        buildId: job.buildId, projectId: pid, stage: job.stage, trigger, requestedBy, outcome: 'internal',
        outcomeReason: 'finalize', hasPdf: false, errors: 0, warnings: 0, pageCount: null, timeoutMs: job.params.timeoutMs,
        engineImpl: job.health.engineImpl, compiler: job.params.compiler, mainPath: job.request.mainPath, formatState: 'disabled',
        memoize: job.params.memoize, coldStart: false, cacheKey: job.key, cacheHit: false,
        queuedMs: Math.max(0, job.startedAt - job.queuedAt), durationMs: Math.max(0, finishedAt - job.startedAt), finishedAt,
        snapshotAt: job.snapshot.takenAt, pdfSize: null, artifacts: [], firstError: null,
      };
    }

    if (this.#jobs.get(pid) === job) this.#jobs.delete(pid);
    const preempted = view.outcome === 'cancelled' && view.outcomeReason === 'preempted';
    if (!preempted) {
      this.#publish({ type: 'compile.build', projectId: pid, build: view }, pid);
      // Before the scheduler hears `finished`: that step may dispatch the project's next job at once, and a
      // cache hit published by that dispatch is the newer result, so the failure card must see this one first.
      this.#prewarm(view, job.fileIds);
      this.#episodes.onBuild(view);
    }
    this.#apply({ t: 'finished', projectId: pid, build: view, formatMissing: this.#closed ? null : formatMissing });
    if (preempted) return;

    if (!this.#closed) this.#auto.onBuildFinished(pid, view, { then }, result?.memoize?.extracted ?? 0);
    try {
      const pruned = await this.store.prune(pid, this.#deps.settings.get().compile.keepBuilds);
      for (const id of pruned) this.synctex.delete(id);
    } catch (err) {
      log.warn('compile: pruning old builds failed', { projectId: pid, err });
    }
  }

  #abortJob(job: ActiveJob, reason: StopReason): void {
    if (job.stopReason) return;
    job.stopReason = reason;
    job.controller.abort();
  }

  #startFormat(projectId: number, key: string): void {
    const project = this.#closed ? null : this.#project(projectId);
    const mainPath = this.#mainPaths.get(projectId);
    const compiler = project?.compiler;
    if (!project || !mainPath || !this.monitor.up || (compiler !== 'pdflatex' && compiler !== 'xelatex')) {
      this.#apply({ t: 'formatFinished', projectId });
      return;
    }
    const s = this.#deps.settings.get().compile;
    const req: FormatRequest = {
      protocol: WORKER_PROTOCOL, projectId, compiler, mainPath, key,
      limits: { timeoutMs: s.formatTimeoutMs, memoryMb: s.memoryMb, cpuPercent: s.cpuPercent, tasksMax: s.tasksMax,
                fsizeMb: s.fsizeMb, tmpMb: s.tmpMb, outputMaxMb: s.outputMaxMb },
    };
    const controller = new AbortController();
    this.#formats.set(projectId, controller);
    this.#track((async () => {
      try {
        const r = await this.worker.format(req, controller.signal);
        // A failed dump is never shown to users (§6.11 step 4).
        log.info('compile: preamble dump', { projectId, key, status: r.status, durationMs: r.durationMs });
      } catch (err) {
        log.info('compile: preamble dump did not run', { projectId, key, err });
      } finally {
        if (this.#formats.get(projectId) === controller) this.#formats.delete(projectId);
        this.#apply({ t: 'formatFinished', projectId });
      }
    })());
  }

  #track(p: Promise<void>): Promise<void> {
    const tracked = p.catch(err => log.error('compile: background task failed', { err })).finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
    return tracked;
  }

  // ---------------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------------

  /** The project, or null when it does not exist or is soft-deleted. */
  #project(projectId: number): ProjectRow | null {
    try {
      const p = this.#deps.projects.get(projectId);
      return p && p.deletedAt === null ? p : null;
    } catch (err) {
      log.warn('compile: project lookup failed', { projectId, err });
      return null;
    }
  }

  /** The project's files as a build sees them (buildableSnapshot: reserved paths out of the manifest and the key). */
  #snapshot(projectId: number): ProjectSnapshot | null {
    try {
      return buildableSnapshot(this.#deps.docs.getProjectSnapshot(projectId), this.#deps.settings.get().compile.allowProjectLatexmkrc);
    } catch (err) {
      log.warn('compile: taking the project snapshot failed', { projectId, err });
      return null;
    }
  }

  #pdfViewers(projectId: number): number {
    try {
      return this.#deps.presence.pdfViewerCount(projectId);
    } catch {
      return 0;
    }
  }

  #params(project: ProjectRow, health: WorkerHealth, stage: Stage): JobParams {
    return jobParams(project, health, stage, this.#deps.settings.get().compile);
  }

  /** The cache keys of the snapshot for a preview and for a full build (equal unless \includeonly is set). */
  #keys(snapshot: ProjectSnapshot, project: ProjectRow, health: WorkerHealth): { fast: string; full: string } {
    const key = (stage: Stage) => cacheKey(snapshot, keyParams(this.#params(project, health, stage), snapshot.mainPath ?? ''));
    const full = key('full');
    return { full, fast: project.includeOnly?.length ? key('fast') : full };
  }

  /** §6.3 lookups: the newest cacheable full build of the content, and the newest preview of the same preview key. */
  #hits(projectId: number, keys: { fast: string; full: string }, trigger: Trigger): CacheHits {
    const full = this.store.cacheHits(projectId, keys.full, trigger);
    if (keys.fast === keys.full) return full;
    return { full: full.full, fast: this.store.cacheHits(projectId, keys.fast, trigger).fast };
  }

  /** A cache hit is a result too: a preview hit outside a chain still gets its background full (§6.5). */
  #afterCacheHit(projectId: number, build: BuildView, then: Then): void {
    if (this.#closed || then === 'full' || build.stage !== 'fast') return;
    this.#auto.onBuildFinished(projectId, { ...build, coldStart: false, cacheHit: true }, { then: null }, 0);
  }

  #resultStale(projectId: number): boolean {
    const project = this.#project(projectId);
    const health = this.monitor.health;
    if (!project || !health) return false;
    this.#ensureRestored(projectId);
    const last = this.#state.projects.get(projectId)?.lastBuild;
    if (!last) return true;
    // The last build made a PDF that is no longer on disk (BuildStore.init forgot it): build again rather
    // than show a 404 under a ✓.
    if (last.hasPdf && !last.artifacts.includes('output.pdf')) return true;
    const snapshot = this.#snapshot(projectId);
    if (!snapshot?.mainPath) return false;
    const keys = this.#keys(snapshot, project, health);
    return last.cacheKey !== keys.full && last.cacheKey !== keys.fast;
  }

  /** Parses a new build's SyncTeX ahead of the first query when someone has the PDF open (§6.14). */
  #prewarm(build: BuildView, fileIds: Record<string, number> | null): void {
    if (this.#closed || !build.artifacts.includes('output.synctex.gz') || this.synctex.has(build.buildId)) return;
    if (this.#pdfViewers(build.projectId) <= 0) return;
    const gzPath = this.store.artifactPath(build.projectId, build.buildId, 'output.synctex.gz');
    if (!gzPath) return;
    this.#track((async () => {
      const src: SynctexSource = {
        gzPath, mainPath: build.mainPath, fileIds: fileIds ?? await this.store.fileIds(build.projectId, build.buildId),
      };
      await this.synctex.prewarm(build.buildId, src);
    })());
  }

  /**
   * The build's parsed SyncTeX (LRU or parsed now); 404 when the build is not this project's, has none, or
   * its file is refused (§6.7). The §6.12 rule 3 check comes before the LRU: the cache is keyed by buildId
   * alone, and the route only knows that the caller may compile the project in the URL.
   */
  async #loadSynctex(projectId: number, buildId: string): Promise<LoadedSynctex> {
    const gzPath = this.store.artifactPath(projectId, buildId, 'output.synctex.gz');
    if (!gzPath) throw new HttpError('not_found', '这次编译没有 SyncTeX 数据');
    try {
      return await this.synctex.get(buildId, () => this.#synctexSource(projectId, buildId, gzPath));
    } catch (err) {
      if (!(err instanceof SynctexUnreadableError)) throw err;
      log.warn('compile: unusable SyncTeX file', { projectId, buildId, err });
      throw new HttpError('not_found', '这次编译的 SyncTeX 数据无法使用');
    }
  }

  async #synctexSource(projectId: number, buildId: string, gzPath: string): Promise<SynctexSource> {
    const view = this.store.get(projectId, buildId);
    if (!view) throw new HttpError('not_found', '这次编译没有 SyncTeX 数据');
    return { gzPath, mainPath: view.mainPath, fileIds: await this.store.fileIds(projectId, buildId) };
  }

  #publishState(projectId: number, state: CompileStateView): void {
    this.#publish({ type: 'compile.state', projectId, state }, projectId);
  }

  #publish(ev: ServerEvent, projectId: number): void {
    try {
      this.#deps.events.publish(ev, { kind: 'project', projectId });
    } catch (err) {
      log.error('compile: publishing an event failed', { type: ev.type, projectId, err });
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------

/**
 * The job parameters of §6.8, §6.11 and §6.16:
 *   - shell escape 'full' needs settings.compile.allowFullShellEscape; without it the job runs 'restricted';
 *   - \includeonly applies to previews only;
 *   - memoize: project and site switches, and an engine that runs it (texlive; the fake engine simulates it);
 *   - the format cache (formatPolicy 'use') per §6.11;
 *   - the timeout: fastTimeoutMs for previews; the project's own compile_timeout_ms (capped at
 *     maxProjectTimeoutMs) or fullTimeoutMs for full builds.
 */
export function jobParams(project: ProjectRow, health: WorkerHealth, stage: Stage, s: RuntimeSettings['compile']): JobParams {
  const includeOnly = stage === 'fast' && project.includeOnly?.length ? [...project.includeOnly] : null;
  const compiler = project.compiler;
  const formatPolicy = project.formatCache && s.formatCache && s.formatCacheStages.includes(stage)
    && (compiler === 'pdflatex' || (compiler === 'xelatex' && s.formatXelatex))
    && (includeOnly === null || stage === 'full') ? 'use' : 'off';
  const timeoutMs = stage === 'fast'
    ? s.fastTimeoutMs
    : project.compileTimeoutMs !== null ? Math.min(project.compileTimeoutMs, s.maxProjectTimeoutMs) : s.fullTimeoutMs;
  return {
    compiler,
    shellEscape: project.shellEscape === 'full' && !s.allowFullShellEscape ? 'restricted' : project.shellEscape,
    includeOnly,
    memoize: project.memoize && s.memoize && (health.engine === 'texlive' || health.engine === 'fake'),
    formatPolicy,
    timeoutMs,
    engineImpl: health.engineImpl,
    rcHash: health.rcHash,
  };
}

export function keyParams(p: JobParams, mainPath: string): CacheKeyParams {
  return {
    engineImpl: p.engineImpl, rcHash: p.rcHash, compiler: p.compiler, mainPath, shellEscape: p.shellEscape,
    includeOnly: p.includeOnly, memoize: p.memoize,
  };
}

/** §6.6 result handling, before the log is parsed (finished builds are refined from the log). */
export function outcomeOf(result: JobResult | null, stopped: StopReason | null, workerFailed = true):
    { outcome: CompileOutcome; outcomeReason: string | null } {
  if (!result) {
    // No JobResult: a job we stopped ourselves is cancelled; otherwise the worker failed (§6.6 "HTTP 失败或
    // worker 不在线") or core did before sending it.
    if (stopped && stopped !== 'worker_down') return { outcome: 'cancelled', outcomeReason: stopped };
    return { outcome: 'internal', outcomeReason: workerFailed || stopped === 'worker_down' ? 'worker_down' : 'internal' };
  }
  switch (result.status) {
    case 'cancelled':
      if (stopped === 'worker_down') return { outcome: 'internal', outcomeReason: 'worker_down' };
      return { outcome: 'cancelled', outcomeReason: stopped };
    case 'timeout':
      return { outcome: 'timeout', outcomeReason: null };
    case 'error':
      return { outcome: 'internal', outcomeReason: result.reason ?? 'internal' };
    case 'finished':
      return { outcome: result.hasPdf ? 'ok' : 'failed', outcomeReason: result.reason };
  }
}

function cancelledResult(jobId: string): JobResult {
  return {
    protocol: WORKER_PROTOCOL, jobId, status: 'cancelled', reason: null, exitCode: null, hasPdf: false, artifacts: [], coldStart: false,
    memoize: null, format: { state: 'disabled', key: null, hint: null }, scan: { errors: 0, warnings: 0, passes: 0 },
    timings: { syncMs: 0, engineMs: 0, collectMs: 0, totalMs: 0, filesWritten: 0, cpuMs: null, memPeakMb: null }, stdoutTail: '', error: null,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

