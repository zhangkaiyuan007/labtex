// Pure helpers of the channel module: mention parsing, rate limits, previews.

import { describe, expect, test } from 'vitest';
import { SlidingWindow, TypingThrottle } from './limits.ts';
import { mentionedUsernames } from './mentions.ts';
import { messagePreview } from './views.ts';

describe('mentionedUsernames', () => {
  test('finds @names, lower-cased, once each, without trailing punctuation', () => {
    expect(mentionedUsernames('@Alice 和 @bob.chen，还有 @alice。')).toEqual(['alice', 'bob.chen']);
    expect(mentionedUsernames('谢谢 @carol.')).toEqual(['carol']);
    expect(mentionedUsernames('(@dave) @eve-')).toEqual(['dave', 'eve']);
  });

  test('ignores mail addresses, code and single characters', () => {
    expect(mentionedUsernames('mail me: kai@example.com')).toEqual([]);
    expect(mentionedUsernames('`@alice` and\n```\n@bob\n```\n@x')).toEqual([]);
    expect(mentionedUsernames('@@alice')).toEqual([]);
  });
});

describe('SlidingWindow', () => {
  test('allows max events per window and reports the wait', () => {
    const w = new SlidingWindow(10_000);
    expect(w.take(1, 2, 0)).toBe(0);
    expect(w.take(1, 2, 1000)).toBe(0);
    expect(w.take(1, 2, 2000)).toBe(8000);
    expect(w.take(2, 2, 2000)).toBe(0);           // per key
    expect(w.take(1, 2, 10_001)).toBe(0);          // the first one left the window
    expect(w.take(1, 0, 10_001)).toBe(0);          // 0 = unlimited
  });
});

describe('TypingThrottle', () => {
  test('one per user and topic per 3 s', () => {
    const t = new TypingThrottle();
    expect(t.allow(1, 1, 0)).toBe(true);
    expect(t.allow(1, 1, 2999)).toBe(false);
    expect(t.allow(1, 2, 2999)).toBe(true);
    expect(t.allow(1, 1, 3000)).toBe(true);
  });
});

describe('messagePreview', () => {
  test('Markdown removed; quotes and attachments without text get a short label', () => {
    expect(messagePreview({ body: '**粗体** 和 `code`', kind: 'text' })).toBe('粗体 和 code');
    expect(messagePreview({ body: '', kind: 'quote' })).toBe('引用了一段正文');
    expect(messagePreview({ body: '', kind: 'text', attachments: 2 })).toBe('发送了附件');
    expect(Array.from(messagePreview({ body: '字'.repeat(300), kind: 'text' }))).toHaveLength(120);
  });
});
