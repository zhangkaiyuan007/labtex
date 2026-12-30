// The page side of the app-shell Service Worker (src/sw.ts) and of stale build files:
//
// - registerServiceWorker(): production builds on secure contexts only (localhost counts as secure; plain
//   http on a LAN address does not, and browsers refuse workers there anyway). Checks for a new build every
//   hour while the page is open, on top of the browser's own check on navigations.
// - The worker's 'update-available' → a toast "新版本可用" with [刷新] that stays until used or closed.
// - installPreloadRecovery(): a lazy chunk of an older build that is gone from the server (and from the
//   worker's retained caches) fails to load; Vite reports it as `vite:preloadError`. The page then reloads
//   once to pick up the current build; if the same thing happens again within a minute, the error is left to
//   the ErrorBoundary ("重新加载") instead of looping.
//
// Only types are shared with app/sw/routing.ts: a runtime import would make the bundler split a chunk out of
// the worker's code.

import { toast } from '../ui/Toast.tsx';
import type { SwMessage } from './routing.ts';

export const SW_URL = '/sw.js';
const UPDATE_CHECK_MS = 60 * 60_000;
const UPDATE_TOAST_ID = 'sw-update-available';

export function shouldRegisterServiceWorker(env: { prod: boolean; secureContext: boolean; supported: boolean }): boolean {
  return env.prod && env.secureContext && env.supported;
}

export function isUpdateMessage(data: unknown): data is Extract<SwMessage, { type: 'update-available' }> {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'update-available';
}

/** "新版本可用 · 刷新" (one at a time; a second notice replaces the first). */
export function showUpdateAvailable(reload: () => void = () => location.reload()): void {
  toast({ id: UPDATE_TOAST_ID, message: '新版本可用', action: { label: '刷新', onClick: reload }, duration: null });
}

/** Registers /sw.js and listens for its update notices. Returns a function that stops listening. */
export function registerServiceWorker(): () => void {
  if (
    !shouldRegisterServiceWorker({
      prod: import.meta.env.PROD,
      secureContext: typeof window !== 'undefined' && window.isSecureContext,
      supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    })
  ) {
    return () => {};
  }
  const container = navigator.serviceWorker;
  const onMessage = (e: MessageEvent) => {
    if (isUpdateMessage(e.data)) showUpdateAvailable();
  };
  container.addEventListener('message', onMessage);

  let timer: ReturnType<typeof setInterval> | null = null;
  const register = () => {
    container
      .register(SW_URL, { scope: '/' })
      .then(reg => {
        timer = setInterval(() => void reg.update().catch(() => {}), UPDATE_CHECK_MS);
      })
      .catch(err => console.warn('[sw] registration failed', err));
  };
  // After the load event, so installing (which downloads the whole precache) never competes with the page.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });

  return () => {
    container.removeEventListener('message', onMessage);
    window.removeEventListener('load', register);
    if (timer !== null) clearInterval(timer);
  };
}

export const PRELOAD_RELOAD_KEY = 'lt.preloadReloadAt';
const PRELOAD_RELOAD_WINDOW_MS = 60_000;

/** Whether a failed chunk load should reload the page, given when the last such reload happened. */
export function shouldReloadAfterPreloadError(lastReloadAt: number | null, now: number): boolean {
  return lastReloadAt === null || !(now - lastReloadAt < PRELOAD_RELOAD_WINDOW_MS);
}

export interface PreloadRecoveryOptions {
  target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  reload?: () => void;
  now?: () => number;
}

/** Reloads once for a failed lazy chunk while online. Returns the function that uninstalls it. */
export function installPreloadRecovery(opts: PreloadRecoveryOptions = {}): () => void {
  const target = opts.target ?? window;
  const reload = opts.reload ?? (() => location.reload());
  const now = opts.now ?? Date.now;
  const storage = opts.storage === undefined ? safeSessionStorage() : opts.storage;

  const onError = (e: Event) => {
    // An optional chunk (e.g. the deferred CJK stylesheet) can fail just as connectivity drops.
    // Let its caller handle the failure. Reloading can replace a working page with a browser error.
    if (navigator.onLine === false) return;
    let last: number | null = null;
    try {
      const raw = storage?.getItem(PRELOAD_RELOAD_KEY);
      last = raw ? Number(raw) : null;
    } catch {
      // unreadable: treat as never
    }
    // Without storage there is no way to tell a loop from a first failure: leave it to the ErrorBoundary.
    if (!storage || !shouldReloadAfterPreloadError(Number.isFinite(last) ? last : null, now())) return;
    try {
      storage.setItem(PRELOAD_RELOAD_KEY, String(now()));
    } catch {
      return;
    }
    e.preventDefault();      // Vite then does not rethrow; the reload replaces the page anyway
    reload();
  };
  target.addEventListener('vite:preloadError', onError);
  return () => target.removeEventListener('vite:preloadError', onError);
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}
