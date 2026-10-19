import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Skeleton } from './Skeleton.tsx';

describe('Skeleton', () => {
  it('renders the requested number of lines, the last one shorter', () => {
    const { container } = render(<Skeleton lines={3} />);
    const lines = container.querySelectorAll('.lt-skeleton-line');
    expect(lines).toHaveLength(3);
    expect(lines[2]!.hasAttribute('data-last')).toBe(true);
    expect(lines[0]!.hasAttribute('data-last')).toBe(false);
    expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
  });

  it('renders a single block for avatars and tiles', () => {
    const { container } = render(<Skeleton width={32} circle />);
    const block = container.querySelector<HTMLElement>('.lt-skeleton-block')!;
    expect(block.style.width).toBe('32px');
    expect(block.style.height).toBe('32px');
    expect(block.hasAttribute('data-circle')).toBe(true);
  });
});
