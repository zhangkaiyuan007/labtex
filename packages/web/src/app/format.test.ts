import { describe, expect, it } from 'vitest';
import { formatElapsed, joinNames } from './format.ts';

describe('formatElapsed', () => {
  it('uses the coarsest unit', () => {
    expect(formatElapsed(-5)).toBe('0 秒');
    expect(formatElapsed(12_400)).toBe('12 秒');
    expect(formatElapsed(59_999)).toBe('59 秒');
    expect(formatElapsed(180_000)).toBe('3 分钟');
    expect(formatElapsed(2 * 3_600_000 + 1)).toBe('2 小时');
    expect(formatElapsed(4 * 86_400_000)).toBe('4 天');
  });
});

describe('joinNames', () => {
  it('lists up to two names, then counts', () => {
    expect(joinNames([])).toBe('');
    expect(joinNames(['张三'])).toBe('张三');
    expect(joinNames(['张三', '李四'])).toBe('张三、李四');
    expect(joinNames(['张三', '李四', '王五'])).toBe('张三、李四 等 3 人');
  });
});
