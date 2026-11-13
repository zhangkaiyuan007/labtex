// Route type table: every JSON endpoint of §4.4 with its request and response shapes.
// Frozen contract: copied verbatim from docs/ARCHITECTURE.md §4.6. Do not edit; propose changes in
// docs/contract-changes.md instead. Request-body validators live in schemas.ts.
// WP0.5 addition (docs/contract-changes.md "WP0.5 · 连接质量"): 'GET /api/admin/net'.
// Phase-two addition (ARCH §7.6, §7.7): the personal access tokens, 'GET|POST /api/me/tokens' and 'DELETE /api/me/tokens/:tokenId'.

import type * as T from './types.ts';
import type * as C from './compile.ts';
import type * as N from './netq.ts';

type E<Req, Res> = { req: Req; res: Res };
type Empty = Record<string, never>;
type Ok = { ok: true };

export interface Api {
  // ---------- auth / me ----------
  'POST /api/auth/login':                     E<{ username: string; password: string }, { user: T.Me }>;
  'POST /api/auth/logout':                    E<Empty, Ok>;
  'GET /api/auth/me':                         E<Empty, { user: T.Me; settings: T.PublicSettings; epoch: number }>;
  'POST /api/auth/register':                  E<{ inviteToken: string; username: string; displayName: string; password: string /* ≥ 10 字符 */; colorIndex?: T.ColorIndex }, { user: T.Me; redirect: string }>;
  'PATCH /api/me':                            E<{ displayName?: string; email?: string | null; colorIndex?: T.ColorIndex; editorPrefs?: Partial<T.EditorPrefs> }, { user: T.Me }>;
  'POST /api/me/password':                    E<{ oldPassword: string; newPassword: string }, Ok>;
  'GET /api/me/sessions':                     E<Empty, { sessions: T.SessionView[] }>;
  'DELETE /api/me/sessions/:sessionId':       E<Empty, Ok>;
  'GET /api/me/dictionary':                   E<Empty, { words: string[] }>;
  'PUT /api/me/dictionary/:word':             E<Empty, Ok>;
  'DELETE /api/me/dictionary/:word':          E<Empty, Ok>;
  'GET /api/me/tokens':                       E<Empty, { tokens: T.AccessTokenView[] }>;
  'POST /api/me/tokens':                      E<{ name: string; scopes: T.TokenScope[] }, { token: T.AccessTokenView; secret: string /* 只在这一次响应里出现 */ }>;
  'DELETE /api/me/tokens/:tokenId':           E<Empty, Ok>;
  'GET /api/users':                           E<Empty, { users: T.UserSummary[] }>;
  'GET /api/public/info':                     E<Empty, { groupName: string; version: string }>;

  // ---------- invites ----------
  'POST /api/invites':                        E<T.CreateInvite, { invite: T.InviteView; url: string }>;
  'GET /api/invites':                         E<{ kind: T.InviteKind; targetId?: number }, { invites: T.InviteView[] }>;
  'DELETE /api/invites/:inviteId':            E<Empty, Ok>;
  'GET /api/invites/lookup/:token':           E<Empty, T.InviteLookup>;
  'POST /api/invites/accept/:token':          E<Empty, { redirect: string }>;

  // ---------- admin ----------
  'GET /api/admin/settings':                  E<Empty, { settings: T.RuntimeSettings; boot: T.BootInfo }>;
  'PATCH /api/admin/settings':                E<T.DeepPartial<T.RuntimeSettings>, { settings: T.RuntimeSettings }>;
  'GET /api/admin/users':                     E<Empty, { users: T.AdminUserView[] }>;
  'PATCH /api/admin/users/:userId':           E<{ siteRole?: T.SiteRole; disabled?: boolean }, { user: T.AdminUserView }>;
  'POST /api/admin/users/:userId/reset-password': E<Empty, { tempPassword: string }>;
  'GET /api/admin/audit':                     E<{ before?: number; limit?: number }, { entries: T.AuditEntry[] }>;
  'GET /api/admin/compile':                   E<Empty, C.CompileQueueView>;
  'GET /api/admin/net':                       E<{ windowMs?: number }, N.NetStatsResponse>;   // WP0.5 addition: per-user RTT p50/p95

  // ---------- channels / topics / messages ----------
  'GET /api/channels':                        E<Empty, { channels: T.Channel[] }>;
  'POST /api/channels':                       E<{ name: string; slug: string; description?: string; visibility: T.ChannelVisibility }, { channel: T.Channel }>;
  'PATCH /api/channels/:channelId':           E<{ name?: string; description?: string; visibility?: T.ChannelVisibility; position?: number; archived?: boolean }, { channel: T.Channel }>;
  'POST /api/channels/:channelId/join':       E<Empty, { channel: T.Channel }>;
  'POST /api/channels/:channelId/leave':      E<Empty, Ok>;
  'GET /api/channels/:channelId/members':     E<Empty, { members: T.ChannelMember[] }>;
  'PUT /api/channels/:channelId/members/:userId':    E<{ role: T.ChannelRole }, { member: T.ChannelMember }>;
  'DELETE /api/channels/:channelId/members/:userId': E<Empty, Ok>;
  'PATCH /api/channels/:channelId/notify':    E<{ notify: T.NotifyLevel }, Ok>;
  'GET /api/channels/:channelId/topics':      E<{ includeClosed?: '1' }, { topics: T.Topic[] }>;
  'POST /api/channels/:channelId/topics':     E<{ title: string; firstMessage?: T.PostMessage }, { topic: T.Topic }>;
  'PATCH /api/topics/:topicId':               E<{ title?: string; pinned?: boolean; closed?: boolean; resolved?: boolean }, { topic: T.Topic }>;
  'POST /api/topics/:topicId/move':           E<{ channelId: number }, { topic: T.Topic }>;
  'PUT /api/topics/:topicId/pin':             E<{ messageId: number | null }, { topic: T.Topic }>;
  'POST /api/topics/:topicId/typing':         E<Empty, Ok>;
  'GET /api/topics/recent':                   E<{ limit?: number /* ≤ 100，默认 50 */; before?: number /* lastMessageAt */; q?: string },
                                                { topics: Array<T.Topic & { participantIds: number[] /* 近 30 天发言者，≤ 10 */; participated: boolean }> }>;
  'GET /api/channels/:channelId/messages':    E<{ before?: number; after?: number; around?: number; limit?: number /* 1..100，默认 50 */ },
                                                { messages: T.Message[]; hasMoreBefore: boolean; hasMoreAfter: boolean }>;
  'GET /api/channels/:channelId/projects':    E<Empty, { projects: T.ChannelProjectRow[] }>;
  'GET /api/channels/:channelId/attachments': E<{ before?: number; limit?: number /* ≤ 100 */ }, { items: Array<{ attachment: T.Attachment; messageId: number; topicId: number; authorId: number | null; createdAt: number }> }>;
  'GET /api/messages/:messageId':             E<Empty, { message: T.Message; channelId: number | null; topicId: number | null; threadId: number | null }>;
  'GET /api/topics/:topicId/messages':        E<{ before?: number; after?: number; around?: number; limit?: number /* 1..100，默认 50 */ },
                                                { messages: T.Message[]; hasMoreBefore: boolean; hasMoreAfter: boolean }>;
  'POST /api/topics/:topicId/messages':       E<T.PostMessage, { message: T.Message }>;
  'POST /api/topics/:topicId/read':           E<{ lastReadMessageId: number }, Ok>;
  'PATCH /api/messages/:messageId':           E<{ body: string }, { message: T.Message }>;
  'DELETE /api/messages/:messageId':          E<Empty, { message: T.Message }>;
  'POST /api/messages/:messageId/reactions':  E<{ emoji: string }, { message: T.Message }>;   // 切换：有则删，无则加
  'POST /api/messages/:messageId/to-comment': E<Empty, { thread: T.CommentThread }>;
  'POST /api/attachments':                    E<FormData /* file */, { attachment: T.Attachment }>;
  'GET /api/search':                          E<{ q: string; channelId?: number; topicId?: number; limit?: number /* ≤ 50 */ }, { hits: T.SearchHit[] }>;
  'GET /api/live':                            E<Empty, { projects: T.ProjectPresence[] }>;

  // ---------- projects / files ----------
  'GET /api/projects':                        E<{ archived?: '1'; deleted?: '1' }, { projects: T.ProjectSummary[] }>;
  'POST /api/projects':                       E<{ name: string; channelId: number; template?: T.ProjectTemplate }, { project: T.ProjectDetail }>;
  'POST /api/projects/import':                E<FormData /* file: zip; name; channelId */, { project: T.ProjectDetail }>;
  'GET /api/projects/:projectId':             E<Empty, { project: T.ProjectDetail }>;
  'PATCH /api/projects/:projectId':           E<T.PatchProject, { project: T.ProjectDetail }>;
  'DELETE /api/projects/:projectId':          E<{ confirmName: string }, Ok>;
  'POST /api/projects/:projectId/undelete':   E<Empty, { project: T.ProjectDetail }>;
  'PUT /api/projects/:projectId/members/:userId':    E<{ role: Exclude<T.ProjectRole, 'owner'> }, { member: T.ProjectMember }>;
  'DELETE /api/projects/:projectId/members/:userId': E<Empty, Ok>;
  'POST /api/projects/:projectId/transfer':   E<{ userId: number }, { project: T.ProjectDetail }>;
  'POST /api/projects/:projectId/files':      E<{ path: string; kind: 'text' | 'folder'; text?: string }, { file: T.FileEntry }>;
  'POST /api/projects/:projectId/upload':     E<FormData /* file; dir; overwrite?: '1' */, { file: T.FileEntry; replaced: boolean }>;
  'PATCH /api/files/:fileId':                 E<{ path: string }, { files: T.FileEntry[] }>;  // 移动文件夹时返回所有受影响条目
  'DELETE /api/files/:fileId':                E<Empty, { deletedIds: number[] }>;
  'POST /api/projects/:projectId/files/from-attachment': E<{ attachmentId: number; path: string; overwrite?: boolean }, { file: T.FileEntry; replaced: boolean }>;
  'GET /api/projects/:projectId/search':      E<{ q: string /* ≥ 2 字符 */; caseSensitive?: '1' },
                                                { hits: Array<{ fileId: number; path: string; line: number; column: number; preview: string }>; truncated: boolean /* 每项目最多 2000 条 */ }>;
  'GET /api/projects/:projectId/quotes':      E<{ fileId?: number }, { messages: T.Message[] }>;

  // ---------- comments ----------
  'GET /api/projects/:projectId/threads':     E<{ status?: 'open' | 'resolved' | 'all'; fileId?: number }, { threads: T.CommentThread[] }>;
  'POST /api/projects/:projectId/threads':    E<T.CreateThread, { thread: T.CommentThread }>;
  'POST /api/threads/:threadId/messages':     E<{ body: string; clientNonce: string }, { message: T.Message; ignoredMentions: number[] /* 被 @ 但没有 comment.read 的人，不推送 */ }>;
  'PATCH /api/threads/:threadId':             E<{ resolved?: boolean; anchor?: T.AnchorInput }, { thread: T.CommentThread }>;
  'DELETE /api/threads/:threadId':            E<Empty, Ok>;
  'POST /api/threads/:threadId/promote':      E<{ topicId?: number /* 默认论文话题 */; note?: string }, { message: T.Message /* kind='quote'，promotedThreadId = threadId */ }>;

  // ---------- compile ----------
  'POST /api/projects/:projectId/compile':    E<{ mode?: C.CompileMode /* 默认 'chain'：先 fast 再 full */; force?: boolean }, C.CompileAccepted>;
  'POST /api/projects/:projectId/compile/stop': E<Empty, Ok>;
  'GET /api/projects/:projectId/compile':     E<Empty, { build: C.BuildView | null; job: C.CompileJobView | null; state: C.CompileStateView; worker: 'up' | 'down' }>;
  'GET /api/projects/:projectId/builds':      E<{ limit?: number /* ≤ 50，默认 20 */ }, { builds: C.BuildView[] }>;
  'GET /api/projects/:projectId/builds/:buildId/synctex/code': E<{ fileId: number; line: number; column?: number }, { positions: C.PdfPosition[] }>;
  'GET /api/projects/:projectId/builds/:buildId/synctex/pdf':  E<{ page: number; h: number; v: number }, { location: C.CodeLocation | null }>;
  'POST /api/projects/:projectId/compile/clear-cache': E<Empty, Ok>;

  // ---------- history ----------
  'GET /api/projects/:projectId/history':     E<{ before?: string /* '<createdAt>:<sha>' */; limit?: number; labeled?: '1' }, { commits: T.CommitView[]; hasMore: boolean; dirtySince: number | null /* history_state.dirty_since：有未快照的改动 */ }>;
  'GET /api/projects/:projectId/history/diff':E<{ from: string; to: string /* sha 或 'HEAD' */; path?: string }, { files: T.FileDiff[] }>;
  'GET /api/projects/:projectId/history/tree':E<{ sha: string }, { entries: T.TreeEntry[] }>;
  'GET /api/projects/:projectId/history/commits/:sha': E<Empty, { commit: T.CommitView }>;   // 一个快照（深链 /p/:id/history/<sha> 一次往返）；sha 不是本项目的快照 → 404
  'POST /api/projects/:projectId/history/snapshot': E<{ label?: string }, { commit: T.CommitView | null }>;
  'POST /api/projects/:projectId/history/restore':  E<{ sha: string; paths?: string[] }, { commit: T.CommitView; restored: string[]; deleted: string[] }>;
  'PUT /api/projects/:projectId/history/labels/:sha': E<{ label: string | null }, { commit: T.CommitView }>;
}

/** 二进制端点（不进 Api 表，前端直接拼 URL） */
export const BINARY = {
  fileRaw:     (fileId: number) => `/api/files/${fileId}/raw`,
  projectZip:  (projectId: number) => `/api/projects/${projectId}/zip`,
  artifact:    (projectId: number, buildId: string, name: C.ArtifactName) => `/api/projects/${projectId}/builds/${buildId}/files/${name}`,
  attachment:  (id: number, filename: string) => `/api/attachments/${id}/${encodeURIComponent(filename)}`,
  historyFile: (projectId: number, sha: string, path: string) => `/api/projects/${projectId}/history/file?sha=${sha}&path=${encodeURIComponent(path)}`,
  historyZip:  (projectId: number, sha: string) => `/api/projects/${projectId}/history/zip?sha=${sha}`,
} as const;
