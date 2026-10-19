// Roles, actions and the permission rules of ARCH §4.3, as pure functions over plain data.
//
// AccessService (server, WP0) looks the inputs up in the database and caches them; everything that
// decides *whether* something is allowed lives here, so the server, the web UI (hiding buttons) and the
// table-driven permission tests all read the same rules.
//
// No import of settings.ts: every feature that calls can() would otherwise carry the admin-only settings
// metadata and schemas into its bundle (the PDF chunk budget, D1). The two switch defaults below are literals,
// and permissions.test.ts asserts that they equal DEFAULT_RUNTIME_SETTINGS.

import type {
  ChannelAction, ChannelProjectRole, ChannelRole, ChannelVisibility, ProjectAction, ProjectRole, SiteRole, TopicKind,
} from './types.ts';

// ---------------------------------------------------------------------------------------------------
// Project roles
// ---------------------------------------------------------------------------------------------------

export const PROJECT_ROLES = ['viewer', 'commenter', 'editor', 'owner'] as const satisfies readonly ProjectRole[];

/** rank：viewer 1 < commenter 2 < editor 3 < owner 4 */
export const PROJECT_ROLE_RANK: Readonly<Record<ProjectRole, number>> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };

export function roleAtLeast(role: ProjectRole | null | undefined, min: ProjectRole): boolean {
  return role != null && PROJECT_ROLE_RANK[role] >= PROJECT_ROLE_RANK[min];
}

/** The higher of two roles; null only when both are null. */
export function maxProjectRole(a: ProjectRole | null, b: ProjectRole | null): ProjectRole | null {
  if (a === null) return b;
  if (b === null) return a;
  return PROJECT_ROLE_RANK[a] >= PROJECT_ROLE_RANK[b] ? a : b;
}

/** Inputs of the "effective project role" algorithm (§4.3), as AccessService reads them from the DB. */
export interface ProjectRoleInputs {
  projectDeleted: boolean;                 // projects.deleted_at IS NOT NULL
  userDisabled: boolean;                   // users.disabled_at IS NOT NULL
  siteRole: SiteRole;
  explicitRole: ProjectRole | null;        // project_members.role
  channelRole: ChannelProjectRole;         // projects.channel_role
  channelArchived: boolean;                // the project's channel
  isChannelMember: boolean;                // user is a member of the project's channel
}

/**
 * 有效项目角色 (§4.3), in order: deleted project or disabled user → null; site admin → owner (the caller
 * writes the daily 'admin.override' audit row); otherwise max(explicit, derived), where only non-guest
 * members of a non-archived channel derive `channelRole` — joining a channel opens its papers, but a
 * guest only ever has the roles granted to them explicitly.
 */
export function effectiveProjectRole(i: ProjectRoleInputs): ProjectRole | null {
  if (i.projectDeleted || i.userDisabled) return null;
  if (i.siteRole === 'admin') return 'owner';
  const derived =
    i.siteRole !== 'guest' && i.channelRole !== 'none' && !i.channelArchived && i.isChannelMember ? i.channelRole : null;
  return maxProjectRole(i.explicitRole, derived);
}

// ---------------------------------------------------------------------------------------------------
// Project actions
// ---------------------------------------------------------------------------------------------------

export const PROJECT_ACTIONS = [
  'project.read', 'collab.connect', 'compile.run', 'compile.stop', 'comment.read', 'comment.write', 'comment.moderate',
  'file.write', 'settings.compile', 'history.write', 'invite.create', 'members.manage', 'project.admin', 'shell.full',
] as const satisfies readonly ProjectAction[];

/** 项目权限矩阵 (§4.3): the lowest role allowed to perform each action. */
export const PROJECT_ACTION_MIN_ROLE: Readonly<Record<ProjectAction, ProjectRole>> = {
  'project.read': 'viewer',
  'collab.connect': 'viewer',
  'compile.run': 'viewer',
  'compile.stop': 'editor',
  'comment.read': 'viewer',
  'comment.write': 'commenter',
  'comment.moderate': 'editor',
  'file.write': 'editor',
  'settings.compile': 'editor',
  'history.write': 'editor',
  'invite.create': 'editor',      // editor only while settings.limits.editorsCanInvite（✓*）
  'members.manage': 'owner',
  'project.admin': 'owner',
  'shell.full': 'owner',          // and only while settings.compile.allowFullShellEscape
};

/** 归档项目只读: what an archived project refuses even to its owner. compile.run and project.admin stay. */
export const ARCHIVED_DENIED_ACTIONS: ReadonlySet<ProjectAction> = new Set<ProjectAction>([
  'file.write', 'settings.compile', 'history.write', 'invite.create',
]);

export interface ProjectCanContext {
  archived?: boolean;               // projects.archived_at IS NOT NULL; default false
  editorsCanInvite?: boolean;       // settings.limits.editorsCanInvite; default CAN_DEFAULTS (= DEFAULT_RUNTIME_SETTINGS, true)
  allowFullShellEscape?: boolean;   // settings.compile.allowFullShellEscape; default CAN_DEFAULTS (= DEFAULT_RUNTIME_SETTINGS, false)
}

/** The defaults of the two site switches can() reads, equal to DEFAULT_RUNTIME_SETTINGS (asserted by permissions.test.ts). */
export const CAN_DEFAULTS = { editorsCanInvite: true, allowFullShellEscape: false } as const;

/**
 * May a user holding `role` perform `action`? `role` is the effective role (effectiveProjectRole /
 * AccessService.projectRole); null means no access at all. Omitted site switches take their default
 * runtime-settings value, so pass the live settings wherever they can differ.
 */
export function can(role: ProjectRole | null | undefined, action: ProjectAction, ctx: ProjectCanContext = {}): boolean {
  if (!roleAtLeast(role, PROJECT_ACTION_MIN_ROLE[action])) return false;
  if (ctx.archived && ARCHIVED_DENIED_ACTIONS.has(action)) return false;
  if (action === 'invite.create' && role === 'editor') {
    return ctx.editorsCanInvite ?? CAN_DEFAULTS.editorsCanInvite;
  }
  if (action === 'shell.full') {
    return ctx.allowFullShellEscape ?? CAN_DEFAULTS.allowFullShellEscape;
  }
  return true;
}

/** A project invite may grant at most the inviter's own role (§4.4 #13), and never owner (transfer is #57). */
export function canGrantProjectRole(inviterRole: ProjectRole | null, granted: ProjectRole): boolean {
  return granted !== 'owner' && roleAtLeast(inviterRole, granted);
}

// ---------------------------------------------------------------------------------------------------
// Channel actions
// ---------------------------------------------------------------------------------------------------

/** The six identities of the channel matrix (§4.3). A guest who joined a channel counts as `member`. */
export type ChannelIdentity =
  | 'nonmember-public' | 'nonmember-private' | 'guest-nonmember' | 'member' | 'channel-admin' | 'site-admin';

export const CHANNEL_IDENTITIES = [
  'nonmember-public', 'nonmember-private', 'guest-nonmember', 'member', 'channel-admin', 'site-admin',
] as const satisfies readonly ChannelIdentity[];

export const CHANNEL_ACTIONS = [
  'channel.read', 'channel.join', 'message.post', 'message.editOwn', 'message.deleteOwn', 'message.moderate',
  'topic.manage', 'channel.manage',
] as const satisfies readonly ChannelAction[];

/**
 * A cell of the channel matrix: true ✓, false ✗, 'own' = only on topics the user created, null = "—"
 * (not applicable: joining a channel you are in, editing messages in a channel you cannot post to).
 * `can` treats null as not allowed.
 */
export type ChannelRuleCell = boolean | 'own' | null;

/** 频道权限矩阵 (§4.3), column for column. */
export const CHANNEL_ACTION_RULES: Readonly<Record<ChannelAction, Readonly<Record<ChannelIdentity, ChannelRuleCell>>>> = {
  'channel.read':      { 'nonmember-public': true,  'nonmember-private': false, 'guest-nonmember': false, member: true,  'channel-admin': true, 'site-admin': true },
  'channel.join':      { 'nonmember-public': true,  'nonmember-private': false, 'guest-nonmember': false, member: null,  'channel-admin': null, 'site-admin': true },
  'message.post':      { 'nonmember-public': false, 'nonmember-private': false, 'guest-nonmember': false, member: true,  'channel-admin': true, 'site-admin': true },
  'message.editOwn':   { 'nonmember-public': null,  'nonmember-private': null,  'guest-nonmember': null,  member: true,  'channel-admin': true, 'site-admin': true },
  'message.deleteOwn': { 'nonmember-public': null,  'nonmember-private': null,  'guest-nonmember': null,  member: true,  'channel-admin': true, 'site-admin': true },
  'message.moderate':  { 'nonmember-public': false, 'nonmember-private': false, 'guest-nonmember': false, member: false, 'channel-admin': true, 'site-admin': true },
  'topic.manage':      { 'nonmember-public': false, 'nonmember-private': false, 'guest-nonmember': false, member: 'own', 'channel-admin': true, 'site-admin': true },
  'channel.manage':    { 'nonmember-public': false, 'nonmember-private': false, 'guest-nonmember': false, member: false, 'channel-admin': true, 'site-admin': true },
};

/**
 * Which column of the channel matrix applies. Site admins are always `site-admin`; members by their
 * channel role (guests included: a guest member counts as a member); non-members by guest status, then
 * by the channel's visibility.
 */
export function channelIdentity(p: {
  siteRole: SiteRole;
  visibility: ChannelVisibility;
  memberRole: ChannelRole | null;   // channel_members.role, null when not a member
}): ChannelIdentity {
  if (p.siteRole === 'admin') return 'site-admin';
  if (p.memberRole === 'admin') return 'channel-admin';
  if (p.memberRole === 'member') return 'member';
  if (p.siteRole === 'guest') return 'guest-nonmember';
  return p.visibility === 'public' ? 'nonmember-public' : 'nonmember-private';
}

/** `ownTopic`: for topic.manage, whether the user created the topic in question. */
export function canChannel(identity: ChannelIdentity, action: ChannelAction, ctx: { ownTopic?: boolean } = {}): boolean {
  const cell = CHANNEL_ACTION_RULES[action][identity];
  return cell === 'own' ? ctx.ownTopic === true : cell === true;
}

/** 建新频道: admins always; members while settings.limits.membersCanCreateChannels; guests never. */
export function canCreateChannel(siteRole: SiteRole, membersCanCreateChannels: boolean): boolean {
  return siteRole === 'admin' || (siteRole === 'member' && membersCanCreateChannels);
}

/** 建项目 (POST /api/projects, import): any non-guest; the per-user quota is checked separately. */
export function canCreateProject(siteRole: SiteRole): boolean {
  return siteRole !== 'guest';
}

/**
 * 论文话题的额外通道 (§4.3 topicAccess). Paper topics are also open to the paper's own members:
 * read with project role ≥ viewer, post with ≥ commenter, without joining the channel. Every other
 * topic follows the channel rules alone.
 */
export function topicAccessFor(
  kind: TopicKind,
  channel: { canRead: boolean; canPost: boolean },
  projectRole: ProjectRole | null,
): { canRead: boolean; canPost: boolean } {
  if (kind !== 'paper') return { canRead: channel.canRead, canPost: channel.canPost };
  return {
    canRead: channel.canRead || roleAtLeast(projectRole, 'viewer'),
    canPost: channel.canPost || roleAtLeast(projectRole, 'commenter'),
  };
}
