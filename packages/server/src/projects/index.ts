// WP3 · 项目、文件 — module entry (ARCH §2.4). Collaboration (Hocuspocus, DocService, presence) lives in collab/.
//
//   createProjects(deps) → ProjectService      (main.ts; also starts the daily GC, §3.4)
//   projectRoutes(app, deps)                    (§4.4 #48–63, #97, #99)

import type { App } from '../http/app.ts';
import type { Deps, ProjectService } from '../contracts.ts';
import { scheduleGc } from './gc.ts';
import { registerProjectRoutes } from './routes.ts';
import { SqlProjectService } from './service.ts';

export { runGc, scheduleGc, msUntilDailyRun, type GcReport } from './gc.ts';
export { planImport, pickMainPath } from './import.ts';
export { searchProject } from './search.ts';
export { setMemberRole, collaboratorCount, SqlProjectService } from './service.ts';
export { TEMPLATES } from './templates.ts';

export function createProjects(deps: Deps): ProjectService {
  scheduleGc(deps);
  return new SqlProjectService(deps);
}

/** §4.4 #48–63, #97, #99. */
export function projectRoutes(app: App, deps: Deps): void {
  registerProjectRoutes(app, deps);
}
