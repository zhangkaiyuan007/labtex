// The "邀请链接" block of DESIGN §2.8, shared by the paper's share dialog (InviteLinkSection), the channel and
// site invite dialog (InviteDialog) and the admin page's 邀请 section:
//
//   角色 [编辑者 ▾]   有效期 [7 天 ▾]   可用次数 [不限 ▾]
//   备注 [给王五的____________]  [生成链接]
//   [https://…/invite/Xk3f…                    ] [复制]      only right after generating
//   这个链接只显示这一次，关掉对话框后就看不到了。
//   有效链接（2）
//   ✎ 编辑者 · 剩 6 天 · 已用 1 次 · 给王五的     [重新生成] [撤销]
//
// The server keeps only the token's hash (ARCH §0.4, §4.2), so a URL exists only in the response that created
// it: it is shown once here and copied right away (toast "已复制邀请链接"); the list has no [复制], only
// [重新生成] (create with the same role, note, remaining lifetime and uses, then revoke the old link — in that
// order, so a refused create leaves the old link working) and [撤销].

import { HttpError, type InviteKind, type InviteView } from '@labtex/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, KeyRound, MessageSquare, Pencil, Shield, User, type LucideIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { useMe, useSession } from '../../../app/stores/session.ts';
import { Button, Input, Skeleton, toast } from '../../../app/ui/index.ts';
import { FieldError, MenuSelect, Select } from '../shared/controls.tsx';
import { copyText, messageOf } from '../shared/errors.ts';
import type { RoleOption } from '../shared/roles.ts';
import {
  defaultExpiry, describeInvite, expiryHours, expiryOptions, isoDate, lastExpiryDate, maxUses, regenerateRequest, USES_OPTIONS,
  type ExpiryChoice, type UsesChoice,
} from './inviteForm.ts';
import './InviteLinks.css';

const ROLE_ICONS: Record<string, LucideIcon> = {
  owner: KeyRound, editor: Pencil, commenter: MessageSquare, viewer: Eye, admin: Shield, member: User,
};

export interface InviteLinksProps {
  kind: InviteKind;
  targetId: number | null;
  /** Grantable roles, highest first. */
  roles: readonly RoleOption[];
  defaultRole: string;
  /** Why links cannot be generated right now (e.g. the collaborator limit); null when they can. */
  createBlocked: string | null;
  /** May revoke and regenerate links that others created (project owner, channel or site admin). */
  canManageAll: boolean;
  /** Where the block lives, for the "shown only once" sentence. */
  placement: 'dialog' | 'page';
  /** Heading of the generator; the share dialog's "邀请链接（发给组外的人）". */
  title?: string;
}

const NOTE_MAX = 200;

export function InviteLinks({ kind, targetId, roles, defaultRole, createBlocked, canManageAll, placement, title }: InviteLinksProps) {
  const qc = useQueryClient();
  const me = useMe();
  // limits.inviteMaxHours (the default until the public settings arrive).
  const maxHours = useSession(s => s.publicSettings?.limits.inviteMaxHours ?? 720);
  const key = qk.invites(kind, targetId);
  const ids = useId();

  const [role, setRole] = useState(defaultRole);
  const [chosenExpiry, setExpiry] = useState<ExpiryChoice>(() => defaultExpiry(maxHours));
  const lifetimes = expiryOptions(maxHours);
  // The admin may lower the maximum while this is open (settings.updated): a preset no longer offered falls back.
  const expiry = lifetimes.some(o => o.value === chosenExpiry) ? chosenExpiry : defaultExpiry(maxHours);
  const [customDate, setCustomDate] = useState('');
  const [uses, setUses] = useState<UsesChoice>('unlimited');
  const [customUses, setCustomUses] = useState('');
  const [note, setNote] = useState('');
  const [generated, setGenerated] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const list = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) =>
      (await apiWith('GET /api/invites', {}, { signal }, { kind, ...(targetId === null ? {} : { targetId }) })).invites,
  });

  const showNew = async (url: string) => {
    setGenerated(url);
    if (await copyText(url)) toast({ id: 'invite-copied', message: '已复制邀请链接', kind: 'success' });
  };

  const create = useMutation({
    mutationFn: async () => {
      const hours = expiryHours(expiry, customDate, maxHours);
      if (!hours.ok) throw new HttpError('invalid', hours.error);
      const count = maxUses(uses, customUses);
      if (!count.ok) throw new HttpError('invalid', count.error);
      return api('POST /api/invites', {}, {
        kind, ...(targetId === null ? {} : { targetId }), role, expiresInHours: hours.value, maxUses: count.value,
        ...(note.trim() ? { note: note.trim().slice(0, NOTE_MAX) } : {}),
      });
    },
    onMutate: () => setFormError(null),
    onSuccess: async res => {
      setNote('');
      await showNew(res.url);
      await qc.invalidateQueries({ queryKey: key });
    },
    onError: err => setFormError(messageOf(err)),
  });

  const revoke = useMutation({
    mutationFn: (inv: InviteView) => api('DELETE /api/invites/:inviteId', { inviteId: inv.id }),
    onSuccess: async () => {
      toast({ message: '已撤销邀请链接' });
      await qc.invalidateQueries({ queryKey: key });
    },
    onError: err => toast({ message: messageOf(err), kind: 'error' }),
  });

  const regenerate = useMutation({
    mutationFn: async (inv: InviteView) => {
      const created = await api('POST /api/invites', {}, regenerateRequest(inv, maxHours));
      try {
        await api('DELETE /api/invites/:inviteId', { inviteId: inv.id });
        return { url: created.url, revokeError: null };
      } catch (err) {
        return { url: created.url, revokeError: err };
      }
    },
    onSuccess: async ({ url, revokeError }) => {
      await showNew(url);
      if (revokeError !== null) toast({ message: `新链接已生成，但旧链接没能撤销：${messageOf(revokeError)}`, kind: 'error' });
      await qc.invalidateQueries({ queryKey: key });
    },
    onError: async err => {
      toast({ message: messageOf(err), kind: 'error' });
      await qc.invalidateQueries({ queryKey: key });
    },
  });

  const blocked = createBlocked !== null;
  const active = list.data ?? [];

  return (
    <div className="lt-invites">
      {title && <h3 className="lt-invites-title">{title}</h3>}
      <div className="lt-invites-form">
        <div className="lt-invites-row">
          <span className="lt-invites-field">
            <span className="lt-invites-label" id={`${ids}-role`}>角色</span>
            <MenuSelect label="角色" value={role} options={roles} onChange={setRole} disabled={blocked} width={280} />
          </span>
          <span className="lt-invites-field">
            <label className="lt-invites-label" htmlFor={`${ids}-expiry`}>有效期</label>
            <Select id={`${ids}-expiry`} className="lt-invites-select" value={expiry} options={lifetimes} onChange={setExpiry} disabled={blocked} />
            {expiry === 'custom' && (
              <Input
                type="date"
                aria-label="过期日期"
                className="lt-invites-date"
                value={customDate}
                min={isoDate(Date.now())}
                max={lastExpiryDate(maxHours)}
                onChange={e => setCustomDate(e.target.value)}
                disabled={blocked}
              />
            )}
          </span>
          <span className="lt-invites-field">
            <label className="lt-invites-label" htmlFor={`${ids}-uses`}>可用次数</label>
            <Select id={`${ids}-uses`} className="lt-invites-select" value={uses} options={USES_OPTIONS} onChange={setUses} disabled={blocked} />
            {uses === 'custom' && (
              <Input
                type="number"
                inputMode="numeric"
                min={1}
                aria-label="可用次数"
                className="lt-invites-count"
                value={customUses}
                onChange={e => setCustomUses(e.target.value)}
                disabled={blocked}
              />
            )}
          </span>
        </div>
        <div className="lt-invites-row">
          <label className="lt-invites-label" htmlFor={`${ids}-note`}>备注</label>
          <Input
            id={`${ids}-note`}
            className="lt-invites-note"
            value={note}
            maxLength={NOTE_MAX}
            placeholder="例如：给王五的"
            onChange={e => setNote(e.target.value)}
            disabled={blocked}
          />
          <Button variant="primary" onClick={() => create.mutate()} loading={create.isPending} disabled={blocked}>
            生成链接
          </Button>
        </div>
        {blocked && <p className="lt-invites-blocked">{createBlocked}</p>}
        {formError && <FieldError>{formError}</FieldError>}
        {generated && (
          <div className="lt-invites-generated">
            <div className="lt-invites-url-row">
              <Input readOnly aria-label="邀请链接" className="lt-invites-url" value={generated} onFocus={e => e.currentTarget.select()} />
              <Button
                size="md"
                onClick={async () => {
                  if (await copyText(generated)) toast({ id: 'invite-copied', message: '已复制邀请链接', kind: 'success' });
                  else toast({ message: '没能复制，请手动选中链接复制', kind: 'error' });
                }}
              >
                复制
              </Button>
            </div>
            <p className="lt-invites-once">
              {placement === 'dialog' ? '这个链接只显示这一次，关掉对话框后就看不到了。' : '这个链接只显示这一次，离开这个页面后就看不到了。'}
            </p>
          </div>
        )}
      </div>

      <section className="lt-invites-active" aria-labelledby={`${ids}-active`}>
        <h3 className="lt-invites-title" id={`${ids}-active`}>有效链接（{active.length}）</h3>
        {list.isPending && <Skeleton lines={2} label="正在加载邀请链接" />}
        {list.isError && <p className="lt-invites-empty">{messageOf(list.error)}</p>}
        {list.isSuccess && active.length === 0 && <p className="lt-invites-empty">没有有效的邀请链接。</p>}
        <ul className="lt-invites-list">
          {active.map(inv => {
            const Icon = ROLE_ICONS[inv.role] ?? User;
            const mine = me !== null && inv.createdBy === me.id;
            const manage = canManageAll || mine;
            const busy = (revoke.isPending && revoke.variables?.id === inv.id) || (regenerate.isPending && regenerate.variables?.id === inv.id);
            return (
              <li key={inv.id} className="lt-invites-item">
                <Icon className="lt-invites-item-icon" aria-hidden="true" />
                <span className="lt-invites-item-text">{describeInvite(inv)}</span>
                {manage && (
                  <span className="lt-invites-item-actions">
                    <Button size="sm" variant="ghost" disabled={blocked || busy} onClick={() => regenerate.mutate(inv)}>重新生成</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => revoke.mutate(inv)}>撤销</Button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
