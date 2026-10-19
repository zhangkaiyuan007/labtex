// The 64px strip (DESIGN §2.2 states ② and ③): LIVE paper tiles with their red dot, a rule, the channel
// squircles with unread badges and the selected bar, the signed-in user. In state ③ (collapsed) it also
// has ⇥ and 🔍 on top. Every cell has a hover card (100 ms in, 500 ms out): for papers the three Twitch
// lines "主稿 v3 · §3.2 / channel and last message / ● 3 人在编辑 | 最近编译 12 秒前 ✓".

import type { Channel, Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { ChevronsRight, Search } from 'lucide-react';
import { useRef, type MouseEvent } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Badge } from '../../../app/ui/Badge.tsx';
import { HoverCard } from '../../../app/ui/HoverCard.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { useHoverPrefetch } from '../data/prefetch.ts';
import { compileQuery, useChannels } from '../data/queries.ts';
import { ago } from '../format.ts';
import { useChannelsStore } from '../store.ts';
import { sectionText, useRevealCurrent } from '../ui/hooks.ts';
import { ChannelAvatar, DocTile } from '../ui/icons.tsx';
import { liveTarget, useLiveEntries, type LiveEntry } from './LivePapers.tsx';

function LiveCard({ entry }: { entry: LiveEntry }) {
  const p = entry.presence;
  const { data: channels } = useChannels();
  const { data: topics } = useQuery<Topic[]>({ queryKey: qk.topics(p.channelId), enabled: false });
  const { data: compile } = useQuery({ ...compileQuery(p.projectId), staleTime: 60_000, retry: false });
  const users = useSession(s => s.users);
  const lead = entry.editors[0];
  const last = topics?.find(t => t.id === p.topicId)?.lastMessage ?? null;
  const channel = channels?.find(c => c.id === p.channelId);
  const b = compile?.build;
  return (
    <div className="lt-rail-card">
      <div className="lt-rail-card-1">{p.projectName}{lead && sectionText(lead) ? ` · ${sectionText(lead).split(' ')[0]}` : ''}</div>
      <div className="lt-rail-card-2">
        {channel ? `# ${channel.name}` : ''}
        {last && <>{channel ? ' · ' : ''}{last.authorId !== null ? `${users.get(last.authorId)?.displayName ?? '某人'}：` : ''}{last.preview}</>}
      </div>
      <div className="lt-rail-card-3">
        <span className="lt-live-dot" aria-hidden="true" /> {entry.count} 人在编辑
        {b && <> | 最近编译 {ago(b.finishedAt)} {b.outcome === 'ok' ? '✓' : '✖'}</>}
      </div>
    </div>
  );
}

function LiveCell({ entry }: { entry: LiveEntry }) {
  const me = useSession(s => s.me?.id ?? null);
  const hover = useHoverPrefetch(entry.restricted ? null : entry.presence.projectId);
  const href = entry.restricted ? undefined : liveTarget(entry, me);
  const cell = (
    <a className="lt-rail-cell" href={href} aria-label={`${entry.presence.projectName}，${entry.count} 人正在编辑`}
       data-testid={T.livePaper(entry.presence.projectId)} {...hover}
       onClick={(e: MouseEvent) => {
         if (!href || e.metaKey || e.ctrlKey) return;
         e.preventDefault();
         navigate(href);
       }}>
      <span className="lt-icon-wrap">
        <DocTile projectId={entry.presence.projectId} title={entry.presence.projectName} size={40} />
        <span className="lt-live-dot" aria-hidden="true" />
      </span>
    </a>
  );
  if (entry.restricted) return cell;
  return <HoverCard content={<LiveCard entry={entry} />} placement="right-start" label={entry.presence.projectName}>{cell}</HoverCard>;
}

function ChannelCell({ channel, selected, onSelect }: { channel: Channel; selected: boolean; onSelect(c: Channel, e: MouseEvent): void }) {
  return (
    <HoverCard placement="right-start" label={channel.name} content={(
      <div className="lt-rail-card">
        <div className="lt-rail-card-1">{channel.name}</div>
        <div className="lt-rail-card-2">{channel.recentTopics.map(t => t.title).join(' · ') || channel.description || '还没有消息'}</div>
        {channel.liveProjectIds.length > 0 && <div className="lt-rail-card-3"><span className="lt-live-dot" aria-hidden="true" /> {channel.liveProjectIds.length} 篇在写</div>}
      </div>
    )}>
      <a className="lt-rail-cell" href={links.channel(channel.id, channel.slug)} data-selected={selected || undefined}
         aria-current={selected ? 'page' : undefined} data-testid={T.channel(channel.id)}
         aria-label={`${channel.name}${channel.unread > 0 ? `，${channel.unread} 条未读` : ''}`}
         onClick={e => onSelect(channel, e)}>
        <span className="lt-rail-bar" aria-hidden="true" />
        <span className="lt-icon-wrap">
          <ChannelAvatar id={channel.id} name={channel.name} size={40} />
          {channel.mentions > 0 ? <Badge variant="mention" className="lt-rail-badge" />
            : <Badge count={channel.unread} variant={channel.notify === 'none' ? 'muted' : 'default'} className="lt-rail-badge" />}
        </span>
      </a>
    </HoverCard>
  );
}

export function Rail({ channelId, collapsed, onExpand, onSelect }: {
  channelId: number | null;
  /** State ③: ⇥ and 🔍 on top. */
  collapsed: boolean;
  onExpand?: () => void;
  onSelect(c: Channel, e: MouseEvent): void;
}) {
  const { data: channels } = useChannels();
  const live = useLiveEntries();
  const me = useSession(s => s.me);
  const openSwitcher = useChannelsStore(s => s.setSwitcherOpen);
  const scroller = useRef<HTMLDivElement>(null);
  // With many channels the selected one may sit below the fold: bring it into the strip.
  useRevealCurrent(scroller, `${channelId}:${channels?.length ?? 0}`);
  return (
    <nav className="lt-rail" aria-label="频道">
      {collapsed && (
        <>
          <div className="lt-rail-top">
            <IconButton label="展开侧栏" icon={<ChevronsRight />} size="md" round tooltipPlacement="right" onClick={onExpand} />
          </div>
          <div className="lt-rail-search">
            <IconButton label="搜索" icon={<Search />} size="md" round tooltipPlacement="right" shortcut="Mod+K" onClick={() => openSwitcher(true)} />
          </div>
        </>
      )}
      <div className="lt-rail-scroll" ref={scroller}>
        {live.length > 0 && (
          <>
            {live.slice(0, 5).map(e => <LiveCell key={e.presence.projectId} entry={e} />)}
            <div className="lt-rail-rule" role="separator" />
          </>
        )}
        {(channels ?? []).filter(c => !c.archived || c.myRole !== null).map(c => (
          <ChannelCell key={c.id} channel={c} selected={c.id === channelId} onSelect={onSelect} />
        ))}
      </div>
      {me && (
        <div className="lt-rail-me">
          <a href={links.settings()} aria-label="个人设置" onClick={e => { e.preventDefault(); navigate(links.settings()); }}>
            <Avatar user={{ name: me.displayName, colorIndex: me.colorIndex }} size={32} online={me.online} />
          </a>
        </div>
      )}
    </nav>
  );
}
