// InviteDialog (ARCH §8.4; DESIGN §2.8 骨架): channel invites (opened from WP2's channel info column) and site
// invites (opened from the admin page) share the share dialog's skeleton, without "添加组内成员" and "成员":
// only the invite links, with the roles 管理员 / 成员. Mounted by the opener while open; [完成] and ✕ close it.
//
// InviteLinkSection: the same links block for a paper (role ≤ one's own), embedded by WP3's ShareDialog.
// It renders nothing for people who may not invite (viewers, commenters, editors while the admin turned
// limits.editorsCanInvite off): the share dialog is read-only for them. On an archived paper the owner still
// sees the active links to revoke them, with the generator disabled.

import { can, type Channel, type ProjectDetail, type ProjectRole } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { apiWith } from '../../app/api.ts';
import type { InviteDialogProps, InviteLinkSectionProps } from '../../app/contracts.ts';
import { qk } from '../../app/query.ts';
import { useMe, useSession } from '../../app/stores/session.ts';
import { Button, Dialog, Skeleton } from '../../app/ui/index.ts';
import { InviteLinks } from './invites/InviteLinks.tsx';
import { inviteRoleOptions } from './shared/roles.ts';
import './InviteDialog.css';

export function InviteDialog({ kind, targetId, onClose }: InviteDialogProps) {
  const me = useMe();
  const groupName = useSession(s => s.publicSettings?.site.groupName ?? 'labtex');
  const channels = useQuery({
    queryKey: qk.channels(),
    queryFn: async ({ signal }): Promise<Channel[]> => (await apiWith('GET /api/channels', {}, { signal })).channels,
    enabled: kind === 'channel',
  });
  const channel = kind === 'channel' ? (channels.data?.find(c => c.id === targetId) ?? null) : null;
  const title = kind === 'site' ? `邀请加入${groupName}` : `邀请加入 # ${channel?.name ?? '频道'}`;
  const canInvite = me?.siteRole === 'admin' || (kind === 'channel' && channel?.myRole === 'admin');
  const loading = kind === 'channel' && channels.isPending;

  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      size="md"
      data-testid="invite-dialog"
      footer={<Button variant="primary" onClick={onClose}>完成</Button>}
    >
      {loading ? (
        <Skeleton lines={3} label="正在加载" />
      ) : canInvite ? (
        <InviteLinks
          kind={kind}
          targetId={kind === 'site' ? null : targetId}
          roles={inviteRoleOptions(kind)}
          defaultRole="member"
          createBlocked={null}
          canManageAll
          placement="dialog"
          // A channel's link also reaches people already in the group (the 成员 tab adds them directly).
          title={kind === 'site' ? '邀请链接（发给要加入课题组的人）' : '邀请链接（可以发给组外的人）'}
        />
      ) : (
        <p className="lt-invite-dialog-note">只有{kind === 'site' ? '管理员' : '频道管理员'}能邀请新成员。</p>
      )}
    </Dialog>
  );
}

export function InviteLinkSection({ targetId }: InviteLinkSectionProps) {
  const settings = useSession(s => s.publicSettings);
  const project = useQuery({
    queryKey: qk.project(targetId),
    queryFn: async ({ signal }): Promise<ProjectDetail> => (await apiWith('GET /api/projects/:projectId', { projectId: targetId }, { signal })).project,
  });
  if (project.isPending) return <Skeleton lines={2} label="正在加载" />;
  if (!project.data) return null;
  const p = project.data;
  const role: ProjectRole = p.myRole;
  const ctx = { archived: p.archived, editorsCanInvite: settings?.limits.editorsCanInvite ?? true };
  const canCreate = can(role, 'invite.create', ctx);
  // An archived paper takes no new links, but its owner can still see and revoke the old ones (members.manage).
  if (!canCreate && !can(role, 'members.manage', ctx)) return null;

  // DESIGN §2.8: the admin's collaborator limit counts explicit members only (not the owner, not the channel).
  const max = settings?.limits.maxCollaboratorsPerProject ?? 0;
  const explicit = p.members.filter(m => m.source === 'explicit' && m.role !== 'owner').length;
  const blocked = !canCreate ? '论文已归档，不能生成新的邀请链接'
    : max > 0 && explicit >= max ? `已达管理员设定的上限（${max} 位）`
    : null;
  const roles = inviteRoleOptions('project', role);
  const defaultRole = roles.some(r => r.value === 'editor') ? 'editor' : (roles[0]?.value ?? 'viewer');

  return (
    <InviteLinks
      kind="project"
      targetId={targetId}
      roles={roles}
      defaultRole={defaultRole}
      createBlocked={blocked}
      canManageAll={role === 'owner'}
      placement="dialog"
      title="邀请链接（发给组外的人）"
    />
  );
}
