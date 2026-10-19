// WP4 · 编译服务（core 侧）— module entry (ARCH §2.4, §6).
//
//   createCompile(deps, worker)  CompileServiceImpl (service.ts): scheduler, autotrigger, builds, SyncTeX
//   createWorkerPort(deps)       config.worker.runner: 'http' → the Rust worker (worker-client.ts),
//                                'fake' → the in-process fake engine (fake-worker.ts)
//   compileRoutes(app, deps)     §4.4 #24, #70–77 (routes.ts)

import { join } from 'node:path';
import { readWorkerSecret } from '../config/boot.ts';
import type { App } from '../http/app.ts';
import type { CompileService, Deps, WorkerPort } from '../contracts.ts';
import { FakeWorker } from './fake-worker.ts';
import { compileRoutes as registerCompileRoutes } from './routes.ts';
import { CompileServiceImpl } from './service.ts';
import { HttpWorkerPort } from './worker-client.ts';

export { CompileServiceImpl } from './service.ts';
export { FakeWorker } from './fake-worker.ts';
export { HttpWorkerPort } from './worker-client.ts';

export function createCompile(deps: Deps, worker: WorkerPort): CompileService {
  return new CompileServiceImpl(deps, worker);
}

/** config.worker.runner decides: 'http' → worker-client.ts, 'fake' → fake-worker.ts. */
export function createWorkerPort(deps: Deps): WorkerPort {
  const { config } = deps;
  if (config.worker.runner === 'fake') {
    return new FakeWorker({ blobsDir: join(config.dataDir, 'blobs'), buildsDir: join(config.dataDir, 'builds') });
  }
  return new HttpWorkerPort({ url: config.worker.url, secret: readWorkerSecret(config) });
}

/** §4.4 #24, #70–77. */
export function compileRoutes(app: App, deps: Deps): void {
  registerCompileRoutes(app, deps);
}
