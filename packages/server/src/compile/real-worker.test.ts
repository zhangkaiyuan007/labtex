// Core against the real Rust worker (ARCH §9.1 "真实编译", §9.5 #12): `runner: 'worker'` spawns
// target/debug/labtex-worker. Skipped when the binary has not been built; the tectonic cases are also
// skipped when tectonic or its warmed cache (scripts/warm-tectonic.mjs) is missing — tectonic runs with
// --only-cached in the sandbox, so a cold cache cannot compile anything.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuildView, ParsedLog } from '@labtex/shared';
import { BINARY } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { BlobStore } from '../contracts.ts';
import { FakeChannels, FakeCollabAdmin, FakeDocService, FakePresence, FakeProjects } from '../testing/fakes.ts';
import { hasWorkerBinary, startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { fakeLinePosition, fakePages, sourceLines } from './fake-engine.ts';
import type { CompileServiceImpl } from './service.ts';

const tex = (rel: string) => readFileSync(new URL(`../../../../fixtures/tex/${rel}`, import.meta.url), 'utf8');
const TECTONIC_CACHE = join(homedir(), '.cache', 'tectonic');
const hasTectonic = existsSync('/usr/bin/tectonic') && existsSync(TECTONIC_CACHE) && readdirSync(TECTONIC_CACHE).length > 0;

interface Env {
  s: TestServer; dataDir: string; docs: FakeDocService; projects: FakeProjects; owner: TestUser; compile: CompileServiceImpl;
}

async function boot(engine: 'fake' | 'tectonic'): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), `labtex-real-${engine}-`));
  let s!: TestServer;
  const blobs: BlobStore = {
    put: (b, o) => s.deps.blobs.put(b, o), has: h => s.deps.blobs.has(h), path: h => s.deps.blobs.path(h),
    read: h => s.deps.blobs.read(h), gc: (r, m) => s.deps.blobs.gc(r, m),
  };
  const docs = new FakeDocService({ blobs });
  const projects = new FakeProjects();
  s = await startTestServer({
    runner: 'worker', engine, dataDir,
    overrides: { projects, channels: new FakeChannels(), collab: { docs, presence: new FakePresence(), collab: new FakeCollabAdmin() } },
  });
  const compile = s.deps.compile as CompileServiceImpl;
  await waitFor(() => compile.monitor.up, 10_000, 'worker up');
  return { s, dataDir, docs, projects, owner: await s.createUser(), compile };
}

async function paper(env: Env, files: Record<string, string>) {
  const p = await env.s.createProject(env.owner, { files: { 'main.tex': '' } });
  env.projects.add({ id: p.id, channelId: p.channelId, autoCompile: false }, { topicId: p.topicId });
  return { id: p.id, fileIds: env.docs.seed(p.id, files) };
}

async function compileOnce(env: Env, projectId: number, mode: 'fast' | 'full'): Promise<BuildView> {
  const before = env.compile.store.list(projectId, 1)[0]?.buildId;
  env.compile.request({ projectId, userId: env.owner.id, trigger: 'manual', mode, force: true });
  await waitFor(() => {
    const b = env.compile.store.list(projectId, 1)[0];
    return b && b.buildId !== before && b.stage === mode;
  }, 60_000, `${mode} build`);
  await env.compile.idle();
  return env.compile.store.list(projectId, 5).find(b => b.stage === mode)!;
}

async function close(env: Env | undefined): Promise<void> {
  if (!env) return;
  await env.s.close();
  rmSync(env.dataDir, { recursive: true, force: true });
}

describe.skipIf(!hasWorkerBinary())('the Rust worker, fake engine (§6.15 implemented twice)', () => {
  let env: Env | undefined;
  beforeAll(async () => {
    env = await boot('fake');
  }, 30_000);
  afterAll(() => close(env));

  test('log.json and SyncTeX of the Rust fake agree with the TypeScript fake', async () => {
    const main = tex('error/main.tex');
    const p = await paper(env!, { 'main.tex': main });
    const b = await compileOnce(env!, p.id, 'fast');
    expect(b).toMatchObject({ engineImpl: 'fake-1', outcome: 'errors', hasPdf: true, firstError: { path: 'main.tex', line: 12 } });
    const log = await (await env!.owner.fetch(BINARY.artifact(p.id, b.buildId, 'log.json'))).json() as ParsedLog;
    expect(log.entries[0]).toMatchObject({ level: 'error', path: 'main.tex', line: 12, fileId: p.fileIds['main.tex'] });
    const pages = fakePages(main);
    const n = sourceLines(main).length;
    for (const line of [4, 8, 12]) {
      const want = fakeLinePosition(pages, line, n)!;
      const fwd = await env!.compile.synctexCode(p.id, b.buildId, { fileId: p.fileIds['main.tex']!, line });
      expect(fwd[0]).toMatchObject({ page: want.page });
      expect(fwd[0]!.v).toBeCloseTo(want.v, 2);
      const back = await env!.compile.synctexPdf(p.id, b.buildId, { page: want.page, h: 100, v: want.v + 5 });
      expect(Math.abs(back!.line - line)).toBeLessThanOrEqual(1);
    }
  }, 60_000);
});

describe.skipIf(!hasWorkerBinary() || !hasTectonic)('§9.5 #12 real compiles with tectonic', () => {
  let env: Env | undefined;
  beforeAll(async () => {
    env = await boot('tectonic');
  }, 30_000);
  afterAll(() => close(env));

  test('minimal → a PDF without errors; SyncTeX goes both ways', async () => {
    const p = await paper(env!, { 'main.tex': tex('minimal/main.tex') });
    const b = await compileOnce(env!, p.id, 'full');
    // Only the environment decides a skip (hasTectonic above); a build that fails here is a failure.
    expect(b).toMatchObject({ engineImpl: 'tectonic-0.17.0', outcome: 'ok', errors: 0, hasPdf: true });
    const pdf = Buffer.from(await (await env!.owner.fetch(BINARY.artifact(p.id, b.buildId, 'output.pdf'))).arrayBuffer());
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const fwd = await env!.compile.synctexCode(p.id, b.buildId, { fileId: p.fileIds['main.tex']!, line: 3 });
    expect(fwd[0]).toMatchObject({ page: 1 });
    const back = await env!.compile.synctexPdf(p.id, b.buildId, { page: 1, h: fwd[0]!.h + 5, v: fwd[0]!.v + fwd[0]!.height / 2 });
    expect(back).toMatchObject({ path: 'main.tex', fileId: p.fileIds['main.tex'] });
    expect(Math.abs(back!.line - 3)).toBeLessThanOrEqual(1);
  }, 120_000);

  test('error fixture → outcome errors, a PDF, and the log points at main.tex:12', async () => {
    const p = await paper(env!, { 'main.tex': tex('error/main.tex') });
    const b = await compileOnce(env!, p.id, 'full');
    // ARCH §9.5 #12: a PDF despite the error. TeX Live gets there with latexmk -f; tectonic with
    // `-Z continue-on-errors`, which WP5 passes on both stages (contract-changes "WP5 · tectonic 加 …").
    expect(b).toMatchObject({
      outcome: 'errors', hasPdf: true, errors: 1,
      firstError: { path: 'main.tex', line: 12, fileId: p.fileIds['main.tex'], message: 'Undefined control sequence.' },
    });
  }, 120_000);

  test('multi-file: changing chapters/intro.tex alone syncs one file the second time', async () => {
    const p = await paper(env!, { 'main.tex': tex('multi-file/main.tex'), 'chapters/intro.tex': tex('multi-file/chapters/intro.tex') });
    const b1 = await compileOnce(env!, p.id, 'full');
    expect(b1).toMatchObject({ outcome: 'ok', hasPdf: true });
    env!.docs.edit(p.fileIds['chapters/intro.tex']!, 'This is the changed introduction.\n', env!.owner.id);
    const b2 = await compileOnce(env!, p.id, 'full');
    expect(b2.outcome).toBe('ok');
    const timings = (id: string) => JSON.parse(env!.s.deps.db.get<{ timings: string }>(
      `SELECT timings FROM compiles WHERE build_id = ?`, id)!.timings) as { filesWritten: number };
    expect(timings(b2.buildId).filesWritten).toBe(1);
  }, 120_000);
});
