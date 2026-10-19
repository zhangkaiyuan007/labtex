// Build directories and the `compiles` table (ARCH §6.3, §6.12): finalizing a build, the cache lookup,
// the retention policy, startup cleanup and the one artifact path check every download and SyncTeX query
// goes through.
//
// Layout: $dataDir/builds/<projectId>/<buildId>/ (2770, files 0660; core's umask is 0077, so every mode
// is set with chmod). The worker writes the engine's outputs into `<buildId>.tmp/`; core adds
//   log.json    the ParsedLog (§6.13)
//   meta.json   the BuildView
//   files.json  snapshot path → fileId (SyncTeX and log entries map back to project files with it)
// and renames the directory to `<buildId>` — a build directory either is complete or does not exist.
// The `compiles` row is inserted after the rename; its `view` column (migration 0401) keeps the whole
// BuildView, so the build list and the cache still answer after the directory has been pruned.

import { randomInt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  BUILD_ID_RE, type ArtifactName, type BuildView, type Compiler, type ParsedLog, type Stage, type Trigger,
} from '@labtex/shared';
import type { Db } from '../contracts.ts';
import { log } from '../log.ts';
import type { CacheHits } from './scheduler.ts';

export const BUILDS_DIR_MODE = 0o2770;
export const BUILD_FILE_MODE = 0o660;

export const ARTIFACT_NAMES: readonly ArtifactName[] = [
  'output.pdf', 'output.log', 'log.json', 'output.synctex.gz', 'output.blg', 'output.aux', 'output.bbl',
];

/** outcome_reason values that never answer from the cache (§6.3 rule 2): resource limits, and memoize's extern pages. */
export const UNCACHEABLE_REASONS: ReadonlySet<string> = new Set(['oom', 'killed', 'output_too_large', 'memoize_externs']);

/** Outcomes a request of this trigger accepts from the cache (§6.3 rule 2). */
export function cacheableOutcomes(trigger: Trigger): ReadonlySet<BuildView['outcome']> {
  return trigger === 'manual' ? new Set(['ok', 'errors']) : new Set(['ok', 'errors', 'failed']);
}

const isArtifactName = (v: unknown): v is ArtifactName => (ARTIFACT_NAMES as readonly unknown[]).includes(v);

/** `Date.now().toString(36) + '-' + 4 base-36 characters` (§6.12 rule 5): sorts by time. */
export function newBuildId(now: number): string {
  let rand = '';
  for (let i = 0; i < 4; i++) rand += randomInt(36).toString(36);
  return `${now.toString(36)}-${rand}`;
}

interface CompileRow {
  build_id: string; project_id: number; cache_key: string; stage: Stage; trigger: Trigger; requested_by: string;
  engine: string; compiler: Compiler; main_path: string; format_state: BuildView['formatState']; cold_start: number;
  outcome: BuildView['outcome']; outcome_reason: string | null; has_pdf: number; error_count: number; warning_count: number;
  pdf_size: number | null; queued_at: number; started_at: number; finished_at: number; artifacts: string; view: string | null;
}

const ROW_COLUMNS = `build_id, project_id, cache_key, stage, trigger, requested_by, engine, compiler, main_path, format_state, cold_start,
  outcome, outcome_reason, has_pdf, error_count, warning_count, pdf_size, queued_at, started_at, finished_at, artifacts, view`;

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** The row's BuildView; `artifacts` always from its column (pruning empties it). */
function viewOf(r: CompileRow): BuildView {
  const artifacts = parseJson<unknown[]>(r.artifacts, []).filter(isArtifactName);
  const stored = parseJson<BuildView | null>(r.view, null);
  if (stored) return { ...stored, artifacts };
  // Rows without a view (written before migration 0401): rebuild what the columns hold.
  return {
    buildId: r.build_id, projectId: r.project_id, stage: r.stage, trigger: r.trigger,
    requestedBy: parseJson<number[]>(r.requested_by, []), outcome: r.outcome, outcomeReason: r.outcome_reason,
    hasPdf: r.has_pdf === 1, errors: r.error_count, warnings: r.warning_count, pageCount: null, timeoutMs: 0,
    engineImpl: r.engine, compiler: r.compiler, mainPath: r.main_path, formatState: r.format_state, memoize: false,
    coldStart: r.cold_start === 1, cacheKey: r.cache_key, cacheHit: false, queuedMs: Math.max(0, r.started_at - r.queued_at),
    durationMs: Math.max(0, r.finished_at - r.started_at), finishedAt: r.finished_at, snapshotAt: r.started_at,
    pdfSize: r.pdf_size, artifacts, firstError: null,
  };
}

export interface FinalizeInput {
  view: BuildView;
  /** null = no log.json (the build has no output.log and nothing to say). */
  log: ParsedLog | null;
  fileIds: Readonly<Record<string, number>>;
  queuedAt: number;
  startedAt: number;
  timings: unknown;
}

export class BuildStore {
  /** $dataDir/builds */
  readonly root: string;
  readonly #db: Db;

  constructor(db: Db, dataDir: string) {
    this.#db = db;
    this.root = join(dataDir, 'builds');
  }

  /**
   * Startup: creates builds/ with its mode and removes what a crash left behind (§6.12 rule 4) — every
   * `*.tmp` directory (a finalized build never has one) and every directory without a `compiles` row
   * that still lists artifacts. The other way round, a row that lists artifacts whose directory is gone
   * (builds/ cleaned up by hand, a restore by an older CLI that kept the rows) has them forgotten, so the
   * build is no cache hit and its PDF no 404 behind a ✓ (final review). Synchronous, so it is over before
   * the first job can create a new `.tmp`.
   */
  init(): { removed: number; forgotten: number } {
    mkdirSync(this.root, { recursive: true });
    chmodSync(this.root, BUILDS_DIR_MODE);
    let forgotten = 0;
    for (const r of this.#db.all<{ id: number; project_id: number; build_id: string }>(
      `SELECT id, project_id, build_id FROM compiles WHERE artifacts <> '[]'`)) {
      if (existsSync(this.buildDir(r.project_id, r.build_id))) continue;
      this.#db.run(`UPDATE compiles SET artifacts = '[]' WHERE id = ?`, r.id);
      forgotten++;
    }
    if (forgotten) log.warn('compile: build directories missing on disk; their artifacts are forgotten', { forgotten });
    let removed = 0;
    for (const p of readdirSync(this.root, { withFileTypes: true })) {
      const projectDir = join(this.root, p.name);
      if (!p.isDirectory() || !/^[1-9]\d*$/.test(p.name)) continue;
      const projectId = Number(p.name);
      const live = new Set(this.#db.all<{ build_id: string }>(
        `SELECT build_id FROM compiles WHERE project_id = ? AND artifacts <> '[]'`, projectId).map(r => r.build_id));
      for (const b of readdirSync(projectDir, { withFileTypes: true })) {
        if (b.name.endsWith('.tmp') || (BUILD_ID_RE.test(b.name) && !live.has(b.name))) {
          rmSync(join(projectDir, b.name), { recursive: true, force: true });
          removed++;
        }
      }
      if (live.size === 0 && readdirSync(projectDir).length === 0) rmSync(projectDir, { recursive: true, force: true });
    }
    if (removed) log.info('compile: removed leftover build directories', { removed });
    return { removed, forgotten };
  }

  projectDir(projectId: number): string {
    return join(this.root, String(projectId));
  }

  /** JobRequest.outDir: relative to buildsDir (§6.6). */
  outDirRel(projectId: number, buildId: string): string {
    return `${projectId}/${buildId}.tmp`;
  }

  tmpDir(projectId: number, buildId: string): string {
    return join(this.root, this.outDirRel(projectId, buildId));
  }

  buildDir(projectId: number, buildId: string): string {
    return join(this.projectDir(projectId), buildId);
  }

  /** builds/<projectId>/ with the group-writable mode, so the worker can create `<buildId>.tmp` in it. */
  async ensureProjectDir(projectId: number): Promise<void> {
    const dir = this.projectDir(projectId);
    if (existsSync(dir)) return;
    await mkdir(dir, { recursive: true });
    await chmod(dir, BUILDS_DIR_MODE);
  }

  /**
   * Finalizes a build (§6.12 rule 2): writes log.json, meta.json and files.json into the worker's
   * `.tmp` directory, renames it, then inserts the `compiles` row. A build whose job never produced a
   * directory (worker down, a refused request) gets the row only, with no artifacts.
   */
  async finalize(f: FinalizeInput): Promise<BuildView> {
    const { projectId, buildId } = f.view;
    const tmp = this.tmpDir(projectId, buildId);
    let view = f.view;
    if (existsSync(tmp)) {
      const artifacts = [...view.artifacts];
      if (f.log) {
        await writeOwn(join(tmp, 'log.json'), JSON.stringify(f.log));
        if (!artifacts.includes('log.json')) artifacts.push('log.json');
      }
      view = { ...view, artifacts: ARTIFACT_NAMES.filter(n => artifacts.includes(n)) };
      await writeOwn(join(tmp, 'files.json'), JSON.stringify(f.fileIds));
      await writeOwn(join(tmp, 'meta.json'), JSON.stringify(view));
      await chmod(tmp, BUILDS_DIR_MODE).catch(() => {});
      await rename(tmp, this.buildDir(projectId, buildId));
    } else {
      view = { ...view, artifacts: [] };
    }
    this.#db.run(
      `INSERT INTO compiles(project_id, build_id, cache_key, stage, trigger, requested_by, engine, compiler, main_path, format_state,
         cold_start, outcome, outcome_reason, has_pdf, error_count, warning_count, pdf_size, queued_at, started_at, finished_at,
         timings, artifacts, view)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      projectId, buildId, view.cacheKey, view.stage, view.trigger, JSON.stringify(view.requestedBy), view.engineImpl, view.compiler,
      view.mainPath, view.formatState, view.coldStart ? 1 : 0, view.outcome, view.outcomeReason, view.hasPdf ? 1 : 0, view.errors,
      view.warnings, view.pdfSize, f.queuedAt, f.startedAt, view.finishedAt, JSON.stringify(f.timings ?? {}),
      JSON.stringify(view.artifacts), JSON.stringify(view));
    return view;
  }

  /**
   * The newest cacheable fast and full builds for `key` (§6.3): artifacts still on disk, an outcome the
   * trigger accepts, and not a resource-limit or memoize-extern result.
   */
  cacheHits(projectId: number, key: string, trigger: Trigger): CacheHits {
    const outcomes = cacheableOutcomes(trigger);
    const hits: CacheHits = { fast: null, full: null };
    const rows = this.#db.all<CompileRow>(
      `SELECT ${ROW_COLUMNS} FROM compiles WHERE project_id = ? AND cache_key = ? AND artifacts <> '[]' ORDER BY id DESC LIMIT 50`,
      projectId, key);
    for (const r of rows) {
      if (!outcomes.has(r.outcome) || (r.outcome_reason !== null && UNCACHEABLE_REASONS.has(r.outcome_reason))) continue;
      if (hits[r.stage]) continue;
      hits[r.stage] = viewOf(r);
      if (hits.fast && hits.full) break;
    }
    return hits;
  }

  /** The newest build a project shows (a preempted background build is nobody's result, §6.4). */
  lastBuild(projectId: number): BuildView | null {
    const r = this.#db.get<CompileRow>(
      `SELECT ${ROW_COLUMNS} FROM compiles WHERE project_id = ?
         AND NOT (outcome = 'cancelled' AND coalesce(outcome_reason, '') = 'preempted')
       ORDER BY id DESC LIMIT 1`, projectId);
    return r ? viewOf(r) : null;
  }

  /** The last full build with outcome ok | errors: finish time and duration (§6.4 est and staleFull). */
  lastFullOk(projectId: number): { finishedAt: number; durationMs: number } | null {
    const r = this.#db.get<CompileRow>(
      `SELECT ${ROW_COLUMNS} FROM compiles WHERE project_id = ? AND stage = 'full' AND outcome IN ('ok', 'errors')
       ORDER BY id DESC LIMIT 1`, projectId);
    if (!r) return null;
    const v = viewOf(r);
    return { finishedAt: v.finishedAt, durationMs: v.durationMs };
  }

  /** GET …/builds: newest first. */
  list(projectId: number, limit: number): BuildView[] {
    return this.#db.all<CompileRow>(
      `SELECT ${ROW_COLUMNS} FROM compiles WHERE project_id = ? ORDER BY id DESC LIMIT ?`, projectId, limit).map(viewOf);
  }

  get(projectId: number, buildId: string): BuildView | null {
    if (!BUILD_ID_RE.test(buildId)) return null;
    const r = this.#db.get<CompileRow>(`SELECT ${ROW_COLUMNS} FROM compiles WHERE project_id = ? AND build_id = ?`, projectId, buildId);
    return r ? viewOf(r) : null;
  }

  /** By buildId alone (failure periods keep only the id). */
  byId(buildId: string): BuildView | null {
    const r = this.#db.get<CompileRow>(`SELECT ${ROW_COLUMNS} FROM compiles WHERE build_id = ?`, buildId);
    return r ? viewOf(r) : null;
  }

  /**
   * The one check behind downloads and SyncTeX (§6.12 rule 3): the buildId has the right shape, the
   * build belongs to the project and still lists `name`, and the resolved path stays inside the
   * project's build directory. null = 404.
   */
  artifactPath(projectId: number, buildId: string, name: string): string | null {
    if (!Number.isSafeInteger(projectId) || projectId <= 0 || !BUILD_ID_RE.test(buildId) || !isArtifactName(name)) return null;
    const r = this.#db.get<{ artifacts: string }>(
      `SELECT artifacts FROM compiles WHERE project_id = ? AND build_id = ?`, projectId, buildId);
    if (!r || !parseJson<unknown[]>(r.artifacts, []).includes(name)) return null;
    const base = this.projectDir(projectId) + sep;
    const path = resolve(base, buildId, name);
    return path.startsWith(base) ? path : null;
  }

  /** Snapshot path → fileId of a finalized build ({} when unknown). */
  async fileIds(projectId: number, buildId: string): Promise<Record<string, number>> {
    try {
      const v = JSON.parse(await readFile(join(this.buildDir(projectId, buildId), 'files.json'), 'utf8')) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, number>;
    } catch {
      // pruned, or written by an older core
    }
    return {};
  }

  /**
   * Retention (§6.12 rule 4): the newest `keep` build directories stay, and so does the newest ok/errors
   * build of each stage; older directories are deleted and their rows' artifacts set to '[]'.
   * Returns the pruned buildIds.
   */
  async prune(projectId: number, keep: number): Promise<string[]> {
    const rows = this.#db.all<{ build_id: string; stage: Stage; outcome: BuildView['outcome'] }>(
      `SELECT build_id, stage, outcome FROM compiles WHERE project_id = ? AND artifacts <> '[]' ORDER BY id DESC`, projectId);
    const kept = new Set(rows.slice(0, Math.max(1, keep)).map(r => r.build_id));
    for (const stage of ['fast', 'full'] as const) {
      const good = rows.find(r => r.stage === stage && (r.outcome === 'ok' || r.outcome === 'errors'));
      if (good) kept.add(good.build_id);
    }
    const pruned = rows.filter(r => !kept.has(r.build_id)).map(r => r.build_id);
    for (const buildId of pruned) {
      this.#db.run(`UPDATE compiles SET artifacts = '[]' WHERE project_id = ? AND build_id = ?`, projectId, buildId);
      await rm(this.buildDir(projectId, buildId), { recursive: true, force: true });
    }
    return pruned;
  }

  /** Deletes all of a project's build directories (the project is being purged). */
  async removeProject(projectId: number): Promise<void> {
    await rm(this.projectDir(projectId), { recursive: true, force: true });
  }

  /** Median duration of the project's successful builds per compiler, for the "could use pdflatex" hint (§6.13). */
  medianDurations(projectId: number, stage: Stage): Partial<Record<Compiler, number>> {
    const rows = this.#db.all<{ compiler: Compiler; d: number }>(
      `SELECT compiler, finished_at - started_at AS d FROM compiles
       WHERE project_id = ? AND stage = ? AND outcome = 'ok' ORDER BY id DESC LIMIT 200`, projectId, stage);
    const by = new Map<Compiler, number[]>();
    for (const r of rows) by.set(r.compiler, [...(by.get(r.compiler) ?? []), r.d]);
    const out: Partial<Record<Compiler, number>> = {};
    for (const [c, ds] of by) {
      const s = ds.sort((a, b) => a - b);
      const m = s.length >> 1;
      out[c] = s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
    }
    return out;
  }
}

/** A file core writes into a build directory: 0660, like the worker's (§3.1). */
async function writeOwn(path: string, text: string): Promise<void> {
  await writeFile(path, text, { mode: BUILD_FILE_MODE });
  await chmod(path, BUILD_FILE_MODE);
}
