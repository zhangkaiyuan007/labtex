import { describe, expect, test } from 'vitest';
import { collapsedBody, COMMENT_PREVIEW_CHARS, fileName, formatCommentTime } from './format.ts';

describe('formatCommentTime (DESIGN §4.10 时间)', () => {
  const now = new Date(2026, 9, 15, 9, 0).getTime();
  test('this year: month, day and time; earlier years add the year', () => {
    expect(formatCommentTime(new Date(2026, 9, 14, 15, 5).getTime(), now)).toBe('10 月 14 日 15:05');
    expect(formatCommentTime(new Date(2026, 0, 3, 7, 9).getTime(), now)).toBe('1 月 3 日 07:09');
    expect(formatCommentTime(new Date(2025, 9, 14, 15, 5).getTime(), now)).toBe('2025 年 10 月 14 日 15:05');
  });
});

describe('collapsedBody (DESIGN §4.10 正文截断)', () => {
  test('short bodies are shown whole', () => {
    expect(collapsedBody('这里的推导少了一步')).toBeNull();
    expect(collapsedBody('a\nb\nc')).toBeNull();
    expect(collapsedBody('x'.repeat(COMMENT_PREVIEW_CHARS))).toBeNull();
  });

  test('cut at 100 characters', () => {
    const body = `${'字'.repeat(99)}尾巴还有`;
    expect(collapsedBody(body)).toBe(`${'字'.repeat(99)}尾…`);
  });

  test('cut before the third line break when that comes first', () => {
    expect(collapsedBody('one\ntwo\nthree\nfour')).toBe('one\ntwo\nthree…');
  });

  test('never splits a surrogate pair', () => {
    const body = `${'a'.repeat(99)}😀😀`;
    expect(collapsedBody(body)).toBe(`${'a'.repeat(99)}😀…`);
  });
});

test('fileName', () => {
  expect(fileName('sections/method.tex')).toBe('method.tex');
  expect(fileName('main.tex')).toBe('main.tex');
});
