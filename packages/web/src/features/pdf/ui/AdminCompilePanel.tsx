// AdminCompilePanel (DESIGN §2.9 "编译队列"; ARCH §11 WP9, #24 GET /api/admin/compile): the content of
// /admin/compile. A status line with the compile service's state and slot use ("6 / 8 在跑 · 其中导言区
// 1"), the service's start-up configuration (engine, sandbox, limiter — rlimit in --lt-warning because it
// cannot limit memory and processes per job — slots, warm projects, disk), then two live tables: running
// jobs (项目 / 阶段 / 触发方式 / 触发人 / 已运行时间 / [终止]) and queued ones (排队位置 / 等待时间).
// Refreshed every 2 s while the page is visible.

import type { CompileJobView, CompileQueueView, ProjectSummary, WorkerHealth } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { Button, Spinner } from '../../../app/ui/index.ts';
import { stopCompile } from '../compile/request.ts';
import { formatDuration } from '../compile/ui-state.ts';
import { useNameOf, useNow } from './hooks.ts';
import './admin.css';

const REFRESH_MS = 2000;

const STAGE = { fast: '预览', full: '完整' } as const;
const TRIGGER = { manual: '手动', auto: '自动', background: '后台' } as const;
const LIMITER = {
  cgroup: 'cgroup（按作业精确限制内存和进程数）',
  'systemd-run': 'systemd-run（按作业的 cgroup）',
  rlimit: 'rlimit（没有按作业的进程数和内存精确限制）',
} as const;

function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

/** "6 / 8 在跑 · 其中导言区 1 · 手动专用 1". */
export function slotLine(q: CompileQueueView): string {
  const used = q.running.length + q.formatRunning.length;
  const parts = [`${used} / ${q.slots} 在跑`];
  if (q.formatRunning.length) parts.push(`其中导言区 ${q.formatRunning.length}`);
  if (q.reservedManual) parts.push(`手动专用 ${q.reservedManual}`);
  return parts.join(' · ');
}

function WorkerInfo({ w }: { w: WorkerHealth }) {
  const rows: [string, string, boolean?][] = [
    ['引擎', `${w.engineImpl}（${w.compilers.join('、')}）`],
    ['版本', w.version],
    ['沙箱', w.sandbox === 'bwrap' ? 'bwrap' : '无（只在开发环境可以接受）', w.sandbox !== 'bwrap'],
    ['限制器', LIMITER[w.limiter], w.limiter === 'rlimit'],
    ['槽位', `${w.slots}（在用 ${w.busy}，导言区 ${w.formatBusy}）`],
    ['预编译导言区', w.formatDump.length ? w.formatDump.join('、') : '不支持'],
    ['热项目', `${w.warmProjects} / ${w.maxWarmProjects}`],
    ['单项目工作目录上限', formatMb(w.maxProjectWorkMb)],
    ['工作目录剩余空间', formatMb(w.workRootFreeMb)],
    ['启动时间', new Date(w.startedAt).toLocaleString('zh-CN', { hour12: false })],
  ];
  return (
    <section className="lt-admin-compile-worker" aria-label="编译服务">
      <dl>
        {rows.map(([k, v, warn]) => (
          <div key={k} className="lt-admin-compile-row" data-warn={warn || undefined}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="lt-admin-compile-note">这些是编译服务的启动配置，改了要重启编译服务。</p>
      <p className="lt-admin-compile-note">每个项目最多 1 个在跑加 1 个排队，排队位只留最新版本；手动编译优先于自动编译。</p>
    </section>
  );
}

function JobTable({ kind, jobs, names, now }: {
  kind: 'running' | 'queued';
  jobs: readonly CompileJobView[];
  names: { project: (id: number) => string; user: (id: number) => string };
  now: number;
}) {
  const [stopping, setStopping] = useState<ReadonlySet<number>>(new Set());
  const stop = async (projectId: number) => {
    setStopping(s => new Set(s).add(projectId));
    await stopCompile(projectId);
    setStopping(s => {
      const next = new Set(s);
      next.delete(projectId);
      return next;
    });
  };
  if (jobs.length === 0) return <p className="lt-admin-compile-empty">{kind === 'running' ? '现在没有在跑的编译。' : '没有排队的编译。'}</p>;
  return (
    <table className="lt-admin-compile-table">
      <thead>
        <tr>
          {kind === 'queued' && <th scope="col" className="lt-admin-num">位置</th>}
          <th scope="col">项目</th>
          <th scope="col">阶段</th>
          <th scope="col">触发方式</th>
          <th scope="col">触发人</th>
          <th scope="col" className="lt-admin-num">{kind === 'running' ? '已运行' : '已等待'}</th>
          {kind === 'running' && <th scope="col"><span className="lt-visually-hidden">操作</span></th>}
        </tr>
      </thead>
      <tbody>
        {jobs.map(j => (
          <tr key={`${j.projectId}-${j.stage}-${j.queuedAt}`}>
            {kind === 'queued' && <td className="lt-admin-num">{j.queuePosition ?? '–'}</td>}
            <td>{names.project(j.projectId)}</td>
            <td>{STAGE[j.stage]}</td>
            <td>{TRIGGER[j.trigger]}</td>
            <td>{j.requestedBy.length ? j.requestedBy.map(names.user).join('、') : '—'}</td>
            <td className="lt-admin-num">{formatDuration(now - (kind === 'running' ? (j.startedAt ?? j.queuedAt) : j.queuedAt))}</td>
            {kind === 'running' && (
              <td>
                <Button size="sm" variant="danger" loading={stopping.has(j.projectId)} onClick={() => void stop(j.projectId)}>
                  终止
                </Button>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function AdminCompilePanel() {
  const queue = useQuery({
    queryKey: qk.adminCompile(),
    queryFn: ({ signal }) => apiWith('GET /api/admin/compile', {}, { signal }),
    refetchInterval: REFRESH_MS,
    staleTime: 0,
  });
  // Project names for the tables; ids the admin's list does not have are shown as "论文 #id".
  const projects = useQuery({
    queryKey: qk.projects(),
    queryFn: async ({ signal }) => (await apiWith('GET /api/projects', {}, { signal })).projects,
  });
  const user = useNameOf();
  const now = useNow(1000);
  const byId = new Map<number, ProjectSummary>((projects.data ?? []).map(p => [p.id, p]));
  const names = { project: (id: number) => byId.get(id)?.name ?? `论文 #${id}`, user };
  const q = queue.data;

  return (
    <div className="lt-admin-compile">
      <h2 className="lt-admin-compile-title">编译队列</h2>
      {queue.isPending ? (
        <div className="lt-admin-compile-loading">
          <Spinner size={20} label="正在加载编译队列" />
        </div>
      ) : queue.isError && !q ? (
        <p className="lt-admin-compile-empty" role="alert">
          读不到编译队列：{queue.error instanceof Error ? queue.error.message : '未知错误'}
        </p>
      ) : q ? (
        <>
          <p className="lt-admin-compile-status" data-up={q.worker ? '' : undefined}>
            <span className="lt-admin-compile-dot" aria-hidden />
            {q.worker ? `编译服务在线 · ${slotLine(q)}` : '编译服务不在线'}
            {queue.isFetching && <Spinner size={12} decorative />}
          </p>
          {q.worker && <WorkerInfo w={q.worker} />}
          <h3 className="lt-admin-compile-subtitle">在跑（{q.running.length}）</h3>
          <JobTable kind="running" jobs={q.running} names={names} now={now} />
          <h3 className="lt-admin-compile-subtitle">排队中（{q.queued.length}）</h3>
          <JobTable kind="queued" jobs={q.queued} names={names} now={now} />
        </>
      ) : null}
    </div>
  );
}
