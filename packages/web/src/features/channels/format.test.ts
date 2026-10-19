import { describe, expect, test } from 'vitest';
import {
  ago, channelColor, dayLabel, fileKind, fileSize, fileTone, hashIndex, listTime, OBJECT_COLORS, paperAbbrev, paperColor,
  promotedExcerpt, topicColor,
} from './format.ts';

describe('object colours (DESIGN §3.5)', () => {
  test('consecutive ids spread over the five colours instead of clustering', () => {
    // The first five channels of a fresh install must not all look alike.
    const firstFive = new Set([1, 2, 3, 4, 5].map(channelColor));
    expect(firstFive.size).toBe(5);
    expect(channelColor(1)).not.toBe(channelColor(2));
  });

  test('every index is in range and the distribution is even over many ids', () => {
    const counts = new Array<number>(OBJECT_COLORS.length).fill(0);
    for (let id = 1; id <= 5000; id++) {
      const i = hashIndex(id, OBJECT_COLORS.length);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(OBJECT_COLORS.length);
      counts[i]!++;
    }
    for (const c of counts) expect(Math.abs(c - 1000)).toBeLessThan(100);
  });

  test('papers hash by project id, "一般" is grey, discussion topics rotate by id', () => {
    expect(topicColor({ id: 7, kind: 'paper', projectId: 3 })).toBe(paperColor(3));
    expect(topicColor({ id: 7, kind: 'general', projectId: null })).toBe('grey');
    const rotation = [10, 11, 12, 13, 14].map(id => topicColor({ id, kind: 'discussion', projectId: null }));
    expect(new Set(rotation).size).toBe(5);
    expect(rotation).not.toContain('grey');
  });
});

describe('times', () => {
  const now = new Date(2026, 9, 14, 15, 0).getTime();       // Wednesday 14 October 2026, 15:00 local
  test('list times: today the clock, then 昨天, the weekday within a week, then the date', () => {
    expect(listTime(new Date(2026, 9, 14, 9, 5).getTime(), now)).toBe('09:05');
    expect(listTime(new Date(2026, 9, 13, 23, 0).getTime(), now)).toBe('昨天');
    expect(listTime(new Date(2026, 9, 10, 12, 0).getTime(), now)).toBe('周六');
    expect(listTime(new Date(2026, 8, 1, 12, 0).getTime(), now)).toBe('9/1');
    expect(listTime(new Date(2025, 8, 1, 12, 0).getTime(), now)).toBe('2025/9/1');
    expect(listTime(null, now)).toBe('');
  });

  test('date chips and relative times', () => {
    expect(dayLabel(new Date(2026, 9, 14, 1).getTime(), now)).toBe('今天');
    expect(dayLabel(new Date(2026, 9, 13, 1).getTime(), now)).toBe('昨天');
    expect(dayLabel(new Date(2026, 9, 6, 1).getTime(), now)).toBe('10 月 6 日 周二');
    expect(ago(now - 2_000, now)).toBe('刚刚');
    expect(ago(now - 12_000, now)).toBe('12 秒前');
    expect(ago(now - 3 * 60_000, now)).toBe('3 分钟前');
    expect(ago(now - 2 * 3_600_000, now)).toBe('2 小时前');
  });
});

describe('files and names', () => {
  test('sizes, kinds and tones of attachments', () => {
    expect(fileSize(12)).toBe('12 B');
    expect(fileSize(380 * 1024)).toBe('380 KB');
    expect(fileSize(1.2 * 1024 * 1024)).toBe('1.2 MB');
    expect(fileKind('paper.final.pdf', 'application/pdf')).toBe('PDF');
    expect(fileKind('README', 'text/plain')).toBe('PLAIN');
    expect(fileTone('refs.bib')).toBe('tex');
    expect(fileTone('data.tar.gz')).toBe('archive');
    expect(fileTone('plot.png')).toBe('other');
  });

  test('paper tiles: two Han characters, or initials of two words', () => {
    expect(paperAbbrev('主稿 v3')).toBe('主稿');
    expect(paperAbbrev('ACL main draft')).toBe('AM');
    expect(paperAbbrev('neurips')).toBe('NE');
  });

  test('"来自批注" excerpts cut at a space after the 32nd character', () => {
    const short = 'short comment';
    expect(promotedExcerpt(short)).toBe(short);
    const long = `${'a'.repeat(40)} ${'b'.repeat(40)}`;
    expect(promotedExcerpt(long)).toBe(`${'a'.repeat(40)}…`);
  });
});
