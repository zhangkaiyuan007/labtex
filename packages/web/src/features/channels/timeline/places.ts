// Where each timeline was left (DESIGN §1.3: "回到频道时，恢复离开前的滚动位置"). A timeline the reader scrolled up
// in remembers the first message on screen and its offset when it unmounts (another topic or channel, a
// paper, the back button); the next mount of the same timeline opens there instead of at the bottom, unless
// it opens at a message (/m/:id) or there is new unread to show. A timeline left at the bottom forgets its
// place: it opens at the bottom, as before.
//
// Per tab and in memory only: a reload starts at the unread line or the bottom. While a place is kept the
// topic's cached pages are not trimmed (TopicPage), so the message is still there to scroll to.

import type { TimelineSource } from '../data/queries.ts';

export interface TimelinePlace {
  /** The first message whose box reaches below the top edge. */
  messageId: number;
  /** Its top relative to the scroller's top (px; negative when it starts above). */
  offset: number;
}

/** Places kept; the least recently used goes first. */
export const TIMELINE_PLACES_MAX = 30;

const places = new Map<string, TimelinePlace>();

export function placeKey(source: TimelineSource): string {
  return source.kind === 'topic' ? `t:${source.topicId}` : `c:${source.channelId}`;
}

export function rememberPlace(source: TimelineSource, place: TimelinePlace | null): void {
  const key = placeKey(source);
  places.delete(key);
  if (place === null) return;
  places.set(key, place);
  while (places.size > TIMELINE_PLACES_MAX) places.delete(places.keys().next().value!);
}

export function placeOf(source: TimelineSource): TimelinePlace | null {
  return places.get(placeKey(source)) ?? null;
}

/** The place the scroller `el` shows now: its first message (`[data-mid]`) that reaches below the top. */
export function readPlace(el: HTMLElement): TimelinePlace | null {
  const top = el.getBoundingClientRect().top;
  for (const node of el.querySelectorAll<HTMLElement>('[data-mid]')) {
    const r = node.getBoundingClientRect();
    if (r.height === 0 || r.bottom <= top) continue;
    const messageId = Number(node.dataset.mid);
    if (!(messageId > 0)) continue;
    return { messageId, offset: r.top - top };
  }
  return null;
}

/** Scrolls `el` back to `place`; false when its message is not rendered (not loaded any more). */
export function restorePlace(el: HTMLElement, place: TimelinePlace): boolean {
  const node = el.querySelector<HTMLElement>(`[data-mid="${place.messageId}"]`);
  if (!node) return false;
  el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - place.offset;
  return true;
}

/** Tests: forget every place. */
export function resetPlacesForTests(): void {
  places.clear();
}
