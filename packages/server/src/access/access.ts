// AccessService (ARCH §2.3, §4.3): who may do what to which project, channel and topic, and who receives
// which event. The rules themselves are pure functions in @labtex/shared/permissions (also used by the web
// UI and the permission tests); this class looks their inputs up and caches them.
//
// Caching: every lookup that sits on a hot path (each request, each published event) is cached for at
// most CACHE_TTL_MS and dropped early by invalidate(). Callers that create a project or channel (with its
// first members), change memberships, roles, a project's channel or channel_role, archive flags, a user's
// site role or disabled flag must call invalidate() with the matching scope in the same tick; the TTL only
// bounds the damage of a forgotten call. Misses (no such row, no members, nobody in an audience) are not
// cached at all, so a project, channel or user looked up before it existed is found once it does.

import {
  canChannel, can, channelIdentity, effectiveProjectRole, HttpError, PROJECT_ACTION_MIN_ROLE, roleAtLeast, topicAccessFor,
} from '@labtex/shared';
import type {
  ChannelAction, ChannelProjectRole, ChannelRole, ChannelVisibility, ProjectAction, ProjectRole, SiteRole, TopicKind,
} from '@labtex/shared';
import type { AccessService, Db, SettingsStore } from '../contracts.ts';
import { log } from '../log.ts';

export const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 10_000;
const DAY_MS = 86_400_000;

interface UserInfo { siteRole: SiteRole; disabled: boolean }
interface ProjectInfo { channelId: number; channelRole: ChannelProjectRole; archived: boolean; deleted: boolean }
interface ChannelInfo { visibility: ChannelVisibility; archived: boolean }

/** Results that are not cached: a row that does not exist (yet), an empty member map or audience. */
function isMiss(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (v instanceof Map) return v.size === 0;
  return Array.isArray(v) && v.length === 0;
}

/** A small TTL + size-bounded cache; entries are loaded on demand, misses are reloaded every time. */
class TtlCache<K, V> {
  readonly #map = new Map<K, { v: V; at: number }>();
  readonly #ttl: number;
  readonly #now: () => number;

  constructor(ttlMs: number, now: () => number) {
    this.#ttl = ttlMs;
    this.#now = now;
  }

  get(k: K, load: () => V): V {
    const now = this.#now();
    const hit = this.#map.get(k);
    if (hit && now - hit.at < this.#ttl) return hit.v;
    const v = load();
    this.#map.delete(k);
    if (isMiss(v)) return v;
    if (this.#map.size >= CACHE_MAX_ENTRIES) this.#map.delete(this.#map.keys().next().value as K);
    this.#map.set(k, { v, at: now });
    return v;
  }

  delete(k: K): void {
    this.#map.delete(k);
  }

  clear(): void {
    this.#map.clear();
  }
}

export interface AccessDeps { db: Db; settings: SettingsStore }

export class SqlAccessService implements AccessService {
  readonly #deps: AccessDeps;
  readonly #now: () => number;
  readonly #users: TtlCache<number, UserInfo | null>;
  readonly #projects: TtlCache<number, ProjectInfo | null>;
  readonly #channels: TtlCache<number, ChannelInfo | null>;
  readonly #projectMembers: TtlCache<number, Map<number, ProjectRole>>;
  readonly #channelMembers: TtlCache<number, Map<number, ChannelRole>>;
  readonly #projectAudience: TtlCache<number, number[]>;
  readonly #channelAudience: TtlCache<number, number[] | 'all'>;
  /** `${day}:${userId}:${projectId}` already written as 'admin.override' (§4.3: once per admin, project and day). */
  readonly #overrideAudited = new Set<string>();

  /** `deps` may be the late-bound Deps object of main.ts: it is only read when a method runs. */
  constructor(deps: AccessDeps, opts: { now?: () => number; ttlMs?: number } = {}) {
    this.#deps = deps;
    this.#now = opts.now ?? Date.now;
    const ttl = opts.ttlMs ?? CACHE_TTL_MS;
    this.#users = new TtlCache(ttl, this.#now);
    this.#projects = new TtlCache(ttl, this.#now);
    this.#channels = new TtlCache(ttl, this.#now);
    this.#projectMembers = new TtlCache(ttl, this.#now);
    this.#channelMembers = new TtlCache(ttl, this.#now);
    this.#projectAudience = new TtlCache(ttl, this.#now);
    this.#channelAudience = new TtlCache(ttl, this.#now);
  }

  // ------------------------------------------------------------------------------------- projects

  projectRole(userId: number, projectId: number): ProjectRole | null {
    const p = this.#project(projectId);
    const u = this.#user(userId);
    if (!p || !u) return null;
    return effectiveProjectRole({
      projectDeleted: p.deleted,
      userDisabled: u.disabled,
      siteRole: u.siteRole,
      explicitRole: this.#projectMemberMap(projectId).get(userId) ?? null,
      channelRole: p.channelRole,
      channelArchived: this.#channel(p.channelId)?.archived ?? true,
      isChannelMember: this.#channelMemberMap(p.channelId).has(userId),
    });
  }

  requireProject(userId: number, projectId: number, action: ProjectAction): ProjectRole {
    const role = this.projectRole(userId, projectId);
    if (!role) throw new HttpError('not_found', '论文不存在');
    const p = this.#project(projectId)!;
    const s = this.#deps.settings.get();
    if (!can(role, action, {
      archived: p.archived,
      editorsCanInvite: s.limits.editorsCanInvite,
      allowFullShellEscape: s.compile.allowFullShellEscape,
    })) {
      throw new HttpError('forbidden', p.archived ? '论文已归档，只读' : '没有权限');
    }
    if (this.#user(userId)?.siteRole === 'admin') this.#auditAdminOverride(userId, projectId, action);
    return role;
  }

  // ------------------------------------------------------------------------------------- channels

  channelAccess(userId: number, channelId: number): { canRead: boolean; isMember: boolean; role: ChannelRole | null } {
    const ch = this.#channel(channelId);
    const u = this.#user(userId);
    if (!ch || !u || u.disabled) return { canRead: false, isMember: false, role: null };
    const role = this.#channelMemberMap(channelId).get(userId) ?? null;
    const identity = channelIdentity({ siteRole: u.siteRole, visibility: ch.visibility, memberRole: role });
    return { canRead: canChannel(identity, 'channel.read'), isMember: role !== null, role };
  }

  /** Unreadable channel → 404 (a private channel's existence is not revealed); readable but not allowed → 403. */
  requireChannel(userId: number, channelId: number, action: ChannelAction, ctx: { ownTopic?: boolean } = {}): void {
    const ch = this.#channel(channelId);
    const u = this.#user(userId);
    if (!ch || !u || u.disabled) throw new HttpError('not_found', '频道不存在');
    const identity = channelIdentity({
      siteRole: u.siteRole, visibility: ch.visibility, memberRole: this.#channelMemberMap(channelId).get(userId) ?? null,
    });
    if (!canChannel(identity, 'channel.read')) throw new HttpError('not_found', '频道不存在');
    if (!canChannel(identity, action, ctx)) throw new HttpError('forbidden', '没有权限');
  }

  /**
   * §4.3: paper topics are also open to the paper's members (read ≥ viewer, post ≥ commenter); every other
   * topic follows the channel rules. Topic state (closed) is the caller's business, not access.
   */
  topicAccess(userId: number, topicId: number): { canRead: boolean; canPost: boolean } {
    const t = this.#deps.db.get<{ kind: TopicKind; channel_id: number; project_id: number | null }>(
      `SELECT kind, channel_id, project_id FROM topics WHERE id = ?`, topicId);
    if (!t) return { canRead: false, canPost: false };
    const ch = this.#channel(t.channel_id);
    const u = this.#user(userId);
    let channel = { canRead: false, canPost: false };
    if (ch && u && !u.disabled) {
      const identity = channelIdentity({
        siteRole: u.siteRole, visibility: ch.visibility, memberRole: this.#channelMemberMap(t.channel_id).get(userId) ?? null,
      });
      channel = { canRead: canChannel(identity, 'channel.read'), canPost: canChannel(identity, 'message.post') };
    }
    const projectRole = t.kind === 'paper' && t.project_id !== null ? this.projectRole(userId, t.project_id) : null;
    return topicAccessFor(t.kind, channel, projectRole);
  }

  // ------------------------------------------------------------------------------------- audiences

  /**
   * Everyone with an effective role on the project (§4.3), for event fan-out: explicit members ∪ non-guest
   * members of its channel when channel_role ≠ 'none' and the channel is not archived ∪ site admins,
   * minus disabled users. Unlike projectRole() this ignores deleted_at, so the `project.removed` event of a
   * deletion still reaches the people who could see the project.
   */
  usersForProject(projectId: number): number[] {
    return this.#projectAudience.get(projectId, () => this.#deps.db.all<{ id: number }>(
      `SELECT pm.user_id AS id FROM project_members pm JOIN users u ON u.id = pm.user_id
        WHERE pm.project_id = ? AND u.disabled_at IS NULL
       UNION
       SELECT cm.user_id FROM projects p
         JOIN channels c ON c.id = p.channel_id
         JOIN channel_members cm ON cm.channel_id = p.channel_id
         JOIN users u ON u.id = cm.user_id
        WHERE p.id = ? AND p.channel_role <> 'none' AND c.archived_at IS NULL AND u.site_role <> 'guest' AND u.disabled_at IS NULL
       UNION
       SELECT u.id FROM users u WHERE u.site_role = 'admin' AND u.disabled_at IS NULL
         AND EXISTS (SELECT 1 FROM projects WHERE id = ?)
       ORDER BY 1`, projectId, projectId, projectId).map(r => r.id));
  }

  /**
   * Public channel → 'all' (EventHub resolves it to every enabled non-guest user plus the channel's guest
   * members); private channel → its enabled members ∪ site admins; unknown channel → [].
   */
  usersForChannel(channelId: number): number[] | 'all' {
    return this.#channelAudience.get(channelId, () => {
      const ch = this.#channel(channelId);
      if (!ch) return [];
      if (ch.visibility === 'public') return 'all';
      return this.#deps.db.all<{ id: number }>(
        `SELECT cm.user_id AS id FROM channel_members cm JOIN users u ON u.id = cm.user_id
          WHERE cm.channel_id = ? AND u.disabled_at IS NULL
         UNION
         SELECT id FROM users WHERE site_role = 'admin' AND disabled_at IS NULL
         ORDER BY 1`, channelId).map(r => r.id);
    });
  }

  /**
   * Drops cached state. projectId: the project's row, members and audience. channelId: the channel's row,
   * members and audience, and every project audience (channel members derive project roles). userId: the
   * user's row, and every membership and audience entry (a changed site role or disabled flag affects
   * all of them). Several keys may be given at once.
   */
  invalidate(scope: { projectId?: number; channelId?: number; userId?: number }): void {
    if (scope.projectId !== undefined) {
      this.#projects.delete(scope.projectId);
      this.#projectMembers.delete(scope.projectId);
      this.#projectAudience.delete(scope.projectId);
    }
    if (scope.channelId !== undefined) {
      this.#channels.delete(scope.channelId);
      this.#channelMembers.delete(scope.channelId);
      this.#channelAudience.delete(scope.channelId);
      this.#projectAudience.clear();
    }
    if (scope.userId !== undefined) {
      this.#users.delete(scope.userId);
      this.#projectMembers.clear();
      this.#channelMembers.clear();
      this.#projectAudience.clear();
      this.#channelAudience.clear();
    }
  }

  // ------------------------------------------------------------------------------------- lookups

  #user(userId: number): UserInfo | null {
    return this.#users.get(userId, () => {
      const r = this.#deps.db.get<{ site_role: SiteRole; disabled_at: number | null }>(
        `SELECT site_role, disabled_at FROM users WHERE id = ?`, userId);
      return r ? { siteRole: r.site_role, disabled: r.disabled_at !== null } : null;
    });
  }

  #project(projectId: number): ProjectInfo | null {
    return this.#projects.get(projectId, () => {
      const r = this.#deps.db.get<{ channel_id: number; channel_role: ChannelProjectRole; archived_at: number | null; deleted_at: number | null }>(
        `SELECT channel_id, channel_role, archived_at, deleted_at FROM projects WHERE id = ?`, projectId);
      return r
        ? { channelId: r.channel_id, channelRole: r.channel_role, archived: r.archived_at !== null, deleted: r.deleted_at !== null }
        : null;
    });
  }

  #channel(channelId: number): ChannelInfo | null {
    return this.#channels.get(channelId, () => {
      const r = this.#deps.db.get<{ visibility: ChannelVisibility; archived_at: number | null }>(
        `SELECT visibility, archived_at FROM channels WHERE id = ?`, channelId);
      return r ? { visibility: r.visibility, archived: r.archived_at !== null } : null;
    });
  }

  #projectMemberMap(projectId: number): Map<number, ProjectRole> {
    return this.#projectMembers.get(projectId, () => new Map(this.#deps.db
      .all<{ user_id: number; role: ProjectRole }>(`SELECT user_id, role FROM project_members WHERE project_id = ?`, projectId)
      .map(r => [r.user_id, r.role])));
  }

  #channelMemberMap(channelId: number): Map<number, ChannelRole> {
    return this.#channelMembers.get(channelId, () => new Map(this.#deps.db
      .all<{ user_id: number; role: ChannelRole }>(`SELECT user_id, role FROM channel_members WHERE channel_id = ?`, channelId)
      .map(r => [r.user_id, r.role])));
  }

  /**
   * 管理员兜底 (§4.3): when a site admin gets through only because admins are treated as owner — their own
   * explicit or channel-derived role would not allow the action — write 'admin.override' to the audit log,
   * at most once per admin, project and day (checked against the log, so a restart does not repeat it).
   */
  #auditAdminOverride(userId: number, projectId: number, action: ProjectAction): void {
    const p = this.#project(projectId)!;
    const asMember = effectiveProjectRole({
      projectDeleted: false, userDisabled: false, siteRole: 'member',
      explicitRole: this.#projectMemberMap(projectId).get(userId) ?? null,
      channelRole: p.channelRole,
      channelArchived: this.#channel(p.channelId)?.archived ?? true,
      isChannelMember: this.#channelMemberMap(p.channelId).has(userId),
    });
    if (roleAtLeast(asMember, PROJECT_ACTION_MIN_ROLE[action])) return;

    const now = this.#now();
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const key = `${dayStart}:${userId}:${projectId}`;
    if (this.#overrideAudited.has(key)) return;
    try {
      const target = `project:${projectId}`;
      const seen = this.#deps.db.get(
        `SELECT 1 AS x FROM audit_log WHERE user_id = ? AND action = 'admin.override' AND target = ? AND at >= ? LIMIT 1`,
        userId, target, dayStart);
      if (!seen) {
        this.#deps.db.run(`INSERT INTO audit_log(user_id, action, target, data, at) VALUES (?, 'admin.override', ?, ?, ?)`,
          userId, target, JSON.stringify({ action }), now);
      }
      this.#overrideAudited.add(key);
    } catch (err) {
      log.warn('admin.override audit failed', { err, userId, projectId });
    }
  }
}

/**
 * Memoized `canReadProject` for one reader, as redactMessage() wants it (§2.3): true when the user has any
 * effective role on the project (project.read is the lowest action).
 */
export function canReadProjectFor(access: AccessService, userId: number): (projectId: number) => boolean {
  const memo = new Map<number, boolean>();
  return projectId => {
    let v = memo.get(projectId);
    if (v === undefined) memo.set(projectId, (v = access.projectRole(userId, projectId) !== null));
    return v;
  };
}
