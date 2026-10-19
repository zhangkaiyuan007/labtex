// Failure cards (ARCH §6.13) without a server: Episodes on a real database with a recording host.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RUNTIME_SETTINGS, type BuildView, type RuntimeSettings, type SystemEvent } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { migrate, openDb, type SqliteDb } from '../db/index.ts';
import { setLogLevel } from '../log.ts';
import { insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { countsAsFailure, countsAsRecovery, Episodes, systemKeyOf } from './episodes.ts';

type Card = Extract<SystemEvent, { type: 'compile_failed' }>;

let dir: string;
let db: SqliteDb;
let pid: number;
let now: number;
let channels: RuntimeSettings['channels'];
let posted: Array<{ key: string; topicId: number; ev: Card }>;
let builds: Map<string, BuildView>;
let topicId: number | null;
let failPosting: boolean;
let seq = 0;

function build(p: Partial<BuildView>): BuildView {
  const b: BuildView = {
    buildId: `b${String(++seq).padStart(7, '0')}-abcd`, projectId: pid, stage: 'full', trigger: 'background', requestedBy: [7],
    outcome: 'errors', outcomeReason: null, hasPdf: true, errors: 1, warnings: 0, pageCount: 1, timeoutMs: 1, engineImpl: 'fake-1',
    compiler: 'pdflatex', mainPath: 'main.tex', formatState: 'disabled', memoize: false, coldStart: false, cacheKey: 'k', cacheHit: false,
    queuedMs: 0, durationMs: 1, finishedAt: now, snapshotAt: now, pdfSize: 1, artifacts: [],
    firstError: { path: 'main.tex', fileId: 1, line: 3, message: 'Undefined control sequence.' }, ...p,
  };
  builds.set(b.buildId, b);
  return b;
}

function episodes(): Episodes {
  return new Episodes({
    db, now: () => now, settings: () => channels, topicIdOf: () => topicId,
    upsertSystem: (key, t, ev) => {
      if (failPosting) throw new Error('channels unavailable');
      posted.push({ key, topicId: t, ev: ev as Card });
    },
    lastEditorId: () => 42,
    build: id => builds.get(id) ?? null,
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'labtex-episodes-'));
  db = openDb(join(dir, 'labtex.db'));
  migrate(db);
  const u = insertUser(db, {});
  const c = insertChannel(db, u.id, {});
  pid = (await insertProject(db, u.id, { channelId: c.id, files: { 'main.tex': 'x' } })).id;
  now = 1_800_000_000_000;
  channels = { ...DEFAULT_RUNTIME_SETTINGS.channels };
  posted = [];
  builds = new Map();
  topicId = 55;
  failPosting = false;
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('which builds count', () => {
  test('failures: errors | failed of a full or a manual build; recovery: a full ok', () => {
    expect(countsAsFailure(build({ stage: 'fast', trigger: 'auto' }))).toBe(false);
    expect(countsAsFailure(build({ stage: 'fast', trigger: 'manual' }))).toBe(true);
    expect(countsAsFailure(build({ stage: 'full', trigger: 'auto', outcome: 'failed' }))).toBe(true);
    expect(countsAsFailure(build({ outcome: 'timeout' }))).toBe(false);
    expect(countsAsRecovery(build({ outcome: 'ok' }))).toBe(true);
    expect(countsAsRecovery(build({ stage: 'fast', outcome: 'ok', trigger: 'manual' }))).toBe(false);
    expect(countsAsRecovery(build({ outcome: 'errors' }))).toBe(false);
  });
});

describe('background failures wait for compileFailureCardAfterMs', () => {
  test('a background failure opens the period without a card; one after the threshold posts it', () => {
    const e = episodes();
    const first = build({});
    e.onBuild(first);
    expect(posted).toEqual([]);
    expect(db.get(`SELECT since, rev, system_key FROM compile_episodes WHERE project_id = ?`, pid))
      .toEqual({ since: first.finishedAt, rev: 0, system_key: systemKeyOf(pid, first.finishedAt) });
    now += 60_000;
    e.onBuild(build({}));
    expect(posted).toEqual([]);
    now += 60_000;
    const late = build({ errors: 2 });
    e.onBuild(late);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ key: systemKeyOf(pid, first.finishedAt), topicId: 55,
      ev: { type: 'compile_failed', state: 'failing', rev: 1, since: first.finishedAt, buildId: late.buildId, errors: 2, lastEditorId: 42 } });
    // The same error again in the background: no churn. A different one: rev 2.
    e.onBuild(build({ errors: 2 }));
    expect(posted).toHaveLength(1);
    e.onBuild(build({ errors: 3, firstError: { path: 'main.tex', fileId: 1, line: 9, message: 'Missing $ inserted.' } }));
    expect(posted).toHaveLength(2);
    expect(posted[1]!.ev).toMatchObject({ rev: 2, errors: 3, firstError: { line: 9 } });
    e.dispose();
  });

  test('the timer posts the card when the period reaches the threshold with no further failure', () => {
    vi.useFakeTimers({ now });
    const e = episodes();
    const b = build({});
    e.onBuild(b);
    expect(posted).toEqual([]);
    now += channels.compileFailureCardAfterMs;
    vi.advanceTimersByTime(channels.compileFailureCardAfterMs);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.ev).toMatchObject({ rev: 1, buildId: b.buildId, state: 'failing' });
    expect(db.get(`SELECT rev FROM compile_episodes WHERE project_id = ?`, pid)).toEqual({ rev: 1 });
    e.dispose();
  });

  test('a restarted core re-arms the timer of a period still waiting for its card', () => {
    vi.useFakeTimers({ now });
    const before = episodes();
    const b = build({});
    before.onBuild(b);
    before.dispose();                                 // core stops: the timer is gone, the period stays
    now += 30_000;
    vi.advanceTimersByTime(30_000);
    const after = episodes();
    after.resume();
    expect(posted).toEqual([]);
    now += channels.compileFailureCardAfterMs - 30_000;
    vi.advanceTimersByTime(channels.compileFailureCardAfterMs - 30_000);
    expect(posted.map(p => p.ev)).toMatchObject([{ rev: 1, state: 'failing', buildId: b.buildId, since: b.finishedAt }]);
    expect(db.get(`SELECT rev FROM compile_episodes WHERE project_id = ?`, pid)).toEqual({ rev: 1 });
    after.dispose();
  });

  test('resume leaves alone a period whose card is out, or whose latest failure is not a background full', () => {
    vi.useFakeTimers({ now });
    const e = episodes();
    e.onBuild(build({ trigger: 'auto' }));             // fast_pass = 0: an auto full opens the period, no card
    e.dispose();
    const again = episodes();
    again.resume();
    now += channels.compileFailureCardAfterMs;
    vi.advanceTimersByTime(channels.compileFailureCardAfterMs);
    expect(posted).toEqual([]);
    again.onBuild(build({ trigger: 'manual' }));       // the card goes out (rev 1)
    again.dispose();
    const third = episodes();
    third.resume();
    vi.advanceTimersByTime(channels.compileFailureCardAfterMs);
    expect(posted.map(p => p.ev.rev)).toEqual([1]);
    third.dispose();
  });

  test('recovery before the threshold: no card ever, the period is closed', () => {
    vi.useFakeTimers({ now });
    const e = episodes();
    e.onBuild(build({}));
    now += 1000;
    e.onBuild(build({ outcome: 'ok', errors: 0, firstError: null }));
    vi.advanceTimersByTime(channels.compileFailureCardAfterMs);
    expect(posted).toEqual([]);
    expect(db.get(`SELECT * FROM compile_episodes WHERE project_id = ?`, pid)).toBeUndefined();
    e.dispose();
  });
});

describe('updates and cache hits', () => {
  test('the same error again — a chain’s full step after its preview, another click — leaves the card alone', () => {
    const e = episodes();
    const fast = build({ stage: 'fast', trigger: 'manual' });
    e.onBuild(fast);
    e.onBuild(build({ stage: 'full', trigger: 'manual' }));
    e.onBuild(build({ stage: 'full', trigger: 'manual' }));
    expect(posted.map(p => p.ev)).toMatchObject([{ rev: 1, buildId: fast.buildId }]);
    const changed = build({ trigger: 'manual', firstError: { path: 'main.tex', fileId: 1, line: 9, message: 'Missing $ inserted.' } });
    e.onBuild(changed);
    expect(posted.map(p => p.ev)).toMatchObject([{ rev: 1 }, { rev: 2, buildId: changed.buildId, firstError: { line: 9 } }]);
    expect(db.get(`SELECT rev, last_build_id FROM compile_episodes WHERE project_id = ?`, pid)).toEqual({ rev: 2, last_build_id: changed.buildId });
    e.dispose();
  });

  test('a manual request answered by a cached failure posts the card at once; the same hit again changes nothing', () => {
    const e = episodes();
    const bg = build({});                              // a background full failed: the period waits for its card
    e.onBuild(bg);
    expect(posted).toEqual([]);
    now += 10_000;
    e.onCacheHit({ ...bg, cacheHit: true }, 'manual', [9]);
    expect(posted.map(p => p.ev)).toMatchObject([{ state: 'failing', rev: 1, since: bg.finishedAt, buildId: bg.buildId }]);
    e.onCacheHit({ ...bg, cacheHit: true }, 'manual', [9]);
    expect(posted).toHaveLength(1);
    // A cached preview failure shown to someone typing is not news, as for a real one.
    db.run(`DELETE FROM compile_episodes`);
    e.onCacheHit(build({ stage: 'fast', trigger: 'manual' }), 'auto', [9]);
    expect(db.get(`SELECT * FROM compile_episodes`)).toBeUndefined();
    e.dispose();
  });

  test('a cached good full build ends the period now, fixed by the requester; a cached good preview does not', () => {
    const e = episodes();
    const good = build({ outcome: 'ok', errors: 0, firstError: null, requestedBy: [5] });   // built before the breaking edit
    now += 60_000;
    const fail = build({ trigger: 'manual' });
    e.onBuild(fail);
    now += 3 * 60_000;
    e.onCacheHit(build({ stage: 'fast', outcome: 'ok', errors: 0, firstError: null }), 'auto', [9]);
    expect(posted).toHaveLength(1);
    e.onCacheHit({ ...good, cacheHit: true }, 'manual', [9]);
    expect(posted.map(p => p.ev)).toMatchObject([
      { state: 'failing', rev: 1 },
      { state: 'recovered', rev: 2, since: fail.finishedAt, until: now, buildId: good.buildId, recoveredBy: 9, firstError: fail.firstError },
    ]);
    expect(db.get(`SELECT * FROM compile_episodes WHERE project_id = ?`, pid)).toBeUndefined();
    e.dispose();
  });
});

describe('robustness', () => {
  test('posting fails (no channel module yet): the build is not affected and the card is posted on the next failure', () => {
    const e = episodes();
    failPosting = true;
    setLogLevel('silent');
    try {
      expect(() => e.onBuild(build({ trigger: 'manual' }))).not.toThrow();
    } finally {
      setLogLevel('error');
    }
    expect(db.get(`SELECT rev FROM compile_episodes WHERE project_id = ?`, pid)).toEqual({ rev: 0 });
    failPosting = false;
    e.onBuild(build({ trigger: 'manual' }));
    expect(posted.map(p => p.ev.rev)).toEqual([1]);
  });

  test('no paper topic: nothing is posted; cards turned off: nothing is tracked', () => {
    topicId = null;
    episodes().onBuild(build({ trigger: 'manual' }));
    expect(posted).toEqual([]);
    db.run(`DELETE FROM compile_episodes`);
    topicId = 55;
    channels = { ...channels, compileFailureCards: false };
    episodes().onBuild(build({ trigger: 'manual' }));
    expect(posted).toEqual([]);
    expect(db.get(`SELECT * FROM compile_episodes`)).toBeUndefined();
  });

  test('the recovered card keeps the period and names the fixer', () => {
    const e = episodes();
    const fail = build({ trigger: 'manual' });
    e.onBuild(fail);
    now += 7 * 60_000;
    const fix = build({ outcome: 'ok', errors: 0, firstError: null, requestedBy: [9, 7], trigger: 'manual' });
    e.onBuild(fix);
    expect(posted.map(p => p.ev)).toMatchObject([
      { state: 'failing', rev: 1, since: fail.finishedAt },
      { state: 'recovered', rev: 2, since: fail.finishedAt, until: fix.finishedAt, recoveredBy: 9, buildId: fix.buildId, firstError: fail.firstError },
    ]);
  });
});
