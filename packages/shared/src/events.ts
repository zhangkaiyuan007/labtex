// SSE event union for /api/events.
// Frozen contract: copied verbatim from docs/ARCHITECTURE.md §5.6 (the block starts at the path comment).
// Do not edit; propose changes in docs/contract-changes.md instead.

// packages/shared/src/events.ts
import type * as T from './types.ts';
import type * as C from './compile.ts';

export type ServerEvent =
  | { type: 'hello'; epoch: number; userId: number; serverTime: number }
  | { type: 'resync'; reason: 'gap' | 'epoch' | 'overflow' }
  // 频道（受众：channel；read.updated、mention 只发本人）
  | { type: 'channel.upsert'; channel: Omit<T.Channel, 'myRole' | 'notify' | 'unread' | 'mentions'> }
  | { type: 'channel.removed'; channelId: number; reason: 'archived' | 'access_revoked' }
  | { type: 'channel.member'; channelId: number; userId: number; role: T.ChannelRole | null }
  | { type: 'topic.upsert'; topic: Omit<T.Topic, 'unread'> }                    // 话题变化，以及每条话题消息插入之后（刷新 lastMessage、messageCount）
  | { type: 'message.created'; message: T.Message; channelId: number | null }   // topic 消息 → channel 受众（论文话题再加 project 受众）；thread 消息 → project 受众；按读者裁剪
  | { type: 'message.updated'; message: T.Message; channelId: number | null }   // 编辑、删除、表情、移入线程、系统卡片原位更新、anchorState 变化、promotedThread 刷新
  | { type: 'read.updated'; topicId: number; lastReadMessageId: number }        // 只发给本人（多标签页同步未读）
  | { type: 'mention'; messageId: number; container: T.MessageContainer; channelId: number | null; by: number }
      // 只发给被 @ 的人。线程消息里的 @ 只推给对该项目有 comment.read 的人；其余写进响应的 ignoredMentions
  | { type: 'typing'; topicId: number; userId: number }                         // 受众：能读该话题的人（不含本人）；客户端 TYPING_TTL_MS = 5000 后自动消失
  | { type: 'user.presence'; userId: number; online: boolean; lastSeenAt: number }
      // 受众 all（guest 只收和自己相关的人）。某用户第一条 SSE 连接建立时发 online=true；最后一条断开满 30 s 仍没有新连接时发 online=false
  | { type: 'user.upsert'; user: T.UserSummary }
      // 受众同 user.presence。注册（含接受邀请时建的账号）、改名或改颜色（PATCH /api/me）、站点角色变化、停用或恢复时发；
      // 客户端保留自己记着的 online / lastSeenAt（那两项归 user.presence）
  // 批注（受众：project）
  | { type: 'thread.upsert'; thread: Omit<T.CommentThread, 'messages'> }
  | { type: 'thread.removed'; projectId: number; threadId: number }
  // 项目与文件树（受众：project；project.removed 发给 project 受众加上被移除的人）
  | { type: 'project.upsert'; project: Omit<T.ProjectSummary, 'myRole'> }       // 客户端自己重算 myRole，或者重拉
  | { type: 'project.removed'; projectId: number; reason: 'deleted' | 'access_revoked' }
  | { type: 'project.member'; projectId: number; userId: number; role: T.ProjectRole | null }
  | { type: 'project.settings'; projectId: number; settings: T.ProjectSettings; by: number }   // PATCH 项目设置之后（includeOnly 提示条等要实时更新）
  | { type: 'filetree.changed'; projectId: number; changes: FileTreeChange[]; by: number | null }
  // 编译（受众：project）
  | { type: 'compile.job'; projectId: number; job: C.CompileJobView | null }     // null = 空闲
  | { type: 'compile.build'; projectId: number; build: C.BuildView }             // 新结果（含 cacheHit），推给所有人
  | { type: 'compile.state'; projectId: number; state: C.CompileStateView }       // 有改动未编译 / N 秒后自动编译（§6.5）
  // presence 汇总（受众：projectAndChannel，按接收者裁剪，§5.7）——"正在编辑"侧栏、话题行、频道右栏
  | { type: 'presence.project'; projectId: number; channelId: number; topicId: number; projectName: string;
      userCount: number; users: PresenceUser[] | null /* 接收者没有 project.read 时为 null，只给正在编辑的人数 */ }
  // 历史（受众：project）
  | { type: 'history.commit'; projectId: number; commit: T.CommitView }
  // 管理（受众：all）
  | { type: 'settings.updated'; settings: T.PublicSettings }
  | { type: 'worker.status'; status: 'up' | 'down'; engineImpl: string | null };

export type FileTreeChange =
  | { op: 'add'; file: T.FileEntry }
  | { op: 'update'; file: T.FileEntry }       // 改名、移动、二进制覆盖；文本内容变化不发这个，走 Yjs
  | { op: 'remove'; fileId: number };

export interface PresenceUser { userId: number; name: string; colorIndex: T.ColorIndex; fileId: number | null; filePath: string | null;
  section: { number: string | null; title: string; level: number } | null; line: number | null;
  mode: 'editing' | 'viewing' | 'idle'; pdfOpen: boolean; following: number | null; tabs: number; lastInputAt: number }
export interface ProjectPresence { projectId: number; channelId: number; topicId: number; projectName: string; userCount: number; users: PresenceUser[] | null }
