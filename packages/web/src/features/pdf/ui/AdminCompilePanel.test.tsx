// AdminCompilePanel (DESIGN §2.9 "编译队列"; #24): service status and slot use, the worker's start-up
// configuration, running and queued jobs with [终止], refreshed every 2 s.

import type { CompileQueueView, WorkerHealth } from '@labtex/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../../app/query.ts';
import { resetSessionForTests } from '../../../app/stores/session.ts';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import { job, signIn } from '../test-fixtures.ts';
import { AdminCompilePanel, slotLine } from './AdminCompilePanel.tsx';

const worker: WorkerHealth = {
  protocol: 1, workerId: 'w1', version: '0.1.0', startedAt: Date.UTC(2026, 9, 15, 2, 0), engine: 'texlive', engineImpl: 'texlive-2026', rcHash: 'abc',
  compilers: ['pdflatex', 'xelatex', 'lualatex'], formatDump: ['pdflatex', 'xelatex'], slots: 8, busy: 5, formatBusy: 1,
  sandbox: 'bwrap', limiter: 'cgroup', warmProjects: 12, workRootFreeMb: 40_960, maxWarmProjects: 64, maxProjectWorkMb: 2048,
};

function queue(over: Partial<CompileQueueView> = {}): CompileQueueView {
  const now = Date.now();
  return {
    worker, slots: 8, reservedManual: 1,
    running: [
      job({ projectId: 3, stage: 'fast', trigger: 'manual', requestedBy: [2], startedAt: now - 3200, queuedAt: now - 3300 }),
      job({ projectId: 9, stage: 'full', trigger: 'background', requestedBy: [3], startedAt: now - 61_000, queuedAt: now - 62_000 }),
    ],
    queued: [job({ projectId: 4, state: 'queued', stage: 'fast', trigger: 'auto', requestedBy: [3], startedAt: null, queuePosition: 1, queuedAt: now - 2000 })],
    formatRunning: [5],
    ...over,
  };
}

beforeEach(() => {
  resetSessionForTests();
  queryClient.clear();
  signIn();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(q: CompileQueueView) {
  const fetch = stubJsonFetch({
    'GET /api/admin/compile': q,
    'GET /api/projects': { projects: [{ id: 3, name: '主稿 v3' }, { id: 9, name: 'ACL 投稿' }] },
    'POST /api/projects/3/compile/stop': { ok: true },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <AdminCompilePanel />
    </QueryClientProvider>,
  );
  return fetch;
}

describe('AdminCompilePanel', () => {
  it('sums up slot use like "6 / 8 在跑 · 其中导言区 1"', () => {
    expect(slotLine(queue())).toBe('3 / 8 在跑 · 其中导言区 1 · 手动专用 1');
    expect(slotLine(queue({ running: [], formatRunning: [], reservedManual: 0 }))).toBe('0 / 8 在跑');
  });

  it('shows the service, its configuration and both tables', async () => {
    mount(queue());
    expect(await screen.findByText(/编译服务在线 · 3 \/ 8 在跑/)).toBeTruthy();
    const config = screen.getByRole('region', { name: '编译服务' });
    expect(config.textContent).toContain('texlive-2026（pdflatex、xelatex、lualatex）');
    expect(config.textContent).toContain('cgroup（按作业精确限制内存和进程数）');
    expect(config.textContent).toContain('12 / 64');
    expect(config.textContent).toContain('40.0 GB');

    const [running, queued] = screen.getAllByRole('table');
    const rows = within(running!).getAllByRole('row').slice(1);
    await waitFor(() => expect(rows[0]!.textContent).toContain('主稿 v3'));
    expect(within(rows[0]!).getAllByRole('cell').map(c => c.textContent).slice(0, 4)).toEqual(['主稿 v3', '预览', '手动', '张三']);
    expect(within(rows[1]!).getAllByRole('cell').map(c => c.textContent).slice(0, 4)).toEqual(['ACL 投稿', '完整', '后台', 'Bob']);
    const queuedRow = within(queued!).getAllByRole('row')[1]!;
    expect(within(queuedRow).getAllByRole('cell').map(c => c.textContent).slice(0, 5)).toEqual(['1', '论文 #4', '预览', '自动', 'Bob']);
  });

  it('warns about a limiter without per-job limits', async () => {
    mount(queue({ worker: { ...worker, limiter: 'rlimit' } }));
    const row = (await screen.findByText('rlimit（没有按作业的进程数和内存精确限制）')).closest('.lt-admin-compile-row')!;
    expect(row.hasAttribute('data-warn')).toBe(true);
  });

  it('stops a running compile', async () => {
    const { calls } = mount(queue());
    const [running] = await screen.findAllByRole('table');
    fireEvent.click(within(within(running!).getAllByRole('row')[1]!).getByRole('button', { name: '终止' }));
    await waitFor(() => expect(calls).toContain('POST /api/projects/3/compile/stop'));
  });

  it('says when the service is offline', async () => {
    mount(queue({ worker: null, running: [], queued: [] }));
    expect(await screen.findByText('编译服务不在线')).toBeTruthy();
    expect(screen.getByText('现在没有在跑的编译。')).toBeTruthy();
    expect(screen.getByText('没有排队的编译。')).toBeTruthy();
  });

  it('refreshes every 2 seconds', async () => {
    const { calls } = mount(queue());
    await screen.findByText(/编译服务在线/);
    const count = () => calls.filter(c => c === 'GET /api/admin/compile').length;
    expect(count()).toBe(1);
    await waitFor(() => expect(count()).toBe(2), { timeout: 3000 });
  });
});
