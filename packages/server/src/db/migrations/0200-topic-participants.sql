-- WP2 · per-topic participants kept incrementally, and the indexes that bound the topic-list numbers
-- (final review 2026-10-19, server #7).
--
-- Topic.participantCount, the home page's participantIds / participated and the unread counts used to be
-- aggregates over a topic's whole message history, run synchronously on core's single event loop: at 200 000
-- messages a topic list took ~170 ms and the home page ~320 ms, and every socket waited meanwhile.
--
-- topic_participants holds, per (topic, author), how many messages the author has there (posted, deleted
-- ones included: "participated") and how many are not deleted (live: participantCount counts live > 0).
-- Triggers keep it exact on every path that writes messages (insert, soft delete, move into a comment thread,
-- hard delete and cascades), so no service has to remember it. Rows are never removed when the counts reach
-- 0; the topic's own cascade removes them.
--
-- messages_topic_author: the newest live message of one author in one topic (participantIds) by an index seek.
-- messages_topic_time: the first message of a topic at or after a time (a member's joined_at), so the unread
-- count of a member who never opened a topic starts there instead of at the topic's first message.

CREATE TABLE topic_participants (
  topic_id  INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  posted    INTEGER NOT NULL DEFAULT 0,      -- messages in the topic, deleted ones included
  live      INTEGER NOT NULL DEFAULT 0,      -- of those, not deleted
  PRIMARY KEY (topic_id, user_id)
) STRICT, WITHOUT ROWID;

INSERT INTO topic_participants(topic_id, user_id, posted, live)
  SELECT topic_id, author_id, count(*), sum(deleted_at IS NULL) FROM messages
   WHERE topic_id IS NOT NULL AND author_id IS NOT NULL
   GROUP BY topic_id, author_id;

CREATE TRIGGER topic_participants_ai AFTER INSERT ON messages
  WHEN new.topic_id IS NOT NULL AND new.author_id IS NOT NULL
BEGIN
  INSERT INTO topic_participants(topic_id, user_id, posted, live) VALUES (new.topic_id, new.author_id, 1, new.deleted_at IS NULL)
    ON CONFLICT(topic_id, user_id) DO UPDATE SET posted = posted + 1, live = live + excluded.live;
END;

CREATE TRIGGER topic_participants_ad AFTER DELETE ON messages
  WHEN old.topic_id IS NOT NULL AND old.author_id IS NOT NULL
BEGIN
  UPDATE topic_participants SET posted = max(posted - 1, 0), live = max(live - (old.deleted_at IS NULL), 0)
   WHERE topic_id = old.topic_id AND user_id = old.author_id;
END;

CREATE TRIGGER topic_participants_au AFTER UPDATE OF topic_id, author_id, deleted_at ON messages
  WHEN old.topic_id IS NOT new.topic_id OR old.author_id IS NOT new.author_id
    OR (old.deleted_at IS NULL) <> (new.deleted_at IS NULL)
BEGIN
  UPDATE topic_participants SET posted = max(posted - 1, 0), live = max(live - (old.deleted_at IS NULL), 0)
   WHERE old.topic_id IS NOT NULL AND old.author_id IS NOT NULL AND topic_id = old.topic_id AND user_id = old.author_id;
  INSERT INTO topic_participants(topic_id, user_id, posted, live)
    SELECT new.topic_id, new.author_id, 1, new.deleted_at IS NULL WHERE new.topic_id IS NOT NULL AND new.author_id IS NOT NULL
    ON CONFLICT(topic_id, user_id) DO UPDATE SET posted = posted + 1, live = live + excluded.live;
END;

CREATE INDEX messages_topic_author ON messages(topic_id, author_id) WHERE topic_id IS NOT NULL AND author_id IS NOT NULL;
CREATE INDEX messages_topic_time ON messages(topic_id, created_at) WHERE topic_id IS NOT NULL;
