import { describe, expect, it } from 'vitest';
import { fileDoc, parseDocName, presenceDoc } from './docnames.ts';

describe('document names', () => {
  it('round-trips both kinds', () => {
    expect(parseDocName(fileDoc(42))).toEqual({ kind: 'file', id: 42 });
    expect(parseDocName(presenceDoc(7))).toEqual({ kind: 'presence', id: 7 });
    expect(parseDocName(`file:${Number.MAX_SAFE_INTEGER}`)).toEqual({ kind: 'file', id: Number.MAX_SAFE_INTEGER });
  });

  it.each(['file:0', 'file:01', 'file:-1', 'file:1.5', 'file: 1', 'file:1 ', 'File:1', 'files:1', 'presence:', 'file:',
    'project:1', 'file:12345678901234567', 'file:9999999999999999', ''])('rejects %j', name => {
    expect(parseDocName(name)).toBe(null);
  });
});
