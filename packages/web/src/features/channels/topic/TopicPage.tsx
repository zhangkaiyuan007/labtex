// The middle of a channel page (ARCH §8.1, §8.8; DESIGN §2.3): `/c/:channelRef` is the channel's "全部消息"
// timeline with topic segment headers, `/c/:channelRef/t/:topicId` one topic, `/…/m/:messageId` a topic
// opened at a message. It puts together the header, the pinned bar, the notification prompt, the
// timeline, the composer (or the bar that replaces it), the drop zone and the right column.
//
//   - A message link is resolved first (#93): a message that moved to another topic or channel rewrites
//     the URL (replace), one that became a comment opens /p/:projectId?thread=<threadId>.
//   - A stale slug in the URL is rewritten with history.replaceState (§8.1).
//   - Leaving a topic trims its cached timeline to the newest page (persistence, ARCH §11 WP2), unless the
//     reader left it scrolled up: the timeline reopens at that place (timeline/places.ts).

import { HttpError, roleAtLeast, type Channel, type Message, type Topic } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { TopicPageProps } from '../../../app/contracts.ts';
import { api } from '../../../app/api.ts';
import { NotifyPromptBanner } from '../../../app/layout/NotifyPromptBanner.tsx';
import { links, navigate } from '../../../app/links.ts';
import { usePageTitle, watchContainer } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Button } from '../../../app/ui/Button.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { patchTopic } from '../data/actions.ts';
import { flatMessages, lastOwn } from '../data/cache.ts';
import { trimTopicMessages } from '../data/persist.ts';
import { useIdlePrefetch } from '../data/prefetch.ts';
import {
  messageQuery, myProjectsQuery, projectQuery, recentTopicsQuery, useChannels, useTopics, type TimelineSource,
} from '../data/queries.ts';
import { Composer, type ComposerHandle } from '../composer/Composer.tsx';
import { RightColumn } from '../right/RightColumn.tsx';
import type { MessagesData } from '../local-types.ts';
import { useChannelsStore } from '../store.ts';
import { placeOf } from '../timeline/places.ts';
import { Timeline } from '../timeline/Timeline.tsx';
import type { TimelinePerms } from '../timeline/context.ts';
import type { StickToBottom } from '../timeline/stick.ts';
import { useBreakpoint, useMediaQuery, useSearchShortcuts, useToastBottom } from '../ui/hooks.ts';
import { StallNote, useLoadStall } from '../ui/stall.tsx';
import { channelPerms, useChannelMenu, useTopicMenu } from '../ui/menus.tsx';
import { JoinChannelDialog } from '../ui/dialogs.tsx';
import { PinnedBar, TopicHeader } from './TopicHeader.tsx';
import './topic.css';

export function TopicPage({ channelId, slug, topicId, messageId }: TopicPageProps) {
  if (messageId !== null) return <MessageLink channelId={channelId} topicId={topicId} messageId={messageId} slug={slug} />;
  return <TopicView key={`${channelId}:${topicId}`} channelId={channelId} topicId={topicId} around={null} />;
}

/** /c/…/t/…/m/:id: find where the message lives now before opening the timeline around it (§8.1). */
function MessageLink({ channelId, topicId, messageId, slug }: { channelId: number; topicId: number | null; messageId: number; slug: string | null }) {
  const { data, error, isPending } = useQuery(messageQuery(messageId));
  useEffect(() => {
    if (!data) return;
    if (data.threadId !== null && data.message.container.kind === 'thread') {
      navigate(links.project(data.message.container.projectId, { thread: data.threadId }), { replace: true });
    } else if (data.channelId !== null && data.topicId !== null && (data.channelId !== channelId || data.topicId !== topicId)) {
      navigate(links.message(data.channelId, data.topicId, messageId, data.channelId === channelId ? slug : null), { replace: true });
    }
  }, [data, channelId, topicId, messageId, slug]);
  if (isPending) return <div className="lt-topic-loading"><Spinner size={20} /></div>;
  if (error || !data || data.topicId === null || data.topicId !== topicId) {
    const gone = error instanceof HttpError && error.status === 404;
    return (
      <div className="lt-topic-missing">
        <p>{gone ? '这条消息不存在，或者你没有权限查看。' : '正在跳转…'}</p>
        {gone && topicId !== null && <Button onClick={() => navigate(links.topic(channelId, topicId))}>打开话题</Button>}
      </div>
    );
  }
  return <TopicView key={`${channelId}:${topicId}:${messageId}`} channelId={channelId} topicId={topicId} around={messageId} />;
}

/**
 * The channel row; for a paper topic reached through a project role, a stand-in built from the topic.
 * `topicPending`: the topic may still turn up (the reader may be one of those), so no verdict yet.
 */
function useChannelOrStandIn(channelId: number, topic: Topic | null, topicPending: boolean): { channel: Channel | null; loading: boolean } {
  const { data, isPending } = useChannels();
  const real = data?.find(c => c.id === channelId) ?? null;
  if (real || !topic) return { channel: real, loading: isPending || (!real && topicPending) };
  return {
    loading: false,
    channel: {
      id: channelId, slug: '', name: topic.title, description: '', visibility: 'private', position: 0, archived: false, myRole: null,
      notify: null, unread: 0, mentions: 0, liveProjectIds: [], generalTopicId: topic.id, lastMessageAt: topic.lastMessageAt, memberCount: 0,
      recentTopics: [],
    },
  };
}

/**
 * The topic for a reader who cannot list the channel's topics (#34 answers 404) but reaches a paper topic
 * through a project role (§4.3 topicAccess: a guest, or a member outside the paper's private channel).
 * Taken from a cached recent table when there is one; otherwise asked for, since a shared link, a new tab
 * or a bookmark opens the page cold: #94, whose rows include the papers the reader was invited to, and,
 * when the topic is older than its first page, #94 searched by the paper's name, which the reader's paper
 * list (#48) gives. `active` is false while the channel's topic list may still answer.
 */
function useTopicWithoutChannel(topicId: number | null, active: boolean): { topic: Topic | null; loading: boolean } {
  const qc = useQueryClient();
  const on = active && topicId !== null;
  let cached: Topic | null = null;
  if (on) {
    for (const [, list] of qc.getQueriesData<Topic[]>({ queryKey: qk.recentTopics() })) {
      cached = list?.find(x => x.id === topicId) ?? null;
      if (cached) break;
    }
  }
  const ask = on && cached === null;
  const recent = useQuery({ ...recentTopicsQuery(), enabled: ask });
  const fromRecent = recent.data?.find(t => t.id === topicId) ?? null;
  const papers = useQuery({ ...myProjectsQuery(), enabled: ask });
  const paper = papers.data?.find(p => p.topicId === topicId) ?? null;
  const searchFor = ask && recent.isSuccess && fromRecent === null ? paper?.name ?? null : null;
  const searched = useQuery({ ...recentTopicsQuery({ q: searchFor ?? '' }), enabled: searchFor !== null });
  const fromSearch = searchFor !== null ? (searched.data?.find(t => t.id === topicId) ?? null) : null;
  const topic = cached ?? fromRecent ?? fromSearch;
  // A disabled query reads as pending: only the ones that run count.
  const loading = ask && topic === null
    && (recent.isPending || papers.isPending || (searchFor !== null && searched.isPending));
  return { topic, loading };
}

function TopicView({ channelId, topicId, around }: { channelId: number; topicId: number | null; around: number | null }) {
  const qc = useQueryClient();
  const me = useSession(s => s.me);
  const bp = useBreakpoint();
  const mobile = bp === 'mobile';
  const wideRight = useMediaQuery('(min-width: 1440px)');
  const topicsQ = useTopics(channelId);
  const standIn = useTopicWithoutChannel(topicId, topicsQ.isError);
  const topics = useMemo(() => topicsQ.data ?? (standIn.topic ? [standIn.topic] : []), [topicsQ.data, standIn.topic]);
  const topicMap = useMemo(() => new Map(topics.map(t => [t.id, t] as const)), [topics]);
  const topic = topicId !== null ? (topicMap.get(topicId) ?? null) : null;
  const { channel, loading } = useChannelOrStandIn(channelId, topic, topicId !== null && (topicsQ.isPending || standIn.loading));
  const stall = useLoadStall(loading && !channel, topicsQ.fetchStatus === 'paused');
  const perms = channelPerms(channel, me);
  const rightOpen = useChannelsStore(s => s.rightOpen);
  const setRightOpen = useChannelsStore(s => s.setRightOpen);
  const setDrawerOpen = useChannelsStore(s => s.setDrawerOpen);
  const postTarget = useChannelsStore(s => s.postTarget[channelId]);
  const setPostTarget = useChannelsStore(s => s.setPostTarget);

  const [reply, setReply] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [joining, setJoining] = useState(false);
  const [drag, setDrag] = useState<'none' | 'over'>('none');
  const controller = useRef<StickToBottom | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const composerArea = useRef<HTMLDivElement>(null);
  useToastBottom(composerArea, mobile);
  useIdlePrefetch();
  useSearchShortcuts({ here: true });

  usePageTitle(channel ? `${topic?.title ?? channel.name} · labtex` : null);

  // The read state and the notification suppression of what is on screen (ARCH §8.12).
  const watched = topicId !== null ? [topicId] : topics.map(t => t.id);
  const watchKey = watched.join(',');
  useEffect(() => {
    const offs = watched.map(id => watchContainer({ kind: 'topic', topicId: id }));
    return () => {
      for (const off of offs) off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the id list
  }, [watchKey]);

  // Leaving a topic: only its newest page stays cached (and persisted), unless the timeline kept the place
  // the reader scrolled up to (it reopens there, timeline/places.ts).
  useEffect(() => () => {
    if (topicId !== null && placeOf({ kind: 'topic', topicId }) === null) trimTopicMessages(qc, topicId);
  }, [qc, topicId]);

  // The URL's slug follows the channel's (§8.1); replaceState, no new history entry.
  useEffect(() => {
    if (!channel || channel.slug === '') return;
    const want = topicId === null ? links.channel(channel.id, channel.slug)
      : around !== null ? links.message(channel.id, topicId, around, channel.slug) : links.topic(channel.id, topicId, channel.slug);
    if (location.pathname !== want) history.replaceState(history.state, '', want + location.search + location.hash);
  }, [channel, topicId, around]);

  // The "全部" composer posts to the last topic viewed in this channel, else to 一般.
  useEffect(() => {
    if (topicId !== null) setPostTarget(channelId, topicId);
  }, [channelId, topicId, setPostTarget]);

  // Unread counts when the page opened: the unread line is drawn from them and stays put.
  const [unreadAtOpen] = useState(() => new Map(topics.map(t => [t.id, t.unread] as const)));
  if (unreadAtOpen.size === 0 && topics.length > 0) for (const t of topics) unreadAtOpen.set(t.id, t.unread);

  const paper = topic?.kind === 'paper' && topic.projectId !== null ? topic.projectId : null;
  const { data: project } = useQuery({ ...projectQuery(paper ?? 0), enabled: paper !== null, retry: false });
  const canAddFiles = project?.myRole === 'editor' || project?.myRole === 'owner';
  // §4.3 topicAccess: a paper topic also takes posts from the paper's commenters and up, in the channel or
  // not (a guest invited to the paper, a member outside its private channel), as the 讨论栏 does.
  const canPost = perms.canPost
    || (paper !== null && !(channel?.archived ?? false) && roleAtLeast(project?.myRole, 'commenter'));

  const source: TimelineSource = topicId !== null ? { kind: 'topic', topicId } : { kind: 'channel', channelId };
  const timelinePerms: TimelinePerms = useMemo(() => ({
    canPost: canPost && !(topic?.closed ?? false),
    canModerate: perms.admin,
    canPin: id => perms.canManageTopic(topicMap.get(id) ?? { createdBy: null }),
  }), [canPost, perms.admin, topic?.closed, topicMap, perms]);

  const topicMenu = useTopicMenu(topic, channel, perms);
  const channelMenu = useChannelMenu(channel, perms);

  const onReply = useCallback((m: Message) => {
    setEditing(null);
    setReply(m);
  }, []);
  const onEdit = useCallback((m: Message) => {
    setReply(null);
    setEditing(m);
  }, []);

  const lastOwnMessage = (): Message | null =>
    lastOwn(flatMessages(qc.getQueryData<MessagesData>(topicId !== null ? qk.messages(topicId) : qk.channelMessages(channelId))), me?.id ?? null);

  if (loading && !channel) return <div className="lt-topic-loading">{stall ? <StallNote stall={stall} /> : <Spinner size={20} />}</div>;
  if (!channel) {
    return (
      <div className="lt-topic-missing">
        <p>频道不存在，或者你没有权限查看。</p>
        <Button onClick={() => navigate(links.home())}>回到首页</Button>
      </div>
    );
  }
  if (topicId !== null && !topic && topicsQ.isSuccess) {
    return (
      <div className="lt-topic-missing">
        <p>这个话题不在 {channel.name} 里了。</p>
        <Button onClick={() => navigate(links.channel(channel.id, channel.slug))}>打开频道</Button>
      </div>
    );
  }

  const openTopics = topics.filter(t => !t.closed);
  const target = topicId ?? (postTarget !== undefined && openTopics.some(t => t.id === postTarget) ? postTarget : channel.generalTopicId);
  const targetTopic = topicMap.get(target) ?? null;

  let blocked: ReactNode = null;
  if (channel.archived) blocked = <span>这个频道已归档</span>;
  else if (topic?.closed) {
    blocked = (
      <>
        <span>这个话题已关闭</span>
        {perms.canManageTopic(topic) && <Button size="sm" onClick={() => void patchTopic(topic.id, { closed: false }).catch(e => toast({ message: String(e), kind: 'error' }))}>重新打开</Button>}
      </>
    );
  } else if (!canPost) {
    blocked = perms.canJoin
      ? <Button variant="primary" size="md" data-testid={T.channelJoin} onClick={() => setJoining(true)}>加入频道</Button>
      : <span>只有频道成员可以在这里发言</span>;
  }

  const onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files') || blocked) return;
    e.preventDefault();
    if (drag !== 'over') setDrag('over');
  };
  const dropTo = (e: DragEvent, where: 'message' | 'paper') => {
    e.preventDefault();
    setDrag('none');
    const files = [...e.dataTransfer.files];
    if (files.length === 0) return;
    if (where === 'message') composer.current?.addFiles(files);
    else if (paper !== null) for (const f of files) void uploadToPaper(paper, f);
  };

  const menu = topic ? topicMenu.items : channelMenu.items;
  const overlayRight = !wideRight;

  return (
    <div className="lt-topic-page" data-mobile={mobile || undefined}>
      <div className="lt-topic-main" onDragOver={onDragOver} onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag('none');
      }} onDrop={e => dropTo(e, 'message')}>
        <TopicHeader
          channel={channel}
          topic={topic}
          typingTopicIds={topicId !== null ? [topicId] : topics.map(t => t.id)}
          menu={menu}
          mobile={mobile}
          onOpenDrawer={bp === 'tablet' ? () => setDrawerOpen(true) : undefined}
          onBack={mobile ? () => navigate(links.channel(channel.id, channel.slug)) : undefined}
          backCount={mobile ? topics.filter(t => t.id !== topicId).reduce((n, t) => n + t.unread, 0) : 0}
        />
        {topic && <PinnedBar topic={topic} onJump={id => {
          const el = document.querySelector(`[data-mid="${id}"]`);
          if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          else navigate(links.message(channel.id, topic.id, id, channel.slug));
        }} />}
        <NotifyPromptBanner />
        <Timeline
          source={source}
          around={around}
          variant="bubble"
          channelId={channel.id}
          topics={topicMap}
          perms={timelinePerms}
          paper={paper !== null ? { projectId: paper, canAddFiles } : null}
          mobile={mobile}
          unreadAtOpen={unreadAtOpen}
          onReply={onReply}
          onEdit={onEdit}
          controllerRef={controller}
          onLeaveAround={topicId !== null ? () => navigate(links.topic(channel.id, topicId, channel.slug)) : undefined}
          empty={topic ? '还没有消息，说点什么吧' : '这个频道还没有消息'}
          postTopic={topicId === null ? { id: target, title: targetTopic?.title ?? '一般' } : null}
        />
        <div ref={composerArea}>
          <Composer
            ref={composer}
            variant="full"
            topicId={target}
            topicChoices={topicId === null && openTopics.length > 0 ? { topics: openTopics, onPick: id => setPostTarget(channelId, id) } : null}
            targetTitle={targetTopic?.title ?? '一般'}
            draftKey={topicId !== null ? `t:${topicId}` : `c:${channelId}`}
            channelId={channel.id}
            reply={reply}
            onCancelReply={() => setReply(null)}
            editing={editing}
            onCancelEdit={() => setEditing(null)}
            quote={null}
            onClearQuote={() => {}}
            blocked={blocked}
            paper={paper !== null && project ? { projectId: paper } : null}
            onSent={() => controller.current?.scrollToBottom(true)}
            lastOwnMessage={lastOwnMessage}
            onEditLast={onEdit}
          />
        </div>
        {drag === 'over' && (
          <div className="lt-drop" onDragOver={e => e.preventDefault()}>
            <div className="lt-drop-card" onDragOver={e => e.preventDefault()} onDrop={e => dropTo(e, 'message')}>作为附件发送</div>
            {paper !== null && canAddFiles && (
              <div className="lt-drop-card" onDragOver={e => e.preventDefault()} onDrop={e => dropTo(e, 'paper')}>加入论文 · figures/</div>
            )}
          </div>
        )}
      </div>
      {rightOpen && (
        <RightColumn channel={channel} topic={topic} overlay={overlayRight} onClose={() => setRightOpen(false)} />
      )}
      {topic ? topicMenu.dialogs : channelMenu.dialogs}
      {joining && <JoinChannelDialog channel={channel} onClose={() => setJoining(false)} />}
    </div>
  );
}

/** Drop on "加入论文 · figures/": straight into the paper (#59, WP3's endpoint). */
async function uploadToPaper(projectId: number, file: File, overwrite = false): Promise<void> {
  const form = new FormData();
  form.set('file', file, file.name);
  form.set('dir', 'figures');
  if (overwrite) form.set('overwrite', '1');
  try {
    const { file: entry } = await api('POST /api/projects/:projectId/upload', { projectId }, form);
    toast({ message: `已加入论文：${entry.path}`, kind: 'success' });
  } catch (e) {
    if (e instanceof HttpError && e.code === 'conflict' && !overwrite) {
      toast({ message: `论文里已有 figures/${file.name}`, action: { label: '覆盖', onClick: () => void uploadToPaper(projectId, file, true) } });
      return;
    }
    toast({ message: e instanceof Error ? e.message : '上传失败', kind: 'error' });
  }
}
