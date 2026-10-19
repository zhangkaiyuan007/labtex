import { NET_RTT_FAIR_MS, NET_RTT_GOOD_MS, type NetUserStats } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { userSummary } from '../../../app/testing/fixtures.ts';
import { DEFAULT_NET_SORT, netRows, nextSort, rttQuality, sortNetRows, thresholdLine } from './netTable.ts';

const stat = (userId: number, over: Partial<NetUserStats> = {}): NetUserStats => ({
  userId, samples: 10, rttP50: 40, rttP95: 80, dlKbpsP50: 5000, lastSampleAt: 1000, ...over,
});
const users = new Map([
  [1, userSummary(1, '张三')], [2, userSummary(2, '李四')], [3, userSummary(3, '王五')], [4, userSummary(4, '赵六')],
]);

describe('netRows', () => {
  test('names come from the users list; unknown ids are "用户 #id"', () => {
    const rows = netRows([stat(1), stat(9)], users);
    expect(rows.map(r => r.name)).toEqual(['张三', '用户 #9']);
    expect(rows[1]!.user).toBeNull();
  });
});

describe('sortNetRows', () => {
  const rows = netRows([
    stat(1, { rttP95: 412, dlKbpsP50: null }),
    stat(2, { rttP95: null, rttP50: null }),
    stat(3, { rttP95: 138 }),
    stat(4, { rttP95: 138 }),
  ], users);
  const ids = (sorted: typeof rows) => sorted.map(r => r.userId);

  test('default: 95th percentile, worst first; nulls last; ties by name', () => {
    expect(DEFAULT_NET_SORT).toEqual({ column: 'rttP95', dir: 'desc' });
    // 王五 and 赵六 tie at 138 ms: the collator decides (wáng < zhào).
    expect(ids(sortNetRows(rows, DEFAULT_NET_SORT))).toEqual([1, 3, 4, 2]);
  });

  test('ascending keeps nulls last as well', () => {
    expect(ids(sortNetRows(rows, { column: 'rttP95', dir: 'asc' }))).toEqual([3, 4, 1, 2]);
    expect(ids(sortNetRows(rows, { column: 'dlKbpsP50', dir: 'asc' }))).toEqual([2, 3, 4, 1]);
    expect(ids(sortNetRows(rows, { column: 'dlKbpsP50', dir: 'desc' }))).toEqual([2, 3, 4, 1]);
  });

  test('by name', () => {
    expect(sortNetRows(rows, { column: 'name', dir: 'asc' }).map(r => r.name)).toEqual(['李四', '王五', '张三', '赵六']);
    expect(sortNetRows(rows, { column: 'name', dir: 'desc' }).map(r => r.name)).toEqual(['赵六', '张三', '王五', '李四']);
  });

  test('does not mutate its input', () => {
    const before = ids(rows);
    sortNetRows(rows, { column: 'samples', dir: 'asc' });
    expect(ids(rows)).toEqual(before);
  });
});

describe('header clicks and thresholds', () => {
  test('same column flips; a new numeric column starts descending, the name column ascending', () => {
    expect(nextSort({ column: 'rttP95', dir: 'desc' }, 'rttP95')).toEqual({ column: 'rttP95', dir: 'asc' });
    expect(nextSort({ column: 'rttP95', dir: 'asc' }, 'rttP95')).toEqual({ column: 'rttP95', dir: 'desc' });
    expect(nextSort({ column: 'rttP95', dir: 'asc' }, 'samples')).toEqual({ column: 'samples', dir: 'desc' });
    expect(nextSort({ column: 'rttP95', dir: 'desc' }, 'name')).toEqual({ column: 'name', dir: 'asc' });
  });

  test('signal quality uses the indicator thresholds without timeouts', () => {
    expect(rttQuality(NET_RTT_GOOD_MS - 1)).toBe('good');
    expect(rttQuality(NET_RTT_GOOD_MS)).toBe('fair');
    expect(rttQuality(NET_RTT_FAIR_MS - 1)).toBe('fair');
    expect(rttQuality(NET_RTT_FAIR_MS)).toBe('poor');
    expect(thresholdLine()).toBe('良好 < 100 ms · 一般 < 250 ms · 较差 ≥ 250 ms（和论文顶栏的信号格同一套标准）');
  });
});
