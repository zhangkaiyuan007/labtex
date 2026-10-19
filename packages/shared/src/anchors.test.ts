import { describe, expect, it } from 'vitest';
import { isTruncatedQuote, reattachCollapsedQuote, repairDamagedQuote } from './anchors.ts';
import { QUOTE_MAX_CHARS } from './constants.ts';

describe('reattachCollapsedQuote', () => {
  const text = 'alpha QUOTED beta';

  it('finds the exact quote right after or right before the collapse point', () => {
    expect(reattachCollapsedQuote(text, 6, 'QUOTED')).toEqual({ from: 6, to: 12 });
    expect(reattachCollapsedQuote(text, 12, 'QUOTED')).toEqual({ from: 6, to: 12 });
  });

  it('refuses anything else: other text, a shifted copy, empty or truncated quotes, bad offsets', () => {
    expect(reattachCollapsedQuote(text, 6, 'QUOTE!')).toBeNull();
    expect(reattachCollapsedQuote(text, 7, 'QUOTED')).toBeNull();
    expect(reattachCollapsedQuote(text, 6, '')).toBeNull();
    expect(reattachCollapsedQuote(text, -1, 'QUOTED')).toBeNull();
    expect(reattachCollapsedQuote(text, 99, 'QUOTED')).toBeNull();
    const long = `${'x'.repeat(QUOTE_MAX_CHARS - 1)}…`;
    expect(isTruncatedQuote(long)).toBe(true);
    expect(reattachCollapsedQuote(long, 0, long)).toBeNull();
    expect(isTruncatedQuote('ends with …')).toBe(false);
  });
});

describe('repairDamagedQuote', () => {
  const text = 'The quick very brown fox jumps over the lazy dog.';
  const at = (needle: string) => [text.indexOf(needle), text.indexOf(needle) + needle.length] as const;

  it('takes back the quote (with what was typed inside) from a range an undo left beside it', () => {
    // What a non-undoing replica resolves after "very " was typed inside, the sentence deleted, and undone.
    expect(repairDamagedQuote(text, ...at('very brown fox jumps over the lazy dog.'), 'quick brown fox')).toEqual({ from: 4, to: 24 });
    expect(repairDamagedQuote(text, ...at('very brown fox'), 'quick brown fox')).toEqual({ from: 4, to: 24 });
    expect(repairDamagedQuote(text, ...at('quick very brown'), 'quick brown fox')).toEqual({ from: 4, to: 24 });
  });

  it('leaves alone: a range that still holds the quote, real edits, short or truncated quotes, far ranges', () => {
    expect(repairDamagedQuote(text, ...at('quick very brown fox'), 'quick brown fox')).toBeNull();
    // "brown " deleted, or replaced: nothing nearby holds the quote.
    const t2 = 'The quick fox jumps over the lazy dog.';
    expect(repairDamagedQuote(t2, 4, 13, 'quick brown fox')).toBeNull();
    expect(repairDamagedQuote('The quick red fox jumps.', 4, 17, 'quick brown fox')).toBeNull();
    expect(repairDamagedQuote(text, ...at('very brown'), 'quick b')).toBeNull();
    expect(repairDamagedQuote(text, ...at('very brown'), `${'x'.repeat(QUOTE_MAX_CHARS - 1)}…`)).toBeNull();
    expect(repairDamagedQuote(text, 0, text.length, 'brown fox')).toBeNull();     // more than 4× the quote
    expect(repairDamagedQuote(text, 5, 5, 'quick brown fox')).toBeNull();         // collapsed: the other rule
    // The window must overlap the range: a copy of the quote elsewhere is not taken.
    const t3 = 'quick brown fox ... and much later: very brown';
    expect(repairDamagedQuote(t3, t3.indexOf('very'), t3.length, 'quick brown fox')).toBeNull();
  });
});
