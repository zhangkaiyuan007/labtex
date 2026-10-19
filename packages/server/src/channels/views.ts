// Row → API shapes of the channel module (ARCH §4.7): Channel, Topic, ChannelMember, ChannelProjectRow, and
// the per-reader numbers that go with them (unread, mentions). Everything here is SQL plus mapping; no
// permissions (the routes check them first) and no events.
//
// Unread (§3.4): messages after the reader's topic_reads mark that are not system messages, not deleted and
// not the reader's own. A channel member's count starts at joined_at, so joining a busy channel does not
// light up its whole history. A reader who is not a channel member has read state only for topics they
// have marked read at least once (a paper topic opened through a project role); elsewhere there is no read
// state and the count is 0 (the UI then shows no number, DESIGN §1.2).

import { TOPIC_PREVIEW_MAX_CHARS } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { Db, PresenceService } from '../contracts.ts';
import { plainText } from '../db/repos/messages.ts';

const IN_IDS = `IN (SELECT value FROM json_each(?))`;
const ids = (list: readonly number[]) => JSON.stringify(list);

// ---------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------

export interface ChannelRow {
  id: number; slug: string; name: string; description: string; visibility: T.ChannelVisibility; position: number;
  created_by: number; created_at: number; archived_at: number | null;
}

export interface TopicRow {
  id: number; channel_id: number; kind: T.TopicKind; title: string; project_id: number | null; pinned: number;
  pinned_message_id: number | null; created_by: number | null; created_at: number; last_message_id: number | null;
  last_message_at: number | null; message_count: number; closed_at: number | null; resolved_at: number | null;
}

const TOPIC_COLS = `t.id, t.channel_id, t.kind, t.title, t.project_id, t.pinned, t.pinned_message_id, t.created_by, t.created_at,
  t.last_message_id, t.last_message_at, t.message_count, t.closed_at, t.resolved_at`;

export function getChannelRow(db: Db, channelId: number): ChannelRow | null {
  return db.get<ChannelRow>(
    `SELECT id, slug, name, description, visibility, position, created_by, created_at, archived_at FROM channels WHERE id = ?`,
    channelId) ?? null;
}

export function getTopicRow(db: Db, topicId: number): TopicRow | null {
  return db.get<TopicRow>(`SELECT ${TOPIC_COLS} FROM topics t WHERE t.id = ?`, topicId) ?? null;
}

export function topicRowsOfChannel(db: Db, channelId: number, includeClosed: boolean): TopicRow[] {
  return db.all<TopicRow>(
    `SELECT ${TOPIC_COLS} FROM topics t WHERE t.channel_id = ? ${includeClosed ? '' : 'AND t.closed_at IS NULL'}
     ORDER BY t.kind = 'general' DESC, t.pinned DESC, coalesce(t.last_message_at, t.created_at) DESC, t.id DESC`, channelId);
}

export function generalTopicIdOf(db: Db, channelId: number): number | null {
  return db.get<{ id: number }>(`SELECT id FROM topics WHERE channel_id = ? AND kind = 'general'`, channelId)?.id ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Read state
// ---------------------------------------------------------------------------------------------------

export interface ReadCounts { unread: number; mentions: number }

/**
 * Per-topic counts stop here: the UI shows "99+" above 99 (DESIGN §1.2), so 100 means "100 or more". It keeps
 * a long backlog from being a scan over the topic's whole history on every list request.
 */
export const UNREAD_COUNT_MAX = 100;

/**
 * Unread and unread-mention counts of `userId` for the topics of `channelIds` plus the listed `topicIds`,
 * each at most UNREAD_COUNT_MAX. Topics without read state (see the file comment) are absent from the map.
 *
 * Cost per topic is bounded by the cap, not by the history: the scan starts after the read mark, or — for a
 * member who never opened the topic — at the first message at or after joined_at (found through
 * messages_topic_time). `+m.created_at` keeps the count itself on messages_topic (id order from the mark);
 * the mention count walks the reader's own mentions (CROSS JOIN fixes message_mentions as the outer loop),
 * never the topic's messages.
 */
export function readCounts(db: Db, userId: number, scope: { channelIds?: readonly number[]; topicIds?: readonly number[] }): Map<number, ReadCounts> {
  const rows = db.all<{ topic_id: number; unread: number; mentions: number }>(
    `WITH rs0 AS (
       SELECT t.id AS topic_id, t.last_message_id,
              coalesce(tr.last_read_message_id, 0) AS last_read,
              CASE WHEN cm.user_id IS NOT NULL THEN cm.joined_at WHEN tr.user_id IS NOT NULL THEN 0 END AS since
         FROM topics t
         LEFT JOIN channel_members cm ON cm.channel_id = t.channel_id AND cm.user_id = ?1
         LEFT JOIN topic_reads tr ON tr.topic_id = t.id AND tr.user_id = ?1
        WHERE t.channel_id IN (SELECT value FROM json_each(?2)) OR t.id IN (SELECT value FROM json_each(?3))
     ),
     rs AS MATERIALIZED (
       SELECT topic_id, since,
              CASE WHEN since <= 0 THEN last_read
                   ELSE max(last_read, coalesce(
                     (SELECT m0.id - 1 FROM messages m0 WHERE m0.topic_id = rs0.topic_id AND m0.created_at >= rs0.since
                       ORDER BY m0.created_at, m0.id LIMIT 1),
                     coalesce(rs0.last_message_id, 0))) END AS lo
         FROM rs0 WHERE since IS NOT NULL
     )
     SELECT rs.topic_id,
            (SELECT count(*) FROM (SELECT 1 FROM messages m
              WHERE m.topic_id = rs.topic_id AND m.id > rs.lo AND m.deleted_at IS NULL AND m.kind <> 'system'
                AND coalesce(m.author_id, 0) <> ?1 AND +m.created_at >= rs.since LIMIT ?4)) AS unread,
            (SELECT count(*) FROM (SELECT 1 FROM message_mentions mm CROSS JOIN messages m ON m.id = mm.message_id
              WHERE mm.user_id = ?1 AND mm.message_id > rs.lo AND m.topic_id = rs.topic_id AND m.deleted_at IS NULL
                AND +m.created_at >= rs.since LIMIT ?4)) AS mentions
       FROM rs`,
    userId, ids(scope.channelIds ?? []), ids(scope.topicIds ?? []), UNREAD_COUNT_MAX);
  return new Map(rows.map(r => [r.topic_id, { unread: r.unread, mentions: r.mentions }]));
}

// ---------------------------------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------------------------------

type TopicBase = Omit<T.Topic, 'unread'>;

/** Latest full build of each paper, as the topic row's compile badge (§4.7 Topic.compileStatus). */
function compileStatuses(db: Db, projectIds: readonly number[]): Map<number, T.Topic['compileStatus']> {
  if (projectIds.length === 0) return new Map();
  const rows = db.all<{ project_id: number; outcome: string }>(
    `SELECT c.project_id, c.outcome FROM compiles c
      WHERE c.id = (SELECT max(id) FROM compiles WHERE project_id = c.project_id AND stage = 'full' AND outcome <> 'cancelled')
        AND c.project_id ${IN_IDS}`, ids(projectIds));
  return new Map(rows.map(r => [r.project_id, r.outcome === 'ok' ? 'ok' : r.outcome === 'errors' ? 'errors' : 'failed']));
}

/** Preview line of a message for topic rows (≤ 120 characters, Markdown removed). */
export function messagePreview(m: { body: string; kind: T.MessageKind; attachments?: number }): string {
  const text = plainText(m.body, TOPIC_PREVIEW_MAX_CHARS);
  if (text !== '') return text;
  if (m.kind === 'quote') return '引用了一段正文';
  if ((m.attachments ?? 0) > 0) return '发送了附件';
  return '';
}

/** Topic views without the per-reader unread count, batched (the shape of the topic.upsert event). */
export function topicBases(db: Db, rows: readonly TopicRow[]): TopicBase[] {
  if (rows.length === 0) return [];
  const topicIds = ids(rows.map(r => r.id));
  // Kept by the triggers of migration 0200 (authors with a live message), not counted over the history.
  const participants = new Map(db.all<{ topic_id: number; n: number }>(
    `SELECT topic_id, count(*) AS n FROM topic_participants WHERE topic_id ${IN_IDS} AND live > 0 GROUP BY topic_id`, topicIds)
    .map(r => [r.topic_id, r.n]));
  // The last message a person wrote (system lines say nothing useful in a preview).
  const last = new Map(db.all<{ topic_id: number; author_id: number | null; body: string; kind: T.MessageKind; attachments: number }>(
    `SELECT m.topic_id, m.author_id, m.body, m.kind,
            (SELECT count(*) FROM message_attachments a WHERE a.message_id = m.id) AS attachments
       FROM messages m
      WHERE m.id IN (SELECT (SELECT max(id) FROM messages x
                              WHERE x.topic_id = t.value AND x.deleted_at IS NULL AND x.kind <> 'system')
                       FROM json_each(?) t)`, topicIds)
    .map(r => [r.topic_id, r]));
  const compile = compileStatuses(db, rows.flatMap(r => (r.project_id === null ? [] : [r.project_id])));
  return rows.map((r): TopicBase => {
    const lm = last.get(r.id);
    return {
      id: r.id,
      channelId: r.channel_id,
      kind: r.kind,
      title: r.title,
      projectId: r.project_id,
      pinned: r.pinned === 1,
      closed: r.closed_at !== null,
      resolved: r.resolved_at !== null,
      pinnedMessageId: r.pinned_message_id,
      participantCount: participants.get(r.id) ?? 0,
      createdBy: r.created_by,
      createdAt: r.created_at,
      lastMessageAt: r.last_message_at,
      lastMessage: lm ? { authorId: lm.author_id, preview: messagePreview(lm) } : null,
      messageCount: r.message_count,
      compileStatus: r.project_id === null ? null : (compile.get(r.project_id) ?? null),
    };
  });
}

export function topicBase(db: Db, row: TopicRow): TopicBase {
  return topicBases(db, [row])[0]!;
}

/** Full topic views for one reader. */
export function topicViews(db: Db, userId: number, rows: readonly TopicRow[]): T.Topic[] {
  const counts = readCounts(db, userId, { topicIds: rows.map(r => r.id) });
  return topicBases(db, rows).map(t => ({ ...t, unread: counts.get(t.id)?.unread ?? 0 }));
}

// ---------------------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------------------

type ChannelBase = Omit<T.Channel, 'myRole' | 'notify' | 'unread' | 'mentions'>;

/** Projects of these channels with someone in "editing" mode (DESIGN §2.2 "1 篇在写"). */
function liveProjectsByChannel(db: Db, presence: PresenceService, channelIds: readonly number[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const active = presence.activeProjectIds().filter(pid => presence.get(pid).some(u => u.mode === 'editing'));
  if (active.length === 0) return out;
  const wanted = new Set(channelIds);
  for (const r of db.all<{ id: number; channel_id: number }>(
    `SELECT id, channel_id FROM projects WHERE id ${IN_IDS} AND deleted_at IS NULL ORDER BY id`, ids(active))) {
    if (!wanted.has(r.channel_id)) continue;
    const list = out.get(r.channel_id);
    if (list) list.push(r.id);
    else out.set(r.channel_id, [r.id]);
  }
  return out;
}

/**
 * Channel views without per-reader fields (the shape of channel.upsert). `recentTopics[].unread` is 0 here;
 * channelViews() fills it for a reader.
 */
export function channelBases(db: Db, presence: PresenceService, rows: readonly ChannelRow[]): ChannelBase[] {
  if (rows.length === 0) return [];
  const channelIds = ids(rows.map(r => r.id));
  const stats = new Map(db.all<{ id: number; members: number; general: number | null; last_at: number | null }>(
    `SELECT c.value AS id,
            (SELECT count(*) FROM channel_members WHERE channel_id = c.value) AS members,
            (SELECT id FROM topics WHERE channel_id = c.value AND kind = 'general') AS general,
            (SELECT max(last_message_at) FROM topics WHERE channel_id = c.value) AS last_at
       FROM json_each(?) c`, channelIds).map(r => [r.id, r]));
  const recent = new Map<number, Array<{ id: number; title: string; unread: number }>>();
  for (const r of db.all<{ id: number; channel_id: number; title: string }>(
    `SELECT id, channel_id, title FROM (
       SELECT t.id, t.channel_id, t.title,
              row_number() OVER (PARTITION BY t.channel_id ORDER BY t.last_message_at DESC, t.id DESC) AS rn
         FROM topics t WHERE t.channel_id ${IN_IDS} AND t.last_message_at IS NOT NULL)
      WHERE rn <= 3 ORDER BY channel_id, rn`, channelIds)) {
    const list = recent.get(r.channel_id) ?? [];
    list.push({ id: r.id, title: r.title, unread: 0 });
    recent.set(r.channel_id, list);
  }
  const live = liveProjectsByChannel(db, presence, rows.map(r => r.id));
  return rows.map((r): ChannelBase => {
    const s = stats.get(r.id);
    return {
      id: r.id, slug: r.slug, name: r.name, description: r.description, visibility: r.visibility, position: r.position,
      archived: r.archived_at !== null,
      liveProjectIds: live.get(r.id) ?? [],
      generalTopicId: s?.general ?? 0,
      lastMessageAt: s?.last_at ?? null,
      memberCount: s?.members ?? 0,
      recentTopics: recent.get(r.id) ?? [],
    };
  });
}

export function channelBase(db: Db, presence: PresenceService, row: ChannelRow): ChannelBase {
  return channelBases(db, presence, [row])[0]!;
}

/** Full channel views for one reader: role, notify level, unread and mention totals. */
export function channelViews(db: Db, presence: PresenceService, userId: number, rows: readonly ChannelRow[]): T.Channel[] {
  if (rows.length === 0) return [];
  const mine = new Map(db.all<{ channel_id: number; role: T.ChannelRole; notify: T.NotifyLevel }>(
    `SELECT channel_id, role, notify FROM channel_members WHERE user_id = ? AND channel_id ${IN_IDS}`,
    userId, ids(rows.map(r => r.id))).map(r => [r.channel_id, r]));
  const memberChannels = rows.filter(r => mine.has(r.id)).map(r => r.id);
  const counts = readCounts(db, userId, { channelIds: memberChannels });
  const totals = new Map<number, ReadCounts>();
  if (memberChannels.length > 0) {
    for (const t of db.all<{ id: number; channel_id: number }>(
      `SELECT id, channel_id FROM topics WHERE channel_id ${IN_IDS}`, ids(memberChannels))) {
      const c = counts.get(t.id);
      if (!c) continue;
      const sum = totals.get(t.channel_id) ?? { unread: 0, mentions: 0 };
      sum.unread += c.unread;
      sum.mentions += c.mentions;
      totals.set(t.channel_id, sum);
    }
  }
  return channelBases(db, presence, rows).map(b => {
    const me = mine.get(b.id);
    const sum = totals.get(b.id);
    return {
      ...b,
      myRole: me?.role ?? null,
      notify: me?.notify ?? null,
      unread: sum?.unread ?? 0,
      mentions: sum?.mentions ?? 0,
      recentTopics: b.recentTopics.map(t => ({ ...t, unread: counts.get(t.id)?.unread ?? 0 })),
    };
  });
}

/**
 * Channels `userId` can read (§4.3 channel.read): site admins all; guests their own channels; everyone else
 * public channels and their own. Ordered by the admins' position, then by activity (§8.8).
 */
export function readableChannelRows(db: Db, userId: number, siteRole: T.SiteRole): ChannelRow[] {
  const where = siteRole === 'admin' ? '1'
    : siteRole === 'guest' ? `c.id IN (SELECT channel_id FROM channel_members WHERE user_id = ?1)`
      : `(c.visibility = 'public' OR c.id IN (SELECT channel_id FROM channel_members WHERE user_id = ?1))`;
  return db.all<ChannelRow>(
    `SELECT c.id, c.slug, c.name, c.description, c.visibility, c.position, c.created_by, c.created_at, c.archived_at
       FROM channels c
      WHERE ${where}
      ORDER BY c.position, (SELECT max(last_message_at) FROM topics WHERE channel_id = c.id) DESC, c.id`,
    ...(siteRole === 'admin' ? [] : [userId]));
}

/** Channel ids `userId` can read (search scope, recent topics). */
export function readableChannelIds(db: Db, userId: number, siteRole: T.SiteRole): number[] {
  return readableChannelRows(db, userId, siteRole).map(r => r.id);
}

/**
 * Paper topics `userId` reaches through an explicit project role (§4.3 topicAccess: no channel needed).
 * Derived roles come from channel membership, whose topics are readable anyway.
 */
export function explicitPaperTopicIds(db: Db, userId: number): number[] {
  return db.all<{ id: number }>(
    `SELECT t.id FROM topics t JOIN projects p ON p.id = t.project_id
      JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
      WHERE p.deleted_at IS NULL ORDER BY t.id`, userId).map(r => r.id);
}

// ---------------------------------------------------------------------------------------------------
// Members, projects
// ---------------------------------------------------------------------------------------------------

export function channelMembers(db: Db, channelId: number): T.ChannelMember[] {
  return db.all<{ user_id: number; role: T.ChannelRole; joined_at: number }>(
    `SELECT user_id, role, joined_at FROM channel_members WHERE channel_id = ? ORDER BY role = 'admin' DESC, joined_at, user_id`,
    channelId).map(r => ({ userId: r.user_id, role: r.role, joinedAt: r.joined_at }));
}

export function channelMember(db: Db, channelId: number, userId: number): T.ChannelMember | null {
  const r = db.get<{ role: T.ChannelRole; joined_at: number }>(
    `SELECT role, joined_at FROM channel_members WHERE channel_id = ? AND user_id = ?`, channelId, userId);
  return r ? { userId, role: r.role, joinedAt: r.joined_at } : null;
}

const BUILD_OUTCOME: Readonly<Record<string, 'ok' | 'errors' | 'failed'>> = {
  ok: 'ok', errors: 'errors', failed: 'failed', timeout: 'failed', internal: 'failed',
};

/**
 * #95: the channel's papers. A reader without project.read gets the name and the compile state only
 * (§4.4), so `canRead(projectId)` decides between a ProjectSummary and the restricted stub.
 */
export function channelProjectRows(db: Db, channelId: number, roleOf: (projectId: number) => T.ProjectRole | null): T.ChannelProjectRow[] {
  const rows = db.all<{
    id: number; name: string; channel_id: number; channel_role: T.ChannelProjectRole; created_at: number; last_activity_at: number;
    archived_at: number | null; deleted_at: number | null; topic_id: number | null; owner_id: number | null; created_by: number;
  }>(
    `SELECT p.id, p.name, p.channel_id, p.channel_role, p.created_at, p.last_activity_at, p.archived_at, p.deleted_at, p.created_by,
            (SELECT id FROM topics WHERE project_id = p.id) AS topic_id,
            (SELECT user_id FROM project_members WHERE project_id = p.id AND role = 'owner') AS owner_id
       FROM projects p WHERE p.channel_id = ? AND p.deleted_at IS NULL
      ORDER BY p.last_activity_at DESC, p.id DESC`, channelId);
  if (rows.length === 0) return [];
  const projectIds = ids(rows.map(r => r.id));
  const builds = new Map(db.all<{ project_id: number; outcome: string; finished_at: number }>(
    `SELECT c.project_id, c.outcome, c.finished_at FROM compiles c
      WHERE c.id = (SELECT max(id) FROM compiles WHERE project_id = c.project_id AND outcome <> 'cancelled')
        AND c.project_id ${IN_IDS}`, projectIds).map(r => [r.project_id, r]));
  // Last editor: the newest unmerged Yjs update, else the author of the latest snapshot.
  const editors = new Map(db.all<{ project_id: number; user_id: number | null }>(
    `SELECT p.value AS project_id,
            coalesce(
              (SELECT u.user_id FROM doc_updates u JOIN files f ON f.id = u.file_id
                WHERE f.project_id = p.value AND u.user_id IS NOT NULL ORDER BY u.seq DESC LIMIT 1),
              (SELECT h.author_id FROM history_commits h WHERE h.project_id = p.value AND h.author_id IS NOT NULL
                ORDER BY h.created_at DESC LIMIT 1)) AS user_id
       FROM json_each(?) p`, projectIds).map(r => [r.project_id, r.user_id]));
  return rows.map((r): T.ChannelProjectRow => {
    const role = roleOf(r.id);
    const b = builds.get(r.id);
    const lastBuild = b ? { outcome: BUILD_OUTCOME[b.outcome] ?? 'failed', finishedAt: b.finished_at } : null;
    if (role === null) {
      return {
        project: { id: r.id, name: r.name, restricted: true }, channelRole: r.channel_role, lastBuild,
        lastEditorId: null, lastActivityAt: r.last_activity_at,
      };
    }
    return {
      project: {
        id: r.id, name: r.name, channelId: r.channel_id, topicId: r.topic_id ?? 0, myRole: role, ownerId: r.owner_id ?? r.created_by,
        createdAt: r.created_at, lastActivityAt: r.last_activity_at, archived: r.archived_at !== null, deletedAt: r.deleted_at,
      },
      channelRole: r.channel_role,
      lastBuild,
      lastEditorId: editors.get(r.id) ?? null,
      lastActivityAt: r.last_activity_at,
    };
  });
}
