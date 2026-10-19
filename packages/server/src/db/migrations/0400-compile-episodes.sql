-- WP4 (ARCH §6.13): the current compile failure period of each paper, so its card in the paper topic is
-- found and updated in place after a core restart. One row per project while a period is open; deleted
-- when a full build succeeds. rev = revision of the posted card (0 = no card posted yet).
CREATE TABLE compile_episodes (
  project_id    INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  since         INTEGER NOT NULL,
  system_key    TEXT NOT NULL,
  rev           INTEGER NOT NULL,
  last_build_id TEXT NOT NULL
) STRICT;
