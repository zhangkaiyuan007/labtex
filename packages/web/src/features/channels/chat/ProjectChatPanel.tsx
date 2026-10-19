// The paper's discussion column (ARCH §8.2 讨论栏, §8.8; DESIGN §2.4 讨论栏 340, §4.6.4 紧凑行): the paper
// topic as compact rows, in the workspace's right column (`column`) or in its own window at
// `/p/:projectId/chat` (`popout`). It replaces Overleaf's project chat.
//
//   - Who may read and post is the paper topic's rule (§4.3 topicAccess): channel readers, and anyone with
//     a role on the paper — an invited guest uses it without seeing the rest of the channel, so the topic
//     row comes from the channel's list when the reader may see it, else from the recent list, else a
//     stand-in built from the paper; ↗ "在频道中打开" is hidden from those who cannot open the channel.
//   - Quotes: "发到频道" in the editor hands its quote over through the channels store when this column is
//     on screen (integrations/register.ts), ⚓ quotes the editor's current selection; before a quote is
//     queued the session waits up to 1 s for the editor's edits to reach the server (ARCH §8.8).
//   - No ⇥ of its own: the workspace's top bar owns the column's open state (WP3), and the pop-out window
//     has nothing to fold into.

import { SYNC_WAIT_BEFORE_COMPILE_MS, type Channel, type Message, type ProjectDetail, type ProjectRole, type Topic } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, ChevronDown, PanelRightClose, PictureInPicture2, Pin, Users } from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { EditorBus, ProjectChatPanelProps } from '../../../app/contracts.ts';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import { links } from '../../../app/links.ts';
import { stripMarkdown, usePageTitle, useWatchContainer } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Popover } from '../../../app/ui/Popover.tsx';
import { RoleBadge } from '../../../app/ui/RoleBadge.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { Composer, type ComposerHandle } from '../composer/Composer.tsx';
import { flatMessages, lastOwn, standInTopic } from '../data/cache.ts';
import { trimTopicMessages } from '../data/persist.ts';
import { messageQuery, projectQuery, recentTopicsQuery, topicsQuery, useChannels } from '../data/queries.ts';
import type { MessagesData, QuoteInput } from '../local-types.ts';
import { hiddenPin, hidePin, useChannelsStore } from '../store.ts';
import { Timeline } from '../timeline/Timeline.tsx';
import type { TimelinePerms } from '../timeline/context.ts';
import type { StickToBottom } from '../timeline/stick.ts';
import { useBreakpoint, useToastBottom } from '../ui/hooks.ts';
import { channelPerms } from '../ui/menus.tsx';
import { JoinChannelDialog } from '../ui/dialogs.tsx';
import { openInMain } from '../ui/open.ts';
import './chat.css';

const POSTING_ROLES: ReadonlySet<ProjectRole> = new Set(['commenter', 'editor', 'owner']);
const POPOUT_FEATURES = 'popup,width=420,height=760';

/** The paper topic's row: from the channel's list when readable, else the recent list, else a stand-in. */
function usePaperTopic(topicId: number, channel: Channel | null, project: ProjectDetail | undefined): Topic {
  const listed = useQuery({ ...topicsQuery(channel?.id ?? 0), enabled: channel !== null, retry: false });
  const recent = useQuery({ ...recentTopicsQuery(), enabled: channel === null });
  return listed.data?.find(t => t.id === topicId) ?? recent.data?.find(t => t.id === topicId) ?? standInTopic(topicId, project);
}

/** Whether the editor has a non-empty selection, following the bus's cursor reports. */
function useEditorSelection(bus: EditorBus | null): boolean {
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (!bus) return;
    const check = () => {
      const sel = bus.getSelection();
      setHas(sel !== null && sel.to > sel.from);
    };
    check();
    return bus.onCursor(check);
  }, [bus]);
  return has;
}

export function ProjectChatPanel({ projectId, topicId, variant, onCollapse }: ProjectChatPanelProps) {
  const popout = variant === 'popout';
  const qc = useQueryClient();
  const me = useSession(s => s.me);
  const mobile = useBreakpoint() === 'mobile';
  const { data: project, isPending: projectPending } = useQuery({ ...projectQuery(projectId), retry: false });
  const { data: channels } = useChannels();
  const channel = project ? (channels?.find(c => c.id === project.channelId) ?? null) : null;
  const topic = usePaperTopic(topicId, channel, project);
  const bus = useContext(EditorBusContext);
  const collab = useContext(CollabSessionContext);
  const hasSelection = useEditorSelection(bus);

  const [reply, setReply] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [quote, setQuote] = useState<QuoteInput | null>(null);
  const [joining, setJoining] = useState(false);
  const controller = useRef<StickToBottom | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const composerArea = useRef<HTMLDivElement>(null);
  useToastBottom(composerArea, mobile);
  useWatchContainer({ kind: 'topic', topicId });
  usePageTitle(popout ? `${topic.title} · 讨论 · labtex` : null);

  // "发到频道" from the editor lands here while this column is on screen (integrations/register.ts).
  // Like a topic page: when the column goes away only the newest page stays cached (and persisted).
  useEffect(() => () => trimTopicMessages(qc, topicId), [qc, topicId]);
  const mountChatColumn = useChannelsStore(s => s.mountChatColumn);
  useEffect(() => (popout ? undefined : mountChatColumn(projectId)), [popout, projectId, mountChatColumn]);
  const handedOver = useChannelsStore(s => s.pendingQuote[projectId]);
  useEffect(() => {
    if (!handedOver) return;
    setEditing(null);
    setQuote(handedOver);
    useChannelsStore.getState().setPendingQuote(projectId, null);
    composer.current?.focus();
  }, [handedOver, projectId]);

  const perms = channelPerms(channel, me);
  const role = project?.myRole ?? null;
  const canPost = !topic.closed && !(channel?.archived ?? false) && (perms.canPost || (role !== null && POSTING_ROLES.has(role)));
  const timelinePerms: TimelinePerms = useMemo(() => ({
    canPost,
    canModerate: perms.admin,
    canPin: () => perms.canManageTopic(topic),
  }), [canPost, perms, topic]);
  const topics = useMemo(() => new Map([[topic.id, topic] as const]), [topic]);
  const [unreadAtOpen] = useState(() => new Map([[topicId, topic.unread] as const]));
  const canAddFiles = role === 'editor' || role === 'owner';

  const onReply = useCallback((m: Message) => {
    setEditing(null);
    setReply(m);
  }, []);
  const onEdit = useCallback((m: Message) => {
    setReply(null);
    setEditing(m);
  }, []);

  const quoteSelection = async () => {
    const sel = bus?.getSelection();
    if (!collab || !sel || sel.to <= sel.from) return;
    try {
      const { quoteFromSelection } = await import('../integrations/quote.ts');
      setEditing(null);
      setQuote(await quoteFromSelection(collab, sel, bus ?? null));
      composer.current?.focus();
    } catch {
      toast({ message: '无法引用这段文字', kind: 'error' });
    }
  };

  const lastOwnMessage = (): Message | null => lastOwn(flatMessages(qc.getQueryData<MessagesData>(qk.messages(topicId))), me?.id ?? null);

  if (projectPending && !project) {
    return (
      <section className="lt-chat" data-variant={variant} data-testid={T.chatPanel} aria-busy="true">
        <div className="lt-chat-loading"><Spinner size={20} /></div>
      </section>
    );
  }

  let blocked = null;
  if (topic.closed) blocked = <span>这个话题已关闭</span>;
  else if (channel?.archived) blocked = <span>这个频道已归档</span>;
  else if (!canPost) {
    blocked = perms.canJoin
      ? <Button variant="primary" size="sm" data-testid={T.channelJoin} onClick={() => setJoining(true)}>加入频道</Button>
      : <span>你可以阅读这里的讨论，但不能发言</span>;
  }

  const onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files') || blocked) return;
    e.preventDefault();
  };
  const onDrop = (e: DragEvent) => {
    if (blocked) return;
    const files = [...e.dataTransfer.files];
    if (files.length === 0) return;
    e.preventDefault();
    composer.current?.addFiles(files);
  };

  return (
    <section className="lt-chat" data-variant={variant} data-testid={T.chatPanel} aria-label={`讨论：${topic.title}`}
             onDragOver={onDragOver} onDrop={onDrop}>
      <header className="lt-chat-head">
        <span className="lt-chat-head-side">
          {/* ⇥ folds the column to 0 (DESIGN §2.4 讨论栏, Twitch's collapse arrow). */}
          {variant === 'column' && onCollapse && (
            <IconButton label="收起讨论栏" icon={<PanelRightClose />} size="sm" onClick={onCollapse} />
          )}
        </span>
        <h2 className="lt-chat-title" title={topic.title}>话题 · {topic.title}</h2>
        <span className="lt-chat-head-side lt-chat-head-actions">
          {channel && (
            <IconButton label="在频道中打开" icon={<ArrowUpRight />} size="sm"
                        onClick={() => openInMain(links.topic(channel.id, topic.id, channel.slug))} />
          )}
          {!popout && !mobile && (
            <IconButton label="在新窗口中打开" icon={<PictureInPicture2 />} size="sm"
                        onClick={() => window.open(links.projectChat(projectId), `lt-chat-${projectId}`, POPOUT_FEATURES)} />
          )}
          {project && (
            <Popover label="成员" placement="bottom-end" content={() => <ChatMembers project={project} />}>
              <IconButton label="成员" icon={<Users />} size="sm" />
            </Popover>
          )}
        </span>
      </header>
      {topic.pinnedMessageId !== null && <CompactPinned topic={topic} channelId={channel?.id ?? null} />}
      <Timeline
        source={{ kind: 'topic', topicId }}
        around={null}
        variant="compact"
        channelId={channel?.id ?? null}
        topics={topics}
        perms={timelinePerms}
        paper={{ projectId, canAddFiles }}
        mobile={mobile}
        unreadAtOpen={unreadAtOpen}
        onReply={onReply}
        onEdit={onEdit}
        controllerRef={controller}
        empty="还没有讨论。选中正文里的一段，点“发到频道”就能带着原文提问。"
      />
      <div ref={composerArea}>
        <Composer
          ref={composer}
          variant="compact"
          topicId={topicId}
          targetTitle={topic.title}
          draftKey={`t:${topicId}`}
          channelId={channel?.id ?? null}
          reply={reply}
          onCancelReply={() => setReply(null)}
          editing={editing}
          onCancelEdit={() => setEditing(null)}
          quote={quote}
          onClearQuote={() => setQuote(null)}
          blocked={blocked}
          paper={{ projectId }}
          anchorButton={bus && collab ? { enabled: hasSelection, onClick: () => void quoteSelection() } : null}
          beforeSend={collab ? async () => void await collab.waitForSynced(SYNC_WAIT_BEFORE_COMPILE_MS) : undefined}
          onSent={() => controller.current?.scrollToBottom(true)}
          lastOwnMessage={lastOwnMessage}
          onEditLast={onEdit}
        />
      </div>
      {joining && channel && <JoinChannelDialog channel={channel} onClose={() => setJoining(false)} />}
    </section>
  );
}

/** The 40-high pinned bar of the column (DESIGN §2.4): one line, ⌄ shows the whole text; ✕-less. */
function CompactPinned({ topic, channelId }: { topic: Topic; channelId: number | null }) {
  const id = topic.pinnedMessageId!;
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(() => hiddenPin(topic.id) === id);
  const { data } = useQuery({ ...messageQuery(id), enabled: !hidden, staleTime: 60_000 });
  if (hidden || hiddenPin(topic.id) === id) return null;
  const text = data ? (data.message.deleted ? '此消息已删除' : stripMarkdown(data.message.body) || '[附件]') : '…';
  const jump = () => {
    const el = document.querySelector(`[data-testid="${T.chatPanel}"] [data-mid="${id}"]`);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    else if (channelId !== null) openInMain(links.message(channelId, topic.id, id));
  };
  return (
    <div className="lt-chat-pinned" data-open={open || undefined}>
      <button type="button" className="lt-chat-pinned-main" onClick={jump}>
        <Pin aria-hidden="true" />
        <span className="lt-chat-pinned-text">{text}</span>
      </button>
      <IconButton label={open ? '收起置顶' : '展开置顶'} icon={<ChevronDown />} size="xs" onClick={() => setOpen(v => !v)} />
      <button type="button" className="lt-chat-pinned-hide" onClick={() => {
        hidePin(topic.id, id);
        setHidden(true);
      }}>隐藏</button>
    </div>
  );
}

const ROLE_ORDER: ProjectRole[] = ['owner', 'editor', 'commenter', 'viewer'];

/** 👥: the paper's members with their roles and whether they are online. */
function ChatMembers({ project }: { project: ProjectDetail }) {
  const users = useSession(s => s.users);
  const members = project.members.slice().sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
  return (
    <div className="lt-chat-members">
      <div className="lt-chat-members-title">{project.name} 的成员</div>
      <ul>
        {members.map(m => {
          const u = users.get(m.userId);
          const name = u?.displayName ?? '已删除的用户';
          return (
            <li key={m.userId}>
              <Avatar user={{ name, colorIndex: u?.colorIndex ?? 0 }} size={24} online={u?.online ?? false} />
              <span className="lt-chat-member-name">{name}</span>
              <RoleBadge role={m.role} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
