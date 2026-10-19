// Compile failure cards (ARCH §6.13; buzz-zulip research §5.4: failures loud, successes quiet).
//
// A failure period of a paper starts with the first failing build that counts — outcome errors | failed,
// and the build is a full one or a manual one (a preview failing while someone types is not news) — and
// ends with the next full build that succeeds (outcome ok). Each period has at most one card in the
// paper topic, systemKey `compile_failed:<projectId>:<since>`, posted and updated in place through
// ChannelService.upsertSystem:
//   - posted at once when the failure came from a manual compile;
//   - otherwise once the period has lasted channels.compileFailureCardAfterMs and its latest failure is a
//     background full (the content has settled) — checked on each such failure and by a timer at
//     since + compileFailureCardAfterMs;
//   - updated (rev + 1) only when a later failure's error differs from the card's — the same error again
//     (the full step of a manual chain after its preview, another click) changes nothing on the card;
//   - on recovery set to state 'recovered' with recoveredBy = requestedBy[0] of the build that fixed it.
// A cache hit is a result too (onCacheHit): the earlier build it shows counts as finishing now, for the
// request it answered. Undoing the breaking edit usually lands on content whose good full build is cached,
// and that ends the period; a manual compile answered by a cached failure is a manual failure.
// The period lives in compile_episodes (migration 0400), so a restarted core keeps updating the same
// card, and resume() re-arms the timers of periods still waiting for theirs. `last_build_id` is the
// period's latest failing build; its error is compared through the build's stored view. Nothing here may
// break a build: every failure is logged and swallowed.

import type { BuildView, RuntimeSettings, SystemEvent, Trigger } from '@labtex/shared';
import type { Db } from '../contracts.ts';
import { log } from '../log.ts';

type CompileFailed = Extract<SystemEvent, { type: 'compile_failed' }>;

export interface EpisodeHost {
  db: Db;
  now(): number;
  settings(): RuntimeSettings['channels'];
  topicIdOf(projectId: number): number | null;
  upsertSystem(systemKey: string, topicId: number, ev: SystemEvent): void;
  /** CompileStateView.lastEditorId of the project. */
  lastEditorId(projectId: number): number | null;
  /** A finalized build by id (compiles.view). */
  build(buildId: string): BuildView | null;
}

interface EpisodeRow { project_id: number; since: number; system_key: string; rev: number; last_build_id: string }

export const systemKeyOf = (projectId: number, since: number) => `compile_failed:${projectId}:${since}`;

/** Does this build open or continue a failure period? */
export function countsAsFailure(b: BuildView): boolean {
  return (b.outcome === 'errors' || b.outcome === 'failed') && (b.stage === 'full' || b.trigger === 'manual');
}

/** Does this build end the failure period? */
export function countsAsRecovery(b: BuildView): boolean {
  return b.stage === 'full' && b.outcome === 'ok';
}

const sameError = (a: BuildView | null, b: BuildView) =>
  a !== null && a.errors === b.errors && a.mainPath === b.mainPath && a.compiler === b.compiler && a.outcome === b.outcome
  && JSON.stringify(a.firstError) === JSON.stringify(b.firstError);

export class Episodes {
  readonly #h: EpisodeHost;
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
  #disposed = false;

  constructor(host: EpisodeHost) {
    this.#h = host;
  }

  /** Called with every finalized build (a preempted one excepted: nobody asked for its result). */
  onBuild(b: BuildView): void {
    if (this.#disposed) return;
    try {
      this.#onBuild(b);
    } catch (err) {
      log.error('compile: failure card update failed', { projectId: b.projectId, buildId: b.buildId, err });
    }
  }

  /**
   * A request was answered from the cache with `hit` (§6.3). The result is judged like a build of the
   * request's trigger and requesters finishing now; the card links the cached build.
   */
  onCacheHit(hit: BuildView, trigger: Trigger, requestedBy: readonly number[]): void {
    this.onBuild({
      ...hit, trigger, requestedBy: requestedBy.length ? [...requestedBy] : hit.requestedBy, finishedAt: this.#h.now(), cacheHit: true,
    });
  }

  /**
   * After a restart: a period whose card waits for compileFailureCardAfterMs (no card yet, latest failure a
   * background full) gets its timer back — timers live in memory, periods in compile_episodes. A deadline
   * that passed while core was down fires at once.
   */
  resume(): void {
    if (this.#disposed) return;
    try {
      for (const row of this.#h.db.all<EpisodeRow>(`SELECT * FROM compile_episodes WHERE rev = 0`)) {
        const last = this.#h.build(row.last_build_id);
        if (last && last.trigger === 'background' && countsAsFailure(last)) this.#arm(row.project_id, row.since);
      }
    } catch (err) {
      log.error('compile: resuming failure periods failed', { err });
    }
  }

  /** The project is being purged (its row goes with the project's ON DELETE CASCADE). */
  forget(projectId: number): void {
    const t = this.#timers.get(projectId);
    if (t) clearTimeout(t);
    this.#timers.delete(projectId);
  }

  dispose(): void {
    this.#disposed = true;
    for (const id of [...this.#timers.keys()]) this.forget(id);
  }

  #onBuild(b: BuildView): void {
    if (!this.#h.settings().compileFailureCards) return;
    const pid = b.projectId;
    const row = this.#row(pid);

    if (countsAsRecovery(b)) {
      if (!row) return;
      this.forget(pid);
      if (row.rev > 0) {
        const last = this.#h.build(row.last_build_id);
        const card = this.#card(row, last ?? b, row.rev + 1);
        this.#post(pid, row.system_key, {
          ...card, state: 'recovered', buildId: b.buildId, until: b.finishedAt, recoveredBy: b.requestedBy[0] ?? null,
        });
      }
      this.#h.db.run(`DELETE FROM compile_episodes WHERE project_id = ?`, pid);
      return;
    }
    if (!countsAsFailure(b)) return;

    let current = row;
    if (!current) {
      current = { project_id: pid, since: b.finishedAt, system_key: systemKeyOf(pid, b.finishedAt), rev: 0, last_build_id: b.buildId };
      this.#h.db.run(
        `INSERT INTO compile_episodes(project_id, since, system_key, rev, last_build_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO NOTHING`,
        pid, current.since, current.system_key, 0, b.buildId);
    }
    const settledFor = this.#h.now() - current.since;
    const due = b.trigger === 'background' && settledFor >= this.#h.settings().compileFailureCardAfterMs;
    let rev = current.rev;
    if (rev === 0) {
      if (b.trigger === 'manual' || due) rev = this.#post(pid, current.system_key, this.#card(current, b, 1)) ? 1 : 0;
      else if (b.trigger === 'background') this.#arm(pid, current.since);
    } else if (!sameError(this.#h.build(current.last_build_id), b)) {
      if (this.#post(pid, current.system_key, this.#card(current, b, rev + 1))) rev++;
    }
    this.#h.db.run(`UPDATE compile_episodes SET rev = ?, last_build_id = ? WHERE project_id = ?`, rev, b.buildId, pid);
  }

  /** A background failure before the period is old enough: look again when it is. */
  #arm(projectId: number, since: number): void {
    if (this.#timers.has(projectId)) return;
    const wait = Math.max(0, since + this.#h.settings().compileFailureCardAfterMs - this.#h.now());
    const t = setTimeout(() => {
      this.#timers.delete(projectId);
      if (this.#disposed) return;
      try {
        const row = this.#row(projectId);
        if (!row || row.rev > 0 || row.since !== since || !this.#h.settings().compileFailureCards) return;
        const last = this.#h.build(row.last_build_id);
        if (!last || last.trigger !== 'background' || !countsAsFailure(last)) return;
        if (this.#post(projectId, row.system_key, this.#card(row, last, 1))) {
          this.#h.db.run(`UPDATE compile_episodes SET rev = 1 WHERE project_id = ? AND rev = 0`, projectId);
        }
      } catch (err) {
        log.error('compile: delayed failure card failed', { projectId, err });
      }
    }, wait);
    t.unref?.();
    this.#timers.set(projectId, t);
  }

  #card(row: EpisodeRow, b: BuildView, rev: number): CompileFailed {
    return {
      type: 'compile_failed', projectId: row.project_id, state: 'failing', since: row.since, until: null, buildId: b.buildId,
      mainPath: b.mainPath, compiler: b.compiler, firstError: b.firstError, errors: b.errors,
      lastEditorId: this.#h.lastEditorId(row.project_id), recoveredBy: null, rev,
    };
  }

  /** true when the card was handed to the channel module. */
  #post(projectId: number, systemKey: string, ev: CompileFailed): boolean {
    const topicId = this.#h.topicIdOf(projectId);
    if (topicId === null) return false;
    try {
      this.#h.upsertSystem(systemKey, topicId, ev);
      return true;
    } catch (err) {
      log.error('compile: posting the failure card failed', { projectId, systemKey, err });
      return false;
    }
  }

  #row(projectId: number): EpisodeRow | null {
    return this.#h.db.get<EpisodeRow>(`SELECT * FROM compile_episodes WHERE project_id = ?`, projectId) ?? null;
  }
}
