// Domain types shared by core and web.
// Frozen contract: copied verbatim from docs/ARCHITECTURE.md §4.7. Do not edit; propose changes in
// docs/contract-changes.md instead.

import type { DEFAULT_RUNTIME_SETTINGS } from './settings.ts';

export type SiteRole = 'admin' | 'member' | 'guest';
export type ProjectRole = 'viewer' | 'commenter' | 'editor' | 'owner';
export type ChannelRole = 'admin' | 'member';
export type ChannelVisibility = 'public' | 'private';
export type NotifyLevel = 'all' | 'mentions' | 'none';
export type InviteKind = 'site' | 'channel' | 'project';
export type Compiler = 'pdflatex' | 'xelatex' | 'lualatex';
export type ShellEscape = 'off' | 'restricted' | 'full';
export type FileKind = 'text' | 'binary' | 'folder';
export type ProjectTemplate = 'blank' | 'article' | 'article-zh';   // article-zh = \documentclass{article} + 单独一行 \usepackage[UTF8]{ctex}，compiler = xelatex（§6.11）
export type ChannelProjectRole = 'none' | 'viewer' | 'commenter' | 'editor';
export type ColorIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;              // DESIGN §3.4 的 8 个用户色号
export type TopicKind = 'general' | 'paper' | 'discussion';
export type AnchorState = 'ok' | 'modified' | 'detached';
export type SectionRef = { number: string | null /* '3.2'；无编号的节为 null */; title: string };

export interface UserSummary { id: number; username: string; displayName: string; colorIndex: ColorIndex; siteRole: SiteRole; disabled: boolean;
  online: boolean; lastSeenAt: number | null }                       // online 由 SSE 连接数决定（§5.6 user.presence）
export interface Me extends UserSummary { email: string | null; editorPrefs: EditorPrefs; mustChangePassword: boolean }
export interface EditorPrefs {                          // 默认值和界面见 DESIGN §2.9 个人设置
  fontSize: 12 | 13 | 14 | 16 | 18 | 20;              // 默认 14（DESIGN §2.4）
  lineHeight: 'compact' | 'normal' | 'wide';          // 1.33 / 1.6 / 2，默认 normal
  keymap: 'default' | 'emacs';
  spellLang: 'en' | 'off';
  theme: 'system' | 'light' | 'dark';                 // 默认 system；写到 <html data-theme>
  editorTheme: 'follow' | 'light';                    // 默认 follow；light = 编辑器始终用亮色
  motion: 'system' | 'reduce' | 'full';               // 默认 system；写到 <html data-motion>
  showRecentEdits: boolean;                           // 默认 true：显示别人最近插入的淡色底
  autoCompileTrigger: boolean;                        // 默认 true；false = 本人开着 PDF 也不上报 pdfOpen，不触发自动编译
  sendOnEnter: boolean;                               // 默认 true（Enter 发送、Shift+Enter 换行）
}
export interface SessionView { id: number; current: boolean; userAgent: string | null; ip: string | null; createdAt: number; lastUsedAt: number }
export type TokenScope = 'git:read' | 'git:write' | 'mcp';           // 个人访问令牌的权限（§7.6、§7.7）；git:write 含 git:read
export interface AccessTokenView { id: number; name: string; scopes: TokenScope[]; createdAt: number; lastUsedAt: number | null }
export interface AdminUserView extends UserSummary { email: string | null; createdAt: number; lastSeenAt: number | null; projectCount: number }
export interface AuditEntry { id: number; userId: number | null; action: string; target: string | null; data: unknown; at: number }

export interface Channel { id: number; slug: string; name: string; description: string; visibility: ChannelVisibility; position: number;
  archived: boolean; myRole: ChannelRole | null; notify: NotifyLevel | null; unread: number; mentions: number; liveProjectIds: number[];
  generalTopicId: number; lastMessageAt: number | null; memberCount: number;
  recentTopics: Array<{ id: number; title: string; unread: number }> /* 最近活跃的 ≤ 3 个，频道条目第二行用 */ }
export interface ChannelMember { userId: number; role: ChannelRole; joinedAt: number }
export interface Topic { id: number; channelId: number; kind: TopicKind; title: string; projectId: number | null; pinned: boolean;
  closed: boolean; resolved: boolean; pinnedMessageId: number | null; participantCount: number /* 发过言的人数 */;
  createdBy: number | null; createdAt: number; lastMessageAt: number | null;
  lastMessage: { authorId: number | null; preview: string /* ≤ 120 字符，Markdown 去格式 */ } | null;
  messageCount: number; unread: number; compileStatus: 'ok' | 'errors' | 'failed' | null /* 论文话题：最近一次 full 构建结果 */ }

export type MessageKind = 'text' | 'quote' | 'system';
export type MessageContainer = { kind: 'topic'; topicId: number } | { kind: 'thread'; threadId: number; projectId: number };
export interface Message { id: number; container: MessageContainer; authorId: number | null; kind: MessageKind;
  body: string; anchor: TextAnchor | null; anchorState: AnchorState | null; system: SystemEvent | null; replyToId: number | null;
  reactions: { emoji: string; userIds: number[] }[]; mentions: number[]; attachments: Attachment[];
  promotedThreadId: number | null;                                   // 从批注提升来的 quote 消息
  promotedThread: { replyCount: number; participantIds: number[]; resolved: boolean;
                   preview: string /* 线程第一条批注的正文，去掉 Markdown 格式，≤ 64 字符（DESIGN §4.6.1 "来自批注"行） */ } | null;   // 服务端顺带填；读者无 project.read 时为 null
  createdAt: number; editedAt: number | null; deleted: boolean; clientNonce: string | null }
export interface Attachment { id: number; filename: string; mime: string; size: number; width: number | null; height: number | null; url: string }
export interface TextAnchor {
  projectId: number; fileId: number | null; pathHint: string; lineHint: number; lineEnd: number;
  from: string; to: string;                // base64(Y.encodeRelativePosition)：from 的 assoc = 0，to 的 assoc = -1
  quotedText: string;                      // ≤ 4000 字符，超长截断并加 '…'
  section: SectionRef | null;              // 引用时光标所在的 outline 节
  sha: string | null;                      // 引用时 history.ensureSnapshot 的结果：一定包含被引用的文字（"查看当时版本"）
  redacted?: true;                         // 读者没有 project.read：quotedText/pathHint 为空、section 为 null、lineHint 为 0
}
export type AnchorInput = Omit<TextAnchor, 'projectId' | 'sha' | 'redacted'> & { fileId: number };
export interface PostMessage { body: string; clientNonce: string; replyToId?: number; quote?: AnchorInput & { projectId: number }; attachmentIds?: number[] /* ≤ 10 */ }
// 系统事件。注释里是发出它的 WP；前端渲染规格见 DESIGN §4.8（chip 或生命周期卡片）
export type SystemEvent =
  | { type: 'project_created'; projectId: number; by: number; template: ProjectTemplate | 'import' }                 // WP3，卡片
  | { type: 'member_joined'; userId: number; projectId: number | null; role: string; via: 'invite' | 'added' | 'self' } // WP1/WP2/WP3，chip
  | { type: 'topic_renamed'; from: string; to: string; by: number }                                                   // WP2，chip
  | { type: 'topic_moved'; topicId: number; fromChannelId: number; toChannelId: number; by: number }                  // WP2（论文换频道时由 moveProjectTopic 发），两边各一条，chip
  | { type: 'topic_state'; state: 'closed' | 'reopened' | 'resolved' | 'unresolved'; by: number }                      // WP2，chip
  | { type: 'project_renamed'; projectId: number; from: string; to: string; by: number }                              // WP3，chip
  | { type: 'project_archived'; projectId: number; archived: boolean; by: number }                                    // WP3，chip
  | { type: 'comments_digest'; projectId: number; userId: number; action: 'added' | 'resolved'; count: number;
      sections: string[]; threadIds: number[]; rev: number }                                                          // WP8，chip；见下
  | { type: 'moved_to_comment'; threadId: number; projectId: number; messageId: number; by: number }                  // WP2，chip
  | { type: 'version_labeled'; projectId: number; sha: string; label: string; by: number }                           // WP6，卡片
  | { type: 'history_restored'; projectId: number; sha: string; paths: string[] | null; by: number }                 // WP6，chip
  | { type: 'compile_failed'; projectId: number; state: 'failing' | 'recovered'; since: number; until: number | null;
      buildId: string; mainPath: string; compiler: Compiler;
      firstError: { path: string | null; fileId: number | null; line: number | null; message: string } | null;
      errors: number; lastEditorId: number | null; recoveredBy: number | null; rev: number };                        // WP4，§6.13，按失败期原位更新
// comments_digest：批注默认不进时间线（DESIGN §1.2），论文话题里只出现汇总行。
// systemKey = 'comments_digest:<action>:<projectId>:<userId>:<floor(now / 300000)>'，同一个人 5 分钟内的批注用 upsertSystem 原位合并（count、sections、threadIds 累加，rev + 1）。
// 没有 comment_promoted：提升到频道生成的是普通 quote 消息（§3.4）。
export interface SearchHit { message: Message; channelId: number; topicId: number; topicTitle: string; snippet: string /* 服务端转义后带 <mark> 的 HTML */ }

export interface CommentThread { id: number; projectId: number; fileId: number | null; from: string; to: string;
  quotedText: string; lineHint: number; pathHint: string; detachedAt: number | null; snapshotSha: string | null;
  createdBy: number; createdAt: number; resolvedAt: number | null; resolvedBy: number | null;
  promotedMessageId: number | null; originMessageId: number | null; messages: Message[] }
export interface CreateThread { fileId: number; from: string; to: string; quotedText: string; lineHint: number; body: string; clientNonce: string }

export interface ProjectSummary { id: number; name: string; channelId: number; topicId: number; myRole: ProjectRole;
  ownerId: number; createdAt: number; lastActivityAt: number; archived: boolean; deletedAt: number | null }
export interface ProjectSettings { compiler: Compiler; mainFileId: number | null; shellEscape: ShellEscape; autoCompile: boolean;
  formatCache: boolean; fastPass: boolean; memoize: boolean; includeOnly: string[] | null; includeOnlyBy: number | null;
  compileTimeoutMs: number | null; spellLang: 'en' | 'off'; channelRole: ChannelProjectRole }
export interface ProjectDetail extends ProjectSummary { settings: ProjectSettings; files: FileEntry[]; members: ProjectMember[] }
export type PatchProject = Partial<Omit<ProjectSettings, 'includeOnlyBy'>> & { name?: string; channelId?: number; archived?: boolean };
export interface ChannelProjectRow { project: ProjectSummary | { id: number; name: string; restricted: true };
  channelRole: ChannelProjectRole;           // 频道成员对这篇的默认权限（加入频道确认框用）
  lastBuild: { outcome: 'ok' | 'errors' | 'failed'; finishedAt: number } | null; lastEditorId: number | null; lastActivityAt: number }
export interface ProjectMember { userId: number; role: ProjectRole; source: 'explicit' | 'channel' }
export interface FileEntry { id: number; path: string; kind: FileKind; size: number; contentHash: string | null; updatedAt: number }

export interface CreateInvite { kind: InviteKind; targetId?: number; role: string; expiresInHours: number; maxUses: number | null; note?: string }
export interface InviteView { id: number; kind: InviteKind; targetId: number | null; targetName: string | null; role: string;
  expiresAt: number; maxUses: number | null; useCount: number; createdBy: number; createdAt: number; revoked: boolean; note: string | null }
export interface InviteLookup { valid: boolean; reason?: 'expired' | 'revoked' | 'used_up' | 'unknown'; kind: InviteKind;
  targetName: string | null;                 // 论文名或频道名；站点邀请为 null。邀请无效时只给 inviterName，其余为 null（不泄露更多信息）
  channelName: string | null;                // 项目邀请：项目所在频道
  memberCount: number | null;                // 目标的成员数（项目只计显式成员）
  role: string; inviterId: number; inviterName: string; expiresAt: number;
  maxUses: number | null; useCount: number;  // "还能用 3 次" = maxUses − useCount
  loggedIn: boolean; myCurrentRole: string | null;    // 已登录且已是目标成员时为当前角色（"你已经是这篇论文的编辑者"）
  targetId: number | null;                   // 项目或频道 id（[打开论文] / [打开频道]）；站点邀请与无效邀请为 null
  suggestedColorIndex: ColorIndex | null }   // 注册时预选的色号：组里用的人最少的那个（与注册的缺省规则同一个 pickColorIndex）；无效邀请为 null

export interface ProjectRow { id: number; name: string; channelId: number; channelRole: ChannelProjectRole;
  mainFileId: number | null; compiler: Compiler; shellEscape: ShellEscape; autoCompile: boolean; formatCache: boolean; fastPass: boolean;
  memoize: boolean; includeOnly: string[] | null; includeOnlyBy: number | null; compileTimeoutMs: number | null; spellLang: 'en' | 'off';
  createdBy: number; createdAt: number; archivedAt: number | null; deletedAt: number | null }

export type SnapshotTrigger = 'idle' | 'interval' | 'manual' | 'pre-restore' | 'restore' | 'import' | 'shutdown' | 'anchor'
  | 'pull' | 'push';                                               // pull：git fetch 前存下网页上的改动；push：git push 进来的提交（§7.6）
export interface CommitView { sha: string; parentSha: string | null; authorId: number | null; coauthorIds: number[]; trigger: SnapshotTrigger;
  label: string | null; message: string; filesChanged: number; additions: number; deletions: number; createdAt: number;
  sections: string[] /* 改动涉及的节，如 '3.2 Setup'（§7.4） */;
  viaAgent: boolean /* phase two：包含 AI 助手经 MCP 写的改动（§7.7） */ }
export interface FileDiff { path: string; oldPath: string | null; status: 'A' | 'M' | 'D' | 'R'; binary: boolean; tooLarge: boolean;
  oldSize: number | null; newSize: number | null; hunks: DiffHunk[] }
export interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: Array<{ t: ' ' | '+' | '-'; s: string }> }
export interface TreeEntry { path: string; kind: 'text' | 'binary'; size: number }

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };
export type RuntimeSettings = typeof DEFAULT_RUNTIME_SETTINGS;   // 定义见 §10.5（shared/settings.ts）
export interface PublicSettings {                                 // 所有已登录用户可见的子集
  site: RuntimeSettings['site'];
  limits: Pick<RuntimeSettings['limits'], 'maxUploadMb' | 'maxTextFileMb' | 'maxProjectMb' | 'maxImportFiles' | 'maxCollaboratorsPerProject'
    | 'editorsCanInvite' | 'membersCanCreateChannels' | 'inviteMaxHours'>;
  editor: RuntimeSettings['editor'];                               // recentEditWindowMin、activeThresholdMs
  compile: Pick<RuntimeSettings['compile'], 'autoIdleMs' | 'fastTimeoutMs' | 'fullTimeoutMs' | 'allowFullShellEscape' | 'maxProjectTimeoutMs'
    | 'allowedCompilers' | 'defaultCompiler' | 'memoize'>;
  engineImpl: string | null;                                       // worker 上报，如 'texlive-2026'；worker 不在线时为 null
}
export interface BootInfo { workerUrl: string; worker: import('./worker-protocol.ts').WorkerHealth | null; dataDir: string;
  nodeVersion: string; sqliteVersion: string; gitVersion: string; version: string }
export type ProjectAction = 'project.read' | 'collab.connect' | 'compile.run' | 'compile.stop' | 'comment.read' | 'comment.write'
  | 'comment.moderate' | 'file.write' | 'settings.compile' | 'history.write' | 'invite.create' | 'members.manage' | 'project.admin' | 'shell.full';
export type ChannelAction = 'channel.read' | 'channel.join' | 'message.post' | 'message.editOwn' | 'message.deleteOwn'
  | 'message.moderate' | 'topic.manage' | 'channel.manage';

// presence（§5.7）、编译（§6.2）类型也从 index.ts 导出

// WP0 addition (not in §4.7): api.ts refers to T.ProjectPresence, which §5.6 defines in events.ts.
// Re-exported here so the verbatim api.ts resolves; see docs/wp/WP0-shared.md.
export type { ProjectPresence, PresenceUser } from './events.ts';
