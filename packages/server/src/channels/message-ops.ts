// Message operations (ARCH §4.4 #37–#43, #89, #93; ChannelService.postSystem / upsertSystem /
// publishMessageUpdated). MessageRepo does the SQL; this file adds what the repo leaves to its callers:
// access rules beyond `perm`, the clientNonce short-cut, mentions, the author's read mark, redaction of
// every response and the events (§5.6).

import { HttpError, MESSAGE_PAGE_SIZE } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { canReadProjectFor } from '../access/access.ts';
import { redactMessage, redactMessagesFor } from '../access/redact.ts';
import type { PageQuery } from '../contracts.ts';
import { log } from '../log.ts';
import type { ChannelCtx } from './context.ts';
import { mentionedUsernames } from './mentions.ts';
import { getChannelRow, getTopicRow, type TopicRow } from './views.ts';

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

export function mustGetTopic(ctx: ChannelCtx, topicId: number): TopicRow {
  const row = getTopicRow(ctx.deps.db, topicId);
  if (!row) throw new HttpError('not_found', '话题不存在');
  return row;
}

function notFound(): HttpError {
  return new HttpError('not_found', '消息不存在');
}

/** A message the user may read (topic: topicAccess.canRead; thread: comment.read), else 404. */
export function readableMessage(ctx: ChannelCtx, userId: number, messageId: number): T.Message {
  const m = ctx.deps.messages.get(messageId);
  if (!m) throw notFound();
  if (m.container.kind === 'topic') {
    if (!ctx.deps.access.topicAccess(userId, m.container.topicId).canRead) throw notFound();
  } else {
    try {
      ctx.deps.access.requireProject(userId, m.container.projectId, 'comment.read');
    } catch {
      throw notFound();
    }
  }
  return m;
}

/** Whether `fn` (an Access require* call) passes. */
function allowed(fn: () => unknown): boolean {
  try {
    fn();
    return true;
  } catch (err) {
    if (err instanceof HttpError) return false;
    throw err;
  }
}

function redactFor(ctx: ChannelCtx, userId: number, m: T.Message): T.Message {
  return redactMessage(m, canReadProjectFor(ctx.deps.access, userId));
}

/** The message `authorId` already created with `clientNonce`, if any (the outbox's retry key, §8.8). */
export function existingByNonce(ctx: ChannelCtx, authorId: number, clientNonce: string): T.Message | null {
  const r = ctx.deps.db.get<{ id: number }>(`SELECT id FROM messages WHERE author_id = ? AND client_nonce = ?`, authorId, clientNonce);
  return r ? ctx.deps.messages.get(r.id) : null;
}

/** Moves the reader's mark forward (never back), capped at the topic's newest message. Returns the new mark, or null when unchanged. */
function advanceReadMark(ctx: ChannelCtx, userId: number, topicId: number, messageId: number): number | null {
  const { db } = ctx.deps;
  const newest = db.get<{ id: number | null }>(`SELECT max(id) AS id FROM messages WHERE topic_id = ?`, topicId)?.id ?? 0;
  const mark = Math.min(messageId, newest);
  if (mark <= 0) return null;
  const before = db.get<{ last: number }>(
    `SELECT last_read_message_id AS last FROM topic_reads WHERE user_id = ? AND topic_id = ?`, userId, topicId)?.last ?? 0;
  if (mark <= before) return null;
  db.run(
    `INSERT INTO topic_reads(user_id, topic_id, last_read_message_id) VALUES (?, ?, ?)
     ON CONFLICT(user_id, topic_id) DO UPDATE SET last_read_message_id = max(last_read_message_id, excluded.last_read_message_id)`,
    userId, topicId, mark);
  return mark;
}

/** Refreshes the "来自批注" excerpt of a promoted quote when the thread's first comment changed (§3.4). */
function refreshPromotedQuote(ctx: ChannelCtx, m: T.Message): void {
  if (m.container.kind !== 'thread') return;
  const t = ctx.deps.db.get<{ promoted: number | null; first: number | null }>(
    `SELECT promoted_message_id AS promoted, (SELECT min(id) FROM messages WHERE thread_id = ct.id) AS first
       FROM comment_threads ct WHERE ct.id = ?`, m.container.threadId);
  if (t?.promoted && t.first === m.id) publishMessageUpdated(ctx, t.promoted);
}

// ---------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------

export interface PageInput { before?: number; after?: number; around?: number; limit?: number }

function pageQuery(q: PageInput): PageQuery {
  return { before: q.before, after: q.after, around: q.around, limit: q.limit ?? MESSAGE_PAGE_SIZE };
}

/** #37 */
export function listTopicMessages(ctx: ChannelCtx, userId: number, topicId: number, q: PageInput) {
  const page = ctx.deps.messages.listByTopic(topicId, pageQuery(q));
  return { ...page, messages: redactMessagesFor(ctx.deps.access, userId, page.messages) };
}

/** #89: the channel's "全部消息" timeline, paged on messages.channel_id only (§3.4). */
export function listChannelMessages(ctx: ChannelCtx, userId: number, channelId: number, q: PageInput) {
  const page = ctx.deps.messages.listByChannel(channelId, pageQuery(q));
  return { ...page, messages: redactMessagesFor(ctx.deps.access, userId, page.messages) };
}

/** #93: where a message lives now (it may have moved topic, channel, or into a comment thread). */
export function getMessage(ctx: ChannelCtx, userId: number, messageId: number) {
  const m = readableMessage(ctx, userId, messageId);
  const topicId = m.container.kind === 'topic' ? m.container.topicId : null;
  const channelId = topicId === null ? null
    : (ctx.deps.db.get<{ channel_id: number }>(`SELECT channel_id FROM topics WHERE id = ?`, topicId)?.channel_id ?? null);
  return {
    message: redactFor(ctx, userId, m),
    channelId,
    topicId,
    threadId: m.container.kind === 'thread' ? m.container.threadId : null,
  };
}

/**
 * #98: the paper's live quotes the caller may see. `project.read` (checked by the route) covers the
 * paper's text, not the channels it is discussed in: each quote also needs topicAccess.canRead on its
 * topic, or a viewer outside a private channel (or a guest outside a public one) would read that
 * channel's messages through the margin markers. The access cache makes the per-topic check cheap.
 */
export function listProjectQuotes(ctx: ChannelCtx, userId: number, projectId: number, fileId?: number): T.Message[] {
  const readable = new Map<number, boolean>();
  const canRead = (topicId: number) => {
    let ok = readable.get(topicId);
    if (ok === undefined) readable.set(topicId, ok = ctx.deps.access.topicAccess(userId, topicId).canRead);
    return ok;
  };
  const visible = ctx.deps.messages.listQuotes(projectId, fileId)
    .filter(m => m.container.kind === 'topic' && canRead(m.container.topicId));
  return redactMessagesFor(ctx.deps.access, userId, visible);
}

// ---------------------------------------------------------------------------------------------------
// #38 POST /api/topics/:topicId/messages
// ---------------------------------------------------------------------------------------------------

/**
 * Posts a message. A repeated clientNonce returns the message it created the first time, without events
 * or rate limiting: the outbox retries with the same nonce until it gets an answer (§8.8).
 */
export async function postMessage(ctx: ChannelCtx, userId: number, topicId: number, input: T.PostMessage): Promise<T.Message> {
  const { deps } = ctx;
  const again = existingByNonce(ctx, userId, input.clientNonce);
  if (again) return redactFor(ctx, userId, again);

  const topic = mustGetTopic(ctx, topicId);
  if (topic.closed_at !== null) throw new HttpError('conflict', '这个话题已关闭');
  if (getChannelRow(deps.db, topic.channel_id)?.archived_at != null) throw new HttpError('conflict', '频道已归档');

  const max = deps.settings.get().limits.messagesPer10s;
  const wait = ctx.messageLimit.take(userId, max, ctx.now());
  if (wait > 0) throw new HttpError('rate_limited', '发得太快了，请稍后再发', { retryAfterMs: wait });

  if (input.replyToId !== undefined) {
    const target = deps.messages.get(input.replyToId);
    if (!target || target.container.kind !== 'topic' || target.container.topicId !== topicId) {
      throw new HttpError('invalid', '回复的消息不在这个话题里', { field: 'replyToId' });
    }
  }

  let anchor: T.TextAnchor | undefined;
  if (input.quote) {
    const { projectId, fileId } = input.quote;
    // §4.3: quoting needs project.read on the paper (the server never trusts the client's anchor alone).
    if (deps.access.projectRole(userId, projectId) === null) throw new HttpError('forbidden', '你没有这篇论文的访问权限');
    const file = deps.db.get<{ kind: string }>(`SELECT kind FROM files WHERE id = ? AND project_id = ?`, fileId, projectId);
    if (!file || file.kind !== 'text') throw new HttpError('invalid', '引用的文件不存在', { field: 'quote.fileId' });
    let sha: string | null = null;
    try {
      // The snapshot that surely contains the quoted text ("查看引用时的版本", §8.8).
      sha = await deps.history.ensureSnapshot(projectId);
    } catch (err) {
      log.warn('history.ensureSnapshot failed; quote without sha', { err, projectId });
    }
    anchor = { ...input.quote, sha };
  }

  // Everything after the await runs in one tick, so the nonce check and the insert cannot interleave with
  // a concurrent retry of the same message.
  const raced = existingByNonce(ctx, userId, input.clientNonce);
  if (raced) return redactFor(ctx, userId, raced);

  const mentions = resolveMentions(ctx, userId, topicId, input.body);
  const message = deps.messages.insert({
    container: { kind: 'topic', topicId },
    authorId: userId,
    kind: anchor ? 'quote' : 'text',
    body: input.body,
    anchor,
    replyToId: input.replyToId,
    clientNonce: input.clientNonce,
    mentions,
    attachmentIds: input.attachmentIds,
  });
  const mark = advanceReadMark(ctx, userId, topicId, message.id);

  ctx.events.message('message.created', message, topic.channel_id);
  ctx.events.topic(topicId);
  ctx.events.mentions(message, topic.channel_id, mentions);
  if (mark !== null) ctx.events.readUpdated(userId, topicId, mark);
  return redactFor(ctx, userId, message);
}

/** Users @mentioned in `body` who exist, are enabled, can read the topic, and are not the author. */
function resolveMentions(ctx: ChannelCtx, authorId: number, topicId: number, body: string): number[] {
  const names = mentionedUsernames(body);
  if (names.length === 0) return [];
  const users = ctx.deps.db.all<{ id: number }>(
    `SELECT id FROM users WHERE disabled_at IS NULL AND lower(username) IN (SELECT value FROM json_each(?)) ORDER BY id`,
    JSON.stringify(names));
  return users.map(u => u.id).filter(id => id !== authorId && ctx.deps.access.topicAccess(id, topicId).canRead);
}

// ---------------------------------------------------------------------------------------------------
// #39 read marks
// ---------------------------------------------------------------------------------------------------

export function markRead(ctx: ChannelCtx, userId: number, topicId: number, lastReadMessageId: number): void {
  const mark = advanceReadMark(ctx, userId, topicId, lastReadMessageId);
  // Only the reader's own tabs learn about it (§5.6 read.updated).
  if (mark !== null) ctx.events.readUpdated(userId, topicId, mark);
}

// ---------------------------------------------------------------------------------------------------
// #40 edit, #41 delete, #42 reactions
// ---------------------------------------------------------------------------------------------------

/** Whether the author may still write where the message lives (topic: post; thread: comment.write). */
function canWriteThere(ctx: ChannelCtx, userId: number, m: T.Message): boolean {
  return m.container.kind === 'topic'
    ? ctx.deps.access.topicAccess(userId, m.container.topicId).canPost
    : allowed(() => ctx.deps.access.requireProject(userId, (m.container as { projectId: number }).projectId, 'comment.write'));
}

function afterChange(ctx: ChannelCtx, m: T.Message): void {
  ctx.events.message('message.updated', m);
  if (m.container.kind === 'topic') ctx.events.topic(m.container.topicId);
  refreshPromotedQuote(ctx, m);
}

export function editMessage(ctx: ChannelCtx, userId: number, messageId: number, body: string): T.Message {
  const m = readableMessage(ctx, userId, messageId);
  if (m.kind === 'system' || m.authorId !== userId) throw new HttpError('forbidden', '只能编辑自己的消息');
  if (m.deleted) throw new HttpError('conflict', '消息已删除');
  if (!canWriteThere(ctx, userId, m)) throw new HttpError('forbidden', '你已经不能在这里发言');
  if (body === m.body) return redactFor(ctx, userId, m);
  const updated = ctx.deps.messages.update(messageId, { body, editedAt: ctx.now() });
  afterChange(ctx, updated);
  return redactFor(ctx, userId, updated);
}

export function deleteMessage(ctx: ChannelCtx, userId: number, messageId: number): T.Message {
  const { deps } = ctx;
  const m = readableMessage(ctx, userId, messageId);
  if (m.kind === 'system') throw new HttpError('forbidden', '系统消息不能删除');
  if (m.deleted) return redactFor(ctx, userId, m);
  const own = m.authorId === userId && canWriteThere(ctx, userId, m);
  const moderator = m.container.kind === 'topic'
    ? allowed(() => {
        const channelId = deps.db.get<{ channel_id: number }>(
          `SELECT channel_id FROM topics WHERE id = ?`, (m.container as { topicId: number }).topicId)!.channel_id;
        deps.access.requireChannel(userId, channelId, 'message.moderate');
      })
    : allowed(() => deps.access.requireProject(userId, (m.container as { projectId: number }).projectId, 'comment.moderate'));
  if (!own && !moderator) throw new HttpError('forbidden', '只能删除自己的消息');

  const updated = deps.messages.update(messageId, { deletedAt: ctx.now() });
  if (m.container.kind === 'topic') {
    deps.db.run(`UPDATE topics SET pinned_message_id = NULL WHERE id = ? AND pinned_message_id = ?`, m.container.topicId, messageId);
  }
  afterChange(ctx, updated);
  return redactFor(ctx, userId, updated);
}

export function toggleReaction(ctx: ChannelCtx, userId: number, messageId: number, emoji: string): T.Message {
  const m = readableMessage(ctx, userId, messageId);
  // Reacting is part of message.post in the channel matrix (§4.3); in a thread it needs comment.read (#42).
  if (m.container.kind === 'topic' && !ctx.deps.access.topicAccess(userId, m.container.topicId).canPost) {
    throw new HttpError('forbidden', '加入频道后才能回应');
  }
  if (m.kind === 'system' || m.deleted) throw new HttpError('conflict', '这条消息不能回应');
  const updated = ctx.deps.messages.toggleReaction(messageId, userId, emoji);
  ctx.events.message('message.updated', updated);
  return redactFor(ctx, userId, updated);
}

// ---------------------------------------------------------------------------------------------------
// #43 POST /api/messages/:messageId/to-comment
// ---------------------------------------------------------------------------------------------------

/**
 * "转为批注" (§3.4): WP8's createFromMessage creates the thread and moves the row into it; the original
 * topic keeps a moved_to_comment line and its readers get the move as a message.updated.
 */
export function toComment(ctx: ChannelCtx, userId: number, messageId: number): T.CommentThread {
  const { deps } = ctx;
  const m = readableMessage(ctx, userId, messageId);
  if (m.container.kind !== 'topic' || m.kind !== 'quote' || !m.anchor) throw new HttpError('conflict', '只有带锚点的消息可以转为批注');
  if (m.deleted) throw new HttpError('conflict', '消息已删除');
  const topicId = m.container.topicId;
  const projectId = m.anchor.projectId;
  deps.access.requireProject(userId, projectId, 'comment.write');
  const channelId = deps.db.get<{ channel_id: number }>(`SELECT channel_id FROM topics WHERE id = ?`, topicId)!.channel_id;

  const thread = deps.comments.createFromMessage(messageId, userId);
  let moved = deps.messages.get(messageId)!;
  if (moved.container.kind === 'topic') {
    // The contract says createFromMessage moves the row; make sure the move happened either way.
    moved = deps.messages.moveToThread(messageId, thread.id);
  }
  postSystem(ctx, topicId, { type: 'moved_to_comment', threadId: thread.id, projectId, messageId, by: userId });
  ctx.events.messageLeftTopic(moved, topicId, channelId);
  return thread;
}

// ---------------------------------------------------------------------------------------------------
// System messages (ChannelService)
// ---------------------------------------------------------------------------------------------------

/** Inserts a system line and announces it; an existing systemKey returns that message unchanged. */
export function postSystem(ctx: ChannelCtx, topicId: number, ev: T.SystemEvent, systemKey?: string): T.Message {
  if (systemKey !== undefined) {
    const existing = ctx.deps.messages.bySystemKey(systemKey);
    if (existing) return existing;
  }
  const message = ctx.deps.messages.insert({ container: { kind: 'topic', topicId }, authorId: null, kind: 'system', body: '', system: ev, systemKey });
  ctx.events.message('message.created', message);
  ctx.events.topic(topicId);
  return message;
}

/** Updates the card with this key in place (message.updated) or creates it (message.created). */
export function upsertSystem(ctx: ChannelCtx, systemKey: string, topicId: number, ev: T.SystemEvent): T.Message {
  const existing = ctx.deps.messages.bySystemKey(systemKey);
  if (!existing) return postSystem(ctx, topicId, ev, systemKey);
  const updated = ctx.deps.messages.update(existing.id, { system: ev });
  ctx.events.message('message.updated', updated);
  return updated;
}

/** Re-serializes a message (promotedThread, anchorState) and announces it, redacted per reader. */
export function publishMessageUpdated(ctx: ChannelCtx, messageId: number): void {
  const m = ctx.deps.messages.get(messageId);
  if (m) ctx.events.message('message.updated', m);
}

/**
 * Announces a topic message another module inserted with MessageRepo.insert (WP8's promote, #69):
 * message.created redacted per reader, then topic.upsert so the topic lists show the new last message.
 * Mentions stay the inserting module's business. A thread message or an unknown id is ignored.
 */
export function publishMessageCreated(ctx: ChannelCtx, messageId: number): void {
  const m = ctx.deps.messages.get(messageId);
  if (!m || m.container.kind !== 'topic') return;
  ctx.events.message('message.created', m);
  ctx.events.topic(m.container.topicId);
}
