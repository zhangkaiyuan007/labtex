// Paper tiles (DESIGN §4.2): the topic panel's 20 px tile carries one character; two only from 32 px up.

import { render } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { DocTile } from './icons.tsx';

describe('DocTile', () => {
  test('one glyph up to 24 px, the two-character abbreviation above, none at 16', () => {
    const text = (size: 16 | 20 | 32) => render(<DocTile projectId={1} title="主稿 v3" size={size} />).container.textContent;
    expect(text(20)).toBe('主');
    expect(text(32)).toBe('主稿');
    expect(text(16)).toBe('');
  });
});
