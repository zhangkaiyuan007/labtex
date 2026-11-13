// Composition root of labtex core (ARCH §2.2 rule 5, §2.3). Written once by WP0 and not edited afterwards:
// it imports every module's fixed entry points (§2.4), which the owning work packages fill in.
//
//   node packages/server/src/main.ts --config labtex.dev.json
//
// Construction order (§2.3): config → db(migrate) → settings → blobs → events → access → sessions →
// messages → netStats (WP0.5) → auth → channels → projects → docs/presence/collab → comments → compile →
// history → http app → listen → attachCollab(server). Services receive the shared `deps` object and read the
// members they need when they run, so a service may use one that is constructed after it (late binding).
//
// startCore() is the same composition for tests (testing/server.ts), with optional fakes in place of the
// business modules; main() adds the process concerns: umask, config file, bootstrap invite, signals.

import { mkdirSync } from 'node:fs';
import type * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { DeepPartial, RuntimeSettings } from '@labtex/shared';

import { ConfigError, loadBootConfig } from './config/boot.ts';
import { SqliteSettingsStore } from './config/settings.ts';
import { VERSION } from './config/version.ts';
import { openDb, type SqliteDb } from './db/db.ts';
import { ALLOW_NEWER_SCHEMA_ENV, migrate } from './db/migrate.ts';
import { FsBlobStore } from './storage/blobs.ts';
import { SseEventHub, type HubOptions } from './events/hub.ts';
import { SqlAccessService } from './access/access.ts';
import { SqlSessions } from './http/session.ts';
import { SqlMessageRepo } from './db/repos/messages.ts';
import { InMemoryNetStats } from './netq/stats.ts';
import { authRoutes, createAuth } from './auth/index.ts';
import { channelRoutes, createChannels } from './channels/index.ts';
import { createProjects, projectRoutes } from './projects/index.ts';
import { createCollab } from './collab/index.ts';
import { commentRoutes, createComments } from './comments/index.ts';
import { compileRoutes, createCompile, createWorkerPort } from './compile/index.ts';
import { createHistory, historyRoutes } from './history/index.ts';
import { mcpRoutes } from './mcp/index.ts';
import { createApp, type App } from './http/app.ts';
import type {
  AuthService, BootConfig, ChannelService, CollabAdmin, CommentService, CompileService, Deps, DocService, HistoryService,
  NetStatsService, PresenceService, ProjectService, WorkerPort,
} from './contracts.ts';
import { log } from './log.ts';

/** Replacements for business modules (tests and partial integration); anything omitted is the real module. */
export interface ServiceOverrides {
  auth?: AuthService;
  channels?: ChannelService;
  projects?: ProjectService;
  collab?: { docs: DocService; presence: PresenceService; collab: CollabAdmin; attachCollab?(server: http.Server): void };
  comments?: CommentService;
  compile?: CompileService;
  /** Used by the real compile module when `compile` is not overridden. */
  worker?: WorkerPort;
  history?: HistoryService;
  /** WP0.5: connection-quality samples (default: a fresh InMemoryNetStats). */
  netStats?: NetStatsService;
}

export interface CoreOptions {
  overrides?: ServiceOverrides;
  /** Applied once at startup through SettingsStore.patch (as the system user). */
  settings?: DeepPartial<RuntimeSettings>;
  /** Extra routes, registered after the module routes (tests). */
  mount?: (app: App, deps: Deps) => void;
  hub?: HubOptions;
}

export interface Core {
  deps: Deps;
  app: App;
  server: http.Server;
  hub: SseEventHub;
  db: SqliteDb;
  /** http://host:port actually listened on. */
  url: string;
  /** Graceful stop: no new connections, compile, SSE, collab flush, shutdown snapshots, then the database. */
  close(): Promise<void>;
  /** Simulated kill -9 (tests): sockets and the database handle go away, nothing is flushed. */
  crash(): Promise<void>;
}

export async function startCore(config: BootConfig, opts: CoreOptions = {}): Promise<Core> {
  const o = opts.overrides ?? {};
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(config.dataDir, 'tmp'), { recursive: true, mode: 0o700 });

  const deps = {} as Deps;
  deps.config = config;
  const db = openDb(join(config.dataDir, 'labtex.db'));
  deps.db = db;
  let hub: SseEventHub | undefined;
  try {
    migrate(db, undefined, undefined, { allowNewerSchema: process.env[ALLOW_NEWER_SCHEMA_ENV] === '1' });
    deps.settings = new SqliteSettingsStore(db);
    if (opts.settings) deps.settings.patch(opts.settings, 0);
    const blobs = new FsBlobStore({ dataDir: config.dataDir, db });
    await blobs.init();
    deps.blobs = blobs;
    hub = new SseEventHub(deps, opts.hub);
    deps.events = hub;
    deps.access = new SqlAccessService(deps);
    deps.sessions = new SqlSessions(deps);
    deps.messages = new SqlMessageRepo(db);
    // Before the business modules: WP3's collab records the presence documents' pings into it.
    deps.netStats = o.netStats ?? new InMemoryNetStats();

    deps.auth = o.auth ?? createAuth(deps);
    deps.channels = o.channels ?? createChannels(deps);
    deps.projects = o.projects ?? createProjects(deps);
    const collab = o.collab ?? createCollab(deps);
    deps.docs = collab.docs;
    deps.presence = collab.presence;
    deps.collab = collab.collab;
    deps.comments = o.comments ?? createComments(deps);
    deps.compile = o.compile ?? createCompile(deps, o.worker ?? createWorkerPort(deps));
    deps.history = o.history ?? createHistory(deps);

    const app = createApp(deps, {
      hub,
      mount: a => {
        authRoutes(a, deps);
        channelRoutes(a, deps);
        projectRoutes(a, deps);
        commentRoutes(a, deps);
        compileRoutes(a, deps);
        historyRoutes(a, deps);
        mcpRoutes(a, deps);   // phase two (ARCH §7.7): the one module added after WP0's composition
        opts.mount?.(a, deps);
      },
    });

    const server = await listen(app, config);
    collab.attachCollab?.(server);
    const addr = server.address() as AddressInfo;
    const host = addr.family === 'IPv6' ? `[${addr.address === '::' ? '::1' : addr.address}]`
      : addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
    return makeCore(deps, app, server, hub, db, `http://${host}:${addr.port}`);
  } catch (err) {
    hub?.close();
    db.close();
    throw err;
  }
}

function listen(app: App, config: BootConfig): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = serve({
      fetch: app.fetch,
      hostname: config.listen.host,
      port: config.listen.port,
      overrideGlobalObjects: false,   // keep the process's own Request/Response (tests run many servers)
    }) as http.Server;
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

function makeCore(deps: Deps, app: App, server: http.Server, hub: SseEventHub, db: SqliteDb, url: string): Core {
  let stopped = false;
  const step = async (what: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (err) {
      log.error(`shutdown: ${what} failed`, { err });
    }
  };
  return {
    deps, app, server, hub, db, url,
    async close() {
      if (stopped) return;
      stopped = true;
      // The SIGTERM sequence of §10.1: stop taking new compile jobs first (keep-alive sockets can still
      // deliver requests until the end), then the streams, the collab flush and the shutdown snapshots.
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      await step('compile', () => deps.compile.shutdown());
      hub.close();
      await step('collab', () => deps.collab.shutdown());
      await step('history', () => deps.history.shutdown());
      server.closeAllConnections();
      await closed;
      db.close();
    },
    async crash() {
      if (stopped) return;
      stopped = true;
      server.closeAllConnections();
      server.close();
      hub.close();
      db.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Process entry
// ---------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  // Everything core creates is private unless it says otherwise (blobs/ and builds/ chmod explicitly, §3.1).
  process.umask(0o077);

  let config: BootConfig;
  try {
    config = loadBootConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }

  const core = await startCore(config);
  log.info('labtex core listening', {
    url: core.url, publicUrl: config.publicUrl, dataDir: config.dataDir, runner: config.worker.runner, version: VERSION,
  });

  const invite = core.deps.auth.bootstrapIfEmpty();
  if (invite) {
    process.stdout.write(`\n还没有任何用户。用这个链接注册管理员（24 小时内有效，只能用一次）：\n  ${invite}\n\n`);
  }

  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) {
      log.warn('second signal: exiting without a clean shutdown', { signal });
      process.exit(1);
    }
    stopping = true;
    log.info('shutting down', { signal });
    core.close().then(
      () => process.exit(0),
      err => {
        log.error('shutdown failed', { err });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (import.meta.main) {
  main().catch(err => {
    log.error('startup failed', { err });
    process.exit(1);
  });
}
