-------------------------------------------------------------------- 用户与会话
CREATE TABLE users (
  id                   INTEGER PRIMARY KEY,
  username             TEXT NOT NULL UNIQUE COLLATE NOCASE
                       CHECK (length(username) BETWEEN 2 AND 32),           -- 应用层再校验 ^[a-z0-9][a-z0-9_.-]*$
  display_name         TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 64),
  email                TEXT,                                                 -- 可空；只用于 git 作者邮箱与展示
  password_hash        TEXT NOT NULL,                                        -- 'scrypt$16384$8$1$<salt b64>$<hash b64>'
  site_role            TEXT NOT NULL DEFAULT 'member' CHECK (site_role IN ('admin','member','guest')),   -- guest：经项目或频道邀请注册的组外人员（§4.3）
  color_index          INTEGER NOT NULL CHECK (color_index BETWEEN 0 AND 7),  -- DESIGN §3.4 的 8 个色号；注册时缺省取使用人数最少的色号，平局取最小
  editor_prefs         TEXT NOT NULL DEFAULT '{}',                           -- JSON EditorPrefs
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
  disabled_at          INTEGER,
  created_at           INTEGER NOT NULL,
  last_seen_at         INTEGER
) STRICT;

CREATE TABLE sessions (
  id            INTEGER PRIMARY KEY,
  token_hash    BLOB NOT NULL UNIQUE,                 -- sha256(token)；token 只在 cookie 里
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,                     -- 最多每小时写一次
  expires_at    INTEGER NOT NULL,                     -- 滑动 30 天
  user_agent    TEXT,
  ip            TEXT
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE access_tokens (                          -- 第二阶段：git clone 个人令牌；表先建好
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_hash    BLOB NOT NULL UNIQUE,
  scopes        TEXT NOT NULL DEFAULT '["git:read"]',
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
) STRICT;

CREATE TABLE user_dictionary (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word     TEXT NOT NULL CHECK (length(word) BETWEEN 1 AND 64),
  PRIMARY KEY (user_id, word)
) STRICT, WITHOUT ROWID;

-------------------------------------------------------------------- 频道 / 话题
CREATE TABLE channels (
  id           INTEGER PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 48),  -- ^[a-z0-9][a-z0-9-]*$
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description  TEXT NOT NULL DEFAULT '',
  visibility   TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  position     INTEGER NOT NULL DEFAULT 0,
  created_by   INTEGER NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  archived_at  INTEGER
) STRICT;

CREATE TABLE channel_members (
  channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  notify      TEXT NOT NULL DEFAULT 'mentions' CHECK (notify IN ('all','mentions','none')),
  joined_at   INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX channel_members_user ON channel_members(user_id);

CREATE TABLE topics (
  id                 INTEGER PRIMARY KEY,
  channel_id         INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL DEFAULT 'discussion' CHECK (kind IN ('general','paper','discussion')),
  title              TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  project_id         INTEGER UNIQUE REFERENCES projects(id) ON DELETE SET NULL,  -- 论文话题：一篇论文一个（物理删除项目前 GC 先把话题改成 discussion，§3.4）
  pinned             INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  pinned_message_id  INTEGER REFERENCES messages(id) ON DELETE SET NULL,          -- 话题置顶消息（置顶条）
  created_by         INTEGER REFERENCES users(id),
  created_at         INTEGER NOT NULL,
  last_message_id    INTEGER,
  last_message_at    INTEGER,
  message_count      INTEGER NOT NULL DEFAULT 0,
  closed_at          INTEGER,                                                    -- 已关闭：不能再发言
  resolved_at        INTEGER,                                                    -- 已解决：仍可发言，列表里进"已解决"分组
  CHECK ((kind = 'paper') = (project_id IS NOT NULL)),
  CHECK (kind <> 'general' OR (closed_at IS NULL AND resolved_at IS NULL))
) STRICT;
CREATE INDEX topics_channel_activity ON topics(channel_id, pinned DESC, last_message_at DESC);
CREATE UNIQUE INDEX topics_general ON topics(channel_id) WHERE kind = 'general';

CREATE TABLE topic_reads (
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id              INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  last_read_message_id  INTEGER NOT NULL,
  PRIMARY KEY (user_id, topic_id)
) STRICT, WITHOUT ROWID;

-------------------------------------------------------------------- 项目 / 文件 / 协同文档
CREATE TABLE projects (
  id                 INTEGER PRIMARY KEY,
  name               TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  channel_id         INTEGER NOT NULL REFERENCES channels(id) ON DELETE RESTRICT,  -- 论文必须属于频道；频道只能归档，不能删
  channel_role       TEXT NOT NULL DEFAULT 'editor' CHECK (channel_role IN ('none','viewer','commenter','editor')),
  main_file_id       INTEGER REFERENCES files(id) ON DELETE SET NULL,
  compiler           TEXT NOT NULL DEFAULT 'pdflatex' CHECK (compiler IN ('pdflatex','xelatex','lualatex')),
  shell_escape       TEXT NOT NULL DEFAULT 'off' CHECK (shell_escape IN ('off','restricted','full')),   -- REQUIREMENTS：默认关
  auto_compile       INTEGER NOT NULL DEFAULT 1 CHECK (auto_compile IN (0,1)),
  format_cache       INTEGER NOT NULL DEFAULT 1 CHECK (format_cache IN (0,1)),
  fast_pass          INTEGER NOT NULL DEFAULT 1 CHECK (fast_pass IN (0,1)),
  memoize            INTEGER NOT NULL DEFAULT 1 CHECK (memoize IN (0,1)),          -- worker 注入 memoize 做 TikZ 缓存（§6.8）
  include_only       TEXT CHECK (include_only IS NULL OR (json_valid(include_only) AND json_type(include_only) = 'array')),  -- fast 档的 \includeonly 列表（JSON string[]），NULL = 不用
  include_only_by    INTEGER REFERENCES users(id),                                 -- 最近一次设置 include_only 的人（提示条"张三设置"）
  compile_timeout_ms INTEGER CHECK (compile_timeout_ms IS NULL OR compile_timeout_ms >= 500),   -- NULL = 站点默认；上限 settings.compile.maxProjectTimeoutMs
  spell_lang         TEXT NOT NULL DEFAULT 'en' CHECK (spell_lang IN ('en','off')),
  created_by         INTEGER NOT NULL REFERENCES users(id),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  last_activity_at   INTEGER NOT NULL,
  archived_at        INTEGER,
  deleted_at         INTEGER                                  -- 软删除；7 天后 GC 物理删除
) STRICT;
CREATE INDEX projects_channel ON projects(channel_id) WHERE deleted_at IS NULL;

CREATE TABLE project_members (
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('owner','editor','commenter','viewer')),
  added_by    INTEGER REFERENCES users(id),
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX project_single_owner ON project_members(project_id) WHERE role = 'owner';
CREATE INDEX project_members_user ON project_members(user_id);

CREATE TABLE blobs (                                         -- 持久 blob（二进制文件、附件）；编译用的临时文本 blob 只有文件、没有行
  hash        TEXT PRIMARY KEY CHECK (length(hash) = 64),    -- sha256 hex；文件在 $dataDir/blobs/<h0h1>/<h2h3>/<hash>
  size        INTEGER NOT NULL,
  mime        TEXT,
  created_at  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE files (
  id            INTEGER PRIMARY KEY,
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
CREATE INDEX files_blob ON files(blob_hash) WHERE blob_hash IS NOT NULL;

CREATE TABLE doc_state (                                     -- 文本文件的 Yjs 合并点
  file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  ystate      BLOB NOT NULL,                                 -- Y.encodeStateAsUpdate(doc)
  text        TEXT NOT NULL,                                 -- getText('content').toString()
  text_hash   TEXT NOT NULL,                                 -- sha256 hex
  last_seq    INTEGER NOT NULL DEFAULT 0,                    -- 已并入 ystate 的最大 doc_updates.seq
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE doc_updates (                                   -- 追加日志：每个入站 Yjs update 同步写入（崩溃不丢字）
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  payload     BLOB NOT NULL,                                 -- Yjs update v1
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = 系统（恢复/导入/上传覆盖）
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX doc_updates_file ON doc_updates(file_id, seq);

-------------------------------------------------------------------- 批注线程 + 消息（共用一张消息表）
CREATE TABLE comment_threads (
  id                   INTEGER PRIMARY KEY,
  project_id           INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id              INTEGER REFERENCES files(id) ON DELETE SET NULL,   -- 文件被删 → NULL → 游离
  anchor_from          BLOB NOT NULL,                       -- Y.encodeRelativePosition(from)，assoc 0
  anchor_to            BLOB NOT NULL,                       -- Y.encodeRelativePosition(to)，assoc -1
  quoted_text          TEXT NOT NULL CHECK (length(quoted_text) <= 4000),
  line_hint            INTEGER NOT NULL CHECK (line_hint >= 1),
  path_hint            TEXT NOT NULL,
  detached_at          INTEGER,                             -- 服务端在 onStoreDocument 后双向判定：from >= to 或解析失败 → 设；又能解析 → 清（§8.7）
  snapshot_sha         TEXT CHECK (snapshot_sha IS NULL OR length(snapshot_sha) = 40),  -- 创建时 history.ensureSnapshot 的结果（"查看快照"）
  created_by           INTEGER NOT NULL REFERENCES users(id),
  created_at           INTEGER NOT NULL,
  resolved_at          INTEGER,
  resolved_by          INTEGER REFERENCES users(id),
  promoted_message_id  INTEGER REFERENCES messages(id) ON DELETE SET NULL,  -- 提升到频道后生成的那条 quote 消息（最近一次）
  origin_message_id    INTEGER,                             -- 由频道引用消息转来时的原消息 id（消息已被移入本线程）
  last_message_at      INTEGER NOT NULL,
  message_count        INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX comment_threads_project ON comment_threads(project_id, resolved_at, file_id);

CREATE TABLE messages (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,    -- 单调递增：分页游标、未读计数
  topic_id            INTEGER REFERENCES topics(id) ON DELETE CASCADE,
  channel_id          INTEGER REFERENCES channels(id) ON DELETE CASCADE,   -- 冗余：= 所在话题的 channel_id；"全部消息"时间线用；话题换频道时一起改
  thread_id           INTEGER REFERENCES comment_threads(id) ON DELETE CASCADE,
  author_id           INTEGER REFERENCES users(id),         -- system 为 NULL
  kind                TEXT NOT NULL CHECK (kind IN ('text','quote','system')),
  body                TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 16384),   -- Markdown 子集
  anchor              TEXT,                                 -- kind=quote：JSON TextAnchor
  anchor_state        TEXT CHECK (anchor_state IN ('ok','modified','detached')), -- kind=quote：服务端在 store 后判定（§8.7）
  system              TEXT,                                 -- kind=system：JSON SystemEvent
  system_key          TEXT UNIQUE,                          -- 可原位更新的系统卡片幂等键，如 'compile_failed:12:1760430000000'
  reply_to_id         INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  promoted_thread_id  INTEGER REFERENCES comment_threads(id) ON DELETE SET NULL,  -- 由批注"提升到频道"生成的 quote 消息
  client_nonce        TEXT,
  created_at          INTEGER NOT NULL,
  edited_at           INTEGER,
  deleted_at          INTEGER,                              -- 软删除：body 置 ''，保留占位
  CHECK ((topic_id IS NULL) <> (thread_id IS NULL)),
  CHECK ((topic_id IS NULL) = (channel_id IS NULL)),
  CHECK ((kind = 'quote')  = (anchor IS NOT NULL)),
  CHECK (kind = 'quote' OR anchor_state IS NULL),
  CHECK ((kind = 'system') = (system IS NOT NULL)),
  CHECK ((kind = 'system') = (author_id IS NULL)),
  CHECK (kind <> 'system' OR topic_id IS NOT NULL),
  CHECK (system_key IS NULL OR kind = 'system'),
  CHECK (promoted_thread_id IS NULL OR (kind = 'quote' AND topic_id IS NOT NULL))
) STRICT;
CREATE INDEX messages_topic   ON messages(topic_id, id)   WHERE topic_id   IS NOT NULL;
CREATE INDEX messages_channel ON messages(channel_id, id) WHERE channel_id IS NOT NULL;
CREATE INDEX messages_thread  ON messages(thread_id, id)  WHERE thread_id  IS NOT NULL;
CREATE UNIQUE INDEX messages_nonce ON messages(author_id, client_nonce) WHERE client_nonce IS NOT NULL;
-- 引用消息按项目 / 文件查找（页边"来自频道"、store 后的锚点判定）；查询必须逐字使用同一个表达式
CREATE INDEX messages_quote_project ON messages(json_extract(anchor, '$.projectId')) WHERE kind = 'quote';
CREATE INDEX messages_quote_file    ON messages(json_extract(anchor, '$.fileId'))    WHERE kind = 'quote';

CREATE TABLE message_reactions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji       TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 16),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
) STRICT, WITHOUT ROWID;

CREATE TABLE message_mentions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX message_mentions_user ON message_mentions(user_id, message_id);

CREATE TABLE message_attachments (
  id           INTEGER PRIMARY KEY,
  message_id   INTEGER REFERENCES messages(id) ON DELETE CASCADE,   -- 上传后、发送前为 NULL；24h 未绑定由 GC 删除
  blob_hash    TEXT NOT NULL REFERENCES blobs(hash),
  filename     TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  mime         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  width        INTEGER,
  height       INTEGER,
  uploaded_by  INTEGER NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX message_attachments_message ON message_attachments(message_id);

-- 全文搜索：trigram 分词支持中文子串（查询 ≥3 字符；1–2 字符退回 LIKE + LIMIT 200）
CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id', tokenize='trigram');
CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE OF body ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
  INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
END;

-------------------------------------------------------------------- 邀请
CREATE TABLE invites (
  id          INTEGER PRIMARY KEY,
  token_hash  BLOB NOT NULL UNIQUE,                         -- sha256(token)；token = 32 字节随机数的 base64url；明文只在创建响应里出现一次
  kind        TEXT NOT NULL CHECK (kind IN ('site','channel','project')),
  channel_id  INTEGER REFERENCES channels(id) ON DELETE CASCADE,
  project_id  INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,
  note        TEXT,
  max_uses    INTEGER CHECK (max_uses IS NULL OR max_uses >= 1),   -- NULL = 不限
  use_count   INTEGER NOT NULL DEFAULT 0,
  expires_at  INTEGER NOT NULL,
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  CHECK (max_uses IS NULL OR use_count <= max_uses),
  CHECK (
    (kind = 'site'    AND channel_id IS NULL     AND project_id IS NULL     AND role IN ('admin','member')) OR
    (kind = 'channel' AND channel_id IS NOT NULL AND project_id IS NULL     AND role IN ('admin','member')) OR
    (kind = 'project' AND project_id IS NOT NULL AND channel_id IS NULL     AND role IN ('editor','commenter','viewer'))
  )
) STRICT;
CREATE INDEX invites_channel ON invites(channel_id) WHERE channel_id IS NOT NULL;
CREATE INDEX invites_project ON invites(project_id) WHERE project_id IS NOT NULL;

CREATE TABLE invite_uses (
  invite_id  INTEGER NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  used_at    INTEGER NOT NULL,
  PRIMARY KEY (invite_id, user_id)
) STRICT, WITHOUT ROWID;

-------------------------------------------------------------------- 编译记录
CREATE TABLE compiles (
  id              INTEGER PRIMARY KEY,
  project_id      INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  build_id        TEXT NOT NULL UNIQUE,                     -- '<ms base36>-<4 位 base36 随机>'，按时间排序
  cache_key       TEXT NOT NULL,                            -- §6.3
  stage           TEXT NOT NULL CHECK (stage IN ('fast','full')),
  trigger         TEXT NOT NULL CHECK (trigger IN ('manual','auto','background')),
  requested_by    TEXT NOT NULL DEFAULT '[]',               -- JSON number[]
  engine          TEXT NOT NULL,                            -- engineImpl：'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'
  compiler        TEXT NOT NULL CHECK (compiler IN ('pdflatex','xelatex','lualatex')),
  main_path       TEXT NOT NULL,
  format_state    TEXT NOT NULL CHECK (format_state IN ('used','missing','failed','fallback','disabled','unsupported')),
  cold_start      INTEGER NOT NULL DEFAULT 0 CHECK (cold_start IN (0,1)),
  outcome         TEXT NOT NULL CHECK (outcome IN ('ok','errors','failed','timeout','cancelled','internal')),
  outcome_reason  TEXT,                                     -- 'oom' | 'preempted' | 'worker_down' | ...
  has_pdf         INTEGER NOT NULL CHECK (has_pdf IN (0,1)),
  error_count     INTEGER NOT NULL DEFAULT 0,
  warning_count   INTEGER NOT NULL DEFAULT 0,
  pdf_size        INTEGER,
  queued_at       INTEGER NOT NULL,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER NOT NULL,
  timings         TEXT NOT NULL DEFAULT '{}',               -- JSON JobTimings
  artifacts       TEXT NOT NULL DEFAULT '[]'                -- JSON ArtifactName[]；产物被清理后置 '[]'
) STRICT;
CREATE INDEX compiles_project ON compiles(project_id, id DESC);
CREATE INDEX compiles_key ON compiles(project_id, cache_key);

-------------------------------------------------------------------- git 快照索引
CREATE TABLE history_commits (
  project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sha            TEXT NOT NULL CHECK (length(sha) = 40),
  parent_sha     TEXT,
  author_id      INTEGER REFERENCES users(id),
  coauthor_ids   TEXT NOT NULL DEFAULT '[]',
  trigger        TEXT NOT NULL CHECK (trigger IN ('idle','interval','manual','pre-restore','restore','import','shutdown','anchor')),
  label          TEXT,
  message        TEXT NOT NULL,
  sections       TEXT NOT NULL DEFAULT '[]',               -- JSON string[]：改动涉及的节，如 ["3.2 Setup","4 Results"]（§7.4）
  files_changed  INTEGER NOT NULL,
  additions      INTEGER NOT NULL,
  deletions      INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (project_id, sha)
) STRICT, WITHOUT ROWID;
CREATE INDEX history_commits_time ON history_commits(project_id, created_at DESC);

CREATE TABLE history_state (
  project_id      INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  head_sha        TEXT,
  tree_files      TEXT NOT NULL DEFAULT '{}',              -- JSON {path: gitBlobSha1}
  dirty_since     INTEGER,
  last_change_at  INTEGER,
  dirty_authors   TEXT NOT NULL DEFAULT '{}'               -- JSON {userId: 权重(字符数)}，每 10s 落盘
) STRICT;

-------------------------------------------------------------------- 设置与审计
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,                            -- 只有一行：'runtime'
  value       TEXT NOT NULL,                               -- JSON RuntimeSettings（完整对象）
  updated_by  INTEGER REFERENCES users(id),
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE audit_log (
  id       INTEGER PRIMARY KEY,
  user_id  INTEGER REFERENCES users(id),
  action   TEXT NOT NULL,
  target   TEXT,
  data     TEXT,
  at       INTEGER NOT NULL
) STRICT;
CREATE INDEX audit_log_at ON audit_log(at DESC);
