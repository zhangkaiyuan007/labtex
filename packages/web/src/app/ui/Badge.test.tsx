import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Badge, formatCount } from './Badge.tsx';

describe('Badge', () => {
  it('shows counts, 99+ above 99, nothing for zero', () => {
    const { container, rerender } = render(<Badge count={5} />);
    expect(container.textContent).toBe('5');
    rerender(<Badge count={120} variant="muted" />);
    expect(container.textContent).toBe('99+');
    expect(container.querySelector('.lt-badge')!.getAttribute('data-variant')).toBe('muted');
    rerender(<Badge count={0} />);
    expect(container.innerHTML).toBe('');
    rerender(<Badge count={null} />);
    expect(container.innerHTML).toBe('');
    expect(formatCount(99)).toBe('99');
    expect(formatCount(100)).toBe('99+');
  });

  it('mention shows "@", error uses its variant, label names it', () => {
    const { container, rerender } = render(<Badge variant="mention" />);
    expect(container.textContent).toBe('@');
    rerender(<Badge variant="error" count={3} label="3 个错误" />);
    expect(screen.getByRole('img', { name: '3 个错误' }).getAttribute('data-variant')).toBe('error');
  });
});
