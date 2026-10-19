// Manual compile, stop and clear-cache (ARCH §6.5, §8.6; #70, #71, #77).
//
// A manual compile first waits — at most one second — until the server has applied every local edit
// (CollabSession.waitForSynced: the server acknowledges an update only after applying it, so the snapshot
// the compile takes then contains the last keystroke), then POSTs. It goes ahead after the second even
// when the edits are not through: compiling slightly old text beats a button that does nothing. A second
// click while a request is on its way is ignored; the server merges concurrent requests anyway (§6.4).

import { HttpError, type CompileAccepted, type CompileMode } from '@labtex/shared';
import { api } from '../../../app/api.ts';
import type { CollabSession } from '../../../app/contracts.ts';
import { queryClient } from '../../../app/query.ts';
import { toast } from '../../../app/ui/index.ts';
import { projectPdf, usePdfStore } from '../store.ts';
import { applyAccepted } from './data.ts';

/** How long a manual compile waits for local edits to reach the server (ARCH §6.5). */
export const SYNC_WAIT_MS = 1000;

export interface CompileOptions { mode?: CompileMode; force?: boolean }

/** Seams for tests; the defaults talk to the server, the query cache and the toast stack. */
export interface CompileDeps {
  post(projectId: number, body: { mode: CompileMode; force?: boolean }): Promise<CompileAccepted>;
  accepted(projectId: number, res: CompileAccepted): void;
  failed(err: unknown): void;
  now(): number;
}

const defaultDeps: CompileDeps = {
  post: (projectId, body) => api('POST /api/projects/:projectId/compile', { projectId }, body),
  accepted: (projectId, res) => applyAccepted(queryClient, projectId, res),
  failed: err => toast({ id: 'compile-request', kind: 'error', message: compileErrorMessage(err) }),
  now: () => Date.now(),
};

/** Resolves true when the edits reached the server within `ms`, false otherwise (never hangs). */
export function waitForEdits(collab: CollabSession | null, ms: number = SYNC_WAIT_MS): Promise<boolean> {
  if (!collab) return Promise.resolve(true);
  return new Promise(resolve => {
    // The session promises to give up after `ms`; this guard covers an implementation that does not.
    const timer = setTimeout(() => resolve(false), ms);
    collab.waitForSynced(ms).then(
      ok => {
        clearTimeout(timer);
        resolve(ok);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

/**
 * Runs a manual compile of `projectId`. Resolves when the server accepted it (or it failed, which has
 * been reported). Returns false when another request of this tab was still on its way.
 */
export async function requestCompile(
  projectId: number,
  collab: CollabSession | null,
  opts: CompileOptions = {},
  deps: CompileDeps = defaultDeps,
): Promise<boolean> {
  const store = usePdfStore.getState();
  if (projectPdf(projectId).request.kind !== 'idle') return false;
  const mode = opts.mode ?? 'chain';
  const force = opts.force ?? false;
  store.setRequest(projectId, { kind: 'waiting-sync', mode, force, since: deps.now() });
  try {
    await waitForEdits(collab);
    store.setRequest(projectId, { kind: 'sending', mode, force, since: deps.now() });
    const res = await deps.post(projectId, force ? { mode, force } : { mode });
    if (force && res.status !== 'cached') store.patch(projectId, { forcedQueuedAt: res.job.queuedAt });
    deps.accepted(projectId, res);
  } catch (err) {
    deps.failed(err);
  } finally {
    store.setRequest(projectId, { kind: 'idle' });
  }
  return true;
}

export async function stopCompile(projectId: number): Promise<void> {
  try {
    await api('POST /api/projects/:projectId/compile/stop', { projectId });
  } catch (err) {
    toast({ id: 'compile-request', kind: 'error', message: compileErrorMessage(err) });
  }
}

/** Drops the server's build cache and warm directory of the project (#77); `quiet` skips the success toast. */
export async function clearCache(projectId: number, quiet = false): Promise<boolean> {
  try {
    await api('POST /api/projects/:projectId/compile/clear-cache', { projectId });
    if (!quiet) toast({ id: 'compile-request', message: '已清除编译缓存' });
    return true;
  } catch (err) {
    toast({ id: 'compile-request', kind: 'error', message: compileErrorMessage(err) });
    return false;
  }
}

/** 清除缓存后重新编译: drop the caches, then a forced compile. */
export async function clearCacheAndCompile(projectId: number, collab: CollabSession | null): Promise<void> {
  if (await clearCache(projectId, true)) await requestCompile(projectId, collab, { mode: 'chain', force: true });
}

export function compileErrorMessage(err: unknown): string {
  if (err instanceof HttpError) {
    switch (err.code) {
      case 'unavailable':
        return (err.details as { network?: boolean } | undefined)?.network
          ? '网络断开了，编译请求没有发出去'
          : '编译服务不在线，这次没有开始编译';
      case 'rate_limited':
        return '手动编译太频繁了，请过几秒再试';
      case 'forbidden':
        return '你没有这篇论文的编译权限';
      case 'not_found':
        return '这篇论文已经不存在或你已无权访问';
      default:
        return err.message || '编译请求失败';
    }
  }
  return '编译请求失败';
}
