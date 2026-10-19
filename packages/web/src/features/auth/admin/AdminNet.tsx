// /admin/net (网络, DESIGN §2.9; ARCH #102 GET /api/admin/net?windowMs): each member's connection quality as
// the workspace's NetPing measured it — round-trip p50 / p95 with the indicator's signal bars, PDF download
// rate p50, sample count, last sample. Window 1 小时 / 24 小时 / 7 天 (default 24 h); client-side sorting
// (default: 95th percentile, worst first; nulls always last); refreshed on entry, every 60 s while the page
// is visible, and by [⟳ 刷新]. The samples live in core's memory only, which the header says.

import {
  NET_PING_HIDDEN_INTERVAL_MS, NET_PING_INTERVAL_MS, NET_STATS_DEFAULT_WINDOW_MS, type NetStatsResponse,
} from '@labtex/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { RotateCw } from 'lucide-react';
import { useState } from 'react';
import { apiWith } from '../../../app/api.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Avatar, Button, SegmentedControl, Skeleton, Spinner, Tooltip } from '../../../app/ui/index.ts';
import { authKeys } from '../local-types.ts';
import { SignalBars } from '../shared/controls.tsx';
import { messageOf } from '../shared/errors.ts';
import { formatDateTime, formatKbps, formatMs, formatRelative } from '../shared/format.ts';
import { PageSection } from '../shared/PageShell.tsx';
import {
  DEFAULT_NET_SORT, NET_QUALITY_WORDS, NET_WINDOWS, netRows, nextSort, rttQuality, sortNetRows, thresholdLine,
  type NetColumn, type NetRow, type NetSort,
} from './netTable.ts';

/** DESIGN §2.9: every 60 s while the page is visible. */
export const NET_REFRESH_MS = 60_000;

/** How the samples are taken, from the NetPing cadence itself (shared/netq.ts) so the page cannot drift from it. */
export const NET_METHOD_TEXT =
  `每位成员打开论文时，每 ${NET_PING_INTERVAL_MS / 1000} 秒测一次到服务器的往返（标签页在后台时 ${NET_PING_HIDDEN_INTERVAL_MS / 1000} 秒）。`;

const COLUMNS: ReadonlyArray<{ id: NetColumn; label: string; numeric: boolean }> = [
  { id: 'name', label: '成员', numeric: false },
  { id: 'rttP50', label: '往返 中位', numeric: true },
  { id: 'rttP95', label: '往返 95%', numeric: true },
  { id: 'dlKbpsP50', label: 'PDF 下载 中位', numeric: true },
  { id: 'samples', label: '样本', numeric: true },
  { id: 'lastSampleAt', label: '最后一次', numeric: false },
];

export function AdminNet() {
  const [windowMs, setWindowMs] = useState<number>(NET_STATS_DEFAULT_WINDOW_MS);
  const [sort, setSort] = useState<NetSort>(DEFAULT_NET_SORT);
  const users = useSession(s => s.users);
  const query = useQuery({
    queryKey: authKeys.adminNet(windowMs),
    queryFn: ({ signal }): Promise<NetStatsResponse> => apiWith('GET /api/admin/net', {}, { signal }, { windowMs }),
    placeholderData: keepPreviousData,
    staleTime: 0,
    refetchInterval: NET_REFRESH_MS,
    refetchIntervalInBackground: false,
  });

  const rows = query.data ? sortNetRows(netRows(query.data.users, users), sort) : [];

  return (
    <PageSection title="网络" description={NET_METHOD_TEXT}>
      <p className="lt-pageshell-note">{thresholdLine()}</p>
      <p className="lt-pageshell-note">数据只保存在服务器内存里，重启后从零开始。</p>
      <div className="lt-adminpage-toolbar">
        <SegmentedControl
          label="时间窗口"
          value={String(windowMs)}
          options={NET_WINDOWS.map(w => ({ value: String(w.windowMs), label: w.label }))}
          onChange={v => setWindowMs(Number(v))}
        />
        <span className="lt-adminpage-toolbar-gap" />
        <Button variant="ghost" size="sm" icon={<RotateCw />} onClick={() => void query.refetch()} disabled={query.isFetching}>
          刷新
        </Button>
      </div>
      {query.isPending ? (
        <Skeleton lines={4} label="正在加载" />
      ) : query.isError && !query.data ? (
        <div className="lt-adminpage-error" role="alert">
          <span>{messageOf(query.error)}</span>
          <Button size="sm" onClick={() => void query.refetch()}>重试</Button>
        </div>
      ) : rows.length === 0 ? (
        <p className="lt-adminpage-empty" data-testid="admin-net-empty">这段时间没有数据。成员打开论文后才会开始测量。</p>
      ) : (
        <NetTable rows={rows} sort={sort} onSort={c => setSort(s => nextSort(s, c))} fetching={query.isFetching} />
      )}
    </PageSection>
  );
}

function NetTable({ rows, sort, onSort, fetching }: { rows: NetRow[]; sort: NetSort; onSort: (c: NetColumn) => void; fetching: boolean }) {
  return (
    <div className="lt-table-scroll">
      <table className="lt-table lt-adminpage-net" data-testid="admin-net-table" aria-busy={fetching || undefined}>
        <thead>
          <tr>
            {COLUMNS.map((c, i) => {
              const active = sort.column === c.id;
              return (
                <th
                  key={c.id}
                  scope="col"
                  data-num={c.numeric ? '' : undefined}
                  aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button type="button" className="lt-adminpage-sort" data-align={c.numeric ? 'end' : undefined} onClick={() => onSort(c.id)}>
                    {c.label}
                    <span className="lt-adminpage-sort-arrow" aria-hidden="true">{active ? (sort.dir === 'asc' ? '▴' : '▾') : ''}</span>
                    {i === COLUMNS.length - 1 && fetching && (
                      <span className="lt-adminpage-net-spinner"><Spinner size={14} label="正在刷新" /></span>
                    )}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.userId} data-testid={`admin-net-row-${r.userId}`}>
              <td>
                <span className="lt-table-person">
                  {r.user && <Avatar user={{ name: r.user.displayName, colorIndex: r.user.colorIndex }} size={24} decorative />}
                  <span className="lt-adminpage-name" data-ucolor={r.user?.colorIndex}>{r.name}</span>
                </span>
              </td>
              <td data-num=""><RttCell ms={r.rttP50} /></td>
              <td data-num=""><RttCell ms={r.rttP95} /></td>
              <td data-num="">{r.dlKbpsP50 === null ? '—' : formatKbps(r.dlKbpsP50)}</td>
              <td data-num="">{r.samples}</td>
              <td>
                <Tooltip content={formatDateTime(r.lastSampleAt)}>
                  <span tabIndex={0}>{formatRelative(r.lastSampleAt)}</span>
                </Tooltip>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Signal bars (DESIGN §4.17, thresholds only) before the rounded value; "—" when there is none. */
function RttCell({ ms }: { ms: number | null }) {
  if (ms === null) return <>—</>;
  const q = rttQuality(ms);
  return (
    <span className="lt-adminpage-netvalue">
      <SignalBars quality={q} label={q === 'offline' ? undefined : NET_QUALITY_WORDS[q]} />
      {formatMs(ms)}
    </span>
  );
}
