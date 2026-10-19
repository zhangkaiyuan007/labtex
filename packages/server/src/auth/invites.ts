// Invites (ARCH §4.2 item 6, §3.3 invites / invite_uses, endpoints #13–17 and the redemption part of #4).
//
// - A token is 32 random bytes in base64url; only sha256(token) is stored, and the URL appears once, in the
//   response that created it. "Regenerate" in the UI is revoke + create.
// - Who may manage (create, list, revoke) invites of a target: site → site admins; channel → channel.manage;
//   project → invite.create (editors only while limits.editorsCanInvite), granting at most one's own role.
//   Revoking is also open to the invite's creator, and listing to the project's owner (members.manage).
// - Redemption (register #4, accept #17) is concurrency-safe: the use is counted by one conditional UPDATE
//   inside the transaction that also creates the user / grants the role (§4.2), so with max_uses = 1 two
//   concurrent registrations end in exactly one 200 and one 410. Roles only go up.
// - Invalid invites answer 410 `gone` with details.reason ∈ expired | revoked | used_up; an invite whose
//   project was deleted (or whose channel was archived) counts as revoked. The lookup of an invalid invite
//   discloses the inviter's name and nothing about the target.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { canGrantProjectRole, can, HttpError, roleAtLeast } from '@labtex/shared';
import type {
  ChannelRole, CreateInvite, GoneReason, InviteKind, InviteLookup, InviteView, ProjectRole, SiteRole, SystemEvent,
} from '@labtex/shared';
import type { BootConfig, Db, Deps, SessionInfo } from '../contracts.ts';
import { log } from '../log.ts';
import { audit } from './audit.ts';
import type { AuthCore } from './service.ts';
import { defaultColorIndex, getUser, SITE_ROLE_RANK } from './users.ts';
import { publishUserUpsert } from './visibility.ts';

export interface InviteRow {
  id: number;
  kind: InviteKind;
  channel_id: number | null;
  project_id: number | null;
  role: string;
  note: string | null;
  max_uses: number | null;
  use_count: number;
  expires_at: number;
  created_by: number;
  created_at: number;
  revoked_at: number | null;
}

const INVITE_COLUMNS = `id, kind, channel_id, project_id, role, note, max_uses, use_count, expires_at, created_by, created_at, revoked_at`;
const HOUR = 3_600_000;
/** The bootstrap admin invite (§4.2 item 1). */
export const BOOTSTRAP_INVITE_TTL_MS = 24 * HOUR;
/** The inviter shown for the bootstrap invite: there is no user yet. */
export const BOOTSTRAP_INVITER_NAME = 'labtex';

export function newInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function inviteUrl(config: Pick<BootConfig, 'publicUrl'>, token: string): string {
  return `${config.publicUrl.replace(/\/+$/, '')}/invite/${token}`;
}

export function getInvite(db: Db, id: number): InviteRow | null {
  return db.get<InviteRow>(`SELECT ${INVITE_COLUMNS} FROM invites WHERE id = ?`, id) ?? null;
}

export function findInviteByToken(db: Db, token: string): InviteRow | null {
  return db.get<InviteRow>(`SELECT ${INVITE_COLUMNS} FROM invites WHERE token_hash = ?`, hashInviteToken(token)) ?? null;
}

// =====================================================================================================
// Bootstrap invite (in memory; see AuthCore.bootstrapIfEmpty)
// =====================================================================================================

export class BootstrapInvite {
  readonly #now: () => number;
  #token: string | null = null;
  #expiresAt = 0;
  #used = false;

  constructor(now: () => number) {
    this.#now = now;
  }

  /** The current token, or a new one once the previous expired or was used. */
  issue(): string {
    if (this.#token === null || this.#used || this.#expiresAt <= this.#now()) {
      this.#token = newInviteToken();
      this.#expiresAt = this.#now() + BOOTSTRAP_INVITE_TTL_MS;
      this.#used = false;
    }
    return this.#token;
  }

  /**
   * Whether `token` is the bootstrap token (constant-time). It may be expired or used: the token stays
   * recognisable so that its lookup says so instead of "unknown".
   */
  matches(token: string): boolean {
    if (this.#token === null) return false;
    // Lengths in bytes: a non-ASCII character makes the UTF-8 buffer longer than the string, and
    // timingSafeEqual throws on buffers of different lengths.
    const given = Buffer.from(token);
    const own = Buffer.from(this.#token);
    return given.length === own.length && timingSafeEqual(given, own);
  }

  get expiresAt(): number {
    return this.#expiresAt;
  }

  expired(now = this.#now()): boolean {
    return this.#expiresAt <= now;
  }

  get used(): boolean {
    return this.#used;
  }

  consume(): void {
    this.#used = true;
  }
}

// =====================================================================================================
// State and views
// =====================================================================================================

/** Why an invite can no longer be used; null when it can. `ignoreUses`: the caller already holds a use. */
export function goneReason(db: Db, row: InviteRow, now: number, opts: { ignoreUses?: boolean } = {}): GoneReason | null {
  if (row.revoked_at !== null || targetGone(db, row)) return 'revoked';
  if (row.expires_at <= now) return 'expired';
  if (!opts.ignoreUses && row.max_uses !== null && row.use_count >= row.max_uses) return 'used_up';
  return null;
}

/** The invite's project was (soft-)deleted, or its channel archived or deleted. */
function targetGone(db: Db, row: InviteRow): boolean {
  if (row.kind === 'project') {
    const p = db.get<{ deleted_at: number | null }>(`SELECT deleted_at FROM projects WHERE id = ?`, row.project_id);
    return !p || p.deleted_at !== null;
  }
  if (row.kind === 'channel') {
    const c = db.get<{ archived_at: number | null }>(`SELECT archived_at FROM channels WHERE id = ?`, row.channel_id);
    return !c || c.archived_at !== null;
  }
  return false;
}

const GONE_MESSAGES: Record<GoneReason, string> = {
  expired: '邀请链接已过期',
  revoked: '邀请链接已失效',
  used_up: '邀请链接的使用次数已用完',
};

export function goneError(reason: GoneReason): HttpError {
  return new HttpError('gone', GONE_MESSAGES[reason], { reason });
}

function targetName(db: Db, row: Pick<InviteRow, 'kind' | 'channel_id' | 'project_id'>): string | null {
  if (row.kind === 'project') return db.get<{ name: string }>(`SELECT name FROM projects WHERE id = ?`, row.project_id)?.name ?? null;
  if (row.kind === 'channel') return db.get<{ name: string }>(`SELECT name FROM channels WHERE id = ?`, row.channel_id)?.name ?? null;
  return null;
}

export function toInviteView(db: Db, row: InviteRow): InviteView {
  return {
    id: row.id, kind: row.kind, targetId: row.project_id ?? row.channel_id ?? null, targetName: targetName(db, row), role: row.role,
    expiresAt: row.expires_at, maxUses: row.max_uses, useCount: row.use_count, createdBy: row.created_by, createdAt: row.created_at,
    revoked: row.revoked_at !== null, note: row.note,
  };
}

/** Where the client goes after a successful registration or acceptance (§4.2). */
export function redirectFor(row: Pick<InviteRow, 'kind' | 'channel_id' | 'project_id'>): string {
  if (row.kind === 'project') return `/p/${row.project_id}`;
  if (row.kind === 'channel') return `/c/${row.channel_id}`;
  return '/';
}

// =====================================================================================================
// Permissions
// =====================================================================================================

type InviteTarget = { kind: 'site' } | { kind: 'channel'; channelId: number } | { kind: 'project'; projectId: number };

function targetOf(kind: InviteKind, targetId: number | undefined | null): InviteTarget {
  if (kind === 'site') {
    if (targetId != null) throw new HttpError('invalid', '站点邀请没有目标', [{ path: ['targetId'], message: '站点邀请没有目标' }]);
    return { kind };
  }
  if (targetId == null) throw new HttpError('invalid', '缺少邀请目标', [{ path: ['targetId'], message: '缺少邀请目标' }]);
  return kind === 'channel' ? { kind, channelId: targetId } : { kind, projectId: targetId };
}

/**
 * Throws unless `session` may manage invites of the target: 404 when the target is invisible to them,
 * 403 when visible but not theirs to invite to. Returns the caller's project role for project targets.
 * `mode = 'list'` also lets a project owner in (members.manage) when invite.create is closed to everyone,
 * e.g. on an archived project, so its links can still be seen and revoked.
 */
function requireInviteManager(deps: Deps, session: SessionInfo, t: InviteTarget, mode: 'create' | 'list'): ProjectRole | null {
  if (t.kind === 'site') {
    if (session.user.siteRole !== 'admin') throw new HttpError('forbidden', '只有管理员能管理站点邀请');
    return null;
  }
  if (t.kind === 'channel') {
    deps.access.requireChannel(session.userId, t.channelId, 'channel.manage');
    return null;
  }
  if (mode === 'create') return deps.access.requireProject(session.userId, t.projectId, 'invite.create');
  const role = deps.access.projectRole(session.userId, t.projectId);
  if (!role) throw new HttpError('not_found', '论文不存在');
  const archived = deps.db.get<{ a: number | null }>(`SELECT archived_at AS a FROM projects WHERE id = ?`, t.projectId)?.a != null;
  const s = deps.settings.get();
  const ctx = { archived, editorsCanInvite: s.limits.editorsCanInvite };
  if (!can(role, 'invite.create', ctx) && !can(role, 'members.manage', ctx)) throw new HttpError('forbidden', '没有管理这篇论文邀请的权限');
  return role;
}

// =====================================================================================================
// Create, list, revoke
// =====================================================================================================

export function createInvite(core: AuthCore, session: SessionInfo, body: CreateInvite): { invite: InviteView; url: string } {
  const { deps } = core;
  const now = core.now();
  const target = targetOf(body.kind, body.targetId);
  const myRole = requireInviteManager(deps, session, target, 'create');
  const limits = deps.settings.get().limits;
  if (body.expiresInHours > limits.inviteMaxHours) {
    throw new HttpError('invalid', `有效期不能超过 ${limits.inviteMaxHours} 小时`,
      [{ path: ['expiresInHours'], message: `有效期不能超过 ${limits.inviteMaxHours} 小时` }]);
  }

  if (target.kind === 'project') {
    if (!canGrantProjectRole(myRole, body.role as ProjectRole)) {
      throw new HttpError('forbidden', '邀请的角色不能高于你自己的角色');
    }
    // DESIGN §2.8: at the admin's collaborator limit (explicit members, owner excluded) no new link either.
    const max = limits.maxCollaboratorsPerProject;
    if (max > 0) {
      const { n } = deps.db.get<{ n: number }>(
        `SELECT count(*) AS n FROM project_members WHERE project_id = ? AND role <> 'owner'`, target.projectId)!;
      if (n >= max) throw new HttpError('limit_reached', `已达管理员设定的上限（${max} 位）`, { limit: max });
    }
  }
  if (target.kind === 'channel') {
    const c = deps.db.get<{ archived_at: number | null }>(`SELECT archived_at FROM channels WHERE id = ?`, target.channelId);
    if (c?.archived_at != null) throw new HttpError('conflict', '频道已归档，不能邀请新成员');
  }

  const token = newInviteToken();
  const { lastInsertRowid: id } = deps.db.run(
    `INSERT INTO invites(token_hash, kind, channel_id, project_id, role, note, max_uses, use_count, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    hashInviteToken(token), body.kind, target.kind === 'channel' ? target.channelId : null,
    target.kind === 'project' ? target.projectId : null, body.role, body.note?.trim() || null, body.maxUses,
    now + body.expiresInHours * HOUR, session.userId, now);
  audit(deps.db, session.userId, 'invite.create', `invite:${id}`, { kind: body.kind, targetId: body.targetId ?? null, role: body.role }, now);
  return { invite: toInviteView(deps.db, getInvite(deps.db, id)!), url: inviteUrl(deps.config, token) };
}

/** The target's usable invites (not revoked, not expired, not used up), newest first. */
export function listInvites(core: AuthCore, session: SessionInfo, kind: InviteKind, targetId: number | undefined): InviteView[] {
  const { deps } = core;
  const target = targetOf(kind, targetId);
  requireInviteManager(deps, session, target, 'list');
  const rows = deps.db.all<InviteRow>(
    `SELECT ${INVITE_COLUMNS} FROM invites
      WHERE kind = ? AND channel_id IS ? AND project_id IS ? AND revoked_at IS NULL AND expires_at > ?
        AND (max_uses IS NULL OR use_count < max_uses)
      ORDER BY created_at DESC, id DESC`,
    kind, target.kind === 'channel' ? target.channelId : null, target.kind === 'project' ? target.projectId : null, core.now());
  return rows.map(r => toInviteView(deps.db, r));
}

/**
 * Revokes an invite (idempotent). Allowed to its creator, site admins, the project's owner
 * (members.manage) and the channel's admins (channel.manage); others get 404 when they cannot see the
 * target at all, else 403.
 */
export function revokeInvite(core: AuthCore, session: SessionInfo, inviteId: number): void {
  const { deps } = core;
  const row = getInvite(deps.db, inviteId);
  if (!row) throw new HttpError('not_found', '邀请不存在');
  const uid = session.userId;
  const isAdmin = session.user.siteRole === 'admin';
  let allowed = isAdmin || row.created_by === uid;
  let visible = allowed;
  if (!allowed && row.kind === 'project') {
    const role = deps.access.projectRole(uid, row.project_id!);
    visible = role !== null;
    allowed = roleAtLeast(role, 'owner');
  } else if (!allowed && row.kind === 'channel') {
    const a = deps.access.channelAccess(uid, row.channel_id!);
    visible = a.canRead;
    allowed = a.role === 'admin';
  }
  if (!visible) throw new HttpError('not_found', '邀请不存在');
  if (!allowed) throw new HttpError('forbidden', '只有邀请的创建者或管理者能撤销它');
  if (row.revoked_at !== null) return;
  const now = core.now();
  deps.db.run(`UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, now, row.id);
  audit(deps.db, uid, 'invite.revoke', `invite:${row.id}`, undefined, now);
}

// =====================================================================================================
// Lookup (#16)
// =====================================================================================================

function inviterName(db: Db, userId: number): string {
  return getUser(db, userId)?.display_name ?? '';
}

function invalidLookup(reason: NonNullable<InviteLookup['reason']>, kind: InviteKind, name: string, loggedIn: boolean): InviteLookup {
  // Only who invited them (DESIGN §2.1 "请联系 张老师"): no target, channel, member count, role or colour.
  return {
    valid: false, reason, kind, targetName: null, channelName: null, memberCount: null, role: '', inviterId: 0, inviterName: name,
    expiresAt: 0, maxUses: null, useCount: 0, loggedIn, myCurrentRole: null, targetId: null, suggestedColorIndex: null,
  };
}

/**
 * InviteLookup (§4.7). A valid invite also carries its target's id ([打开论文] / [打开频道]) and the colour the
 * registration form preselects (DESIGN §2.1): the one registering without a choice would get (defaultColorIndex).
 */
export function lookupInvite(core: AuthCore, token: string, session: SessionInfo | null): InviteLookup {
  const { deps } = core;
  const now = core.now();
  const loggedIn = session !== null;

  if (core.bootstrap.matches(token)) {
    const { n } = deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM users`)!;
    if (n > 0 || core.bootstrap.used) return invalidLookup('used_up', 'site', BOOTSTRAP_INVITER_NAME, loggedIn);
    if (core.bootstrap.expired(now)) return invalidLookup('expired', 'site', BOOTSTRAP_INVITER_NAME, loggedIn);
    return {
      valid: true, kind: 'site', targetName: null, channelName: null, memberCount: 0, role: 'admin', inviterId: 0,
      inviterName: BOOTSTRAP_INVITER_NAME, expiresAt: core.bootstrap.expiresAt, maxUses: 1, useCount: 0, loggedIn, myCurrentRole: null,
      targetId: null, suggestedColorIndex: defaultColorIndex(deps.db),
    };
  }

  const row = findInviteByToken(deps.db, token);
  if (!row) return invalidLookup('unknown', 'site', '', loggedIn);
  const reason = goneReason(deps.db, row, now);
  if (reason) return invalidLookup(reason, row.kind, inviterName(deps.db, row.created_by), loggedIn);

  let channelName: string | null = null;
  let memberCount: number;
  if (row.kind === 'project') {
    const p = deps.db.get<{ channel: string }>(
      `SELECT c.name AS channel FROM projects p JOIN channels c ON c.id = p.channel_id WHERE p.id = ?`, row.project_id);
    channelName = p?.channel ?? null;
    memberCount = deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM project_members WHERE project_id = ?`, row.project_id)!.n;
  } else if (row.kind === 'channel') {
    memberCount = deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM channel_members WHERE channel_id = ?`, row.channel_id)!.n;
  } else {
    memberCount = deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM users WHERE disabled_at IS NULL AND site_role <> 'guest'`)!.n;
  }

  return {
    valid: true, kind: row.kind, targetName: targetName(deps.db, row), channelName, memberCount, role: row.role,
    inviterId: row.created_by, inviterName: inviterName(deps.db, row.created_by), expiresAt: row.expires_at,
    maxUses: row.max_uses, useCount: row.use_count, loggedIn, myCurrentRole: session ? currentRole(deps, row, session) : null,
    targetId: row.project_id ?? row.channel_id ?? null, suggestedColorIndex: defaultColorIndex(deps.db),
  };
}

/** The signed-in user's present role in the invite's target ("你已经是这篇论文的编辑者"), null when none. */
function currentRole(deps: Deps, row: InviteRow, session: SessionInfo): string | null {
  if (row.kind === 'project') return deps.access.projectRole(session.userId, row.project_id!);
  if (row.kind === 'channel') {
    return deps.db.get<{ role: ChannelRole }>(
      `SELECT role FROM channel_members WHERE channel_id = ? AND user_id = ?`, row.channel_id, session.userId)?.role ?? null;
  }
  return session.user.siteRole === 'guest' ? null : session.user.siteRole;
}

// =====================================================================================================
// Redemption: granting the role (inside the caller's transaction) and the follow-ups after commit
// =====================================================================================================

export interface GrantOutcome {
  /** Not a member of the target before (project: no explicit row; channel: no membership): post member_joined. */
  joined: boolean;
  siteRoleChanged: boolean;
}

/** Grants the invite's role to `userId`, only upwards. Must run inside db.tx (it is part of the redemption). */
export function grantInvite(deps: Deps, row: InviteRow, userId: number): GrantOutcome {
  if (row.kind === 'project') {
    const before = deps.db.get<{ role: ProjectRole }>(
      `SELECT role FROM project_members WHERE project_id = ? AND user_id = ?`, row.project_id, userId);
    deps.projects.addMember(row.project_id!, userId, row.role as Exclude<ProjectRole, 'owner'>, row.created_by);
    return { joined: !before, siteRoleChanged: false };
  }
  if (row.kind === 'channel') {
    const before = deps.db.get<{ role: ChannelRole }>(
      `SELECT role FROM channel_members WHERE channel_id = ? AND user_id = ?`, row.channel_id, userId);
    deps.channels.addMember(row.channel_id!, userId, row.role as ChannelRole, row.created_by);
    return { joined: !before, siteRoleChanged: false };
  }
  const user = getUser(deps.db, userId)!;
  const role = row.role as SiteRole;
  if (SITE_ROLE_RANK[role] <= SITE_ROLE_RANK[user.site_role]) return { joined: false, siteRoleChanged: false };
  deps.db.run(`UPDATE users SET site_role = ? WHERE id = ?`, role, userId);
  return { joined: false, siteRoleChanged: true };
}

/**
 * After the redemption committed: drop cached permissions, refresh the user's cached session when the
 * site role moved (and reconnect their collab sockets for the new readOnly), and announce the newcomer in
 * the paper topic (project invites) or the channel's general topic (channel invites).
 */
export function afterGrant(deps: Deps, row: InviteRow, userId: number, outcome: GrantOutcome): void {
  deps.access.invalidate({ userId });
  if (row.project_id !== null) deps.access.invalidate({ projectId: row.project_id });
  if (row.channel_id !== null) deps.access.invalidate({ channelId: row.channel_id });
  if (outcome.siteRoleChanged) {
    publishUserUpsert(deps, userId);
    deps.sessions.refresh(userId);
    try {
      deps.collab.disconnectUser(null, userId);
    } catch (err) {
      log.warn('collab.disconnectUser failed after a site role change', { err, userId });
    }
  }
  if (!outcome.joined || row.kind === 'site') return;
  try {
    const topicId = row.kind === 'project' ? deps.projects.topicIdOf(row.project_id!) : deps.channels.generalTopicId(row.channel_id!);
    if (topicId === null) return;
    const ev: SystemEvent = { type: 'member_joined', userId, projectId: row.project_id, role: row.role, via: 'invite' };
    deps.channels.postSystem(topicId, ev);
  } catch (err) {
    // The membership stands; only the announcement is lost.
    log.error('member_joined system message failed', { err, inviteId: row.id, userId });
  }
}

/** POST /api/invites/accept/:token for the signed-in user (idempotent per user; never downgrades). */
export function acceptInvite(core: AuthCore, token: string, session: SessionInfo): { redirect: string } {
  const { deps } = core;
  // The bootstrap invite is for an empty site; somebody signed in means it has been used.
  if (core.bootstrap.matches(token)) throw goneError('used_up');
  const found = findInviteByToken(deps.db, token);
  if (!found) throw new HttpError('not_found', '邀请链接无效');
  const userId = session.userId;
  const now = core.now();

  const { row, outcome, firstUse } = deps.db.tx(() => {
    const used = deps.db.get(`SELECT 1 AS x FROM invite_uses WHERE invite_id = ? AND user_id = ?`, found.id, userId) !== undefined;
    if (used) {
      // Accepting again changes nothing about the count; a link revoked or expired since is still refused.
      const r = goneReason(deps.db, getInvite(deps.db, found.id)!, now, { ignoreUses: true });
      if (r) throw goneError(r);
    } else {
      redeemUse(deps.db, found.id, now);
      deps.db.run(`INSERT INTO invite_uses(invite_id, user_id, used_at) VALUES (?, ?, ?)`, found.id, userId, now);
    }
    const current = getInvite(deps.db, found.id)!;
    return { row: current, outcome: grantInvite(deps, current, userId), firstUse: !used };
  });

  afterGrant(deps, row, userId, outcome);
  if (firstUse) audit(deps.db, userId, 'invite.accept', `invite:${row.id}`, { userId }, now);
  return { redirect: redirectFor(row) };
}

/**
 * Counts one use with the conditional UPDATE of §4.2; 410 with the reason when the invite is no longer
 * usable at this instant (revoked, expired, used up — the last one is how a concurrent redemption loses).
 */
export function redeemUse(db: Db, inviteId: number, now: number): void {
  const { changes } = db.run(
    `UPDATE invites SET use_count = use_count + 1
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR use_count < max_uses)`, inviteId, now);
  const row = getInvite(db, inviteId)!;
  if (changes === 0) throw goneError(goneReason(db, row, now) ?? 'used_up');
  // The count is taken; a target deleted meanwhile still refuses (and rolls the count back with the tx).
  if (targetGone(db, row)) throw goneError('revoked');
}
