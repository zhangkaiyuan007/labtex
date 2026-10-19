// Arrow-key navigation for single-select groups (tabs, segmented controls): the selection follows focus,
// as WAI-ARIA recommends for tabs whose panels render instantly. Radio groups (SegmentedControl) also
// take ↑ / ↓, as the APG radio group pattern does; tabs stay horizontal-only.

import type { KeyboardEvent } from 'react';

/**
 * Returns the index to move to for a key press in a group of `count` items, skipping the disabled ones,
 * or null when the key is not a navigation key. ← → always move; with `vertical`, ↑ ↓ do too.
 */
export function rovingIndex(e: KeyboardEvent, current: number, count: number, isDisabled: (i: number) => boolean,
                            opts: { vertical?: boolean } = {}): number | null {
  const next = e.key === 'ArrowRight' || (opts.vertical && e.key === 'ArrowDown');
  const prev = e.key === 'ArrowLeft' || (opts.vertical && e.key === 'ArrowUp');
  const step = next ? 1 : prev ? -1 : 0;
  let target: number;
  if (step !== 0) {
    target = current;
    for (let n = 0; n < count; n++) {
      target = (target + step + count) % count;
      if (!isDisabled(target)) return target;
    }
    return null;
  }
  if (e.key === 'Home') target = 0;
  else if (e.key === 'End') target = count - 1;
  else return null;
  const dir = e.key === 'Home' ? 1 : -1;
  for (let n = 0; n < count; n++, target += dir) if (!isDisabled(target)) return target;
  return null;
}
