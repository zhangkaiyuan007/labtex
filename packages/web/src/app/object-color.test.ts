// One object-colour hash for the whole app (DESIGN §3.5): the invite card used to hash with the low bits and
// showed paper 1 orange while every other page showed it green.

import { createElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { TargetTile } from '../features/auth/shared/TargetTile.tsx';
import { channelColor, paperColor } from '../features/channels/format.ts';
import { objectColorOf, OBJECT_COLORS } from './object-color.ts';

describe('objectColorOf', () => {
  test('neighbouring ids spread over the five colours', () => {
    expect(new Set([1, 2, 3, 4, 5].map(objectColorOf)).size).toBeGreaterThanOrEqual(4);
    expect(objectColorOf(1)).not.toBe(objectColorOf(2));
    for (const id of [1, 2, 7, 1000]) expect(OBJECT_COLORS).toContain(objectColorOf(id));
  });

  test('the invite card and the channel pages agree on every paper and channel', () => {
    for (const id of [1, 2, 3, 4, 5, 6, 42]) {
      const paper = render(createElement(TargetTile, { kind: 'project', id, name: '主稿 v3' }));
      expect(paper.container.querySelector('.lt-tile')!.getAttribute('data-ocolor')).toBe(paperColor(id));
      paper.unmount();
      const channel = render(createElement(TargetTile, { kind: 'channel', id, name: 'acl-2027' }));
      expect(channel.container.querySelector('.lt-tile')!.getAttribute('data-ocolor')).toBe(channelColor(id));
      channel.unmount();
    }
  });
});
