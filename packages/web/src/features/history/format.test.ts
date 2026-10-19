import { describe, expect, test } from 'vitest';
import {
  commitSummary, fileChurn, formatChurn, formatDay, formatMoment, formatSize, formatTime, groupByDay, sectionMark, sizeChange,
} from './format.ts';

const at = (y: number, mo: number, d: number, h = 10, mi = 42) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = at(2026, 10, 15, 15, 0);

describe('times and days', () => {
  test('time, day headers and moments', () => {
    expect(formatTime(at(2026, 10, 15, 9, 5))).toBe('09:05');
    expect(formatDay(at(2026, 10, 15, 0, 1), NOW)).toBe('今天');
    expect(formatDay(at(2026, 10, 14, 23, 59), NOW)).toBe('昨天');
    expect(formatDay(at(2026, 10, 12), NOW)).toBe('10月12日');
    expect(formatDay(at(2025, 12, 31), NOW)).toBe('2025年12月31日');
    expect(formatDay(at(2026, 2, 28), at(2026, 3, 1, 8))).toBe('昨天');
    expect(formatMoment(at(2026, 10, 15, 10, 42), NOW)).toBe('10:42');
    expect(formatMoment(at(2026, 10, 12, 10, 42), NOW)).toBe('10月12日 10:42');
  });

  test('groups consecutive commits by day, newest first', () => {
    const cs = [at(2026, 10, 15, 11), at(2026, 10, 15, 9), at(2026, 10, 14, 20), at(2026, 10, 1)].map(createdAt => ({ createdAt }));
    expect(groupByDay(cs, NOW).map(g => [g.label, g.commits.length])).toEqual([['今天', 2], ['昨天', 1], ['10月1日', 1]]);
  });
});

describe('counts', () => {
  test('churn with thousands separators, zero sides left out', () => {
    expect(formatChurn(1318, 257)).toBe('+1,318 −257');
    expect(formatChurn(38, 0)).toBe('+38');
    expect(formatChurn(0, 4)).toBe('−4');
    expect(formatChurn(0, 0)).toBe('');
  });

  test('sections become § marks; the summary line of an entry', () => {
    expect(sectionMark('3.2 Setup')).toBe('§3.2');
    expect(sectionMark('4 Results')).toBe('§4');
    expect(sectionMark('A.1 Proofs')).toBe('§A.1');
    expect(sectionMark('II Part two')).toBe('§II');
    expect(sectionMark('Acknowledgements')).toBe('Acknowledgements');
    expect(commitSummary({ additions: 1318, deletions: 257, filesChanged: 3, sections: ['3.2 Setup', '4 Results'] })).toBe('+1,318 −257 · §3.2 §4');
    expect(commitSummary({ additions: 0, deletions: 0, filesChanged: 1, sections: [] })).toBe('1 个文件');
  });

  test('sizes and the binary line', () => {
    expect(formatSize(900)).toBe('900 B');
    expect(formatSize(124 * 1024)).toBe('124 KB');
    expect(formatSize(1.25 * 1024 * 1024)).toBe('1.3 MB');
    expect(formatSize(42 * 1024 * 1024)).toBe('42 MB');
    expect(sizeChange({ status: 'M', oldSize: 124 * 1024, newSize: 131 * 1024 })).toBe('已修改（124 KB → 131 KB）');
    expect(sizeChange({ status: 'A', oldSize: null, newSize: 2048 })).toBe('新增（2 KB）');
    expect(sizeChange({ status: 'D', oldSize: 10, newSize: null })).toBe('已删除（10 B）');
  });

  test('file churn from hunks', () => {
    expect(fileChurn({ hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [{ t: ' ', s: 'a' }, { t: '-', s: 'b' }, { t: '+', s: 'c' }, { t: '+', s: 'd' }] }] }))
      .toEqual({ additions: 2, deletions: 1 });
  });
});
