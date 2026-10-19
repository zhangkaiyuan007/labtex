import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RoleBadge } from './RoleBadge.tsx';

describe('RoleBadge', () => {
  it('labels each project role with its icon', () => {
    const { container, rerender } = render(<RoleBadge role="editor" />);
    expect(container.textContent).toBe('编辑者');
    expect(container.querySelector('svg.lt-role-icon')).toBeTruthy();
    rerender(<RoleBadge role="owner" size="lg" />);
    expect(container.textContent).toBe('所有者');
    expect(container.querySelector('.lt-role')!.getAttribute('data-size')).toBe('lg');
    rerender(<RoleBadge role="commenter" />);
    expect(container.textContent).toBe('评论者');
    rerender(<RoleBadge role="viewer" />);
    expect(container.textContent).toBe('查看者');
  });

  it('shows no label for viewers in chat', () => {
    const { container } = render(<RoleBadge role="viewer" context="chat" />);
    expect(container.innerHTML).toBe('');
  });
});
