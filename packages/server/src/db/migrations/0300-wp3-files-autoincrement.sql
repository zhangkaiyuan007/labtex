-- labtex: foreign-keys-off
-- WP3 · files.id never comes back (contract-changes "WP3 · files.id 改为 AUTOINCREMENT").
--
-- 0000 declares `id INTEGER PRIMARY KEY`: SQLite then hands out max(rowid) + 1, so deleting the newest file
-- on the site gives its id to the next file created anywhere. Several things key on file ids beyond the row's
-- lifetime: browsers keep a local Yjs copy per file id (IndexedDB `lt:<userId>:file:<fileId>`), quote
-- anchors in channel messages carry `$.fileId`, and the collab layer briefly skips stores of a deleted id.
-- A reused id merges the old file's local copy into an unrelated file — possibly of another paper.
-- AUTOINCREMENT makes ids strictly increasing for the life of the database.
--
-- SQLite's 12-step rebuild (https://sqlite.org/lang_altertable.html#otheralter): foreign keys are off for
-- this file (the header above), so DROP TABLE does not cascade into doc_state, doc_updates, comment_threads
-- or projects.main_file_id; the migrator runs PRAGMA foreign_key_check before COMMIT. No view or trigger
-- refers to `files`; its one index is recreated below. Columns, constraints and order are those of 0000.

CREATE TABLE files_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path          TEXT NOT NULL CHECK (path <> '' AND substr(path,1,1) <> '/' AND instr(path,'//') = 0),
  kind          TEXT NOT NULL CHECK (kind IN ('text','binary','folder')),
  blob_hash     TEXT REFERENCES blobs(hash),                 -- 仅 binary
  content_hash  TEXT,                                        -- text：最近一次 store 的 sha256(UTF-8)；binary：= blob_hash；folder：NULL
  size          INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (project_id, path),
  CHECK ((kind = 'binary') = (blob_hash IS NOT NULL)),
  CHECK (kind <> 'folder' OR content_hash IS NULL)
) STRICT;

INSERT INTO files_new (id, project_id, path, kind, blob_hash, content_hash, size, created_by, created_at, updated_at)
  SELECT id, project_id, path, kind, blob_hash, content_hash, size, created_by, created_at, updated_at FROM files;

DROP TABLE files;
ALTER TABLE files_new RENAME TO files;
CREATE INDEX files_blob ON files(blob_hash) WHERE blob_hash IS NOT NULL;

-- Ids handed out before this migration and deleted since are known only where they were recorded: the
-- surviving rows, and quote anchors in messages (they outlive their file). Start above all of them.
DELETE FROM sqlite_sequence WHERE name = 'files';
INSERT INTO sqlite_sequence (name, seq) SELECT 'files', max(
  coalesce((SELECT max(id) FROM files), 0),
  coalesce((SELECT max(CAST(json_extract(anchor, '$.fileId') AS INTEGER)) FROM messages WHERE kind = 'quote'), 0)
);
