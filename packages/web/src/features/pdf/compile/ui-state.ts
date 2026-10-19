// What the compile button and its status text show (DESIGN §2.6 "编译按钮的状态", §4.12; ARCH §8.6).
//
// A pure function of the server's compile data (job, latest build, compile.state, worker status) and the
// local request phase. In particular "有改动未编译", "已过期" and the auto-compile countdown come from
// compile.state alone, and counts, page numbers and who triggered a build from BuildView / the job — the
// client never guesses from its own edits (it cannot see other files' changes or the server's timers).
//
// Button state machine (ARCH §8.6):
//   idle ─click→ waiting-sync (≤ 1 s, CollabSession.waitForSynced) → sending → queued → running(fast)
//        → running(full) → idle
// The first two steps are local (RequestPhase); from the POST response on, compile.job drives it.

import type { BuildView, CompileJobView, CompileStateView } from '@labtex/shared';
import { joinNames } from '../../../app/format.ts';
import type { RequestPhase } from '../local-types.ts';

export type CompilePhase = 'offline' | 'waiting-sync' | 'sending' | 'queued' | 'running-fast' | 'running-full' | 'idle';

export interface CompileUiInput {
  request: RequestPhase;
  job: CompileJobView | null;
  /** The latest result of any outcome (qk.compile.build). */
  build: BuildView | null;
  state: CompileStateView | null;
  worker: 'up' | 'down';
  now: number;
  /** Display names; the current user comes out as "我". */
  name: (userId: number) => string;
  /** `queuedAt` of the job my last forced compile created. */
  forcedQueuedAt: number | null;
}

export interface CompileUi {
  phase: CompilePhase;
  /** The main button ignores clicks and says so (aria-busy): queued, compiling, request on its way. */
  busy: boolean;
  /** Worker offline: the main button is disabled. */
  disabled: boolean;
  label: '重新编译' | '编译中…' | '排队中';
  icon: 'play' | 'spinner' | 'clock';
  /** Uncompiled changes and nothing scheduled to compile them: the striped button. */
  striped: boolean;
  status: { text: string; tone: 'muted' | 'danger'; spinner: boolean; opensLog: boolean };
  /** The build in progress is already behind the document ("已过期"). */
  stale: boolean;
  /** The thin progress bar over the canvas. */
  progress: boolean;
  /** Hover details of the status text: engine · stage · duration · trigger · pages. */
  tooltip: string | null;
}

/** "4.8s", "23s", "2m05s". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 10) return `${(Math.round(s * 10) / 10).toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(Math.round(s - m * 60)).padStart(2, '0')}s`;
}

/** "刚刚", "2 分钟前", "3 小时前", "4 天前". */
export function formatAgo(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return '刚刚';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/** "2.5s 后自动编译": tenths, rounded up so the countdown never shows 0.0 before it fires. */
export function formatCountdown(ms: number): string {
  return `${(Math.ceil(Math.max(0, ms) / 100) / 10).toFixed(1)}s`;
}

const STAGE_SHORT = { fast: '预览', full: '完整' } as const;
const STAGE_LONG = { fast: '单遍预览', full: '完整编译' } as const;

export function triggeredBy(ids: readonly number[], name: (id: number) => string): string {
  return ids.length ? `${joinNames(ids.map(name))} 触发` : '';
}

/** "✖ 3 个错误", "✖ 编译超时" … for a build that did not end well; null when it did. */
export function failureText(b: BuildView): string | null {
  switch (b.outcome) {
    case 'ok':
      return null;
    case 'errors':
      return `✖ ${b.errors} 个错误`;
    case 'failed':
      return b.errors > 0 ? `✖ ${b.errors} 个错误` : '✖ 编译失败';
    case 'timeout':
      return '✖ 编译超时';
    case 'internal':
      return b.outcomeReason === 'worker_down' ? '✖ 编译服务不在线' : '✖ 编译服务出错';
    case 'cancelled':
      return null;
  }
}

/** The failure banner over the canvas (DESIGN §2.6 "失败横条") for a build without a PDF; null otherwise. */
export function failureBanner(b: BuildView): string | null {
  if (b.hasPdf) return null;
  switch (b.outcome) {
    case 'errors':
    case 'failed':
      return b.errors > 0 ? `✖ 编译失败 · ${b.errors} 个错误` : '✖ 编译失败';
    case 'timeout':
      return '✖ 编译超时';
    case 'internal':
      return b.outcomeReason === 'worker_down' ? '✖ 编译服务不在线' : '✖ 编译服务出错';
    default:
      return null;
  }
}

/** Tooltip of the status text (DESIGN §2.6): "pdflatex · 完整编译 · 4.8s · 张三 触发 · 14 页". */
export function buildTooltip(b: BuildView, name: (id: number) => string): string {
  const parts = [b.compiler, STAGE_LONG[b.stage], formatDuration(b.durationMs), triggeredBy(b.requestedBy, name)];
  if (b.pageCount !== null) parts.push(`${b.pageCount} 页`);
  return parts.filter(Boolean).join(' · ');
}

function jobTooltip(j: CompileJobView, now: number, name: (id: number) => string): string {
  const parts: string[] = [STAGE_LONG[j.stage]];
  if (j.state === 'running' && j.startedAt !== null) parts.push(`已运行 ${formatDuration(now - j.startedAt)}`);
  if (j.state === 'queued') parts.push(`已等待 ${formatDuration(now - j.queuedAt)}`);
  parts.push(triggeredBy(j.requestedBy, name));
  return parts.filter(Boolean).join(' · ');
}

/**
 * A full build in progress is the second tier (DESIGN §2.6: the button is usable again) when it follows a
 * preview the reader already has, or when it is the background full; a manual or auto full with nothing
 * newer on screen (fast pass off, [编全文]) is what the reader is waiting for.
 */
function isSecondTier(job: CompileJobView, build: BuildView | null): boolean {
  if (job.trigger === 'background') return true;
  return build !== null && build.stage === 'fast' && build.hasPdf && build.finishedAt >= job.queuedAt;
}

export function deriveCompileUi(i: CompileUiInput): CompileUi {
  const { job, build, state } = i;
  const base: CompileUi = {
    phase: 'idle', busy: false, disabled: false, label: '重新编译', icon: 'play', striped: false,
    status: { text: '', tone: 'muted', spinner: false, opensLog: false }, stale: false, progress: false, tooltip: null,
  };
  const forced = job !== null && i.forcedQueuedAt !== null && job.queuedAt === i.forcedQueuedAt;
  const lead = (stage: 'fast' | 'full') => (forced ? '强制重编' : STAGE_SHORT[stage]);

  if (i.worker === 'down') {
    return {
      ...base, phase: 'offline', disabled: true,
      status: { text: '✖ 编译服务不在线', tone: 'danger', spinner: false, opensLog: false },
      tooltip: build ? buildTooltip(build, i.name) : null,
    };
  }

  // My request is on its way: busy even if another job (a background full) is still running.
  if (i.request.kind !== 'idle') {
    const text = i.request.kind === 'waiting-sync' ? '正在同步改动…' : '正在提交…';
    return { ...base, phase: i.request.kind, busy: true, label: '编译中…', icon: 'spinner', progress: true, status: { ...base.status, text } };
  }

  if (job) {
    const tooltip = jobTooltip(job, i.now, i.name);
    const stale = job.state === 'running' && !!state?.dirty;
    if (job.state === 'queued') {
      const text = job.queuePosition !== null ? `排在第 ${job.queuePosition} 位` : '排队中';
      return { ...base, phase: 'queued', busy: true, label: '排队中', icon: 'clock', progress: true, status: { ...base.status, text }, tooltip };
    }
    if (job.stage === 'full' && isSecondTier(job, build)) {
      const prefix = build && build.stage === 'fast' && build.hasPdf ? `预览 · ${formatDuration(build.durationMs)} ✓ · ` : '';
      return {
        ...base, phase: 'running-full', progress: true, stale, tooltip,
        status: { text: `${prefix}完整编译中…`, tone: 'muted', spinner: true, opensLog: false },
      };
    }
    const text = [lead(job.stage), triggeredBy(job.requestedBy, i.name)].filter(Boolean).join(' · ');
    return {
      ...base, phase: job.stage === 'fast' ? 'running-fast' : 'running-full', busy: true, label: '编译中…', icon: 'spinner',
      progress: true, stale, tooltip, status: { ...base.status, text },
    };
  }

  // Idle: compile.state first (uncompiled changes, countdown), then the latest result.
  const tooltip = build ? buildTooltip(build, i.name) : null;
  if (state?.dirty && state.autoAt === null) {
    return { ...base, striped: true, tooltip, status: { ...base.status, text: '有改动未编译' } };
  }
  if (state?.autoAt != null) {
    return { ...base, tooltip, status: { ...base.status, text: `${formatCountdown(state.autoAt - i.now)} 后自动编译` } };
  }
  if (!build) return { ...base, status: { ...base.status, text: '还没有编译过' } };
  const failure = failureText(build);
  if (failure) return { ...base, tooltip, status: { text: failure, tone: 'danger', spinner: false, opensLog: true } };
  if (build.outcome === 'cancelled') return { ...base, tooltip, status: { ...base.status, text: '编译已停止' } };
  if (build.cacheHit) return { ...base, tooltip, status: { ...base.status, text: '已是最新（缓存）' } };
  const text = `${STAGE_SHORT[build.stage]} · ${formatDuration(build.durationMs)} ✓ · ${formatAgo(i.now - build.finishedAt)}`;
  return { ...base, tooltip, status: { ...base.status, text } };
}

/** The final result read out once a compile finished (DESIGN §4.12: only the outcome is announced). */
export function announcement(build: BuildView): string {
  if (build.outcome === 'ok') return build.warnings > 0 ? `编译完成，${build.warnings} 个警告` : '编译完成';
  if (build.outcome === 'cancelled') return '编译已停止';
  const failure = failureText(build) ?? '';
  return `编译失败，${failure.replace(/^✖ /, '')}`;
}
