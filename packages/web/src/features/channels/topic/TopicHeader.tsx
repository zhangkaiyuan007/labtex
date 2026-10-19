// Channel header, 48 high (DESIGN §2.3 频道头): icon 32, title 16/24, a context subtitle that becomes
// "张三 正在输入…" while someone types, and on the right [打开论文] (paper topics), 🔍, 👥 N, ⓘ and ⋯.
// The pinned bar (40) sits under it when the topic has a pinned message.

import type { Channel, Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Info, Menu as MenuIcon, MoreHorizontal, Pin, Search, Users, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { stripMarkdown } from '../../../app/notify.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Badge } from '../../../app/ui/Badge.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { formatElapsed } from '../../../app/format.ts';
import { useHoverPrefetch } from '../data/prefetch.ts';
import { compileQuery, messageQuery, projectQuery } from '../data/queries.ts';
import { hiddenPin, hidePin, useChannelsStore, useTypingUsers } from '../store.ts';
import { ChannelAvatar, TopicIcon } from '../ui/icons.tsx';
import { editorsOf, usePaperPresence } from '../ui/hooks.ts';

function useTypingLine(topicIds: readonly number[]): string | null {
  const typing = useChannelsStore(s => s.typing);
  const users = useSession(s => s.users);
  const me = useSession(s => s.me?.id ?? null);
  const ids = [...new Set(topicIds.flatMap(id => Object.keys(typing[id] ?? {}).map(Number)))].filter(id => id !== me);
  if (ids.length === 0) return null;
  const names = ids.map(id => users.get(id)?.displayName ?? '某人');
  return names.length === 1 ? `${names[0]} 正在输入…` : `${names.slice(0, 2).join('、')}${names.length > 2 ? ` 等 ${names.length} 人` : ''} 正在输入…`;
}

/**
 * "26 条消息 · 3 人参与" (DESIGN §2.3). A topic whose only rows are system chips ("张伟 关闭了话题") has no last
 * message, and says so as its topic-panel row does, instead of "1 条消息 · 0 人参与" (the server's count
 * includes system rows).
 */
export function messageCountText(topic: Pick<Topic, 'lastMessage' | 'messageCount' | 'participantCount'>): string {
  if (topic.lastMessage === null) return '还没有消息';
  return `${topic.messageCount} 条消息 · ${topic.participantCount} 人参与`;
}

function PaperSubtitle({ topic }: { topic: Topic & { projectId: number } }) {
  const presence = usePaperPresence(topic.projectId);
  const restricted = presence?.users === null;
  const { data: project } = useQuery({ ...projectQuery(topic.projectId), retry: false, enabled: !restricted });
  const { data: compile } = useQuery({ ...compileQuery(topic.projectId), retry: false, enabled: !restricted });
  const main = project?.files.find(f => f.id === project.settings.mainFileId)?.path.split('/').pop();
  const editing = restricted ? presence.userCount : editorsOf(presence).length;
  const build = compile?.build ?? null;
  const parts: ReactNode[] = [];
  if (main) parts.push(<span key="main" lang="en">{main}</span>);
  if (editing > 0) parts.push(<span key="live" className="lt-th-live"><span className="lt-live-dot" aria-hidden="true" /> {editing} 人在编辑</span>);
  if (build && build.stage === 'full') {
    parts.push(build.outcome === 'ok'
      ? <span key="build">上次编译 {formatElapsed(Date.now() - build.finishedAt)}前 ✓</span>
      : <span key="build" className="lt-th-failed">✖ 编译失败</span>);
  } else if (topic.compileStatus === 'failed' || topic.compileStatus === 'errors') {
    parts.push(<span key="build" className="lt-th-failed">✖ 编译失败</span>);
  }
  if (parts.length === 0) return <>{topic.lastMessage === null ? '还没有消息' : `${topic.messageCount} 条消息`}</>;
  return <>{parts.flatMap((p, i) => (i === 0 ? [p] : [<span key={`s${i}`} aria-hidden="true"> · </span>, p]))}</>;
}

export interface TopicHeaderProps {
  channel: Channel;
  topic: Topic | null;
  /** Topics whose typing indicators count ("全部": all of the channel's). */
  typingTopicIds: readonly number[];
  menu: MenuEntry[];
  mobile: boolean;
  /** Tablet: the left column is a drawer opened from here. */
  onOpenDrawer?: () => void;
  onBack?: () => void;
  backCount?: number;
}

export function TopicHeader({ channel, topic, typingTopicIds, menu, mobile, onOpenDrawer, onBack, backCount = 0 }: TopicHeaderProps) {
  const toggleRight = useChannelsStore(s => s.toggleRight);
  const setRightTab = useChannelsStore(s => s.setRightTab);
  const typing = useTypingLine(typingTopicIds);
  const paper = topic?.kind === 'paper' && topic.projectId !== null ? (topic as Topic & { projectId: number }) : null;
  const hover = useHoverPrefetch(paper?.projectId ?? null);
  const subtitle: ReactNode = typing ? <span className="lt-th-typing">{typing}</span>
    : paper ? <PaperSubtitle topic={paper} />
    : topic ? messageCountText(topic)
    : `${channel.memberCount} 位成员${channel.liveProjectIds.length > 0 ? ` · ${channel.liveProjectIds.length} 篇论文正在编辑` : ''}`;
  return (
    <header className="lt-th" data-mobile={mobile || undefined}>
      {onBack && (
        <span className="lt-th-back">
          <IconButton label="返回" icon={<ArrowLeft />} size="md" round onClick={onBack} />
          {backCount > 0 && <Badge count={backCount} className="lt-th-back-badge" />}
        </span>
      )}
      {onOpenDrawer && <IconButton label="频道列表" icon={<MenuIcon />} size="md" onClick={onOpenDrawer} />}
      {topic ? <TopicIcon topic={topic} size={32} /> : <ChannelAvatar id={channel.id} name={channel.name} size={32} />}
      <div className="lt-th-text">
        <h1 className="lt-th-title">{topic ? topic.title : channel.name}</h1>
        <div className="lt-th-sub" aria-live="polite">{subtitle}</div>
      </div>
      <div className="lt-th-actions">
        {paper && !mobile && (
          <Button variant="primary" size="md" {...hover} onClick={() => navigate(links.project(paper.projectId))}>打开论文</Button>
        )}
        <IconButton label="搜索" icon={<Search />} size="md" shortcut="Mod+F" onClick={() => toggleRight('search')} />
        {!mobile && (
          <IconButton label={`成员 ${channel.memberCount}`} icon={<Users />} size="md" onClick={() => setRightTab('members')}>
            {channel.memberCount}
          </IconButton>
        )}
        <IconButton label="信息" icon={<Info />} size="md" onClick={() => toggleRight('info')} />
        {menu.length > 0 && (
          <Menu items={menu} label="更多" placement="bottom-end">
            <IconButton label="更多" icon={<MoreHorizontal />} size="md" />
          </Menu>
        )}
      </div>
    </header>
  );
}

/** "📌 置顶 · 本周分工…" (DESIGN §2.3 置顶条): click jumps; ✕ hides it for me until the pin changes. */
export function PinnedBar({ topic, onJump }: { topic: Topic; onJump(messageId: number): void }) {
  const id = topic.pinnedMessageId;
  const [hidden, setHidden] = useState(() => (id !== null ? hiddenPin(topic.id) === id : false));
  const { data } = useQuery({ ...messageQuery(id ?? 0), enabled: id !== null && !hidden, staleTime: 60_000 });
  if (id === null || hidden || (hiddenPin(topic.id) === id)) return null;
  const text = data ? (data.message.deleted ? '此消息已删除' : stripMarkdown(data.message.body) || '[附件]') : '…';
  return (
    <div className="lt-pinned">
      <button type="button" className="lt-pinned-main" onClick={() => onJump(id)}>
        <Pin className="lt-pinned-icon" aria-hidden="true" />
        <span className="lt-pinned-label">置顶 · </span>
        <span className="lt-pinned-text">{text}</span>
      </button>
      <IconButton label="隐藏置顶" icon={<X />} size="xs" onClick={() => {
        hidePin(topic.id, id);
        setHidden(true);
      }} />
    </div>
  );
}
