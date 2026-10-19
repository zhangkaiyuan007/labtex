// 通知 of /settings (DESIGN §2.9; ARCH §8.12): the browser's notification permission (已开启 / 未决定 with
// [开启] / 已拒绝 with where to change it), then every channel I belong to with its level — 全部消息 /
// 只有 @我 / 不通知 — saved at once with PATCH /api/channels/:id/notify. The channel list is qk.channels()
// (Channel[]), the same cache WP2's sidebar uses, patched in place.

import type { Channel, NotifyLevel } from '@labtex/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { enableNotifications } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { Button, Skeleton, toast } from '../../../app/ui/index.ts';
import { Select, SettingRow } from '../shared/controls.tsx';
import { messageOf } from '../shared/errors.ts';
import { PageSection } from '../shared/PageShell.tsx';

const LEVELS: ReadonlyArray<{ value: NotifyLevel; label: string }> = [
  { value: 'all', label: '全部消息' },
  { value: 'mentions', label: '只有 @我' },
  { value: 'none', label: '不通知' },
];

type PermissionState = NotificationPermission | 'unsupported';

function currentPermission(): PermissionState {
  return typeof Notification === 'function' ? Notification.permission : 'unsupported';
}

export function NotifySection() {
  const qc = useQueryClient();
  const [permission, setPermission] = useState<PermissionState>(currentPermission);
  const channels = useQuery({
    queryKey: qk.channels(),
    queryFn: async ({ signal }): Promise<Channel[]> => (await apiWith('GET /api/channels', {}, { signal })).channels,
  });
  const setLevel = useMutation({
    mutationFn: (v: { channelId: number; notify: NotifyLevel }) => api('PATCH /api/channels/:channelId/notify', { channelId: v.channelId }, { notify: v.notify }),
    onMutate: v => {
      const prev = qc.getQueryData<Channel[]>(qk.channels());
      qc.setQueryData<Channel[]>(qk.channels(), list => list?.map(c => (c.id === v.channelId ? { ...c, notify: v.notify } : c)));
      return { prev };
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.channels(), ctx.prev);
      toast({ message: messageOf(err), kind: 'error' });
    },
  });

  const mine = (channels.data ?? []).filter(c => c.myRole !== null && !c.archived);

  return (
    <PageSection title="通知">
      <SettingRow label="桌面通知" help={permissionHelp(permission)}>
        {ids => (
          <span className="lt-settings-inline" id={ids.controlId}>
            <span className="lt-settings-count">{PERMISSION_TEXT[permission]}</span>
            {permission === 'default' && (
              <Button size="sm" onClick={async () => setPermission(await enableNotifications())}>开启</Button>
            )}
          </span>
        )}
      </SettingRow>
      {channels.isPending ? (
        <Skeleton lines={2} label="正在加载频道" />
      ) : channels.isError ? (
        <p className="lt-pageshell-note" role="alert">{messageOf(channels.error)}</p>
      ) : mine.length === 0 ? (
        <p className="lt-pageshell-note">你还没有加入频道。</p>
      ) : (
        mine.map(c => (
          <SettingRow key={c.id} label={`# ${c.name}`}>
            {ids => (
              <Select
                id={ids.controlId}
                value={c.notify ?? 'mentions'}
                options={LEVELS}
                onChange={notify => setLevel.mutate({ channelId: c.id, notify })}
              />
            )}
          </SettingRow>
        ))
      )}
    </PageSection>
  );
}

const PERMISSION_TEXT: Record<PermissionState, string> = {
  granted: '已开启',
  default: '未决定',
  denied: '已拒绝',
  unsupported: '浏览器不支持',
};

function permissionHelp(p: PermissionState): string | undefined {
  if (p === 'denied') return '请在浏览器的站点设置里打开';
  if (p === 'default') return '有人 @你、或者设成"全部消息"的频道有新消息时提醒你';
  return undefined;
}
