// The foreign-key actions behind WP8's deletes look their rows up through an index (migrations 0800, 0801).
// Deleting a thread (#68) cascades to its messages, and each deleted message runs the actions of every
// column that refers to messages; deleting a file sets comment_threads.file_id to NULL. Without an index
// SQLite scans the whole child table for each of them, and messages is the largest table there is.

import { describe, expect, test } from 'vitest';
import { migrate, openDb } from '../db/index.ts';

/** [child table, column] for each foreign key the deletes of a thread, its messages or a file touch. */
const LOOKUPS: ReadonlyArray<readonly [string, string]> = [
  ['messages', 'thread_id'],                 // thread → its messages (CASCADE)
  ['messages', 'promoted_thread_id'],        // thread → quotes promoted from it (SET NULL)
  ['messages', 'reply_to_id'],               // message → replies to it (SET NULL)
  ['comment_threads', 'promoted_message_id'],
  ['comment_threads', 'file_id'],            // file → its threads (SET NULL: detached)
  ['message_reactions', 'message_id'],
  ['message_mentions', 'message_id'],
  ['message_attachments', 'message_id'],
  // topics.pinned_message_id is not indexed: one row per conversation, not per message.
];

describe('foreign-key lookups of thread, message and file deletes use an index', () => {
  const db = openDb(':memory:');
  migrate(db);

  test.each(LOOKUPS)('%s.%s', (table, column) => {
    const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE ${column} = ?`, 1).map(r => r.detail);
    expect(plan.join('; ')).toMatch(/^SEARCH \S+ USING (COVERING INDEX|INDEX|PRIMARY KEY) /);
  });

  test('every foreign key that refers to messages or comment_threads is in the list', () => {
    const tables = db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map(r => r.name);
    const refs = tables.flatMap(table =>
      db.all<{ table: string; from: string }>(`SELECT "table", "from" FROM pragma_foreign_key_list(?)`, table)
        .filter(fk => fk.table === 'messages' || fk.table === 'comment_threads')
        .map(fk => `${table}.${fk.from}`));
    const listed = new Set([...LOOKUPS.map(([t, c]) => `${t}.${c}`), 'topics.pinned_message_id']);
    expect(refs.filter(r => !listed.has(r))).toEqual([]);
  });
});
