// Test helpers of the projects feature: domain builders, a fetch stub that routes `METHOD /path` to
// handlers (and records the bodies), the signed-in session, and rendering with the providers.

import type { BuildView, FileEntry, ProjectDetail, ProjectSummary } from '@labtex/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { setNavigator } from '../../app/links.ts';
import { useSession } from '../../app/stores/session.ts';
import { me, publicSettings, userSummary } from '../../app/testing/fixtures.ts';
import { Toaster } from '../../app/ui/index.ts';

export function file(id: number, path: string, kind: FileEntry['kind'] = /\.[a-z]+$/i.test(path) ? (/\.(png|jpe?g|pdf)$/i.test(path) ? 'binary' : 'text') : 'folder'): FileEntry {
  return { id, path, kind, size: kind === 'folder' ? 0 : 10, contentHash: kind === 'folder' ? null : 'h', updatedAt: 0 };
}

export function summary(id: number, over: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id, name: `论文 ${id}`, channelId: 10, topicId: 100 + id, myRole: 'owner', ownerId: 1, createdAt: 0, lastActivityAt: 1000 * id,
    archived: false, deletedAt: null, ...over,
  };
}

export function detail(id: number, over: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    ...summary(id),
    settings: {
      compiler: 'pdflatex', mainFileId: 1, shellEscape: 'off', autoCompile: true, formatCache: true, fastPass: true, memoize: true,
      includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null, spellLang: 'en', channelRole: 'editor',
    },
    files: [file(1, 'main.tex'), file(2, 'sections'), file(3, 'sections/intro.tex'), file(4, 'fig.png', 'binary')],
    members: [{ userId: 1, role: 'owner', source: 'explicit' }],
    ...over,
  };
}

/** A finished build of project `projectId` (the PDF feature's BuildView; only what the workspace reads matters). */
export function buildView(projectId: number, over: Partial<BuildView> = {}): BuildView {
  return {
    buildId: 'b1', projectId, stage: 'full', trigger: 'manual', requestedBy: [1], outcome: 'ok', outcomeReason: null, hasPdf: true,
    errors: 0, warnings: 0, pageCount: 3, timeoutMs: 60_000, engineImpl: 'fake', compiler: 'pdflatex', mainPath: 'main.tex',
    formatState: 'disabled', memoize: false, coldStart: false, cacheKey: 'k', cacheHit: false, queuedMs: 0, durationMs: 1200,
    finishedAt: 0, snapshotAt: 0, pdfSize: 1000, artifacts: ['output.pdf', 'output.log', 'log.json'], firstError: null, ...over,
  };
}

export type Handler = (req: { url: URL; method: string; json: unknown; form: FormData | null }) => unknown | [number, unknown];

export interface ApiStub {
  calls: Array<{ key: string; url: URL; json: unknown; form: FormData | null }>;
  on(key: string, h: Handler | unknown): void;
}

/** Stubs fetch: `METHOD /api/path` → handler result (200) or [status, body]; unknown routes 404. */
export function stubApi(routes: Record<string, Handler | unknown> = {}): ApiStub {
  const table = new Map(Object.entries(routes));
  const calls: ApiStub['calls'] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    const method = init?.method ?? 'GET';
    const key = `${method} ${url.pathname}`;
    const form = init?.body instanceof FormData ? init.body : null;
    const json = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ key, url, json, form });
    const h = table.get(key);
    if (h === undefined) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    const v = typeof h === 'function' ? await (h as Handler)({ url, method, json, form }) : h;
    const [status, body] = Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' ? (v as [number, unknown]) : [200, v];
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }));
  return { calls, on: (key, h) => table.set(key, h) };
}

export function apiError(status: number, code: string, message: string, details?: unknown): [number, unknown] {
  return [status, { error: { code, message, ...(details !== undefined ? { details } : {}) } }];
}

export function signIn(over: { siteRole?: 'admin' | 'member' | 'guest' } = {}): void {
  const m = me(1, 'Alice', { siteRole: over.siteRole ?? 'member' });
  useSession.setState({
    status: 'authenticated', verified: true, me: m, publicSettings: publicSettings(),
    users: new Map([[1, { ...userSummary(1, 'Alice'), siteRole: over.siteRole ?? 'member' }], [2, userSummary(2, '张三')], [3, userSummary(3, '李四', { siteRole: 'guest' })]]),
  });
}

export function newQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

export function renderUi(ui: ReactElement, opts: { qc?: QueryClient; path?: string } = {}) {
  const qc = opts.qc ?? newQueryClient();
  const loc = memoryLocation({ path: opts.path ?? '/', record: true });
  const restore = setNavigator((to, o) => loc.navigate(to, o));
  const r = render(
    <QueryClientProvider client={qc}>
      <Router hook={loc.hook} searchHook={loc.searchHook}>
        {ui}
      </Router>
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...r, qc, loc, restoreNavigator: restore };
}
