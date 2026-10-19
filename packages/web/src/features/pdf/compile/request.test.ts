// Manual compile (ARCH §6.5, §8.6): wait at most one second for local edits to reach the server
// (CollabSession.waitForSynced), then POST …/compile — 'chain' unless asked otherwise.

import { HttpError, type CompileAccepted } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollabSession } from '../../../app/contracts.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import { projectPdf, resetPdfStoreForTests } from '../store.ts';
import { build, job, PROJECT_ID } from '../test-fixtures.ts';
import { clearCacheAndCompile, compileErrorMessage, requestCompile, SYNC_WAIT_MS, waitForEdits, type CompileDeps } from './request.ts';

function deps(res: CompileAccepted | Error = { status: 'queued', job: job({ state: 'queued' }) }) {
  const phases: string[] = [];
  const d = {
    post: vi.fn<CompileDeps['post']>(async () => {
      phases.push(`post:${projectPdf(PROJECT_ID).request.kind}`);
      if (res instanceof Error) throw res;
      return res;
    }),
    accepted: vi.fn<CompileDeps['accepted']>(),
    failed: vi.fn<CompileDeps['failed']>(),
    now: () => Date.now(),
  } satisfies CompileDeps;
  return { d, phases };
}

/** A session whose edits never reach the server (waitForSynced keeps the caller waiting). */
function stuckSession(): CollabSession & { waitForSynced: ReturnType<typeof vi.fn> } {
  return { waitForSynced: vi.fn(() => new Promise<boolean>(() => {})) } as unknown as CollabSession & { waitForSynced: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  resetPdfStoreForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('waiting for edits', () => {
  it('posts after one second when the edits are not through (waiting-sync times out)', async () => {
    vi.useFakeTimers();
    const collab = stuckSession();
    const { d, phases } = deps();
    const done = requestCompile(PROJECT_ID, collab, {}, d);
    await vi.advanceTimersByTimeAsync(0);
    expect(collab.waitForSynced).toHaveBeenCalledWith(SYNC_WAIT_MS);
    expect(projectPdf(PROJECT_ID).request).toMatchObject({ kind: 'waiting-sync', mode: 'chain', force: false });

    await vi.advanceTimersByTimeAsync(SYNC_WAIT_MS - 1);
    expect(d.post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toBe(true);
    expect(d.post).toHaveBeenCalledWith(PROJECT_ID, { mode: 'chain' });
    expect(phases).toEqual(['post:sending']);
    expect(projectPdf(PROJECT_ID).request.kind).toBe('idle');
  });

  it('posts as soon as the edits are through', async () => {
    vi.useFakeTimers();
    const collab = new FakeCollabSession(PROJECT_ID);
    const spy = vi.spyOn(collab, 'waitForSynced');
    const { d } = deps();
    const done = requestCompile(PROJECT_ID, collab, {}, d);
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledWith(1000);
    expect(d.post).toHaveBeenCalledTimes(1);
    await done;
  });

  it('goes ahead when the session gives up or fails, and right away without a session', async () => {
    const failing = { waitForSynced: vi.fn(async () => { throw new Error('destroyed'); }) } as unknown as CollabSession;
    expect(await waitForEdits(failing)).toBe(false);
    const late = { waitForSynced: vi.fn(async () => false) } as unknown as CollabSession;
    expect(await waitForEdits(late)).toBe(false);
    expect(await waitForEdits(null)).toBe(true);

    const { d } = deps();
    await requestCompile(PROJECT_ID, null, {}, d);
    expect(d.post).toHaveBeenCalledTimes(1);
  });
});

describe('requests', () => {
  it('ignores a second click while the first request is on its way', async () => {
    vi.useFakeTimers();
    const collab = stuckSession();
    const { d } = deps();
    const first = requestCompile(PROJECT_ID, collab, {}, d);
    await vi.advanceTimersByTimeAsync(10);
    expect(await requestCompile(PROJECT_ID, collab, { mode: 'fast' }, d)).toBe(false);
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_MS);
    await first;
    expect(d.post).toHaveBeenCalledTimes(1);
    expect(d.post).toHaveBeenCalledWith(PROJECT_ID, { mode: 'chain' });
  });

  it('sends the mode and force flag it was given', async () => {
    const { d } = deps();
    await requestCompile(PROJECT_ID, null, { mode: 'fast' }, d);
    await requestCompile(PROJECT_ID, null, { mode: 'full' }, d);
    await requestCompile(PROJECT_ID, null, { mode: 'chain', force: true }, d);
    expect(d.post.mock.calls.map(c => c[1])).toEqual([{ mode: 'fast' }, { mode: 'full' }, { mode: 'chain', force: true }]);
  });

  it('hands the answer to the cache, and remembers the queue time of a forced job', async () => {
    const accepted: CompileAccepted = { status: 'queued', job: job({ state: 'queued', queuedAt: 4242 }) };
    const { d } = deps(accepted);
    await requestCompile(PROJECT_ID, null, { force: true }, d);
    expect(d.accepted).toHaveBeenCalledWith(PROJECT_ID, accepted);
    expect(projectPdf(PROJECT_ID).forcedQueuedAt).toBe(4242);

    resetPdfStoreForTests();
    const cached: CompileAccepted = { status: 'cached', build: build() };
    const c = deps(cached);
    await requestCompile(PROJECT_ID, null, { force: true }, c.d);
    expect(projectPdf(PROJECT_ID).forcedQueuedAt).toBeNull();
  });

  it('reports a failed request and is ready again', async () => {
    const err = new HttpError('unavailable', '编译 worker 不在线');
    const { d } = deps(err);
    expect(await requestCompile(PROJECT_ID, null, {}, d)).toBe(true);
    expect(d.failed).toHaveBeenCalledWith(err);
    expect(d.accepted).not.toHaveBeenCalled();
    expect(projectPdf(PROJECT_ID).request.kind).toBe('idle');
  });
});

describe('error messages', () => {
  it('says what went wrong in words', () => {
    expect(compileErrorMessage(new HttpError('unavailable', 'x'))).toBe('编译服务不在线，这次没有开始编译');
    expect(compileErrorMessage(new HttpError('unavailable', 'x', { network: true }))).toBe('网络断开了，编译请求没有发出去');
    expect(compileErrorMessage(new HttpError('rate_limited', 'x'))).toBe('手动编译太频繁了，请过几秒再试');
    expect(compileErrorMessage(new HttpError('forbidden', 'x'))).toBe('你没有这篇论文的编译权限');
    expect(compileErrorMessage(new HttpError('internal', 'boom'))).toBe('boom');
    expect(compileErrorMessage('?')).toBe('编译请求失败');
  });
});

describe('clear cache and compile', () => {
  it('drops the caches, then compiles with force', async () => {
    const { fn, calls } = stubJsonFetch({
      [`POST /api/projects/${PROJECT_ID}/compile/clear-cache`]: { ok: true },
      [`POST /api/projects/${PROJECT_ID}/compile`]: { status: 'queued', job: job({ state: 'queued' }) },
    });
    await clearCacheAndCompile(PROJECT_ID, null);
    expect(calls).toEqual([`POST /api/projects/${PROJECT_ID}/compile/clear-cache`, `POST /api/projects/${PROJECT_ID}/compile`]);
    expect(JSON.parse(fn.mock.calls[1]![1]!.body as string)).toEqual({ mode: 'chain', force: true });
  });

  it('does not compile when clearing failed', async () => {
    const { calls } = stubJsonFetch({ [`POST /api/projects/${PROJECT_ID}/compile/clear-cache`]: [403, { error: { code: 'forbidden', message: 'no' } }] });
    await clearCacheAndCompile(PROJECT_ID, null);
    expect(calls).toEqual([`POST /api/projects/${PROJECT_ID}/compile/clear-cache`]);
  });
});
