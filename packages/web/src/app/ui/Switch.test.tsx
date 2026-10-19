import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Switch } from './Switch.tsx';

describe('Switch', () => {
  it('is a switch that reports the next state', () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} aria-label="自动编译" />);
    const s = screen.getByRole('switch', { name: '自动编译' });
    expect(s.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(s);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('can be disabled', () => {
    const onChange = vi.fn();
    render(<Switch checked onChange={onChange} disabled aria-label="x" />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });
});
