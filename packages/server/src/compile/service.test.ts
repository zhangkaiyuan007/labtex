// Core integration tests of the compile service (ARCH §9.5 #6–11, #17; §9.3 S2, S15; §11 WP4 acceptance):
// a real core with the in-process FakeWorker and WP0's fakes for WP2/WP3.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BINARY, HttpError, type CompileJobView, type ParsedLog, type SystemEvent } from '@labtex/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { sleep, waitFor } from '../testing/server.ts';
import { compileHarness, MINIMAL_MAIN, nextOf, received, type CompileHarness } from './test-harness.ts';
import { fakeLinePosition, fakePages, sourceLines } from './fake-engine.ts';
import { parseSynctex } from './synctex/parse.ts';

let h: CompileHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sectioned = (extra = '') =>
  `\\documentclass{article}\n${extra}\\begin{document}\n\\section{One}\nAlpha line.\nBeta line.\n\\section{Two}\nGamma line.\nDelta line.\n\\end{document}\n`;

describe('§9.5 #6 the main path', () => {
  test('manual chain: running fast → build(fast) → running full → build(full), both for the requester; Range 206; again → cached', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': sectioned() });
    const ev = await h.s.events(h.owner);
    await ev.next('hello');

    const accepted = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(accepted).toMatchObject({ status: 'running', job: { stage: 'fast', then: 'full', trigger: 'manual', requestedBy: [h.owner.id] } });
    expect((accepted as { job: CompileJobView }).job.buildId).toMatch(/^[0-9a-z]{8,11}-[0-9a-z]{4}$/);

    const fast = await h.nextBuild(ev, p.id);
    expect(fast).toMatchObject({ stage: 'fast', trigger: 'manual', outcome: 'ok', requestedBy: [h.owner.id], hasPdf: true, pageCount: 2 });
    const full = await h.nextBuild(ev, p.id);
    expect(full).toMatchObject({ stage: 'full', trigger: 'manual', outcome: 'ok', requestedBy: [h.owner.id], cacheHit: false });
    await waitFor(async () => (await ev.next('compile.job')).job === null, 5000, 'idle job event');

    // The order the project audience saw.
    const seq = received(ev, ['compile.job', 'compile.build']).map(e =>
      e.type === 'compile.build' ? `build:${e.build.stage}` : e.type === 'compile.job' ? `job:${e.job ? `${e.job.state}:${e.job.stage}` : 'idle'}` : '');
    const dedup = seq.filter((x, i) => x !== seq[i - 1]);
    expect(dedup).toEqual(['job:running:fast', 'build:fast', 'job:running:full', 'build:full', 'job:idle']);

    const res = await h.owner.fetch(BINARY.artifact(p.id, full.buildId, 'output.pdf'), { headers: { Range: 'bytes=0-99' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toMatch(/^bytes 0-99\/\d+$/);
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(res.headers.get('etag')).toBe(`"${full.buildId}-output.pdf"`);
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');

    const again = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(again).toMatchObject({ status: 'cached', build: { buildId: full.buildId, cacheHit: true } });
    expect(h.worker.jobs).toHaveLength(2);
    const hit = await h.nextBuild(ev, p.id);
    expect(hit).toMatchObject({ buildId: full.buildId, cacheHit: true });
    ev.close();
  });

  test('GET …/compile and GET …/builds reflect the builds; the admin queue view lists running jobs', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake delay=400\n${MINIMAL_MAIN}` });
    const admin = await h.s.createUser({ siteRole: 'admin' });
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const q = await admin.api('GET /api/admin/compile', {});
    expect(q).toMatchObject({ slots: 4, running: [{ projectId: p.id, stage: 'full', state: 'running' }], queued: [] });
    expect(q.worker).toMatchObject({ engine: 'fake', engineImpl: 'fake-1' });
    await waitFor(() => h!.compile.status(p.id).build !== null, 5000);
    const st = await h.owner.api('GET /api/projects/:projectId/compile', { projectId: p.id });
    expect(st).toMatchObject({ worker: 'up', job: null, build: { stage: 'full', outcome: 'ok' }, state: { dirty: false } });
    const list = await h.owner.api('GET /api/projects/:projectId/builds', { projectId: p.id }, { limit: 5 });
    expect(list.builds.map(b => b.buildId)).toEqual([st.build!.buildId]);
    expect(list.builds[0]!.artifacts).toEqual(expect.arrayContaining(['output.pdf', 'output.log', 'log.json', 'output.synctex.gz']));
  });
});

describe('§9.5 #7–#9', () => {
  test('#7 dedupe: two users within 50 ms → one job, both get the same buildId and are both requesters', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake delay=300\n${MINIMAL_MAIN}` });
    const bob = await h.s.createUser();
    h.s.addProjectMember(p.id, bob, 'editor');
    const [a, b] = await Promise.all([
      h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {}),
      sleep(30).then(() => bob.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {})),
    ]);
    expect(a.status).toBe('running');
    expect(b.status).toBe('attached');
    const ja = (a as { job: CompileJobView }).job;
    const jb = (b as { job: CompileJobView }).job;
    expect(jb.buildId).toBe(ja.buildId);
    expect(jb.requestedBy).toEqual([h.owner.id, bob.id].sort((x, y) => x - y));
    await h.compile.idle();
    await waitFor(() => h!.compile.status(p.id).build?.stage === 'full', 5000);
    expect(h.worker.jobs.map(j => j.stage)).toEqual(['fast', 'full']);   // the chain once, not twice
    const builds = h.compile.store.list(p.id, 10);
    for (const bv of builds) expect(bv.requestedBy).toEqual([h.owner.id, bob.id].sort((x, y) => x - y));
  });

  test('#8 / S2 latest-wins: 5 autos while a job runs → exactly 2 jobs, the second with the last content', async () => {
    h = await compileHarness({ settings: { compile: { fullAfterIdleMs: 600_000 } } });
    const p = await h.project({ 'main.tex': `%!fake delay=800\n${MINIMAL_MAIN}` }, { fastPass: false });
    const fid = p.fileIds['main.tex']!;
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'manual', mode: 'full' });
    await waitFor(() => h!.worker.jobs.length === 1);
    let last = '';
    for (let i = 1; i <= 5; i++) {
      last = `%!fake delay=50\n${MINIMAL_MAIN}% edit ${i}\n`;
      h.docs.edit(fid, last, h.owner.id);
      expect(h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' }).status).toBe('queued');
    }
    const version = h.docs.version;
    await waitFor(() => h!.worker.jobs.length === 2, 5000);
    await h.compile.idle();
    await sleep(100);
    expect(h.worker.jobs).toHaveLength(2);
    const main = h.worker.jobs[1]!.manifest.find(m => m.path === 'main.tex')!;
    expect(main.hash).toBe(sha(last));
    expect(h.docs.version).toBe(version);
    expect(h.compile.store.list(p.id, 5)[0]).toMatchObject({ trigger: 'auto', stage: 'full', outcome: 'ok' });
  });

  test('#9 timeout: outcome=timeout with fastTimeoutMs 1000 → outcome timeout within 2.5 s, timeoutMs recorded', async () => {
    h = await compileHarness({ settings: { compile: { fastTimeoutMs: 1000 } } });
    const p = await h.project({ 'main.tex': `%!fake outcome=timeout\n${MINIMAL_MAIN}` });
    const ev = await h.s.events(h.owner);
    const t0 = Date.now();
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    const b = await h.nextBuild(ev, p.id, undefined, 3000);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(b).toMatchObject({ outcome: 'timeout', stage: 'fast', timeoutMs: 1000, hasPdf: false });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(1);           // a failed first step ends the chain
    ev.close();
  });
});

describe('§9.5 #10 logs and SyncTeX on fake output', () => {
  test('log.json starts with main.tex:12 error; forward lands on the §6.15 page; reverse comes back within ±1 line', async () => {
    h = await compileHarness();
    const main = `\\documentclass{article}\n%!fake error=12:Undefined control sequence.\n\\begin{document}\n\\section{Intro}\n`
      + Array.from({ length: 10 }, (_, i) => `Line ${i + 5}.`).join('\n') + '\n\\section{More}\nTail one.\nTail two.\n\\end{document}\n';
    const p = await h.project({ 'main.tex': main });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, p.id);
    expect(b).toMatchObject({ outcome: 'errors', errors: 1, firstError: { path: 'main.tex', fileId: fid, line: 12 } });

    const logRes = await h.owner.fetch(BINARY.artifact(p.id, b.buildId, 'log.json'));
    const parsed = await logRes.json() as ParsedLog;
    expect(parsed.entries[0]).toMatchObject({ path: 'main.tex', fileId: fid, line: 12, level: 'error', message: 'Undefined control sequence.' });

    const pages = fakePages(main);
    const lines = sourceLines(main).length;
    for (const line of [4, 7, 12, 16, 18]) {
      const want = fakeLinePosition(pages, line, lines)!;
      const { positions } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
        { projectId: p.id, buildId: b.buildId }, { fileId: fid, line });
      expect(positions[0]).toMatchObject({ page: want.page });
      expect(positions[0]!.h).toBeCloseTo(72, 3);
      expect(positions[0]!.v).toBeCloseTo(want.v, 3);
      const { location } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf',
        { projectId: p.id, buildId: b.buildId }, { page: want.page, h: 100, v: want.v + 5 });
      expect(location).toMatchObject({ fileId: fid, path: 'main.tex' });
      expect(Math.abs(location!.line - line)).toBeLessThanOrEqual(1);
    }
    // Lines before the first section have no record: the forward search falls through to the next one (≤ +20).
    const { positions } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
      { projectId: p.id, buildId: b.buildId }, { fileId: fid, line: 1 });
    expect(positions[0]).toMatchObject({ page: 1 });
    ev.close();
  });

  test('SyncTeX of a build without synctex, or of another project, is 404', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake outcome=failed\n${MINIMAL_MAIN}` });
    const q = await h.project();
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, p.id);
    expect(b).toMatchObject({ outcome: 'failed', hasPdf: false, artifacts: ['output.log', 'log.json'] });
    const err = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
      { projectId: p.id, buildId: b.buildId }, { fileId: 1, line: 1 }).catch(e => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('not_found');
    const other = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf',
      { projectId: q.id, buildId: b.buildId }, { page: 1, h: 1, v: 1 }).catch(e => e);
    expect((other as HttpError).code).toBe('not_found');
    ev.close();
  });
});

describe('§9.5 #11 compile failure cards', () => {
  const cards = (h: CompileHarness) => h.channels.callsOf('upsertSystem').map(([key, topicId, ev]) => ({ key, topicId, ev: ev as Extract<SystemEvent, { type: 'compile_failed' }> }));

  test('manual failure → one card; failing again → same card rev 2; success → recovered by the fixer', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}` });
    const fid = p.fileIds['main.tex']!;
    const bob = await h.s.createUser();
    h.s.addProjectMember(p.id, bob, 'editor');
    const ev = await h.s.events(h.owner);

    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b1 = await h.nextBuild(ev, p.id);
    expect(b1.outcome).toBe('errors');
    await waitFor(() => cards(h!).length === 1);
    const [c1] = cards(h);
    expect(c1).toMatchObject({ key: `compile_failed:${p.id}:${b1.finishedAt}`, topicId: p.topicId,
      ev: { type: 'compile_failed', state: 'failing', rev: 1, buildId: b1.buildId, errors: 1, firstError: { line: 3 }, since: b1.finishedAt } });

    h.docs.edit(fid, `%!fake error=4:Missing $ inserted.\n${MINIMAL_MAIN}`, h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b2 = await h.nextBuild(ev, p.id);
    await waitFor(() => cards(h!).length === 2);
    expect(cards(h)[1]).toMatchObject({ key: c1!.key, ev: { state: 'failing', rev: 2, buildId: b2.buildId, firstError: { line: 4 } } });

    h.docs.edit(fid, MINIMAL_MAIN, bob.id);
    await bob.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b3 = await h.nextBuild(ev, p.id);
    expect(b3.outcome).toBe('ok');
    await waitFor(() => cards(h!).length === 3);
    expect(cards(h)[2]).toMatchObject({ key: c1!.key, ev: { state: 'recovered', rev: 3, recoveredBy: bob.id, until: b3.finishedAt } });
    expect(h.s.deps.db.get(`SELECT * FROM compile_episodes WHERE project_id = ?`, p.id)).toBeUndefined();

    // A successful build when nothing is failing posts nothing.
    h.docs.edit(fid, `${MINIMAL_MAIN}%\n`, bob.id);
    await bob.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    await h.nextBuild(ev, p.id);
    await h.compile.idle();
    expect(cards(h)).toHaveLength(3);
    ev.close();
  });

  test('one default (chain) click failing in both steps with the same error → one card at rev 1', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}` });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    const fast = await h.nextBuild(ev, p.id);
    const full = await h.nextBuild(ev, p.id);
    expect([fast.stage, fast.outcome, full.stage, full.outcome]).toEqual(['fast', 'errors', 'full', 'errors']);
    await h.compile.idle();
    expect(cards(h).map(c => c.ev)).toMatchObject([{ state: 'failing', rev: 1, buildId: fast.buildId }]);
    ev.close();
  });

  test('undoing the breaking edit: the compile answered by the cached good full build ends the period', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': MINIMAL_MAIN });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const good = await h.nextBuild(ev, p.id);
    h.docs.edit(fid, `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}`, h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    await h.nextBuild(ev, p.id);
    await waitFor(() => cards(h!).length === 1);
    const key = cards(h)[0]!.key;
    await h.compile.idle();

    h.docs.edit(fid, MINIMAL_MAIN, h.owner.id);              // undo
    const before = Date.now();
    const again = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(again).toMatchObject({ status: 'cached', build: { buildId: good.buildId } });
    await h.compile.idle();
    expect(cards(h)).toHaveLength(2);
    expect(cards(h)[1]).toMatchObject({ key, ev: { state: 'recovered', rev: 2, buildId: good.buildId, recoveredBy: h.owner.id } });
    expect(cards(h)[1]!.ev.until).toBeGreaterThanOrEqual(before);
    expect(h.s.deps.db.get(`SELECT * FROM compile_episodes WHERE project_id = ?`, p.id)).toBeUndefined();
    ev.close();
  });

  test('undo + compile while the broken content’s full build still runs: the cached good build comes after it and ends the period', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': MINIMAL_MAIN }, { autoCompile: false });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const good = await h.nextBuild(ev, p.id);
    expect(good.outcome).toBe('ok');
    await h.compile.idle();

    // Break it; a default (chain) click: the preview fails (card at once), the full step is held on the worker.
    h.docs.edit(fid, `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}`, h.owner.id);
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    h.worker.gate = req => (req.stage === 'full' ? held : Promise.resolve());
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(await h.nextBuild(ev, p.id)).toMatchObject({ stage: 'fast', outcome: 'errors' });
    await waitFor(() => h!.compile.status(p.id).job?.stage === 'full' && h!.compile.status(p.id).job?.buildId != null, 3000, 'full running');
    await waitFor(() => cards(h!).length === 1, 2000, 'card');

    // Undo and click again: the good full is cached, but the broken full is still running — the request waits behind it.
    h.docs.edit(fid, MINIMAL_MAIN, h.owner.id);
    const again = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(again).toMatchObject({ status: 'queued', job: { state: 'queued', trigger: 'manual', stage: 'fast', then: 'full' } });
    release();
    const stale = await h.nextBuild(ev, p.id, b => b.stage === 'full');
    expect(stale).toMatchObject({ outcome: 'errors', cacheHit: false });
    const cached = await h.nextBuild(ev, p.id);
    expect(cached).toMatchObject({ buildId: good.buildId, cacheHit: true, outcome: 'ok' });
    await h.compile.idle();

    const shown = received(ev, ['compile.build']).flatMap(e =>
      e.type === 'compile.build' ? [`${e.build.stage}/${e.build.outcome}${e.build.cacheHit ? '/cached' : ''}`] : []);
    expect(shown).toEqual(['full/ok', 'fast/errors', 'full/errors', 'full/ok/cached']);
    expect(h.compile.status(p.id).build).toMatchObject({ buildId: good.buildId, outcome: 'ok' });
    expect(cards(h).map(c => [c.ev.state, c.ev.rev])).toEqual([['failing', 1], ['recovered', 2]]);
    expect(h.s.deps.db.get(`SELECT * FROM compile_episodes WHERE project_id = ?`, p.id)).toBeUndefined();
    expect(h.worker.jobs.map(j => j.stage)).toEqual(['full', 'fast', 'full']);   // nothing was compiled for the undo
    ev.close();
  });

  test('undo + compile while a background full of the broken content runs past half its estimate: no card, the good build last', async () => {
    h = await compileHarness({ settings: { compile: { fullAfterIdleMs: 100 } } });
    const p = await h.project({ 'main.tex': MINIMAL_MAIN }, { autoCompile: false });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const good = await h.nextBuild(ev, p.id);
    await h.compile.idle();

    // An auto preview of the broken content succeeds with errors; fullAfterIdleMs later the background full starts and is held.
    h.docs.edit(fid, `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}`, h.owner.id);
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    h.worker.gate = req => (req.stage === 'full' ? held : Promise.resolve());
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    await waitFor(() => h!.compile.status(p.id).job?.trigger === 'background' && h!.compile.status(p.id).job?.buildId != null, 3000, 'background full running');
    await sleep(Math.ceil(good.durationMs / 2) + 20);         // past 0.5 × est: a manual request may no longer preempt it

    h.docs.edit(fid, MINIMAL_MAIN, h.owner.id);
    const again = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(again).toMatchObject({ status: 'queued' });
    release();
    expect(await h.nextBuild(ev, p.id, b => b.stage === 'full')).toMatchObject({ trigger: 'background', outcome: 'errors' });
    expect(await h.nextBuild(ev, p.id)).toMatchObject({ buildId: good.buildId, cacheHit: true });
    await h.compile.idle();
    expect(h.compile.status(p.id).build).toMatchObject({ buildId: good.buildId, outcome: 'ok' });
    expect(cards(h)).toEqual([]);                              // the period ended before its card was due
    expect(h.s.deps.db.get(`SELECT * FROM compile_episodes WHERE project_id = ?`, p.id)).toBeUndefined();
    ev.close();
  });

  test('a manual request that attaches to a running background full makes it manual: its failure posts the card at once', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}` }, { autoCompile: false });
    const bob = await h.s.createUser();
    h.s.addProjectMember(p.id, bob, 'editor');
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    h.worker.gate = req => (req.stage === 'full' ? held : Promise.resolve());
    const ev = await h.s.events(h.owner);
    // A preview on a cold worker is followed at once by a background full of the same content (§6.5).
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    await waitFor(() => h!.worker.jobs.length === 2, 5000, 'background full running');
    expect(h.compile.status(p.id).job).toMatchObject({ state: 'running', stage: 'full', trigger: 'background' });

    const r = await bob.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    expect(r).toMatchObject({ status: 'attached', job: { trigger: 'manual', requestedBy: [h.owner.id, bob.id].sort((x, y) => x - y) } });
    release();
    const full = await h.nextBuild(ev, p.id, b => b.stage === 'full');
    expect(full).toMatchObject({ trigger: 'manual', outcome: 'errors' });
    await waitFor(() => cards(h!).length === 1, 2000, 'card');
    expect(cards(h)[0]!.ev).toMatchObject({ state: 'failing', rev: 1, buildId: full.buildId });
    await h.compile.idle();
    expect(h.worker.jobs.map(j => j.stage)).toEqual(['fast', 'full']);
    ev.close();
  });

  test('a manual compile answered by a cached background failure posts the card at once', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}` }, { autoCompile: false });
    const ev = await h.s.events(h.owner);
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    const bg = await h.nextBuild(ev, p.id, b => b.stage === 'full');
    expect(bg).toMatchObject({ trigger: 'background', outcome: 'errors' });
    await h.compile.idle();
    expect(cards(h)).toHaveLength(0);                          // a background failure waits for compileFailureCardAfterMs
    const r = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(r).toMatchObject({ status: 'cached', build: { buildId: bg.buildId } });
    expect(cards(h).map(c => c.ev)).toMatchObject([{ state: 'failing', rev: 1, buildId: bg.buildId, since: bg.finishedAt }]);
    ev.close();
  });

  test('auto preview failures post nothing; channels.compileFailureCards = false turns cards off', async () => {
    h = await compileHarness({ settings: { channels: { compileFailureCards: false } } });
    const p = await h.project({ 'main.tex': `%!fake outcome=errors\n${MINIMAL_MAIN}` });
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    await waitFor(() => h!.compile.status(p.id).build !== null);
    await h.compile.idle();
    expect(cards(h)).toHaveLength(0);
  });

  test('core restart: the failure period survives and the same card is updated in place', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}` });
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    await waitFor(() => cards(h!).length === 1);
    const key = cards(h)[0]!.key;
    await h.compile.idle();

    // Leftovers of a crash: a .tmp directory and a build directory without a row.
    const dir = join(h.dataDir, 'builds', String(p.id));
    mkdirSync(join(dir, 'zzzzzzzz-aaaa.tmp'));
    mkdirSync(join(dir, 'zzzzzzzz-bbbb'));
    writeFileSync(join(dir, 'zzzzzzzz-bbbb', 'output.pdf'), 'x');
    await h.restart();
    expect(readdirSync(dir).sort()).toEqual(h.compile.store.list(p.id, 10).map(b => b.buildId).sort());

    const owner = h.s.newSession(h.owner);
    h.docs.edit(p.fileIds['main.tex']!, `%!fake error=5:Undefined control sequence.\n${MINIMAL_MAIN}`, owner.id);
    await owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    await waitFor(() => cards(h!).length === 2);
    expect(cards(h)[1]).toMatchObject({ key, ev: { rev: 2, state: 'failing', firstError: { line: 5 } } });
  });
});

describe('§9.5 #17 and §6.12 artifact paths', () => {
  test('a traversal buildId, another project’s buildId, an unknown name and a non-member are all 404', async () => {
    h = await compileHarness();
    const p = await h.project();
    const q = await h.project();
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: q.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, q.id);
    const get = (path: string) => h!.owner.fetch(path).then(r => r.status);
    expect(await get(`/api/projects/${p.id}/builds/..%2F${q.id}%2F${b.buildId}/files/output.pdf`)).toBe(404);
    expect(await get(`/api/projects/${p.id}/builds/${b.buildId}/files/output.pdf`)).toBe(404);
    expect(await get(`/api/projects/${q.id}/builds/${b.buildId}/files/meta.json`)).toBe(404);
    expect(await get(`/api/projects/${q.id}/builds/${b.buildId}/files/output.bbl`)).toBe(404);   // not produced
    expect(await get(`/api/projects/${q.id}/builds/${b.buildId}/files/output.pdf`)).toBe(200);
    const stranger = await h.s.createUser();
    expect(await stranger.fetch(`/api/projects/${q.id}/builds/${b.buildId}/files/output.pdf`).then(r => r.status)).toBe(404);
    const anon = await fetch(`${h.s.url}/api/projects/${q.id}/builds/${b.buildId}/files/output.pdf`);
    expect(anon.status).toBe(401);
    // A symbolic link in a build directory is never served (§6.7).
    const dir = join(h.dataDir, 'builds', String(q.id), b.buildId);
    const log = join(dir, 'output.log');
    rmSync(log);
    symlinkSync(join(h.dataDir, 'labtex.db'), log);
    expect(await get(`/api/projects/${q.id}/builds/${b.buildId}/files/output.log`)).toBe(404);
    ev.close();
  });

  test('SyncTeX of another project’s build is 404 through any project, even while it is parsed in the cache', async () => {
    h = await compileHarness();
    const a = await h.project({ 'main.tex': sectioned() }, { autoCompile: false });
    h.presence.setPdfViewers(a.id, 1);                        // the new build is prewarmed into the LRU
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: a.id }, { mode: 'full' });
    const b = await h.nextBuild(ev, a.id);
    await waitFor(() => h!.compile.synctex.has(b.buildId), 5000, 'prewarmed');
    await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf', { projectId: a.id, buildId: b.buildId },
      { page: 1, h: 100, v: 75 });

    // Mallory is no member of A; she may compile her own project B.
    const mallory = await h.s.createUser({ username: 'mallory' });
    const pb = await h.s.createProject(mallory, { files: { 'main.tex': MINIMAL_MAIN } });
    const code = (e: unknown) => (e instanceof HttpError ? e.code : 'answered');
    for (const projectId of [a.id, pb.id]) {
      expect(code(await mallory.api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf',
        { projectId, buildId: b.buildId }, { page: 1, h: 100, v: 75 }).catch(e => e))).toBe('not_found');
      expect(code(await mallory.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
        { projectId, buildId: b.buildId }, { fileId: a.fileIds['main.tex']!, line: 5 }).catch(e => e))).toBe('not_found');
    }
    // The owner's own second project is no way in either.
    const q = await h.project();
    expect(code(await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
      { projectId: q.id, buildId: b.buildId }, { fileId: a.fileIds['main.tex']!, line: 5 }).catch(e => e))).toBe('not_found');
    expect(h.compile.synctex.has(b.buildId)).toBe(true);
    ev.close();
  });

  test('SyncTeX is never read through a symbolic link either: the query is 404 and nothing is cached', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': sectioned() }, { autoCompile: false });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b = await h.nextBuild(ev, p.id);
    await h.compile.idle();
    const gz = join(h.dataDir, 'builds', String(p.id), b.buildId, 'output.synctex.gz');
    const elsewhere = join(h.dataDir, 'elsewhere.synctex.gz');
    renameSync(gz, elsewhere);
    symlinkSync(elsewhere, gz);
    const err = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
      { projectId: p.id, buildId: b.buildId }, { fileId: p.fileIds['main.tex']!, line: 5 }).catch(e => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('not_found');
    expect(h.compile.synctex.has(b.buildId)).toBe(false);
    // Put back as a regular file, the same build answers.
    rmSync(gz);
    renameSync(elsewhere, gz);
    const { positions } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
      { projectId: p.id, buildId: b.buildId }, { fileId: p.fileIds['main.tex']!, line: 5 });
    expect(positions[0]).toMatchObject({ page: 1 });
    ev.close();
  });

  test('If-None-Match → 304; HEAD has no body', async () => {
    h = await compileHarness();
    const p = await h.project();
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, p.id);
    const url = BINARY.artifact(p.id, b.buildId, 'output.pdf');
    const r304 = await h.owner.fetch(url, { headers: { 'If-None-Match': `"${b.buildId}-output.pdf"` } });
    expect(r304.status).toBe(304);
    const head = await h.owner.fetch(url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('application/pdf');
    ev.close();
  });
});

describe('log.json on demand (§6.13, 2026-10-14)', () => {
  test('?view=summary: same entries and counts, raw all empty; ?entry=i the full entry; out of range 404; distinct ETags', async () => {
    h = await compileHarness();
    const p = await h.project({
      'main.tex': `%!fake error=5:Undefined control sequence.\n%!fake error=6:Missing $ inserted.\n%!fake warning=7:Citation \`x' on page 1 undefined on input line 7.\n${MINIMAL_MAIN}`,
    });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, p.id);
    const base = BINARY.artifact(p.id, b.buildId, 'log.json');
    const fullRes = await h.owner.fetch(base);
    const full = await fullRes.json() as ParsedLog;
    expect(full.errors).toBe(2);
    expect(full.warnings).toBe(1);
    expect(full.entries.some(e => e.raw !== '')).toBe(true);

    const sumRes = await h.owner.fetch(`${base}?view=summary`);
    expect(sumRes.status).toBe(200);
    expect(sumRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    const sum = await sumRes.json() as ParsedLog;
    expect(sum.entries).toHaveLength(full.entries.length);
    expect({ ...sum, entries: [] }).toEqual({ ...full, entries: [] });
    expect(sum.entries.every(e => e.raw === '')).toBe(true);
    expect(sum.entries.map(e => ({ ...e, raw: '' }))).toEqual(full.entries.map(e => ({ ...e, raw: '' })));

    const e1 = await h.owner.fetch(`${base}?entry=1`);
    expect(await e1.json()).toEqual(full.entries[1]);
    expect((await h.owner.fetch(`${base}?entry=${full.entries.length}`)).status).toBe(404);
    expect((await h.owner.fetch(`${base}?view=raw`)).status).toBe(422);
    expect((await h.owner.fetch(`${base}?entry=-1`)).status).toBe(422);
    expect((await h.owner.fetch(`${BINARY.artifact(p.id, b.buildId, 'output.pdf')}?view=summary`)).status).toBe(422);

    const etags = [fullRes, sumRes, e1].map(r => r.headers.get('etag'));
    expect(new Set(etags).size).toBe(3);
    expect(etags).toEqual([`"${b.buildId}-log.json"`, `"${b.buildId}-log.json-summary"`, `"${b.buildId}-log.json-entry-1"`]);
    expect((await h.owner.fetch(`${base}?view=summary`, { headers: { 'If-None-Match': etags[1]! } })).status).toBe(304);
    // The same path check as the plain file (§6.12 rule 3).
    const q = await h.project();
    expect((await h.owner.fetch(`${BINARY.artifact(q.id, b.buildId, 'log.json')}?view=summary`)).status).toBe(404);
    ev.close();
  });
});

describe('SyncTeX prewarm (§6.14, 2026-10-14)', () => {
  test('with a PDF viewer the new build is parsed before anyone asks; the query does not parse again', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': sectioned() }, { autoCompile: false });
    h.presence.setPdfViewers(p.id, 1);
    const parse = vi.spyOn(h.compile.synctex, 'parse');
    const ev = await h.s.events(h.owner);
    // A full build: a (cold) preview would be followed at once by a background full, prewarmed as well.
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b = await h.nextBuild(ev, p.id);
    const parsesOfB = () => parse.mock.calls.filter(([path]) => path.includes(b.buildId));
    await waitFor(() => h!.compile.synctex.has(b.buildId), 5000, 'prewarmed');
    expect(parsesOfB()).toHaveLength(1);
    expect(parsesOfB()[0]![1]).toBe(true);                     // in the parser thread
    const { positions } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
      { projectId: p.id, buildId: b.buildId }, { fileId: p.fileIds['main.tex']!, line: 5 });
    expect(positions[0]).toMatchObject({ page: 1 });
    expect(parsesOfB()).toHaveLength(1);
    await h.compile.idle();
    expect(parse).toHaveBeenCalledTimes(1);                    // nothing else was built or parsed
    ev.close();
  });

  test('nobody viewing → no prewarm; a failing prewarm does not affect the query', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': sectioned() }, { autoCompile: false });
    const parse = vi.spyOn(h.compile.synctex, 'parse');
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b1 = await h.nextBuild(ev, p.id);
    await h.compile.idle();
    expect(h.compile.synctex.has(b1.buildId)).toBe(false);
    expect(parse).not.toHaveBeenCalled();

    h.presence.setPdfViewers(p.id, 1);
    parse.mockImplementation(async (path, inThread) => {
      if (inThread) throw new Error('parser thread unavailable');
      return parseSynctex(gunzipSync(readFileSync(path)).toString('utf8'));
    });
    h.docs.edit(p.fileIds['main.tex']!, sectioned('% changed\n'), h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b2 = await h.nextBuild(ev, p.id, b => b.buildId !== b1.buildId);
    await h.compile.idle();
    expect(h.compile.synctex.has(b2.buildId)).toBe(false);
    expect(parse.mock.calls.map(c => c[1])).toEqual([true]);   // the prewarm, which failed
    const { location } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf',
      { projectId: p.id, buildId: b2.buildId }, { page: 2, h: 100, v: 80 });
    expect(location).toMatchObject({ path: 'main.tex', line: 7 });   // \section{Two} is line 7 now
    ev.close();
  });
});

describe('cache rules (§6.3, S15)', () => {
  test('S15: an auto request takes a cached failed build; manual reruns it; force always reruns', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake outcome=failed\n${MINIMAL_MAIN}` }, { autoCompile: false });
    const run = (r: Parameters<CompileHarness['compile']['request']>[0]) => h!.compile.request(r);
    run({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(1);
    expect(h.compile.status(p.id).build).toMatchObject({ outcome: 'failed', stage: 'fast' });

    expect(run({ projectId: p.id, userId: h.owner.id, trigger: 'auto' }).status).toBe('running');   // dispatched, then answered from the cache
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(1);

    run({ projectId: p.id, userId: h.owner.id, trigger: 'manual', mode: 'fast' });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(2);

    run({ projectId: p.id, userId: h.owner.id, trigger: 'auto', force: true });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(3);
  });

  test('resource-limit results (oom) are never answered from the cache', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake oom\n${MINIMAL_MAIN}` }, { autoCompile: false });
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    await h.compile.idle();
    expect(h.compile.status(p.id).build).toMatchObject({ outcome: 'failed', outcomeReason: 'oom' });
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(2);
  });

  test('memoize: a build that extracted externs is not cached and is followed at once by a background build of its stage', async () => {
    h = await compileHarness({ settings: { compile: { fullAfterIdleMs: 600_000 } } });
    const p = await h.project({ 'main.tex': `%!fake memoize=2\n${MINIMAL_MAIN}` }, { autoCompile: false, fastPass: false });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b1 = await h.nextBuild(ev, p.id);
    expect(b1).toMatchObject({ memoize: true, outcome: 'ok', outcomeReason: 'memoize_externs' });
    expect(h.worker.jobs[0]!.memoize).toBe(true);
    const b2 = await h.nextBuild(ev, p.id);
    expect(b2).toMatchObject({ trigger: 'background', stage: 'full', outcome: 'ok', outcomeReason: null, cacheKey: b1.cacheKey });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(2);
    ev.close();
  });

  test('a fast build of new content on a cold worker is followed by a background full; the full answers a later preview', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': MINIMAL_MAIN }, { autoCompile: false });
    const ev = await h.s.events(h.owner);
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    const fast = await h.nextBuild(ev, p.id);
    expect(fast).toMatchObject({ stage: 'fast', coldStart: true });
    const full = await h.nextBuild(ev, p.id);
    expect(full).toMatchObject({ stage: 'full', trigger: 'background', requestedBy: [h.owner.id] });
    await h.compile.idle();
    expect(h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'manual', mode: 'fast' }))
      .toMatchObject({ status: 'cached', build: { buildId: full.buildId } });
    ev.close();
  });
});

describe('retention (§6.12 rule 4)', () => {
  test('only the newest keepBuilds directories stay, plus the newest ok build of each stage', async () => {
    h = await compileHarness({ settings: { compile: { keepBuilds: 2 } } });
    const p = await h.project({ 'main.tex': MINIMAL_MAIN }, { autoCompile: false });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const okFull = await h.nextBuild(ev, p.id);
    for (let i = 0; i < 4; i++) {
      h.docs.edit(fid, `%!fake outcome=failed\n${MINIMAL_MAIN}% ${i}\n`, h.owner.id);
      await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
      await h.nextBuild(ev, p.id);
    }
    await h.compile.idle();
    const builds = h.compile.store.list(p.id, 10);
    expect(builds).toHaveLength(5);
    const kept = builds.filter(b => b.artifacts.length > 0).map(b => b.buildId);
    expect(kept.sort()).toEqual([builds[0]!.buildId, builds[1]!.buildId, okFull.buildId].sort());
    expect(readdirSync(join(h.dataDir, 'builds', String(p.id))).sort()).toEqual(kept.sort());
    expect(h.compile.artifactPath(p.id, builds[3]!.buildId, 'output.log')).toBeNull();
    ev.close();
  });
});

describe('worker availability, stop, autotrigger', () => {
  test('worker down: manual 503, worker.status down, a running job ends internal/worker_down; up again → catch-up auto', async () => {
    h = await compileHarness({ settings: { compile: { autoIdleMs: 100, autoMaxWaitMs: 200 } } });
    const p = await h.project({ 'main.tex': `%!fake delay=2000\n${MINIMAL_MAIN}` }, { fastPass: false });
    const ev = await h.s.events(h.owner);
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'manual', mode: 'full' });
    await waitFor(() => h!.worker.jobs.length === 1);
    h.worker.down = true;
    await h.compile.monitor.probe();
    await h.compile.monitor.probe();                // two failures in a row take it down (§6.6)
    expect(await ev.next('worker.status')).toMatchObject({ status: 'down', engineImpl: null });
    const err = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {}).catch(e => e);
    expect((err as HttpError).code).toBe('unavailable');
    const b = await h.nextBuild(ev, p.id, undefined, 15_000);
    expect(b).toMatchObject({ outcome: 'internal', outcomeReason: 'worker_down' });

    // Edits while the worker is down are not compiled; when it is back, one catch-up auto compile runs.
    h.presence.setPdfViewers(p.id, 1);
    h.docs.edit(p.fileIds['main.tex']!, `%!fake delay=10\n${MINIMAL_MAIN}`, h.owner.id);
    await sleep(300);
    expect(h.worker.jobs).toHaveLength(1);
    expect(h.compile.status(p.id).state).toMatchObject({ dirty: true, autoAt: null });
    h.worker.down = false;
    await h.compile.monitor.probe();
    expect(await ev.next('worker.status')).toMatchObject({ status: 'up', engineImpl: 'fake-1' });
    const caught = await h.nextBuild(ev, p.id);
    expect(caught).toMatchObject({ trigger: 'auto', outcome: 'ok', requestedBy: [h.owner.id] });
    ev.close();
  }, 30_000);

  test('stop: the running job is cancelled (reason user) and the pending one dropped', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': `%!fake delay=3000\n${MINIMAL_MAIN}` });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    await waitFor(() => h!.worker.jobs.length === 1);
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' });
    expect(h.compile.status(p.id).job).toMatchObject({ state: 'running', stage: 'fast', then: 'full' });
    await h.owner.api('POST /api/projects/:projectId/compile/stop', { projectId: p.id });
    const b = await h.nextBuild(ev, p.id);
    expect(b).toMatchObject({ outcome: 'cancelled', outcomeReason: 'user' });
    await h.compile.idle();
    expect(h.worker.jobs).toHaveLength(1);
    expect(h.compile.status(p.id).job).toBeNull();
    ev.close();
  });

  test('auto compile: someone viewing the PDF, an edit → compile.state dirty with autoAt, then an auto build by the editor', async () => {
    // autoIdleMs well above the 500 ms compile.state throttle, so the dirty state is not collapsed away.
    h = await compileHarness({ settings: { compile: { autoIdleMs: 1000, autoMaxWaitMs: 2000, fullAfterIdleMs: 600_000 } } });
    const p = await h.project({ 'main.tex': MINIMAL_MAIN });
    h.presence.setPdfViewers(p.id, 1);              // 0 → 1 with no build yet: an auto compile at once
    const ev = await h.s.events(h.owner);
    const first = await h.nextBuild(ev, p.id);
    expect(first).toMatchObject({ trigger: 'auto' });
    await h.compile.idle();
    const bob = await h.s.createUser();
    h.docs.edit(p.fileIds['main.tex']!, `${MINIMAL_MAIN}% more\n`, bob.id);
    const st = await nextOf(ev, 'compile.state', e => e.projectId === p.id && e.state.dirty);
    expect(st.state).toMatchObject({ dirty: true, lastEditorId: bob.id });
    expect(st.state.autoAt).toBeGreaterThan(st.state.dirtySince!);
    const b = await h.nextBuild(ev, p.id, x => x.buildId !== first.buildId && x.trigger === 'auto');
    expect(b).toMatchObject({ trigger: 'auto', stage: 'fast', requestedBy: [bob.id] });
    expect(b.snapshotAt).toBeGreaterThanOrEqual(st.state.dirtySince!);
    await waitFor(() => !h!.compile.status(p.id).state.dirty);
    ev.close();
  });

  test('builds/ gone after a restart (cleaned by hand): opening the PDF compiles again instead of a 404 under ✓; 编译 is not "cached"', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': MINIMAL_MAIN });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const first = await h.nextBuild(ev, p.id);
    expect(first.artifacts).toContain('output.pdf');
    await h.compile.idle();
    ev.close();
    rmSync(join(h.dataDir, 'builds'), { recursive: true, force: true });
    await h.restart();
    expect(h.compile.store.byId(first.buildId)?.artifacts).toEqual([]);
    const ev2 = await h.s.events(h.owner);
    h.presence.setPdfViewers(p.id, 1);              // the last build's PDF is gone: stale, an auto compile at once
    const again = await h.nextBuild(ev2, p.id, b => b.buildId !== first.buildId);
    expect(again).toMatchObject({ trigger: 'auto', hasPdf: true, cacheHit: false });
    expect(again.artifacts).toContain('output.pdf');
    ev2.close();
  });

  test('manual compiles are rate limited per user (limits.manualCompilesPer10s)', async () => {
    h = await compileHarness({ settings: { limits: { manualCompilesPer10s: 2 } } });
    const p = await h.project();
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    const res = await h.owner.fetch(`/api/projects/${p.id}/compile`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('no main file → 409; a deleted project → 404', async () => {
    h = await compileHarness();
    const p = await h.project({ 'notes.txt': 'x' });
    h.docs.setMainPath(p.id, null);
    const err = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {}).catch(e => e);
    expect((err as HttpError).code).toBe('conflict');
    h.projects.add({ ...p.row, deletedAt: Date.now() });
    expect(() => h!.compile.request({ projectId: p.id, userId: h!.owner.id, trigger: 'manual' })).toThrow(/不存在/);
  });
});

describe('format dumps, clear cache, purge', () => {
  test('a preview reports the format missing → a dump runs → the next preview uses it', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': sectioned() }, { autoCompile: false });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    expect(await h.nextBuild(ev, p.id, b => b.stage === 'fast')).toMatchObject({ formatState: 'missing' });
    expect(h.worker.jobs[0]!.formatPolicy).toBe('use');
    await waitFor(() => h!.worker.formats.length === 1);
    await h.compile.idle();
    expect(h.worker.formats[0]).toMatchObject({ projectId: p.id, compiler: 'pdflatex', mainPath: 'main.tex' });
    h.docs.edit(fid, sectioned().replace('Alpha', 'Alpha!'), h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const used = await h.nextBuild(ev, p.id, b => b.stage === 'fast');
    expect(used).toMatchObject({ formatState: 'used' });
    // Full builds do not use the format by default (formatCacheStages = ['fast']).
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    expect(await h.nextBuild(ev, p.id, b => b.stage === 'full' && b.snapshotAt >= used.snapshotAt))
      .toMatchObject({ stage: 'full', formatState: 'disabled' });
    expect(h.worker.jobs.at(-1)!.formatPolicy).toBe('off');
    ev.close();
  });

  test('a ctex document class gets the labtex hint in log.json', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': '\\documentclass{ctexart}\n\\begin{document}\n你好\n\\end{document}\n' }, { autoCompile: false });
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, p.id);
    expect(b.formatState).toBe('disabled');
    const log = await (await h.owner.fetch(BINARY.artifact(p.id, b.buildId, 'log.json'))).json() as ParsedLog;
    expect(log.entries.at(-1)).toMatchObject({ level: 'info', source: 'labtex', message: expect.stringContaining('\\usepackage{ctex}') });
    ev.close();
  });

  test('clear-cache drops the warm directory on the worker; purge removes the builds and forgets the project', async () => {
    h = await compileHarness();
    const p = await h.project();
    const ev = await h.s.events(h.owner);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    await h.nextBuild(ev, p.id);
    await h.owner.api('POST /api/projects/:projectId/compile/clear-cache', { projectId: p.id });
    expect(h.worker.dropped).toEqual([p.id]);
    await h.compile.purge(p.id);
    expect(existsSync(join(h.dataDir, 'builds', String(p.id)))).toBe(false);
    expect(h.worker.dropped).toEqual([p.id, p.id]);
    expect(h.compile.schedulerState.projects.has(p.id)).toBe(false);
    ev.close();
  });
});

describe('reserved paths stay out of the job (§3.4, §6.6): the worker never answers bad_path for a valid project', () => {
  test('a project latexmkrc after the admin turns the switch off; output.* left next to a main file that moved', async () => {
    h = await compileHarness({ settings: { compile: { allowProjectLatexmkrc: true } } });
    const p = await h.project({ 'main.tex': MINIMAL_MAIN, latexmkrc: '$pdf_mode = 1;\n' });
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const withRc = await h.nextBuild(ev, p.id);
    expect(withRc).toMatchObject({ outcome: 'ok', hasPdf: true });
    expect(h.worker.jobs.at(-1)!.manifest.map(m => m.path).sort()).toEqual(['latexmkrc', 'main.tex']);

    // Switched off: the file stays in the project, but no build sees it — and a different key, so no stale hit.
    h.s.deps.settings.patch({ compile: { allowProjectLatexmkrc: false } }, 0);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const without = await h.nextBuild(ev, p.id);
    expect(without).toMatchObject({ outcome: 'ok', hasPdf: true, cacheHit: false });
    expect(without.buildId).not.toBe(withRc.buildId);
    expect(h.worker.jobs.at(-1)!).toMatchObject({ allowProjectLatexmkrc: false, manifest: [expect.objectContaining({ path: 'main.tex' })] });
    expect(h.worker.jobs.at(-1)!.manifest).toHaveLength(1);
    // The same content again: a cache hit on the key without the latexmkrc.
    expect(await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' }))
      .toMatchObject({ status: 'cached', build: { buildId: without.buildId } });

    // output.* made when the main file lived elsewhere; reserved in the main file's directory now.
    // (h.project makes the first file the main file: paper/main.tex.)
    const q = await h.project({ 'paper/main.tex': MINIMAL_MAIN, 'paper/output.aux': 'stale', 'paper/fig.tex': 'x', 'output.pdf': 'old' });
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: q.id }, { mode: 'full' });
    expect(await h.nextBuild(ev, q.id)).toMatchObject({ outcome: 'ok', hasPdf: true, mainPath: 'paper/main.tex' });
    expect(h.worker.jobs.at(-1)!.manifest.map(m => m.path).sort()).toEqual(['output.pdf', 'paper/fig.tex', 'paper/main.tex']);
    ev.close();
  });

  test('the FakeWorker, like the worker, refuses a manifest with a reserved name', async () => {
    h = await compileHarness();
    const p = await h.project({ 'main.tex': MINIMAL_MAIN });
    const health = await h.worker.health();
    const base = h.compile.store.outDirRel(p.id, 'x');
    const blob = await h.s.deps.blobs.put(Buffer.from(MINIMAL_MAIN), { durable: false });
    const result = await h.worker.run({
      protocol: health.protocol, jobId: 'mgqakhhc-a1b2', projectId: p.id, stage: 'full', compiler: 'pdflatex', mainPath: 'main.tex',
      shellEscape: 'restricted', includeOnly: null, formatPolicy: 'off', memoize: false, allowProjectLatexmkrc: false,
      manifest: [{ path: 'main.tex', hash: blob.hash, size: blob.size }, { path: 'latexmkrc', hash: blob.hash, size: blob.size }],
      outDir: base, limits: { timeoutMs: 10_000, memoryMb: 512, cpuPercent: 100, tasksMax: 64, fsizeMb: 64, tmpMb: 64, outputMaxMb: 64 },
    }, new AbortController().signal);
    expect(result).toMatchObject({ status: 'error', reason: 'bad_path', error: 'latexmkrc is a reserved name' });
  });
});
