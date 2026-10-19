// Channel-level operations (ARCH §4.4 #26–#33): create, edit, join, leave, members, notification level.
// Routes have already checked the declared permission; the rules that `perm` cannot express (last admin,
// "only members", "yourself or a channel admin") are here.

import { canCreateChannel, HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { SessionInfo } from '../contracts.ts';
import { isUniqueViolation } from '../db/db.ts';
import { log } from '../log.ts';
import type { ChannelCtx } from './context.ts';
import { postSystem } from './message-ops.ts';
import { channelMember, channelViews, generalTopicIdOf, getChannelRow, type ChannelRow } from './views.ts';

export function mustGetChannel(ctx: ChannelCtx, channelId: number): ChannelRow {
  const row = getChannelRow(ctx.deps.db, channelId);
  if (!row) throw new HttpError('not_found', '频道不存在');
  return row;
}

/** The reader's view of one channel. */
export function channelViewFor(ctx: ChannelCtx, userId: number, channelId: number): T.Channel {
  return channelViews(ctx.deps.db, ctx.deps.presence, userId, [mustGetChannel(ctx, channelId)])[0]!;
}

function memberRole(ctx: ChannelCtx, channelId: number, userId: number): T.ChannelRole | null {
  return ctx.deps.db.get<{ role: T.ChannelRole }>(
    `SELECT role FROM channel_members WHERE channel_id = ? AND user_id = ?`, channelId, userId)?.role ?? null;
}

function adminCount(ctx: ChannelCtx, channelId: number): number {
  return ctx.deps.db.get<{ n: number }>(
    `SELECT count(*) AS n FROM channel_members WHERE channel_id = ? AND role = 'admin'`, channelId)!.n;
}

/** Members whose derived project roles change with their channel membership get a fresh collab session. */
function disconnectFromChannelProjects(ctx: ChannelCtx, channelId: number, userIds: readonly number[]): void {
  const projects = ctx.deps.db.all<{ id: number }>(`SELECT id FROM projects WHERE channel_id = ? AND deleted_at IS NULL`, channelId);
  for (const p of projects) {
    for (const userId of userIds) {
      try {
        ctx.deps.collab.disconnectUser(p.id, userId);
      } catch (err) {
        log.warn('collab.disconnectUser failed', { err, projectId: p.id, userId });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// #26 POST /api/channels
// ---------------------------------------------------------------------------------------------------

export function createChannel(ctx: ChannelCtx, session: SessionInfo,
                              body: { name: string; slug: string; description?: string; visibility: T.ChannelVisibility }): T.Channel {
  const { db, settings, access } = ctx.deps;
  if (!canCreateChannel(session.user.siteRole, settings.get().limits.membersCanCreateChannels)) {
    throw new HttpError('forbidden', session.user.siteRole === 'guest' ? '访客不能新建频道' : '管理员关闭了成员新建频道');
  }
  const now = ctx.now();
  let id: number;
  try {
    id = db.tx(() => {
      const { lastInsertRowid: channelId } = db.run(
        `INSERT INTO channels(slug, name, description, visibility, position, created_by, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)`,
        body.slug, body.name, body.description ?? '', body.visibility, session.userId, now);
      // Every channel has exactly one "一般" topic, created with it (§3.4).
      db.run(`INSERT INTO topics(channel_id, kind, title, created_by, created_at) VALUES (?, 'general', '一般', ?, ?)`,
        channelId, session.userId, now);
      db.run(`INSERT INTO channel_members(channel_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)`, channelId, session.userId, now);
      return channelId;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError('conflict', `频道地址 ${body.slug} 已被使用`, { field: 'slug' });
    throw err;
  }
  access.invalidate({ channelId: id });
  ctx.events.channel(id);
  return channelViewFor(ctx, session.userId, id);
}

// ---------------------------------------------------------------------------------------------------
// #27 PATCH /api/channels/:channelId
// ---------------------------------------------------------------------------------------------------

export function patchChannel(ctx: ChannelCtx, userId: number, channelId: number, body: {
  name?: string; description?: string; visibility?: T.ChannelVisibility; position?: number; archived?: boolean;
}): T.Channel {
  const { db, access } = ctx.deps;
  const before = mustGetChannel(ctx, channelId);
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const set = (column: string, v: string | number | null) => {
    sets.push(`${column} = ?`);
    params.push(v);
  };
  if (body.name !== undefined) set('name', body.name);
  if (body.description !== undefined) set('description', body.description);
  if (body.visibility !== undefined) set('visibility', body.visibility);
  if (body.position !== undefined) set('position', body.position);
  const archiving = body.archived === true && before.archived_at === null;
  const unarchiving = body.archived === false && before.archived_at !== null;
  if (archiving) set('archived_at', ctx.now());
  if (unarchiving) set('archived_at', null);
  if (sets.length === 0) return channelViewFor(ctx, userId, channelId);

  // Who stops being able to read it: everyone outside the channel when it turns private (§4.3).
  const losing = body.visibility === 'private' && before.visibility === 'public'
    ? db.all<{ id: number }>(
        `SELECT id FROM users WHERE disabled_at IS NULL AND site_role = 'member'
           AND id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?)`, channelId).map(r => r.id)
    : [];
  db.run(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`, ...params, channelId);
  access.invalidate({ channelId });

  // An archived channel derives no project roles (§4.3): members reconnect with their remaining roles.
  if (archiving || unarchiving) {
    disconnectFromChannelProjects(ctx, channelId,
      db.all<{ user_id: number }>(`SELECT user_id FROM channel_members WHERE channel_id = ?`, channelId).map(r => r.user_id));
  }
  ctx.events.channel(channelId);
  if (archiving) {
    ctx.deps.events.publish({ type: 'channel.removed', channelId, reason: 'archived' }, { kind: 'channel', channelId });
  }
  ctx.events.removed(channelId, losing, 'access_revoked');
  return channelViewFor(ctx, userId, channelId);
}

// ---------------------------------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------------------------------

/**
 * Adds a member or changes their role. `onlyUpgrade` (ChannelService.addMember, invites): an existing
 * admin stays admin. Returns whether a row was inserted.
 */
export function upsertMember(ctx: ChannelCtx, channelId: number, userId: number, role: T.ChannelRole,
                             opts: { onlyUpgrade: boolean }): { inserted: boolean; changed: boolean } {
  const { db, access } = ctx.deps;
  const current = memberRole(ctx, channelId, userId);
  if (current === role || (opts.onlyUpgrade && current === 'admin')) return { inserted: false, changed: false };
  if (current === null) {
    db.run(`INSERT INTO channel_members(channel_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)`, channelId, userId, role, ctx.now());
  } else {
    if (current === 'admin' && adminCount(ctx, channelId) <= 1) throw new HttpError('conflict', '频道至少要有一位管理员');
    db.run(`UPDATE channel_members SET role = ? WHERE channel_id = ? AND user_id = ?`, role, channelId, userId);
  }
  access.invalidate({ channelId, userId });
  ctx.events.member(channelId, userId, role);
  if (current === null) ctx.events.channel(channelId);
  return { inserted: current === null, changed: true };
}

/** Removes a member (leave, kick). The last admin cannot go. */
export function removeMember(ctx: ChannelCtx, channelId: number, userId: number): void {
  const { db, access } = ctx.deps;
  const role = memberRole(ctx, channelId, userId);
  if (role === null) throw new HttpError('not_found', '这个人不是频道成员');
  if (role === 'admin' && adminCount(ctx, channelId) <= 1) throw new HttpError('conflict', '你是最后一位管理员，先把管理员交给别人');
  db.run(`DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?`, channelId, userId);
  access.invalidate({ channelId, userId });
  ctx.events.member(channelId, userId, null);
  ctx.events.channel(channelId);
  if (!access.channelAccess(userId, channelId).canRead) ctx.events.removed(channelId, [userId], 'access_revoked');
  disconnectFromChannelProjects(ctx, channelId, [userId]);
}

/** #28: an explicit join; a member_joined line goes to "一般" (§4.3: joining is never implicit). */
export function joinChannel(ctx: ChannelCtx, userId: number, channelId: number): T.Channel {
  const row = mustGetChannel(ctx, channelId);
  if (row.archived_at !== null) throw new HttpError('conflict', '频道已归档，不能加入');
  const { inserted } = upsertMember(ctx, channelId, userId, 'member', { onlyUpgrade: true });
  const general = generalTopicIdOf(ctx.deps.db, channelId);
  if (inserted && general !== null) {
    postSystem(ctx, general, { type: 'member_joined', userId, projectId: null, role: 'member', via: 'self' });
  }
  return channelViewFor(ctx, userId, channelId);
}

/** #29 */
export function leaveChannel(ctx: ChannelCtx, userId: number, channelId: number): void {
  if (memberRole(ctx, channelId, userId) === null) throw new HttpError('forbidden', '你不是这个频道的成员');
  removeMember(ctx, channelId, userId);
}

/** #31: a channel admin adds someone or changes their role. */
export function putMember(ctx: ChannelCtx, channelId: number, userId: number, role: T.ChannelRole): T.ChannelMember {
  const user = ctx.deps.db.get<{ id: number }>(`SELECT id FROM users WHERE id = ? AND disabled_at IS NULL`, userId);
  if (!user) throw new HttpError('not_found', '用户不存在');
  const { inserted } = upsertMember(ctx, channelId, userId, role, { onlyUpgrade: false });
  const general = generalTopicIdOf(ctx.deps.db, channelId);
  if (inserted && general !== null) {
    postSystem(ctx, general, { type: 'member_joined', userId, projectId: null, role, via: 'added' });
  }
  return channelMember(ctx.deps.db, channelId, userId)!;
}

/** #32: yourself, or anyone when you may manage the channel. */
export function deleteMember(ctx: ChannelCtx, byUserId: number, channelId: number, userId: number): void {
  if (byUserId !== userId) {
    try {
      ctx.deps.access.requireChannel(byUserId, channelId, 'channel.manage');
    } catch (err) {
      if (err instanceof HttpError && err.code === 'forbidden') throw new HttpError('forbidden', '只有频道管理员能移除别人');
      throw err;
    }
  }
  removeMember(ctx, channelId, userId);
}

/** #33 */
export function setNotify(ctx: ChannelCtx, userId: number, channelId: number, notify: T.NotifyLevel): void {
  const r = ctx.deps.db.run(`UPDATE channel_members SET notify = ? WHERE channel_id = ? AND user_id = ?`, notify, channelId, userId);
  if (r.changes === 0) throw new HttpError('forbidden', '加入频道后才能设置通知');
}
