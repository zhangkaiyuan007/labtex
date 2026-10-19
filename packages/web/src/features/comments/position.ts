// Ported from Overleaf: services/web/frontend/js/features/review-panel/utils/position-items.ts
// (commit e039ad2), licensed AGPL-3.0. Changes: a pure function over measured numbers instead of reading
// and writing DOM nodes (the caller measures inside CodeMirror's measure cycle and writes the result); the
// minimum top comes from the caller (DESIGN §2.5: header 36 + 8, plus the detached group above the cards)
// and applies to every card, the first one included, because labtex's header is sticky; when the cards
// pushed up above the active one would cross it, the whole stack moves down instead (Overleaf lets them
// overlap whatever is above); lodash's debounce is replaced by a small local one.
//
// The algorithm: the active card sits at its anchor's height; the cards above it are pushed up and the
// cards below it pushed down so that neighbours keep a 4 px gap.

/** Gap between neighbouring cards (DESIGN §2.5). */
export const GAP_BETWEEN_ENTRIES = 4;

export interface PositionItem {
  /** Height of the anchored line's top in the column's coordinates. */
  anchorTop: number;
  height: number;
}

/**
 * Tops for `items` (sorted by anchorTop). The active item is chosen by the caller (selected > cursor >
 * previous > first); returns one top per item, in the same order.
 */
export function positionItems(items: readonly PositionItem[], activeIndex: number, minTop: number): number[] {
  const tops = new Array<number>(items.length);
  if (items.length === 0) return tops;
  const active = Math.min(Math.max(activeIndex, 0), items.length - 1);
  const topOf = (i: number) => Math.max(minTop, items[i]!.anchorTop);

  const activeTop = topOf(active);
  tops[active] = activeTop;

  // Above the active item.
  let topLimit = activeTop;
  for (let i = active - 1; i >= 0; i--) {
    const height = items[i]!.height;
    let top = topOf(i);
    if (top + height > topLimit) top = topLimit - height - GAP_BETWEEN_ENTRIES;
    tops[i] = top;
    topLimit = top;
  }

  // Below the active item.
  let bottomLimit = activeTop + items[active]!.height;
  for (let i = active + 1; i < items.length; i++) {
    let top = topOf(i);
    if (top < bottomLimit) top = bottomLimit + GAP_BETWEEN_ENTRIES;
    tops[i] = top;
    bottomLimit = top + items[i]!.height;
  }

  // Not enough room above the active card: move the stack down (the gaps stay as they are).
  const shift = minTop - tops[0]!;
  return shift > 0 ? tops.map(t => t + shift) : tops;
}

/**
 * Trailing debounce with a maximum wait (Overleaf: 100 ms, maxWait 1000 ms): typing keeps postponing the
 * re-layout, but it still happens at least once a second.
 */
export function debounce(fn: () => void, waitMs: number, maxWaitMs: number): { (): void; cancel(): void; flush(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstCall: number | null = null;
  const run = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    firstCall = null;
    fn();
  };
  const debounced = () => {
    const now = Date.now();
    firstCall ??= now;
    if (timer) clearTimeout(timer);
    const wait = Math.max(0, Math.min(waitMs, firstCall + maxWaitMs - now));
    timer = setTimeout(run, wait);
  };
  debounced.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    firstCall = null;
  };
  debounced.flush = () => {
    if (timer) run();
  };
  return debounced;
}
