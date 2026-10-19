// The compile button and its status text (DESIGN §2.6 table, §4.12; ARCH §8.6) as a pure function of the
// server's compile data and this tab's request phase.

import { describe, expect, it } from 'vitest';
import { build, compileState, job } from '../test-fixtures.ts';
import type { RequestPhase } from '../local-types.ts';
import {
  announcement, buildTooltip, deriveCompileUi, failureBanner, failureText, formatAgo, formatCountdown, formatDuration,
  type CompileUiInput,
} from './ui-state.ts';

const NOW = 2_000_000;
const NAMES: Record<number, string> = { 1: '我', 2: '张三', 3: '李四' };
const name = (id: number) => NAMES[id] ?? `用户 #${id}`;
const idle: RequestPhase = { kind: 'idle' };

function ui(over: Partial<CompileUiInput> = {}) {
  return deriveCompileUi({ request: idle, job: null, build: null, state: compileState(), worker: 'up', now: NOW, name, forcedQueuedAt: null, ...over });
}

describe('formatting', () => {
  it('durations, ages and countdowns', () => {
    expect(formatDuration(4800)).toBe('4.8s');
    expect(formatDuration(1234)).toBe('1.2s');
    expect(formatDuration(23_400)).toBe('23s');
    expect(formatDuration(125_000)).toBe('2m05s');
    expect(formatAgo(10_000)).toBe('刚刚');
    expect(formatAgo(2 * 60_000 + 5000)).toBe('2 分钟前');
    expect(formatAgo(3 * 3_600_000)).toBe('3 小时前');
    expect(formatAgo(4 * 86_400_000)).toBe('4 天前');
    expect(formatCountdown(2500)).toBe('2.5s');
    expect(formatCountdown(2401)).toBe('2.5s');   // rounded up: never "0.0s" while something is pending
    expect(formatCountdown(-30)).toBe('0.0s');
  });
});

describe('idle', () => {
  it('has a usable main button and says when the paper was never compiled', () => {
    const u = ui();
    expect(u).toMatchObject({ phase: 'idle', busy: false, disabled: false, label: '重新编译', icon: 'play', striped: false, progress: false });
    expect(u.status.text).toBe('还没有编译过');
  });

  it('shows the latest good build: stage · duration ✓ · age, with engine, trigger and pages in the tooltip', () => {
    const b = build({ stage: 'full', durationMs: 4800, finishedAt: NOW - 2 * 60_000, requestedBy: [2], pageCount: 14 });
    const u = ui({ build: b });
    expect(u.status).toEqual({ text: '完整 · 4.8s ✓ · 2 分钟前', tone: 'muted', spinner: false, opensLog: false });
    expect(u.tooltip).toBe('pdflatex · 完整编译 · 4.8s · 张三 触发 · 14 页');
    expect(ui({ build: build({ stage: 'fast', durationMs: 1200, finishedAt: NOW - 1000 }) }).status.text).toBe('预览 · 1.2s ✓ · 刚刚');
  });

  it('leaves the page count out of the tooltip when the log had none', () => {
    expect(buildTooltip(build({ pageCount: null, requestedBy: [] }), name)).toBe('pdflatex · 完整编译 · 4.8s');
  });

  it('says a cache hit is up to date', () => {
    expect(ui({ build: build({ cacheHit: true }) }).status.text).toBe('已是最新（缓存）');
  });

  it('reports failures in danger colour, clickable to open the log', () => {
    const errors = ui({ build: build({ outcome: 'errors', errors: 3, hasPdf: true }) });
    expect(errors.status).toEqual({ text: '✖ 3 个错误', tone: 'danger', spinner: false, opensLog: true });
    expect(errors.busy).toBe(false);
    expect(ui({ build: build({ outcome: 'failed', errors: 0, hasPdf: false }) }).status.text).toBe('✖ 编译失败');
    expect(ui({ build: build({ outcome: 'timeout', hasPdf: false }) }).status.text).toBe('✖ 编译超时');
    expect(ui({ build: build({ outcome: 'internal', outcomeReason: 'worker_down', hasPdf: false }) }).status.text).toBe('✖ 编译服务不在线');
    expect(ui({ build: build({ outcome: 'cancelled', hasPdf: false }) }).status).toMatchObject({ text: '编译已停止', tone: 'muted' });
  });
});

describe('compile.state decides "有改动未编译" and the countdown', () => {
  const b = build({ finishedAt: NOW - 60_000 });

  it('stripes the button when changes wait and nothing is scheduled', () => {
    const u = ui({ build: b, state: compileState({ dirty: true, dirtySince: NOW - 5000, autoAt: null }) });
    expect(u.striped).toBe(true);
    expect(u.status.text).toBe('有改动未编译');
    expect(u.busy).toBe(false);
  });

  it('counts down to autoAt instead, without stripes', () => {
    const u = ui({ build: b, state: compileState({ dirty: true, autoAt: NOW + 2500 }) });
    expect(u.striped).toBe(false);
    expect(u.status.text).toBe('2.5s 后自动编译');
    expect(ui({ build: b, state: compileState({ dirty: true, autoAt: NOW + 900 }) }).status.text).toBe('0.9s 后自动编译');
  });

  it('is derived from the inputs alone: no state, no claim about changes', () => {
    // The client cannot see other files' edits or the server's timers (ARCH §6.5), so without
    // compile.state.dirty there is no "有改动未编译", whatever else is true.
    const clean = ui({ build: b, state: compileState({ dirty: false, autoAt: null, lastEditorId: 1, dirtySince: NOW }) });
    expect(clean.striped).toBe(false);
    expect(clean.status.text).toBe('完整 · 4.8s ✓ · 1 分钟前');
    expect(ui({ build: b, state: null }).status.text).toBe('完整 · 4.8s ✓ · 1 分钟前');
    // Same input, same output.
    const input = { build: b, state: compileState({ dirty: true }) };
    expect(ui(input)).toEqual(ui(input));
  });

  it('marks a running compile as stale ("已过期") when the document moved on, and only then', () => {
    const running = job({ stage: 'fast', state: 'running' });
    expect(ui({ job: running, state: compileState({ dirty: true }) }).stale).toBe(true);
    expect(ui({ job: running, state: compileState({ dirty: false }) }).stale).toBe(false);
    expect(ui({ build: b, state: compileState({ dirty: true }) }).stale).toBe(false);   // idle: striped instead
    expect(ui({ job: job({ state: 'queued', queuePosition: 1 }), state: compileState({ dirty: true }) }).stale).toBe(false);
  });
});

describe('the manual compile: waiting-sync → queued → running(fast) → running(full) → idle', () => {
  const previous = build({ stage: 'full', finishedAt: NOW - 600_000, durationMs: 9000 });

  it('steps through the states of a chain', () => {
    const waiting = ui({ build: previous, request: { kind: 'waiting-sync', mode: 'chain', force: false, since: NOW } });
    expect(waiting).toMatchObject({ phase: 'waiting-sync', busy: true, label: '编译中…', icon: 'spinner', progress: true });
    expect(waiting.status.text).toBe('正在同步改动…');

    const sending = ui({ build: previous, request: { kind: 'sending', mode: 'chain', force: false, since: NOW } });
    expect(sending).toMatchObject({ phase: 'sending', busy: true });

    const queued = ui({ build: previous, job: job({ state: 'queued', stage: 'fast', then: 'full', queuePosition: 2, startedAt: null, queuedAt: NOW - 500 }) });
    expect(queued).toMatchObject({ phase: 'queued', busy: true, label: '排队中', icon: 'clock', progress: true });
    expect(queued.status.text).toBe('排在第 2 位');

    const fast = ui({ build: previous, job: job({ stage: 'fast', then: 'full', requestedBy: [2], queuedAt: NOW - 500, startedAt: NOW - 300 }) });
    expect(fast).toMatchObject({ phase: 'running-fast', busy: true, label: '编译中…', icon: 'spinner' });
    expect(fast.status.text).toBe('预览 · 张三 触发');
    expect(fast.tooltip).toBe('单遍预览 · 已运行 0.3s · 张三 触发');

    // The preview arrived (shown at once); the full build of the chain runs with the original queue time.
    const preview = build({ stage: 'fast', durationMs: 1200, finishedAt: NOW - 100, hasPdf: true });
    const full = ui({ build: preview, job: job({ stage: 'full', then: null, queuedAt: NOW - 500, startedAt: NOW - 50 }) });
    expect(full).toMatchObject({ phase: 'running-full', busy: false, label: '重新编译', icon: 'play', progress: true });
    expect(full.status).toEqual({ text: '预览 · 1.2s ✓ · 完整编译中…', tone: 'muted', spinner: true, opensLog: false });

    const done = ui({ build: build({ stage: 'full', durationMs: 4800, finishedAt: NOW }) });
    expect(done).toMatchObject({ phase: 'idle', busy: false, progress: false });
    expect(done.status.text).toBe('完整 · 4.8s ✓ · 刚刚');
  });

  it('treats a full build nobody has a newer preview for as the thing being waited for', () => {
    // [编全文] or fast pass off: the shown build is older than the job.
    const u = ui({ build: build({ stage: 'fast', finishedAt: NOW - 60_000 }), job: job({ stage: 'full', trigger: 'manual', queuedAt: NOW - 1000 }) });
    expect(u).toMatchObject({ phase: 'running-full', busy: true, label: '编译中…' });
    expect(u.status.text).toBe('完整 · 张三 触发');
  });

  it('keeps the button usable while a background full runs', () => {
    const u = ui({ build: build({ stage: 'full', finishedAt: NOW - 600_000 }), job: job({ stage: 'full', trigger: 'background', queuedAt: NOW - 100 }) });
    expect(u).toMatchObject({ phase: 'running-full', busy: false, label: '重新编译' });
    expect(u.status.text).toBe('完整编译中…');
  });

  it('is busy while my request is on its way, even over a running background full', () => {
    const u = ui({ job: job({ stage: 'full', trigger: 'background' }), request: { kind: 'sending', mode: 'chain', force: false, since: NOW } });
    expect(u.busy).toBe(true);
    expect(u.phase).toBe('sending');
  });

  it('names a forced compile of mine "强制重编"', () => {
    const forced = job({ stage: 'fast', requestedBy: [1], queuedAt: NOW - 200 });
    expect(ui({ job: forced, forcedQueuedAt: NOW - 200 }).status.text).toBe('强制重编 · 我 触发');
    expect(ui({ job: forced, forcedQueuedAt: NOW - 9999 }).status.text).toBe('预览 · 我 触发');
  });

  it('says "排队中" without a position', () => {
    expect(ui({ job: job({ state: 'queued', queuePosition: null }) }).status.text).toBe('排队中');
  });

  it('lists everyone who asked for the build', () => {
    expect(ui({ job: job({ requestedBy: [2, 3] }) }).status.text).toBe('预览 · 张三、李四 触发');
  });
});

describe('compile service offline', () => {
  it('disables the main button and says so, over everything else', () => {
    const u = ui({ worker: 'down', build: build(), job: job(), request: { kind: 'sending', mode: 'chain', force: false, since: NOW } });
    expect(u).toMatchObject({ phase: 'offline', disabled: true, busy: false, progress: false });
    expect(u.status).toEqual({ text: '✖ 编译服务不在线', tone: 'danger', spinner: false, opensLog: false });
  });
});

describe('failure banner and announcements', () => {
  it('has a banner only for builds without a PDF', () => {
    expect(failureBanner(build({ outcome: 'errors', errors: 2, hasPdf: true }))).toBeNull();
    expect(failureBanner(build({ outcome: 'errors', errors: 2, hasPdf: false }))).toBe('✖ 编译失败 · 2 个错误');
    expect(failureBanner(build({ outcome: 'failed', errors: 0, hasPdf: false }))).toBe('✖ 编译失败');
    expect(failureBanner(build({ outcome: 'timeout', hasPdf: false }))).toBe('✖ 编译超时');
    expect(failureBanner(build({ outcome: 'cancelled', hasPdf: false }))).toBeNull();
    expect(failureText(build({ outcome: 'ok' }))).toBeNull();
  });

  it('announces only the final result', () => {
    expect(announcement(build({ outcome: 'ok' }))).toBe('编译完成');
    expect(announcement(build({ outcome: 'ok', warnings: 2 }))).toBe('编译完成，2 个警告');
    expect(announcement(build({ outcome: 'errors', errors: 3 }))).toBe('编译失败，3 个错误');
    expect(announcement(build({ outcome: 'timeout' }))).toBe('编译失败，编译超时');
    expect(announcement(build({ outcome: 'cancelled' }))).toBe('编译已停止');
  });
});
