// The timeline's sticky rows while they stick (DESIGN §2.3, §4.8.3): the topic segment header gets
// `--lt-shadow-1` and keeps its actions visible (`data-stuck`), and the date chip stuck at the top fades out
// one second after scrolling stops (`data-faded`), [TG §4.8]. CSS does the sticking (sections.ts gives each
// row a parent that spans its segment or day); this only marks which rows are stuck.
//
// At most one header and one date chip can be stuck at a time: those of the segment and the day that span
// the top edge of the scroller. A row counts as stuck when it is at its sticky line while its parent's top
// is above it (scrolled past), i.e. it is no longer where it would be without `position: sticky`.

import { useEffect } from 'react';

export const DATE_FADE_AFTER_MS = 1000;

const HEADER = '.lt-topic-segment';
const DATE = '.lt-date-row';

/** The header and date row of the segment and day that contain `y` (viewport px), if any. */
function rowsAt(el: HTMLElement, y: number): { header: HTMLElement | null; date: HTMLElement | null } {
  let header: HTMLElement | null = null;
  let date: HTMLElement | null = null;
  for (const seg of el.querySelectorAll<HTMLElement>('.lt-seg')) {
    const r = seg.getBoundingClientRect();
    if (r.bottom <= y) continue;
    if (r.top > y) break;
    header = seg.querySelector<HTMLElement>(`:scope > ${HEADER}`);
    for (const day of seg.querySelectorAll<HTMLElement>(':scope > .lt-day')) {
      const d = day.getBoundingClientRect();
      if (d.bottom <= y) continue;
      if (d.top <= y) date = day.querySelector<HTMLElement>(`:scope > ${DATE}`);
      break;
    }
    break;
  }
  return { header, date };
}

/**
 * Whether a sticky row has left its normal place. Without sticking it would sit at its parent's top plus its
 * margin plus what precedes it there (for a header: the segment's unread lead; the parents are flex columns,
 * so no margins collapse); stuck means it is lower than that, at or above its sticky line `line`.
 */
function isStuck(row: HTMLElement | null, line: number): boolean {
  if (!row?.parentElement) return false;
  const r = row.getBoundingClientRect();
  let natural = row.parentElement.getBoundingClientRect().top + (parseFloat(getComputedStyle(row).marginTop) || 0);
  for (let n = row.previousElementSibling; n; n = n.previousElementSibling) natural += n.getBoundingClientRect().height;
  return r.top > natural + 0.5 && r.top <= line + 1;
}

/** Marks the stuck header and date chip of the timeline `scroller` while it scrolls. */
export function useStickyRows(scroller: { current: HTMLElement | null }): void {
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let frame = 0;
    let fade: ReturnType<typeof setTimeout> | null = null;
    let stuckHeader: HTMLElement | null = null;
    let stuckDate: HTMLElement | null = null;

    const set = (prev: HTMLElement | null, next: HTMLElement | null, attr: string): HTMLElement | null => {
      if (prev !== next) prev?.removeAttribute(attr);
      next?.setAttribute(attr, '');
      return next;
    };
    const update = () => {
      frame = 0;
      const box = el.getBoundingClientRect();
      const { header, date } = rowsAt(el, box.top + 1);
      stuckHeader = set(stuckHeader, isStuck(header, box.top) ? header : null, 'data-stuck');
      const dateLine = box.top + (date ? parseFloat(getComputedStyle(date).top) || 0 : 0);
      const nextDate = isStuck(date, dateLine) ? date : null;
      if (stuckDate !== nextDate) stuckDate?.removeAttribute('data-faded');
      stuckDate = set(stuckDate, nextDate, 'data-stuck');
    };
    const onScroll = () => {
      stuckDate?.removeAttribute('data-faded');
      if (frame === 0) frame = requestAnimationFrame(update);
      if (fade !== null) clearTimeout(fade);
      fade = setTimeout(() => {
        fade = null;
        stuckDate?.setAttribute('data-faded', '');
      }, DATE_FADE_AFTER_MS);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (frame !== 0) cancelAnimationFrame(frame);
      if (fade !== null) clearTimeout(fade);
    };
  }, [scroller]);
}

/**
 * How far below the scroller's top the sticky rows over `target` reach (px; 0 when none): where an opening
 * position has to start so that the stuck header and date chip do not cover `target` (the unread line).
 */
export function stickyChromeBottom(el: HTMLElement, target: HTMLElement): number {
  const box = el.getBoundingClientRect();
  const t = target.getBoundingClientRect().top;
  let bottom = 0;
  const day = target.closest<HTMLElement>('.lt-day');
  const seg = target.closest<HTMLElement>('.lt-seg');
  const rows = [
    seg?.querySelector<HTMLElement>(`:scope > ${HEADER}`) ?? null,
    day?.querySelector<HTMLElement>(`:scope > ${DATE} .lt-date-chip`) ?? null,
  ];
  for (const row of rows) {
    if (!row || row === target || row.contains(target)) continue;
    const r = row.getBoundingClientRect();
    // Only a row above the target overlaps it once both are at the top.
    if (r.top < t) bottom = Math.max(bottom, r.bottom - box.top);
  }
  return bottom;
}
