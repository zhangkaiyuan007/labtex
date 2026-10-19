import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Input } from './Input.tsx';

describe('Input', () => {
  it('renders a text field in the box, forwarding props and ref to the input', () => {
    let ref: HTMLInputElement | null = null;
    const onChange = vi.fn();
    render(<Input ref={el => void (ref = el)} placeholder="用户名" size="lg" onChange={onChange} data-testid="f" />);
    const input = screen.getByPlaceholderText('用户名');
    expect(ref).toBe(input);
    expect(input).toBe(screen.getByTestId('f'));
    expect(input.parentElement!.className).toBe('lt-input');
    expect(input.parentElement!.dataset.size).toBe('lg');
    fireEvent.change(input, { target: { value: 'alice' } });
    expect(onChange).toHaveBeenCalled();
  });

  it('marks invalid and disabled states', () => {
    render(<Input invalid disabled aria-label="密码" />);
    const input = screen.getByLabelText('密码');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.parentElement!.hasAttribute('data-invalid')).toBe(true);
    expect(input.parentElement!.hasAttribute('data-disabled')).toBe(true);
  });

  it('renders leading and trailing slots inside the box', () => {
    render(<Input aria-label="搜索" leading={<span>🔍</span>} trailing={<button>显示</button>} />);
    const box = screen.getByLabelText('搜索').parentElement!;
    expect(box.querySelectorAll('.lt-input-slot')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '显示' })).toBeTruthy();
  });
});
