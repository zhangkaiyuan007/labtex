// Left column state ② (DESIGN §2.2): the channel's topic panel, pushed in from the right. "≡ 全部消息"
// first, then 一般, pinned topics, the rest (papers someone is editing first, then by activity), and the
// collapsed groups 已解决 / 已关闭. Rows follow DESIGN §4.2: the second line shows who edits which
// section, else who is typing, else the last message. A paper row prefetches the workspace after 150 ms
// of hovering (ARCH §8.13). Alt+click previews a topic in a popover without marking it read.

import type { Channel, ProjectPresence, Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Lock, MoreHorizontal, Plus, Search, X as XIcon } from 'lucide-react';
import { useState, type MouseEvent, type ReactNode } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Badge } from '../../../app/ui/Badge.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Menu } from '../../../app/ui/Menu.tsx';
import { Popover } from '../../../app/ui/Popover.tsx';
import { Skeleton } from '../../../app/ui/Skeleton.tsx';
import { StallNote, useLoadStall } from '../ui/stall.tsx';
import { useHoverPrefetch } from '../data/prefetch.ts';
import { myProjectsQuery, useLive, useTopics } from '../data/queries.ts';
import { listTime } from '../format.ts';
import { useChannelsStore, useTypingUsers } from '../store.ts';
import { Timeline } from '../timeline/Timeline.tsx';
import { NewTopicDialog } from '../ui/dialogs.tsx';
import { editorsOf, sectionShort } from '../ui/hooks.ts';
import { ChannelAvatar, TopicIcon } from '../ui/icons.tsx';
import { channelPerms, useChannelMenu } from '../ui/menus.tsx';

export interface OrderedTopics { main: Topic[]; resolved: Topic[]; closed: Topic[] }

/** ARCH §8.8 topic order. `editing` = project ids someone is editing right now. */
export function orderTopics(topics: readonly Topic[], editing: ReadonlySet<number>): OrderedTopics {
  const activity = (t: Topic) => t.lastMessageAt ?? t.createdAt;
  const live = (t: Topic) => (t.kind === 'paper' && t.projectId !== null && editing.has(t.projectId) ? 1 : 0);
  const open = topics.filter(t => !t.closed && !t.resolved);
  const general = open.filter(t => t.kind === 'general');
  const pinned = open.filter(t => t.kind !== 'general' && t.pinned).sort((a, b) => activity(b) - activity(a));
  const rest = open.filter(t => t.kind !== 'general' && !t.pinned).sort((a, b) => live(b) - live(a) || activity(b) - activity(a) || b.id - a.id);
  return {
    main: [...general, ...pinned, ...rest],
    resolved: topics.filter(t => t.resolved && !t.closed).sort((a, b) => activity(b) - activity(a)),
    closed: topics.filter(t => t.closed).sort((a, b) => activity(b) - activity(a)),
  };
}

function SecondLine({ topic, presence }: { topic: Topic; presence: ProjectPresence | undefined }) {
  const users = useSession(s => s.users);
  const me = useSession(s => s.me?.id ?? null);
  const typing = useTypingUsers(topic.id).filter(id => id !== me);
  const editors = editorsOf(presence);
  if (editors.length > 0) {
    const shown = editors.slice(0, 2);
    return (
      <span className="lt-tp-line2" data-kind="editing">
        <span className="lt-tp-pencil" aria-hidden="true">✎</span>
        {shown.map((u, i) => (
          <span key={u.userId}>
            {i > 0 && ' · '}
            <span className="lt-tp-who" data-ucolor={u.colorIndex}>{u.name}</span>
            {sectionShort(u) && <span className="lt-tp-sec"> {sectionShort(u)}</span>}
          </span>
        ))}
        {editors.length > shown.length && <span className="lt-tp-sec"> +{editors.length - shown.length}</span>}
      </span>
    );
  }
  if (typing.length > 0) {
    return <span className="lt-tp-line2" data-kind="typing">{users.get(typing[0]!)?.displayName ?? '某人'}{typing.length > 1 ? ` 等 ${typing.length} 人` : ''} 正在输入…</span>;
  }
  if (topic.lastMessage) {
    const author = topic.lastMessage.authorId !== null ? users.get(topic.lastMessage.authorId)?.displayName : null;
    return (
      <span className="lt-tp-line2">
        {author && <span className="lt-tp-author">{author}：</span>}
        {topic.lastMessage.preview}
      </span>
    );
  }
  return <span className="lt-tp-line2" data-kind="empty">还没有消息</span>;
}

export function TopicListItem({ topic, channel, selected, presence, canSeeFailures }: {
  topic: Topic; channel: Channel; selected: boolean; presence: ProjectPresence | undefined; canSeeFailures: boolean;
}) {
  const hover = useHoverPrefetch(topic.kind === 'paper' ? topic.projectId : null);   // the hook checks the reader's role
  const [preview, setPreview] = useState(false);
  const live = editorsOf(presence).length > 0;
  const href = links.topic(channel.id, topic.id, channel.slug);
  const onClick = (e: MouseEvent) => {
    if (e.altKey) {
      e.preventDefault();
      setPreview(true);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(href);
  };
  const row = (
    <a
      href={href}
      className="lt-tp-row"
      data-selected={selected || undefined}
      data-unread={topic.unread > 0 || undefined}
      data-resolved={topic.resolved || undefined}
      data-testid={T.topic(topic.id)}
      aria-current={selected ? 'page' : undefined}
      onClick={onClick}
      {...hover}
    >
      <span className="lt-icon-wrap lt-tp-icon">
        <TopicIcon topic={topic} size={20} />
        {live && <span className="lt-live-dot" aria-label="有人正在编辑" />}
      </span>
      <span className="lt-tp-text">
        <span className="lt-tp-line1">
          <span className="lt-tp-title">{topic.resolved && '✔ '}{topic.title}</span>
          {topic.closed && <Lock className="lt-tp-state" aria-label="已关闭" />}
          {canSeeFailures && (topic.compileStatus === 'failed' || topic.compileStatus === 'errors') && (
            <XIcon className="lt-tp-state" data-danger="" aria-label="编译失败" />
          )}
          <span className="lt-tp-time">{listTime(topic.lastMessageAt)}</span>
        </span>
        <span className="lt-tp-line2-wrap">
          <SecondLine topic={topic} presence={presence} />
          <Badge count={topic.unread} label={`${topic.unread} 条未读`} />
        </span>
      </span>
    </a>
  );
  if (!preview) return row;
  return (
    <Popover open onOpenChange={o => { if (!o) setPreview(false); }} placement="right-start" width={360} label={`预览 ${topic.title}`}
             content={<TopicPreview topic={topic} channel={channel} />}>
      {row}
    </Popover>
  );
}

/** Alt+click: the topic's newest messages, read-only, without moving the read mark (DESIGN §4.2). */
function TopicPreview({ topic, channel }: { topic: Topic; channel: Channel }) {
  const topics = new Map([[topic.id, topic]]);
  return (
    <div className="lt-tp-preview">
      <Timeline source={{ kind: 'topic', topicId: topic.id }} around={null} variant="compact" channelId={channel.id} topics={topics}
                perms={{ canPost: false, canModerate: false, canPin: () => false }} paper={null} mobile={false}
                unreadAtOpen={new Map()} onReply={() => {}} onEdit={() => {}} markRead={false} />
    </div>
  );
}

function Group({ label, topics, render }: { label: string; topics: Topic[]; render(t: Topic): ReactNode }) {
  const [open, setOpen] = useState(false);
  if (topics.length === 0) return null;
  return (
    <li className="lt-tp-group">
      <button type="button" className="lt-tp-group-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <ChevronRight className="lt-side-chevron" data-open={open || undefined} aria-hidden="true" />
        {label}（{topics.length}）
      </button>
      {open && <ul className="lt-tp-list">{topics.map(t => <li key={t.id}>{render(t)}</li>)}</ul>}
    </li>
  );
}

export function TopicPanel({ channel, topicId, onBack, mobile }: { channel: Channel; topicId: number | null; onBack(): void; mobile: boolean }) {
  const me = useSession(s => s.me);
  const { data: topics, isPending, fetchStatus } = useTopics(channel.id);
  const stall = useLoadStall(isPending && !topics, fetchStatus === 'paused');
  const { data: live } = useLive();
  const { data: mine } = useQuery(myProjectsQuery());
  const toggleRight = useChannelsStore(s => s.toggleRight);
  const [creating, setCreating] = useState(false);
  const perms = channelPerms(channel, me);
  const menu = useChannelMenu(channel, perms);
  const presenceOf = new Map((live ?? []).map(p => [p.projectId, p] as const));
  const editing = new Set((live ?? []).filter(p => editorsOf(p).length > 0).map(p => p.projectId));
  const ordered = orderTopics(topics ?? [], editing);
  const roles = new Map((mine ?? []).map(p => [p.id, p.myRole] as const));
  const unreadAll = (topics ?? []).reduce((n, t) => n + t.unread, 0);
  const render = (t: Topic) => (
    <TopicListItem topic={t} channel={channel} selected={t.id === topicId}
                   presence={t.projectId !== null ? presenceOf.get(t.projectId) : undefined}
                   canSeeFailures={t.projectId !== null && (roles.get(t.projectId) === 'editor' || roles.get(t.projectId) === 'owner')} />
  );
  return (
    <div className="lt-tp" data-mobile={mobile || undefined}>
      <header className="lt-tp-head">
        <IconButton label="返回频道列表" icon={<ArrowLeft />} size="md" round onClick={onBack} />
        {mobile && <ChannelAvatar id={channel.id} name={channel.name} size={28} />}
        <h2 className="lt-tp-name">{channel.name}</h2>
        <IconButton label="搜索" icon={<Search />} size="md" round onClick={() => {
          navigate(links.channel(channel.id, channel.slug));
          toggleRight('search');
        }} />
        {perms.canPost && <IconButton label="新话题" icon={<Plus />} size="md" round data-testid={T.topicNew} onClick={() => setCreating(true)} />}
        {menu.items.length > 0 && (
          <Menu items={menu.items} label="频道操作" placement="bottom-end">
            <IconButton label="更多" icon={<MoreHorizontal />} size="md" round />
          </Menu>
        )}
      </header>
      <div className="lt-tp-scroll">
        <a href={links.channel(channel.id, channel.slug) + (mobile ? '#all' : '')} className="lt-tp-all" data-selected={topicId === null && !mobile ? '' : undefined}
           data-testid={T.topicAll} onClick={e => {
             if (e.metaKey || e.ctrlKey) return;
             e.preventDefault();
             if (mobile) location.hash = 'all';
             else navigate(links.channel(channel.id, channel.slug));
           }}>
          <span className="lt-tp-all-icon" aria-hidden="true">≡</span>
          <span className="lt-tp-all-label">全部消息</span>
          <Badge count={unreadAll} label={`${unreadAll} 条未读`} />
        </a>
        {isPending && !topics ? (stall ? <StallNote stall={stall} /> : <Skeleton lines={5} lineHeight={48} />) : (
          <ul className="lt-tp-list">
            {ordered.main.map(t => <li key={t.id}>{render(t)}</li>)}
            <Group label="已解决" topics={ordered.resolved} render={render} />
            <Group label="已关闭" topics={ordered.closed} render={render} />
          </ul>
        )}
      </div>
      {creating && <NewTopicDialog channelId={channel.id} onClose={() => setCreating(false)} />}
      {menu.dialogs}
    </div>
  );
}
