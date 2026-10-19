// The comments module of core (ARCH §8.7, §4.4 #64–69): comment threads anchored in text files, their
// messages (rows of the shared `messages` table with thread_id), resolution, promotion to a channel topic,
// "转为批注" from a quote message (CommentService.createFromMessage), @-mentions, the comments_digest line,
// and the server-side anchor check (detach.ts).
//
// Events (all through EventHub):
//   thread.upsert / thread.removed           → project audience
//   message.created / .updated (thread)       → project audience, channelId null, redacted per reader
//   message.created (promoted quote)          → the topic's audience, redacted per reader, then topic.upsert
//                                                (both through ChannelService.publishMessageCreated)
//   mention                                   → each mentioned user who can read the comment (or topic)
// Permissions beyond the route's declared `perm` (resolve your own, delete without others' replies, re-anchor
// needs comment.moderate, the target topic of a promotion) are checked here.

import { can, GIT_SHA_RE, HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { messageEventOptions, redactMessagesFor } from '../access/redact.ts';
import type { CommentService, Deps } from '../contracts.ts';
import { log } from '../log.ts';
import { decodeAnchorPosition, encodeAnchorPosition, lineEndOf } from './codec.ts';
import { AnchorWatcher } from './detach.ts';
import { bumpDigest, digestSection, sectionOfFile } from './digest.ts';
import { resolveMentions } from './mentions.ts';
import { getThreadRow, insertThreadRow, listThreadRows, threadView, type ThreadRow, type ThreadStatus } from './threads.ts';

export interface CommentsOptions {
  now?: () => number;
}

interface Mentions { notify: number[]; ignored: number[] }
type MessageEvent = Extract<T.ServerEvent, { type: 'message.created' | 'message.updated' }>;

export class CommentsModule implements CommentService {
  readonly #deps: Deps;
  readonly #now: () => number;
  readonly watcher: AnchorWatcher;

  /** `deps` may be main.ts's late-bound object: members are read when a method runs. */
  constructor(deps: Deps, opts: CommentsOptions = {}) {
    this.#deps = deps;
    this.#now = opts.now ?? Date.now;
    this.watcher = new AnchorWatcher(deps, { now: () => this.#now(), threadChanged: id => this.publishThread(id) });
  }

  /** Starts the anchor check on every store of a text file and on file-tree changes. */
  start(): () => void {
    return this.watcher.attach();
  }

  // =====================================================================================================
  // #64 list
  // =====================================================================================================

  list(userId: number, projectId: number, q: { status?: ThreadStatus; fileId?: number }): T.CommentThread[] {
    return listThreadRows(this.#deps.db, projectId, { status: q.status ?? 'all', fileId: q.fileId }).map(r => this.#full(r, userId));
  }

  // =====================================================================================================
  // #65 create
  // =====================================================================================================

  async create(userId: number, projectId: number, req: T.CreateThread): Promise<T.CommentThread> {
    const retried = this.#threadOfNonce(userId, req.clientNonce, projectId);
    if (retried) return this.#full(retried, userId);

    const from = decodeAnchorPosition(req.from);
    const to = decodeAnchorPosition(req.to);
    if (!from || !to) throw new HttpError('invalid', '锚点不合法', { field: from ? 'to' : 'from' });
    const file = this.#textFile(projectId, req.fileId);

    // §8.7: snapshot first, so [查看快照] of a later detached card shows the commented text.
    const snapshotSha = await this.#ensureSnapshot(projectId);
    const mentions = this.#threadMentions(projectId, req.body, userId);
    const now = this.#now();
    const { db, messages } = this.#deps;

    const created = db.tx(() => {
      // A retry that raced past the first check while the snapshot was being taken.
      const again = this.#threadOfNonce(userId, req.clientNonce, projectId);
      if (again) return { row: again, message: null };
      const threadId = insertThreadRow(db, {
        projectId, fileId: req.fileId, from, to, quotedText: req.quotedText, lineHint: req.lineHint, pathHint: file.path,
        detachedAt: null, snapshotSha, createdBy: userId, createdAt: now, originMessageId: null,
      });
      const message = messages.insert({
        container: { kind: 'thread', threadId, projectId }, authorId: userId, kind: 'text', body: req.body,
        clientNonce: req.clientNonce, mentions: mentions.notify,
      });
      return { row: getThreadRow(db, threadId)!, message };
    });

    if (created.message) {
      this.publishThread(created.row.id);
      this.#publishThreadMessage('message.created', created.message);
      this.#notify(created.message, mentions.notify, null);
      bumpDigest(this.#deps, {
        projectId, userId, action: 'added', threadId: created.row.id, now,
        section: digestSection(sectionOfFile(this.#deps, req.fileId, req.lineHint)),
      });
    }
    return this.#full(created.row, userId);
  }

  // =====================================================================================================
  // #66 reply
  // =====================================================================================================

  reply(userId: number, threadId: number, req: { body: string; clientNonce: string }): { message: T.Message; ignoredMentions: number[] } {
    const row = this.#mustThread(threadId);
    const mentions = this.#threadMentions(row.project_id, req.body, userId);
    const { db, messages } = this.#deps;

    const previous = db.get<{ id: number; thread_id: number | null }>(
      `SELECT id, thread_id FROM messages WHERE author_id = ? AND client_nonce = ?`, userId, req.clientNonce);
    if (previous) {
      // A retry of a reply that already went through: same answer, nothing announced twice.
      if (previous.thread_id !== threadId) throw new HttpError('conflict', '这个 clientNonce 已经用过了');
      return { message: this.#redacted(userId, [messages.get(previous.id)!])[0]!, ignoredMentions: mentions.ignored };
    }
    if (row.resolved_at !== null) throw new HttpError('conflict', '这条批注已经解决，重新打开后才能回复');

    const message = messages.insert({
      container: { kind: 'thread', threadId, projectId: row.project_id }, authorId: userId, kind: 'text', body: req.body,
      clientNonce: req.clientNonce, mentions: mentions.notify,
    });
    this.#publishThreadMessage('message.created', message);
    this.#notify(message, mentions.notify, null);
    // The "批注线程 · N 条回复" pill of the promoted quote counts replies (§3.4).
    for (const id of this.#promotedMessageIds(threadId)) this.#deps.channels.publishMessageUpdated(id);
    return { message: this.#redacted(userId, [message])[0]!, ignoredMentions: mentions.ignored };
  }

  // =====================================================================================================
  // #67 resolve / reopen / re-anchor
  // =====================================================================================================

  patch(userId: number, role: T.ProjectRole, threadId: number, req: { resolved?: boolean; anchor?: T.AnchorInput }): T.CommentThread {
    const row = this.#mustThread(threadId);
    const moderate = can(role, 'comment.moderate');
    if (req.anchor !== undefined && !moderate) throw new HttpError('forbidden', '只有编辑者可以重新锚定批注');
    if (req.resolved !== undefined && !moderate && row.created_by !== userId) {
      throw new HttpError('forbidden', '只能解决或重新打开自己发起的批注');
    }

    let anchor: { from: Uint8Array; to: Uint8Array; path: string } | null = null;
    if (req.anchor) {
      const from = decodeAnchorPosition(req.anchor.from);
      const to = decodeAnchorPosition(req.anchor.to);
      if (!from || !to) throw new HttpError('invalid', '锚点不合法', { field: from ? 'anchor.to' : 'anchor.from' });
      anchor = { from, to, path: this.#textFile(row.project_id, req.anchor.fileId).path };
    }

    const now = this.#now();
    const { db } = this.#deps;
    let resolvedNow = false;
    let resolutionChanged = false;
    db.tx(() => {
      if (anchor && req.anchor) {
        db.run(
          `UPDATE comment_threads SET file_id = ?, anchor_from = ?, anchor_to = ?, quoted_text = ?, line_hint = ?, path_hint = ?,
                  detached_at = NULL WHERE id = ?`,
          req.anchor.fileId, anchor.from, anchor.to, req.anchor.quotedText, req.anchor.lineHint, anchor.path, threadId);
      }
      if (req.resolved === true && row.resolved_at === null) {
        db.run(`UPDATE comment_threads SET resolved_at = ?, resolved_by = ? WHERE id = ?`, now, userId, threadId);
        resolvedNow = true;
        resolutionChanged = true;
      } else if (req.resolved === false && row.resolved_at !== null) {
        db.run(`UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL WHERE id = ?`, threadId);
        resolutionChanged = true;
      }
    });

    const updated = this.#mustThread(threadId);
    if (anchor || resolutionChanged) this.publishThread(threadId);
    if (resolutionChanged) for (const id of this.#promotedMessageIds(threadId)) this.#deps.channels.publishMessageUpdated(id);
    if (resolvedNow) {
      bumpDigest(this.#deps, {
        projectId: row.project_id, userId, action: 'resolved', threadId, now,
        section: digestSection(sectionOfFile(this.#deps, updated.file_id, updated.line_hint)),
      });
    }
    return this.#full(updated, userId);
  }

  // =====================================================================================================
  // #68 delete
  // =====================================================================================================

  remove(userId: number, role: T.ProjectRole, threadId: number): void {
    const row = this.#mustThread(threadId);
    if (!can(role, 'comment.moderate')) {
      if (row.created_by !== userId) throw new HttpError('forbidden', '只能删除自己发起的批注');
      const others = this.#deps.db.get<{ n: number }>(
        `SELECT count(*) AS n FROM messages WHERE thread_id = ? AND deleted_at IS NULL AND (author_id IS NULL OR author_id <> ?)`,
        threadId, userId)!.n;
      if (others > 0) throw new HttpError('forbidden', '已经有人回复，只有编辑者可以删除这条批注');
    }
    // Quotes promoted from it lose the link (ON DELETE SET NULL) and must be re-sent without their pill.
    const promoted = this.#promotedMessageIds(threadId);
    this.#deps.db.run(`DELETE FROM comment_threads WHERE id = ?`, threadId);   // its messages cascade
    this.#deps.events.publish({ type: 'thread.removed', projectId: row.project_id, threadId }, { kind: 'project', projectId: row.project_id });
    for (const id of promoted) this.#deps.channels.publishMessageUpdated(id);
  }

  // =====================================================================================================
  // #69 promote to a channel topic
  // =====================================================================================================

  async promote(userId: number, threadId: number, req: { topicId?: number; note?: string }): Promise<T.Message> {
    let row = this.#mustThread(threadId);
    const projectId = row.project_id;
    const topicId = req.topicId ?? this.#deps.projects.topicIdOf(projectId);
    if (topicId === null) throw new HttpError('conflict', '这篇论文没有讨论话题');
    const ta = this.#deps.access.topicAccess(userId, topicId);
    if (!ta.canRead) throw new HttpError('not_found', '话题不存在');
    if (!ta.canPost) throw new HttpError('forbidden', '没有在这个话题发言的权限');

    // The quote's "查看当时的版本" must contain the quoted text: the thread's own snapshot does.
    const sha = row.snapshot_sha ?? (await this.#ensureSnapshot(projectId));
    row = this.#mustThread(threadId);   // it may have been deleted or re-anchored meanwhile

    const section = sectionOfFile(this.#deps, row.file_id, row.line_hint);
    const anchor: T.TextAnchor = {
      projectId, fileId: row.file_id, pathHint: row.file_path ?? row.path_hint, lineHint: row.line_hint,
      lineEnd: lineEndOf(row.line_hint, row.quoted_text), from: encodeAnchorPosition(row.anchor_from),
      to: encodeAnchorPosition(row.anchor_to), quotedText: row.quoted_text, section, sha,
    };
    const note = req.note ?? '';
    const mentions = this.#topicMentions(topicId, note, userId);
    const { db, messages } = this.#deps;
    const detached = threadView(row).detachedAt !== null;

    const message = db.tx(() => {
      let m = messages.insert({
        container: { kind: 'topic', topicId }, authorId: userId, kind: 'quote', body: note, anchor,
        promotedThreadId: threadId, mentions,
      });
      // A fresh quote starts as 'ok'; the next store of the file re-checks it either way (§8.7).
      if (detached) m = messages.update(m.id, { anchorState: 'detached' });
      db.run(`UPDATE comment_threads SET promoted_message_id = ? WHERE id = ?`, m.id, threadId);
      return m;
    });

    const channelId = db.get<{ channel_id: number }>(`SELECT channel_id FROM topics WHERE id = ?`, topicId)?.channel_id ?? null;
    // WP2 serialises topics: it announces the message to the topic's readers and refreshes the topic lists.
    this.#deps.channels.publishMessageCreated(message.id);
    this.#notify(message, mentions, channelId);
    this.publishThread(threadId);
    return this.#redacted(userId, [message])[0]!;
  }

  // =====================================================================================================
  // "转为批注" (§3.4, #43 — WP2's route calls this)
  // =====================================================================================================

  /**
   * Moves a quote message out of its topic into a new thread anchored where the quote is, and records it
   * as the thread's origin. The thread's starter is the message's author (whose words open the thread).
   * WP2's route posts the `moved_to_comment` line in the old topic and tells the topic's readers; this
   * method announces the new thread (and the moved message, now in it) to the project audience.
   */
  createFromMessage(messageId: number, by: number): T.CommentThread {
    const { db, messages } = this.#deps;
    const m = messages.get(messageId);
    if (!m || m.deleted || m.container.kind !== 'topic') throw new HttpError('not_found', '消息不存在');
    if (m.kind !== 'quote' || !m.anchor) throw new HttpError('invalid', '只有带锚点的消息可以转为批注');
    const a = m.anchor;
    this.#deps.access.requireProject(by, a.projectId, 'comment.write');
    const from = decodeAnchorPosition(a.from);
    const to = decodeAnchorPosition(a.to);
    if (!from || !to) throw new HttpError('invalid', '这条消息的锚点已损坏');

    const file = a.fileId === null ? null : this.#deps.projects.pathOf(a.fileId);
    const fileId = file && file.projectId === a.projectId && file.kind === 'text' ? a.fileId : null;
    const now = this.#now();
    const detached = fileId === null || m.anchorState === 'detached';

    const { threadId, unlinked, moved } = db.tx(() => {
      const threadId = insertThreadRow(db, {
        projectId: a.projectId, fileId, from, to, quotedText: a.quotedText, lineHint: a.lineHint,
        pathHint: fileId !== null && file ? file.path : a.pathHint, detachedAt: detached ? now : null,
        snapshotSha: a.sha !== null && GIT_SHA_RE.test(a.sha) ? a.sha : null,
        createdBy: m.authorId ?? by, createdAt: now, originMessageId: messageId,
      });
      // If the quote was itself a promotion of another thread, that thread no longer has a channel copy.
      const unlinked = db.all<{ id: number }>(
        `UPDATE comment_threads SET promoted_message_id = NULL WHERE promoted_message_id = ? RETURNING id`, messageId).map(r => r.id);
      const moved = messages.moveToThread(messageId, threadId);
      return { threadId, unlinked, moved };
    });

    this.publishThread(threadId);
    for (const id of unlinked) this.publishThread(id);
    this.#publishThreadMessage('message.updated', moved);
    return this.#full(this.#mustThread(threadId), by);
  }

  // =====================================================================================================
  // Events and helpers
  // =====================================================================================================

  /** thread.upsert for the current row (no-op when it is gone). */
  publishThread(threadId: number): void {
    const row = getThreadRow(this.#deps.db, threadId);
    if (!row) return;
    this.#deps.events.publish({ type: 'thread.upsert', thread: threadView(row) }, { kind: 'project', projectId: row.project_id });
  }

  #publishThreadMessage(type: 'message.created' | 'message.updated', message: T.Message): void {
    if (message.container.kind !== 'thread') return;
    const ev = { type, message, channelId: null } as MessageEvent;
    this.#deps.events.publish(ev, { kind: 'project', projectId: message.container.projectId }, messageEventOptions(this.#deps.access, ev));
  }

  #notify(message: T.Message, userIds: number[], channelId: number | null): void {
    if (userIds.length === 0 || message.authorId === null) return;
    this.#deps.events.publish(
      { type: 'mention', messageId: message.id, container: message.container, channelId, by: message.authorId },
      { kind: 'users', userIds });
  }

  /** @-mentions of a comment: who may read the paper's comments gets notified, the rest is reported back. */
  #threadMentions(projectId: number, body: string, authorId: number): Mentions {
    const out: Mentions = { notify: [], ignored: [] };
    for (const id of resolveMentions(this.#deps.db, body)) {
      if (id === authorId) continue;
      (can(this.#deps.access.projectRole(id, projectId), 'comment.read') ? out.notify : out.ignored).push(id);
    }
    return out;
  }

  /** @-mentions in a promotion note: readers of the target topic only (the note is a topic message). */
  #topicMentions(topicId: number, body: string, authorId: number): number[] {
    return resolveMentions(this.#deps.db, body).filter(id => id !== authorId && this.#deps.access.topicAccess(id, topicId).canRead);
  }

  /** Quote messages promoted from this thread (the latest is promoted_message_id; earlier ones keep the link too). */
  #promotedMessageIds(threadId: number): number[] {
    return this.#deps.db.all<{ id: number }>(`SELECT id FROM messages WHERE promoted_thread_id = ? ORDER BY id`, threadId).map(r => r.id);
  }

  /** The thread an earlier request with this nonce created (a client retry), if any. */
  #threadOfNonce(userId: number, clientNonce: string, projectId: number): ThreadRow | null {
    const prev = this.#deps.db.get<{ thread_id: number | null }>(
      `SELECT thread_id FROM messages WHERE author_id = ? AND client_nonce = ?`, userId, clientNonce);
    if (!prev) return null;
    const row = prev.thread_id === null ? null : getThreadRow(this.#deps.db, prev.thread_id);
    if (!row || row.project_id !== projectId) throw new HttpError('conflict', '这个 clientNonce 已经用过了');
    return row;
  }

  /** A text file of this project (for anchors), or 422. */
  #textFile(projectId: number, fileId: number): { path: string } {
    const f = this.#deps.projects.pathOf(fileId);
    if (!f || f.projectId !== projectId) throw new HttpError('invalid', '文件不存在', { fileId });
    if (f.kind !== 'text') throw new HttpError('invalid', '只能给文本文件加批注', { fileId });
    return { path: f.path };
  }

  async #ensureSnapshot(projectId: number): Promise<string | null> {
    try {
      const sha = await this.#deps.history.ensureSnapshot(projectId);
      return sha !== null && GIT_SHA_RE.test(sha) ? sha : null;
    } catch (err) {
      // A comment is worth more than its snapshot link: carry on without [查看快照].
      log.warn('comments: ensureSnapshot failed', { err, projectId });
      return null;
    }
  }

  #mustThread(threadId: number): ThreadRow {
    const row = getThreadRow(this.#deps.db, threadId);
    if (!row) throw new HttpError('not_found', '批注不存在');
    return row;
  }

  #full(row: ThreadRow, userId: number): T.CommentThread {
    return { ...threadView(row), messages: this.#redacted(userId, this.#deps.messages.listByThread(row.id)) };
  }

  #redacted(userId: number, list: T.Message[]): T.Message[] {
    return redactMessagesFor(this.#deps.access, userId, list);
  }
}
