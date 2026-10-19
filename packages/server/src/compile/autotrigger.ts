// Automatic compiles (ARCH §6.5). The timers live on the server, one set per project however many people
// type in it: an auto compile fires `autoIdleMs` after the last change, or at the latest `autoMaxWaitMs`
// after the first change of a burst (Overleaf's front-end values 2500 / 5000), and only while someone has
// the PDF open (settings.compile.requirePdfViewerForAuto). A successful preview schedules a background
// full build after `fullAfterIdleMs` without changes (at once on a cold work directory). The project's
// CompileStateView — "有改动未编译", "2.5 s 后自动编译" — is published from here as compile.state.
//
// All decisions read the settings and the project at the moment they are taken, so admin changes apply to
// the next change. Timers are unref'd (they never keep the process alive) and their callbacks never throw.

import type { BuildView, CompileStateView, RuntimeSettings, Stage } from '@labtex/shared';
import { log } from '../log.ts';

/** Minimum interval between two compile.state events of one project (at most 2 per second, §6.5). */
export const STATE_EMIT_INTERVAL_MS = 500;

export interface AutoTriggerHost {
  now(): number;
  settings(): RuntimeSettings['compile'];
  /** null when the project does not exist (any more). */
  project(projectId: number): { autoCompile: boolean; fastPass: boolean; archived: boolean } | null;
  pdfViewers(projectId: number): number;
  workerUp(): boolean;
  /** compile.request({ trigger: 'auto', userId, mode: stage }); dropped silently while the worker is down. */
  requestAuto(projectId: number, userId: number | null, stage: Stage): void;
  /** An internal background request (§6.4 priority 2). */
  requestBackground(projectId: number, stage: Stage, requestedBy: number[]): void;
  /** Whether the project's current content differs from its last build (key ≠ lastBuild.cacheKey). */
  resultStale(projectId: number): boolean;
  emitState(projectId: number, state: CompileStateView): void;
}

interface ProjectAuto {
  lastChangeAt: number | null;
  lastEditorId: number | null;
  dirty: boolean;
  dirtySince: number | null;
  firstDirtyAt: number | null;
  autoAt: number | null;
  idle: ReturnType<typeof setTimeout> | null;
  full: ReturnType<typeof setTimeout> | null;
  emitted: CompileStateView | null;
  lastEmitAt: number | null;
  emitTimer: ReturnType<typeof setTimeout> | null;
}

const sameState = (a: CompileStateView | null, b: CompileStateView) =>
  a !== null && a.dirty === b.dirty && a.dirtySince === b.dirtySince && a.autoAt === b.autoAt && a.lastEditorId === b.lastEditorId;

export class AutoTrigger {
  readonly #host: AutoTriggerHost;
  readonly #projects = new Map<number, ProjectAuto>();
  #disposed = false;

  constructor(host: AutoTriggerHost) {
    this.#host = host;
  }

  /** The project's CompileStateView right now. */
  state(projectId: number): CompileStateView {
    const s = this.#projects.get(projectId);
    if (!s) return { dirty: false, dirtySince: null, autoAt: null, lastEditorId: null };
    return { dirty: s.dirty, dirtySince: s.dirtySince, autoAt: s.autoAt, lastEditorId: s.lastEditorId };
  }

  /** Text of a file or the file tree changed (DocService.onProjectChanged). */
  onProjectChanged(projectId: number, userId: number | null): void {
    if (this.#disposed) return;
    const s = this.#get(projectId);
    const now = this.#host.now();
    s.lastChangeAt = now;
    s.lastEditorId = userId ?? s.lastEditorId;
    if (!s.dirty) {
      s.dirty = true;
      s.dirtySince = now;
    }
    this.#clear(s, 'full');                       // new changes: the scheduled background full is out of date
    if (!this.#canAuto(projectId)) {
      this.#disarm(s);
      this.#emit(projectId);
      return;
    }
    const c = this.#host.settings();
    s.firstDirtyAt ??= now;
    s.autoAt = Math.min(now + c.autoIdleMs, s.firstDirtyAt + c.autoMaxWaitMs);
    if (now - s.firstDirtyAt >= c.autoMaxWaitMs) {
      this.#fire(projectId);
      return;
    }
    this.#clear(s, 'idle');
    s.idle = this.#timer(() => this.#fire(projectId), s.autoAt - now);
    this.#emit(projectId);
  }

  /** index.ts took a snapshot for a dispatch or a cache hit (§6.5): changes up to `snapshotAt` are compiled. */
  onSnapshotTaken(projectId: number, snapshotAt: number): void {
    if (this.#disposed) return;
    const s = this.#get(projectId);
    if (s.lastChangeAt === null || s.lastChangeAt <= snapshotAt) {
      s.dirty = false;
      s.dirtySince = null;
    }
    this.#emit(projectId);
  }

  /** PresenceService.onChanged: someone opened (or everyone closed) the PDF. */
  onPdfViewers(projectId: number, before: number, after: number): void {
    if (this.#disposed) return;
    if (after === 0) {
      const s = this.#projects.get(projectId);
      if (s && this.#host.settings().requirePdfViewerForAuto) {
        this.#disarm(s);
        this.#emit(projectId);
      }
      return;
    }
    if (before !== 0) return;
    const s = this.#get(projectId);
    if (!this.#canAuto(projectId)) return;
    if (s.dirty || this.#host.resultStale(projectId)) this.#fire(projectId);   // someone just opened an outdated PDF
  }

  /** The worker came back: catch up on the auto compiles that were dropped meanwhile. */
  onWorkerUp(): void {
    if (this.#disposed) return;
    for (const [projectId, s] of this.#projects) {
      if (s.dirty && this.#host.pdfViewers(projectId) >= 1 && this.#canAuto(projectId)) this.#fire(projectId);
    }
  }

  /** The worker went away: nothing is going to compile automatically until it is back. */
  onWorkerDown(): void {
    if (this.#disposed) return;
    for (const [projectId, s] of this.#projects) {
      this.#disarm(s);
      this.#clear(s, 'full');
      this.#emit(projectId);
    }
  }

  /** A build finished (§6.5 onBuildFinished); `then` is the finished job's chain marker. */
  onBuildFinished(projectId: number, build: BuildView, job: { then: 'full' | null }, memoizeExtracted: number): void {
    if (this.#disposed || job.then === 'full') return;   // a manual chain continues with its own manual·full (§6.4)
    const s = this.#get(projectId);
    const good = build.outcome === 'ok' || build.outcome === 'errors';
    if (build.stage === 'fast' && good) {
      this.#clear(s, 'full');
      if (build.coldStart) {
        // A cold work directory: the preview's cross references are certainly ??, fill them in now.
        this.#host.requestBackground(projectId, 'full', build.requestedBy);
      } else {
        s.full = this.#timer(() => {
          s.full = null;
          this.#host.requestBackground(projectId, 'full', build.requestedBy);
        }, this.#host.settings().fullAfterIdleMs);
      }
    }
    if (build.memoize && memoizeExtracted > 0) {
      // This PDF ends with memoize's extern pages; the next run uses the extracted externs instead (§6.7).
      this.#host.requestBackground(projectId, build.stage, build.requestedBy);
    }
  }

  /** The project is gone (purge). */
  forget(projectId: number): void {
    const s = this.#projects.get(projectId);
    if (!s) return;
    this.#clear(s, 'idle');
    this.#clear(s, 'full');
    this.#clear(s, 'emitTimer');
    this.#projects.delete(projectId);
  }

  dispose(): void {
    this.#disposed = true;
    for (const id of [...this.#projects.keys()]) this.forget(id);
  }

  #fire(projectId: number): void {
    const s = this.#get(projectId);
    this.#disarm(s);
    const project = this.#host.project(projectId);
    if (project && this.#canAuto(projectId)) {
      this.#host.requestAuto(projectId, s.lastEditorId, project.fastPass ? 'fast' : 'full');
    }
    this.#emit(projectId);
  }

  #canAuto(projectId: number): boolean {
    const p = this.#host.project(projectId);
    if (!p || !p.autoCompile || p.archived || !this.#host.workerUp()) return false;
    return !this.#host.settings().requirePdfViewerForAuto || this.#host.pdfViewers(projectId) > 0;
  }

  /** No auto compile is coming: drop the idle timer and the countdown. */
  #disarm(s: ProjectAuto): void {
    this.#clear(s, 'idle');
    s.firstDirtyAt = null;
    s.autoAt = null;
  }

  /** compile.state, only when something changed and at most every STATE_EMIT_INTERVAL_MS (trailing edge). */
  #emit(projectId: number): void {
    const s = this.#projects.get(projectId);
    if (!s || this.#disposed) return;
    const view = this.state(projectId);
    if (sameState(s.emitted, view)) return;
    const now = this.#host.now();
    const wait = s.lastEmitAt === null ? 0 : s.lastEmitAt + STATE_EMIT_INTERVAL_MS - now;
    if (wait > 0) {
      s.emitTimer ??= this.#timer(() => {
        s.emitTimer = null;
        this.#emit(projectId);
      }, wait);
      return;
    }
    this.#clear(s, 'emitTimer');
    s.emitted = view;
    s.lastEmitAt = now;
    this.#host.emitState(projectId, view);
  }

  #get(projectId: number): ProjectAuto {
    let s = this.#projects.get(projectId);
    if (!s) {
      s = { lastChangeAt: null, lastEditorId: null, dirty: false, dirtySince: null, firstDirtyAt: null, autoAt: null,
            idle: null, full: null, emitted: null, lastEmitAt: null, emitTimer: null };
      this.#projects.set(projectId, s);
    }
    return s;
  }

  #clear(s: ProjectAuto, which: 'idle' | 'full' | 'emitTimer'): void {
    const t = s[which];
    if (t !== null) clearTimeout(t);
    s[which] = null;
  }

  #timer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      if (this.#disposed) return;
      try {
        fn();
      } catch (err) {
        log.error('compile autotrigger: timer callback failed', { err });
      }
    }, Math.max(0, ms));
    t.unref?.();
    return t;
  }
}
