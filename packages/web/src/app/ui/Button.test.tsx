import { fireEvent, render, screen } from '@testing-library/react';
import { Plus } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './Button.tsx';

describe('Button', () => {
  it('renders variant and size as data attributes, type=button by default', () => {
    render(<Button variant="primary" size="lg">登录</Button>);
    const b = screen.getByRole('button', { name: '登录' });
    expect(b.className).toBe('lt-btn');
    expect(b.dataset.variant).toBe('primary');
    expect(b.dataset.size).toBe('lg');
    expect(b.getAttribute('type')).toBe('button');
  });

  it('defaults to secondary md and forwards props and ref', () => {
    let ref: HTMLButtonElement | null = null;
    const onClick = vi.fn();
    render(<Button ref={el => void (ref = el)} onClick={onClick} data-testid="b" type="submit">保存</Button>);
    const b = screen.getByTestId('b');
    expect(ref).toBe(b);
    expect(b.dataset.variant).toBe('secondary');
    expect(b.dataset.size).toBe('md');
    expect(b.getAttribute('type')).toBe('submit');
    fireEvent.click(b);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('shows the icon, and a spinner in its place while loading', () => {
    const { rerender } = render(<Button icon={<Plus data-testid="icon" />}>新建</Button>);
    expect(screen.getByTestId('icon')).toBeTruthy();
    rerender(<Button icon={<Plus data-testid="icon" />} loading>新建</Button>);
    const b = screen.getByRole('button', { name: '新建' });
    expect(screen.queryByTestId('icon')).toBeNull();
    expect(b.querySelector('.lt-btn-icon .lt-spinner')).toBeTruthy();
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect((b as HTMLButtonElement).disabled).toBe(false);          // focus must not drop to <body>
  });

  it('turning loading on keeps focus and the accessible name, and swallows clicks and submits', () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((e: { preventDefault(): void }) => e.preventDefault());
    const { rerender } = render(
      <form onSubmit={onSubmit}>
        <Button type="submit" variant="primary" onClick={onClick}>确定</Button>
      </form>,
    );
    const b = screen.getByRole('button', { name: '确定' });
    b.focus();
    rerender(
      <form onSubmit={onSubmit}>
        <Button type="submit" variant="primary" onClick={onClick} loading>确定</Button>
      </form>,
    );
    expect(document.activeElement).toBe(b);
    expect(screen.getByRole('button', { name: '确定' })).toBe(b);
    fireEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(
      <form onSubmit={onSubmit}>
        <Button type="submit" variant="primary" onClick={onClick}>确定</Button>
      </form>,
    );
    fireEvent.click(b);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('covers the label with the spinner when there is no icon, keeping the label for width and name', () => {
    render(<Button loading>发送</Button>);
    const b = screen.getByRole('button', { name: '发送' });
    expect(b.querySelector('.lt-btn-cover .lt-spinner')).toBeTruthy();
    expect(b.querySelector('.lt-btn-label')!.hasAttribute('data-covered')).toBe(true);
    expect(b.querySelector('.lt-btn-label')!.getAttribute('aria-hidden')).toBeNull();
  });

  it('does not fire clicks when disabled', () => {
    const onClick = vi.fn();
    render(<Button disabled onClick={onClick}>删除</Button>);
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).not.toHaveBeenCalled();
  });
});
