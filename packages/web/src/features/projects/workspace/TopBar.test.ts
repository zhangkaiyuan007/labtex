// The presence button's accessible name (DESIGN §4.4): the same people as the avatars and "● N 人在编辑".

import { describe, expect, it } from 'vitest';
import { presenceLabel } from './TopBar.tsx';

describe('presenceLabel', () => {
  it('counts me among the editors, like the visible "● N 人在编辑", and names people', () => {
    // 李娜 is here and I typed: the button shows "● 2 人在编辑".
    expect(presenceLabel([{ name: '李娜', editing: true }], true)).toBe('我、李娜 正在编辑');
    expect(presenceLabel([{ name: '李娜', editing: true }], false)).toBe('李娜 正在编辑');
  });

  it('names two and gives the count beyond that', () => {
    const others = [{ name: '张三', editing: true }, { name: '李四', editing: true }, { name: '王五', editing: true }];
    expect(presenceLabel(others, false)).toBe('张三、李四 等 3 人正在编辑');
  });

  it('mentions those who are here without editing', () => {
    expect(presenceLabel([{ name: '张三', editing: true }, { name: '李四', editing: false }], false)).toBe('张三 正在编辑，李四 也在这篇论文里');
    expect(presenceLabel([{ name: '李四', editing: false }], false)).toBe('李四 在这篇论文里');
  });
});
