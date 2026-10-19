// The build swap's crossfade (D8): a View Transition only when nothing argues against one — in particular
// not while the user is typing (an edit in the last 2 s), so a new PDF never costs keystroke frames.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteLocalEdit, resetLocalEditsForTests } from '../../../app/local-edits.ts';
import { swapWithTransition, TYPING_QUIET_MS } from './transition.ts';

function pane() {
  const el = document.createElement('div') as HTMLDivElement & { startViewTransition: ReturnType<typeof vi.fn> };
  el.startViewTransition = vi.fn((cb: () => void) => {
    cb();
    return { ready: Promise.resolve() };
  });
  return el;
}

beforeEach(() => {
  resetLocalEditsForTests();
  vi.useFakeTimers({ now: Date.UTC(2026, 9, 18, 12) });
  document.documentElement.dataset.motion = 'full';
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
  delete document.documentElement.dataset.motion;
});

describe('swapWithTransition', () => {
  it('cross-fades when the user has not typed', () => {
    const el = pane();
    const apply = vi.fn();
    expect(swapWithTransition(el, apply)).toBe('crossfade');
    expect(el.startViewTransition).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
  });

  it('swaps at once for 2 s after a local edit, then cross-fades again', () => {
    const el = pane();
    const apply = vi.fn();
    noteLocalEdit();
    vi.advanceTimersByTime(TYPING_QUIET_MS - 1);
    expect(swapWithTransition(el, apply)).toBe('instant');
    expect(el.startViewTransition).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1);
    expect(swapWithTransition(el, apply)).toBe('crossfade');
    expect(el.startViewTransition).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('swaps at once without View Transitions, in a hidden tab and with reduced motion', () => {
    const apply = vi.fn();
    expect(swapWithTransition(document.createElement('div'), apply)).toBe('instant');

    const el = pane();
    document.documentElement.dataset.motion = 'reduce';
    expect(swapWithTransition(el, apply)).toBe('instant');
    document.documentElement.dataset.motion = 'full';
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    expect(swapWithTransition(el, apply)).toBe('instant');
    expect(el.startViewTransition).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(3);
  });
});
