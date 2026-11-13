-- labtex: foreign-keys-off
-- Phase two · git over HTTP (ARCH §7.6): two more snapshot triggers.
--
--   pull  a snapshot of unsnapshotted web edits, taken before `git fetch` / `git clone` reads the refs, so a
--         pull always brings what is on the page now;
--   push  the tip of a `git push` that was merged into the live documents.
--
-- SQLite cannot change a CHECK constraint in place: the 12-step rebuild (see 0300). No table refers to
-- history_commits and no view or trigger reads it; its one index is recreated below. Columns, constraints and
-- order are those of 0000 except the trigger list.

CREATE TABLE history_commits_new (
  project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sha            TEXT NOT NULL CHECK (length(sha) = 40),
  parent_sha     TEXT,
  author_id      INTEGER REFERENCES users(id),
  coauthor_ids   TEXT NOT NULL DEFAULT '[]',
  trigger        TEXT NOT NULL CHECK (trigger IN ('idle','interval','manual','pre-restore','restore','import','shutdown','anchor','pull','push')),
  label          TEXT,
  message        TEXT NOT NULL,
  sections       TEXT NOT NULL DEFAULT '[]',
  files_changed  INTEGER NOT NULL,
  additions      INTEGER NOT NULL,
  deletions      INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (project_id, sha)
) STRICT, WITHOUT ROWID;

INSERT INTO history_commits_new (project_id, sha, parent_sha, author_id, coauthor_ids, trigger, label, message, sections,
                                 files_changed, additions, deletions, created_at)
  SELECT project_id, sha, parent_sha, author_id, coauthor_ids, trigger, label, message, sections,
         files_changed, additions, deletions, created_at FROM history_commits;

DROP TABLE history_commits;
ALTER TABLE history_commits_new RENAME TO history_commits;
CREATE INDEX history_commits_time ON history_commits(project_id, created_at DESC);
