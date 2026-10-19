// History data in the query cache (ARCH §4.4 #78–84, §8.3).
//
// qk.history(projectId) is an infinite query whose pages are GET …/history responses ({ commits;
// hasMore; dirtySince }), newest first, paged with the `<createdAt>:<sha>` cursor. Diffs and file
// contents of a snapshot never change, so they are cached for good under this feature's own keys; so is a
// single snapshot fetched by sha for a link (its label, the one field that changes, is patched in).

import { BINARY, HttpError } from '@labtex/shared';
import type { Api, CommitView, FileDiff, ProjectDetail } from '@labtex/shared';
import { infiniteQueryOptions, useInfiniteQuery, useQuery, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { api, apiWith } from '../../app/api.ts';
import { qk } from '../../app/query.ts';
import { EMPTY_TREE_SHA } from './selection.ts';

export type HistoryPage = Api['GET /api/projects/:projectId/history']['res'];
export type HistoryPages = InfiniteData<HistoryPage, unknown>;

/** Commits in the first page. */
export const HISTORY_PAGE_SIZE = 50;
/**
 * Commits in each older page: the server's maximum, so scrolling back — and, when looking a link's
 * snapshot up by sha failed, paging back to it — takes as few round trips as possible.
 */
export const HISTORY_OLDER_PAGE_SIZE = 100;

/** Keys of this feature that are not shared with other features (immutable data, cached for good). */
export const historyKeys = {
  diff: (projectId: number, from: string, to: string) => ['historyDiff', projectId, from, to] as const,
  file: (projectId: number, sha: string, path: string) => ['historyFile', projectId, sha, path] as const,
  commit: (projectId: number, sha: string) => ['historyCommit', projectId, sha] as const,
};

export function historyQuery(projectId: number) {
  return infiniteQueryOptions({
    queryKey: qk.history(projectId),
    queryFn: ({ pageParam, signal }): Promise<HistoryPage> => apiWith('GET /api/projects/:projectId/history', { projectId }, { signal },
      pageParam === null ? { limit: HISTORY_PAGE_SIZE } : { before: pageParam, limit: HISTORY_OLDER_PAGE_SIZE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: HistoryPage): string | null | undefined => {
      const c = last.commits.at(-1);
      return last.hasMore && c ? `${c.createdAt}:${c.sha}` : undefined;
    },
  });
}

export function useHistory(projectId: number) {
  return useInfiniteQuery(historyQuery(projectId));
}

/** All loaded commits, newest first (a commit can sit in two pages after concurrent inserts: first wins). */
export function flattenPages(data: HistoryPages | undefined): CommitView[] {
  if (!data) return [];
  const seen = new Set<string>();
  const out: CommitView[] = [];
  for (const page of data.pages) {
    for (const c of page.commits) {
      if (seen.has(c.sha)) continue;
      seen.add(c.sha);
      out.push(c);
    }
  }
  return out;
}

/**
 * One snapshot by sha (GET …/history/commits/:sha): the snapshot of a link that the loaded pages do not
 * have, in one round trip instead of paging back to it. Null `sha`: nothing to look up.
 */
export function useCommit(projectId: number, sha: string | null) {
  return useQuery({
    queryKey: historyKeys.commit(projectId, sha ?? ''),
    queryFn: async ({ signal }): Promise<CommitView> =>
      (await apiWith('GET /api/projects/:projectId/history/commits/:sha', { projectId, sha: sha! }, { signal })).commit,
    enabled: sha !== null,
    staleTime: Infinity,
  });
}

/** The paper (name, role, archived) — the same cache entry as the workspace's (WP3: ProjectDetail). */
export function useProject(projectId: number) {
  return useQuery({
    queryKey: qk.project(projectId),
    queryFn: async ({ signal }): Promise<ProjectDetail> => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
  });
}

/** Diff between two snapshots (or the empty tree and one). Shas only — never 'HEAD', which moves — so it is cached for good. */
export function useDiff(projectId: number, from: string | null, to: string | null) {
  return useQuery({
    queryKey: historyKeys.diff(projectId, from ?? '', to ?? ''),
    queryFn: async ({ signal }): Promise<FileDiff[]> =>
      (await apiWith('GET /api/projects/:projectId/history/diff', { projectId }, { signal }, { from: from!, to: to! })).files,
    enabled: from !== null && to !== null,
    staleTime: Infinity,
  });
}

/**
 * A text file of a snapshot (#81). The empty tree and "no such file" read as '' — an added file has no
 * old side, a deleted one no new side.
 */
export async function fetchFileText(projectId: number, sha: string, path: string | null, signal?: AbortSignal): Promise<string> {
  if (path === null || sha === EMPTY_TREE_SHA) return '';
  const res = await fetch(BINARY.historyFile(projectId, sha, path), { credentials: 'same-origin', signal });
  if (res.status === 404) return '';
  if (!res.ok) throw new HttpError(res.status === 401 ? 'unauthenticated' : 'internal', `读取 ${path} 失败（HTTP ${res.status}）`);
  return res.text();
}

export function useFileText(projectId: number, sha: string | null, path: string | null) {
  return useQuery({
    queryKey: historyKeys.file(projectId, sha ?? '', path ?? ''),
    queryFn: ({ signal }) => fetchFileText(projectId, sha!, path, signal),
    enabled: sha !== null,
    staleTime: Infinity,
    gcTime: 5 * 60_000,
  });
}

// =====================================================================================================
// Cache patches (responses and SSE)
// =====================================================================================================

/** Inserts or replaces a commit in the cached pages; a new one goes to the top of the first page. */
export function withCommit(data: HistoryPages, commit: CommitView): HistoryPages {
  let found = false;
  const pages = data.pages.map(p => {
    if (!p.commits.some(c => c.sha === commit.sha)) return p;
    found = true;
    return { ...p, commits: p.commits.map(c => (c.sha === commit.sha ? commit : c)) };
  });
  if (!found && pages.length > 0) {
    const first = pages[0]!;
    pages[0] = { ...first, commits: [commit, ...first.commits].sort((a, b) => b.createdAt - a.createdAt || (a.sha < b.sha ? 1 : -1)) };
  }
  return { ...data, pages };
}

/** A commit seen in a response or an event: shown at once, then the list (and dirtySince) is refetched. */
export function rememberCommit(qc: QueryClient, projectId: number, commit: CommitView): void {
  qc.setQueryData<HistoryPages>(qk.history(projectId), d => (d && Array.isArray(d.pages) ? withCommit(d, commit) : d));
  qc.setQueryData<CommitView>(historyKeys.commit(projectId, commit.sha), d => (d ? commit : d));
  void qc.invalidateQueries({ queryKey: qk.history(projectId) });
}

// =====================================================================================================
// Requests
// =====================================================================================================

export async function takeSnapshot(qc: QueryClient, projectId: number, label?: string): Promise<CommitView | null> {
  const { commit } = await api('POST /api/projects/:projectId/history/snapshot', { projectId }, label === undefined ? {} : { label });
  if (commit) rememberCommit(qc, projectId, commit);
  else void qc.invalidateQueries({ queryKey: qk.history(projectId) });   // nothing new: dirtySince is cleared
  return commit;
}

export async function restoreVersion(qc: QueryClient, projectId: number, sha: string, paths: string[] | null) {
  const res = await api('POST /api/projects/:projectId/history/restore', { projectId }, paths === null ? { sha } : { sha, paths });
  rememberCommit(qc, projectId, res.commit);
  return res;
}

export async function setLabel(qc: QueryClient, projectId: number, sha: string, label: string | null): Promise<CommitView> {
  const { commit } = await api('PUT /api/projects/:projectId/history/labels/:sha', { projectId, sha }, { label });
  rememberCommit(qc, projectId, commit);
  return commit;
}

/** The message to show for a failed request. */
export function errorText(err: unknown, fallback: string): string {
  return err instanceof HttpError && err.message ? err.message : fallback;
}

/** A 404: the paper does not exist or the reader may not see it (§4.1 answers both the same way). */
export function isNotFound(err: unknown): boolean {
  return err instanceof HttpError && err.code === 'not_found';
}
