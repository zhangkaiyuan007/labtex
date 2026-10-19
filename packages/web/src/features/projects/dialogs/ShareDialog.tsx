// ShareDialog (DESIGN §2.8; ARCH §4.4 #55–57): add people of the group directly (owner only), invite
// links (WP1's InviteLinkSection, for whoever may create project invites), the member list with roles
// (owner: change, remove, transfer ownership; anyone: leave), and the default role of the channel's
// members. Viewers and commenters get the read-only version: the member list only.

import { can, type ChannelProjectRole, type ProjectDetail, type ProjectMember, type ProjectRole, type UserSummary } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal } from 'lucide-react';
import { lazy, Suspense, useId, useMemo, useState } from 'react';
import { api } from '../../../app/api.ts';
import type { AuthModule, ProjectDialogProps } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Avatar, Button, Dialog, Input, Menu, RoleBadge, ROLE_LABELS, Spinner, toast } from '../../../app/ui/index.ts';
import { channelsQuery, putProject, useProject } from '../data.ts';
import { errorText } from '../hooks.ts';
import { CHANNEL_ROLE_OPTIONS } from './ProjectSettingsDialog.tsx';
import { RolePicker, type RoleOption } from './fields.tsx';

const InviteLinkSection = lazy(async () => ({ default: (await import('../../auth/index.ts') as AuthModule).InviteLinkSection }));

type AddableRole = Exclude<ProjectRole, 'owner'>;
/** The roles one can give, with what each allows (DESIGN §2.8: the copy of §2.1, as WP1's invite page has it). */
export const ROLE_OPTIONS: ReadonlyArray<RoleOption<AddableRole>> = [
  { value: 'editor', label: ROLE_LABELS.editor, desc: '修改正文和文件、编译、解决批注、恢复历史版本' },
  { value: 'commenter', label: ROLE_LABELS.commenter, desc: '正文只读；可以加批注、回复批注' },
  { value: 'viewer', label: ROLE_LABELS.viewer, desc: '只能看正文、PDF 和批注' },
];

export function ShareDialog({ projectId, onClose }: ProjectDialogProps) {
  const project = useProject(projectId);
  return (
    <Dialog
      open
      onClose={onClose}
      size="md"
      title={project.data ? `共享《${project.data.name}》` : '共享'}
      data-testid="share-dialog"
      footer={<Button variant="primary" onClick={onClose}>完成</Button>}
    >
      {project.data ? <ShareBody project={project.data} /> : project.isError ? <p className="lt-pfield-error">{errorText(project.error)}</p> : <Spinner size={20} />}
    </Dialog>
  );
}

function ShareBody({ project: p }: { project: ProjectDetail }) {
  const qc = useQueryClient();
  const me = useSession(s => s.me);
  const users = useSession(s => s.users);
  const limits = useSession(s => s.publicSettings?.limits);
  const channels = useQuery(channelsQuery());
  const [transferTo, setTransferTo] = useState<UserSummary | null>(null);

  const ctx = { archived: p.archived, editorsCanInvite: limits?.editorsCanInvite };
  const canManage = can(p.myRole, 'members.manage', ctx);
  const canAdmin = can(p.myRole, 'project.admin', ctx) && !p.archived;
  const canInvite = can(p.myRole, 'invite.create', ctx);
  const explicitCount = p.members.filter(m => m.source === 'explicit' && m.role !== 'owner').length;
  const limit = limits?.maxCollaboratorsPerProject ?? 0;
  const atLimit = limit > 0 && explicitCount >= limit;
  const channelName = (channels.data ?? []).find(c => c.id === p.channelId)?.name ?? '';

  const refresh = async () => {
    const { project } = await api('GET /api/projects/:projectId', { projectId: p.id });
    putProject(qc, project);
  };

  const setRole = async (userId: number, role: AddableRole) => {
    try {
      await api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId }, { role });
      await refresh();
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const removeMember = async (m: ProjectMember) => {
    try {
      await api('DELETE /api/projects/:projectId/members/:userId', { projectId: p.id, userId: m.userId });
      if (m.userId === me?.id) {
        toast({ kind: 'success', message: `你已退出《${p.name}》` });
        navigate(links.projects());
        return;
      }
      await refresh();
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const transfer = async (u: UserSummary) => {
    try {
      const { project } = await api('POST /api/projects/:projectId/transfer', { projectId: p.id }, { userId: u.id });
      putProject(qc, project);
      toast({ kind: 'success', message: `已把所有权转给 ${u.displayName}` });
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const setChannelRole = async (channelRole: ChannelProjectRole) => {
    try {
      const { project } = await api('PATCH /api/projects/:projectId', { projectId: p.id }, { channelRole });
      putProject(qc, project);
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  return (
    <>
      {canManage && (
        <section className="lt-psection">
          <h3 className="lt-psection-title">添加组内成员<span className="lt-psection-aside">（只有所有者看得到）</span></h3>
          <AddMember project={p} disabled={atLimit} onAdd={async (u, role) => {
            await setRole(u.id, role);
          }} />
          {atLimit && <p className="lt-pfield-error">已达管理员设定的上限（{limit} 位）</p>}
        </section>
      )}

      {canInvite && (
        <section className="lt-psection">
          {/* The invite section brings its own heading (WP1's InviteLinks); only the limit note needs one here. */}
          {atLimit ? (
            <>
              <h3 className="lt-psection-title">邀请链接（发给组外的人）</h3>
              <p className="lt-pfield-error">已达管理员设定的上限（{limit} 位），不能再生成链接</p>
            </>
          ) : (
            <Suspense fallback={<Spinner size={16} />}>
              <InviteLinkSection kind="project" targetId={p.id} />
            </Suspense>
          )}
        </section>
      )}

      <hr className="lt-divider" />
      <section className="lt-psection">
        <h3 className="lt-psection-title">
          成员（{p.members.length}）
          {limit > 0 && <span className="lt-psection-aside">{explicitCount} / {limit} 位协作者（不含频道成员）</span>}
        </h3>
        <ul className="lt-members">
          {p.members.map(m => {
            const u = users.get(m.userId);
            const name = u?.displayName ?? `用户 ${m.userId}`;
            const isMe = m.userId === me?.id;
            const editable = canManage && m.source === 'explicit' && m.role !== 'owner';
            const menu = [
              ...(editable || (isMe && m.source === 'explicit' && m.role !== 'owner')
                ? [{ id: 'remove', label: isMe ? '退出这篇论文' : '移除', danger: true, onSelect: () => void removeMember(m) }]
                : []),
              ...(canAdmin && m.role !== 'owner' && u && u.siteRole !== 'guest'
                ? [{ id: 'transfer', label: '转让所有权', onSelect: () => setTransferTo(u) }]
                : []),
            ];
            return (
              <li key={m.userId} className="lt-member" data-testid={`member-${m.userId}`}>
                <Avatar user={{ name, colorIndex: u?.colorIndex ?? 0 }} size={32} />
                <span className="lt-member-name">
                  <span className="lt-member-display">{name}{isMe ? '（我）' : ''}</span>
                  <span className="lt-member-sub">
                    {u?.username ?? ''}
                    {u?.siteRole === 'guest' ? ' · 访客' : ''}
                    {m.source === 'channel' ? ` · 频道成员` : ''}
                  </span>
                </span>
                {editable ? (
                  <RolePicker
                    className="lt-member-role"
                    label={`${name} 的角色`}
                    value={m.role as AddableRole}
                    options={ROLE_OPTIONS}
                    onChange={role => void setRole(m.userId, role)}
                  />
                ) : (
                  <RoleBadge role={m.role} />
                )}
                {menu.length > 0 ? (
                  <Menu items={menu} label={`${name} 的操作`}>
                    <button type="button" className="lt-member-more" aria-label={`${name} 的更多操作`}>
                      <MoreHorizontal size={16} aria-hidden />
                    </button>
                  </Menu>
                ) : <span className="lt-member-more" aria-hidden />}
              </li>
            );
          })}
        </ul>
      </section>

      <hr className="lt-divider" />
      <div className="lt-pinline">
        <span className="lt-member-role-text">频道{channelName ? ` # ${channelName} ` : ''}的成员默认可以</span>
        {canAdmin ? (
          <RolePicker
            label="频道成员的默认权限"
            value={p.settings.channelRole}
            options={CHANNEL_ROLE_OPTIONS}
            onChange={(r: ChannelProjectRole) => void setChannelRole(r)}
          />
        ) : (
          <span className="lt-pfield-value">{CHANNEL_ROLE_OPTIONS.find(o => o.value === p.settings.channelRole)?.label}</span>
        )}
      </div>
      <p className="lt-pnote">{CHANNEL_ROLE_OPTIONS.find(o => o.value === p.settings.channelRole)?.desc}</p>

      {transferTo && (
        <Dialog
          open
          size="sm"
          title="转让所有权"
          onClose={() => setTransferTo(null)}
          footer={
            <>
              <Button onClick={() => setTransferTo(null)}>取消</Button>
              <Button
                variant="danger"
                onClick={() => {
                  const u = transferTo;
                  setTransferTo(null);
                  void transfer(u);
                }}
              >
                转让
              </Button>
            </>
          }
        >
          <p className="lt-pnote">把《{p.name}》的所有权转给 {transferTo.displayName}？你会变成编辑者。</p>
        </Dialog>
      )}
    </>
  );
}

/** Name search over the group's people who are not explicit members yet, a role, and [添加]. */
function AddMember({ project, disabled, onAdd }: {
  project: ProjectDetail; disabled: boolean; onAdd: (u: UserSummary, role: AddableRole) => Promise<void>;
}) {
  const users = useSession(s => s.users);
  const ids = useId();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<UserSummary | null>(null);
  const [role, setRole] = useState<AddableRole>('editor');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const explicit = new Set(project.members.filter(m => m.source === 'explicit').map(m => m.userId));
  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (needle === '') return [];
    return [...users.values()]
      .filter(u => !u.disabled && !explicit.has(u.id) && (u.displayName.toLowerCase().includes(needle) || u.username.toLowerCase().includes(needle)))
      .slice(0, 8);
  }, [q, users, project.members]);

  const choose = (u: UserSummary) => {
    setPicked(u);
    setQ(u.displayName);
    setOpen(false);
  };
  const add = async () => {
    if (!picked) return;
    setBusy(true);
    try {
      await onAdd(picked, role);
      setPicked(null);
      setQ('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lt-pinline">
      <div className="lt-picker">
        <Input
          role="combobox"
          aria-expanded={open && matches.length > 0}
          aria-controls={`${ids}-list`}
          aria-label="输入名字或用户名"
          placeholder="输入名字或用户名…"
          value={q}
          disabled={disabled}
          onChange={e => {
            setQ(e.currentTarget.value);
            setPicked(null);
            setOpen(true);
            setActive(0);
          }}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={e => {
            if (!open || matches.length === 0) return;
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => (i + 1) % matches.length); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => (i - 1 + matches.length) % matches.length); }
            else if (e.key === 'Enter') { e.preventDefault(); choose(matches[active]!); }
            else if (e.key === 'Escape') setOpen(false);
          }}
        />
        {open && matches.length > 0 && (
          <ul id={`${ids}-list`} className="lt-picker-list" role="listbox">
            {matches.map((u, i) => (
              <li
                key={u.id}
                role="option"
                aria-selected={i === active}
                className="lt-picker-option"
                onMouseDown={e => {
                  e.preventDefault();
                  choose(u);
                }}
              >
                <Avatar user={{ name: u.displayName, colorIndex: u.colorIndex }} size={20} decorative />
                {u.displayName}
                <span className="lt-member-sub">{u.username}{u.siteRole === 'guest' ? ' · 访客' : ''}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <RolePicker label="角色" value={role} options={ROLE_OPTIONS} onChange={setRole} disabled={disabled} className="lt-member-role" />
      <Button variant="primary" disabled={!picked || disabled} loading={busy} onClick={() => void add()}>添加</Button>
    </div>
  );
}
