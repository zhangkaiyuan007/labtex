// The stick-to-bottom state machine (DESIGN §4.6.5): only user actions pause; dist ≤ 10 sticks again and
// resets the count; new messages scroll while stuck and count while paused; a resize re-sticks.

import { describe, expect, test } from 'vitest';
import { distanceToBottom, STICK_THRESHOLD_PX, StickToBottom } from './stick.ts';

/** A scroll container with settable geometry (happy-dom does no layout). */
function box(scrollHeight = 2000, clientHeight = 500) {
  const el = document.createElement('div');
  let top = scrollHeight - clientHeight;
  let height = scrollHeight;
  Object.defineProperties(el, {
    scrollHeight: { get: () => height },
    clientHeight: { get: () => clientHeight },
    scrollTop: { get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, height - clientHeight)); } },
  });
  // Smooth scrolling lands instantly here.
  el.scrollTo = ((o: ScrollToOptions) => {
    el.scrollTop = o.top ?? top;
  }) as typeof el.scrollTo;
  return {
    el,
    grow(px: number) {
      height += px;
    },
    scrollTo(v: number) {
      el.scrollTop = v;
      el.dispatchEvent(new Event('scroll'));
    },
  };
}

describe('StickToBottom', () => {
  test('a program scroll never pauses; a user scroll away does', () => {
    let now = 0;
    const b = box();
    const s = new StickToBottom({ now: () => now });
    s.attach(b.el);
    b.scrollTo(100);                                   // e.g. content reflow, no user action
    expect(s.state.mode).toBe('stuck');
    expect(s.state.away).toBe(true);
    b.el.dispatchEvent(new WheelEvent('wheel'));
    b.scrollTo(50);
    expect(s.state.mode).toBe('paused');
    now = 10_000;                                      // the user action is long past: still paused
    b.scrollTo(60);
    expect(s.state.mode).toBe('paused');
  });

  test('back within 10 px sticks again and resets the count', () => {
    const now = 0;
    const b = box();
    const s = new StickToBottom({ now: () => now });
    s.attach(b.el);
    b.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp' }));
    b.scrollTo(0);
    s.onAppended(3);
    expect(s.state).toEqual({ mode: 'paused', newCount: 3, away: true });
    b.scrollTo(2000 - 500 - STICK_THRESHOLD_PX);
    expect(s.state).toEqual({ mode: 'stuck', newCount: 0, away: false });
  });

  test('new messages while stuck scroll to the bottom; a size change while stuck re-sticks', () => {
    const b = box();
    const s = new StickToBottom();
    s.attach(b.el);
    b.grow(300);
    expect(distanceToBottom(b.el)).toBe(300);
    s.onAppended(1);
    expect(distanceToBottom(b.el)).toBe(0);
    b.grow(200);
    s.onResize();
    expect(distanceToBottom(b.el)).toBe(0);
    expect(s.state.newCount).toBe(0);
  });

  test('opening at a message starts paused; scrollToBottom (the button) resumes', () => {
    const b = box();
    const s = new StickToBottom({ initial: 'paused' });
    s.attach(b.el);
    b.el.scrollTop = 0;
    s.onAppended(2);
    expect(s.state.newCount).toBe(2);
    s.scrollToBottom(false);
    expect(s.state).toEqual({ mode: 'stuck', newCount: 0, away: false });
    expect(distanceToBottom(b.el)).toBe(0);
  });

  test('subscribers hear about changes only', () => {
    const b = box();
    const s = new StickToBottom();
    s.attach(b.el);
    let calls = 0;
    s.subscribe(() => calls++);
    s.onResize();
    expect(calls).toBe(0);
    s.pause();
    expect(calls).toBe(1);
  });
});
