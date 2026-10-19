// readyLazy (app/lazy.ts): a lazily loaded component that never suspends. Before its module is here it renders
// the fallback as ordinary content; once loaded (or peeked) it renders synchronously; a failed import goes to
// the error boundary and is tried again on the next mount.

import { act, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { describe, expect, it } from 'vitest';
import { ErrorBoundary } from './layout/ErrorBoundary.tsx';
import { readyLazy, within } from './lazy.ts';

const Hello = ({ name }: { name: string }) => <p data-testid="hello">hi {name}</p>;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('readyLazy', () => {
  it('shows the fallback without suspending, then the component', async () => {
    const d = deferred<typeof Hello>();
    const Lazy = readyLazy(() => d.promise, { fallback: <i data-testid="wait" /> });
    render(<Suspense fallback={<b data-testid="suspended" />}><Lazy name="a" /></Suspense>);
    expect(screen.getByTestId('wait')).toBeTruthy();
    expect(screen.queryByTestId('suspended')).toBeNull();
    await act(async () => d.resolve(Hello));
    expect(screen.getByTestId('hello').textContent).toBe('hi a');
    expect(Lazy.loaded).toBe(Hello);
  });

  it('renders synchronously once preloaded, or when peek() finds the module', async () => {
    const Lazy = readyLazy(async () => Hello);
    await Lazy.preload();
    render(<Lazy name="b" />);
    expect(screen.getByTestId('hello').textContent).toBe('hi b');

    let calls = 0;
    const Peeked = readyLazy(async () => {
      calls++;
      return Hello;
    }, { peek: () => Hello });
    render(<Peeked name="c" />);
    expect(screen.getAllByTestId('hello').map(e => e.textContent)).toContain('hi c');
    expect(calls).toBe(0);
  });

  it('a failed import reaches the error boundary, and the next mount imports again', async () => {
    let attempt = 0;
    const Lazy = readyLazy(async () => {
      attempt++;
      if (attempt === 1) throw new Error('chunk missing');
      return Hello;
    });
    const first = render(<ErrorBoundary fallback={<p data-testid="broken" />}><Lazy name="d" /></ErrorBoundary>);
    expect(await screen.findByTestId('broken')).toBeTruthy();
    first.unmount();
    render(<Lazy name="e" />);
    expect((await screen.findByTestId('hello')).textContent).toBe('hi e');
    expect(attempt).toBe(2);
  });
});

describe('within', () => {
  it('resolves with the promise or after the budget, and never rejects', async () => {
    await expect(within(Promise.reject(new Error('x')), 1000)).resolves.toBeUndefined();
    const start = Date.now();
    await within(new Promise(() => {}), 20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });
});
