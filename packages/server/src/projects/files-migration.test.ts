// Migration 0300 (WP3, files.id AUTOINCREMENT) on a database that already has papers: every row, every child
// row (doc_state, doc_updates, comment threads, projects.main_file_id) and the blob index survive the table
// rebuild, and new ids start above every id the database still knows of — surviving files and the file ids
// in quote anchors, which outlive their files.

import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate, MIGRATIONS_DIR } from '../db/migrate.ts';

const NOW = 1_760_430_000_000;
const MIGRATION = '0300-wp3-files-autoincrement.sql';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** A migrations directory with every file before 0300 (later ones are left out: they may depend on it). */
function migrationsBefore0300(): string {
  const dir = mkdtempSync(join(tmpdir(), 'labtex-mig-'));
  dirs.push(dir);
  for (const name of readdirSync(MIGRATIONS_DIR)) if (name.endsWith('.sql') && name < MIGRATION) copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
  return dir;
}

function ins(db: SqliteDb, table: string, row: Record<string, string | number | null | Uint8Array>): number {
  const cols = Object.keys(row);
  return db.run(`INSERT INTO ${table}(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...Object.values(row)).lastInsertRowid;
}

describe('migration 0300: files.id AUTOINCREMENT', () => {
  test('a populated database keeps every row and reference; new ids start above all known ones', () => {
    const dir = migrationsBefore0300();
    const db = openDb(':memory:');
    migrate(db, dir);
    const u = ins(db, 'users', { username: 'alice', display_name: 'Alice', password_hash: 'x', color_index: 0, created_at: NOW });
    const ch = ins(db, 'channels', { slug: 'lab', name: 'lab', created_by: u, created_at: NOW });
    const p = ins(db, 'projects', { name: 'P', channel_id: ch, created_by: u, created_at: NOW, updated_at: NOW, last_activity_at: NOW });
    const topic = ins(db, 'topics', { channel_id: ch, kind: 'paper', title: 'P', project_id: p, created_at: NOW });
    ins(db, 'blobs', { hash: 'b'.repeat(64), size: 3, created_at: NOW });
    const file = (id: number, path: string, kind: string, extra: Record<string, string | number | null> = {}) =>
      ins(db, 'files', { id, project_id: p, path, kind, created_at: NOW, updated_at: NOW, ...extra });
    file(1, 'main.tex', 'text', { content_hash: 'h', size: 4 });
    file(2, 'figs', 'folder');
    file(5, 'figs/a.png', 'binary', { blob_hash: 'b'.repeat(64), content_hash: 'b'.repeat(64), size: 3 });
    db.run(`UPDATE projects SET main_file_id = 1 WHERE id = ?`, p);
    ins(db, 'doc_state', { file_id: 1, ystate: new Uint8Array([0]), text: 'main', text_hash: 'h', last_seq: 0, updated_at: NOW });
    ins(db, 'doc_updates', { file_id: 1, payload: new Uint8Array([1]), user_id: u, created_at: NOW });
    const thread = ins(db, 'comment_threads', {
      project_id: p, file_id: 1, anchor_from: new Uint8Array([1]), anchor_to: new Uint8Array([2]), quoted_text: 'q', line_hint: 1,
      path_hint: 'main.tex', created_by: u, created_at: NOW, last_message_at: NOW,
    });
    // A quote of a file that was deleted since: id 9 was handed out once.
    ins(db, 'messages', {
      topic_id: topic, channel_id: ch, author_id: u, kind: 'quote', body: '', created_at: NOW,
      anchor: JSON.stringify({ projectId: p, fileId: 9, pathHint: 'old.tex', lineHint: 1, lineEnd: 1, from: 'AQ==', to: 'Ag==', quotedText: 'x', section: null, sha: null }),
    });
    const before = db.all(`SELECT * FROM files ORDER BY id`);

    copyFileSync(join(MIGRATIONS_DIR, MIGRATION), join(dir, MIGRATION));
    expect(migrate(db, dir)).toEqual([MIGRATION]);

    expect(db.all(`SELECT * FROM files ORDER BY id`)).toEqual(before);
    expect(db.get<{ id: number }>(`SELECT main_file_id AS id FROM projects WHERE id = ?`, p)!.id).toBe(1);
    expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM doc_state WHERE file_id = 1`)!.n).toBe(1);
    expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM doc_updates WHERE file_id = 1`)!.n).toBe(1);
    expect(db.get<{ f: number }>(`SELECT file_id AS f FROM comment_threads WHERE id = ?`, thread)!.f).toBe(1);
    expect(db.all(`PRAGMA foreign_key_check`)).toEqual([]);
    expect(db.get<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE name = 'files'`)!.sql).toMatch(/id\s+INTEGER PRIMARY KEY AUTOINCREMENT/);
    expect(db.all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT 1 FROM files WHERE blob_hash = ?`, 'x').map(r => r.detail).join()).toMatch(/files_blob/);

    // Above the quoted id 9, and never again after the newest file is deleted.
    const next = () => ins(db, 'files', { project_id: p, path: `n${Math.random()}.tex`, kind: 'text', content_hash: 'h', created_at: NOW, updated_at: NOW });
    const a = next();
    expect(a).toBe(10);
    db.run(`DELETE FROM files WHERE id = ?`, a);
    expect(next()).toBe(11);
    // The foreign keys still act on the rebuilt table.
    db.run(`DELETE FROM files WHERE id = 1`);
    expect(db.get<{ id: number | null }>(`SELECT main_file_id AS id FROM projects WHERE id = ?`, p)!.id).toBeNull();
    expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM doc_state`)!.n).toBe(0);
    expect(db.get<{ f: number | null }>(`SELECT file_id AS f FROM comment_threads WHERE id = ?`, thread)!.f).toBeNull();
    db.close();
  });

  test('an empty database starts at 1', () => {
    const db = openDb(':memory:');
    migrate(db);
    const ch = (() => {
      const u = ins(db, 'users', { username: 'al', display_name: 'al', password_hash: 'x', color_index: 0, created_at: NOW });
      const c = ins(db, 'channels', { slug: 'c', name: 'c', created_by: u, created_at: NOW });
      return ins(db, 'projects', { name: 'P', channel_id: c, created_by: u, created_at: NOW, updated_at: NOW, last_activity_at: NOW });
    })();
    expect(ins(db, 'files', { project_id: ch, path: 'a', kind: 'folder', created_at: NOW, updated_at: NOW })).toBe(1);
    db.close();
  });
});
