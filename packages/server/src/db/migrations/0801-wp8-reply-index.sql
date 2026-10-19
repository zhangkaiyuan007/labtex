-- WP8 · 批注：补上 0800 漏掉的一个外键索引。
-- 删批注线程（#68）时线程消息随之级联删除；每删一条消息，SQLite 都要执行 messages.reply_to_id 的
-- ON DELETE SET NULL，即在 messages 里找回复了它的行。没有这个索引就要整表扫描：30 万条话题消息时，删一个
-- 10 条消息的线程约 180 ms（单线程的 core 同时跑着 Hocuspocus），有索引约 0.1 ms。
-- 0800 注释里"每删一个线程约 13 ms，有索引约 2 µs"不对：当时漏算了这一项。已执行过的迁移不能再改
-- （migrate.ts 校验 sha256），所以在这里更正。
-- 部分索引对外键动作同样有效（`reply_to_id = ?` 蕴含 `reply_to_id IS NOT NULL`），且不为大量 NULL 行建条目。
CREATE INDEX messages_reply_to ON messages(reply_to_id) WHERE reply_to_id IS NOT NULL;
