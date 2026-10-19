import { act, fireEvent, render, screen } from '@testing-library/react';
import { History } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { Badge } from './Badge.tsx';
import { IconButton } from './IconButton.tsx';

describe('IconButton', () => {
  it('icon only: the label is the accessible name and the tooltip', async () => {
    render(<IconButton label="历史" icon={<History />} size="sm" shortcut="Mod+H" />);
    const b = screen.getByRole('button', { name: '历史' });
    expect(b.dataset.size).toBe('sm');
    expect(b.hasAttribute('aria-describedby')).toBe(false);
    fireEvent.pointerEnter(b, { pointerType: 'mouse' });
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toContain('历史');
    expect(tip.querySelectorAll('kbd')).toHaveLength(2);
    // The tooltip repeats the name, so it is not wired as a description.
    expect(b.hasAttribute('aria-describedby')).toBe(false);
  });

  it('icon + text: visible text names it and no tooltip by default', () => {
    render(<IconButton label="跟随" icon={<History />}>跟随</IconButton>);
    const b = screen.getByRole('button', { name: '跟随' });
    expect(b.hasAttribute('aria-label')).toBe(false);
    expect(b.hasAttribute('data-text')).toBe(true);
  });

  it('toggle, menu, badge, round and sizes', () => {
    render(
      <>
        <IconButton label="讨论" icon={<History />} pressed size="md" round badge={<Badge count={3} />} />
        <IconButton label="布局" icon={<History />} menu size="xs" />
      </>,
    );
    const toggle = screen.getByRole('button', { name: '讨论' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.dataset.size).toBe('md');
    expect(toggle.hasAttribute('data-round')).toBe(true);
    expect(toggle.querySelector('.lt-iconbtn-badge .lt-badge')!.textContent).toBe('3');
    const menu = screen.getByRole('button', { name: '布局' });
    expect(menu.getAttribute('aria-haspopup')).toBe('menu');
    expect(menu.querySelector('.lt-iconbtn-caret')).toBeTruthy();
    expect(menu.dataset.size).toBe('xs');
  });

  it('loading swaps the icon for a spinner and blocks clicks', () => {
    const onClick = vi.fn();
    render(<IconButton label="编译" icon={<History data-testid="i" />} loading onClick={onClick} />);
    const b = screen.getByRole('button', { name: '编译' });
    expect(screen.queryByTestId('i')).toBeNull();
    expect(b.querySelector('.lt-spinner')).toBeTruthy();
    act(() => {
      fireEvent.click(b);
    });
    expect(onClick).not.toHaveBeenCalled();
    expect((b as HTMLButtonElement).disabled).toBe(false);          // stays focusable and named
    expect(b.getAttribute('aria-disabled')).toBe('true');
  });
});
