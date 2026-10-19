import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AFTER_FRAME_CAP_MS, afterFrameTask, flushAfterFrame } from './frame.ts';

describe('afterFrameTask (work kept out of the keystroke frame)', () => {
  let frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames[id - 1] = () => {};
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  /** The browser renders a frame: animation frame callbacks run, then the frame is produced. */
  const frame = () => {
    const due = frames;
    frames = [];
    for (const cb of due) cb(performance.now());
  };

  it('runs once after the next frame, however often it was scheduled before it', () => {
    const run = vi.fn();
    const task = afterFrameTask(run);
    task.schedule();
    task.schedule();
    task.schedule();
    expect(frames).toHaveLength(1);
    vi.advanceTimersByTime(0);
    expect(run).not.toHaveBeenCalled();   // no frame yet
    frame();
    expect(run).not.toHaveBeenCalled();   // the animation frame callback runs before the frame is drawn
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledOnce();
    expect(task.scheduled).toBe(false);
    // The cap timer of that run was cleared.
    vi.advanceTimersByTime(AFTER_FRAME_CAP_MS);
    expect(run).toHaveBeenCalledOnce();
  });

  it('runs after the cap when no frame comes (a hidden tab)', () => {
    const run = vi.fn();
    afterFrameTask(run).schedule();
    vi.advanceTimersByTime(AFTER_FRAME_CAP_MS - 1);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledOnce();
    frame();
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledOnce();
  });

  it('can be scheduled again from its own run', () => {
    let runs = 0;
    const task = afterFrameTask(() => {
      if (++runs === 1) task.schedule();
    });
    task.schedule();
    frame();
    vi.advanceTimersByTime(0);
    frame();
    vi.advanceTimersByTime(0);
    expect(runs).toBe(2);
  });

  it('flush runs a scheduled task now, cancel drops it; flushAfterFrame flushes them all', () => {
    const a = vi.fn();
    const b = vi.fn();
    const ta = afterFrameTask(a);
    const tb = afterFrameTask(b);
    ta.flush();
    expect(a).not.toHaveBeenCalled();     // nothing scheduled
    ta.schedule();
    ta.flush();
    expect(a).toHaveBeenCalledOnce();
    tb.schedule();
    tb.cancel();
    frame();
    vi.advanceTimersByTime(AFTER_FRAME_CAP_MS);
    expect(b).not.toHaveBeenCalled();
    ta.schedule();
    tb.schedule();
    flushAfterFrame();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledOnce();
  });
});
