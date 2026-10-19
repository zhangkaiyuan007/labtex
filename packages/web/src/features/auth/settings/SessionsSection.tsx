// 登录设备 of /settings (DESIGN §2.9; ARCH #7, #8): one row per live session — 设备 (User-Agent simplified to
// "Chrome · Linux") / IP (the real client address behind the proxies, clientIp) / 登录时间 / 最后使用 / [退出].
// This device is marked 本机; under the table, 退出登录 signs this device out (the same as the group menu's,
// which has no visible affordance on its own).

import type { SessionView } from '@labtex/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { signOut } from '../../../app/stores/session.ts';
import { Button, Skeleton, toast, Tooltip } from '../../../app/ui/index.ts';
import { messageOf } from '../shared/errors.ts';
import { describeDevice, formatDateTime, formatRelative } from '../shared/format.ts';
import { PageSection } from '../shared/PageShell.tsx';

export function SessionsSection() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: qk.sessions(),
    queryFn: async ({ signal }): Promise<SessionView[]> => (await apiWith('GET /api/me/sessions', {}, { signal })).sessions,
  });
  const end = useMutation({
    mutationFn: (s: SessionView) => api('DELETE /api/me/sessions/:sessionId', { sessionId: s.id }),
    onSuccess: (_res, s) => {
      qc.setQueryData<SessionView[]>(qk.sessions(), list => list?.filter(x => x.id !== s.id));
      toast({ message: `已退出 ${describeDevice(s.userAgent)}` });
    },
    onError: err => toast({ message: messageOf(err), kind: 'error' }),
  });

  const [leaving, setLeaving] = useState(false);
  const leave = () => {
    setLeaving(true);
    // The session gate sends the page to /login once the session is gone, whether or not the request got through.
    void signOut().catch(() => {});
  };

  return (
    <PageSection title="登录设备">
      {query.isPending ? (
        <Skeleton lines={2} label="正在加载登录设备" />
      ) : query.isError ? (
        <p className="lt-pageshell-note" role="alert">{messageOf(query.error)}</p>
      ) : (
        <div className="lt-table-scroll">
          <table className="lt-table" data-testid="settings-sessions">
            <thead>
              <tr>
                <th scope="col">设备</th>
                <th scope="col">IP</th>
                <th scope="col">登录时间</th>
                <th scope="col">最后使用</th>
                <th scope="col"><span className="lt-visually-hidden">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {query.data.map(s => (
                <tr key={s.id} data-testid={`session-${s.id}`}>
                  <td>{describeDevice(s.userAgent)}</td>
                  <td className="lt-tabular">{s.ip ?? '—'}</td>
                  <td className="lt-tabular">{formatDateTime(s.createdAt).slice(0, 16)}</td>
                  <td>
                    <Tooltip content={formatDateTime(s.lastUsedAt)}>
                      <span tabIndex={0}>{formatRelative(s.lastUsedAt)}</span>
                    </Tooltip>
                  </td>
                  <td>
                    {s.current ? (
                      <span className="lt-chip">本机</span>
                    ) : (
                      <Button size="sm" variant="ghost" loading={end.isPending && end.variables?.id === s.id} onClick={() => end.mutate(s)}>
                        退出
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="lt-settings-signout">
        <Button variant="secondary" loading={leaving} onClick={leave}>退出登录</Button>
        <span className="lt-pageshell-note">退出后，这台设备上的本地副本和未发送的草稿会被删除。</span>
      </div>
    </PageSection>
  );
}
