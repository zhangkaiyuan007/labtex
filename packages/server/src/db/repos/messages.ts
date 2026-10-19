// MessageRepo (ARCH §2.3, §3.3, §3.4): SQL for the one `messages` table that holds topic messages
// (channels, WP2) and comment-thread messages (WP8). No permissions, no redaction, no events: callers do
// those. What this file guarantees:
//   - insert() keeps the denormalized state consistent in the same transaction: messages.channel_id
//     (= the topic's channel), topics/comment_threads counters and last-message pointers, mentions, and
//     the binding of uploaded attachments; a repeated (author, clientNonce) returns the existing row;
//   - every read returns fully hydrated T.Message objects (container, reactions, mentions, attachments,
//     promotedThread) — batched per page, not per row;
//   - paging follows §4.1: before / after / around message-id cursors, around = target + floor(limit/2)
//     older + the rest newer.

import {
  BINARY, HttpError, MESSAGE_PAGE_MAX, PROMOTED_PREVIEW_MAX_CHARS,
} from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { Db, MessagePage, MessageRepo, NewMessageRow, PageQuery, SqlParam } from '../../contracts.ts';

interface MessageRow {
  id: number;
  topic_id: number | null;
  channel_id: number | null;
  thread_id: number | null;
  author_id: number | null;
  kind: T.MessageKind;
  body: string;
  anchor: string | null;
  anchor_state: T.AnchorState | null;
  system: string | null;
  system_key: string | null;
  reply_to_id: number | null;
  promoted_thread_id: number | null;
  client_nonce: string | null;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
}

const COLS = `id, topic_id, channel_id, thread_id, author_id, kind, body, anchor, anchor_state, system, system_key,
  reply_to_id, promoted_thread_id, client_nonce, created_at, edited_at, deleted_at`;

/** `IN (…)` over a JSON array parameter: one cached statement whatever the number of ids. */
const IN_IDS = `IN (SELECT value FROM json_each(?))`;

type MessagePatch = Parameters<MessageRepo['update']>[1];

export class SqlMessageRepo implements MessageRepo {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, opts: { now?: () => number } = {}) {
    this.#db = db;
    this.#now = opts.now ?? Date.now;
  }

  insert(m: NewMessageRow): T.Message {
    return this.#db.tx(() => {
      if (m.clientNonce !== undefined && m.authorId !== null) {
        const existing = this.#db.get<{ id: number }>(
          `SELECT id FROM messages WHERE author_id = ? AND client_nonce = ?`, m.authorId, m.clientNonce);
        if (existing) return this.#mustGet(existing.id);
      }

      let topicId: number | null = null;
      let channelId: number | null = null;
      let threadId: number | null = null;
      if (m.container.kind === 'topic') {
        const topic = this.#db.get<{ channel_id: number }>(`SELECT channel_id FROM topics WHERE id = ?`, m.container.topicId);
        if (!topic) throw new HttpError('not_found', '话题不存在');
        topicId = m.container.topicId;
        channelId = topic.channel_id;
      } else {
        const thread = this.#db.get<{ id: number }>(`SELECT id FROM comment_threads WHERE id = ?`, m.container.threadId);
        if (!thread) throw new HttpError('not_found', '批注线程不存在');
        threadId = m.container.threadId;
      }

      const now = this.#now();
      const { lastInsertRowid: id } = this.#db.run(
        `INSERT INTO messages(topic_id, channel_id, thread_id, author_id, kind, body, anchor, anchor_state, system, system_key,
                              reply_to_id, promoted_thread_id, client_nonce, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        topicId, channelId, threadId, m.authorId, m.kind, m.body,
        m.anchor ? JSON.stringify(storedAnchor(m.anchor)) : null,
        m.kind === 'quote' ? 'ok' : null,                  // a fresh quote matches the text it was cut from
        m.system ? JSON.stringify(m.system) : null,
        m.systemKey ?? null, m.replyToId ?? null, m.promotedThreadId ?? null, m.clientNonce ?? null, now,
      );

      for (const userId of new Set(m.mentions ?? [])) {
        this.#db.run(`INSERT OR IGNORE INTO message_mentions(message_id, user_id) VALUES (?, ?)`, id, userId);
      }
      for (const attachmentId of new Set(m.attachmentIds ?? [])) {
        // Only the uploader's own, not yet sent attachments can be bound (an unbound row is a draft).
        const r = this.#db.run(
          `UPDATE message_attachments SET message_id = ? WHERE id = ? AND message_id IS NULL AND uploaded_by = ?`,
          id, attachmentId, m.authorId);
        if (r.changes === 0) throw new HttpError('invalid', '附件不存在或已经发送过', { attachmentId });
      }

      if (topicId !== null) {
        this.#db.run(
          `UPDATE topics SET message_count = message_count + 1, last_message_id = ?, last_message_at = ? WHERE id = ?`,
          id, now, topicId);
      } else {
        this.#db.run(
          `UPDATE comment_threads SET message_count = message_count + 1, last_message_at = max(last_message_at, ?) WHERE id = ?`,
          now, threadId);
      }
      return this.#mustGet(id);
    });
  }

  get(id: number): T.Message | null {
    const row = this.#db.get<MessageRow>(`SELECT ${COLS} FROM messages WHERE id = ?`, id);
    return row ? this.#hydrate([row])[0]! : null;
  }

  bySystemKey(key: string): T.Message | null {
    const row = this.#db.get<MessageRow>(`SELECT ${COLS} FROM messages WHERE system_key = ?`, key);
    return row ? this.#hydrate([row])[0]! : null;
  }

  listByTopic(topicId: number, q: PageQuery): MessagePage {
    return this.#page('topic_id', topicId, q);
  }

  listByChannel(channelId: number, q: PageQuery): MessagePage {
    return this.#page('channel_id', channelId, q);
  }

  /**
   * Quote messages anchored in a project (optionally in one file), oldest first. Only live quotes in
   * topics: a quote moved into a comment thread is represented by its thread, a deleted one by nothing.
   * The json_extract expressions must stay byte-identical to the expression indexes of 0000-init.sql.
   */
  listQuotes(projectId: number, fileId?: number): T.Message[] {
    const rows = fileId === undefined
      ? this.#db.all<MessageRow>(
          `SELECT ${COLS} FROM messages
           WHERE kind = 'quote' AND json_extract(anchor, '$.projectId') = ? AND topic_id IS NOT NULL AND deleted_at IS NULL
           ORDER BY id`, projectId)
      : this.#db.all<MessageRow>(
          `SELECT ${COLS} FROM messages
           WHERE kind = 'quote' AND json_extract(anchor, '$.fileId') = ? AND json_extract(anchor, '$.projectId') = ?
             AND topic_id IS NOT NULL AND deleted_at IS NULL
           ORDER BY id`, fileId, projectId);
    return this.#hydrate(rows);
  }

  listByThread(threadId: number): T.Message[] {
    return this.#hydrate(this.#db.all<MessageRow>(`SELECT ${COLS} FROM messages WHERE thread_id = ? ORDER BY id`, threadId));
  }

  /** Soft delete = deletedAt: the body is cleared (and leaves the search index) but the row stays as a placeholder. */
  update(id: number, patch: MessagePatch): T.Message {
    const sets: string[] = [];
    const params: SqlParam[] = [];
    const set = (sql: string, v: SqlParam) => {
      sets.push(sql);
      params.push(v);
    };
    if (patch.deletedAt !== undefined) {
      set('deleted_at = ?', patch.deletedAt);
      set('body = ?', '');
    } else if (patch.body !== undefined) {
      set('body = ?', patch.body);
    }
    if (patch.system !== undefined) set('system = ?', JSON.stringify(patch.system));
    if (patch.editedAt !== undefined) set('edited_at = ?', patch.editedAt);
    if (patch.anchorState !== undefined) set('anchor_state = ?', patch.anchorState);
    if (patch.anchor !== undefined) set('anchor = ?', JSON.stringify(storedAnchor(patch.anchor)));

    if (sets.length > 0) {
      const r = this.#db.run(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
      if (r.changes === 0) throw notFound();
    }
    return this.#mustGet(id);
  }

  /**
   * "转为批注" (§3.4): the row itself moves into the thread. The topic loses it from its counters (and as
   * pinned or last message); a promoted-quote link is dropped because thread messages cannot carry one.
   */
  moveToThread(id: number, threadId: number): T.Message {
    return this.#db.tx(() => {
      const row = this.#db.get<{ topic_id: number | null; created_at: number }>(
        `SELECT topic_id, created_at FROM messages WHERE id = ?`, id);
      if (!row) throw notFound();
      this.#db.run(
        `UPDATE messages SET topic_id = NULL, channel_id = NULL, thread_id = ?, promoted_thread_id = NULL WHERE id = ?`,
        threadId, id);
      if (row.topic_id !== null) this.#refreshTopicAfterRemoval(row.topic_id, id);
      this.#db.run(
        `UPDATE comment_threads SET message_count = message_count + 1, last_message_at = max(last_message_at, ?) WHERE id = ?`,
        row.created_at, threadId);
      return this.#mustGet(id);
    });
  }

  retargetTopic(topicId: number, channelId: number): void {
    this.#db.run(`UPDATE messages SET channel_id = ? WHERE topic_id = ?`, channelId, topicId);
  }

  toggleReaction(id: number, userId: number, emoji: string): T.Message {
    return this.#db.tx(() => {
      if (!this.#db.get(`SELECT 1 AS x FROM messages WHERE id = ?`, id)) throw notFound();
      const removed = this.#db.run(
        `DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?`, id, userId, emoji);
      if (removed.changes === 0) {
        this.#db.run(
          `INSERT INTO message_reactions(message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)`,
          id, userId, emoji, this.#now());
      }
      return this.#mustGet(id);
    });
  }

  // ---------------------------------------------------------------------------------------------------

  #mustGet(id: number): T.Message {
    const m = this.get(id);
    if (!m) throw notFound();
    return m;
  }

  #refreshTopicAfterRemoval(topicId: number, removedId: number): void {
    const last = this.#db.get<{ id: number; created_at: number }>(
      `SELECT id, created_at FROM messages WHERE topic_id = ? ORDER BY id DESC LIMIT 1`, topicId);
    this.#db.run(
      `UPDATE topics SET message_count = max(message_count - 1, 0), last_message_id = ?, last_message_at = ?,
              pinned_message_id = CASE WHEN pinned_message_id = ? THEN NULL ELSE pinned_message_id END
       WHERE id = ?`,
      last?.id ?? null, last?.created_at ?? null, removedId, topicId);
  }

  #page(col: 'topic_id' | 'channel_id', value: number, q: PageQuery): MessagePage {
    const limit = Math.min(Math.max(Math.trunc(q.limit), 1), MESSAGE_PAGE_MAX);
    const sel = `SELECT ${COLS} FROM messages WHERE ${col} = ?`;
    const exists = (op: '<' | '>', id: number) =>
      this.#db.get(`SELECT 1 AS x FROM messages WHERE ${col} = ? AND id ${op} ? LIMIT 1`, value, id) !== undefined;

    let rows: MessageRow[];
    let hasMoreBefore: boolean;
    let hasMoreAfter: boolean;
    if (q.around !== undefined) {
      const nBefore = Math.floor(limit / 2);
      const nAfter = limit - nBefore;
      const older = this.#db.all<MessageRow>(`${sel} AND id < ? ORDER BY id DESC LIMIT ?`, value, q.around, nBefore + 1);
      const newer = this.#db.all<MessageRow>(`${sel} AND id >= ? ORDER BY id ASC LIMIT ?`, value, q.around, nAfter + 1);
      hasMoreBefore = older.length > nBefore;
      hasMoreAfter = newer.length > nAfter;
      rows = [...older.slice(0, nBefore).reverse(), ...newer.slice(0, nAfter)];
    } else if (q.after !== undefined) {
      const newer = this.#db.all<MessageRow>(`${sel} AND id > ? ORDER BY id ASC LIMIT ?`, value, q.after, limit + 1);
      hasMoreAfter = newer.length > limit;
      rows = newer.slice(0, limit);
      hasMoreBefore = exists('<', rows.length > 0 ? rows[0]!.id : q.after + 1);
    } else if (q.before !== undefined) {
      const older = this.#db.all<MessageRow>(`${sel} AND id < ? ORDER BY id DESC LIMIT ?`, value, q.before, limit + 1);
      hasMoreBefore = older.length > limit;
      rows = older.slice(0, limit).reverse();
      hasMoreAfter = exists('>', rows.length > 0 ? rows[rows.length - 1]!.id : q.before - 1);
    } else {
      const latest = this.#db.all<MessageRow>(`${sel} ORDER BY id DESC LIMIT ?`, value, limit + 1);
      hasMoreBefore = latest.length > limit;
      rows = latest.slice(0, limit).reverse();
      hasMoreAfter = false;
    }
    return { messages: this.#hydrate(rows), hasMoreBefore, hasMoreAfter };
  }

  /** Rows → T.Message with one query per child table for the whole batch. */
  #hydrate(rows: MessageRow[]): T.Message[] {
    if (rows.length === 0) return [];
    const ids = JSON.stringify(rows.map(r => r.id));

    const reactions = new Map<number, Map<string, number[]>>();
    for (const r of this.#db.all<{ message_id: number; emoji: string; user_id: number }>(
      `SELECT message_id, emoji, user_id FROM message_reactions WHERE message_id ${IN_IDS} ORDER BY message_id, created_at, user_id`, ids)) {
      let byEmoji = reactions.get(r.message_id);
      if (!byEmoji) reactions.set(r.message_id, (byEmoji = new Map()));
      const users = byEmoji.get(r.emoji);
      if (users) users.push(r.user_id);
      else byEmoji.set(r.emoji, [r.user_id]);
    }

    const mentions = groupBy(this.#db.all<{ message_id: number; user_id: number }>(
      `SELECT message_id, user_id FROM message_mentions WHERE message_id ${IN_IDS} ORDER BY message_id, user_id`, ids),
      r => r.message_id, r => r.user_id);

    const attachments = groupBy(this.#db.all<{
      id: number; message_id: number; filename: string; mime: string; size: number; width: number | null; height: number | null;
    }>(`SELECT id, message_id, filename, mime, size, width, height FROM message_attachments WHERE message_id ${IN_IDS} ORDER BY id`, ids),
      r => r.message_id,
      (r): T.Attachment => ({ id: r.id, filename: r.filename, mime: r.mime, size: r.size, width: r.width, height: r.height,
                              url: BINARY.attachment(r.id, r.filename) }));

    const threadIds = [...new Set(rows.flatMap(r => (r.thread_id === null ? [] : [r.thread_id])))];
    const threadProject = new Map(threadIds.length === 0 ? [] : this.#db
      .all<{ id: number; project_id: number }>(`SELECT id, project_id FROM comment_threads WHERE id ${IN_IDS}`, JSON.stringify(threadIds))
      .map(r => [r.id, r.project_id] as const));

    const promoted = new Map<number, NonNullable<T.Message['promotedThread']>>();
    for (const tid of new Set(rows.flatMap(r => (r.promoted_thread_id === null ? [] : [r.promoted_thread_id])))) {
      const summary = this.#promotedSummary(tid);
      if (summary) promoted.set(tid, summary);
    }

    return rows.map((r): T.Message => {
      const deleted = r.deleted_at !== null;
      const container: T.MessageContainer = r.topic_id !== null
        ? { kind: 'topic', topicId: r.topic_id }
        : { kind: 'thread', threadId: r.thread_id!, projectId: threadProject.get(r.thread_id!) ?? 0 };
      return {
        id: r.id,
        container,
        authorId: r.author_id,
        kind: r.kind,
        body: deleted ? '' : r.body,
        anchor: r.anchor === null ? null : (JSON.parse(r.anchor) as T.TextAnchor),
        anchorState: r.anchor_state,
        system: r.system === null ? null : (JSON.parse(r.system) as T.SystemEvent),
        replyToId: r.reply_to_id,
        reactions: [...(reactions.get(r.id) ?? new Map<string, number[]>())].map(([emoji, userIds]) => ({ emoji, userIds })),
        mentions: deleted ? [] : (mentions.get(r.id) ?? []),
        attachments: deleted ? [] : (attachments.get(r.id) ?? []),
        promotedThreadId: r.promoted_thread_id,
        promotedThread: r.promoted_thread_id === null ? null : (promoted.get(r.promoted_thread_id) ?? null),
        createdAt: r.created_at,
        editedAt: r.edited_at,
        deleted,
        clientNonce: r.client_nonce,
      };
    });
  }

  /**
   * Message.promotedThread (§3.4): replies = live thread messages after the first comment; participants =
   * distinct authors of live messages in order of first appearance; preview = the first comment as plain
   * text, ≤ 64 characters.
   */
  #promotedSummary(threadId: number): NonNullable<T.Message['promotedThread']> | null {
    const thread = this.#db.get<{ resolved_at: number | null }>(`SELECT resolved_at FROM comment_threads WHERE id = ?`, threadId);
    if (!thread) return null;
    const msgs = this.#db.all<{ author_id: number | null; body: string; deleted_at: number | null }>(
      `SELECT author_id, body, deleted_at FROM messages WHERE thread_id = ? ORDER BY id`, threadId);
    const participants: number[] = [];
    for (const m of msgs) {
      if (m.deleted_at === null && m.author_id !== null && !participants.includes(m.author_id)) participants.push(m.author_id);
    }
    const first = msgs[0];
    return {
      replyCount: msgs.slice(1).filter(m => m.deleted_at === null).length,
      participantIds: participants,
      resolved: thread.resolved_at !== null,
      preview: first && first.deleted_at === null ? plainText(first.body, PROMOTED_PREVIEW_MAX_CHARS) : '',
    };
  }
}

function notFound(): HttpError {
  return new HttpError('not_found', '消息不存在');
}

/** The stored anchor never carries the per-reader `redacted` flag. */
function storedAnchor(a: T.TextAnchor): T.TextAnchor {
  const { redacted: _redacted, ...rest } = a;
  return rest;
}

function groupBy<R, V>(rows: R[], key: (r: R) => number, value: (r: R) => V): Map<number, V[]> {
  const out = new Map<number, V[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(value(r));
    else out.set(k, [value(r)]);
  }
  return out;
}

/**
 * Markdown → one line of plain text for previews (topic list, promoted-thread chip): drops code fences,
 * emphasis, link targets, heading and list markers, collapses whitespace, and truncates to `max`
 * characters (code points) with a trailing '…'. Math is kept as written.
 */
export function plainText(md: string, max: number): string {
  const text = md
    .replace(/```[^\n]*\n?/g, '')                       // fence lines (keep the code itself)
    .replace(/`([^`]*)`/g, '$1')                        // inline code
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')           // images → alt text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')            // links → text
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '') // headings, quotes, list markers
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')              // strong, strike
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*)[*_](?=[^\w*]|$)/g, '$1$2') // emphasis
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, Math.max(0, max - 1)).join('') + '…';
}
