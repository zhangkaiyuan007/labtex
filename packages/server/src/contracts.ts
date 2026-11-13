// Cross-module service interfaces of core (ARCH §2.3). Frozen by WP0: every module talks to every other
// module only through these interfaces, and tests swap in the fakes from testing/fakes.ts.
//
// The body is §2.3 verbatim. WP0 additions (all optional or additive, nothing renamed) are marked
// "WP0 addition" and listed in docs/wp/WP0-server.md:
//   - BootConfig is defined in config/boot.ts (its zod schema) and re-exported here;
//   - AccessService.requireChannel takes an optional { ownTopic } for the 'own' cell of topic.manage;
//   - Audience has a 'topic' kind (channel audience ∪ project audience for paper topics); 'channel' is the
//     channel audience only, so every message in a topic goes out with { kind: 'topic' };
//   - EventHub.onPresence reports a user's first SSE connection / last disconnect (+30 s grace);
//   - Sessions.refresh drops a user's cached SessionInfo after profile or role changes;
//   - redactMessage also covers the paper content in compile_failed / comments_digest / history_restored.
// WP0.5 additions (docs/contract-changes.md, docs/wp/WP0.5-server.md), marked "WP0.5 addition":
//   - NetStatsService and Deps.netStats: connection-quality samples (WP3 records them from the presence
//     document's stateless pings; GET /api/admin/net reads them).
// Integration additions (2026-10-18, docs/INTEGRATION.md, docs/contract-changes.md "Integration · …"; ARCH §2.3
// carries them, testing/verbatim-blocks.test.ts keeps the two equal):
//   - EventHub.epoch (SRV-9): GET /api/auth/me reports the same epoch as the SSE hello;
//   - ChannelService.publishMessageCreated (SRV-7, D3): WP8's promote announces its quote message through WP2;
//   - PresenceService.forViewer (SRV-8, D2): the one §5.7 filter, used by GET /api/live and the presence events.
// Phase-two additions (git push and MCP, ARCH §7.6, §7.7), marked "phase two":
//   - AuthService.verifyAccessToken and TokenInfo: personal access tokens for git over HTTP and the MCP endpoint;
//   - ChangeOrigin.reason 'push' (git push) and 'agent' (an MCP client), and the reason on onProjectChanged events,
//     so history can tell content that arrived in a pushed commit from content that still has to be snapshotted;
//   - DocService.moveFile (was WP3-internal): git push and MCP rename files without losing their comments;
//   - DocService.replaceTextIf: replace only if the text is still what the caller read (no lost keystrokes);
//   - CommentService.list / reply / patch: the MCP tools use the same code as #64, #66 and #67.

import type * as Y from 'yjs';
import type * as T from '@labtex/shared';
import type * as W from '@labtex/shared/worker-protocol';
import type { BootConfig } from './config/boot.ts';

export type { BootConfig };

export interface Deps {
  config: BootConfig;          // config/（§10.4）
  settings: SettingsStore;     // config/：管理员可调参数，热更新
  db: Db;                      // db/
  blobs: BlobStore;            // storage/
  access: AccessService;       // access/
  events: EventHub;            // events/
  sessions: Sessions;          // http/session.ts
  messages: MessageRepo;       // db/repos/messages.ts（WP2 与 WP8 共用一张表）
  auth: AuthService;           // WP1
  channels: ChannelService;    // WP2
  projects: ProjectService;    // WP3
  docs: DocService;            // WP3
  presence: PresenceService;   // WP3
  collab: CollabAdmin;         // WP3
  compile: CompileService;     // WP4
  history: HistoryService;     // WP6
  comments: CommentService;    // WP8
  netStats: NetStatsService;   // WP0.5 addition — netq/：连接质量样本（WP3 在 onStateless 里 record，管理端读）
}

// ---------- 基础设施（WP0 实现） ----------
export type SqlParam = string | number | bigint | null | Uint8Array;
export interface Db {
  get<R>(sql: string, ...p: SqlParam[]): R | undefined;
  all<R>(sql: string, ...p: SqlParam[]): R[];
  run(sql: string, ...p: SqlParam[]): { changes: number; lastInsertRowid: number };
  tx<R>(fn: () => R): R;                       // BEGIN IMMEDIATE … COMMIT / ROLLBACK；嵌套时用 SAVEPOINT
}

export interface SettingsStore {
  get(): T.RuntimeSettings;
  patch(p: T.DeepPartial<T.RuntimeSettings>, by: number): T.RuntimeSettings;   // zod 校验；写 audit_log
  onChange(cb: (s: T.RuntimeSettings) => void): () => void;
}

export interface BlobStore {                   // $dataDir/blobs/<h0h1>/<h2h3>/<sha256hex>，只写一次，文件权限 0440
  put(bytes: Uint8Array, opts?: { mime?: string; durable?: boolean }): Promise<{ hash: string; size: number }>;
  // durable=true 时 upsert blobs 表（二进制文件、附件）；false 时只写文件（编译用的文本快照），已存在则 utimes 刷新 mtime
  has(hash: string): boolean;
  path(hash: string): string;
  read(hash: string): Promise<Buffer>;
  gc(isReferenced: (hash: string) => boolean, minAgeMs: number): Promise<{ removed: number; bytes: number }>;
}

export interface AccessService {
  projectRole(userId: number, projectId: number): T.ProjectRole | null;
  requireProject(userId: number, projectId: number, action: T.ProjectAction): T.ProjectRole; // 无角色 → 404；角色不够 → 403
  channelAccess(userId: number, channelId: number): { canRead: boolean; isMember: boolean; role: T.ChannelRole | null };
  requireChannel(userId: number, channelId: number, action: T.ChannelAction,
                 ctx?: { ownTopic?: boolean }): void;   // WP0 addition: ctx.ownTopic decides the 'own' cell of topic.manage
  topicAccess(userId: number, topicId: number): { canRead: boolean; canPost: boolean };   // 论文话题另有项目角色这条路（§4.3）
  usersForProject(projectId: number): number[];          // 事件扇出用（显式成员 ∪ 频道派生 ∪ 站点管理员），带缓存
  usersForChannel(channelId: number): number[] | 'all';  // 公开频道 = 'all'（EventHub 解析时排除 guest，§4.3）
  invalidate(scope: { projectId?: number; channelId?: number; userId?: number }): void;
}

export type Audience =
  | { kind: 'users'; userIds: number[] }
  | { kind: 'project'; projectId: number }
  | { kind: 'channel'; channelId: number }               // WP0 change: 频道受众（不含项目受众）。话题里的消息一律用 { kind: 'topic', topicId }
  | { kind: 'projectAndChannel'; projectId: number }       // presence 汇总：项目受众 ∪ 项目所在频道受众，按接收者裁剪（§5.7）
  | { kind: 'topic'; topicId: number }                     // WP0 addition: 话题所在频道的受众；论文话题再并上项目受众（§4.3、§5.6）
  | { kind: 'all' };                                       // 全部未禁用的非 guest 用户
export interface PublishOptions {
  /** 按接收者裁剪：返回 null = 不发给他；返回改写后的事件 = 发改写版。回放缓冲存原事件，补发时同样逐人执行（§5.6） */
  redact?: (userId: number) => T.ServerEvent | null;
}
export interface EventHub {
  readonly epoch: number;                                // 进程启动时刻（ms）：SSE hello 与 GET /api/auth/me 带同一个值（§5.6）
  publish(ev: T.ServerEvent, audience: Audience, opts?: PublishOptions): void;
  closeSession(sessionId: number): void;
  connectedUserIds(): number[];                          // user.presence 用（§5.6）
  /** WP0 addition: online=true when a user's first SSE connection opens; online=false when the last one has been
   *  closed for 30 s with no new connection (§5.6 user.presence). WP1 publishes the event and writes last_seen_at. */
  onPresence(cb: (userId: number, online: boolean) => void): () => void;
}

export interface Sessions {                              // WP0：中间件、WS 鉴权、测试夹具都要用
  create(userId: number, meta: { userAgent: string | null; ip: string | null }): { token: string; sessionId: number };
  lookup(token: string): SessionInfo | null;             // sha256(token) 查表；内存 LRU 60 s / 500 条（键 = token 哈希，另维护 userId → Set<哈希>）；顺带滑动续期
  destroy(sessionId: number): void;                      // 同步删 LRU 条目；同时调用 events.closeSession 和 collab.disconnectSession
  destroyAllForUser(userId: number, exceptSessionId?: number): void;   // 同步删该用户全部 LRU 条目（禁用、改密、重置密码都走这里）
  /** WP0 addition: forget the user's cached SessionInfo (display name, colour, site role changed) without ending sessions. */
  refresh(userId: number): void;
}
export interface SessionInfo { sessionId: number; userId: number; user: T.UserSummary }

export interface NewMessageRow {
  container: T.MessageContainer; authorId: number | null; kind: T.MessageKind; body: string;
  anchor?: T.TextAnchor; system?: T.SystemEvent; systemKey?: string; replyToId?: number;
  clientNonce?: string; mentions?: number[]; attachmentIds?: number[];
  promotedThreadId?: number;                             // 从批注提升来的 quote 消息（§3.4）
}
export interface PageQuery { before?: number; after?: number; around?: number; limit: number }
// around = 目标消息 + 它之前的 floor(limit/2) 条 + 之后的其余条数
export type MessagePage = { messages: T.Message[]; hasMoreBefore: boolean; hasMoreAfter: boolean };
export interface MessageRepo {                           // 只管 SQL：不含权限、裁剪和事件（由调用方负责）
  insert(m: NewMessageRow): T.Message;                   // 同一事务里维护 topics/threads 计数、messages.channel_id 冗余列，绑定附件；nonce 重复时返回已有那条
  get(id: number): T.Message | null;
  bySystemKey(key: string): T.Message | null;
  listByTopic(topicId: number, q: PageQuery): MessagePage;
  listByChannel(channelId: number, q: PageQuery): MessagePage;   // "全部消息"时间线：走 messages_channel 索引
  listQuotes(projectId: number, fileId?: number): T.Message[];   // kind='quote' 且锚点指向该项目（表达式索引）
  listByThread(threadId: number): T.Message[];
  update(id: number, patch: { body?: string; system?: T.SystemEvent; deletedAt?: number; editedAt?: number;
                              anchorState?: T.AnchorState; anchor?: T.TextAnchor }): T.Message;
  moveToThread(id: number, threadId: number): T.Message; // topic_id、channel_id → NULL，thread_id → threadId
  retargetTopic(topicId: number, channelId: number): void;       // 话题换频道：UPDATE messages SET channel_id=? WHERE topic_id=?
  toggleReaction(id: number, userId: number, emoji: string): T.Message;
}
/** 读者没有该项目 project.read 时，序列化前裁剪。实现在 `access/redact.ts`（WP0），HTTP 响应（#37、#46、#47、#89、#93、#98）和 SSE 都用它：
 *  quote 消息的 anchor 置 quotedText=''、pathHint=''、section=null、lineHint=0、redacted=true；promotedThread=null；
 *  compile_failed 系统事件去掉 firstError。签名：
 *  redactMessage(m: T.Message, canReadProject: (projectId: number) => boolean): T.Message */
// WP0 addition: redactMessage also clears compile_failed.mainPath, comments_digest.sections and the names in
// history_restored.paths (same kind of paper content, in system lines of the paper topic).

/** WP0.5 addition: one ping's measurements as the client reported them (@labtex/shared netq.ts). */
export interface NetSample { rtt: number | null; dlKbps: number | null }
/** WP0.5 addition: connection-quality samples per user, in memory (nothing survives a restart). */
export interface NetStatsService {
  /** WP3 calls this for every NetPing on a presence document (Hocuspocus onStateless), with `at` = Date.now().
   *  Invalid numbers count as null; a sample with neither value is ignored. */
  record(userId: number, sample: NetSample, at: number): void;
  /** Per-user aggregate of the samples in (now − windowMs, now]; windowMs is capped at 7 days. */
  stats(windowMs: number, now: number): T.NetStatsResponse;
}

// ---------- 业务模块 ----------
export interface AuthService {                           // WP1
  bootstrapIfEmpty(): string | null;                     // 用户表为空时生成管理员邀请 URL 并返回
  /** phase two（§7.6）：个人访问令牌是谁的。不存在、已吊销、用户已禁用 → null；同一 IP 一分钟内猜错 10 次后抛 rate_limited。
   *  顺带更新 last_used_at（每个令牌每分钟最多写一次） */
  verifyAccessToken(secret: string, ip: string | null): TokenInfo | null;
}
export interface TokenInfo { tokenId: number; userId: number; user: T.UserSummary; scopes: T.TokenScope[] }   // phase two

export interface ChannelService {                        // WP2
  addMember(channelId: number, userId: number, role: T.ChannelRole, by: number): void;  // 只升不降
  generalTopicId(channelId: number): number;              // 每个频道恰好一个 kind='general' 的话题（建频道时同一事务里建）
  ensureProjectTopic(projectId: number, channelId: number, title: string, by: number): number; // 返回 topicId（kind='paper'）
  renameProjectTopic(projectId: number, title: string): void;
  /** 论文换频道（WP3 的 PATCH channelId 在同一事务里调用）：UPDATE topics.channel_id、messages.retargetTopic，
   *  两个频道各发一条 topic_moved，发 topic.upsert 和两条 channel.upsert */
  moveProjectTopic(projectId: number, toChannelId: number, by: number): void;
  postSystem(topicId: number, ev: T.SystemEvent, systemKey?: string): T.Message;        // 发 message.created
  upsertSystem(systemKey: string, topicId: number, ev: T.SystemEvent): T.Message;       // 有则原位更新（发 message.updated），无则新建
  publishMessageUpdated(messageId: number): void;         // 重新序列化（含 promotedThread、anchorState）并按读者裁剪后发 message.updated；WP8 用
  publishMessageCreated(messageId: number): void;         // 别的模块经 MessageRepo 插入的话题消息（WP8 的 promote）：按读者裁剪发 message.created，再发 topic.upsert；不发 mention
}

export interface ProjectService {                        // WP3
  get(projectId: number): T.ProjectRow | null;
  addMember(projectId: number, userId: number, role: Exclude<T.ProjectRole, 'owner'>, by: number): void; // 检查 maxCollaboratorsPerProject（只计显式成员）；只升不降
  topicIdOf(projectId: number): number | null;
  pathOf(fileId: number): { projectId: number; path: string; kind: T.FileKind } | null;
}

export interface SnapshotFile {
  fileId: number; path: string; kind: 'text' | 'binary';
  hash: string;           // sha256 hex（文本按 UTF-8 字节）
  size: number;
  text?: string;          // kind=text
}
export interface ProjectSnapshot { projectId: number; takenAt: number; mainPath: string | null; files: SnapshotFile[] }  // 不含 folder
export type ChangeOrigin = { userId: number | null; reason: 'edit' | 'restore' | 'upload' | 'import' | 'tree' | 'push' | 'agent' };  // phase two: push、agent
export interface DocService {                            // WP3
  getText(fileId: number): string;                       // 已加载的 Y.Doc 优先；否则 doc_state.text（有未合并的 doc_updates 时先重放）
  getProjectSnapshot(projectId: number): ProjectSnapshot; // 同步执行：同一个 tick 内取完，保证各文件一致
  ensureBlobs(s: ProjectSnapshot): Promise<void>;         // 把文本写成非持久 blob（BlobStore.put durable=false）
  readBytes(f: SnapshotFile): Promise<Buffer>;
  replaceText(fileId: number, text: string, origin: ChangeOrigin): Promise<{ changed: boolean }>; // 逐行 diff（Myers；超界时用唯一行锚点），每段改动单独删+插，未改动的行保留原 item
  /** phase two：只在当前全文仍等于 `expected` 时替换（检查和写入在同一个事务里）；否则什么都不改，返回 stale。
   *  git push 与 MCP 先读、再算、再写，中间有人打字时用它重算，不会把别人刚打的字覆盖掉 */
  replaceTextIf(fileId: number, expected: string, text: string, origin: ChangeOrigin): Promise<{ changed: boolean; stale: boolean }>;
  writeFile(projectId: number, path: string,
            content: { kind: 'text'; text: string } | { kind: 'binary'; bytes: Uint8Array; mime: string | null },
            origin: ChangeOrigin): Promise<T.FileEntry>;  // 不存在就创建
  deleteFile(fileId: number, origin: ChangeOrigin): Promise<number[]>;   // 返回被删的 id（文件夹含子树）
  moveFile(fileId: number, newPath: string, origin: ChangeOrigin): T.FileEntry[];  // phase two：改名或移动（文件夹连同子树），返回路径变了的条目
  onProjectChanged(cb: (ev: { projectId: number; fileId: number | null; userId: number | null; kind: 'edit' | 'tree'; chars: number;
                              reason: ChangeOrigin['reason'] /* phase two；编辑器里的输入是 'edit' */ }) => void): () => void;
  onDocStored(cb: (ev: { projectId: number; fileId: number; doc: Y.Doc; text: string }) => void): () => void;  // 批注游离检测用
}
export interface PresenceService {                       // WP3
  get(projectId: number): T.PresenceUser[];
  /** §5.7 唯一的过滤与裁剪（SSE 的 presence.project 与 GET /api/live 共用）：有项目角色 → 全部 users；没有角色但能读频道 → users = null；
   *  否则、论文已删除或没有论文话题 → null */
  forViewer(viewerId: number, projectId: number): T.ProjectPresence | null;
  activeProjectIds(): number[];
  pdfViewerCount(projectId: number): number;
  onChanged(cb: (projectId: number, pdfViewers: { before: number; after: number }) => void): () => void;
}
export interface CollabAdmin {                           // WP3
  disconnectUser(projectId: number | null, userId: number): void;  // 角色变化后客户端重连，拿到新的 readOnly
  disconnectSession(sessionId: number): void;
  closeFile(fileId: number): void;                       // 文件删除时
  shutdown(): Promise<void>;                             // flush 所有挂起的 onStoreDocument
}

export interface CompileService {                        // WP4
  // manual 默认 mode='chain'（先 fast 再 full，§6.4）；auto 的 mode 由 project.fast_pass 决定；userId 是请求人，auto 时是最近一次改动的人
  request(r: { projectId: number; userId: number | null; trigger: 'manual' | 'auto'; mode?: T.CompileMode; force?: boolean }): T.CompileAccepted;
  stop(projectId: number, userId: number): void;
  status(projectId: number): { build: T.BuildView | null; job: T.CompileJobView | null; state: T.CompileStateView };
  queueView(): Promise<T.CompileQueueView>;
  clearCache(projectId: number): Promise<void>;          // worker 删热目录（格式候选跨项目共享，不删）；compiles 行保留
  artifactPath(projectId: number, buildId: string, name: T.ArtifactName): string | null;
  synctexCode(projectId: number, buildId: string, q: { fileId: number; line: number; column?: number }): Promise<T.PdfPosition[]>;
  synctexPdf(projectId: number, buildId: string, q: { page: number; h: number; v: number }): Promise<T.CodeLocation | null>;
  purge(projectId: number): Promise<void>;               // 项目物理删除时：删 builds 目录、通知 worker
  shutdown(): Promise<void>;                             // 不再接新作业，取消运行中的作业
}

export interface WorkerPort {                            // WP4 提供两个实现：worker-client.ts（HTTP → Rust）与 fake-worker.ts（进程内）
  health(): Promise<W.WorkerHealth>;
  run(req: W.JobRequest, signal: AbortSignal): Promise<W.JobResult>;      // abort → POST /v1/jobs/:jobId/cancel
  format(req: W.FormatRequest, signal: AbortSignal): Promise<W.FormatResult>;
  dropProject(projectId: number): Promise<void>;
}

export interface HistoryService {                        // WP6
  snapshot(projectId: number, trigger: T.SnapshotTrigger, opts?: { label?: string; by?: number }): Promise<T.CommitView | null>;
  /** 建引用消息或批注时调用：history_state.dirty_since 非空就先打一个 'anchor' 快照；返回此后的 head sha（项目还没有快照时为 null） */
  ensureSnapshot(projectId: number): Promise<string | null>;
  purge(projectId: number): Promise<void>;
  shutdown(): Promise<void>;                             // 给所有脏项目做 shutdown 快照（总预算 20 s）
}

export interface CommentService {                        // WP8
  createFromMessage(messageId: number, by: number): T.CommentThread;   // WP2 的 "转为批注" 端点调用
  // phase two（MCP，§7.7）：#64、#66、#67 背后的同一份实现；调用方先查好 comment.read / comment.write
  list(userId: number, projectId: number, q: { status?: 'open' | 'resolved' | 'all'; fileId?: number }): T.CommentThread[];
  reply(userId: number, threadId: number, req: { body: string; clientNonce: string }): { message: T.Message; ignoredMentions: number[] };
  patch(userId: number, role: T.ProjectRole, threadId: number, req: { resolved?: boolean; anchor?: T.AnchorInput }): T.CommentThread;
}
