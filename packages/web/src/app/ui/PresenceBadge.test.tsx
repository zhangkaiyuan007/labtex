import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSessionForTests, useSession } from '../stores/session.ts';
import { me, publicSettings } from '../testing/fixtures.ts';
import { PresenceBadge, presenceLine, type PresencePerson } from './PresenceBadge.tsx';

const NOW = 1_000_000;
const person = (userId: number, name: string, mode: PresencePerson['mode'] = 'editing', ago = 12_000): PresencePerson => ({
  userId, name, colorIndex: (userId % 8) as 0, mode, lastInputAt: NOW - ago,
});

afterEach(() => resetSessionForTests());

describe('PresenceBadge', () => {
  it('writes one tooltip line per person', () => {
    expect(presenceLine(person(1, '张三', 'editing', 12_000), NOW)).toBe('张三 · 正在编辑（12 秒前）');
    expect(presenceLine(person(2, '李四', 'viewing', 180_000), NOW)).toBe('李四 · 光标在这里（3 分钟没动）');
  });

  it('leaves out the signed-in user and shows up to three people', () => {
    useSession.getState().setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
    render(<PresenceBadge people={[person(1, 'Alice'), person(2, '张三'), person(3, '李四')]} now={() => NOW} />);
    const group = screen.getByRole('group', { name: '张三、李四 在这里' });
    expect(group.querySelectorAll('.lt-presence-item')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '跟随 Alice' })).toBeNull();
  });

  it('shows two avatars and "+N" for more than three; clicks follow or list everyone', () => {
    const onFollow = vi.fn();
    const onShowAll = vi.fn();
    render(
      <PresenceBadge
        selfId={null}
        people={[person(2, 'B'), person(3, 'C'), person(4, 'D'), person(5, 'E')]}
        followingId={3}
        onFollow={onFollow}
        onShowAll={onShowAll}
        avatarTestId={id => `fa-${id}`}
        now={() => NOW}
      />,
    );
    expect(screen.getAllByRole('button', { name: /^跟随/ })).toHaveLength(2);
    expect(screen.getByTestId('fa-3').hasAttribute('data-following')).toBe(true);
    fireEvent.click(screen.getByTestId('fa-2'));
    expect(onFollow).toHaveBeenCalledWith(2);
    fireEvent.click(screen.getByRole('button', { name: '另外 2 人' }));
    expect(onShowAll).toHaveBeenCalled();
  });

  it('renders the dots variant, the error pill and the main-file dot', () => {
    const { container } = render(
      <PresenceBadge selfId={null} variant="dots" people={[person(2, 'B'), person(3, 'C')]} errorCount={3} isMain now={() => NOW} />,
    );
    const dots = container.querySelectorAll<HTMLElement>('.lt-presence-dot');
    expect(dots).toHaveLength(2);
    expect(dots[0]!.dataset.ucolor).toBe('2');
    expect(screen.getByRole('img', { name: '3 个编译错误' }).textContent).toBe('3');
    expect(screen.getByRole('img', { name: '主文件' })).toBeTruthy();
  });

  it('keeps a person who left for the fade-out, then removes them', async () => {
    const { container, rerender } = render(<PresenceBadge selfId={null} people={[person(2, 'B'), person(3, 'C')]} now={() => NOW} />);
    rerender(<PresenceBadge selfId={null} people={[person(2, 'B')]} now={() => NOW} />);
    expect(container.querySelectorAll('[data-leaving]')).toHaveLength(1);
    await vi.waitFor(() => expect(container.querySelectorAll('[data-leaving]')).toHaveLength(0));
    expect(container.querySelectorAll('.lt-presence-item')).toHaveLength(1);
  });

  it('renders nothing for an empty row without markers', () => {
    const { container } = render(<PresenceBadge selfId={null} people={[]} />);
    expect(container.querySelector('.lt-presence')!.children).toHaveLength(0);
  });

  it('keyboard focus on an avatar opens the status tooltip', () => {
    vi.useFakeTimers();
    try {
      render(<PresenceBadge selfId={null} people={[person(2, '张三'), person(3, '李四', 'viewing', 180_000)]} now={() => NOW} />);
      const follow = screen.getByRole('button', { name: '跟随 张三' });
      act(() => follow.focus());
      act(() => vi.advanceTimersByTime(400));
      expect(screen.getByRole('tooltip').textContent).toBe('张三 · 正在编辑（12 秒前）\n李四 · 光标在这里（3 分钟没动）');
    } finally {
      vi.useRealTimers();
    }
  });
});
