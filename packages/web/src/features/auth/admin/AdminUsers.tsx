// /admin/users (成员, DESIGN §2.9): every account, disabled ones included. Rows 48 high:
//   头像 / 名字 / 用户名 / 站点角色 / 最后在线 (green dot + "在线" while online) / 项目数 / 状态 / ⋯
// The ⋯ menu: 设为管理员 · 升为成员 (guests) · 停用 (confirmed; ends every session at once) · 重置密码 (a
// 16-character temporary password shown once in a small dialog, with [复制]). Two more items undo the first
// ones, which DESIGN does not list but the page needs: 改为成员 (an admin back to member) and 恢复启用.
// The server refuses demoting or disabling the last admin and the admin themselves (409, shown as a toast).

import type { AdminUserView, SiteRole } from '@labtex/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal } from 'lucide-react';
import { useState } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { useMe, useSession } from '../../../app/stores/session.ts';
import { Avatar, Button, Dialog, IconButton, Menu, Skeleton, toast, Tooltip, type MenuEntry } from '../../../app/ui/index.ts';
import { copyText, messageOf } from '../shared/errors.ts';
import { formatDateTime, formatRelative } from '../shared/format.ts';
import { PageSection } from '../shared/PageShell.tsx';
import { SITE_ROLE_LABELS } from '../shared/roles.ts';

type Pending = { kind: 'disable'; user: AdminUserView } | { kind: 'reset'; user: AdminUserView };

export function AdminUsers() {
  const qc = useQueryClient();
  const me = useMe();
  const query = useQuery({
    queryKey: qk.adminUsers(),
    queryFn: async ({ signal }) => (await apiWith('GET /api/admin/users', {}, { signal })).users,
  });
  const [pending, setPending] = useState<Pending | null>(null);

  const replace = (user: AdminUserView) => {
    qc.setQueryData<AdminUserView[]>(qk.adminUsers(), list => list?.map(u => (u.id === user.id ? user : u)));
    // The rest of the app reads names and roles from the session store.
    const { email: _e, createdAt: _c, projectCount: _p, ...summary } = user;
    useSession.getState().upsertUser(summary);
  };

  const patch = useMutation({
    mutationFn: (v: { user: AdminUserView; body: { siteRole?: SiteRole; disabled?: boolean } }) =>
      api('PATCH /api/admin/users/:userId', { userId: v.user.id }, v.body),
    onSuccess: (res, v) => {
      replace(res.user);
      toast({ message: successText(v.user, v.body), kind: 'success' });
    },
    onError: err => toast({ message: messageOf(err), kind: 'error' }),
  });

  if (query.isPending) return <Skeleton lines={6} label="正在加载成员" />;
  if (query.isError) {
    return (
      <div className="lt-adminpage-error" role="alert">
        <span>{messageOf(query.error)}</span>
        <Button size="sm" onClick={() => void query.refetch()}>重试</Button>
      </div>
    );
  }

  const menuFor = (u: AdminUserView): MenuEntry[] => {
    const self = u.id === me?.id;
    const items: MenuEntry[] = [];
    const set = (body: { siteRole?: SiteRole; disabled?: boolean }) => () => patch.mutate({ user: u, body });
    if (u.siteRole !== 'admin') items.push({ id: 'admin', label: '设为管理员', onSelect: set({ siteRole: 'admin' }) });
    if (u.siteRole === 'guest') items.push({ id: 'member', label: '升为成员', onSelect: set({ siteRole: 'member' }) });
    if (u.siteRole === 'admin' && !self) items.push({ id: 'demote', label: '改为成员', onSelect: set({ siteRole: 'member' }) });
    if (!self) {
      items.push({ id: 'reset', label: '重置密码', onSelect: () => setPending({ kind: 'reset', user: u }) });
      items.push({ type: 'separator' });
      if (u.disabled) items.push({ id: 'enable', label: '恢复启用', onSelect: set({ disabled: false }) });
      else items.push({ id: 'disable', label: '停用', danger: true, onSelect: () => setPending({ kind: 'disable', user: u }) });
    }
    return items;
  };

  const users = query.data;
  return (
    <PageSection title="成员" description={`共 ${users.length} 人。`}>
      <div className="lt-table-scroll">
        <table className="lt-table lt-adminpage-users">
          <thead>
            <tr>
              <th scope="col"><span className="lt-visually-hidden">头像</span></th>
              <th scope="col">名字</th>
              <th scope="col">用户名</th>
              <th scope="col">站点角色</th>
              <th scope="col">最后在线</th>
              <th scope="col" data-num="">项目数</th>
              <th scope="col">状态</th>
              <th scope="col"><span className="lt-visually-hidden">操作</span></th>
            </tr>
          </thead>
          <tbody>
            {users.map(u => {
              const items = menuFor(u);
              return (
                <tr key={u.id} data-testid={`admin-user-${u.id}`}>
                  <td><Avatar user={{ name: u.displayName, colorIndex: u.colorIndex }} size={32} decorative /></td>
                  <td className="lt-adminpage-trunc" data-col="name"><span className="lt-adminpage-name" title={u.displayName}>{u.displayName}</span></td>
                  <td className="lt-table-muted lt-adminpage-trunc" data-col="username"><span title={u.username}>{u.username}</span></td>
                  <td className="lt-adminpage-nowrap">{SITE_ROLE_LABELS[u.siteRole]}</td>
                  <td className="lt-adminpage-nowrap"><LastSeen user={u} /></td>
                  <td data-num="">{u.projectCount}</td>
                  <td>{u.disabled ? <span className="lt-chip" data-tone="danger">已停用</span> : <span className="lt-chip">正常</span>}</td>
                  <td>
                    {items.length > 0 && (
                      <Menu items={items} label={`${u.displayName} 的操作`} placement="bottom-end">
                        <IconButton size="sm" label={`${u.displayName} 的操作`} icon={<MoreHorizontal />} menu disabled={patch.isPending} />
                      </Menu>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pending?.kind === 'disable' && (
        <DisableDialog
          user={pending.user}
          busy={patch.isPending}
          onCancel={() => setPending(null)}
          onConfirm={() => patch.mutate({ user: pending.user, body: { disabled: true } }, { onSettled: () => setPending(null) })}
        />
      )}
      {pending?.kind === 'reset' && <ResetPasswordDialog user={pending.user} onClose={() => setPending(null)} />}
    </PageSection>
  );
}

function successText(u: AdminUserView, body: { siteRole?: SiteRole; disabled?: boolean }): string {
  if (body.disabled === true) return `已停用 ${u.displayName}`;
  if (body.disabled === false) return `已恢复 ${u.displayName}`;
  return `${u.displayName} 现在是${SITE_ROLE_LABELS[body.siteRole!]}`;
}

function LastSeen({ user }: { user: AdminUserView }) {
  if (user.online) return <span className="lt-adminpage-online">在线</span>;
  if (user.lastSeenAt === null) return <span className="lt-table-muted">—</span>;
  return (
    <Tooltip content={formatDateTime(user.lastSeenAt)}>
      <span tabIndex={0}>{formatRelative(user.lastSeenAt)}</span>
    </Tooltip>
  );
}

function DisableDialog({ user, busy, onCancel, onConfirm }: { user: AdminUserView; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Dialog
      open
      size="sm"
      title={`停用 ${user.displayName}？`}
      onClose={onCancel}
      footer={
        <>
          <Button onClick={onCancel}>取消</Button>
          <Button variant="danger" loading={busy} onClick={onConfirm}>停用</Button>
        </>
      }
    >
      <p className="lt-adminpage-dialog-text">停用后他的全部登录会话立即失效，也不能再登录。以后可以在这里恢复启用。</p>
    </Dialog>
  );
}

/** Reset password: confirm, then the temporary password once (DESIGN §2.9: mono 16/24 + [复制]). */
function ResetPasswordDialog({ user, onClose }: { user: AdminUserView; onClose: () => void }) {
  const reset = useMutation({
    mutationFn: () => api('POST /api/admin/users/:userId/reset-password', { userId: user.id }),
    onError: err => toast({ message: messageOf(err), kind: 'error' }),
  });
  const temp = reset.data?.tempPassword ?? null;
  return (
    <Dialog
      open
      size="sm"
      title={temp ? '临时密码' : `重置 ${user.displayName} 的密码？`}
      onClose={onClose}
      footer={
        temp ? (
          <Button variant="primary" onClick={onClose}>完成</Button>
        ) : (
          <>
            <Button onClick={onClose}>取消</Button>
            <Button variant="danger" loading={reset.isPending} onClick={() => reset.mutate()}>重置密码</Button>
          </>
        )
      }
    >
      {temp ? (
        <>
          <div className="lt-adminpage-temp">
            <span className="lt-adminpage-temp-value" data-testid="admin-temp-password">{temp}</span>
            <Button
              onClick={async () => {
                if (await copyText(temp)) toast({ id: 'temp-copied', message: '已复制临时密码', kind: 'success' });
                else toast({ message: '没能复制，请手动选中复制', kind: 'error' });
              }}
            >
              复制
            </Button>
          </div>
          <p className="lt-adminpage-dialog-text">把它私下发给对方；对方用它登录后必须改密码，他的其他登录设备会被退出。这个密码只显示这一次。</p>
        </>
      ) : (
        <p className="lt-adminpage-dialog-text">会生成一个临时密码，{user.displayName} 现有的登录会全部退出。</p>
      )}
    </Dialog>
  );
}
