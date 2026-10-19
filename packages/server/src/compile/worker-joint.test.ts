// ARCH §9.5 #6–#11 and #17 with `runner: 'worker'`: core's real CompileServiceImpl talks HTTP to the Rust
// labtex-worker (target/debug, fake engine) instead of the in-process FakeWorker, so these are the WP4 ↔ WP5
// joint specs (ARCH §11 WP5 acceptance). They mirror service.test.ts, but the Rust worker's internals are not
// visible: jobs are counted through `compiles` rows, and the rest is asserted on what clients see (the API and
// SSE events). Plus the format cache and memoize end to end. Skipped when the worker binary is not built.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BINARY, type BuildView, type CompileJobView, type ParsedLog, type ProjectRow, type SystemEvent } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import type { BlobStore } from '../contracts.ts';
import { FakeChannels, FakeCollabAdmin, FakeDocService, FakePresence, FakeProjects } from '../testing/fakes.ts';
import {
  hasWorkerBinary, sleep, startTestServer, waitFor, type StartTestServerOptions, type TestServer, type TestUser,
} from '../testing/server.ts';
import type { EventStream } from '../testing/sse-client.ts';
import { fakeLinePosition, fakePages, sourceLines } from './fake-engine.ts';
import type { CompileServiceImpl } from './service.ts';
import { MINIMAL_MAIN, nextOf, received } from './test-harness.ts';

const sectioned = () =>
  '\\documentclass{article}\n\\begin{document}\n\\section{One}\nAlpha line.\nBeta line.\n\\section{Two}\nGamma line.\nDelta line.\n\\end{document}\n';

interface Joint {
  s: TestServer;
  dataDir: string;
  docs: FakeDocService;
  channels: FakeChannels;
  owner: TestUser;
  compile: CompileServiceImpl;
  project(files?: Record<string, string>, row?: Partial<ProjectRow>): Promise<{ id: number; fileIds: Record<string, number> }>;
  /** The `compiles` rows of a project (one per job the worker ran; cache hits add none), oldest first. */
  jobs(projectId: number): Array<{ stage: string; build_id: string; trigger: string }>;
  nextBuild(ev: EventStream, projectId: number, pred?: (b: BuildView) => boolean, timeoutMs?: number): Promise<BuildView>;
  close(): Promise<void>;
}

async function joint(settings?: StartTestServerOptions['settings']): Promise<Joint> {
  const dataDir = mkdtempSync(join(tmpdir(), 'labtex-joint-'));
  let s!: TestServer;
  const blobs: BlobStore = {
    put: (b, o) => s.deps.blobs.put(b, o), has: h => s.deps.blobs.has(h), path: h => s.deps.blobs.path(h),
    read: h => s.deps.blobs.read(h), gc: (r, m) => s.deps.blobs.gc(r, m),
  };
  const docs = new FakeDocService({ blobs });
  const projects = new FakeProjects();
  const channels = new FakeChannels();
  try {
    s = await startTestServer({
      runner: 'worker', engine: 'fake', dataDir, ...(settings ? { settings } : {}),
      overrides: { projects, channels, collab: { docs, presence: new FakePresence(), collab: new FakeCollabAdmin() } },
    });
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
  const compile = s.deps.compile as CompileServiceImpl;
  await waitFor(() => compile.monitor.up, 10_000, 'worker up');
  const owner = await s.createUser({ username: 'owner' });
  return {
    s, dataDir, docs, channels, owner, compile,
    async project(files = { 'main.tex': MINIMAL_MAIN }, row = {}) {
      const p = await s.createProject(owner, { files: { 'main.tex': '' } });
      projects.add({ id: p.id, channelId: p.channelId, createdBy: owner.id, ...row }, { topicId: p.topicId });
      return { id: p.id, fileIds: docs.seed(p.id, files, { mainPath: 'main.tex' }) };
    },
    jobs: projectId => s.deps.db.all(`SELECT stage, build_id, trigger FROM compiles WHERE project_id = ? ORDER BY rowid`, projectId),
    async nextBuild(ev, projectId, pred = () => true, timeoutMs = 8000) {
      return (await nextOf(ev, 'compile.build', e => e.projectId === projectId && pred(e.build), timeoutMs)).build;
    },
    async close() {
      await s.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(!hasWorkerBinary())('§9.5 #6–#11, #17 against the Rust worker (fake engine)', () => {
  let h: Joint | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  test('#6 manual chain: fast → full for the requester; Range 206; again → cached', async () => {
    h = await joint();
    const p = await h.project({ 'main.tex': sectioned() });
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    const accepted = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(accepted).toMatchObject({ status: 'running', job: { stage: 'fast', then: 'full', requestedBy: [h.owner.id] } });
    const fast = await h.nextBuild(ev, p.id);
    expect(fast).toMatchObject({ stage: 'fast', outcome: 'ok', requestedBy: [h.owner.id], hasPdf: true, pageCount: 2, engineImpl: 'fake-1' });
    const full = await h.nextBuild(ev, p.id);
    expect(full).toMatchObject({ stage: 'full', outcome: 'ok', requestedBy: [h.owner.id], cacheHit: false });
    await waitFor(async () => (await ev.next('compile.job')).job === null, 5000, 'idle job event');
    const seq = received(ev, ['compile.job', 'compile.build']).map(e =>
      e.type === 'compile.build' ? `build:${e.build.stage}` : e.type === 'compile.job' ? `job:${e.job ? `${e.job.state}:${e.job.stage}` : 'idle'}` : '');
    expect(seq.filter((x, i) => x !== seq[i - 1])).toEqual(['job:running:fast', 'build:fast', 'job:running:full', 'build:full', 'job:idle']);

    const res = await h.owner.fetch(BINARY.artifact(p.id, full.buildId, 'output.pdf'), { headers: { Range: 'bytes=0-99' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toMatch(/^bytes 0-99\/\d+$/);
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
    const again = await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    expect(again).toMatchObject({ status: 'cached', build: { buildId: full.buildId, cacheHit: true } });
    expect(h.jobs(p.id).map(j => j.stage)).toEqual(['fast', 'full']);
    ev.close();
  });

  test('#7 dedupe: two users within 50 ms → one chain, the same buildId', async () => {
    h = await joint();
    const p = await h.project({ 'main.tex': `%!fake delay=300\n${MINIMAL_MAIN}` });
    const bob = await h.s.createUser();
    h.s.addProjectMember(p.id, bob, 'editor');
    const ev = await h.s.events(bob);
    await ev.next('hello');
    const [a, b] = await Promise.all([
      h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {}),
      sleep(30).then(() => bob.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {})),
    ]);
    expect(a.status).toBe('running');
    expect(b.status).toBe('attached');
    const jobOf = (r: typeof a) => (r as { job: CompileJobView }).job;
    expect(jobOf(b).buildId).toBe(jobOf(a).buildId);
    const fast = await h.nextBuild(ev, p.id, x => x.stage === 'fast');
    expect(fast).toMatchObject({ buildId: jobOf(a).buildId, requestedBy: expect.arrayContaining([h.owner.id, bob.id]) });
    await h.nextBuild(ev, p.id, x => x.stage === 'full');
    await h.compile.idle();
    expect(h.jobs(p.id).map(j => j.stage)).toEqual(['fast', 'full']);
    ev.close();
  });

  test('#8 latest-wins: 5 autos while a job runs → exactly 2 jobs, the second with the last content', async () => {
    h = await joint({ compile: { fullAfterIdleMs: 600_000 } });
    const p = await h.project({ 'main.tex': `%!fake delay=800\n${MINIMAL_MAIN}` }, { fastPass: false });
    const fid = p.fileIds['main.tex']!;
    h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'manual', mode: 'full' });
    await waitFor(() => h!.compile.status(p.id).job?.state === 'running', 5000, 'first job running');
    let last = '';
    for (let i = 1; i <= 5; i++) {
      last = `%!fake delay=50\n${MINIMAL_MAIN}% edit ${i}\n`;
      h.docs.edit(fid, last, h.owner.id);
      expect(h.compile.request({ projectId: p.id, userId: h.owner.id, trigger: 'auto' }).status).toBe('queued');
    }
    await waitFor(() => h!.jobs(p.id).length === 2, 8000, 'second job');
    await h.compile.idle();
    await sleep(200);
    const jobs = h.jobs(p.id);
    expect(jobs.map(j => j.trigger)).toEqual(['manual', 'auto']);
    // The second job built the last content: the same content now is a cache hit on exactly that build.
    expect(await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' }))
      .toMatchObject({ status: 'cached', build: { buildId: jobs[1]!.build_id } });
    expect(h.docs.getText(fid)).toBe(last);
  });

  test('#9 timeout: outcome=timeout, fastTimeoutMs 1000 → timeout within 2.5 s', async () => {
    h = await joint({ compile: { fastTimeoutMs: 1000 } });
    const p = await h.project({ 'main.tex': `%!fake outcome=timeout\n${MINIMAL_MAIN}` });
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    const t0 = Date.now();
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, {});
    const b = await h.nextBuild(ev, p.id, () => true, 3000);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(b).toMatchObject({ outcome: 'timeout', stage: 'fast', timeoutMs: 1000, hasPdf: false });
    await h.compile.idle();
    expect(h.jobs(p.id)).toHaveLength(1);
    ev.close();
  });

  test('#10 log.json and SyncTeX of the Rust fake: main.tex:12 first; forward on the §6.15 page; back within ±1 line', async () => {
    h = await joint();
    const main = '\\documentclass{article}\n%!fake error=12:Undefined control sequence.\n\\begin{document}\n\\section{Intro}\n'
      + Array.from({ length: 10 }, (_, i) => `Line ${i + 5}.`).join('\n') + '\n\\section{More}\nTail one.\nTail two.\n\\end{document}\n';
    const p = await h.project({ 'main.tex': main });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, p.id);
    expect(b).toMatchObject({ outcome: 'errors', errors: 1, firstError: { path: 'main.tex', fileId: fid, line: 12 } });
    const parsed = await (await h.owner.fetch(BINARY.artifact(p.id, b.buildId, 'log.json'))).json() as ParsedLog;
    expect(parsed.entries[0]).toMatchObject({ path: 'main.tex', fileId: fid, line: 12, level: 'error' });
    const pages = fakePages(main);
    const lines = sourceLines(main).length;
    for (const line of [4, 7, 12, 16, 18]) {
      const want = fakeLinePosition(pages, line, lines)!;
      const { positions } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/code',
        { projectId: p.id, buildId: b.buildId }, { fileId: fid, line });
      expect(positions[0]).toMatchObject({ page: want.page });
      expect(positions[0]!.v).toBeCloseTo(want.v, 3);
      const { location } = await h.owner.api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf',
        { projectId: p.id, buildId: b.buildId }, { page: want.page, h: 100, v: want.v + 5 });
      expect(Math.abs(location!.line - line)).toBeLessThanOrEqual(1);
    }
    ev.close();
  });

  test('#11 failure card: manual failure → card; another error → rev 2; fixed → recovered', async () => {
    h = await joint();
    const cards = () => h!.channels.callsOf('upsertSystem').map(([key, , ev]) => ({ key, ev: ev as Extract<SystemEvent, { type: 'compile_failed' }> }));
    const p = await h.project({ 'main.tex': `%!fake error=3:Undefined control sequence.\n${MINIMAL_MAIN}` });
    const fid = p.fileIds['main.tex']!;
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    expect((await h.nextBuild(ev, p.id)).outcome).toBe('errors');
    await waitFor(() => cards().length === 1, 5000, 'first card');
    expect(cards()[0]!.ev).toMatchObject({ type: 'compile_failed', state: 'failing', rev: 1, firstError: { line: 3 } });
    h.docs.edit(fid, `%!fake error=4:Missing $ inserted.\n${MINIMAL_MAIN}`, h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    await h.nextBuild(ev, p.id);
    await waitFor(() => cards().length === 2, 5000, 'second card version');
    expect(cards()[1]).toMatchObject({ key: cards()[0]!.key, ev: { state: 'failing', rev: 2, firstError: { line: 4 } } });
    h.docs.edit(fid, MINIMAL_MAIN, h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    expect((await h.nextBuild(ev, p.id)).outcome).toBe('ok');
    await waitFor(() => cards().length === 3, 5000, 'recovered card');
    expect(cards()[2]).toMatchObject({ key: cards()[0]!.key, ev: { state: 'recovered', rev: 3 } });
    ev.close();
  });

  test('#17 artifact paths: a traversal and another project\'s build are 404', async () => {
    h = await joint();
    const p = await h.project();
    const q = await h.project();
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: q.id }, { mode: 'fast' });
    const b = await h.nextBuild(ev, q.id);
    const status = async (path: string) => {
      const res = await h!.owner.fetch(path);
      await res.body?.cancel();
      return res.status;
    };
    expect(await status(`/api/projects/${p.id}/builds/..%2F${q.id}%2F${b.buildId}/files/output.pdf`)).toBe(404);
    expect(await status(`/api/projects/${p.id}/builds/${b.buildId}/files/output.pdf`)).toBe(404);
    expect(await status(`/api/projects/${q.id}/builds/${b.buildId}/files/output.pdf`)).toBe(200);
    ev.close();
  });

  test('format cache through core: missing → dump on the worker → the next preview uses it', async () => {
    h = await joint();
    const p = await h.project({ 'main.tex': sectioned() }, { autoCompile: false });
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    expect(await h.nextBuild(ev, p.id, b => b.stage === 'fast')).toMatchObject({ formatState: 'missing' });
    // The dump lands in the worker's format cache (§6.11: <cacheRoot>/fmt/<engineImpl>/<candidate>/status.json).
    const fmtDir = join(h.dataDir, 'worker-cache', 'fmt', 'fake-1');
    await waitFor(() => {
      try {
        return readdirSync(fmtDir).some(d => readFileSync(join(fmtDir, d, 'status.json'), 'utf8').includes('"ok"'));
      } catch {
        return false;
      }
    }, 8000, 'format dumped');
    await h.compile.idle();
    h.docs.edit(p.fileIds['main.tex']!, sectioned().replace('Alpha', 'Alpha!'), h.owner.id);
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'fast' });
    expect(await h.nextBuild(ev, p.id, b => b.stage === 'fast')).toMatchObject({ formatState: 'used', outcome: 'ok' });
    ev.close();
  });

  test('memoize through core: the extracting build is not cached and is followed by a clean one', async () => {
    h = await joint({ compile: { fullAfterIdleMs: 600_000 } });
    const p = await h.project({ 'main.tex': `%!fake memoize=2\n${MINIMAL_MAIN}` }, { autoCompile: false, fastPass: false });
    const ev = await h.s.events(h.owner);
    await ev.next('hello');
    await h.owner.api('POST /api/projects/:projectId/compile', { projectId: p.id }, { mode: 'full' });
    const b1 = await h.nextBuild(ev, p.id);
    expect(b1).toMatchObject({ memoize: true, outcome: 'ok', outcomeReason: 'memoize_externs' });
    const b2 = await h.nextBuild(ev, p.id);
    expect(b2).toMatchObject({ trigger: 'background', stage: 'full', outcome: 'ok', outcomeReason: null, cacheKey: b1.cacheKey });
    await h.compile.idle();
    expect(h.jobs(p.id).map(j => j.trigger)).toEqual(['manual', 'background']);
    ev.close();
  });
});
