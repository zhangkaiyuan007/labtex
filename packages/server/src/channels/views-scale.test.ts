// Topic-list numbers at scale (final review 2026-10-19, server #7): participantCount, participantIds /
// participated and the unread counts must not be aggregates over a topic's whole history. topic_participants
// (migration 0200, kept by triggers) must equal the aggregate it replaces after any sequence of writes, the
// capped counts must equal the brute-force ones up to UNREAD_COUNT_MAX, and no query may scan a topic's messages.

import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test } from 'vitest';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { readCounts, topicBases, topicRowsOfChannel, UNREAD_COUNT_MAX } from './views.ts';

const T0 = 1_760_000_000_000;
let db: SqliteDb;
let thread: number;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  for (let u = 1; u <= 6; u++) {
    db.run(`INSERT INTO users(username, display_name, password_hash, color_index, created_at) VALUES (?, ?, 'x', 0, ?)`, `u${u}`, `u${u}`, T0);
  }
  db.run(`INSERT INTO channels(slug, name, created_by, created_at) VALUES ('lab', 'lab', 1, ?)`, T0);
  db.run(`INSERT INTO topics(channel_id, kind, title, created_at) VALUES (1, 'general', 'g', ?)`, T0);
  db.run(`INSERT INTO topics(channel_id, kind, title, created_at) VALUES (1, 'discussion', 'd', ?)`, T0);
  db.run(`INSERT INTO projects(name, channel_id, created_by, created_at, updated_at, last_activity_at) VALUES ('P', 1, 1, ?, ?, ?)`, T0, T0, T0);
  const file = db.run(`INSERT INTO files(project_id, path, kind, created_at, updated_at) VALUES (1, 'main.tex', 'text', ?, ?)`, T0, T0).lastInsertRowid;
  thread = db.run(
    `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
     VALUES (1, ?, x'01', x'02', 'q', 1, 'main.tex', 1, ?, ?)`, file, T0, T0).lastInsertRowid;
});

function post(topic: number, author: number | null, at: number): number {
  const id = author === null
    ? db.run(`INSERT INTO messages(topic_id, channel_id, kind, body, system, created_at) VALUES (?, 1, 'system', '', '{}', ?)`, topic, at).lastInsertRowid
    : db.run(`INSERT INTO messages(topic_id, channel_id, author_id, kind, body, created_at) VALUES (?, 1, ?, 'text', 'hi', ?)`, topic, author, at).lastInsertRowid;
  db.run(`UPDATE topics SET message_count = message_count + 1, last_message_id = ?, last_message_at = ? WHERE id = ?`, id, at, topic);
  return id;
}

/** What topic_participants replaces: the aggregate over the history. */
function aggregate(): Array<{ topic_id: number; user_id: number; posted: number; live: number }> {
  return db.all(`SELECT topic_id, author_id AS user_id, count(*) AS posted, sum(deleted_at IS NULL) AS live FROM messages
                  WHERE topic_id IS NOT NULL AND author_id IS NOT NULL GROUP BY topic_id, author_id ORDER BY topic_id, author_id`);
}
const kept = () => db.all(`SELECT topic_id, user_id, posted, live FROM topic_participants WHERE posted > 0 ORDER BY topic_id, user_id`);

describe('topic_participants (migration 0200)', () => {
  test('equals the aggregate after inserts, soft deletes, moves into a thread, hard deletes and a topic delete', () => {
    const r = rng(7);
    const ids: number[] = [];
    for (let i = 0; i < 600; i++) {
      const op = r();
      if (op < 0.6 || ids.length === 0) {
        ids.push(post(1 + Math.floor(r() * 2), r() < 0.1 ? null : 1 + Math.floor(r() * 6), T0 + i));
        continue;
      }
      const id = ids[Math.floor(r() * ids.length)]!;
      if (op < 0.75) db.run(`UPDATE messages SET deleted_at = ?, body = '' WHERE id = ? AND deleted_at IS NULL`, T0 + i, id);
      else if (op < 0.8) db.run(`UPDATE messages SET deleted_at = NULL WHERE id = ?`, id);
      else if (op < 0.9) {
        db.run(`UPDATE messages SET topic_id = NULL, channel_id = NULL, thread_id = ?, promoted_thread_id = NULL WHERE id = ? AND kind <> 'system'`, thread, id);
      } else {
        db.run(`DELETE FROM messages WHERE id = ?`, id);
        ids.splice(ids.indexOf(id), 1);
      }
      expect(kept()).toEqual(aggregate());
    }
    expect(kept()).toEqual(aggregate());
    // participantCount is the live authors.
    const rows = topicRowsOfChannel(db, 1, true);
    const live = (t: number) => aggregate().filter(a => a.topic_id === t && a.live > 0).length;
    expect(topicBases(db, rows).map(t => t.participantCount)).toEqual(rows.map(t => live(t.id)));
    db.run(`DELETE FROM topics WHERE id = 2`);
    expect(db.all(`SELECT * FROM topic_participants WHERE topic_id = 2`)).toEqual([]);
  });

  test('the migration fills it from the existing history', () => {
    post(1, 2, T0);
    post(1, 2, T0 + 1);
    post(2, 3, T0 + 2);
    db.run(`DELETE FROM topic_participants`);
    db.exec(/^INSERT INTO topic_participants[\s\S]*?;$/m.exec(
      readFileSync(new URL('../db/migrations/0200-topic-participants.sql', import.meta.url), 'utf8'))![0]);
    expect(kept()).toEqual(aggregate());
  });
});

describe('readCounts', () => {
  /** The pre-0200 definition, uncapped. */
  function reference(user: number, topic: number): { unread: number; mentions: number } | null {
    const cm = db.get<{ joined_at: number }>(`SELECT joined_at FROM channel_members WHERE channel_id = 1 AND user_id = ?`, user);
    const tr = db.get<{ l: number }>(`SELECT last_read_message_id AS l FROM topic_reads WHERE user_id = ? AND topic_id = ?`, user, topic);
    const since = cm ? cm.joined_at : tr ? 0 : null;
    if (since === null) return null;
    const last = tr?.l ?? 0;
    return {
      unread: db.get<{ n: number }>(`SELECT count(*) AS n FROM messages m WHERE m.topic_id = ? AND m.id > ? AND m.deleted_at IS NULL
        AND m.kind <> 'system' AND coalesce(m.author_id, 0) <> ? AND m.created_at >= ?`, topic, last, user, since)!.n,
      mentions: db.get<{ n: number }>(`SELECT count(*) AS n FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
        WHERE mm.user_id = ? AND m.topic_id = ? AND m.id > ? AND m.deleted_at IS NULL AND m.created_at >= ?`, user, topic, last, since)?.n ?? 0,
    };
  }

  test('equal to the full count up to the cap: read marks, joined_at, own and system messages, mentions', () => {
    const r = rng(11);
    for (let i = 0; i < 700; i++) {
      const id = post(1 + Math.floor(r() * 2), r() < 0.05 ? null : 1 + Math.floor(r() * 6), T0 + i * 10);
      if (r() < 0.1) db.run(`INSERT INTO message_mentions(message_id, user_id) VALUES (?, 4)`, id);
      if (r() < 0.05) db.run(`UPDATE messages SET deleted_at = 1, body = '' WHERE id = ?`, id);
    }
    // 2: member from the start, no marks; 3: member joined half-way, no marks; 4: member with marks;
    // 5: not a member, a mark on topic 2 only; 6: member joined after everything.
    db.run(`INSERT INTO channel_members(channel_id, user_id, role, joined_at) VALUES (1, 2, 'member', ?), (1, 3, 'member', ?), (1, 4, 'member', ?), (1, 6, 'member', ?)`,
      T0, T0 + 3500, T0, T0 + 99_999);
    db.run(`INSERT INTO topic_reads(user_id, topic_id, last_read_message_id) VALUES (4, 1, 300), (4, 2, 650), (5, 2, 690)`);
    for (const user of [2, 3, 4, 5, 6]) {
      const got = readCounts(db, user, { channelIds: [1] });
      for (const topic of [1, 2]) {
        const ref = reference(user, topic);
        if (ref === null) {
          expect(got.has(topic)).toBe(false);
          continue;
        }
        expect(got.get(topic), `user ${user} topic ${topic}`)
          .toEqual({ unread: Math.min(ref.unread, UNREAD_COUNT_MAX), mentions: Math.min(ref.mentions, UNREAD_COUNT_MAX) });
      }
    }
    // The cap was reached somewhere and not everywhere (the case is not trivial).
    expect(readCounts(db, 2, { channelIds: [1] }).get(1)!.unread).toBe(UNREAD_COUNT_MAX);
    expect(readCounts(db, 4, { channelIds: [1] }).get(2)!.unread).toBeLessThan(UNREAD_COUNT_MAX);
  });

  test('no query scans the messages of a topic', () => {
    const plan = (sql: string, ...p: Array<string | number>) =>
      db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...p).map(x => x.detail);
    // readCounts' statement, as the module prepares it.
    const src = readFileSync(new URL('./views.ts', import.meta.url), 'utf8');
    const counts = /`(WITH rs0 AS[\s\S]*?FROM rs)`/.exec(src)![1]!;
    const details = plan(counts, 2, '[1]', '[]', UNREAD_COUNT_MAX);
    expect(details.filter(d => /\bmessages\b|\bm0?\b/.test(d) && /^SCAN/.test(d))).toEqual([]);
    expect(details).toContain('SEARCH m USING INDEX messages_topic (topic_id=? AND id>?)');
    expect(details).toContain('SEARCH mm USING COVERING INDEX message_mentions_user (user_id=? AND message_id>?)');
    expect(details.some(d => d.startsWith('SEARCH m0 USING COVERING INDEX messages_topic_time'))).toBe(true);
    // The participant lookups of #94.
    expect(plan(`SELECT max(m.id) FROM messages m WHERE m.topic_id = ? AND m.author_id = ? AND m.deleted_at IS NULL`, 1, 2).join('; '))
      .toMatch(/SEARCH m USING INDEX messages_topic_author \(topic_id=\? AND author_id=\?\)/);
  });
});
