// BuildStore (ARCH §6.3 cache rules, §6.12 finalize / retention / startup cleanup / artifact paths) on a
// real SQLite database in a temporary data directory.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILD_ID_RE, type BuildView, type CompileOutcome, type Stage, type Trigger } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { migrate, openDb, type SqliteDb } from '../db/index.ts';
import { insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { BuildStore, cacheableOutcomes, newBuildId, UNCACHEABLE_REASONS } from './buildstore.ts';

let dir: string;
let db: SqliteDb;
let store: BuildStore;
let projectId: number;
let otherProjectId: number;
let clock = 1_800_000_000_000;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'labtex-buildstore-'));
  db = openDb(join(dir, 'labtex.db'));
  migrate(db);
  const u = insertUser(db, {});
  const c = insertChannel(db, u.id, {});
  projectId = (await insertProject(db, u.id, { channelId: c.id, files: { 'main.tex': 'x' } })).id;
  otherProjectId = (await insertProject(db, u.id, { channelId: c.id, files: { 'main.tex': 'y' } })).id;
  store = new BuildStore(db, dir);
  store.init();
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function view(p: Partial<BuildView> = {}): BuildView {
  clock += 1000;
  return {
    buildId: newBuildId(clock), projectId, stage: 'full', trigger: 'manual', requestedBy: [1], outcome: 'ok', outcomeReason: null,
    hasPdf: true, errors: 0, warnings: 0, pageCount: 1, timeoutMs: 1000, engineImpl: 'fake-1', compiler: 'pdflatex', mainPath: 'main.tex',
    formatState: 'disabled', memoize: false, coldStart: false, cacheKey: 'K', cacheHit: false, queuedMs: 0, durationMs: 100,
    finishedAt: clock, snapshotAt: clock - 200, pdfSize: 3, artifacts: ['output.pdf', 'output.log'], firstError: null, ...p,
  };
}

/** A finished build as the worker leaves it (a .tmp directory with its outputs), finalized. */
async function build(p: Partial<BuildView> = {}): Promise<BuildView> {
  const v = view(p);
  await store.ensureProjectDir(v.projectId);
  const tmp = store.tmpDir(v.projectId, v.buildId);
  mkdirSync(tmp);
  for (const a of v.artifacts) writeFileSync(join(tmp, a), a);
  return store.finalize({ view: v, log: { entries: [], errors: v.errors, warnings: 0, typesetting: 0, truncated: false, rawBytes: 0 },
    fileIds: { 'main.tex': 7 }, queuedAt: v.finishedAt - 300, startedAt: v.finishedAt - 200, timings: { totalMs: 100 } });
}

describe('finalize', () => {
  test('writes log.json, meta.json and files.json, renames the directory, inserts the row with the full view', async () => {
    const b = await build();
    const d = store.buildDir(projectId, b.buildId);
    expect(existsSync(store.tmpDir(projectId, b.buildId))).toBe(false);
    expect(b.artifacts).toEqual(['output.pdf', 'output.log', 'log.json']);
    expect(JSON.parse(readFileSync(join(d, 'meta.json'), 'utf8'))).toEqual(b);
    expect(await store.fileIds(projectId, b.buildId)).toEqual({ 'main.tex': 7 });
    expect(statSync(join(d, 'log.json')).mode & 0o777).toBe(0o660);
    expect(statSync(store.root).mode & 0o7777).toBe(0o2770);
    expect(store.get(projectId, b.buildId)).toEqual(b);
    expect(store.list(projectId, 10)).toEqual([b]);
    expect(store.lastBuild(projectId)).toEqual(b);
    expect(store.lastFullOk(projectId)).toEqual({ finishedAt: b.finishedAt, durationMs: 100 });
  });

  test('a job without a directory gets a row and no artifacts', async () => {
    const v = view({ outcome: 'internal', outcomeReason: 'worker_down', hasPdf: false });
    const b = await store.finalize({ view: v, log: null, fileIds: {}, queuedAt: 0, startedAt: 0, timings: {} });
    expect(b.artifacts).toEqual([]);
    expect(store.get(projectId, b.buildId)).toMatchObject({ outcome: 'internal', artifacts: [] });
  });

  test('buildIds sort by time and match BUILD_ID_RE', () => {
    const a = newBuildId(1_700_000_000_000);
    const b = newBuildId(1_700_000_000_001);
    expect(a).toMatch(BUILD_ID_RE);
    expect(a < b).toBe(true);
  });

  test('a preempted background build is not a project’s last build', async () => {
    const ok = await build({ stage: 'fast' });
    await build({ trigger: 'background', outcome: 'cancelled', outcomeReason: 'preempted', hasPdf: false, artifacts: [] });
    expect(store.lastBuild(projectId)?.buildId).toBe(ok.buildId);
  });
});

describe('cache lookup (§6.3)', () => {
  test('outcome rules per trigger; timeout/cancelled/internal never; resource limits and memoize externs never', async () => {
    expect([...cacheableOutcomes('manual')].sort()).toEqual(['errors', 'ok']);
    expect([...cacheableOutcomes('auto')].sort()).toEqual(['errors', 'failed', 'ok']);
    expect([...cacheableOutcomes('background')].sort()).toEqual(['errors', 'failed', 'ok']);
    expect([...UNCACHEABLE_REASONS].sort()).toEqual(['killed', 'memoize_externs', 'oom', 'output_too_large']);

    const cases: Array<{ outcome: CompileOutcome; reason?: string; manual: boolean; auto: boolean }> = [
      { outcome: 'ok', manual: true, auto: true },
      { outcome: 'errors', manual: true, auto: true },
      { outcome: 'failed', manual: false, auto: true },
      { outcome: 'timeout', manual: false, auto: false },
      { outcome: 'cancelled', manual: false, auto: false },
      { outcome: 'internal', manual: false, auto: false },
      { outcome: 'failed', reason: 'oom', manual: false, auto: false },
      { outcome: 'failed', reason: 'killed', manual: false, auto: false },
      { outcome: 'failed', reason: 'output_too_large', manual: false, auto: false },
      { outcome: 'ok', reason: 'memoize_externs', manual: false, auto: false },
      { outcome: 'errors', reason: 'memoize_externs', manual: false, auto: false },
    ];
    for (const [i, c] of cases.entries()) {
      const key = `K${i}`;
      const b = await build({ cacheKey: key, outcome: c.outcome, outcomeReason: c.reason ?? null });
      const hit = (t: Trigger) => store.cacheHits(projectId, key, t).full?.buildId === b.buildId;
      expect({ i, manual: hit('manual'), auto: hit('auto'), background: hit('background') })
        .toEqual({ i, manual: c.manual, auto: c.auto, background: c.auto });
    }
  });

  test('newest per stage; other projects, other keys and pruned builds do not count', async () => {
    const f1 = await build({ stage: 'fast' });
    const f2 = await build({ stage: 'fast' });
    const full = await build({ stage: 'full' });
    await build({ projectId: otherProjectId, stage: 'full', cacheKey: 'K' });
    await build({ stage: 'full', cacheKey: 'other' });
    expect(store.cacheHits(projectId, 'K', 'manual')).toEqual({ fast: f2, full });
    db.run(`UPDATE compiles SET artifacts = '[]' WHERE build_id = ?`, f2.buildId);
    expect(store.cacheHits(projectId, 'K', 'manual').fast?.buildId).toBe(f1.buildId);
    expect(store.cacheHits(projectId, 'nothing', 'auto')).toEqual({ fast: null, full: null });
  });
});

describe('artifact paths (§6.12 rule 3)', () => {
  test('format, ownership, listed artifact and containment are all required', async () => {
    const b = await build();
    expect(store.artifactPath(projectId, b.buildId, 'output.pdf')).toBe(join(store.buildDir(projectId, b.buildId), 'output.pdf'));
    expect(store.artifactPath(projectId, b.buildId, 'log.json')).not.toBeNull();
    expect(store.artifactPath(projectId, b.buildId, 'output.bbl')).toBeNull();          // not produced
    expect(store.artifactPath(projectId, b.buildId, 'meta.json')).toBeNull();           // not an artifact
    expect(store.artifactPath(otherProjectId, b.buildId, 'output.pdf')).toBeNull();     // another project
    expect(store.artifactPath(projectId, `../${otherProjectId}/${b.buildId}`, 'output.pdf')).toBeNull();
    expect(store.artifactPath(projectId, 'nope', 'output.pdf')).toBeNull();
    expect(store.artifactPath(0, b.buildId, 'output.pdf')).toBeNull();
  });
});

describe('retention and startup cleanup (§6.12 rule 4)', () => {
  test('keeps the newest N plus the newest ok/errors build of each stage', async () => {
    const goodFast = await build({ stage: 'fast', outcome: 'errors' });
    const goodFull = await build({ stage: 'full' });
    const failed: BuildView[] = [];
    for (let i = 0; i < 4; i++) failed.push(await build({ stage: (i % 2 ? 'fast' : 'full') as Stage, outcome: 'failed', hasPdf: false }));
    const pruned = await store.prune(projectId, 2);
    expect(pruned.sort()).toEqual([failed[0]!.buildId, failed[1]!.buildId].sort());
    const kept = store.list(projectId, 10).filter(b => b.artifacts.length).map(b => b.buildId);
    expect(kept.sort()).toEqual([goodFast.buildId, goodFull.buildId, failed[2]!.buildId, failed[3]!.buildId].sort());
    for (const id of pruned) expect(existsSync(store.buildDir(projectId, id))).toBe(false);
    expect(store.list(projectId, 10)).toHaveLength(6);                                  // rows stay
  });

  test('init removes .tmp directories and directories without a live row, and empty project directories', async () => {
    const b = await build();
    const pdir = store.projectDir(projectId);
    mkdirSync(join(pdir, `${newBuildId(clock + 5)}.tmp`));
    mkdirSync(join(pdir, newBuildId(clock + 6)));
    mkdirSync(join(store.root, '999'));
    mkdirSync(join(store.root, '999', newBuildId(clock + 7)));
    mkdirSync(join(store.root, 'not-a-project'));
    const fresh = new BuildStore(db, dir);
    expect(fresh.init()).toEqual({ removed: 3, forgotten: 0 });
    expect(existsSync(store.buildDir(projectId, b.buildId))).toBe(true);
    expect(existsSync(join(store.root, '999'))).toBe(false);
    expect(existsSync(join(store.root, 'not-a-project'))).toBe(true);
  });

  test('init forgets the artifacts of rows whose build directory is gone (builds/ cleaned by hand): no cache hit, no 404 PDF', async () => {
    const kept = await build();
    const gone = await build();
    rmSync(store.buildDir(projectId, gone.buildId), { recursive: true, force: true });
    const fresh = new BuildStore(db, dir);
    expect(fresh.init()).toEqual({ removed: 0, forgotten: 1 });
    expect(fresh.byId(gone.buildId)?.artifacts).toEqual([]);
    expect(fresh.artifactPath(projectId, gone.buildId, 'output.pdf')).toBeNull();
    expect(fresh.byId(kept.buildId)?.artifacts).toContain('output.pdf');
    // The whole of builds/ gone: every row is forgotten, and the directory is made again.
    rmSync(store.root, { recursive: true, force: true });
    expect(new BuildStore(db, dir).init()).toEqual({ removed: 0, forgotten: 1 });
    expect(existsSync(store.root)).toBe(true);
  });
});
