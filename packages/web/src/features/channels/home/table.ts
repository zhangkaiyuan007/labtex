// The home page's recent-conversations table, as pure functions (DESIGN §2.2 首页; ARCH §8.8): which rows
// the filter bar keeps and in what order. The page renders what these return; the tests drive them.

import type { ProjectPresence } from '@labtex/shared';
import type { RecentTopic } from '../local-types.ts';

export interface HomeFilters {
  /** 频道：全部 ▾ — null = every channel. */
  channelId: number | null;
  /** ☐ 只看未读 */
  unreadOnly: boolean;
  /** ☐ 我参与的 (`participated`) */
  mine: boolean;
  /** ☐ 只看论文 (`kind = 'paper'`) */
  papersOnly: boolean;
}

export const NO_FILTERS: HomeFilters = { channelId: null, unreadOnly: false, mine: false, papersOnly: false };

export type HomeSort = 'time' | 'unread';

export function filterRecent(rows: readonly RecentTopic[], f: HomeFilters): RecentTopic[] {
  return rows.filter(t =>
    (f.channelId === null || t.channelId === f.channelId)
    && (!f.unreadOnly || t.unread > 0)
    && (!f.mine || t.participated)
    && (!f.papersOnly || t.kind === 'paper'));
}

const activity = (t: RecentTopic) => t.lastMessageAt ?? t.createdAt;

/** Newest first (the default), or the most unread first with the time breaking ties. */
export function sortRecent(rows: readonly RecentTopic[], sort: HomeSort): RecentTopic[] {
  return rows.slice().sort((a, b) =>
    (sort === 'unread' ? b.unread - a.unread : 0) || activity(b) - activity(a) || b.id - a.id);
}

/** Merges a further page (`before` cursor) into the rows already shown, without duplicates. */
export function appendPage(rows: readonly RecentTopic[], page: readonly RecentTopic[]): RecentTopic[] {
  const seen = new Set(rows.map(t => t.id));
  return [...rows, ...page.filter(t => !seen.has(t.id))];
}

/**
 * The paper column of a row: how many people edit it right now (the bare count for readers without
 * project.read) and the latest full build; null for topics that are not papers.
 */
export function paperCell(t: RecentTopic, live: readonly ProjectPresence[] | undefined): { editing: number; status: RecentTopic['compileStatus'] } | null {
  if (t.kind !== 'paper' || t.projectId === null) return null;
  const p = live?.find(x => x.projectId === t.projectId);
  const editing = !p ? 0 : p.users === null ? p.userCount : p.users.filter(u => u.mode === 'editing').length;
  return { editing, status: t.compileStatus };
}

/**
 * Arrow-key movement in the table (DESIGN §2.2: ↑↓ between rows, ←→ between the actionable cells of a
 * row). Returns the cell to focus, clamped to the table; a column missing in the target row falls back to
 * the nearest one before it.
 */
export function moveCell(cols: readonly number[][], at: { row: number; col: number }, key: string): { row: number; col: number } | null {
  if (cols.length === 0) return null;
  let { row, col } = at;
  if (key === 'ArrowDown') row = Math.min(cols.length - 1, row + 1);
  else if (key === 'ArrowUp') row = Math.max(0, row - 1);
  else if (key === 'ArrowRight' || key === 'ArrowLeft') {
    const here = cols[row] ?? [];
    const i = here.indexOf(col);
    const next = here[key === 'ArrowRight' ? Math.min(here.length - 1, i + 1) : Math.max(0, i - 1)];
    return next === undefined ? null : { row, col: next };
  } else return null;
  const here = cols[row] ?? [];
  const fit = here.includes(col) ? col : ([...here].reverse().find(c => c < col) ?? here[0]);
  return fit === undefined ? null : { row, col: fit };
}
