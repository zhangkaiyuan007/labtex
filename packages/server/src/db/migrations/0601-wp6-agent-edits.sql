-- Phase two · MCP (ARCH §7.7): which snapshots contain edits an AI assistant made through MCP.
--
--   history_commits.via_agent   1 = the snapshot holds changes written by an MCP client (ChangeOrigin 'agent');
--                               the history page marks it "AI" (DESIGN §2.7)
--   history_state.dirty_agent   the same for the changes not snapshotted yet (survives a restart, like dirty_authors)

ALTER TABLE history_commits ADD COLUMN via_agent INTEGER NOT NULL DEFAULT 0 CHECK (via_agent IN (0,1));
ALTER TABLE history_state ADD COLUMN dirty_agent INTEGER NOT NULL DEFAULT 0 CHECK (dirty_agent IN (0,1));
