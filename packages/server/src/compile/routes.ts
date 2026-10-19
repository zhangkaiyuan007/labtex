// Compile endpoints (ARCH §4.4 #24, #70–77).
//
// The JSON endpoints go through route() (permissions, query/body validation). The artifact download
// (#74) is binary and outside the Api table: it does route()'s checks by hand in the same order — path
// parameters (404) → session (401) → project.read — then the §6.12 rule-3 check (artifactPath) and sends
// the file with Range support and `private, max-age=31536000, immutable` (a build never changes).
// log.json also has two lighter variants (§6.13, 2026-10-14) with their own ETags:
//   ?view=summary   the same ParsedLog with every `raw` emptied (the log panel's list)
//   ?entry=<i>      entry i in full (expanding one item); out of range → 404

import {
  BUILD_ID_RE, BUILDS_PAGE_DEFAULT, HttpError, parsePathParam, type ArtifactName, type ParsedLog,
} from '@labtex/shared';
import { summarizeLog } from '@labtex/shared/latex';
import type { Deps } from '../contracts.ts';
import type { App } from '../http/app.ts';
import { sendBytes, sendFile, type SendOptions } from '../http/range.ts';
import { route } from '../http/route.ts';
import { ARTIFACT_NAMES, BuildStore } from './buildstore.ts';
import { readWorkerFile } from './worker-files.ts';

export const ARTIFACT_CACHE_CONTROL = 'private, max-age=31536000, immutable';
const RATE_WINDOW_MS = 10_000;
const LOG_JSON_MAX_BYTES = 64 * 1024 * 1024;
const LOG_JSON_LRU = 16;

const CONTENT_TYPES: Readonly<Record<ArtifactName, string>> = {
  'output.pdf': 'application/pdf',
  'output.log': 'text/plain; charset=utf-8',
  'log.json': 'application/json; charset=utf-8',
  'output.synctex.gz': 'application/gzip',
  'output.blg': 'text/plain; charset=utf-8',
  'output.aux': 'text/plain; charset=utf-8',
  'output.bbl': 'text/plain; charset=utf-8',
};

/** Per-user sliding window for manual compiles (settings.limits.manualCompilesPer10s; 0 = unlimited). */
export class CompileRateLimiter {
  readonly #hits = new Map<number, number[]>();

  /** Records a request or throws 429 with Retry-After. */
  check(userId: number, limit: number, now: number): void {
    if (limit <= 0) return;
    const recent = (this.#hits.get(userId) ?? []).filter(t => now - t < RATE_WINDOW_MS);
    if (recent.length >= limit) {
      this.#hits.set(userId, recent);
      throw new HttpError('rate_limited', '手动编译太频繁了，请稍后再试', { retryAfterMs: recent[0]! + RATE_WINDOW_MS - now });
    }
    recent.push(now);
    this.#hits.set(userId, recent);
    if (this.#hits.size > 10_000) {
      for (const [id, ts] of this.#hits) if (ts.every(t => now - t >= RATE_WINDOW_MS)) this.#hits.delete(id);
    }
  }
}

export function compileRoutes(app: App, deps: Deps): void {
  const store = new BuildStore(deps.db, deps.config.dataDir);
  const limiter = new CompileRateLimiter();
  const logs = new ParsedLogCache();

  route(app, 'GET /api/admin/compile', { perm: { admin: true } }, () => deps.compile.queueView());

  route(app, 'POST /api/projects/:projectId/compile', { perm: { project: 'compile.run' } }, ({ params, body, session }) => {
    limiter.check(session.userId, deps.settings.get().limits.manualCompilesPer10s, Date.now());
    return deps.compile.request({
      projectId: params.projectId, userId: session.userId, trigger: 'manual',
      ...(body.mode ? { mode: body.mode } : {}), ...(body.force !== undefined ? { force: body.force } : {}),
    });
  });

  route(app, 'POST /api/projects/:projectId/compile/stop', { perm: { project: 'compile.stop' } }, ({ params, session }) => {
    deps.compile.stop(params.projectId, session.userId);
    return { ok: true as const };
  });

  route(app, 'GET /api/projects/:projectId/compile', { perm: { project: 'project.read' } }, async ({ params }) => {
    const status = deps.compile.status(params.projectId);
    const worker = (await deps.compile.queueView()).worker ? 'up' as const : 'down' as const;
    return { ...status, worker };
  });

  route(app, 'GET /api/projects/:projectId/builds', { perm: { project: 'project.read' } }, ({ params, body }) => ({
    builds: store.list(params.projectId, body.limit ?? BUILDS_PAGE_DEFAULT),
  }));

  route(app, 'GET /api/projects/:projectId/builds/:buildId/synctex/code', { perm: { project: 'compile.run' } },
    async ({ params, body }) => ({
      positions: await deps.compile.synctexCode(params.projectId, params.buildId, {
        fileId: body.fileId, line: body.line, ...(body.column !== undefined ? { column: body.column } : {}),
      }),
    }));

  route(app, 'GET /api/projects/:projectId/builds/:buildId/synctex/pdf', { perm: { project: 'compile.run' } },
    async ({ params, body }) => ({ location: await deps.compile.synctexPdf(params.projectId, params.buildId, body) }));

  route(app, 'POST /api/projects/:projectId/compile/clear-cache', { perm: { project: 'compile.stop' } }, async ({ params }) => {
    await deps.compile.clearCache(params.projectId);
    return { ok: true as const };
  });

  // #74 — binary, outside the Api table.
  app.get('/api/projects/:projectId/builds/:buildId/files/:name', async c => {
    const notFound = () => new HttpError('not_found', '文件不存在');
    const projectId = parsePathParam('projectId', c.req.param('projectId'));
    const buildId = parsePathParam('buildId', c.req.param('buildId'));
    const name = c.req.param('name');
    if (typeof projectId !== 'number' || typeof buildId !== 'string' || !BUILD_ID_RE.test(buildId)
        || !(ARTIFACT_NAMES as readonly string[]).includes(name)) {
      throw notFound();
    }
    const session = c.get('session');
    if (!session) throw new HttpError('unauthenticated', '请先登录');
    deps.access.requireProject(session.userId, projectId, 'project.read');
    const artifact = name as ArtifactName;
    const path = deps.compile.artifactPath(projectId, buildId, artifact);
    if (!path) throw notFound();

    const opts: SendOptions = {
      contentType: CONTENT_TYPES[artifact],
      etag: `"${buildId}-${artifact}"`,
      cacheControl: ARTIFACT_CACHE_CONTROL,
      singleLink: true,
      within: store.root,
      ...(artifact === 'output.pdf' ? { filename: artifact, disposition: 'inline' as const }
        : artifact === 'log.json' ? {} : { filename: artifact, disposition: 'attachment' as const }),
    };

    const view = c.req.query('view');
    const entry = c.req.query('entry');
    if (view === undefined && entry === undefined) return sendFile(c.req.raw, path, opts);
    if (artifact !== 'log.json' || (view !== undefined && entry !== undefined)
        || (view !== undefined && view !== 'summary') || (entry !== undefined && !/^(0|[1-9]\d{0,5})$/.test(entry))) {
      throw new HttpError('invalid', '查询参数不合法：log.json 只接受 view=summary 或 entry=<下标>');
    }
    const parsed = await logs.get(path);
    if (!parsed) throw notFound();
    let body: unknown;
    let etag: string;
    if (view !== undefined) {
      body = summarizeLog(parsed);
      etag = `"${buildId}-log.json-summary"`;
    } else {
      const i = Number(entry);
      body = parsed.entries[i];
      if (body === undefined) throw new HttpError('not_found', '没有这一条日志');
      etag = `"${buildId}-log.json-entry-${i}"`;
    }
    return sendBytes(c.req.raw, Buffer.from(JSON.stringify(body)), { ...opts, etag });
  });
}

/** Recently read log.json files by path (build files never change). */
class ParsedLogCache {
  readonly #lru = new Map<string, ParsedLog>();

  async get(path: string): Promise<ParsedLog | null> {
    const hit = this.#lru.get(path);
    if (hit) {
      this.#lru.delete(path);
      this.#lru.set(path, hit);
      return hit;
    }
    const file = await readWorkerFile(path, LOG_JSON_MAX_BYTES);
    if (!file) return null;
    let parsed: ParsedLog;
    try {
      parsed = JSON.parse(file.head.toString('utf8')) as ParsedLog;
    } catch {
      return null;
    }
    if (!Array.isArray(parsed?.entries)) return null;
    this.#lru.set(path, parsed);
    while (this.#lru.size > LOG_JSON_LRU) this.#lru.delete(this.#lru.keys().next().value!);
    return parsed;
  }
}
