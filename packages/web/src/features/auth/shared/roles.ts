// Role names and the one-line explanations shown next to them (DESIGN §2.1 角色说明文案, §2.8 role menus,
// §2.9 成员). Project roles reuse the RoleBadge labels of app/ui.

import { PROJECT_ROLE_RANK, type ChannelRole, type InviteKind, type ProjectRole, type SiteRole } from '@labtex/shared';
import { ROLE_LABELS } from '../../../app/ui/index.ts';

/** DESIGN §2.1, phrased for "what this invite lets you do". */
export const PROJECT_ROLE_DESCRIPTIONS: Readonly<Record<ProjectRole, string>> = {
  owner: '全部权限，另外可以管理成员和邀请、归档或删除论文。',
  editor: '可以修改正文和文件、编译、解决批注、恢复历史版本。',
  commenter: '正文只读；可以加批注、回复批注。',
  viewer: '只能看正文、PDF 和批注。',
};

export const SITE_ROLE_LABELS: Readonly<Record<SiteRole, string>> = { admin: '管理员', member: '成员', guest: '访客' };

/** Site invites (admin page) and channel invites (channel info column) grant admin or member. */
const SITE_INVITE_DESCRIPTIONS = {
  admin: '可以修改运行参数、管理成员和邀请。',
  member: '可以加入频道、新建论文。',
} as const;
const CHANNEL_INVITE_DESCRIPTIONS = {
  admin: '可以管理频道的成员、话题和邀请。',
  member: '可以在频道里发言、新建话题。',
} as const;

export interface RoleOption { value: string; label: string; description: string }

const PROJECT_INVITE_ROLES = ['editor', 'commenter', 'viewer'] as const;

const CHANNEL_ROLE_RANK: Readonly<Record<ChannelRole, number>> = { member: 1, admin: 2 };
/** The server's order (auth/users.ts SITE_ROLE_RANK). */
const SITE_ROLE_RANK: Readonly<Record<SiteRole, number>> = { guest: 0, member: 1, admin: 2 };

/** The roles an invite of `kind` can grant, highest first; project invites at most `maxProjectRole`. */
export function inviteRoleOptions(kind: InviteKind, maxProjectRole: ProjectRole | null = 'owner'): RoleOption[] {
  if (kind === 'project') {
    const max = maxProjectRole ? PROJECT_ROLE_RANK[maxProjectRole] : 0;
    return PROJECT_INVITE_ROLES.filter(r => PROJECT_ROLE_RANK[r] <= max)
      .map(r => ({ value: r, label: ROLE_LABELS[r], description: PROJECT_ROLE_DESCRIPTIONS[r] }));
  }
  const text = kind === 'site' ? SITE_INVITE_DESCRIPTIONS : CHANNEL_INVITE_DESCRIPTIONS;
  return (['admin', 'member'] as const).map(r => ({ value: r, label: SITE_ROLE_LABELS[r], description: text[r] }));
}

/** Label of any invite role string ('editor' → 编辑者, 'admin' → 管理员). */
export function roleLabel(role: string): string {
  if (role in ROLE_LABELS) return ROLE_LABELS[role as ProjectRole];
  if (role in SITE_ROLE_LABELS) return SITE_ROLE_LABELS[role as SiteRole];
  return role;
}

/** The invite page's description of what the invited role allows. */
export function roleDescription(kind: InviteKind, role: string): string {
  if (kind === 'project') return PROJECT_ROLE_DESCRIPTIONS[role as ProjectRole] ?? '';
  const text = kind === 'site' ? SITE_INVITE_DESCRIPTIONS : CHANNEL_INVITE_DESCRIPTIONS;
  return text[role as keyof typeof text] ?? '';
}

/**
 * Whether the role the viewer already has in the target includes what the invite grants. Accepting only ever
 * raises a role (ARCH §4.2 只升不降), so a lower current role still has something to accept: a viewer sent
 * an editor link, a channel member sent an admin link. Unknown role strings count as covered.
 */
export function roleCovers(kind: InviteKind, current: string, invited: string): boolean {
  const rank: Readonly<Record<string, number>> =
    kind === 'project' ? PROJECT_ROLE_RANK : kind === 'channel' ? CHANNEL_ROLE_RANK : SITE_ROLE_RANK;
  const have = rank[current];
  const offered = rank[invited];
  return have === undefined || offered === undefined || have >= offered;
}

const targetPhrase = (kind: InviteKind) => (kind === 'project' ? '这篇论文' : kind === 'channel' ? '这个频道' : '课题组');

/** "你已经是这篇论文的编辑者" / "…这个频道的成员" / "…课题组的管理员" (DESIGN §2.1 已经是成员). */
export function alreadyMemberText(kind: InviteKind, role: string): string {
  return `你已经是${targetPhrase(kind)}的${roleLabel(role)}`;
}

/** Above [接受邀请] when it raises a role: "你现在是这篇论文的查看者，接受后成为编辑者。" */
export function upgradeText(kind: InviteKind, current: string, invited: string): string {
  return `你现在是${targetPhrase(kind)}的${roleLabel(current)}，接受后成为${roleLabel(invited)}。`;
}
