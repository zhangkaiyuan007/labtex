import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearToasts, Toaster } from '../ui/Toast.tsx';
import {
  installPreloadRecovery,
  isUpdateMessage,
  PRELOAD_RELOAD_KEY,
  shouldRegisterServiceWorker,
  shouldReloadAfterPreloadError,
  showUpdateAvailable,
} from './client.ts';

afterEach(() => act(() => clearToasts()));

describe('service worker registration', () => {
  it('registers only in production builds on secure contexts with support', () => {
    expect(shouldRegisterServiceWorker({ prod: true, secureContext: true, supported: true })).toBe(true);
    expect(shouldRegisterServiceWorker({ prod: false, secureContext: true, supported: true })).toBe(false);
    expect(shouldRegisterServiceWorker({ prod: true, secureContext: false, supported: true })).toBe(false);
    expect(shouldRegisterServiceWorker({ prod: true, secureContext: true, supported: false })).toBe(false);
  });

  it('recognises the update notice of the worker', () => {
    expect(isUpdateMessage({ type: 'update-available', version: 'abc' })).toBe(true);
    expect(isUpdateMessage({ type: 'other' })).toBe(false);
    expect(isUpdateMessage(null)).toBe(false);
    expect(isUpdateMessage('update-available')).toBe(false);
  });

  it('shows one "新版本可用 · 刷新" toast that reloads', () => {
    render(<Toaster />);
    const reload = vi.fn();
    act(() => {
      showUpdateAvailable(reload);
      showUpdateAvailable(reload);
    });
    expect(screen.getAllByText('新版本可用')).toHaveLength(2);          // the toast and its live-region copy
    const buttons = screen.getAllByRole('button', { name: '刷新' });
    expect(buttons).toHaveLength(1);
    act(() => buttons[0]!.click());
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('preload error recovery', () => {
  function memoryStorage() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  }
  const preloadError = () => new Event('vite:preloadError', { cancelable: true });

  it('allows one reload per minute', () => {
    expect(shouldReloadAfterPreloadError(null, 1000)).toBe(true);
    expect(shouldReloadAfterPreloadError(1000, 60_999)).toBe(false);
    expect(shouldReloadAfterPreloadError(1000, 61_000)).toBe(true);
  });

  it('keeps the page usable offline without consuming the next online reload', () => {
    const target = new EventTarget();
    const storage = memoryStorage();
    const reload = vi.fn();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const off = installPreloadRecovery({ target, storage, reload });
    try {
      const offlineError = preloadError();
      target.dispatchEvent(offlineError);
      expect(offlineError.defaultPrevented).toBe(false);
      expect(reload).not.toHaveBeenCalled();
      expect(storage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();

      online.mockReturnValue(true);
      target.dispatchEvent(preloadError());
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      online.mockRestore();
      off();
    }
  });

  it('reloads once on a failed chunk and leaves a repeated failure to the error boundary', () => {
    const target = new EventTarget();
    const storage = memoryStorage();
    const reload = vi.fn();
    let t = 10_000;
    const off = installPreloadRecovery({ target, storage, reload, now: () => t });

    const first = preloadError();
    target.dispatchEvent(first);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(first.defaultPrevented).toBe(true);
    expect(storage.m.get(PRELOAD_RELOAD_KEY)).toBe('10000');

    // After the reload (same tab session) the chunk fails again: no loop.
    t += 5000;
    const second = preloadError();
    target.dispatchEvent(second);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);

    // A later deploy, much later: reload again.
    t += 120_000;
    target.dispatchEvent(preloadError());
    expect(reload).toHaveBeenCalledTimes(2);
    off();
    target.dispatchEvent(preloadError());
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload without session storage', () => {
    const target = new EventTarget();
    const reload = vi.fn();
    installPreloadRecovery({ target, storage: null, reload });
    target.dispatchEvent(preloadError());
    expect(reload).not.toHaveBeenCalled();
  });
});
