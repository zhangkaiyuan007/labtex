// Topic operations (ARCH §4.4 #34–#36, #90–#92, #94; ChannelService.ensureProjectTopic /
// renameProjectTopic / moveProjectTopic). Rules from §3.4 and #36/#90: "一般" cannot be renamed, closed,
// resolved or moved; a paper topic's title follows the paper and it moves only with the paper (#52).

import { HttpError, RECENT_TOPICS_DEFAULT } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { SessionInfo } from '../contracts.ts';
import type { ChannelCtx } from './context.ts';
import { mustGetChannel } from './channel-ops.ts';
import { existingByNonce, mustGetTopic, postMessage, postSystem } from './message-ops.ts';
import {
  explicitPaperTopicIds, generalTopicIdOf, getTopicRow, readableChannelIds, topicRowsOfChannel, topicViews, type TopicRow,
} from './views.ts';

const TITLE_MAX = 120;

export function topicViewFor(ctx: ChannelCtx, userId: number, topicId: number): T.Topic {
  return topicViews(ctx.deps.db, userId, [mustGetTopic(ctx, topicId)])[0]!;
}

/** #34 */
export function listTopics(ctx: ChannelCtx, userId: number, channelId: number, includeClosed: boolean): T.Topic[] {
  return topicViews(ctx.deps.db, userId, topicRowsOfChannel(ctx.deps.db, channelId, includeClosed));
}

// ---------------------------------------------------------------------------------------------------
// #35 create
// ---------------------------------------------------------------------------------------------------

/**
 * Creates a discussion topic, optionally with its first message. With a first message the create is
 * idempotent on that message's clientNonce, like #38: a retry gets the topic the first attempt made
 * instead of a second, empty one.
 */
export async function createTopic(ctx: ChannelCtx, userId: number, channelId: number,
                                  body: { title: string; firstMessage?: T.PostMessage }): Promise<T.Topic> {
  const { db } = ctx.deps;
  if (mustGetChannel(ctx, channelId).archived_at !== null) throw new HttpError('conflict', '频道已归档');
  if (body.firstMessage?.replyToId !== undefined) throw new HttpError('invalid', '新话题的第一条消息不能是回复', { field: 'firstMessage.replyToId' });
  if (body.firstMessage) {
    const again = existingByNonce(ctx, userId, body.firstMessage.clientNonce);
    if (again) return topicOfFirstMessage(ctx, userId, channelId, again);
  }
  const { lastInsertRowid: topicId } = db.run(
    `INSERT INTO topics(channel_id, kind, title, created_by, created_at) VALUES (?, 'discussion', ?, ?, ?)`,
    channelId, body.title, userId, ctx.now());
  if (body.firstMessage) {
    let first: T.Message;
    try {
      first = await postMessage(ctx, userId, topicId, body.firstMessage);   // announces the topic too
    } catch (err) {
      // Nothing references the empty topic yet: take it back so a failed first message leaves no trace.
      db.run(`DELETE FROM topics WHERE id = ? AND message_count = 0`, topicId);
      throw err;
    }
    if (first.container.kind !== 'topic' || first.container.topicId !== topicId) {
      // A concurrent retry posted the nonce while this attempt awaited the quote's snapshot: postMessage
      // handed back that message and announced nothing, so this topic is still empty and unknown.
      db.run(`DELETE FROM topics WHERE id = ? AND message_count = 0`, topicId);
      return topicOfFirstMessage(ctx, userId, channelId, first);
    }
  } else {
    ctx.events.topic(topicId);
  }
  return topicViewFor(ctx, userId, topicId);
}

/** The topic an earlier attempt of the same create made, found through its first message. */
function topicOfFirstMessage(ctx: ChannelCtx, userId: number, channelId: number, m: T.Message): T.Topic {
  const topic = m.container.kind === 'topic' ? getTopicRow(ctx.deps.db, m.container.topicId) : null;
  if (!topic || topic.channel_id !== channelId) {
    throw new HttpError('conflict', '这个 clientNonce 已经用于另一条消息', { field: 'firstMessage.clientNonce' });
  }
  return topicViewFor(ctx, userId, topic.id);
}

// ---------------------------------------------------------------------------------------------------
// #36 edit
// ---------------------------------------------------------------------------------------------------

export function patchTopic(ctx: ChannelCtx, userId: number, topicId: number,
                           body: { title?: string; pinned?: boolean; closed?: boolean; resolved?: boolean }): T.Topic {
  const { db } = ctx.deps;
  const t = mustGetTopic(ctx, topicId);
  if (t.kind === 'general' && (body.title !== undefined || body.closed !== undefined || body.resolved !== undefined)) {
    throw new HttpError('conflict', '"一般"话题不能改名、关闭或标记解决');
  }
  if (t.kind === 'paper' && body.title !== undefined && body.title !== t.title) {
    throw new HttpError('conflict', '论文话题的标题跟随论文名，请在论文设置里改名');
  }
  const now = ctx.now();
  const lines: T.SystemEvent[] = [];
  if (body.title !== undefined && body.title !== t.title) {
    db.run(`UPDATE topics SET title = ? WHERE id = ?`, body.title, topicId);
    lines.push({ type: 'topic_renamed', from: t.title, to: body.title, by: userId });
  }
  if (body.pinned !== undefined && body.pinned !== (t.pinned === 1)) {
    db.run(`UPDATE topics SET pinned = ? WHERE id = ?`, body.pinned ? 1 : 0, topicId);
  }
  if (body.closed !== undefined && body.closed !== (t.closed_at !== null)) {
    db.run(`UPDATE topics SET closed_at = ? WHERE id = ?`, body.closed ? now : null, topicId);
    lines.push({ type: 'topic_state', state: body.closed ? 'closed' : 'reopened', by: userId });
  }
  if (body.resolved !== undefined && body.resolved !== (t.resolved_at !== null)) {
    db.run(`UPDATE topics SET resolved_at = ? WHERE id = ?`, body.resolved ? now : null, topicId);
    lines.push({ type: 'topic_state', state: body.resolved ? 'resolved' : 'unresolved', by: userId });
  }
  // Each state change leaves a system line (it also re-announces the topic); a pin change only the topic.
  for (const ev of lines) postSystem(ctx, topicId, ev);
  if (lines.length === 0) ctx.events.topic(topicId);
  return topicViewFor(ctx, userId, topicId);
}

// ---------------------------------------------------------------------------------------------------
// #90 move, and moveProjectTopic
// ---------------------------------------------------------------------------------------------------

/**
 * Moves a topic and all its messages (messages.channel_id) to another channel. Both channels get a
 * topic_moved line (§4.7): the source in its "一般", the target in the moved topic itself.
 */
export function moveTopicRow(ctx: ChannelCtx, t: TopicRow, toChannelId: number, by: number): void {
  const { db, messages, access } = ctx.deps;
  const from = t.channel_id;
  if (from === toChannelId) return;
  db.tx(() => {
    db.run(`UPDATE topics SET channel_id = ? WHERE id = ?`, toChannelId, t.id);
    messages.retargetTopic(t.id, toChannelId);
  });
  access.invalidate({ channelId: from, ...(t.project_id === null ? {} : { projectId: t.project_id }) });
  access.invalidate({ channelId: toChannelId });
  const line: T.SystemEvent = { type: 'topic_moved', topicId: t.id, fromChannelId: from, toChannelId, by };
  const sourceGeneral = generalTopicIdOf(db, from);
  if (sourceGeneral !== null) postSystem(ctx, sourceGeneral, line);
  postSystem(ctx, t.id, line);
  ctx.events.topic(t.id, from);
  ctx.events.channel(from);
  ctx.events.channel(toChannelId);
}

export function moveTopic(ctx: ChannelCtx, userId: number, topicId: number, toChannelId: number): T.Topic {
  const t = mustGetTopic(ctx, topicId);
  if (t.kind === 'general') throw new HttpError('conflict', '"一般"话题不能移动');
  if (t.kind === 'paper') throw new HttpError('conflict', '论文话题随论文移动，请在论文设置里换频道');
  ctx.deps.access.requireChannel(userId, toChannelId, 'message.post');
  if (mustGetChannel(ctx, toChannelId).archived_at !== null) throw new HttpError('conflict', '目标频道已归档');
  moveTopicRow(ctx, t, toChannelId, userId);
  return topicViewFor(ctx, userId, topicId);
}

export function moveProjectTopic(ctx: ChannelCtx, projectId: number, toChannelId: number, by: number): void {
  const t = ctx.deps.db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId);
  if (!t) throw new HttpError('not_found', '论文话题不存在');
  moveTopicRow(ctx, getTopicRow(ctx.deps.db, t.id)!, toChannelId, by);
}

/** Returns the paper's topic, creating it (kind 'paper') in `channelId` when it does not exist yet. */
export function ensureProjectTopic(ctx: ChannelCtx, projectId: number, channelId: number, title: string, by: number): number {
  const { db } = ctx.deps;
  const existing = db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId);
  if (existing) return existing.id;
  const { lastInsertRowid: id } = db.run(
    `INSERT INTO topics(channel_id, kind, title, project_id, created_by, created_at) VALUES (?, 'paper', ?, ?, ?, ?)`,
    channelId, clampTitle(title), projectId, by, ctx.now());
  ctx.events.topic(id);
  return id;
}

export function renameProjectTopic(ctx: ChannelCtx, projectId: number, title: string): void {
  const t = ctx.deps.db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId);
  if (!t) return;
  ctx.deps.db.run(`UPDATE topics SET title = ? WHERE id = ?`, clampTitle(title), t.id);
  ctx.events.topic(t.id);
}

/** topics.title is 1..120 characters; paper names may be up to 200. */
function clampTitle(title: string): string {
  const chars = Array.from(title.trim() || '论文');
  return chars.length <= TITLE_MAX ? chars.join('') : `${chars.slice(0, TITLE_MAX - 1).join('')}…`;
}

// ---------------------------------------------------------------------------------------------------
// #91 pin, #92 typing
// ---------------------------------------------------------------------------------------------------

export function pinMessage(ctx: ChannelCtx, userId: number, topicId: number, messageId: number | null): T.Topic {
  mustGetTopic(ctx, topicId);
  if (messageId !== null) {
    const m = ctx.deps.db.get<{ ok: number }>(
      `SELECT 1 AS ok FROM messages WHERE id = ? AND topic_id = ? AND deleted_at IS NULL AND kind <> 'system'`, messageId, topicId);
    if (!m) throw new HttpError('invalid', '只能置顶这个话题里的消息', { field: 'messageId' });
  }
  ctx.deps.db.run(`UPDATE topics SET pinned_message_id = ? WHERE id = ?`, messageId, topicId);
  ctx.events.topic(topicId);
  return topicViewFor(ctx, userId, topicId);
}

/** Not stored; at most one broadcast per user and topic every 3 s, the rest dropped silently (§4.1). */
export function typing(ctx: ChannelCtx, userId: number, topicId: number): void {
  const t = mustGetTopic(ctx, topicId);
  if (t.closed_at !== null) return;
  if (ctx.typing.allow(userId, topicId, ctx.now())) ctx.events.typing(topicId, userId);
}

// ---------------------------------------------------------------------------------------------------
// #94 GET /api/topics/recent
// ---------------------------------------------------------------------------------------------------

const PARTICIPANT_WINDOW_MS = 30 * 86_400_000;
const PARTICIPANTS_MAX = 10;

type RecentTopic = T.Topic & { participantIds: number[]; participated: boolean };

/**
 * The home page's recent conversations and the topic group of ⌘K. Without `q`: topics of the channels the
 * user is a member of, plus the papers they were invited to — a public channel nobody joined would only
 * add noise to the table. With `q` (title search): every topic the user can read.
 */
export function recentTopics(ctx: ChannelCtx, session: SessionInfo, q: { limit?: number; before?: number; q?: string }): RecentTopic[] {
  const { db } = ctx.deps;
  const userId = session.userId;
  const channelIds = q.q
    ? readableChannelIds(db, userId, session.user.siteRole)
    : db.all<{ channel_id: number }>(`SELECT channel_id FROM channel_members WHERE user_id = ?`, userId).map(r => r.channel_id);
  const paperTopics = explicitPaperTopicIds(db, userId);
  const params: (string | number)[] = [JSON.stringify(channelIds), JSON.stringify(paperTopics)];
  let filter = '';
  if (q.before !== undefined) {
    filter += ` AND coalesce(t.last_message_at, t.created_at) < ?`;
    params.push(q.before);
  }
  if (q.q) {
    filter += ` AND t.title LIKE ? ESCAPE '\\'`;
    params.push(`%${q.q.replace(/[\\%_]/g, c => `\\${c}`)}%`);
  }
  params.push(q.limit ?? RECENT_TOPICS_DEFAULT);
  const rows = db.all<TopicRow>(
    `SELECT t.id, t.channel_id, t.kind, t.title, t.project_id, t.pinned, t.pinned_message_id, t.created_by, t.created_at,
            t.last_message_id, t.last_message_at, t.message_count, t.closed_at, t.resolved_at
       FROM topics t
      WHERE (t.channel_id IN (SELECT value FROM json_each(?)) OR t.id IN (SELECT value FROM json_each(?)))${filter}
      ORDER BY coalesce(t.last_message_at, t.created_at) DESC, t.id DESC
      LIMIT ?`, ...params);
  if (rows.length === 0) return [];
  const since = ctx.now() - PARTICIPANT_WINDOW_MS;
  const views = topicViews(db, userId, rows);
  // Both from topic_participants (migration 0200) plus one index seek per participant (messages_topic_author)
  // for their newest live message: the cost follows the number of people, not the length of the history.
  return views.map(t => ({
    ...t,
    participantIds: db.all<{ user_id: number }>(
      `SELECT x.user_id FROM (
         SELECT tp.user_id,
                (SELECT max(m.id) FROM messages m
                  WHERE m.topic_id = tp.topic_id AND m.author_id = tp.user_id AND m.deleted_at IS NULL) AS last_id
           FROM topic_participants tp WHERE tp.topic_id = ? AND tp.live > 0) x
         JOIN messages lm ON lm.id = x.last_id
        WHERE lm.created_at > ?
        ORDER BY x.last_id DESC LIMIT ?`, t.id, since, PARTICIPANTS_MAX).map(r => r.user_id),
    participated: db.get(`SELECT 1 AS x FROM topic_participants WHERE topic_id = ? AND user_id = ? AND posted > 0`, t.id, userId) !== undefined,
  }));
}
