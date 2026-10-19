// Rows and sorting of the admin "网络" table (DESIGN §2.9 网络; data: GET /api/admin/net, ARCH #102).
//
// Sorting is client-side: a click on a header sorts by that column, a second click reverses it. Missing
// values (null percentiles: the user had only download samples, or only round trips) always go last,
// whichever the direction; equal values fall back to the name. The default is the 95th-percentile round
// trip, worst first.

import {
  NET_RTT_FAIR_MS, NET_RTT_GOOD_MS, NET_STATS_DEFAULT_WINDOW_MS, netQuality, type NetQuality, type NetUserStats, type UserSummary,
} from '@labtex/shared';

export type NetColumn = 'name' | 'rttP50' | 'rttP95' | 'dlKbpsP50' | 'samples' | 'lastSampleAt';
export type SortDir = 'asc' | 'desc';
export interface NetSort { column: NetColumn; dir: SortDir }

export const DEFAULT_NET_SORT: NetSort = { column: 'rttP95', dir: 'desc' };

/** DESIGN §2.9: 1 小时 / 24 小时（缺省）/ 7 天. */
export const NET_WINDOWS = [
  { label: '1 小时', windowMs: 3_600_000 },
  { label: '24 小时', windowMs: NET_STATS_DEFAULT_WINDOW_MS },
  { label: '7 天', windowMs: 604_800_000 },
] as const;

export interface NetRow extends NetUserStats {
  name: string;
  user: UserSummary | null;
}

/** Joins the stats with the users list; people missing from it are "用户 #id". */
export function netRows(stats: readonly NetUserStats[], users: ReadonlyMap<number, UserSummary>): NetRow[] {
  return stats.map(s => {
    const user = users.get(s.userId) ?? null;
    return { ...s, user, name: user?.displayName ?? `用户 #${s.userId}` };
  });
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function valueOf(r: NetRow, column: Exclude<NetColumn, 'name'>): number | null {
  return r[column];
}

export function sortNetRows(rows: readonly NetRow[], sort: NetSort): NetRow[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort.column === 'name') return sign * collator.compare(a.name, b.name) || a.userId - b.userId;
    const va = valueOf(a, sort.column);
    const vb = valueOf(b, sort.column);
    if (va === null || vb === null) {
      if (va !== vb) return va === null ? 1 : -1;      // nulls last in both directions
    } else if (va !== vb) {
      return sign * (va - vb);
    }
    return collator.compare(a.name, b.name) || a.userId - b.userId;
  });
}

/** Header click: the same column flips the direction; a new column starts descending (numbers: worst or most first), names ascending. */
export function nextSort(current: NetSort, column: NetColumn): NetSort {
  if (current.column === column) return { column, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { column, dir: column === 'name' ? 'asc' : 'desc' };
}

/** The signal bars of one round-trip value: the indicator's thresholds without the timeout part (DESIGN §2.9). */
export function rttQuality(rttMs: number): NetQuality {
  return netQuality(rttMs, 0, true);
}

export const NET_QUALITY_WORDS: Readonly<Record<Exclude<NetQuality, 'offline'>, string>> = { good: '良好', fair: '一般', poor: '较差' };

/** "良好 < 100 ms · 一般 < 250 ms · 较差 ≥ 250 ms（和论文顶栏的信号格同一套标准）" from the shared thresholds. */
export function thresholdLine(): string {
  return `良好 < ${NET_RTT_GOOD_MS} ms · 一般 < ${NET_RTT_FAIR_MS} ms · 较差 ≥ ${NET_RTT_FAIR_MS} ms（和论文顶栏的信号格同一套标准）`;
}
