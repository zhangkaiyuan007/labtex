import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Spinner } from './Spinner.tsx';

describe('Spinner', () => {
  it('announces itself as a status with a label', () => {
    render(<Spinner size={20} label="正在编译" />);
    const s = screen.getByRole('status', { name: '正在编译' });
    expect(s.dataset.size).toBe('20');
    expect(s.className).toContain('lt-spinner');
  });

  it('is hidden from assistive technology when decorative', () => {
    const { container } = render(<Spinner decorative />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });
});
