// Server data of the projects feature (ARCH §4.4 #48–63, #97, #99; §8.3): query options shared by the pages
// and the prefetches, and the cache patches the SSE handlers (events.ts) and the mutations apply.

import {
  BINARY,
  type BuildView, type Channel, type FileEntry, type FileTreeChange, type LogEntry, type ParsedLog, type ProjectDetail, type ProjectPresence,
  type ProjectSummary, type SiteRole,
} from '@labtex/shared';
import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { apiWith } from '../../app/api.ts';
import { qk } from '../../app/query.ts';

/**
 * Query keys kept in the persisted Query cache (ARCH §8.3; registered by index.ts): the project lists and
 * every opened project's detail. With the detail (files, role) and the files' local copies, a workspace
 * opened before comes back without the network — including a reload while offline (ARCH §5.5).
 */
export const PERSISTED_PROJECT_KEYS = [qk.projects(), ['project']] as const;

export type ProjectListFilter = 'all' | 'archived' | 'deleted';

const listParams = (f: ProjectListFilter) => (f === 'archived' ? { archived: '1' as const } : f === 'deleted' ? { deleted: '1' as const } : {});

/** `qk.projects()` for the default list; one key per other filter. */
export const projectListKey = (f: ProjectListFilter) => (f === 'all' ? qk.projects() : qk.projects({ [f]: '1' }));

export function projectListQuery(f: ProjectListFilter) {
  return queryOptions({
    queryKey: projectListKey(f),
    queryFn: async ({ signal }) => (await apiWith('GET /api/projects', {}, { signal }, listParams(f))).projects,
  });
}

export function projectQuery(projectId: number) {
  return queryOptions({
    queryKey: qk.project(projectId),
    queryFn: async ({ signal }) => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
  });
}

export function useProject(projectId: number) {
  return useQuery(projectQuery(projectId));
}

/** A fresh ProjectDetail from a mutation's response goes straight into the cache. */
export function putProject(qc: QueryClient, project: ProjectDetail): void {
  qc.setQueryData(qk.project(project.id), project);
  void qc.invalidateQueries({ queryKey: qk.projects() });
}

/** Applies `filetree.changed` (or a mutation's own result) to a file list; paths sorted like the server's. */
export function applyTreeChanges(files: readonly FileEntry[], changes: readonly FileTreeChange[]): FileEntry[] {
  const byId = new Map(files.map(f => [f.id, f]));
  for (const c of changes) {
    if (c.op === 'remove') byId.delete(c.fileId);
    else byId.set(c.file.id, c.file);
  }
  return [...byId.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function patchFiles(qc: QueryClient, projectId: number, changes: readonly FileTreeChange[]): void {
  qc.setQueryData<ProjectDetail>(qk.project(projectId), d => (d ? { ...d, files: applyTreeChanges(d.files, changes) } : d));
}

/** Patches a project's summary fields wherever it is cached (detail and lists); myRole stays the reader's own. */
export function patchSummary(qc: QueryClient, summary: Omit<ProjectSummary, 'myRole'>): void {
  qc.setQueryData<ProjectDetail>(qk.project(summary.id), d => (d ? { ...d, ...summary, myRole: d.myRole } : d));
  qc.setQueriesData<ProjectSummary[]>({ queryKey: qk.projects() }, list =>
    list?.map(p => (p.id === summary.id ? { ...p, ...summary, myRole: p.myRole } : p)));
}

/** The time a soft-deleted project has left in the recycle bin (#54, PROJECT_UNDELETE_DAYS). */
export function daysLeft(deletedAt: number, now: number, keepDays: number): number {
  return Math.max(0, Math.ceil((deletedAt + keepDays * 86_400_000 - now) / 86_400_000));
}

/** qk.channels(): Channel[] — the same request and cached shape as the channels feature's. */
export function channelsQuery() {
  return queryOptions({
    queryKey: qk.channels(),
    queryFn: async ({ signal }) => (await apiWith('GET /api/channels', {}, { signal })).channels,
  });
}

/**
 * qk.live(): ProjectPresence[] of #47 — the same request and cached shape as the channels feature's, whose
 * `presence.project` handler keeps it current. The phone page (no collaboration connection) reads its
 * "N 人在编辑" from here.
 */
export function liveQuery() {
  return queryOptions({
    queryKey: qk.live(),
    queryFn: async ({ signal }): Promise<ProjectPresence[]> => (await apiWith('GET /api/live', {}, { signal })).projects,
  });
}

/** Channels a new paper may go into (`C:message.post`): ones I belong to, every live one for a site admin. */
export function postableChannels(channels: readonly Channel[], siteRole: SiteRole | undefined): Channel[] {
  return channels.filter(c => !c.archived && (c.myRole !== null || siteRole === 'admin'));
}

// ---------------------------------------------------------------------------------------------------
// The latest build, as far as the workspace needs it (the PDF feature owns compiling)
// ---------------------------------------------------------------------------------------------------

/**
 * qk.compile(projectId): `{ build, job, state, worker }` of #70 — the request and cached shape of the PDF
 * feature (WP9), whose compile.* event handlers keep the entry current. The workspace prefetches it on
 * mount (ARCH §8.13); the file tree and the phone page only read it.
 */
export function compileQuery(projectId: number) {
  return queryOptions({
    queryKey: qk.compile(projectId),
    queryFn: ({ signal }) => apiWith('GET /api/projects/:projectId/compile', { projectId }, { signal }),
  });
}

/** The cached compile snapshot, never fetched from here (see compileQuery). */
export function useCachedCompile(projectId: number) {
  return useQuery({ ...compileQuery(projectId), enabled: false }).data;
}

export type ErrorsByFile = Readonly<Record<number, number>>;
const NO_ERRORS: ErrorsByFile = Object.freeze({});

/** Error entries of a log per file id; entries outside the project (packages, fileId null) are not counted. */
export function errorsByFile(entries: readonly Pick<LogEntry, 'level' | 'fileId'>[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const e of entries) if (e.level === 'error' && e.fileId !== null) out[e.fileId] = (out[e.fileId] ?? 0) + 1;
  return out;
}

/**
 * Per-file error counts of one build, from the summary view of its log.json (ARCH §6.13: every `raw` is
 * empty, so it stays small; the response is immutable and shared with the logs panel through the HTTP
 * cache). A build's log never changes, hence no refetching; a 404 means it has been cleaned up.
 */
export function buildErrorsQuery(build: Pick<BuildView, 'projectId' | 'buildId'>) {
  return queryOptions({
    queryKey: ['buildErrors', build.projectId, build.buildId] as const,
    queryFn: async ({ signal }) => {
      const url = `${BINARY.artifact(build.projectId, build.buildId, 'log.json')}?view=summary`;
      const res = await fetch(url, { signal, credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`log.json: ${res.status}`);
      return errorsByFile(((await res.json()) as ParsedLog).entries);
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

/**
 * DESIGN §2.4 rail 面板 "②": how many errors the latest build found in each file (ARCH appendix D:
 * BuildView → log.json fileId). Empty while unknown, and for builds without errors (no request then).
 */
export function useFileErrors(projectId: number): ErrorsByFile {
  const build = useCachedCompile(projectId)?.build ?? null;
  const wanted = build !== null && build.errors > 0 && build.artifacts.includes('log.json');
  const counts = useQuery({ ...buildErrorsQuery(build ?? { projectId, buildId: '' }), enabled: wanted });
  return wanted ? (counts.data ?? NO_ERRORS) : NO_ERRORS;
}
