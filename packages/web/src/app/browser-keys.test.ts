// The shared browser names keep their values: data stored by an earlier version (the last file, drafts) must
// still be found, and tabs of another version must still hear each other on the spelling channel.

import { describe, expect, it } from 'vitest';
import { draftKeyPrefix, isSpellingMessage, lastFileKey, SPELLING_CHANNEL } from './browser-keys.ts';

describe('browser keys', () => {
  it('keep their stored names', () => {
    expect(lastFileKey(7)).toBe('lt.lastFile.7');
    expect(draftKeyPrefix(3)).toBe('lt.draft.3.');
    expect(SPELLING_CHANNEL).toBe('lt-spelling');
  });

  it('a user\'s draft prefix never covers another user\'s drafts', () => {
    expect(`${draftKeyPrefix(12)}t:5`.startsWith(draftKeyPrefix(1))).toBe(false);
  });

  it('accept only well-formed spelling messages', () => {
    expect(isSpellingMessage({ type: 'learned', word: 'labtex' })).toBe(true);
    for (const v of [null, undefined, 'learned', { type: 'learned' }, { type: 'learned', word: 3 }, { type: 'forgot', word: 'x' }]) {
      expect(isSpellingMessage(v)).toBe(false);
    }
  });
});
