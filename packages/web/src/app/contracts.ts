// Cross-feature contracts of the SPA (ARCH §5.5, §8.4). Frozen by WP0 (ARCH §2.2 rule 3): features
// implement or consume these types but never change them; a feature that needs more writes its own
// local-types.ts and lists it in its delivery note.
//
// The interfaces copied from ARCH keep the original field comments. The page and module shapes at the
// end are WP0's addition: they pin the props of every fixed export of features/*/index.ts (§8.4 table),
// and app/router.tsx checks each feature module against them, so a signature drift fails `tsc`.

import type { Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type {
  AnchorState,
  CompileMode,
  InviteKind,
  ProjectPresenceState,
  ProjectRole,
  RecentEdit,
  TextAnchor,
} from '@labtex/shared';
import type { ComponentType, ReactNode } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';

// ---------------------------------------------------------------------------------------------------
// §5.5 CollabSession (WP3 implements, WP7/WP8/WP9 consume; WP0's FakeCollabSession for tests)
// ---------------------------------------------------------------------------------------------------

export type CollabStatus = 'connecting' | 'connected' | 'offline';

/**
 * WP0.5 additions (docs/contract-changes.md "WP0.5 · CollabSession"; REQUIREMENTS 访问速度;
 * docs/research/latency-verify.md G1, G2, G5):
 *
 * Local-first files. Every file provider is paired with a y-indexeddb `IndexeddbPersistence` on the same
 * Y.Doc, database name `lt:<userId>:file:<fileId>` (per user, so a shared browser never mixes accounts).
 * openFile() loads the local copy first (bounded wait), then attaches the provider, so the sync handshake
 * exchanges only the differences. If the local load applied content (IndexedDB had updates for the file),
 * openFile resolves right after it — no network round trip — with `serverSynced = false`, and the server state
 * merges in when the provider's first `synced` arrives. Otherwise it resolves on that first server sync, with
 * `serverSynced = true`. Edits made before the server sync are kept locally and sent when it connects; they
 * count in unsyncedCount(). The session deletes a project's databases when it is removed or access to it is
 * revoked (`project.removed`); the app shell deletes every `lt:<userId>:*` database on an explicit logout
 * (stores/session.ts signOut). An expired session (401) keeps them: they may hold edits the server has not seen.
 *
 * Connection quality. The session runs the NetPing loop of @labtex/shared netq.ts on the presence document
 * (app/netping.ts createNetPinger: NET_PING_INTERVAL_MS while visible, NET_PING_HIDDEN_INTERVAL_MS while
 * hidden), which feeds app/stores/net.ts; it reports its socket with useNet.setTransportUp(status !== 'offline').
 * On app/net.ts onNetworkChange 'online', 'connection-change' and 'resume' it first probes with one ping
 * (NetPinger.probe(), timeout max(5 s, 3 × the current RTO estimate) = netProbeTimeoutMs()) and reconnects the
 * socket only when the probe fails — never blindly on `visibilitychange`: a reconnect costs a handshake and a
 * resync of every open document, a probe one round trip. A scheduled ping that times out
 * (NetPingerOptions.onTimeout) is handled the same way. Without an open socket there is nothing to probe: on
 * 'online' / 'connection-change' the session then connects at once instead of waiting out the provider's
 * backoff (1 s doubling to 30 s, latency-verify.md G2).
 */
export interface CollabSession {
  readonly projectId: number;
  readonly presence: { awareness: Awareness; states(): Map<number, ProjectPresenceState>; setLocal(p: Partial<ProjectPresenceState>): void;
                       onChange(cb: () => void): () => void };
  /**
   * 复用 LRU 里的 provider。IndexedDB 里有这个文件的内容时，本地加载完就 resolve（serverSynced = false）；
   * 没有时第一次服务端 synced 后 resolve（serverSynced = true）。见上面的 WP0.5 说明
   */
  openFile(fileId: number): Promise<FileHandle>;
  /** 手动编译前调用：等所有已打开文件的 provider.unsyncedChanges 归零，最多等 timeoutMs。归零返回 true，超时返回 false */
  waitForSynced(timeoutMs: number): Promise<boolean>;
  unsyncedCount(): number;                                  // beforeunload 和 waitForSynced；横幅用 unsyncedFiles()
  unsyncedFiles(): number;                                  // 有未确认修改的文件数（离线横幅 "N 个文件有未同步的修改"）
  status(): CollabStatus;
  onStatus(cb: (s: CollabStatus) => void): () => void;
  destroy(): void;
}
export interface FileHandle {
  fileId: number; doc: Y.Doc; text: Y.Text; recent: Y.Array<RecentEdit>; awareness: Awareness; readOnly: boolean; release(): void;
  /**
   * WP0.5: whether the server's state has been merged into `doc` (the provider's first `synced` of this
   * session). Live: false → true once, never back. False only for files opened from the local copy.
   */
  readonly serverSynced: boolean;
  /**
   * WP0.5: resolves when serverSynced becomes true (at once when it already is). Never rejects; if the handle
   * is released or the session destroyed first it stays pending. Use it for "正在同步…" states and to defer
   * work that needs the server's text (compile, quoting).
   */
  whenServerSynced(): Promise<void>;
  /**
   * Final review 2026-10-19: local changes of this file the server has not acknowledged, including edits a reload
   * found in the local copy beyond the last acknowledged state vector (y-indexeddb key `lt-acked`).
   */
  readonly unsyncedChanges: number;
  /** Called when `readOnly` changes: the server granted another scope (a role change, archiving). */
  onReadOnlyChange(cb: () => void): () => void;
  /**
   * Called when the session started the file afresh from the server: its scope turned read-only while it held
   * local changes the server refused. This handle's document is dead after that; release it and open the file again.
   */
  onReplaced(cb: () => void): () => void;
}

// ---------------------------------------------------------------------------------------------------
// §8.4 EditorBus and the editor extension context
// ---------------------------------------------------------------------------------------------------

export interface EditorBus {
  openFile(fileId: number, target?: { line?: number; column?: number; anchor?: { from: string; to: string }; flash?: boolean }): void;
  getCursor(): { fileId: number; line: number; column: number } | null;
  // Called after the frame that shows the change, at most once per frame, and only when the fileId, line, column or
  // section (compared by content) changed; getCursor() / getSelection() stay synchronous.
  onCursor(cb: (c: { fileId: number; line: number; column: number; section: OutlineItem | null }) => void): () => void;
  getView(fileId: number): EditorView | null;
  getSelection(): { fileId: number; from: number; to: number; text: string } | null;
  requestCompile(mode?: CompileMode): void;                // WP9 注册实现：先 collab.waitForSynced(1000)，再 POST compile；默认 'chain'
  showInPdf(fileId: number, line: number, column: number): void;   // WP9 注册实现（正向 SyncTeX）
  // 编辑器正显示 fileId 时：line 所在的大纲节（按主文件的 \input/\include 树连续编号，同大纲）；不在屏幕上或大纲未就绪时 null
  sectionAt(fileId: number, line: number): OutlineItem | null;
}
export interface OutlineItem { title: string; number: string | null /* numberSections 算出的 '3.2' */; level: number; line: number; from: number;
  includePath: string | null /* \\input / \\include 行：解析出的项目路径，用来挂"正在那个文件里的人" */ }
export interface EditorExtContext { projectId: number; fileId: number; file: FileHandle; role: ProjectRole; bus: EditorBus; collab: CollabSession }

// Registry entry shapes (the functions live in app/registry.ts; the parameter types are spelled out here
// so features can declare their items before registering them).

export type EditorExtensionFactory = (ctx: EditorExtContext) => Extension;

export interface EditorMenuItem {
  id: string;
  label: string;
  when(ctx: { hasSelection: boolean; role: ProjectRole }): boolean;
  run(ctx: EditorExtContext & { view: EditorView; from: number; to: number }): void;
}

export type ToolbarSlot = 'left' | 'right' | 'pdf-toolbar-left';
export type ToolbarItemComponent = ComponentType<{ projectId: number }>;

/** 顶栏菜单栏（DESIGN §2.4）：WP3 渲染，各 feature 往里加项。group 相同的项挨在一起，组间画分隔线 */
export type MenubarMenu = 'file' | 'edit' | 'insert' | 'view' | 'format';
export interface MenubarItem {
  id: string;
  label: string;
  group: number;
  shortcut?: string;
  when?(ctx: { role: ProjectRole; hasSelection: boolean }): boolean;
  run(ctx: EditorExtContext): void;
}

/** The EditorBus methods another feature implements (WP9) and the bus (WP7) looks up in the registry. */
export type BusImplKey = 'requestCompile' | 'showInPdf';

// ---------------------------------------------------------------------------------------------------
// Fixed exports of features/*/index.ts (§8.4 table) and the props the router passes to pages (§8.1)
// ---------------------------------------------------------------------------------------------------

/**
 * `/admin/:section?` — a missing section means 'settings'; anything else is a 404. The order is the admin
 * navigation order of DESIGN §2.9 ('net' = 网络, the per-user RTT / download table over #102).
 */
export const ADMIN_SECTIONS = ['settings', 'users', 'invites', 'compile', 'net', 'audit'] as const;
export type AdminSection = (typeof ADMIN_SECTIONS)[number];

export interface InvitePageProps { token: string }
export interface AdminPageProps { section: AdminSection }
/** Channel and site invites share one dialog (DESIGN §2.8); site invites have no target. */
export interface InviteDialogProps { kind: Exclude<InviteKind, 'project'>; targetId: number | null; onClose: () => void }
export interface InviteLinkSectionProps { kind: 'project'; targetId: number }

/**
 * The application shell of the channel views (DESIGN §2.2–2.3): left column, middle column (`children`),
 * right column. `channelId` is null on the home page `/`. The router keeps one instance mounted while the
 * user moves between `/` and `/c/…`, so the left column keeps its state.
 */
export interface ChannelLayoutProps { channelId: number | null; children?: ReactNode }
export interface ChannelSidebarProps { channelId: number | null }
/**
 * Middle column of `/c/:channelRef[/t/:topicId[/m/:messageId]]`. `topicId = null` is the channel's
 * "全部消息" timeline; `messageId` is the message to jump to. `slug` is the human hint from the URL (null
 * when absent); WP2 rewrites it with history.replaceState when it is stale (§8.1).
 */
export interface TopicPageProps { channelId: number; slug: string | null; topicId: number | null; messageId: number | null }
export type ProjectChatVariant = 'column' | 'popout';
/**
 * `onCollapse` (variant 'column'): the header's ⇥ folds the column to 0 (DESIGN §2.4 讨论栏), the same pref as
 * the workspace top bar's 💬 toggle; without it the header has no ⇥.
 */
export interface ProjectChatPanelProps { projectId: number; topicId: number; variant: ProjectChatVariant; onCollapse?: () => void }
/**
 * DESIGN §4.7. `state` is the server's `Message.anchorState` (the channel page never decides it itself);
 * `anchor = null` renders the loading skeleton. Variants: in a bubble, in my own bubble (link colour
 * differs), in a compact row of the discussion column, in the composer's anchor strip, and as the quote
 * block of WP8's detached comment card.
 */
export type AnchorQuoteCardVariant = 'bubble' | 'bubble-out' | 'compact' | 'composer' | 'comment';
export interface AnchorQuoteCardProps { anchor: TextAnchor | null; state: AnchorState | null; variant: AnchorQuoteCardVariant }

export interface ProjectPanelProps { projectId: number }
export interface ProjectPageProps { projectId: number }
/** `sha` comes from `/p/:projectId/history/:sha?` and has already been checked against GIT_SHA_RE. */
export interface HistoryPageProps { projectId: number; sha: string | null }
export interface NewProjectDialogProps { defaultChannelId: number | null; onClose: () => void }
export interface ProjectDialogProps { projectId: number; onClose: () => void }

export interface AuthModule {
  LoginPage: ComponentType;
  InvitePage: ComponentType<InvitePageProps>;
  SettingsPage: ComponentType;
  AdminPage: ComponentType<AdminPageProps>;
  InviteDialog: ComponentType<InviteDialogProps>;
  InviteLinkSection: ComponentType<InviteLinkSectionProps>;
}
export interface ChannelsModule {
  HomePage: ComponentType;
  ChannelLayout: ComponentType<ChannelLayoutProps>;
  ChannelSidebar: ComponentType<ChannelSidebarProps>;
  TopicPage: ComponentType<TopicPageProps>;
  ProjectChatPanel: ComponentType<ProjectChatPanelProps>;
  AnchorQuoteCard: ComponentType<AnchorQuoteCardProps>;
  /**
   * WP0 addition: the ⌘K quick switcher (DESIGN §4.15; ARCH appendix D: channels, topics, papers, people,
   * and the current project's files inside the workspace). No props: router.tsx mounts it once on every
   * signed-in page, and it reads the route (useLocation) and the query cache itself. It owns its shortcut
   * and its Dialog, and renders nothing while closed.
   */
  QuickSwitcher: ComponentType;
  /** 注册"发到频道…"菜单项、页边"来自频道"标记 */
  registerChannelsIntegrations(): void;
}
export interface ProjectsModule {
  ProjectListPage: ComponentType;
  ProjectPage: ComponentType<ProjectPageProps>;
  FileTreePanel: ComponentType<ProjectPanelProps>;
  ProjectSearchPanel: ComponentType<ProjectPanelProps>;
  createCollabSession(projectId: number): CollabSession;
  NewProjectDialog: ComponentType<NewProjectDialogProps>;
  ProjectSettingsDialog: ComponentType<ProjectDialogProps>;
  ShareDialog: ComponentType<ProjectDialogProps>;
}
export interface EditorModule {
  EditorPane: ComponentType<ProjectPanelProps>;
  OutlinePanel: ComponentType<ProjectPanelProps>;
  createEditorBus(): EditorBus;
}
export interface CommentsModule {
  ReviewPanel: ComponentType<ProjectPanelProps>;
  registerCommentsIntegrations(): void;
}
export interface PdfModule {
  PdfPane: ComponentType<ProjectPanelProps>;
  CompileButton: ComponentType<ProjectPanelProps>;
  AdminCompilePanel: ComponentType;
  /**
   * Registers the EditorBus methods at once and the compile shortcuts and error markers once their CodeMirror
   * has loaded; resolves then and never rejects. The router waits for it before the workspace mounts, so an
   * editor has the shortcuts from its first frame.
   */
  registerPdfIntegrations(): Promise<void>;
}
export interface HistoryModule {
  HistoryPage: ComponentType<HistoryPageProps>;
}
