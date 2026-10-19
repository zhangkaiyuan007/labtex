// Lazily loaded components that render at once when their module is already here (ARCH §8.1; the final
// review's "every warm load shows the page spinner for 300 ms").
//
// React.lazy suspends on its first render even when the import() resolved long ago (it only learns the
// result in a `then` callback), so the nearest Suspense boundary commits its fallback, and React 19 then
// holds the content back until FALLBACK_THROTTLE_MS (300 ms) after that fallback appeared. On a warm load,
// with the chunk in the SW cache and the data restored from IndexedDB, that throttle was most of the time
// to an editable editor.
//
// readyLazy() keeps the loaded component per loader instead. Once it is there, the element renders it
// synchronously. Before that it renders `fallback` as ordinary content and re-renders when the module
// arrives: nothing suspends, so no fallback is committed and nothing is throttled. preload() starts the
// import early (preloadRoute in router.tsx, idle prefetch); a failed import is forgotten so the next
// attempt imports again, and the failure is thrown from render for the nearest error boundary.

import { createElement, useEffect, useReducer, useState, type ComponentType, type ReactNode } from 'react';

export interface ReadyLazy<P> {
  (props: P): ReactNode;
  /** Starts loading (idempotent); resolves when the component is ready, rejects when the import failed. */
  preload(): Promise<void>;
  /** The component once loaded, else null. */
  readonly loaded: ComponentType<P> | null;
}

export interface ReadyLazyOptions<P> {
  /** Rendered while the module loads (default nothing). */
  fallback?: ReactNode;
  /**
   * Reads the component synchronously when its module was loaded some other way (another page of the same
   * feature, a prefetch), so it renders on the first frame without preload() having been called for it.
   */
  peek?: () => ComponentType<P> | null;
}

export function readyLazy<P extends object>(load: () => Promise<ComponentType<P>>, opts: ReadyLazyOptions<P> = {}): ReadyLazy<P> {
  const { fallback = null, peek } = opts;
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const start = (): Promise<ComponentType<P>> =>
    (pending ??= load().then(
      c => (loaded = c),
      err => {
        pending = null;
        throw err;
      },
    ));

  function Ready(props: P): ReactNode {
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    const comp = (loaded ??= peek?.() ?? null);
    useEffect(() => {
      if (comp) return;
      let alive = true;
      start().then(
        () => alive && rerender(),
        (error: unknown) => alive && setFailure({ error }),
      );
      return () => {
        alive = false;
      };
    }, [comp]);
    if (failure) throw failure.error;
    return comp ? createElement(comp, props) : fallback;
  }

  // (defineProperty, not Object.assign: assign would copy the getter's current value.)
  Object.defineProperty(Ready, 'loaded', { get: () => (loaded ??= peek?.() ?? null) });
  return Object.assign(Ready, { preload: () => start().then(() => undefined) }) as ReadyLazy<P>;
}

/** Waits for `p` at most `ms` (never rejects): a preload worth waiting for briefly, not at any cost. */
export function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then(() => undefined, () => undefined),
    new Promise<void>(resolve => (timer = setTimeout(resolve, ms))),
  ]).finally(() => clearTimeout(timer));
}
