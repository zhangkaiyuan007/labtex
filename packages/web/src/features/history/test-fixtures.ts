// Test builders for the history feature: commits, diffs, and a fetch stub that answers the history
// endpoints (JSON) and the file endpoint (text) from in-memory data.

import type { CommitView, FileDiff, ProjectDetail } from '@labtex/shared';
import { vi } from 'vitest';

export const sha = (n: number) => String(n).repeat(40).slice(0, 40);

/** Snapshot n, whose parent is n − 1 (1 is the first). */
export function commit(n: number, over: Partial<CommitView> = {}): CommitView {
  return {
    sha: sha(n), parentSha: n === 1 ? null : sha(n - 1), authorId: 1, coauthorIds: [], trigger: 'idle', label: null, message: 'Snapshot',
    filesChanged: 1, additions: 1, deletions: 0, createdAt: n * 1000, sections: [], viaAgent: false, ...over,
  };
}

export function textDiff(path: string, over: Partial<FileDiff> = {}): FileDiff {
  return {
    path, oldPath: null, status: 'M', binary: false, tooLarge: false, oldSize: null, newSize: null,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [{ t: ' ', s: 'a' }, { t: '-', s: 'b' }, { t: '+', s: 'B' }] }],
    ...over,
  };
}

export function projectDetail(id: number, over: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id, name: '主稿 v3', channelId: 1, topicId: 10, myRole: 'editor', ownerId: 1, createdAt: 0, lastActivityAt: 0, archived: false,
    deletedAt: null, files: [], members: [],
    settings: {
      compiler: 'pdflatex', mainFileId: null, shellEscape: 'off', autoCompile: true, formatCache: true, fastPass: true, memoize: true,
      includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null, spellLang: 'en', channelRole: 'editor',
    },
    ...over,
  };
}

export interface HistoryServerState {
  project: ProjectDetail;
  commits: CommitView[];             // newest first
  dirtySince: number | null;
  /** `${from}..${to}` → files */
  diffs: Record<string, FileDiff[]>;
  /** `${sha}:${path}` → text */
  files: Record<string, string>;
  /** What POST …/snapshot answers. */
  snapshot?: CommitView | null;
  pageSize?: number;
  /** Answers a request before the stub does (an error, say); undefined lets the stub answer. */
  intercept?: (method: string, url: URL) => Response | undefined;
}

/** A §4.1 error response. */
export function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A fetch stub for one project's history; records each request as "METHOD path?query body". */
export function stubHistoryServer(state: HistoryServerState) {
  const requests: Array<{ method: string; url: URL; body: unknown }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const p = state.project.id;
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method, url, body });
    const path = url.pathname;
    const intercepted = state.intercept?.(method, url);
    if (intercepted) return intercepted;
    if (method === 'GET' && path === `/api/projects/${p}`) return json({ project: state.project });
    if (method === 'GET' && path === `/api/projects/${p}/history`) {
      const before = url.searchParams.get('before');
      const limit = state.pageSize ?? Number(url.searchParams.get('limit') ?? 50);
      const start = before === null ? 0 : state.commits.findIndex(c => `${c.createdAt}:${c.sha}` === before) + 1;
      const page = state.commits.slice(start, start + limit);
      return json({ commits: page, hasMore: start + limit < state.commits.length, dirtySince: state.dirtySince });
    }
    const one = /^\/api\/projects\/\d+\/history\/commits\/([^/]+)$/.exec(path);
    if (method === 'GET' && one) {
      const c = state.commits.find(x => x.sha === one[1]);
      return c ? json({ commit: c }) : json({ error: { code: 'not_found', message: '找不到这个版本' } }, 404);
    }
    if (method === 'GET' && path === `/api/projects/${p}/history/diff`) {
      const key = `${url.searchParams.get('from')}..${url.searchParams.get('to')}`;
      return json({ files: state.diffs[key] ?? [] });
    }
    if (method === 'GET' && path === `/api/projects/${p}/history/file`) {
      const text = state.files[`${url.searchParams.get('sha')}:${url.searchParams.get('path')}`];
      return text === undefined ? new Response('', { status: 404 }) : new Response(text, { status: 200 });
    }
    if (method === 'POST' && path === `/api/projects/${p}/history/snapshot`) {
      const c = state.snapshot ?? null;
      if (c) state.commits = [c, ...state.commits];
      state.dirtySince = null;
      return json({ commit: c });
    }
    if (method === 'POST' && path === `/api/projects/${p}/history/restore`) {
      const c = { ...state.commits[0]!, sha: 'f'.repeat(40), parentSha: state.commits[0]!.sha, trigger: 'restore' as const, createdAt: Date.now() };
      state.commits = [c, ...state.commits];
      return json({ commit: c, restored: ['main.tex'], deleted: [] });
    }
    const label = /^\/api\/projects\/\d+\/history\/labels\/([0-9a-f]{40})$/.exec(path);
    if (method === 'PUT' && label) {
      const i = state.commits.findIndex(c => c.sha === label[1]);
      const c = { ...state.commits[i]!, label: (body as { label: string | null }).label };
      state.commits[i] = c;
      return json({ commit: c });
    }
    return json({ error: { code: 'not_found', message: 'no route' } }, 404);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, requests };
}
