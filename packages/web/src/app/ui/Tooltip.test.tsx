import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatShortcut } from './shortcut.ts';
import { Tooltip } from './Tooltip.tsx';

afterEach(() => vi.useRealTimers());

describe('Tooltip', () => {
  it('opens after the delay on hover, describes the trigger, closes shortly after leave', async () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="编译" shortcut="Mod+Enter">
        <button>go</button>
      </Tooltip>,
    );
    const b = screen.getByRole('button');
    fireEvent.pointerEnter(b, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(399));
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe(`编译${formatShortcut('Mod+Enter').join('')}`);
    expect(b.getAttribute('aria-describedby')).toBe(tip.id);
    fireEvent.pointerLeave(b, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(99));
    expect(tip.dataset.state).toBe('open');                      // grace period: the pointer may be on its way
    act(() => vi.advanceTimersByTime(1));
    expect(tip.dataset.state).toBe('closing');
    act(() => vi.advanceTimersByTime(150));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('stays open while the pointer is on the tooltip itself (hoverable)', () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="很长的说明">
        <button>go</button>
      </Tooltip>,
    );
    const b = screen.getByRole('button');
    fireEvent.pointerEnter(b, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(400));
    const tip = screen.getByRole('tooltip');
    fireEvent.pointerLeave(b, { pointerType: 'mouse' });
    fireEvent.pointerEnter(tip, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(1000));
    expect(tip.dataset.state).toBe('open');
    fireEvent.pointerLeave(tip, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(100));
    expect(tip.dataset.state).toBe('closing');
  });

  it('opens the next tooltip at once within the warm window', () => {
    vi.useFakeTimers();
    render(
      <>
        <Tooltip content="一">
          <button>1</button>
        </Tooltip>
        <Tooltip content="二">
          <button>2</button>
        </Tooltip>
      </>,
    );
    const [a, b] = screen.getAllByRole('button');
    fireEvent.pointerEnter(a!, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerLeave(a!, { pointerType: 'mouse' });
    fireEvent.pointerEnter(b!, { pointerType: 'mouse' });
    expect(screen.getAllByRole('tooltip').some(t => t.textContent === '二')).toBe(true);
  });

  it('ignores touch, closes on Escape and on press, and respects disabled', () => {
    vi.useFakeTimers();
    const onClick = vi.fn();
    const { rerender } = render(
      <Tooltip content="提示">
        <button onClick={onClick}>x</button>
      </Tooltip>,
    );
    const b = screen.getByRole('button');
    fireEvent.pointerEnter(b, { pointerType: 'touch' });
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(b, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(150));
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(b);
    expect(onClick).toHaveBeenCalled();         // the child's own handlers still run
    rerender(
      <Tooltip content="提示" disabled>
        <button onClick={onClick}>x</button>
      </Tooltip>,
    );
    fireEvent.pointerEnter(b, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('formats shortcuts per platform', () => {
    expect(formatShortcut('Shift+Mod+Enter', false)).toEqual(['Shift', 'Ctrl', 'Enter']);
    expect(formatShortcut('Shift+Mod+Enter', true)).toEqual(['⇧', '⌘', '↩']);
    expect(formatShortcut('Ctrl+.', false)).toEqual(['Ctrl', '.']);
    expect(formatShortcut('Mod++', false)).toEqual(['Ctrl', '+']);
    expect(formatShortcut('Mod+k', false)).toEqual(['Ctrl', 'K']);
  });
});
