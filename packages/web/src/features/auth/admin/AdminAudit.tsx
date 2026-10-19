// /admin/audit (审计, DESIGN §2.9): audit_log newest first, rows 36 high — 时间 / 操作人 / 动作 / 对象 / 详情
// (the JSON folded, click to open). Scrolling to the bottom loads the 100 entries before the oldest shown
// (GET /api/admin/audit?before=<id>); a button does the same for keyboards and when the sentinel is not
// observable. Action names are shown as stored ('settings.update', 'admin.override'), untranslated.

import type { AuditEntry } from '@labtex/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Button, Skeleton } from '../../../app/ui/index.ts';
import { messageOf } from '../shared/errors.ts';
import { formatDateTime } from '../shared/format.ts';
import { PageSection } from '../shared/PageShell.tsx';

export const AUDIT_PAGE_SIZE = 100;

export function AdminAudit() {
  const users = useSession(s => s.users);
  const query = useInfiniteQuery({
    queryKey: qk.audit(),
    initialPageParam: null as number | null,
    queryFn: async ({ pageParam, signal }) =>
      (await apiWith('GET /api/admin/audit', {}, { signal }, { limit: AUDIT_PAGE_SIZE, ...(pageParam === null ? {} : { before: pageParam }) })).entries,
    getNextPageParam: last => (last.length < AUDIT_PAGE_SIZE ? undefined : last[last.length - 1]!.id),
  });

  const sentinel = useRef<HTMLDivElement | null>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage || typeof IntersectionObserver !== 'function') return;
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  if (query.isPending) return <Skeleton lines={8} label="正在加载审计记录" />;
  if (query.isError) {
    return (
      <div className="lt-adminpage-error" role="alert">
        <span>{messageOf(query.error)}</span>
        <Button size="sm" onClick={() => void query.refetch()}>重试</Button>
      </div>
    );
  }
  const entries = query.data.pages.flat();
  const who = (id: number | null) => (id === null ? '系统' : (users.get(id)?.displayName ?? `用户 #${id}`));

  return (
    <PageSection title="审计">
      {entries.length === 0 ? (
        <p className="lt-adminpage-empty">还没有审计记录。</p>
      ) : (
        <div className="lt-table-scroll">
          <table className="lt-table lt-adminpage-audit" data-testid="admin-audit-table">
            <thead>
              <tr>
                <th scope="col">时间</th>
                <th scope="col">操作人</th>
                <th scope="col">动作</th>
                <th scope="col">对象</th>
                <th scope="col">详情</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(e => (
                <tr key={e.id} data-testid={`admin-audit-${e.id}`}>
                  <td className="lt-tabular">{formatDateTime(e.at)}</td>
                  <td>{who(e.userId)}</td>
                  <td className="lt-adminpage-mono">{e.action}</td>
                  <td className="lt-adminpage-mono">{e.target ?? '—'}</td>
                  <td><AuditData data={e.data} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div ref={sentinel} className="lt-adminpage-more">
        {query.hasNextPage && (
          <Button variant="ghost" size="sm" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            加载更早的记录
          </Button>
        )}
      </div>
    </PageSection>
  );
}

function AuditData({ data }: { data: AuditEntry['data'] }) {
  if (data === null || data === undefined) return <span className="lt-table-muted">—</span>;
  return (
    <details className="lt-adminpage-details">
      <summary>展开</summary>
      <pre>{typeof data === 'string' ? data : JSON.stringify(data, null, 2)}</pre>
    </details>
  );
}
