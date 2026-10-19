import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Avatar, AvatarStack, stackSlots } from './Avatar.tsx';
import { avatarInitials, initialsCount } from './initials.ts';

describe('avatar initials (DESIGN §4.4)', () => {
  it('Chinese names show their last one or two characters', () => {
    expect(avatarInitials('张三', 1)).toBe('三');
    expect(avatarInitials('张三', 2)).toBe('张三');
    expect(avatarInitials('欧阳娜娜', 1)).toBe('娜');
    expect(avatarInitials('欧阳娜娜', 2)).toBe('娜娜');
    expect(avatarInitials('Leo 王小明', 2)).toBe('小明');
  });

  it('Latin names show the initials of the first two words, upper case', () => {
    expect(avatarInitials('Alice Chen', 1)).toBe('A');
    expect(avatarInitials('Alice Chen', 2)).toBe('AC');
    expect(avatarInitials('bob', 2)).toBe('B');
    expect(avatarInitials('jean-luc picard', 2)).toBe('JL');
    expect(avatarInitials('  ', 2)).toBe('?');
    expect(avatarInitials('😀', 1)).toBe('😀');
  });

  it('uses one character up to 24px and two from 32px', () => {
    expect([16, 20, 24, 32, 40, 64].map(initialsCount)).toEqual([1, 1, 1, 2, 2, 2]);
  });
});

describe('Avatar', () => {
  it('is coloured through data-ucolor and named by the person', () => {
    render(<Avatar user={{ name: '张三', colorIndex: 3 }} size={32} />);
    const a = screen.getByRole('img', { name: '张三' });
    expect(a.dataset.ucolor).toBe('3');
    expect(a.dataset.size).toBe('32');
    expect(a.textContent).toBe('张三');
  });

  it('draws the online dot on 24/32/40 and the editing ring from 32', () => {
    const { container, rerender } = render(<Avatar user={{ name: 'A', colorIndex: 0 }} size={24} online editing />);
    expect(container.querySelector('.lt-avatar-online')).toBeTruthy();
    expect(container.querySelector('[data-editing]')).toBeNull();
    rerender(<Avatar user={{ name: 'A', colorIndex: 0 }} size={16} online />);
    expect(container.querySelector('.lt-avatar-online')).toBeNull();
    rerender(<Avatar user={{ name: 'A', colorIndex: 0 }} size={40} editing idle decorative />);
    const el = container.querySelector('.lt-avatar')!;
    expect(el.hasAttribute('data-editing')).toBe(true);
    expect(el.hasAttribute('data-idle')).toBe(true);
    expect(el.getAttribute('aria-hidden')).toBe('true');
  });
});

const people = [1, 2, 3, 4, 5, 6].map(i => ({ id: i, name: `User ${i}`, colorIndex: (i % 8) as 0 }));

describe('AvatarStack', () => {
  it('computes visible slots: more than max shows max − 1 and "+N"', () => {
    expect(stackSlots(people, 5)).toMatchObject({ more: 2 });
    expect(stackSlots(people, 5).visible).toHaveLength(4);
    expect(stackSlots(people.slice(0, 5), 5)).toMatchObject({ more: 0 });
    expect(stackSlots(people, 3).visible).toHaveLength(2);
  });

  it('renders one labelled group, most recent on top, with "+N"', () => {
    const { container } = render(<AvatarStack users={people} size={24} max={5} label="User 1、User 2 等 6 人正在编辑" />);
    const stack = screen.getByRole('img', { name: 'User 1、User 2 等 6 人正在编辑' });
    expect(stack.dataset.size).toBe('24');
    const items = container.querySelectorAll<HTMLElement>('.lt-stack-item:not(.lt-stack-more)');
    expect(items).toHaveLength(4);
    expect(Number(items[0]!.style.zIndex)).toBeGreaterThan(Number(items[3]!.style.zIndex));
    expect(container.querySelector('.lt-stack-more')!.textContent).toBe('+2');
    expect(stack.lastElementChild!.classList.contains('lt-stack-more')).toBe(true);
  });

  it('puts "+N" first and later avatars on top in the last-on-top direction', () => {
    const { container } = render(<AvatarStack users={people} max={5} label="x" direction="last-on-top" />);
    const stack = container.querySelector('.lt-stack')!;
    expect(stack.firstElementChild!.classList.contains('lt-stack-more')).toBe(true);
    const items = container.querySelectorAll<HTMLElement>('.lt-stack-item:not(.lt-stack-more)');
    expect(Number(items[3]!.style.zIndex)).toBeGreaterThan(Number(items[0]!.style.zIndex));
  });

  it('makes avatars and "+N" clickable when handlers are given', () => {
    const onAvatar = vi.fn();
    const onMore = vi.fn();
    render(
      <AvatarStack users={people} max={3} label="在场" onAvatarClick={u => onAvatar(u.id)} onMoreClick={onMore} avatarTestId={u => `p-${u.id}`} />,
    );
    expect(screen.getByRole('group', { name: '在场' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('p-2'));
    expect(onAvatar).toHaveBeenCalledWith(2);
    fireEvent.click(screen.getByRole('button', { name: '另外 4 人' }));
    expect(onMore).toHaveBeenCalled();
  });
});
