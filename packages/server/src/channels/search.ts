// Message search (ARCH §4.4 #46). Only topic messages the reader can read: the SQL joins topics (comment
// thread messages have no topic and never match) and keeps the readable channels plus the paper topics the
// reader reaches through a project role (§4.3). Queries of three characters or more use the trigram FTS
// index (Chinese substrings work, e.g. "编译优"); one or two characters fall back to LIKE over at most 200
// rows (§3.3). The snippet is HTML: the text is escaped first, then the match markers become <mark>.

import { HttpError, SEARCH_LIMIT_MAX } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { redactMessagesFor } from '../access/redact.ts';
import type { Deps, SessionInfo } from '../contracts.ts';
import { explicitPaperTopicIds, readableChannelIds } from './views.ts';

const LIKE_SCAN_MAX = 200;
const SNIPPET_TOKENS = 16;
const LIKE_CONTEXT_CHARS = 24;
const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** §11 WP2: escape everything, then turn char(1) / char(2) into <mark> / </mark>. */
export function snippetHtml(raw: string): string {
  return escapeHtml(raw).replaceAll(MARK_OPEN, '<mark>').replaceAll(MARK_CLOSE, '</mark>');
}

/** The LIKE path's snippet: the first match with some context, marked like FTS snippets. */
export function likeSnippet(body: string, q: string): string {
  const flat = body.replace(/\s+/g, ' ');
  // SQLite's LIKE folds ASCII case only; a case-insensitive regex finds the same first match.
  const m = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').exec(flat);
  if (!m) return snippetHtml(Array.from(flat).slice(0, LIKE_CONTEXT_CHARS * 2).join(''));
  const before = Array.from(flat.slice(0, m.index));
  const after = Array.from(flat.slice(m.index + m[0].length));
  const head = before.length > LIKE_CONTEXT_CHARS ? `…${before.slice(-LIKE_CONTEXT_CHARS).join('')}` : before.join('');
  const tail = after.length > LIKE_CONTEXT_CHARS ? `${after.slice(0, LIKE_CONTEXT_CHARS).join('')}…` : after.join('');
  return snippetHtml(`${head}${MARK_OPEN}${m[0]}${MARK_CLOSE}${tail}`);
}

/** An FTS5 phrase: the whole query as one quoted string (no FTS syntax from users). */
function ftsPhrase(q: string): string {
  return `"${q.replaceAll('"', '""')}"`;
}

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%`;
}

export function searchMessages(deps: Deps, session: SessionInfo,
                               q: { q: string; channelId?: number; topicId?: number; limit?: number }): { hits: T.SearchHit[] } {
  const { db, access } = deps;
  const userId = session.userId;
  const text = q.q.trim();
  const limit = Math.min(q.limit ?? 20, SEARCH_LIMIT_MAX);

  // A filter outside what the reader can see is a 404, like the resource itself (§4.1).
  if (q.channelId !== undefined && !access.channelAccess(userId, q.channelId).canRead) throw new HttpError('not_found', '频道不存在');
  if (q.topicId !== undefined && !access.topicAccess(userId, q.topicId).canRead) throw new HttpError('not_found', '话题不存在');

  const where: string[] = ['m.deleted_at IS NULL', `m.kind <> 'system'`];
  const params: (string | number)[] = [];
  if (session.user.siteRole !== 'admin') {
    where.push(`(m.channel_id IN (SELECT value FROM json_each(?)) OR m.topic_id IN (SELECT value FROM json_each(?)))`);
    params.push(JSON.stringify(readableChannelIds(db, userId, session.user.siteRole)), JSON.stringify(explicitPaperTopicIds(db, userId)));
  }
  if (q.channelId !== undefined) {
    where.push('m.channel_id = ?');
    params.push(q.channelId);
  }
  if (q.topicId !== undefined) {
    where.push('m.topic_id = ?');
    params.push(q.topicId);
  }

  type Row = { id: number; channel_id: number; topic_id: number; title: string; snip: string; body: string };
  let rows: Row[];
  if (Array.from(text).length >= 3) {
    rows = db.all<Row>(
      `SELECT m.id, m.channel_id, m.topic_id, t.title, m.body,
              snippet(messages_fts, 0, char(1), char(2), '…', ${SNIPPET_TOKENS}) AS snip
         FROM messages_fts
         JOIN messages m ON m.id = messages_fts.rowid
         JOIN topics t ON t.id = m.topic_id
        WHERE messages_fts MATCH ? AND ${where.join(' AND ')}
        ORDER BY m.id DESC LIMIT ?`,
      ftsPhrase(text), ...params, limit);
    rows = rows.map(r => ({ ...r, snip: snippetHtml(r.snip) }));
  } else {
    rows = db.all<Row>(
      `SELECT * FROM (
         SELECT m.id, m.channel_id, m.topic_id, t.title, m.body, '' AS snip
           FROM messages m JOIN topics t ON t.id = m.topic_id
          WHERE m.body LIKE ? ESCAPE '\\' AND ${where.join(' AND ')}
          ORDER BY m.id DESC LIMIT ${LIKE_SCAN_MAX})
       LIMIT ?`,
      likePattern(text), ...params, limit);
    rows = rows.map(r => ({ ...r, snip: likeSnippet(r.body, text) }));
  }
  if (rows.length === 0) return { hits: [] };

  const byId = new Map<number, T.Message>();
  for (const id of rows.map(r => r.id)) {
    const m = deps.messages.get(id);
    if (m) byId.set(id, m);
  }
  const messages = redactMessagesFor(access, userId, [...byId.values()]);
  const redacted = new Map(messages.map(m => [m.id, m]));
  return {
    hits: rows.flatMap(r => {
      const message = redacted.get(r.id);
      return message ? [{ message, channelId: r.channel_id, topicId: r.topic_id, topicTitle: r.title, snippet: r.snip }] : [];
    }),
  };
}
