import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryLocation } from 'wouter/memory-location';
import { Router } from 'wouter';
import { NOTIFY_PROMPT_KEY, resetNotifyForTests, useNotifyStore } from '../notify.ts';
import { T } from '../testids.ts';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { NotFound } from './NotFound.tsx';
import { NotifyPromptBanner } from './NotifyPromptBanner.tsx';
import { PageFallback } from './PageFallback.tsx';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
}

beforeEach(() => {
  resetNotifyForTests();
  localStorage.clear();
  vi.stubGlobal('Notification', FakeNotification);
});
afterEach(() => vi.unstubAllGlobals());

describe('NotifyPromptBanner', () => {
  it('appears only when asked for and offers the three choices of DESIGN §2.2', () => {
    const { container } = render(<NotifyPromptBanner />);
    expect(container.innerHTML).toBe('');
    act(() => useNotifyStore.setState({ promptVisible: true }));
    const bar = screen.getByTestId(T.notifyPrompt);
    expect(bar.textContent).toContain('有人 @ 了你。开启桌面通知，不开着这个标签页也能收到。');
    expect(screen.getByRole('button', { name: '开启' }).dataset.variant).toBe('primary');
    expect(screen.getByRole('button', { name: '不再提示' }).dataset.variant).toBe('ghost');
    fireEvent.click(screen.getByRole('button', { name: '开启' }));
    expect(FakeNotification.requestPermission).toHaveBeenCalled();
    expect(screen.queryByTestId(T.notifyPrompt)).toBeNull();
  });

  it('[不再提示] remembers the choice; ✕ just hides', () => {
    render(<NotifyPromptBanner />);
    act(() => useNotifyStore.setState({ promptVisible: true }));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId(T.notifyPrompt)).toBeNull();
    expect(localStorage.getItem(NOTIFY_PROMPT_KEY)).toBeNull();
    act(() => useNotifyStore.setState({ promptVisible: true }));
    fireEvent.click(screen.getByRole('button', { name: '不再提示' }));
    expect(localStorage.getItem(NOTIFY_PROMPT_KEY)).toBe('never');
  });
});

describe('NotFound', () => {
  it('links back home and sets the title', () => {
    const loc = memoryLocation({ path: '/x' });
    render(
      <Router hook={loc.hook}>
        <NotFound />
      </Router>,
    );
    expect(screen.getByRole('heading', { name: '找不到这个页面' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '回到首页' }).getAttribute('href')).toBe('/');
    expect(document.title).toBe('找不到页面 · labtex');
  });
});

describe('ErrorBoundary and fallback', () => {
  it('shows the error with a reload button instead of a blank page', () => {
    function Broken(): never {
      throw new Error('chunk failed');
    }
    const err = console.error;
    console.error = () => {};
    try {
      render(
        <ErrorBoundary>
          <Broken />
        </ErrorBoundary>,
      );
    } finally {
      console.error = err;
    }
    expect(screen.getByRole('alert').textContent).toContain('chunk failed');
    expect(screen.getByRole('button', { name: '重新加载' })).toBeTruthy();
  });

  it('PageFallback shows a labelled spinner, inline or full page', () => {
    const { container, rerender } = render(<PageFallback />);
    expect(screen.getByRole('status', { name: '正在加载页面' })).toBeTruthy();
    expect(container.firstElementChild!.className).toBe('lt-page-center');
    rerender(<PageFallback inline />);
    expect(container.firstElementChild!.className).toBe('lt-fill-center');
  });
});
