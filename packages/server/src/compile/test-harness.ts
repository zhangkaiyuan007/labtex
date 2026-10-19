// Test harness for the compile module's integration tests: a real core (startTestServer: SQLite, HTTP,
// SSE) with the real CompileServiceImpl and the in-process FakeWorker, and WP0's fakes for the modules
// compile depends on (DocService, PresenceService, ProjectService, ChannelService — ARCH §11 WP4 依赖).
//
// Projects are created twice over: as database rows (permissions, foreign keys of `compiles` and
// `compile_episodes`) and in the fakes (the content the compile service sees). Only used by tests.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuildView, DeepPartial, ProjectRow, RuntimeSettings, ServerEvent } from '@labtex/shared';
import type { BlobStore } from '../contracts.ts';
import { FakeChannels, FakeCollabAdmin, FakeDocService, FakePresence, FakeProjects } from '../testing/fakes.ts';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import type { EventStream } from '../testing/sse-client.ts';
import { FakeWorker } from './fake-worker.ts';
import type { CompileServiceImpl } from './service.ts';

export const MINIMAL_MAIN = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n';

export interface HarnessProject {
  id: number;
  topicId: number;
  /** path → fileId, as the compile service sees them (FakeDocService ids). */
  fileIds: Record<string, number>;
  row: ProjectRow;
}

export interface CompileHarness {
  s: TestServer;
  dataDir: string;
  worker: FakeWorker;
  docs: FakeDocService;
  presence: FakePresence;
  projects: FakeProjects;
  channels: FakeChannels;
  compile: CompileServiceImpl;
  owner: TestUser;
  /** A paper owned by `owner`: database rows + the same files in FakeDocService. */
  project(files?: Record<string, string>, row?: Partial<ProjectRow>): Promise<HarnessProject>;
  /** Waits for the next compile.build event of `projectId` matching `pred` on `ev` (earlier ones are consumed). */
  nextBuild(ev: EventStream, projectId: number, pred?: (b: BuildView) => boolean, timeoutMs?: number): Promise<BuildView>;
  /** Restarts core on the same data directory and fakes (the old compile service is shut down first). */
  restart(): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  settings?: DeepPartial<RuntimeSettings>;
  slots?: number;
}

/** A BlobStore that forwards to the server's real one once it exists (FakeDocService needs one up front). */
function lateBlobs(get: () => BlobStore): BlobStore {
  return {
    put: (bytes, opts) => get().put(bytes, opts),
    has: hash => get().has(hash),
    path: hash => get().path(hash),
    read: hash => get().read(hash),
    gc: (isReferenced, minAgeMs) => get().gc(isReferenced, minAgeMs),
  };
}

export async function compileHarness(opts: HarnessOptions = {}): Promise<CompileHarness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'labtex-compile-'));
  let s!: TestServer;
  const docs = new FakeDocService({ blobs: lateBlobs(() => s.deps.blobs) });
  const presence = new FakePresence();
  const projects = new FakeProjects();
  const channels = new FakeChannels();
  const worker = new FakeWorker({ blobsDir: join(dataDir, 'blobs'), buildsDir: join(dataDir, 'builds'), slots: opts.slots ?? 4 });
  const overrides = { projects, channels, worker, collab: { docs, presence, collab: new FakeCollabAdmin() } };
  s = await startTestServer({ dataDir, overrides, ...(opts.settings ? { settings: opts.settings } : {}) });
  const owner = await s.createUser({ username: 'owner' });

  const h: CompileHarness = {
    s, dataDir, worker, docs, presence, projects, channels, owner,
    get compile() {
      return s.deps.compile as CompileServiceImpl;
    },
    async project(files = { 'main.tex': MINIMAL_MAIN }, row = {}) {
      const p = await s.createProject(owner, { files: { 'main.tex': '' } });
      const r = projects.add({ id: p.id, channelId: p.channelId, createdBy: owner.id, ...row }, { topicId: p.topicId });
      const fileIds = docs.seed(p.id, files, { mainPath: 'main.tex' in files ? 'main.tex' : Object.keys(files)[0]! });
      return { id: p.id, topicId: p.topicId, fileIds, row: r };
    },
    async nextBuild(ev, projectId, pred = () => true, timeoutMs = 5000) {
      return (await nextOf(ev, 'compile.build', e => e.projectId === projectId && pred(e.build), timeoutMs)).build;
    },
    async restart() {
      await (s.deps.compile as CompileServiceImpl).shutdown();
      s = await s.restart();
      h.s = s;
      await (s.deps.compile as CompileServiceImpl).whenWorkerProbed();
    },
    async close() {
      await s.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  await h.compile.whenWorkerProbed();
  return h;
}

/** The next event of `type` matching `pred`; non-matching ones of that type are consumed. */
export async function nextOf<K extends ServerEvent['type']>(ev: EventStream, type: K, pred: (e: Extract<ServerEvent, { type: K }>) => boolean,
                                                             timeoutMs = 5000): Promise<Extract<ServerEvent, { type: K }>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`no matching '${type}' event within ${timeoutMs} ms`);
    const e = await ev.next(type, left);
    if (pred(e)) return e;
  }
}

/** Every event of the given types the stream has received so far, in order. */
export function received(ev: EventStream, types: ReadonlyArray<ServerEvent['type']>): ServerEvent[] {
  return ev.frames.filter(f => (types as readonly string[]).includes(f.event)).map(f => JSON.parse(f.data) as ServerEvent);
}

export { waitFor };
