// startTestServer (ARCH §9.2): a real core on 127.0.0.1:<random port> with a temporary dataDir — real
// SQLite, real HTTP, real SSE (and real /collab once WP3 lands) — plus helpers to create users, channels
// and projects directly in the database and to talk to the server as those users.
//
//   const s = await startTestServer();
//   const alice = await s.createUser();
//   const p = await s.createProject(alice, { files: { 'main.tex': '…' } });
//   const ev = s.events(alice); await (await ev).next('hello');
//   await s.close();
//
// WP0 additions to the §9.2 signature (all optional): `overrides` (fakes for business modules), `mount`
// (extra routes), `hub` (EventHub tuning), TestUser.fetch / sessionId / password, TestServer.addProjectMember /
// addChannelMember / core, events(u, { lastEventId }). WP0.5: `http` (the startup config's http section:
// trustedProxies, maxBodyBytes).

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  CSRF_HEADER, fillPath, HttpError, isApiErrorBody, splitRoute, YDOC_TEXT,
} from '@labtex/shared';
import type {
  Api, Channel, ChannelRole, ChannelVisibility, ColorIndex, DeepPartial, PathParams, ProjectDetail, ProjectRole, RuntimeSettings,
  SiteRole,
} from '@labtex/shared';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { DEFAULT_MAX_BODY_BYTES, DEFAULT_TRUSTED_PROXIES } from '../config/boot.ts';
import type { BootConfig, Deps } from '../contracts.ts';
import type { HubOptions } from '../events/hub.ts';
import type { App } from '../http/app.ts';
import { startCore, type Core, type ServiceOverrides } from '../main.ts';
import {
  addChannelMember, addProjectMember, channelView, insertChannel, insertProject, insertUser, projectDetailView, type FactoryUser,
} from './factories.ts';
import { openEventStream, type EventStream } from './sse-client.ts';
import { workerListening } from './worker-process.ts';

export interface StartTestServerOptions {
  runner?: 'fake' | 'worker';            // fake = in-process FakeWorker (default); worker = spawn target/debug/labtex-worker
  engine?: 'fake' | 'tectonic';          // only with runner = 'worker'
  settings?: DeepPartial<RuntimeSettings>;
  dataDir?: string;                      // default: a new directory under os.tmpdir(), removed by close()
  overrides?: ServiceOverrides;
  mount?: (app: App, deps: Deps) => void;
  hub?: HubOptions;
  /** WP0.5: overrides of the startup config's http section (defaults as in a config file without it). */
  http?: Partial<BootConfig['http']>;
}

export interface TestUser {
  id: number; username: string; token: string; cookie: string;
  api<K extends keyof Api>(route: K, params: PathParams<K>, body?: Api[K]['req']): Promise<Api[K]['res']>;
  // WP0 additions
  sessionId: number; displayName: string; siteRole: SiteRole; colorIndex: ColorIndex; password: string;
  /** fetch() against the server with this user's cookie and the CSRF header; `path` starts with '/'. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

export interface DocConnection { provider: HocuspocusProvider; doc: Y.Doc; text: Y.Text; awareness: Awareness; destroy(): void }

export interface TestServer {
  url: string; wsUrl: string; deps: Deps; dataDir: string;
  createUser(p?: { username?: string; siteRole?: SiteRole; displayName?: string; colorIndex?: ColorIndex }): Promise<TestUser>;
  createChannel(admin: TestUser, p?: { name?: string; visibility?: ChannelVisibility }): Promise<Channel>;
  createProject(owner: TestUser, p?: { name?: string; files?: Record<string, string | Uint8Array>; channelId?: number; mainPath?: string }): Promise<ProjectDetail>;
  connectDoc(u: TestUser, docName: string): Promise<DocConnection>;
  events(u: TestUser, opts?: { lastEventId?: string | null }): Promise<EventStream>;
  crash(): Promise<void>;
  restart(): Promise<TestServer>;
  close(): Promise<void>;
  // WP0 additions
  core: Core;
  addProjectMember(projectId: number, u: TestUser, role: ProjectRole): void;
  addChannelMember(channelId: number, u: TestUser, role?: ChannelRole): void;
  /** Logs `u` in again: a second session (another tab or device). */
  newSession(u: TestUser): TestUser;
}

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

export function workerBinaryPath(): string {
  return join(REPO_ROOT, 'target', 'debug', 'labtex-worker');
}

/** For `test.skipIf(!hasWorkerBinary())` around runner: 'worker' tests (§9.1). */
export function hasWorkerBinary(): boolean {
  return existsSync(workerBinaryPath());
}

export function startTestServer(opts: StartTestServerOptions = {}): Promise<TestServer> {
  return boot(opts, opts.dataDir === undefined);
}

/** `ownsDir`: this server deletes dataDir on close() (a temp dir it created, or inherited through restart()). */
async function boot(opts: StartTestServerOptions, ownsDir: boolean): Promise<TestServer> {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'labtex-test-'));
  let worker: ChildProcess | null = null;
  try {
    const config: BootConfig = {
      listen: { host: '127.0.0.1', port: 0 },
      publicUrl: 'http://127.0.0.1',            // corrected to the real port once listening
      devOrigins: [],
      dataDir,
      webDist: null,
      cookieSecure: false,
      worker: { runner: 'fake', url: 'http://127.0.0.1:3101', secretFile: null },
      http: { trustedProxies: [...DEFAULT_TRUSTED_PROXIES], maxBodyBytes: DEFAULT_MAX_BODY_BYTES, ...opts.http },
    };
    if (opts.runner === 'worker') {
      const w = await spawnWorker(dataDir, opts.engine ?? 'fake');
      worker = w.process;
      config.worker = { runner: 'http', url: w.url, secretFile: w.secretFile };
    }
    const core = await startCore(config, { overrides: opts.overrides, settings: opts.settings, mount: opts.mount, hub: opts.hub });
    config.publicUrl = core.url;
    return makeTestServer(core, opts, dataDir, ownsDir, worker);
  } catch (err) {
    worker?.kill('SIGKILL');
    if (ownsDir) rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
}

function makeTestServer(core: Core, opts: StartTestServerOptions, dataDir: string, ownsDir: boolean, worker: ChildProcess | null): TestServer {
  const { deps } = core;
  const url = core.url;
  let dirOwned = ownsDir;
  let stopped = false;
  const openDocs = new Set<DocConnection>();
  const streams = new Set<EventStream>();

  const stopWorker = async () => {
    if (!worker || worker.exitCode !== null) return;
    const exited = new Promise<void>(resolve => worker!.once('exit', () => resolve()));
    worker.kill('SIGTERM');
    const timer = setTimeout(() => worker?.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
  };

  const makeUser = (u: FactoryUser, session: { token: string; sessionId: number }): TestUser => {
    const cookie = `labtex_sid=${session.token}`;
    const doFetch = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set('Cookie', cookie);
      if (!headers.has(CSRF_HEADER)) headers.set(CSRF_HEADER, '1');
      return fetch(url + path, { ...init, headers });
    };
    return {
      id: u.id, username: u.username, displayName: u.displayName, siteRole: u.siteRole, colorIndex: u.colorIndex, password: u.password,
      token: session.token, sessionId: session.sessionId, cookie,
      fetch: doFetch,
      async api<K extends keyof Api>(route: K, params: PathParams<K>, body?: Api[K]['req']): Promise<Api[K]['res']> {
        const { method } = splitRoute(route);
        let path = fillPath(route, params);
        const init: RequestInit = { method };
        if (method === 'GET') {
          const q = toQuery(body);
          if (q) path += `?${q}`;
        } else if (body instanceof FormData) {
          init.body = body;
        } else {
          init.body = JSON.stringify(body ?? {});
          init.headers = { 'Content-Type': 'application/json' };
        }
        const res = await doFetch(path, init);
        const json: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          if (isApiErrorBody(json)) throw new HttpError(json.error.code, json.error.message, json.error.details);
          throw new Error(`${route} → HTTP ${res.status}`);
        }
        return json as Api[K]['res'];
      },
    };
  };

  const ts: TestServer = {
    url,
    wsUrl: url.replace(/^http/, 'ws'),
    deps,
    dataDir,
    core,

    async createUser(p = {}) {
      const u = insertUser(deps.db, p);
      return makeUser(u, deps.sessions.create(u.id, { userAgent: 'labtex-tests', ip: '127.0.0.1' }));
    },

    newSession(u) {
      return makeUser(
        { id: u.id, username: u.username, displayName: u.displayName, siteRole: u.siteRole, colorIndex: u.colorIndex, password: u.password },
        deps.sessions.create(u.id, { userAgent: 'labtex-tests', ip: '127.0.0.1' }));
    },

    async createChannel(admin, p = {}) {
      const c = insertChannel(deps.db, admin.id, p);
      deps.access.invalidate({ channelId: c.id });
      return channelView(deps.db, c.id, admin.id);
    },

    async createProject(owner, p = {}) {
      const channelId = p.channelId ?? (await ts.createChannel(owner)).id;
      const created = await insertProject(deps.db, owner.id, {
        channelId, name: p.name, files: p.files, mainPath: p.mainPath, blobs: deps.blobs,
      });
      deps.access.invalidate({ projectId: created.id, channelId });
      return projectDetailView(deps.db, created.id, deps.access.projectRole(owner.id, created.id) ?? 'owner');
    },

    addProjectMember(projectId, u, role) {
      addProjectMember(deps.db, projectId, u.id, role);
      deps.access.invalidate({ projectId });
    },

    addChannelMember(channelId, u, role = 'member') {
      addChannelMember(deps.db, channelId, u.id, role);
      deps.access.invalidate({ channelId });
    },

    async connectDoc(u, docName) {
      const { HocuspocusProvider } = await import('@hocuspocus/provider');
      const doc = new Y.Doc();
      let provider: HocuspocusProvider | undefined;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`connectDoc(${docName}): not synced within 5 s`)), 5000);
        provider = new HocuspocusProvider({
          url: `${ts.wsUrl}/collab`,
          name: docName,
          document: doc,
          token: u.token,
          onSynced: () => {
            clearTimeout(timer);
            resolve();
          },
          onAuthenticationFailed: ({ reason }) => {
            clearTimeout(timer);
            reject(new Error(`connectDoc(${docName}): authentication failed (${reason})`));
          },
        });
      }).catch(err => {
        provider?.destroy();
        doc.destroy();
        throw err;
      });
      const p = provider!;
      const conn: DocConnection = {
        provider: p, doc, text: doc.getText(YDOC_TEXT), awareness: p.awareness!,
        destroy() {
          openDocs.delete(conn);
          p.destroy();
          doc.destroy();
        },
      };
      openDocs.add(conn);
      return conn;
    },

    async events(u, o = {}) {
      const headers: Record<string, string> = { Cookie: u.cookie };
      if (o.lastEventId) headers['Last-Event-ID'] = o.lastEventId;
      const s = await openEventStream(`${url}/api/events`, headers);
      streams.add(s);
      return s;
    },

    async crash() {
      if (stopped) return;
      stopped = true;
      for (const s of streams) s.close();
      for (const d of [...openDocs]) d.destroy();
      await core.crash();
    },

    async restart() {
      if (!stopped) await ts.close();
      await stopWorker();
      // Settings already live in the database; the restarted server inherits the temp dir's deletion.
      const next = await boot({ ...opts, settings: undefined, dataDir }, dirOwned);
      dirOwned = false;
      return next;
    },

    async close() {
      if (!stopped) {
        stopped = true;
        for (const s of streams) s.close();
        for (const d of [...openDocs]) d.destroy();
        await core.close();
      }
      await stopWorker();
      if (dirOwned) {
        dirOwned = false;
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
  return ts;
}

function toQuery(body: unknown): string {
  if (body === undefined || body === null || typeof body !== 'object') return '';
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    q.set(k, String(v));
  }
  return q.toString();
}

// ---------------------------------------------------------------------------------------------------
// runner: 'worker' — the Rust labtex-worker as a child process (§9.1)
// ---------------------------------------------------------------------------------------------------

async function spawnWorker(dataDir: string, engine: 'fake' | 'tectonic'): Promise<{ process: ChildProcess; url: string; secretFile: string }> {
  const bin = workerBinaryPath();
  if (!existsSync(bin)) {
    throw new Error(`runner 'worker' needs ${bin}: run \`cargo build -p labtex-worker\` (or guard the test with hasWorkerBinary())`);
  }
  const secret = randomBytes(32).toString('base64url');
  const secretFile = join(dataDir, 'worker.secret');
  writeFileSync(secretFile, secret, { mode: 0o600 });
  for (const d of ['builds', 'work', 'worker-cache']) mkdirSync(join(dataDir, d), { recursive: true });
  const cfg = {
    workerId: 'test',
    listen: '127.0.0.1:0',            // the worker reports the port it bound (worker-process.ts)
    secretFile,
    blobsDir: join(dataDir, 'blobs'),
    buildsDir: join(dataDir, 'builds'),
    workRoot: join(dataDir, 'work'),
    cacheRoot: join(dataDir, 'worker-cache'),
    engine,
    sandbox: engine === 'fake' ? 'none' : 'bwrap',
    limiter: 'rlimit',
    ...(engine === 'tectonic' ? { tectonic: { bin: '/usr/bin/tectonic', cacheDir: '${HOME}/.cache/tectonic' } } : {}),
  };
  const cfgPath = join(dataDir, 'worker.json');
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const args = ['serve', '--config', cfgPath, ...(engine === 'fake' ? ['--insecure-dev'] : [])];
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (b: Buffer) => {
    stderr = (stderr + b.toString()).slice(-4000);
  });
  try {
    const url = await workerListening(child, { timeoutMs: 15_000, diagnostics: () => stderr });
    // Listening means bound and serving; the health probe also checks the secret.
    const res = await fetch(`${url}/v1/health`, { headers: { Authorization: `Bearer ${secret}` } });
    if (!res.ok) throw new Error(`labtex-worker /v1/health answered ${res.status}: ${stderr}`);
    return { process: child, url, secretFile };
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------
// Small async helpers used across integration tests (§9.2 examples)
// ---------------------------------------------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Polls `cond` every 20 ms until it is truthy; rejects after `timeoutMs`. */
export async function waitFor(cond: () => unknown, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`waitFor: ${what} not met within ${timeoutMs} ms`);
    await sleep(20);
  }
}
