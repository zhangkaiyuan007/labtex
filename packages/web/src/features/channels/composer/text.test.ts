// Composer text helpers (DESIGN §4.9): completion triggers, applying a completion, the format bar.

import { describe, expect, test } from 'vitest';
import { applyCompletion, formatSelection, insertAt, topicReference, triggerAt } from './text.ts';

describe('triggerAt', () => {
  test('@ people and # topics at the start or after whitespace', () => {
    expect(triggerAt('hi @zh', 6)).toEqual({ kind: 'mention', query: 'zh', from: 3, to: 6 });
    expect(triggerAt('@', 1)).toEqual({ kind: 'mention', query: '', from: 0, to: 1 });
    expect(triggerAt('见 #审稿', 5)).toEqual({ kind: 'topic', query: '审稿', from: 2, to: 5 });
    expect(triggerAt('mail a@b', 8)).toBeNull();
  });

  test(': emoji only from two word characters on, never inside "a:b"', () => {
    expect(triggerAt('ok :th', 6)).toEqual({ kind: 'emoji', query: 'th', from: 3, to: 6 });
    expect(triggerAt('ok :t', 5)).toBeNull();
    expect(triggerAt('time 10:30', 10)).toBeNull();
    expect(triggerAt('ok :中文', 6)).toBeNull();
  });
});

describe('applyCompletion', () => {
  test('replaces the trigger and adds one space', () => {
    expect(applyCompletion('hi @zh', { from: 3, to: 6 }, '@zhangsan')).toEqual({ text: 'hi @zhangsan ', caret: 13 });
    expect(applyCompletion('hi @zh there', { from: 3, to: 6 }, '@zhangsan')).toEqual({ text: 'hi @zhangsan there', caret: 12 });
  });
});

describe('formatSelection', () => {
  test('wraps the selection and keeps it selected', () => {
    expect(formatSelection('a bold b', 2, 6, 'bold')).toEqual({ text: 'a **bold** b', start: 4, end: 8 });
    expect(formatSelection('x+1', 0, 3, 'math')).toEqual({ text: '$x+1$', start: 1, end: 4 });
    expect(formatSelection('a\nb', 0, 3, 'code').text).toBe('```\na\nb\n```');
  });

  test('links select the url placeholder; quotes prefix each line', () => {
    const link = formatSelection('see docs', 4, 8, 'link');
    expect(link.text).toBe('see [docs](url)');
    expect(link.text.slice(link.start, link.end)).toBe('url');
    expect(formatSelection('one\ntwo', 0, 7, 'quote').text).toBe('> one\n> two');
  });
});

describe('insertAt / topicReference', () => {
  test('insertion replaces the selection; topic references are escaped Markdown links', () => {
    expect(insertAt('ab', 1, 1, '👍')).toEqual({ text: 'a👍b', caret: 3 });
    expect(topicReference('a [b]', '/c/1/t/2')).toBe('[#a \\[b\\]](/c/1/t/2)');
  });
});
