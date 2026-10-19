import { describe, expect, test } from 'vitest';
import { buildView } from './test-helpers.tsx';
import { formatAgo, mobileStatusText } from './format.ts';

const NOW = 1_800_000_000_000;

describe('formatAgo', () => {
  test('just now below a minute, then the coarsest unit', () => {
    expect(formatAgo(NOW - 59_000, NOW)).toBe('刚刚');
    expect(formatAgo(NOW - 125_000, NOW)).toBe('2 分钟前');
    expect(formatAgo(NOW - 3 * 3_600_000, NOW)).toBe('3 小时前');
  });
});

describe('mobileStatusText (DESIGN §2.10)', () => {
  const at = NOW - 120_000;
  const job = { projectId: 7, state: 'running' as const, stage: 'full' as const, trigger: 'auto' as const, then: null, requestedBy: [1],
    queuedAt: NOW, startedAt: NOW, queuePosition: null, buildId: null };

  test('the latest build by outcome, then the people editing', () => {
    expect(mobileStatusText({ build: buildView(7, { finishedAt: at }), job: null }, 3, NOW)).toBe('编译 ✓ 2 分钟前 · 3 人在编辑');
    expect(mobileStatusText({ build: buildView(7, { finishedAt: at, outcome: 'errors', errors: 2 }), job: null }, 0, NOW))
      .toBe('编译 ✖ 2 个错误 · 2 分钟前');
    expect(mobileStatusText({ build: buildView(7, { finishedAt: at, outcome: 'timeout' }), job: null }, 0, NOW)).toBe('编译失败 · 2 分钟前');
    expect(mobileStatusText({ build: buildView(7, { finishedAt: at, outcome: 'cancelled' }), job: null }, 1, NOW)).toBe('编译已停止 · 2 分钟前 · 1 人在编辑');
  });

  test('a job in progress wins over the last result; nothing known means no line', () => {
    expect(mobileStatusText({ build: buildView(7, { finishedAt: at }), job }, 0, NOW)).toBe('正在编译…');
    expect(mobileStatusText({ build: null, job: null }, 2, NOW)).toBe('2 人在编辑');
    expect(mobileStatusText(undefined, 0, NOW)).toBeNull();
  });
});
