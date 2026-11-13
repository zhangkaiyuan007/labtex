// HistoryService (ARCH §7): git snapshots of every project, the dirty/author bookkeeping that decides
// when to take them and whom to credit, and the operations behind the history endpoints.
//
// Change tracking (§7.2): docs.onProjectChanged marks a project dirty (dirty_since, last_change_at) and
// adds the change's size to its author's weight. That state lives in memory and is written back to
// history_state every 10 s, so a crash loses at most 10 s of weights — never the dirty flag of content
// that was already persisted, because the flag is written on the first flush after the first change.
//
// A snapshot takes the project's lock, reads one consistent ProjectSnapshot and, in the same tick, moves
// the dirty state into the snapshot ("inflight"): edits arriving while git runs start a new dirty period
// instead of being swallowed by this commit. If the snapshot fails, the inflight state is merged back.
//
// Triggers: idle (a per-project timer re-armed lazily from last_change_at), interval (a 30 s sweep over
// dirty projects), manual / anchor / pre-restore / restore / import (callers), shutdown (SIGTERM), pull (a git
// fetch reads the refs).
//
// git push (§7.6, push.ts, githttp.ts): the pre-receive hook takes the project's lock, merges the pushed commits
// into the live documents and keeps the lock until the push has ended, so no snapshot moves refs/heads/main in
// between; the post-receive hook then records the pushed head in the index.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { GIT_SHA_RE, HttpError, isReservedPath, mainDirOf } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { ChangeOrigin, Deps, ProjectSnapshot, SnapshotFile } from '../contracts.ts';
import { log } from '../log.ts';
import {
  attribute, COMMITTER, commitMessage, commitSubject, gitBlobSha, gitRefusesPath, userIdentity, type Identity,
} from './fastimport.ts';
import { EMPTY_TREE_SHA } from './git.ts';
import type { HookAnswer, HookRequest, PushHandler } from './hooks.ts';
import { binaryMime } from './mime.ts';
import { KeyedMutex } from './mutex.ts';
import { parseCatFileBatch, parseLsTree, type LsTreeEntry, type ParsedDiff } from './parse.ts';
import { parseRawChanges, planPush, type LiveFile, type PushAction, type PushedEntry } from './push.ts';
import { MAIN_REF, ProjectRepos } from './repo.ts';
import { planRestore, restoredKind, type RestorePlan } from './restore.ts';
import { touchedSections } from './sections.ts';
import { commitView, HistoryStore, parseAuthors, parseTree, type CommitRow } from './store.ts';

/** What the history module reads from Deps (all of it is constructed before history in main.ts). */
export type HistoryDeps = Pick<Deps, 'config' | 'db' | 'settings' | 'docs' | 'events' | 'channels' | 'projects'>;

export interface HistoryOptions {
  /** Clock (ms). Default Date.now. */
  now?: () => number;
  /** How often dirty projects are checked against maxSnapshotIntervalMs (§7.2: 30 s). */
  intervalCheckMs?: number;
  /** How often the in-memory dirty state is written to history_state (§7.2: 10 s). */
  flushMs?: number;
  /** Total time shutdown() spends on 'shutdown' snapshots (§7.2: 20 s). */
  shutdownBudgetMs?: number;
  /** Snapshots per project between `git gc --auto` runs (§7.1: 50). */
  gcEvery?: number;
  /** Per-call git timeout (§7.1: 30 s). */
  gitTimeoutMs?: number;
}

interface DirtyPart { since: number | null; authors: Map<number, number>; agent: boolean }

interface ProjectState {
  dirtySince: number | null;
  lastChangeAt: number | null;
  authors: Map<number, number>;
  /** An MCP client edited (ChangeOrigin 'agent') since the last snapshot (§7.7). */
  agent: boolean;
  /** Taken out by a snapshot that is still running. */
  inflight: DirtyPart | null;
  /** Memory differs from history_state. */
  stale: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/** Restore result (POST …/history/restore). */
export interface RestoreResult { commit: T.CommitView; restored: string[]; deleted: string[] }

const MIB = 1024 * 1024;
const ZERO_SHA = '0000000000000000000000000000000000000000';
/** A push whose http-backend neither reports back nor exits within this long releases the project's lock. */
const PUSH_FINISH_TIMEOUT_MS = 5 * 60_000;
/** Rereads when a collaborator types between a push's read and its write of one file (replaceTextIf). */
const PUSH_WRITE_ATTEMPTS = 5;
/** Paths named in a refused push's message, at most. */
const PUSH_LIST_MAX = 20;

/** What a merged push left for its post-receive step. */
interface AppliedPush {
  oldSha: string;
  newSha: string;
  /** The pushed tree: path → blob id (it becomes history_state.tree_files). */
  tree: Record<string, string>;
  /** The base tree (prevTree of the sections computation). */
  baseTree: Record<string, string>;
  /** Paths the push added or changed (text or binary), for the touched sections. */
  changed: string[];
  /** Characters the push wrote, credited to the pusher if the ref update fails after all. */
  chars: number;
  mainPath: string | null;
}

/** Thrown inside a push to refuse it with these lines (the client prints them as `remote: labtex: …`). */
class PushRefused extends Error {
  readonly lines: string[];
  constructor(...lines: string[]) {
    super(lines[0] ?? 'push refused');
    this.lines = lines;
  }
}

function listed(paths: readonly string[]): string[] {
  const shown = paths.slice(0, PUSH_LIST_MAX).map(p => `  ${p}`);
  return paths.length > PUSH_LIST_MAX ? [...shown, `  …以及另外 ${paths.length - PUSH_LIST_MAX} 个`] : shown;
}
/** Binary blob ids remembered by content hash, so unchanged binaries are not re-read for every snapshot. */
const BLOB_ID_CACHE_MAX = 50_000;

function minNullable(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.min(a, b);
}

function addWeights(into: Map<number, number>, from: ReadonlyMap<number, number>): void {
  for (const [u, w] of from) into.set(u, (into.get(u) ?? 0) + w);
}

export class GitHistory {
  readonly repos: ProjectRepos;
  readonly store: HistoryStore;
  readonly #deps: HistoryDeps;
  readonly #now: () => number;
  readonly #opts: Required<Omit<HistoryOptions, 'now' | 'gitTimeoutMs'>>;
  readonly #lock = new KeyedMutex<number>();
  readonly #states = new Map<number, ProjectState>();
  readonly #blobIds = new Map<string, string>();      // sha256 (SnapshotFile.hash) → git blob id
  readonly #sinceGc = new Map<number, number>();
  readonly #intervalQueued = new Set<number>();
  readonly #timers: Array<ReturnType<typeof setInterval>> = [];
  readonly #unsubscribe: Array<() => void> = [];
  #closed = false;

  constructor(deps: HistoryDeps, opts: HistoryOptions = {}) {
    this.#deps = deps;
    this.#now = opts.now ?? Date.now;
    this.#opts = {
      intervalCheckMs: opts.intervalCheckMs ?? 30_000,
      flushMs: opts.flushMs ?? 10_000,
      shutdownBudgetMs: opts.shutdownBudgetMs ?? 20_000,
      gcEvery: opts.gcEvery ?? 50,
    };
    this.repos = new ProjectRepos({ dataDir: deps.config.dataDir, timeoutMs: opts.gitTimeoutMs });
    this.store = new HistoryStore(deps.db);

    // Dirty projects from before a restart keep their timers.
    for (const row of this.store.dirtyStates()) {
      const st = this.#blankState();
      st.dirtySince = row.dirty_since;
      st.lastChangeAt = row.last_change_at ?? row.dirty_since;
      st.authors = parseAuthors(row.dirty_authors);
      st.agent = row.dirty_agent === 1;
      this.#states.set(row.project_id, st);
      this.#armIdle(row.project_id, st);
    }

    this.#unsubscribe.push(deps.docs.onProjectChanged(ev => this.#onChange(ev)));
    // idleSnapshotMs is hot (§10.5): pending idle timers follow a new value instead of their old delay.
    this.#unsubscribe.push(deps.settings.onChange(() => this.#rearmIdle()));
    this.#timers.push(this.#every(this.#opts.intervalCheckMs, () => this.#intervalSweep()));
    this.#timers.push(this.#every(this.#opts.flushMs, () => this.#flushAll()));
  }

  // =================================================================================================
  // HistoryService
  // =================================================================================================

  snapshot(projectId: number, trigger: T.SnapshotTrigger, opts: { label?: string; by?: number } = {}): Promise<T.CommitView | null> {
    return this.#lock.run(projectId, () => this.#take(projectId, trigger, opts));
  }

  /**
   * Before a quote or a comment is created (§7.2 anchor): when the project has unsnapshotted changes,
   * take an 'anchor' snapshot so the returned sha contains the quoted text. A project with content but
   * no snapshot at all gets one too (otherwise the quote would point nowhere). Runs behind any snapshot
   * already in progress, so the head it returns is never older than the text the caller saw.
   */
  ensureSnapshot(projectId: number): Promise<string | null> {
    return this.#lock.run(projectId, async () => {
      const st = this.#states.get(projectId);
      const head = this.store.head(projectId);
      if ((st?.dirtySince ?? null) === null && head !== null) return head;
      const c = await this.#take(projectId, 'anchor', {});
      return c?.sha ?? this.store.head(projectId);
    });
  }

  purge(projectId: number): Promise<void> {
    return this.#lock.run(projectId, async () => {
      const st = this.#states.get(projectId);
      if (st?.idleTimer) clearTimeout(st.idleTimer);
      this.#states.delete(projectId);
      this.#sinceGc.delete(projectId);
      await this.repos.remove(projectId);
      this.store.purge(projectId);
    });
  }

  /** SIGTERM (§7.2): a 'shutdown' snapshot of every dirty project, 20 s in total. */
  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const off of this.#unsubscribe) off();
    for (const t of this.#timers) clearInterval(t);
    for (const st of this.#states.values()) {
      if (st.idleTimer) clearTimeout(st.idleTimer);
      st.idleTimer = null;
    }
    // Persist first: whatever does not make it into a snapshot within the budget is still dirty after a restart.
    this.#flushAll();
    const dirty = [...this.#states].filter(([, st]) => st.dirtySince !== null).map(([id]) => id);
    const work = Promise.allSettled(dirty.map(id => this.snapshot(id, 'shutdown').catch(err => {
      log.warn('history: shutdown snapshot failed', { projectId: id, err });
    })));
    let budget: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      work.then(() => false),
      new Promise<boolean>(resolve => { budget = setTimeout(() => resolve(true), this.#opts.shutdownBudgetMs); }),
    ]);
    clearTimeout(budget);
    if (timedOut) log.warn('history: shutdown snapshots did not finish within the budget', { budgetMs: this.#opts.shutdownBudgetMs });
  }

  // =================================================================================================
  // Operations behind the endpoints (§7.5)
  // =================================================================================================

  /** `dirtySince` of GET …/history: unsnapshotted changes, including ones not flushed yet. */
  dirtySince(projectId: number): number | null {
    const st = this.#states.get(projectId);
    if (st) return minNullable(st.dirtySince, st.inflight?.since ?? null);
    return this.store.state(projectId)?.dirty_since ?? null;
  }

  /** PUT …/history/labels/:sha — null clears the label. A new label is announced in the paper topic. */
  async setLabel(projectId: number, sha: string, label: string | null, by: number): Promise<T.CommitView> {
    const row = this.store.setLabel(projectId, sha, label);
    if (!row) throw new HttpError('not_found', '这个版本不存在');
    const view = commitView(row);
    this.#publishCommit(projectId, view);
    if (label !== null) this.#postSystem(projectId, { type: 'version_labeled', projectId, sha, label, by });
    return view;
  }

  /**
   * POST …/history/restore (§7.5): save the current state ('pre-restore'), write the target version's
   * files through DocService (text by prefix/suffix replacement, so comment anchors outside the changed
   * span survive and collaborators see it live), then save the result ('restore'). Never a git reset:
   * history only grows, and a restore can itself be restored away.
   *
   * `paths` restricts it to those paths; a path absent from the target version is deleted. Without
   * `paths` the whole project is restored and files that did not exist then are deleted — except the
   * main file, which a project cannot lose, and files git cannot store (gitRefusesPath).
   *
   * The plan (restore.ts) is checked before anything is saved or changed: a version that cannot be
   * restored as asked is a 409 with the paths in the way, never a half-restored paper.
   */
  restore(projectId: number, sha: string, paths: readonly string[] | null, by: number): Promise<RestoreResult> {
    return this.#lock.run(projectId, async () => {
      if (!GIT_SHA_RE.test(sha) || !this.store.commit(projectId, sha)) throw new HttpError('not_found', '这个版本不存在');
      const target = await this.repos.lsTree(projectId, sha);
      this.#planRestore(projectId, target, paths);   // refuse before the 'pre-restore' snapshot
      await this.#take(projectId, 'pre-restore', { by });

      // Planned again on the state this restore changes: collaborators may have edited while git ran.
      const snap = this.#deps.docs.getProjectSnapshot(projectId);
      const plan = this.#planRestore(projectId, target, paths, snap);
      const current = new Map(snap.files.map(f => [f.path, f]));
      const origin: ChangeOrigin = { userId: by, reason: 'restore' };

      // Deletions first: a file in the way of a folder the target needs (or the reverse) must go before the write.
      const deleted: string[] = [];
      for (const f of plan.deleteFiles) {
        await this.#deleteIfPresent(f.fileId, origin);
        current.delete(f.path);
        deleted.push(f.path);
      }
      for (const d of plan.deleteFolders) await this.#deleteIfPresent(d.id, origin);

      const toWrite = [];
      for (const e of plan.write) {
        const cur = current.get(e.path);
        if (cur && (await this.#blobIdOf(cur)) === e.sha) continue;   // already identical
        toWrite.push(e);
      }
      const contents = await this.repos.blobs(projectId, toWrite.map(e => e.sha), new Map(toWrite.map(e => [e.sha, e.size])));
      const maxText = this.#deps.settings.get().limits.maxTextFileMb * MIB;
      const restored: string[] = [];
      for (const e of toWrite) {
        const bytes = contents.get(e.sha);
        if (!bytes) throw new Error(`history: blob ${e.sha} of ${sha} is missing`);
        const cur = current.get(e.path);
        const kind = restoredKind(e.path, bytes, cur?.kind, maxText);
        if (cur && cur.kind !== kind) {
          // A text file becoming binary (or the reverse) is a different kind of file, not an edit.
          await this.#deps.docs.deleteFile(cur.fileId, origin);
          current.delete(e.path);
        }
        const now = current.get(e.path);
        if (kind === 'text') {
          const text = bytes.toString('utf8');
          if (now) await this.#deps.docs.replaceText(now.fileId, text, origin);
          else await this.#deps.docs.writeFile(projectId, e.path, { kind: 'text', text }, origin);
        } else {
          await this.#deps.docs.writeFile(projectId, e.path, { kind: 'binary', bytes: new Uint8Array(bytes), mime: binaryMime(e.path) }, origin);
        }
        restored.push(e.path);
      }
      if (plan.skipped.length > 0) {
        log.warn('history: restore left out paths the project cannot hold now', { projectId, sha, paths: plan.skipped.slice(0, 20) });
      }

      const commit = await this.#take(projectId, 'restore', { by, label: `Restore ${sha.slice(0, 7)}` })
        ?? this.#headView(projectId);
      if (!commit) throw new Error('history: restore left the project without a head');

      const targetPaths = new Set(target.map(e => e.path));
      const scope = paths === null ? null
        : [...new Set(paths)].filter(p => targetPaths.has(p) || current.has(p) || deleted.includes(p));
      this.#postSystem(projectId, { type: 'history_restored', projectId, sha, paths: scope, by });
      this.store.audit(by, 'history.restore', `project:${projectId}`, { sha, paths: scope, restored: restored.length, deleted: deleted.length }, this.#now());
      return { commit, restored, deleted };
    });
  }

  /** A collaborator may have deleted it since the plan was made; that is the state the restore wants. */
  async #deleteIfPresent(fileId: number, origin: ChangeOrigin): Promise<void> {
    try {
      await this.#deps.docs.deleteFile(fileId, origin);
    } catch (err) {
      if (!(err instanceof HttpError && err.code === 'not_found')) throw err;
    }
  }

  /** planRestore over the project as it is now (`snap`, read in the same tick as its folder rows). */
  #planRestore(projectId: number, target: readonly LsTreeEntry[], paths: readonly string[] | null,
               snap: ProjectSnapshot = this.#deps.docs.getProjectSnapshot(projectId)): RestorePlan {
    const mainDir = mainDirOf(snap.mainPath);
    const allowProjectLatexmkrc = this.#deps.settings.get().compile.allowProjectLatexmkrc;
    return planRestore({
      target, files: snap.files, folders: this.store.folders(projectId), mainPath: snap.mainPath, paths,
      refused: p => isReservedPath(p, mainDir, { allowProjectLatexmkrc }),
    });
  }

  /** Reads go straight to SQLite and git; writes to a project's repo hold its lock (§7.1). */
  withLock<R>(projectId: number, fn: () => Promise<R>): Promise<R> {
    return this.#lock.run(projectId, fn);
  }

  // =================================================================================================
  // git over HTTP (§7.6)
  // =================================================================================================

  /**
   * Before `git http-backend` advertises the refs. A fetch (upload-pack) gets a 'pull' snapshot of the
   * unsnapshotted web edits first, so `git pull` brings what is on the page now. A push (receive-pack) only needs
   * a head to push onto: web edits after it are merged by the push itself, so the pusher's base stays valid.
   */
  prepareRefs(projectId: number, service: 'upload-pack' | 'receive-pack'): Promise<void> {
    return this.#lock.run(projectId, async () => {
      const dirty = (this.#states.get(projectId)?.dirtySince ?? null) !== null;
      if (this.store.head(projectId) === null || (service === 'upload-pack' && dirty)) await this.#take(projectId, 'pull', {});
      // A paper without any file has no commit yet; an empty repository still clones.
      await this.repos.init(projectId);
    });
  }

  /**
   * One push (one `git http-backend` running receive-pack): the handler of its hook ticket, and end() for when
   * that process has exited. The pre-receive hook takes the project's lock and merges; the lock is held until the
   * post-receive hook (the ref has moved) or end() (it has not), whichever comes first.
   */
  pushSession(projectId: number, userId: number): PushHandler & { end(): void } {
    let started = false;
    let signal!: (how: 'post' | 'end') => void;
    const ended = new Promise<'post' | 'end'>(r => { signal = r; });
    let finished: Promise<HookAnswer> = Promise.resolve({ ok: true, lines: [] });
    return {
      hook: (req: HookRequest): Promise<HookAnswer> => {
        if (req.phase === 'post') {
          signal('post');
          return finished;
        }
        if (started) return Promise.resolve({ ok: false, lines: ['labtex: 这次推送已经在处理了'] });
        started = true;
        let answer!: (a: HookAnswer) => void;
        const pre = new Promise<HookAnswer>(r => { answer = r; });
        finished = this.#lock.run(projectId, () => this.#push(projectId, userId, req, answer, ended)).catch(err => {
          log.error('git push failed', { projectId, userId, err });
          answer({ ok: false, lines: ['labtex: 服务器出错，推送已拒绝。'] });
          return { ok: false, lines: [] };
        });
        return pre;
      },
      end: () => signal('end'),
    };
  }

  async #push(projectId: number, userId: number, req: HookRequest, answer: (a: HookAnswer) => void,
              ended: Promise<'post' | 'end'>): Promise<HookAnswer> {
    let applied: AppliedPush | null = null;
    try {
      applied = await this.#receive(projectId, userId, req);
      answer({ ok: true, lines: [] });
    } catch (err) {
      if (!(err instanceof PushRefused)) throw err;
      answer({ ok: false, lines: err.lines.map(l => `labtex: ${l}`) });
      return { ok: false, lines: [] };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const how = await Promise.race([
      ended,
      new Promise<'end'>(r => { timer = setTimeout(() => r('end'), PUSH_FINISH_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    return this.#finishPush(projectId, userId, applied, how === 'post');
  }

  /** The pre-receive step: checks, plans, merges and writes the push into the live documents (PushRefused otherwise). */
  async #receive(projectId: number, userId: number, req: HookRequest): Promise<AppliedPush> {
    if (req.updates.length !== 1 || req.updates[0]!.ref !== MAIN_REF) {
      throw new PushRefused('只能推送 main 分支（git push origin main），也不能推送标签');
    }
    const u = req.updates[0]!;
    if (u.newSha === ZERO_SHA) throw new PushRefused('不能删除 main 分支');
    const head = this.store.head(projectId);
    if (u.oldSha !== (head ?? ZERO_SHA)) {
      throw new PushRefused('网页上的论文在你上次 pull 之后又保存过新版本，请先 git pull，再推送');
    }
    const repo = this.repos.dir(projectId);
    const env = quarantineEnv(repo, req.quarantine);
    const git = (args: string[], okCodes?: number[]) => this.repos.git.run(repo, args, { env, okCodes });

    if (head !== null) {
      const { exitCode } = await git(['merge-base', '--is-ancestor', '--end-of-options', u.oldSha, u.newSha], [0, 1]);
      if (exitCode !== 0) throw new PushRefused('这次推送不是在网页上的版本之后接着改的，请先 git pull 合并，再推送');
    }
    const base = head ?? EMPTY_TREE_SHA;
    const changes = parseRawChanges((await git(['diff', '--raw', '-z', '-M', '--no-abbrev', '--no-color', '--no-ext-diff', '--end-of-options', base, u.newSha])).stdout);
    const pushedEntries = parseLsTree((await git(['ls-tree', '-r', '-l', '-z', '--full-tree', '--end-of-options', u.newSha])).stdout, { withGitlinks: true });
    const pushed = new Map<string, PushedEntry>(pushedEntries.map(e => [e.path, e]));
    const baseEntries = head === null ? [] : await this.repos.lsTree(projectId, head);

    const snap = this.#deps.docs.getProjectSnapshot(projectId);
    const live = new Map<string, LiveFile>();
    for (const f of snap.files) {
      if (!gitRefusesPath(f.path)) live.set(f.path, { fileId: f.fileId, path: f.path, kind: f.kind, blobId: await this.#blobIdOf(f) });
    }
    const settings = this.#deps.settings.get();
    const mainDir = mainDirOf(snap.mainPath);
    const plan = planPush({
      changes, pushed, live, folders: this.store.folders(projectId), mainPath: snap.mainPath,
      refused: p => isReservedPath(p, mainDir, { allowProjectLatexmkrc: settings.compile.allowProjectLatexmkrc }),
    });
    if (plan.problems.length > 0) throw new PushRefused('推送被拒绝：', ...listed(plan.problems));
    if (plan.conflicts.length > 0) {
      throw new PushRefused('推送被拒绝：这些文件在你上次 pull 之后网页上也改了，而且改法冲突：', ...listed(plan.conflicts),
        '请先 git pull，在本地解决冲突后再推送');
    }

    // Contents: the push's blobs (still in quarantine, read with `env`) and the bases of the line merges.
    const wanted = plan.actions.flatMap(a => (a.op === 'write' || a.op === 'merge' ? [a.sha] : []));
    const baseWanted = plan.actions.flatMap(a => (a.op === 'merge' || (a.op === 'write' && a.baseSha !== null) ? [a.baseSha!] : []));
    const blobs = await this.#readBlobs(repo, [...wanted, ...baseWanted], env);
    const maxText = settings.limits.maxTextFileMb * MIB;
    const kinds = new Map<string, 'text' | 'binary'>();
    for (const a of plan.actions) {
      if (a.op !== 'write' && a.op !== 'merge') continue;
      const bytes = blobs.get(a.sha)!;
      const kind = a.op === 'merge' ? 'text' : restoredKind(a.path, bytes, live.get(a.path)?.kind, maxText);
      kinds.set(a.path, kind);
      if (kind === 'binary' && bytes.byteLength > settings.limits.maxUploadMb * MIB) {
        throw new PushRefused(`推送被拒绝：${a.path} 超过 ${settings.limits.maxUploadMb} MB 的上传上限`);
      }
      if (kind === 'binary' && a.path === this.#movedMain(snap.mainPath, plan.actions)) {
        throw new PushRefused(`推送被拒绝：主文件 ${a.path} 不能变成二进制文件`);
      }
    }
    this.#checkQuotas(snap.files, plan.actions, blobs, settings.limits);

    // Line merges, before anything is written: a conflict refuses the push with the paper untouched.
    const merges = new Map<string, string>();
    const conflicted: string[] = [];
    for (const a of plan.actions) {
      if (a.op !== 'merge') continue;
      const merged = await this.#mergeText(blobs.get(a.baseSha)!.toString('utf8'), this.#deps.docs.getText(a.fileId), blobs.get(a.sha)!.toString('utf8'));
      if (merged === null) conflicted.push(a.path);
      else merges.set(a.path, merged);
    }
    if (conflicted.length > 0) {
      throw new PushRefused('推送被拒绝：这些文件你和网页上的人改了同一处：', ...listed(conflicted), '请先 git pull，在本地解决冲突后再推送');
    }

    const origin: ChangeOrigin = { userId, reason: 'push' };
    let chars = 0;
    const fileIds = new Map(snap.files.map(f => [f.path, f.fileId]));
    for (const a of plan.actions) {
      if (a.op === 'delete' || a.op === 'deleteFolder') {
        await this.#deleteIfPresent(a.op === 'delete' ? a.fileId : a.folderId, origin);
        fileIds.delete(a.path);
      } else if (a.op === 'move') {
        this.#deps.docs.moveFile(a.fileId, a.to, origin);
        fileIds.delete(a.from);
        fileIds.set(a.to, a.fileId);
      } else {
        const bytes = blobs.get(a.sha)!;
        const kind = kinds.get(a.path)!;
        const current = fileIds.get(a.path);
        const currentKind = current === undefined ? undefined : (live.get(a.path) ?? [...live.values()].find(f => f.fileId === current))?.kind;
        if (current !== undefined && currentKind !== kind) {
          // A text file becoming binary (or the reverse) is a different kind of file, not an edit.
          await this.#deps.docs.deleteFile(current, origin);
          fileIds.delete(a.path);
        }
        const now = fileIds.get(a.path);
        if (kind === 'binary') {
          const entry = await this.#deps.docs.writeFile(projectId, a.path, { kind: 'binary', bytes: new Uint8Array(bytes), mime: binaryMime(a.path) }, origin);
          fileIds.set(a.path, entry.id);
        } else if (now === undefined) {
          const text = bytes.toString('utf8');
          const entry = await this.#deps.docs.writeFile(projectId, a.path, { kind: 'text', text }, origin);
          fileIds.set(a.path, entry.id);
          chars += text.length;
        } else {
          const baseText = a.baseSha === null ? null : blobs.get(a.baseSha)!.toString('utf8');
          chars += await this.#writeText(now, baseText, bytes.toString('utf8'), merges.get(a.path) ?? null, origin);
        }
      }
    }

    const tree: Record<string, string> = {};
    for (const e of pushedEntries) tree[e.path] = e.sha;
    const baseTree: Record<string, string> = {};
    for (const e of baseEntries) baseTree[e.path] = e.sha;
    const changed = changes.filter(c => c.newPath !== null).map(c => c.newPath!);
    return { oldSha: u.oldSha, newSha: u.newSha, tree, baseTree, changed, chars, mainPath: this.#deps.docs.getProjectSnapshot(projectId).mainPath };
  }

  /**
   * Writes the push's text into a live file. `merged` is the line merge of base → live → theirs computed from
   * the live text read before; if someone typed since, the merge is redone on the new text (replaceTextIf), so
   * a keystroke between the read and the write is never overwritten.
   */
  async #writeText(fileId: number, baseText: string | null, theirs: string, merged: string | null, origin: ChangeOrigin): Promise<number> {
    let current = this.#deps.docs.getText(fileId);
    // A plain write was planned because the live text equalled the base: that text is the base of any re-merge.
    const base = baseText ?? current;
    let target = merged ?? theirs;
    for (let attempt = 0; attempt < PUSH_WRITE_ATTEMPTS; attempt++) {
      const r = await this.#deps.docs.replaceTextIf(fileId, current, target, origin);
      if (!r.stale) return Math.abs(target.length - current.length) || (r.changed ? 1 : 0);
      current = this.#deps.docs.getText(fileId);
      // Someone typed meanwhile: merge their keystrokes in.
      const next = await this.#mergeText(base, current, theirs);
      if (next === null) throw new Error('a collaborator edited the same lines while the push was being written');
      target = next;
    }
    throw new Error('the file kept changing while the push was being written');
  }

  /** The main file's path after the push's moves (it follows its file id). */
  #movedMain(mainPath: string | null, actions: readonly PushAction[]): string | null {
    const move = actions.find(a => a.op === 'move' && a.from === mainPath);
    return move && move.op === 'move' ? move.to : mainPath;
  }

  /** limits.maxFilesPerProject and limits.maxProjectMb (0 = unlimited) on the project as the push leaves it. */
  #checkQuotas(files: readonly SnapshotFile[], actions: readonly PushAction[], blobs: ReadonlyMap<string, Buffer>,
               limits: T.RuntimeSettings['limits']): void {
    const sizes = new Map(files.map(f => [f.path, f.size]));
    for (const a of actions) {
      if (a.op === 'delete') sizes.delete(a.path);
      else if (a.op === 'move') {
        sizes.set(a.to, sizes.get(a.from) ?? 0);
        sizes.delete(a.from);
      } else if (a.op === 'write' || a.op === 'merge') sizes.set(a.path, blobs.get(a.sha)?.byteLength ?? 0);
    }
    if (limits.maxFilesPerProject > 0 && sizes.size > limits.maxFilesPerProject && sizes.size > files.length) {
      throw new PushRefused(`推送被拒绝：文件数会超过管理员设定的上限（${limits.maxFilesPerProject} 个）`);
    }
    const total = [...sizes.values()].reduce((x, y) => x + y, 0);
    const before = files.reduce((x, f) => x + f.size, 0);
    if (limits.maxProjectMb > 0 && total > limits.maxProjectMb * MIB && total > before) {
      throw new PushRefused(`推送被拒绝：论文总大小会超过 ${limits.maxProjectMb} MB 的上限`);
    }
  }

  async #readBlobs(repo: string, shas: readonly string[], env: Readonly<Record<string, string>>): Promise<Map<string, Buffer>> {
    const unique = [...new Set(shas)];
    const out = new Map<string, Buffer>();
    if (unique.length === 0) return out;
    for (const sha of unique) if (!GIT_SHA_RE.test(sha)) throw new Error(`not a sha: ${sha}`);
    const { stdout } = await this.repos.git.run(repo, ['cat-file', '--batch'], {
      env, input: [Buffer.from(unique.map(s => `${s}\n`).join(''), 'utf8')],
    });
    parseCatFileBatch(stdout, unique.length).forEach((r, k) => {
      if (r && r.type === 'blob') out.set(unique[k]!, r.bytes);
    });
    for (const sha of unique) if (!out.has(sha)) throw new Error(`git push: blob ${sha} is missing`);
    return out;
  }

  /** `git merge-file -p`: base → ours and base → theirs combined, or null when they overlap. */
  async #mergeText(base: string, ours: string, theirs: string): Promise<string | null> {
    if (ours === base) return theirs;
    if (theirs === base || theirs === ours) return ours;
    const dir = await mkdtemp(join(this.#deps.config.dataDir, 'tmp', 'merge-'));
    try {
      const [o, b, t] = ['ours', 'base', 'theirs'].map(n => join(dir, n)) as [string, string, string];
      await Promise.all([writeFile(o, ours), writeFile(b, base), writeFile(t, theirs)]);
      const r = await this.repos.git.run(null, ['merge-file', '-p', '-q', '--end-of-options', o, b, t], { okCodes: Array.from({ length: 128 }, (_, i) => i) });
      return r.exitCode === 0 ? r.stdout.toString('utf8') : null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * The post-receive step (`refUpdated`), or the end of a push whose ref did not move. With the ref moved, the
   * pushed head enters the index (trigger 'push', credited to the pusher) and becomes history_state's head and
   * tree; web edits merged into the live documents stay dirty for the next snapshot. Without it, the documents
   * already hold the push, so they are simply dirty, credited to the pusher.
   */
  async #finishPush(projectId: number, userId: number, p: AppliedPush, refUpdated: boolean): Promise<HookAnswer> {
    const st = this.#state(projectId);
    const now = this.#now();
    let moved = false;
    if (refUpdated) {
      const { stdout } = await this.repos.git.run(this.repos.dir(projectId), ['rev-parse', '--verify', '--end-of-options', `${MAIN_REF}^{commit}`]);
      moved = stdout.toString('utf8').trim() === p.newSha;
    }
    if (!moved) {
      st.dirtySince ??= now;
      st.lastChangeAt = now;
      st.authors.set(userId, (st.authors.get(userId) ?? 0) + Math.max(1, p.chars));
      st.stale = true;
      this.#armIdle(projectId, st);
      return { ok: false, lines: [] };
    }

    const dir = this.repos.dir(projectId);
    const [subjectOut, countOut] = await Promise.all([
      this.repos.git.run(dir, ['log', '-1', '--format=%s', '--end-of-options', p.newSha]),
      this.repos.git.run(dir, ['rev-list', '--count', '--end-of-options', p.oldSha === ZERO_SHA ? p.newSha : `${p.oldSha}..${p.newSha}`]),
    ]);
    const subject = subjectOut.stdout.toString('utf8').trim().slice(0, 200) || 'git push';
    const count = Number(countOut.stdout.toString('utf8').trim()) || 1;
    const from = p.oldSha === ZERO_SHA ? null : p.oldSha;
    const stats = await this.repos.numstat(projectId, from, p.newSha);
    const texPaths = Object.keys(p.tree).filter(x => /\.(tex|ltx|sty|cls|dtx)$/i.test(x));
    const texBlobs = await this.repos.blobs(projectId, texPaths.map(x => p.tree[x]!));
    const textBytes = new Map<string, Uint8Array>(texPaths.flatMap(x => {
      const b = texBlobs.get(p.tree[x]!);
      return b ? [[x, b] as [string, Uint8Array]] : [];
    }));
    const changed = p.changed.filter(x => textBytes.has(x))
      .map(x => ({ fileId: 0, path: x, kind: 'text' as const, hash: '', size: 0 }));
    const sections = await this.#sections(projectId, from, p.newSha, changed, textBytes, p.baseTree, p.tree, p.mainPath).catch(err => {
      log.warn('history: could not compute touched sections of a push', { projectId, err });
      return [] as string[];
    });

    // Dirty after the push only if the live documents differ from the pushed tree (web edits merged in).
    const snap = this.#deps.docs.getProjectSnapshot(projectId);
    const liveTree: Record<string, string> = {};
    for (const f of snap.files) if (!gitRefusesPath(f.path)) liveTree[f.path] = await this.#blobIdOf(f);
    const same = Object.keys(liveTree).length === Object.keys(p.tree).length && Object.entries(p.tree).every(([k, v]) => liveTree[k] === v);
    if (same) {
      st.dirtySince = null;
      st.authors = new Map();
      st.agent = false;
    }

    const createdAt = this.store.nextCommitTime(projectId, now);
    const row: CommitRow = {
      project_id: projectId, sha: p.newSha, parent_sha: from, author_id: userId, coauthor_ids: '[]', trigger: 'push', label: null,
      message: count > 1 ? `${subject}（共 ${count} 个提交）` : subject, sections: JSON.stringify(sections),
      files_changed: stats.filesChanged, additions: stats.additions, deletions: stats.deletions, created_at: createdAt, via_agent: 0,
    };
    this.store.recordCommit(row, p.tree, { since: st.dirtySince, lastChangeAt: st.lastChangeAt, authors: st.authors, agent: st.agent });
    st.stale = false;
    this.#publishCommit(projectId, commitView(row));
    this.store.audit(userId, 'git.push', `project:${projectId}`, { sha: p.newSha, commits: count, files: stats.filesChanged }, now);
    await this.#maybeGc(projectId);
    return { ok: true, lines: [] };
  }

  // =================================================================================================
  // Snapshot
  // =================================================================================================

  /** Takes a snapshot; the caller holds the project's lock. */
  async #take(projectId: number, trigger: T.SnapshotTrigger, opts: { label?: string; by?: number }): Promise<T.CommitView | null> {
    const st = this.#state(projectId);
    const snap = this.#deps.docs.getProjectSnapshot(projectId);
    // Same tick as the snapshot: changes up to here belong to it, later ones start a new dirty period.
    const pending: DirtyPart = { since: st.dirtySince, authors: st.authors, agent: st.agent };
    st.inflight = pending;
    st.dirtySince = null;
    st.authors = new Map();
    st.agent = false;
    let ok = false;
    try {
      const result = await this.#write(projectId, snap, trigger, opts, pending, st);
      ok = true;
      return result;
    } finally {
      st.inflight = null;
      if (!ok) {
        st.dirtySince = minNullable(pending.since, st.dirtySince);
        addWeights(st.authors, pending.authors);
        st.agent ||= pending.agent;
        st.stale = true;
      }
      this.#maybeForget(projectId, st);
    }
  }

  async #write(projectId: number, snap: ProjectSnapshot, trigger: T.SnapshotTrigger, opts: { label?: string; by?: number },
               pending: DirtyPart, st: ProjectState): Promise<T.CommitView | null> {
    const prevState = this.store.state(projectId);
    const headSha = prevState?.head_sha ?? null;
    const prevTree = headSha === null ? {} : parseTree(prevState?.tree_files);

    // Files git cannot store stay out of every commit and of tree_files, so the next snapshot sees no
    // change in them either; one bad name (a zip of a working copy has `.git/…`) must not stop history.
    const files = snap.files.filter(f => !gitRefusesPath(f.path));
    if (files.length < snap.files.length) {
      const left = snap.files.filter(f => gitRefusesPath(f.path)).map(f => f.path);
      log.warn('history: files git cannot store are left out of the snapshot', { projectId, paths: left.slice(0, 20), count: left.length });
    }
    const tree: Record<string, string> = {};
    const textBytes = new Map<string, Uint8Array>();
    for (const f of files) {
      if (f.kind === 'text') {
        const bytes = f.text !== undefined ? Buffer.from(f.text, 'utf8') : await this.#deps.docs.readBytes(f);
        textBytes.set(f.path, bytes);
        tree[f.path] = gitBlobSha(bytes);
      } else {
        tree[f.path] = await this.#blobIdOf(f);
      }
    }
    const changed = files.filter(f => prevTree[f.path] !== tree[f.path]);
    const removed = Object.keys(prevTree).filter(p => tree[p] === undefined).sort();

    if (changed.length === 0 && removed.length === 0) {
      st.inflight = null;   // nothing to commit: the pending changes are settled, only later ones remain dirty
      this.#saveDirty(projectId, st);
      if (trigger === 'manual' && opts.label && headSha !== null) {
        const row = this.store.setLabel(projectId, headSha, opts.label);
        if (row) {
          const view = commitView(row);
          this.#publishCommit(projectId, view);
          this.#postSystem(projectId, { type: 'version_labeled', projectId, sha: view.sha, label: opts.label, by: opts.by ?? 0 });
          return view;
        }
      }
      return null;
    }

    // Author and co-authors (§7.3).
    const credited = attribute(pending.authors);
    const users = this.store.users([...(credited ? [credited.authorId, ...credited.coauthorIds] : []), ...(opts.by ? [opts.by] : [])]);
    let authorId = credited && users.has(credited.authorId) ? credited.authorId : null;
    if (authorId === null && opts.by !== undefined && users.has(opts.by)) authorId = opts.by;
    const coauthorIds = (credited?.coauthorIds ?? []).filter(id => id !== authorId && users.has(id));
    const author: Identity = authorId === null ? COMMITTER : userIdentity(users.get(authorId)!);
    const coauthors = coauthorIds.map(id => userIdentity(users.get(id)!));

    const createdAt = this.store.nextCommitTime(projectId, this.#now());
    const subject = commitSubject(opts.label, changed.length + removed.length);
    const sha = await this.repos.commit(projectId, {
      author, committer: COMMITTER, time: Math.floor(createdAt / 1000), message: commitMessage(subject, trigger, coauthors),
      from: headSha,
      modify: changed.map(f => ({ path: f.path, bytes: () => textBytes.get(f.path) ?? this.#deps.docs.readBytes(f) })),
      delete: removed,
    });

    const stats = await this.repos.numstat(projectId, headSha, sha);
    const sections = await this.#sections(projectId, headSha, sha, changed, textBytes, prevTree, tree, snap.mainPath).catch(err => {
      log.warn('history: could not compute touched sections', { projectId, sha, err });
      return [] as string[];
    });

    const row: CommitRow = {
      project_id: projectId, sha, parent_sha: headSha, author_id: authorId, coauthor_ids: JSON.stringify(coauthorIds), trigger,
      label: opts.label ?? null, message: subject, sections: JSON.stringify(sections), files_changed: stats.filesChanged,
      additions: stats.additions, deletions: stats.deletions, created_at: createdAt, via_agent: pending.agent ? 1 : 0,
    };
    this.store.recordCommit(row, tree, { since: st.dirtySince, lastChangeAt: st.lastChangeAt, authors: st.authors, agent: st.agent });
    st.stale = false;
    const view = commitView(row);
    this.#publishCommit(projectId, view);
    if (opts.label && trigger === 'manual') {
      this.#postSystem(projectId, { type: 'version_labeled', projectId, sha, label: opts.label, by: opts.by ?? 0 });
    }
    await this.#maybeGc(projectId);
    return view;
  }

  /**
   * Sections touched in the changed .tex files (§7.4), from a zero-context diff of just those files, numbered
   * across the main file's include tree in each version. The new version's texts are all in `textBytes`; the
   * old one differs only in files whose blob changed or that are gone, whose old blobs are read from git.
   * The main file of the old version is taken to be today's (it rarely moves).
   */
  async #sections(projectId: number, from: string | null, to: string, changed: readonly SnapshotFile[],
                  textBytes: ReadonlyMap<string, Uint8Array>, prevTree: Readonly<Record<string, string>>,
                  tree: Readonly<Record<string, string>>, mainPath: string | null): Promise<string[]> {
    const tex = changed.filter(f => f.kind === 'text' && /\.tex$/i.test(f.path)).map(f => f.path);
    if (tex.length === 0) return [];
    const diffs: ParsedDiff[] = await this.repos.diff(projectId, from ?? EMPTY_TREE_SHA, to, { context: 0, renames: false, paths: tex });
    const isTex = (p: string) => /\.(tex|ltx|sty|cls|dtx)$/i.test(p);
    const oldOnly = Object.keys(prevTree).filter(p => isTex(p) && prevTree[p] !== tree[p]);
    const oldBlobs = await this.repos.blobs(projectId, oldOnly.map(p => prevTree[p]!));
    const dec = new TextDecoder();
    const newTexts = new Map<string, string>();
    const newTextOf = (p: string): string | null => {
      let t = newTexts.get(p);
      if (t === undefined) {
        const bytes = textBytes.get(p);
        if (bytes === undefined) return null;
        newTexts.set(p, (t = dec.decode(bytes)));
      }
      return t;
    };
    const oldTextOf = (p: string): string | null => {
      const sha = prevTree[p];
      if (sha === undefined) return null;
      if (sha === tree[p]) return newTextOf(p);
      const bytes = oldBlobs.get(sha);
      return bytes === undefined ? null : dec.decode(bytes);
    };
    const docs = {
      old: { mainPath, paths: new Set(Object.keys(prevTree)), textOf: oldTextOf },
      new: { mainPath, paths: new Set(Object.keys(tree)), textOf: newTextOf },
    };
    return touchedSections(diffs.filter(d => !d.binary && !d.tooLarge).map(d => {
      const path = d.entry.newPath ?? d.entry.oldPath!;
      const oldText = d.entry.oldPath === null ? null : oldTextOf(d.entry.oldPath);
      return {
        hunks: d.hunks, oldText, newText: newTextOf(path), oldPath: d.entry.oldPath, newPath: d.entry.newPath,
      };
    }), docs);
  }

  /** The git blob id of a snapshot file; binaries are read only when their content hash is new. */
  async #blobIdOf(f: SnapshotFile): Promise<string> {
    if (f.kind === 'text' && f.text !== undefined) return gitBlobSha(Buffer.from(f.text, 'utf8'));
    const cached = this.#blobIds.get(f.hash);
    if (cached) return cached;
    const id = gitBlobSha(await this.#deps.docs.readBytes(f));
    if (this.#blobIds.size >= BLOB_ID_CACHE_MAX) this.#blobIds.delete(this.#blobIds.keys().next().value!);
    this.#blobIds.set(f.hash, id);
    return id;
  }

  async #maybeGc(projectId: number): Promise<void> {
    const n = (this.#sinceGc.get(projectId) ?? 0) + 1;
    if (n < this.#opts.gcEvery) {
      this.#sinceGc.set(projectId, n);
      return;
    }
    this.#sinceGc.set(projectId, 0);
    await this.repos.gcAuto(projectId).catch(err => log.warn('history: git gc --auto failed', { projectId, err }));
  }

  #headView(projectId: number): T.CommitView | null {
    const head = this.store.head(projectId);
    const row = head === null ? undefined : this.store.commit(projectId, head);
    return row ? commitView(row) : null;
  }

  #publishCommit(projectId: number, commit: T.CommitView): void {
    this.#deps.events.publish({ type: 'history.commit', projectId, commit }, { kind: 'project', projectId });
  }

  /** A system line in the paper topic (DESIGN §4.8). Channels being unavailable never fails a history operation. */
  #postSystem(projectId: number, ev: T.SystemEvent): void {
    try {
      const topicId = this.#deps.projects.topicIdOf(projectId);
      if (topicId !== null) this.#deps.channels.postSystem(topicId, ev);
    } catch (err) {
      log.warn('history: could not post the system message', { projectId, type: ev.type, err });
    }
  }

  // =================================================================================================
  // Dirty tracking and timers
  // =================================================================================================

  #blankState(): ProjectState {
    return { dirtySince: null, lastChangeAt: null, authors: new Map(), agent: false, inflight: null, stale: false, idleTimer: null };
  }

  #state(projectId: number): ProjectState {
    let st = this.#states.get(projectId);
    if (!st) {
      st = this.#blankState();
      const row = this.store.state(projectId);
      if (row) {
        st.dirtySince = row.dirty_since;
        st.lastChangeAt = row.last_change_at;
        st.authors = parseAuthors(row.dirty_authors);
        st.agent = row.dirty_agent === 1;
      }
      this.#states.set(projectId, st);
    }
    return st;
  }

  #onChange(ev: { projectId: number; userId: number | null; chars: number; reason: ChangeOrigin['reason'] }): void {
    if (this.#closed) return;
    const st = this.#state(ev.projectId);
    const now = this.#now();
    st.dirtySince ??= now;
    st.lastChangeAt = now;
    // A tree change (upload, rename) has no characters but still credits the person who made it. A push's
    // writes are content of the pushed commits, not of the next snapshot: they mark the project dirty (in case
    // the push does not complete) but credit nobody; a completed push clears what it brought (#finishPush).
    if (ev.userId !== null && ev.reason !== 'push') st.authors.set(ev.userId, (st.authors.get(ev.userId) ?? 0) + Math.max(1, ev.chars));
    if (ev.reason === 'agent') st.agent = true;
    st.stale = true;
    this.#armIdle(ev.projectId, st);
  }

  /** Lazily debounced: one timer per dirty project, re-armed for the remaining time when it fires early. */
  #armIdle(projectId: number, st: ProjectState, delay?: number): void {
    if (st.idleTimer || this.#closed) return;
    const idleMs = this.#deps.settings.get().history.idleSnapshotMs;
    st.idleTimer = setTimeout(() => {
      st.idleTimer = null;
      if (this.#closed || this.#states.get(projectId) !== st || st.dirtySince === null) return;
      const due = (st.lastChangeAt ?? st.dirtySince) + this.#deps.settings.get().history.idleSnapshotMs;
      const wait = due - this.#now();
      if (wait > 0) {
        this.#armIdle(projectId, st, wait);
        return;
      }
      this.snapshot(projectId, 'idle').catch(err => log.error('history: idle snapshot failed', { projectId, err }));
    }, delay ?? idleMs);
    st.idleTimer.unref?.();
  }

  /** Re-arms every pending idle timer for the time left under the current idleSnapshotMs. */
  #rearmIdle(): void {
    const idleMs = this.#deps.settings.get().history.idleSnapshotMs;
    const now = this.#now();
    for (const [projectId, st] of this.#states) {
      if (!st.idleTimer) continue;
      clearTimeout(st.idleTimer);
      st.idleTimer = null;
      const last = st.lastChangeAt ?? st.dirtySince ?? now;
      this.#armIdle(projectId, st, Math.max(0, last + idleMs - now));
    }
  }

  #intervalSweep(): void {
    const max = this.#deps.settings.get().history.maxSnapshotIntervalMs;
    const now = this.#now();
    for (const [projectId, st] of this.#states) {
      // A running snapshot has taken the dirty state (dirtySince is null then); `#intervalQueued` keeps a
      // slow repository from collecting one queued interval snapshot per sweep.
      if (st.dirtySince === null || now - st.dirtySince < max || this.#intervalQueued.has(projectId)) continue;
      this.#intervalQueued.add(projectId);
      this.snapshot(projectId, 'interval')
        .catch(err => log.error('history: interval snapshot failed', { projectId, err }))
        .finally(() => this.#intervalQueued.delete(projectId));
    }
  }

  /** Writes changed dirty state to history_state (every 10 s, and at shutdown). */
  #flushAll(): void {
    for (const [projectId, st] of this.#states) {
      if (st.stale) this.#saveDirty(projectId, st);
      this.#maybeForget(projectId, st);
    }
  }

  /** Persists the dirty state, counting a running snapshot's share as still dirty (it may yet fail). */
  #saveDirty(projectId: number, st: ProjectState): void {
    const authors = new Map(st.authors);
    if (st.inflight) addWeights(authors, st.inflight.authors);
    try {
      this.store.saveDirty(projectId, minNullable(st.dirtySince, st.inflight?.since ?? null), st.lastChangeAt, authors,
        st.agent || (st.inflight?.agent ?? false));
      st.stale = st.inflight !== null;
    } catch (err) {
      // e.g. the project row is gone (purged, or a change event for a project this database never had).
      log.warn('history: could not save the dirty state', { projectId, err });
      st.stale = false;
    }
  }

  /** Clean projects are dropped from memory (history_state has everything about them). */
  #maybeForget(projectId: number, st: ProjectState): void {
    if (st.dirtySince === null && st.inflight === null && !st.stale && st.idleTimer === null && !this.#lock.busy(projectId)) {
      this.#states.delete(projectId);
    }
  }

  #every(ms: number, fn: () => void): ReturnType<typeof setInterval> {
    const t = setInterval(() => {
      try {
        fn();
      } catch (err) {
        log.error('history: timer task failed', { err });
      }
    }, ms);
    t.unref?.();
    return t;
  }
}

/**
 * The environment that reads a push's objects in its pre-receive hook: they sit in the quarantine directory
 * git made under the repository's objects/ until the hook says yes. Anything else is refused.
 */
function quarantineEnv(repo: string, quarantine: string | null): Record<string, string> {
  if (quarantine === null) return {};
  const objects = realpathSync(join(repo, 'objects'));
  let dir: string;
  try {
    dir = realpathSync(resolve(repo, quarantine));
  } catch {
    throw new PushRefused('推送的数据不完整，请重试');
  }
  if (!dir.startsWith(objects + sep) || !basename(dir).startsWith('tmp_objdir-incoming-')) {
    throw new PushRefused('推送的数据不在预期的位置，已拒绝');
  }
  return { GIT_OBJECT_DIRECTORY: dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
}
