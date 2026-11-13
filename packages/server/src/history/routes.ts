// History endpoints (ARCH §4.4 #78–84, #100, #88 git over HTTPS, and GET …/history/commits/:sha; §7.5, §7.6).
//
// JSON endpoints go through route(); the two binary ones (#81 file, #100 zip) are plain Hono handlers
// that repeat route()'s order: path parameter → session (401) → project.read (404 / 403) → sha / path
// checks (404) → git. Any sha that is not 40 lowercase hex digits naming one of the project's snapshots
// is a 404: a path parameter by route() itself, a body or query sha by resolveSha (API_SCHEMAS only bounds
// those, so a malformed sha answers like an unknown one instead of 422).

import { checkPath, HttpError, parsePathParam } from '@labtex/shared';
import type { Deps } from '../contracts.ts';
import type { App } from '../http/app.ts';
import { contentDisposition, sendBytes } from '../http/range.ts';
import { route } from '../http/route.ts';
import { registerGitRoutes } from './githttp.ts';
import { downloadType } from './mime.ts';
import { diffCommits, fileAt, listCommits, notFoundVersion, resolveSha, treeOf } from './queries.ts';
import { GitHistory } from './service.ts';
import { commitView } from './store.ts';

/** The concrete service: the read and restore endpoints need more than the HistoryService contract. */
export function historyImpl(deps: Deps): GitHistory {
  if (deps.history instanceof GitHistory) return deps.history;
  throw new HttpError('internal', '历史服务不可用');
}

export function registerHistoryRoutes(app: App): void {
  route(app, 'GET /api/projects/:projectId/history', { perm: { project: 'project.read' } }, ({ params, body, deps }) =>
    listCommits(historyImpl(deps), params.projectId, body));

  route(app, 'GET /api/projects/:projectId/history/diff', { perm: { project: 'project.read' } }, async ({ params, body, deps }) =>
    ({ files: await diffCommits(historyImpl(deps), params.projectId, body) }));

  route(app, 'GET /api/projects/:projectId/history/tree', { perm: { project: 'project.read' } }, async ({ params, body, deps }) => ({
    entries: await treeOf(historyImpl(deps), params.projectId, body.sha, deps.settings.get().limits.maxTextFileMb),
  }));

  // One snapshot by sha: a deep link (/p/:id/history/<sha>) compares parentSha → sha in one round trip. The
  // path parameter is format-checked by route() (404); a sha of another project is a 404 too.
  route(app, 'GET /api/projects/:projectId/history/commits/:sha', { perm: { project: 'project.read' } }, ({ params, deps }) => {
    const row = historyImpl(deps).store.commit(params.projectId, params.sha);
    if (!row) throw notFoundVersion();
    return { commit: commitView(row) };
  });

  route(app, 'POST /api/projects/:projectId/history/snapshot', { perm: { project: 'history.write' } }, async ({ params, body, session, deps }) => ({
    commit: await deps.history.snapshot(params.projectId, 'manual', { label: body.label, by: session.userId }),
  }));

  route(app, 'POST /api/projects/:projectId/history/restore', { perm: { project: 'history.write' } }, ({ params, body, session, deps }) =>
    historyImpl(deps).restore(params.projectId, body.sha, body.paths ?? null, session.userId));

  route(app, 'PUT /api/projects/:projectId/history/labels/:sha', { perm: { project: 'history.write' } }, async ({ params, body, session, deps }) => ({
    commit: await historyImpl(deps).setLabel(params.projectId, params.sha, body.label, session.userId),
  }));

  // #81 — one file of a snapshot, always as a download.
  app.get('/api/projects/:projectId/history/file', async c => {
    const deps = c.get('deps');
    const projectId = readableProject(c.get('session')?.userId, c.req.param('projectId'), deps);
    const h = historyImpl(deps);
    const sha = resolveSha(h, projectId, c.req.query('sha') ?? '');
    const checked = checkPath(c.req.query('path') ?? '');
    if (!checked.ok) throw new HttpError('not_found', '这个版本里没有这个文件');
    const file = await fileAt(h, projectId, sha, checked.path);
    if (!file) throw new HttpError('not_found', '这个版本里没有这个文件');
    const name = checked.path.slice(checked.path.lastIndexOf('/') + 1);
    return sendBytes(c.req.raw, file.bytes, {
      contentType: downloadType(checked.path),
      etag: `"${file.blobSha}"`,
      cacheControl: 'private, max-age=31536000, immutable',
      filename: name,
      disposition: 'attachment',
      userContent: true,
    });
  });

  // #100 — the whole snapshot as a zip, streamed from `git archive`. A snapshot never changes, so the
  // zip's content is fixed by its sha: a weak ETag (the bytes depend on the git and zlib that compress
  // them) answers a repeated download with 304 without running git. No Range: the length is unknown
  // until git is done, and a byte range needs a strong validator (WP6.md deviation 16).
  app.get('/api/projects/:projectId/history/zip', c => {
    const deps = c.get('deps');
    const projectId = readableProject(c.get('session')?.userId, c.req.param('projectId'), deps);
    const h = historyImpl(deps);
    const sha = resolveSha(h, projectId, c.req.query('sha') ?? '');
    const name = deps.projects.get(projectId)?.name ?? `project-${projectId}`;
    const filename = `${name.replace(/[\\/\p{Cc}]/gu, '_')}-${sha.slice(0, 7)}.zip`;
    const etag = `W/"${ZIP_ETAG_VERSION}-${sha}"`;
    const headers = new Headers({
      'Content-Type': 'application/zip',
      'Content-Disposition': contentDisposition('attachment', filename),
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'none',
      ETag: etag,
    });
    if (ifNoneMatch(c.req.header('If-None-Match'), etag)) return new Response(null, { status: 304, headers });
    if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(h.repos.archive(projectId, sha), { status: 200, headers });
  });

  // #88 — git over HTTPS: clone, pull and push with a personal access token (§7.6, githttp.ts).
  registerGitRoutes(app, historyImpl);
}

/**
 * Part of the zip's ETag: bumped whenever what goes into a zip changes for the same sha (zip1: archives
 * no longer obey the snapshot's own .gitattributes), so a browser cannot keep an older zip by a 304.
 */
const ZIP_ETAG_VERSION = 'zip1';

/** If-None-Match against `etag` with the weak comparison GET revalidation uses (RFC 9110 §13.1.2). */
function ifNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const opaque = (t: string) => t.trim().replace(/^W\//, '');
  return header.split(',').some(t => opaque(t) === opaque(etag));
}

/** Path parameter, session and project.read for the binary routes; returns the project id. */
function readableProject(userId: number | undefined, raw: string | undefined, deps: Deps): number {
  const projectId = parsePathParam('projectId', raw ?? '');
  if (typeof projectId !== 'number') throw new HttpError('not_found', '论文不存在');
  if (userId === undefined) throw new HttpError('unauthenticated', '请先登录');
  deps.access.requireProject(userId, projectId, 'project.read');
  return projectId;
}
