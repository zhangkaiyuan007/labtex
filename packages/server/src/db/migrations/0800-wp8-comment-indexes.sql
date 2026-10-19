-- WP8 · 批注（ARCH §3.3、§8.7）：外键动作要用的子表索引。
-- 删文件（comment_threads.file_id → SET NULL）、删批注线程（messages.promoted_thread_id → SET NULL）、
-- 硬删消息（comment_threads.promoted_message_id → SET NULL）时，SQLite 按外键列在子表里查找；
-- 没有索引就是整表扫描，messages 是库里最大的表（30 万行时每删一个线程约 13 ms，有索引约 2 µs）。
-- 部分索引对外键动作同样有效（`x = ?` 蕴含 `x IS NOT NULL`），且不为大量 NULL 行建条目。
CREATE INDEX comment_threads_file ON comment_threads(file_id) WHERE file_id IS NOT NULL;
CREATE INDEX comment_threads_promoted ON comment_threads(promoted_message_id) WHERE promoted_message_id IS NOT NULL;
CREATE INDEX messages_promoted_thread ON messages(promoted_thread_id) WHERE promoted_thread_id IS NOT NULL;
