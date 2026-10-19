import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNet } from '../stores/net.ts';
import { ConnectionIndicator, connectionLabel } from './ConnectionIndicator.tsx';

afterEach(() => {
  vi.useRealTimers();
  act(() => useNet.getState().reset());
});

const lit = (el: HTMLElement) => [...el.querySelectorAll('.lt-netq-bar')].map(b => b.hasAttribute('data-lit'));

describe('ConnectionIndicator', () => {
  it('labels the quality with the round trip', () => {
    expect(connectionLabel('good', 41.6)).toBe('延迟 42 ms · 良好');
    expect(connectionLabel('fair', 180)).toBe('延迟 180 ms · 一般');
    expect(connectionLabel('poor', 900)).toBe('延迟 900 ms · 较差');
    expect(connectionLabel('good', null)).toBe('正在测量延迟 · 良好');
    expect(connectionLabel('offline', 42)).toBe('离线');
  });

  it('lights three, two, one or no bars and follows the store', () => {
    render(<ConnectionIndicator />);
    const el = screen.getByRole('img');
    act(() => useNet.getState().recordRtt(42));
    expect(el.getAttribute('aria-label')).toBe('延迟 42 ms · 良好');
    expect(el.dataset.quality).toBe('good');
    expect(lit(el)).toEqual([true, true, true]);

    act(() => {
      for (let i = 0; i < 3; i++) useNet.getState().recordRtt(180);
    });
    expect(el.dataset.quality).toBe('fair');
    expect(lit(el)).toEqual([true, true, false]);

    act(() => {
      useNet.getState().recordTimeout();
      useNet.getState().recordTimeout();
    });
    expect(el.dataset.quality).toBe('poor');
    expect(lit(el)).toEqual([true, false, false]);

    act(() => useNet.getState().setOnline(false));
    expect(screen.getByRole('img', { name: '离线' }).dataset.quality).toBe('offline');
    expect(lit(el)).toEqual([false, false, false]);
  });

  it('shows the label as a tooltip on hover', () => {
    vi.useFakeTimers();
    act(() => useNet.getState().recordRtt(42));
    render(<ConnectionIndicator />);
    fireEvent.pointerEnter(screen.getByRole('img'), { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole('tooltip').textContent).toBe('延迟 42 ms · 良好');
    // The tooltip repeats the accessible name, so it does not describe the trigger a second time.
    expect(screen.getByRole('img').hasAttribute('aria-describedby')).toBe(false);
  });
});
