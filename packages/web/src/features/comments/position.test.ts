import { afterEach, describe, expect, test, vi } from 'vitest';
import { debounce, GAP_BETWEEN_ENTRIES, positionItems } from './position.ts';

describe('positionItems (Overleaf position-items.ts)', () => {
  test('cards that do not overlap stay at their anchors', () => {
    expect(positionItems([{ anchorTop: 100, height: 50 }, { anchorTop: 300, height: 50 }], 0, 44)).toEqual([100, 300]);
  });

  test('the active card keeps its anchor; the others are pushed apart by the gap', () => {
    const items = [{ anchorTop: 100, height: 80 }, { anchorTop: 120, height: 60 }, { anchorTop: 130, height: 40 }];
    expect(positionItems(items, 0, 44)).toEqual([100, 100 + 80 + GAP_BETWEEN_ENTRIES, 100 + 80 + 4 + 60 + GAP_BETWEEN_ENTRIES]);
    // The middle card active: the first is pushed up above it, the last down below it.
    expect(positionItems(items, 1, 0)).toEqual([120 - 80 - GAP_BETWEEN_ENTRIES, 120, 120 + 60 + GAP_BETWEEN_ENTRIES]);
  });

  test('no card starts above the minimum top (the header and the detached group)', () => {
    expect(positionItems([{ anchorTop: 0, height: 30 }, { anchorTop: 10, height: 30 }], 0, 44)).toEqual([44, 44 + 30 + 4]);
  });

  test('when the cards above the active one do not fit, the whole stack moves down', () => {
    // The active second card sits at 60; the first (height 50) would start at 6, above the minimum 44.
    const tops = positionItems([{ anchorTop: 50, height: 50 }, { anchorTop: 60, height: 20 }, { anchorTop: 70, height: 20 }], 1, 44);
    expect(tops).toEqual([44, 44 + 50 + 4, 44 + 50 + 4 + 20 + 4]);
  });

  test('an out-of-range active index falls back to the nearest card; empty input is empty', () => {
    expect(positionItems([{ anchorTop: 50, height: 10 }], 5, 0)).toEqual([50]);
    expect(positionItems([], 0, 0)).toEqual([]);
  });
});

describe('debounce (100 ms, maxWait 1000 ms)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a burst runs once after the quiet time, and at least once per maxWait while it lasts', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 100, 1000);
    d();
    vi.advanceTimersByTime(50);
    d();
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);

    // Calls every 50 ms for 1.2 s: the max wait forces a run at 1000 ms.
    for (let t = 0; t < 1200; t += 50) {
      d();
      vi.advanceTimersByTime(50);
    }
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  test('cancel drops a pending run; flush runs it now', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 100, 1000);
    d();
    d.cancel();
    vi.advanceTimersByTime(500);
    expect(fn).not.toHaveBeenCalled();
    d();
    d.flush();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
