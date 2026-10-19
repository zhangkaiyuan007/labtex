// §9.8 schema constraint tests: 0000-init.sql on :memory: with foreign keys on (through the real migrator),
// then every listed accept / reject / behaviour case. Also pins 0000-init.sql byte-for-byte to §3.3.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { openDb, type SqliteDb } from './db.ts';
import { migrate, MIGRATIONS_DIR } from './migrate.ts';

const NOW = 1_760_430_000_000;
const SHA40 = 'a'.repeat(40);
const ARCH = fileURLToPath(new URL('../../../../docs/ARCHITECTURE.md', import.meta.url));

let db: SqliteDb;

/** INSERT from an object; returns the rowid. */
function ins(table: string, row: Record<string, string | number | null | Uint8Array>): number {
  const cols = Object.keys(row);
  return db.run(`INSERT INTO ${table}(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...Object.values(row))
    .lastInsertRowid;
}

const user = (username: string, extra: Record<string, string | number | null> = {}) =>
  ins('users', { username, display_name: username, password_hash: 'x', color_index: 0, created_at: NOW, ...extra });
const channel = (createdBy: number, slug: string, extra: Record<string, string | number | null> = {}) =>
  ins('channels', { slug, name: slug, created_by: createdBy, created_at: NOW, ...extra });
const topic = (channelId: number, extra: Record<string, string | number | null> = {}) =>
  ins('topics', { channel_id: channelId, kind: 'discussion', title: 't', created_at: NOW, ...extra });
const project = (channelId: number, createdBy: number, extra: Record<string, string | number | null> = {}) =>
  ins('projects', { name: 'P', channel_id: channelId, created_by: createdBy, created_at: NOW, updated_at: NOW, last_activity_at: NOW, ...extra });
const file = (projectId: number, path: string, kind: string, extra: Record<string, string | number | null> = {}) =>
  ins('files', { project_id: projectId, path, kind, created_at: NOW, updated_at: NOW, ...extra });
const message = (row: Record<string, string | number | null>) => ins('messages', { body: 'hi', created_at: NOW, ...row });
const thread = (projectId: number, fileId: number | null, createdBy: number, extra: Record<string, string | number | null> = {}) =>
  ins('comment_threads', {
    project_id: projectId, file_id: fileId, anchor_from: new Uint8Array([1]), anchor_to: new Uint8Array([2]), quoted_text: 'q',
    line_hint: 1, path_hint: 'main.tex', created_by: createdBy, created_at: NOW, last_message_at: NOW, ...extra,
  });
const anchorJson = (projectId: number, fileId: number) => JSON.stringify({
  projectId, fileId, pathHint: 'main.tex', lineHint: 3, lineEnd: 3, from: 'AQ==', to: 'Ag==', quotedText: 'x', section: null, sha: null,
});

/** A small world most cases build on. */
function world() {
  const alice = user('alice');
  const bob = user('bob');
  const ch = channel(alice, 'lab');
  const general = topic(ch, { kind: 'general', title: '一般' });
  const p = project(ch, alice);
  const paper = topic(ch, { kind: 'paper', title: 'P', project_id: p });
  ins('project_members', { project_id: p, user_id: alice, role: 'owner', added_at: NOW });
  const main = file(p, 'main.tex', 'text', { content_hash: 'h' });
  return { alice, bob, ch, general, p, paper, main };
}

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
});

describe('0000-init.sql', () => {
  test('is byte-identical to the §3.3 schema block of ARCHITECTURE.md', () => {
    const doc = readFileSync(ARCH, 'utf8');
    const section = doc.slice(doc.indexOf('### 3.3'), doc.indexOf('### 3.4'));
    const blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map(m => m[1]);
    expect(blocks).toHaveLength(2);                       // [0] = per-connection PRAGMAs, [1] = the schema
    expect(readFileSync(`${MIGRATIONS_DIR}/0000-init.sql`, 'utf8')).toBe(blocks[1]);
  });

  test('connection pragmas are on', () => {
    expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')!.foreign_keys).toBe(1);
    expect(db.get<{ timeout: number }>('PRAGMA busy_timeout')!.timeout).toBe(5000);
  });
});

describe('accepts', () => {
  test('users, including guests', () => {
    user('alice');
    user('guest1', { site_role: 'guest' });
    user('admin1', { site_role: 'admin', color_index: 7 });
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM users')!.n).toBe(3);
  });

  test('channel + its general topic', () => {
    const a = user('alice');
    const c = channel(a, 'lab');
    topic(c, { kind: 'general', title: '一般' });
    ins('channel_members', { channel_id: c, user_id: a, role: 'admin', joined_at: NOW });
  });

  test('project + paper topic', () => {
    const w = world();
    expect(db.get<{ kind: string }>('SELECT kind FROM topics WHERE project_id = ?', w.p)!.kind).toBe('paper');
  });

  test('text, binary and folder files', () => {
    const w = world();
    ins('blobs', { hash: 'b'.repeat(64), size: 3, mime: 'image/png', created_at: NOW });
    file(w.p, 'fig.png', 'binary', { blob_hash: 'b'.repeat(64), content_hash: 'b'.repeat(64), size: 3 });
    file(w.p, 'chapters', 'folder');
    file(w.p, 'chapters/intro.tex', 'text', { content_hash: 'h2' });
    db.run('UPDATE projects SET main_file_id = ? WHERE id = ?', w.main, w.p);
  });

  test('doc_state and doc_updates', () => {
    const w = world();
    ins('doc_state', { file_id: w.main, ystate: new Uint8Array([0, 0]), text: 'x', text_hash: 'h', updated_at: NOW });
    ins('doc_updates', { file_id: w.main, payload: new Uint8Array([1]), user_id: w.alice, created_at: NOW });
    ins('doc_updates', { file_id: w.main, payload: new Uint8Array([2]), user_id: null, created_at: NOW });
  });

  test('topic message, quote with anchor_state, system message', () => {
    const w = world();
    message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text', client_nonce: 'n1' });
    message({ topic_id: w.paper, channel_id: w.ch, author_id: w.alice, kind: 'quote', anchor: anchorJson(w.p, w.main), anchor_state: 'modified' });
    message({ topic_id: w.paper, channel_id: w.ch, author_id: null, kind: 'system', body: '', system: '{"type":"x"}', system_key: 'compile_failed:1:1' });
  });

  test('comment thread with snapshot_sha, its messages, and a promoted quote message', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice, { snapshot_sha: SHA40 });
    message({ thread_id: t, author_id: w.alice, kind: 'text' });
    const promoted = message({
      topic_id: w.paper, channel_id: w.ch, author_id: w.bob, kind: 'quote', anchor: anchorJson(w.p, w.main), promoted_thread_id: t,
    });
    db.run('UPDATE comment_threads SET promoted_message_id = ? WHERE id = ?', promoted, t);
  });

  test('pinned message, attachment', () => {
    const w = world();
    const m = message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text' });
    db.run('UPDATE topics SET pinned_message_id = ? WHERE id = ?', m, w.general);
    ins('blobs', { hash: 'c'.repeat(64), size: 10, created_at: NOW });
    ins('message_attachments', { message_id: m, blob_hash: 'c'.repeat(64), filename: 'a.png', mime: 'image/png', size: 10, uploaded_by: w.alice, created_at: NOW });
    ins('message_attachments', { message_id: null, blob_hash: 'c'.repeat(64), filename: 'b.png', mime: 'image/png', size: 10, uploaded_by: w.alice, created_at: NOW });
  });

  test('site and project invites', () => {
    const w = world();
    ins('invites', { token_hash: new Uint8Array([1]), kind: 'site', role: 'admin', max_uses: 1, expires_at: NOW + 1, created_by: w.alice, created_at: NOW });
    ins('invites', { token_hash: new Uint8Array([2]), kind: 'project', project_id: w.p, role: 'viewer', expires_at: NOW + 1, created_by: w.alice, created_at: NOW });
    ins('invites', { token_hash: new Uint8Array([3]), kind: 'channel', channel_id: w.ch, role: 'member', expires_at: NOW + 1, created_by: w.alice, created_at: NOW });
  });

  test('compile record, anchor snapshot with sections, settings, audit', () => {
    const w = world();
    ins('compiles', {
      project_id: w.p, build_id: 'mgq2x8a0-ab12', cache_key: 'k', stage: 'fast', trigger: 'manual', requested_by: '[1]', engine: 'fake-1',
      compiler: 'pdflatex', main_path: 'main.tex', format_state: 'used', outcome: 'ok', has_pdf: 1, queued_at: NOW, started_at: NOW, finished_at: NOW,
    });
    ins('history_commits', {
      project_id: w.p, sha: SHA40, author_id: w.alice, trigger: 'anchor', message: 'snapshot', sections: '["3.2 Setup"]',
      files_changed: 1, additions: 2, deletions: 0, created_at: NOW,
    });
    ins('settings', { key: 'runtime', value: '{}', updated_by: w.alice, updated_at: NOW });
    ins('audit_log', { user_id: w.alice, action: 'settings.update', target: 'runtime', data: '{}', at: NOW });
  });
});

describe('rejects', () => {
  const rejects = (fn: () => unknown) => expect(fn).toThrow(/constraint failed|cannot store/);

  test('username differing only in case', () => {
    user('Alice');
    rejects(() => user('alice'));
  });
  test('color_index = 8', () => rejects(() => user('a1', { color_index: 8 })));
  test('unknown site_role', () => rejects(() => user('a1', { site_role: 'owner' })));

  test('a second general topic in a channel', () => {
    const w = world();
    rejects(() => topic(w.ch, { kind: 'general', title: '一般 2' }));
  });
  test('closing the general topic', () => {
    const w = world();
    rejects(() => db.run('UPDATE topics SET closed_at = ? WHERE id = ?', NOW, w.general));
  });
  test('a project without a channel', () => {
    const a = user('alice');
    rejects(() => ins('projects', { name: 'P', created_by: a, created_at: NOW, updated_at: NOW, last_activity_at: NOW }));
  });
  test('a paper topic without a project', () => {
    const w = world();
    rejects(() => topic(w.ch, { kind: 'paper' }));
  });
  test('a discussion topic with a project', () => {
    const w = world();
    const p2 = project(w.ch, w.alice);
    rejects(() => topic(w.ch, { kind: 'discussion', project_id: p2 }));
  });
  test('a second owner', () => {
    const w = world();
    rejects(() => ins('project_members', { project_id: w.p, user_id: w.bob, role: 'owner', added_at: NOW }));
  });
  test('a binary file without a blob', () => {
    const w = world();
    rejects(() => file(w.p, 'x.png', 'binary'));
  });
  test('a text file with a blob', () => {
    const w = world();
    ins('blobs', { hash: 'b'.repeat(64), size: 1, created_at: NOW });
    rejects(() => file(w.p, 'x.tex', 'text', { blob_hash: 'b'.repeat(64) }));
  });
  test('a duplicate path', () => {
    const w = world();
    rejects(() => file(w.p, 'main.tex', 'text'));
  });
  test('a path starting with /', () => {
    const w = world();
    rejects(() => file(w.p, '/etc/passwd', 'text'));
  });
  test('a topic message without channel_id', () => {
    const w = world();
    rejects(() => message({ topic_id: w.general, author_id: w.alice, kind: 'text' }));
  });
  test('a thread message with channel_id', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice);
    rejects(() => message({ thread_id: t, channel_id: w.ch, author_id: w.alice, kind: 'text' }));
  });
  test('a message in both a topic and a thread', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice);
    rejects(() => message({ topic_id: w.general, channel_id: w.ch, thread_id: t, author_id: w.alice, kind: 'text' }));
  });
  test('a text message with anchor_state', () => {
    const w = world();
    rejects(() => message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text', anchor_state: 'ok' }));
  });
  test('a text message with promoted_thread_id', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice);
    rejects(() => message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text', promoted_thread_id: t }));
  });
  test('a duplicate client nonce from the same author', () => {
    const w = world();
    message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text', client_nonce: 'n' });
    rejects(() => message({ topic_id: w.paper, channel_id: w.ch, author_id: w.alice, kind: 'text', client_nonce: 'n' }));
    message({ topic_id: w.general, channel_id: w.ch, author_id: w.bob, kind: 'text', client_nonce: 'n' });   // other author: fine
  });
  test('a duplicate system_key', () => {
    const w = world();
    message({ topic_id: w.paper, channel_id: w.ch, author_id: null, kind: 'system', system: '{}', system_key: 'k' });
    rejects(() => message({ topic_id: w.paper, channel_id: w.ch, author_id: null, kind: 'system', system: '{}', system_key: 'k' }));
  });
  test('a system message with an author', () => {
    const w = world();
    rejects(() => message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'system', system: '{}' }));
  });
  test('a quote without an anchor', () => {
    const w = world();
    rejects(() => message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'quote' }));
  });
  test('a system message in a thread', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice);
    rejects(() => message({ thread_id: t, author_id: null, kind: 'system', system: '{}' }));
  });
  test('use_count > max_uses', () => {
    const w = world();
    rejects(() => ins('invites', {
      token_hash: new Uint8Array([1]), kind: 'site', role: 'member', max_uses: 1, use_count: 2, expires_at: NOW, created_by: w.alice, created_at: NOW,
    }));
  });
  test('a project invite granting owner', () => {
    const w = world();
    rejects(() => ins('invites', {
      token_hash: new Uint8Array([1]), kind: 'project', project_id: w.p, role: 'owner', expires_at: NOW, created_by: w.alice, created_at: NOW,
    }));
  });
  test('a site invite with a target', () => {
    const w = world();
    rejects(() => ins('invites', {
      token_hash: new Uint8Array([1]), kind: 'site', channel_id: w.ch, role: 'member', expires_at: NOW, created_by: w.alice, created_at: NOW,
    }));
  });
  test('include_only that is not a JSON array', () => {
    const w = world();
    rejects(() => db.run(`UPDATE projects SET include_only = '{"a":1}' WHERE id = ?`, w.p));
    rejects(() => db.run(`UPDATE projects SET include_only = 'not json' WHERE id = ?`, w.p));
    db.run(`UPDATE projects SET include_only = '["ch1"]' WHERE id = ?`, w.p);
  });
  test('deleting a channel that still has projects (RESTRICT)', () => {
    const w = world();
    rejects(() => db.run('DELETE FROM channels WHERE id = ?', w.ch));
  });
  test('physically deleting a project before converting its paper topic', () => {
    const w = world();
    rejects(() => db.run('DELETE FROM projects WHERE id = ?', w.p));
  });
});

describe('behaviour', () => {
  test('conditional invite increment: the second use of a max_uses = 1 invite changes nothing', () => {
    const w = world();
    const inv = ins('invites', {
      token_hash: new Uint8Array([9]), kind: 'project', project_id: w.p, role: 'editor', max_uses: 1, expires_at: NOW + 1000,
      created_by: w.alice, created_at: NOW,
    });
    const use = () => db.run(`UPDATE invites SET use_count = use_count + 1
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR use_count < max_uses)`, inv, NOW).changes;
    expect(use()).toBe(1);
    expect(use()).toBe(0);
  });

  test('FTS trigram finds 编译优 and forgets edited and soft-deleted bodies', () => {
    const w = world();
    const m = message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text', body: '我们来讨论编译优化的问题' });
    const hits = (q: string) => db.all<{ rowid: number }>(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?`, q).map(r => r.rowid);
    expect(hits('"编译优"')).toEqual([m]);
    db.run(`UPDATE messages SET body = '换个说法' WHERE id = ?`, m);
    expect(hits('"编译优"')).toEqual([]);
    expect(hits('"换个说"')).toEqual([m]);
    db.run(`UPDATE messages SET body = '', deleted_at = ? WHERE id = ?`, NOW, m);
    expect(hits('"换个说"')).toEqual([]);
  });

  test('deleting a file detaches its threads and cascades doc_state / doc_updates', () => {
    const w = world();
    ins('doc_state', { file_id: w.main, ystate: new Uint8Array([0]), text: '', text_hash: 'h', updated_at: NOW });
    ins('doc_updates', { file_id: w.main, payload: new Uint8Array([1]), created_at: NOW });
    const t = thread(w.p, w.main, w.alice);
    db.run('DELETE FROM files WHERE id = ?', w.main);
    expect(db.get<{ file_id: number | null }>('SELECT file_id FROM comment_threads WHERE id = ?', t)!.file_id).toBeNull();
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM doc_state')!.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM doc_updates')!.n).toBe(0);
  });

  test('GC: converting the paper topic first lets the project go; promoted quotes lose promoted_thread_id', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice);
    message({ thread_id: t, author_id: w.alice, kind: 'text' });
    const promoted = message({
      topic_id: w.paper, channel_id: w.ch, author_id: w.alice, kind: 'quote', anchor: anchorJson(w.p, w.main), promoted_thread_id: t,
    });
    db.tx(() => {
      db.run(`UPDATE topics SET kind = 'discussion', project_id = NULL WHERE project_id = ?`, w.p);
      db.run('DELETE FROM projects WHERE id = ?', w.p);
    });
    expect(db.get<{ promoted_thread_id: number | null }>('SELECT promoted_thread_id FROM messages WHERE id = ?', promoted)!.promoted_thread_id).toBeNull();
    expect(db.get<{ kind: string }>('SELECT kind FROM topics WHERE id = ?', w.paper)!.kind).toBe('discussion');
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM comment_threads')!.n).toBe(0);
  });

  test('query plans use the expression and channel indexes', () => {
    const plan = (sql: string) => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, 1).map(r => r.detail).join(' | ');
    expect(plan(`SELECT id FROM messages WHERE kind = 'quote' AND json_extract(anchor, '$.fileId') = ?`)).toContain('messages_quote_file');
    expect(plan(`SELECT id FROM messages WHERE kind = 'quote' AND json_extract(anchor, '$.projectId') = ?`)).toContain('messages_quote_project');
    expect(plan(`SELECT id FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 50`)).toContain('messages_channel');
  });

  test('foreign_key_check is empty and integrity_check is ok after all of the above', () => {
    const w = world();
    const t = thread(w.p, w.main, w.alice);
    message({ thread_id: t, author_id: w.alice, kind: 'text' });
    message({ topic_id: w.general, channel_id: w.ch, author_id: w.alice, kind: 'text' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.get<{ integrity_check: string }>('PRAGMA integrity_check')!.integrity_check).toBe('ok');
  });
});
