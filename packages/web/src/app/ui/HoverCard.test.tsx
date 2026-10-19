import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HoverCard } from './HoverCard.tsx';

afterEach(() => vi.useRealTimers());

function Item({ disabled = false, onClick = () => {} }: { disabled?: boolean; onClick?: () => void }) {
  return (
    <HoverCard label="主稿 v3" disabled={disabled} content={<button>跟随</button>}>
      <a href="#p" onClick={onClick}>主稿 v3</a>
    </HoverCard>
  );
}

describe('HoverCard', () => {
  it('opens 100 ms after hover and closes 500 ms after leaving', () => {
    vi.useFakeTimers();
    render(<Item />);
    const link = screen.getByRole('link');
    fireEvent.pointerEnter(link, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(99));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    const card = screen.getByRole('dialog', { name: '主稿 v3' });
    expect(card.dataset.side).toBe('right');
    expect(card.style.minWidth).toBe('240px');
    expect(card.style.maxWidth).toBe('300px');
    fireEvent.pointerLeave(link, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(300));
    fireEvent.pointerEnter(card, { pointerType: 'mouse' });   // moving onto the card keeps it open
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.pointerLeave(card, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(500));
    act(() => vi.advanceTimersByTime(150));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('→ opens it with focus inside; Escape closes and refocuses the trigger', () => {
    render(<Item />);
    const link = screen.getByRole('link');
    link.focus();
    fireEvent.keyDown(link, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '跟随' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(link);
  });

  it('opens on a 500 ms long press and swallows the click that ends it', () => {
    vi.useFakeTimers();
    const onClick = vi.fn();
    render(<Item onClick={onClick} />);
    const link = screen.getByRole('link');
    fireEvent.pointerDown(link, { pointerType: 'touch' });
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(link);
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('has no card when disabled', () => {
    vi.useFakeTimers();
    render(<Item disabled />);
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
