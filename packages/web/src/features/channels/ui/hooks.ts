// Small hooks of the channel pages: the DESIGN §2.0 breakpoint, presence of a paper or a channel, the
// --lt-toast-bottom variable of pages with a composer (DESIGN §4.16), lazy dialogs of other features.

import type { ProjectPresence, PresenceUser } from '@labtex/shared';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLive } from '../data/queries.ts';
import { useChannelsStore } from '../store.ts';

/** DESIGN §2.0: mobile ≤ 599 (and landscape phones ≤ 950 × 450), tablet, desktop, wide, xwide. */
export type Breakpoint = 'mobile' | 'tablet' | 'desktop' | 'wide' | 'xwide';

const QUERIES: Array<[Breakpoint, string]> = [
  ['mobile', '(max-width: 599px), (max-width: 950px) and (max-height: 450px)'],
  ['tablet', '(max-width: 899px)'],
  ['desktop', '(max-width: 1199px)'],
  ['wide', '(max-width: 1599px)'],
];

function currentBreakpoint(): Breakpoint {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'wide';
  for (const [bp, q] of QUERIES) if (window.matchMedia(q).matches) return bp;
  return 'xwide';
}

function subscribeBreakpoint(cb: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const lists = QUERIES.map(([, q]) => window.matchMedia(q));
  for (const l of lists) l.addEventListener?.('change', cb);
  return () => {
    for (const l of lists) l.removeEventListener?.('change', cb);
  };
}

export function useBreakpoint(): Breakpoint {
  return useSyncExternalStore(subscribeBreakpoint, currentBreakpoint, () => 'wide');
}

/** ≥ 1440 the channel info column sits beside the timeline; below it overlays (DESIGN §2.3). */
export function useMediaQuery(query: string): boolean {
  const get = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [v, setV] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const l = window.matchMedia(query);
    const on = () => setV(l.matches);
    on();
    l.addEventListener?.('change', on);
    return () => l.removeEventListener?.('change', on);
  }, [query]);
  return v;
}

/** `value`, once it has stopped changing for `ms` (filter fields, ⌘K, search). */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** People editing a paper right now, most recently active first (mode = 'editing', ARCH §5.3). */
export function editorsOf(p: ProjectPresence | undefined | null): PresenceUser[] {
  return (p?.users ?? []).filter(u => u.mode === 'editing').sort((a, b) => b.lastInputAt - a.lastInputAt);
}

/** The live entry of one paper (GET /api/live + presence.project). */
export function usePaperPresence(projectId: number | null): ProjectPresence | null {
  const { data } = useLive();
  return projectId === null ? null : (data?.find(p => p.projectId === projectId) ?? null);
}

/** Section label of a presence user: "§3.2 Method", or the title alone. */
export function sectionText(u: Pick<PresenceUser, 'section'>): string {
  if (!u.section) return '';
  return u.section.number ? `§${u.section.number} ${u.section.title}` : u.section.title;
}

/** Short form for row second lines: "§3.2", or the first 12 characters of an unnumbered title. */
export function sectionShort(u: Pick<PresenceUser, 'section'>): string {
  if (!u.section) return '';
  return u.section.number ? `§${u.section.number}` : Array.from(u.section.title).slice(0, 12).join('');
}

/**
 * Pages with a composer tell the toast where to stand on phones (DESIGN §4.16): --lt-toast-bottom on the
 * document root, while they are mounted. Toasts render outside the page, so a page-scoped value would
 * not reach them.
 */
export function useToastBottom(el: { current: HTMLElement | null }, enabled = true): void {
  useEffect(() => {
    const node = el.current;
    if (!enabled || !node) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty('--lt-toast-bottom', `${Math.round(node.getBoundingClientRect().height)}px`);
    set();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(set);
      ro.observe(node);
    }
    return () => {
      ro?.disconnect();
      root.style.removeProperty('--lt-toast-bottom');
    };
  }, [el, enabled]);
}

/**
 * Search shortcuts of the channel pages (DESIGN §6.3): Mod+F searches the current topic or channel (only
 * where there is one, `here`), Mod+Shift+F everything readable. Inside an editor the keys stay CodeMirror's.
 */
export function useSearchShortcuts({ here }: { here: boolean }): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 'f') return;
      if ((e.target as Element | null)?.closest?.('.cm-editor')) return;
      if (!e.shiftKey && !here) return;
      e.preventDefault();
      useChannelsStore.getState().openSearch(e.shiftKey ? 'all' : 'here');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [here]);
}

/**
 * Keeps the list's current entry (`aria-current="page"`) in view: on a route change, or when the list
 * loads, it is scrolled to the nearest edge if it was outside (the rail and the channel list of a group
 * with many channels). `key` changes whenever that may be needed.
 */
export function useRevealCurrent(scroller: { current: HTMLElement | null }, key: string): void {
  useEffect(() => {
    const cell = scroller.current?.querySelector<HTMLElement>('[aria-current="page"]');
    cell?.scrollIntoView?.({ block: 'nearest' });
  }, [scroller, key]);
}
