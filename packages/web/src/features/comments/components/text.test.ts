// Text helpers of the comment components: the @ rules shared with the server's parser and the per-box
// clientNonce that makes a retried send idempotent.

import { describe, expect, test } from 'vitest';
import { lineEndOf, mentionAtCaret, mentionedUserIds, SendNonce } from './text.ts';

describe('SendNonce', () => {
  test('the same text sent again after a failure keeps its key; other text or a successful send gets a new one', () => {
    const n = new SendNonce();
    const first = n.for('looks wrong');
    expect(n.for('looks wrong')).toBe(first);          // retry after a lost answer: the server dedupes
    const edited = n.for('looks wrong here');
    expect(edited).not.toBe(first);                    // the text changed: a new comment
    n.sent();
    expect(n.for('looks wrong here')).not.toBe(edited); // the same words written again later are a new comment too
  });
});

describe('mentionedUserIds (same rule as server/src/comments/mentions.ts)', () => {
  const users = [
    { id: 1, username: 'bob', disabled: false },
    { id: 2, username: 'li.si', disabled: false },
    { id: 3, username: 'gone', disabled: true },
    { id: 4, username: 'ab', disabled: false },
  ];

  test('words after @, in order, without duplicates; mail addresses and disabled users are not mentions', () => {
    expect(mentionedUserIds('@li.si 和 @bob 看一下，@bob', users)).toEqual([2, 1]);
    expect(mentionedUserIds('bob@example.com', users)).toEqual([]);
    expect(mentionedUserIds('@gone', users)).toEqual([]);
  });

  test('a sentence-ending . - _ is tolerated, but never down to a single letter', () => {
    expect(mentionedUserIds('thanks @bob.', users)).toEqual([1]);
    expect(mentionedUserIds('@ab.', users)).toEqual([4]);
    expect(mentionedUserIds('@a.', [{ id: 9, username: 'a', disabled: false }])).toEqual([]);
  });
});

describe('mentionAtCaret', () => {
  test('the @word right before the caret, not glued to a word', () => {
    expect(mentionAtCaret('ask @Bo', 7)).toEqual({ start: 4, query: 'bo' });
    expect(mentionAtCaret('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionAtCaret('mail a@b', 8)).toBeNull();
    expect(mentionAtCaret('ask @bob now', 12)).toBeNull();
  });
});

test('lineEndOf: a trailing line break does not reach the next line', () => {
  expect(lineEndOf(10, 'one line')).toBe(10);
  expect(lineEndOf(10, 'a\nb\n')).toBe(11);
});
