import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog.tsx';
import { clearToasts, defaultDuration, dismissToast, toast, Toaster } from './Toast.tsx';

afterEach(() => {
  act(() => clearToasts());
  vi.useRealTimers();
});

/** The visible toasts, oldest first. */
const toasts = () => [...document.querySelectorAll<HTMLElement>('.lt-toast')];

describe('Toast', () => {
  it('shows a status toast with its icon and closes it with ✕', () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void toast({ message: '已复制邀请链接', kind: 'success' }));
    const [t] = toasts();
    expect(t!.textContent).toContain('已复制邀请链接');
    expect(t!.querySelector('.lt-toast-icon svg')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(t!.dataset.state).toBe('closing');
    act(() => vi.advanceTimersByTime(150));
    expect(toasts()).toEqual([]);
  });

  it('announces through live regions that are always there: status for plain, alert for errors', () => {
    render(<Toaster />);
    // Present before any toast: a live region inserted together with its text is often not announced.
    const status = screen.getByRole('status');
    const alert = screen.getByRole('alert');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(alert.getAttribute('aria-live')).toBe('assertive');
    expect(screen.getByRole('region', { name: '通知' })).toBeTruthy();
    act(() => {
      toast('已复制');
      toast({ message: '保存失败', kind: 'error' });
    });
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('已复制');
    expect(alert.textContent).toBe('保存失败');
    // The visible copy is hidden from screen readers, so nothing is read twice.
    for (const t of toasts()) expect(t.querySelector('.lt-toast-message')!.getAttribute('aria-hidden')).toBe('true');
  });

  it('uses the DESIGN durations: 4 s, 6 s with an action, errors until closed', () => {
    expect(defaultDuration('info', false)).toBe(4000);
    expect(defaultDuration('success', true)).toBe(6000);
    expect(defaultDuration('error', true)).toBeNull();
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => {
      toast('普通');
      toast({ message: '出错了', kind: 'error' });
    });
    expect(screen.getByRole('alert').textContent).toContain('出错了');
    act(() => vi.advanceTimersByTime(4000 + 150));
    expect(screen.queryByText('普通')).toBeNull();
    act(() => vi.advanceTimersByTime(60_000));
    expect(toasts().map(t => t.dataset.kind)).toEqual(['error']);
  });

  it('pauses while hovered', () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void toast('悬停'));
    const [t] = toasts();
    act(() => vi.advanceTimersByTime(3000));
    fireEvent.pointerEnter(t!);
    act(() => vi.advanceTimersByTime(10_000));
    expect(toasts()).toHaveLength(1);
    fireEvent.pointerLeave(t!);
    act(() => vi.advanceTimersByTime(1000 + 150));
    expect(toasts()).toEqual([]);
  });

  it('runs its action and dismisses itself', () => {
    const onClick = vi.fn();
    render(<Toaster />);
    act(() => void toast({ message: '张三 提到了你', action: { label: '查看', onClick }, icon: <span data-testid="avatar" /> }));
    expect(screen.getByTestId('avatar')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看' }));
    expect(onClick).toHaveBeenCalled();
    expect(toasts()[0]!.dataset.state).toBe('closing');
  });

  it('keeps at most three, newest last, and replaces by id', () => {
    render(<Toaster />);
    act(() => {
      for (const n of [1, 2, 3, 4]) toast(`第 ${n} 条`);
    });
    expect(toasts().map(t => t.textContent)).toEqual(['第 2 条', '第 3 条', '第 4 条'].map(s => expect.stringContaining(s)));
    act(() => {
      toast({ id: 'copy', message: '已复制' });
      toast({ id: 'copy', message: '已复制（2）' });
    });
    expect(toasts().filter(t => t.textContent!.includes('已复制'))).toHaveLength(1);
    act(() => dismissToast('nope'));
  });

  it('renders in document.body even when shown from inside a dialog', () => {
    render(
      <>
        <Toaster />
        <Dialog open onClose={() => {}} title="分享">
          <p>body</p>
        </Dialog>
      </>,
    );
    act(() => void toast('已复制邀请链接'));
    const toaster = document.querySelector('.lt-toaster')!;
    expect(toaster.parentElement).toBe(document.body);
    expect(toaster.closest('.lt-dialog-root')).toBeNull();
  });
});
