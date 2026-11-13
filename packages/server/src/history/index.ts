// WP6 · Git 历史 — module entry (ARCH §2.4, §7).
//
//   service.ts   HistoryService: snapshots, dirty/author tracking, timers, restore, labels
//   routes.ts    §4.4 #78–84, #100, and #88 (githttp.ts: git clone / pull / push over HTTPS)
//   githttp.ts, hooks.ts, push.ts — git over HTTPS (§7.6): the CGI bridge, the receive hooks, the push plan
//   queries.ts   read side of the endpoints (list, diff, tree, file)
//   repo.ts      one bare repository per project; git.ts runs git with an isolated environment
//   restore.ts   the restore plan, checked before anything changes, and the kind a restored file gets
//   fastimport.ts, parse.ts, sections.ts, store.ts, mutex.ts, mime.ts — the parts, each unit-tested

import type { App } from '../http/app.ts';
import type { Deps, HistoryService } from '../contracts.ts';
import { registerHistoryRoutes } from './routes.ts';
import { GitHistory, type HistoryOptions } from './service.ts';

export { GitHistory, type HistoryOptions } from './service.ts';

export function createHistory(deps: Deps, opts?: HistoryOptions): HistoryService {
  return new GitHistory(deps, opts);
}

/** §4.4 #78–84, #100, and #88 git over HTTPS. */
export function historyRoutes(app: App, _deps: Deps): void {
  registerHistoryRoutes(app);
}
