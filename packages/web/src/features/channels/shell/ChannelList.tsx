// Left column state ① (DESIGN §2.2): group header, the search field that opens ⌘K, the folder tabs
// 全部 / 未读 / @我, "正在编辑", the channel list, and the signed-in user. Channels are ordered by the
// admins' position, then by the latest activity (ARCH §8.8); the second line shows "N 篇在写" and the 3
// most recently active topics.

import type { Channel } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { BellOff, ChevronDown, ChevronsLeft, FileText, Plus, Search, Settings } from 'lucide-react';
import { useRef, useState, type MouseEvent } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { signOut, useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Badge } from '../../../app/ui/Badge.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { formatShortcut, isMacPlatform } from '../../../app/ui/shortcut.ts';
import { Skeleton } from '../../../app/ui/Skeleton.tsx';
import { StallNote, useLoadStall } from '../ui/stall.tsx';
import { myProjectsQuery, useChannels } from '../data/queries.ts';
import { listTime } from '../format.ts';
import { useChannelsStore, type FolderTab } from '../store.ts';
import { NewChannelDialog } from '../ui/dialogs.tsx';
import { useRevealCurrent } from '../ui/hooks.ts';
import { ChannelAvatar } from '../ui/icons.tsx';
import { LivePapers, LiveStrip } from './LivePapers.tsx';

export function folderFilter(tab: FolderTab): (c: Channel) => boolean {
  if (tab === 'unread') return c => c.unread > 0;
  if (tab === 'mentions') return c => c.mentions > 0;
  return () => true;
}

/** Screen-reader label (DESIGN §4.1): "acl-2027，5 条未读，1 篇论文正在编辑". */
export function channelAriaLabel(c: Channel): string {
  const parts = [c.name];
  if (c.mentions > 0) parts.push(`${c.mentions} 条提到你`);
  if (c.unread > 0) parts.push(`${c.unread} 条未读`);
  if (c.liveProjectIds.length > 0) parts.push(`${c.liveProjectIds.length} 篇论文正在编辑`);
  return parts.join('，');
}

export function ChannelListItem({ channel, selected, onOpen }: { channel: Channel; selected: boolean; onOpen(c: Channel, e: MouseEvent): void }) {
  const muted = channel.notify === 'none';
  const live = channel.liveProjectIds.length;
  return (
    <a
      href={links.channel(channel.id, channel.slug)}
      className="lt-ch-row"
      data-selected={selected || undefined}
      data-muted={muted || undefined}
      data-unread={channel.unread > 0 || undefined}
      data-testid={T.channel(channel.id)}
      aria-label={channelAriaLabel(channel)}
      aria-current={selected ? 'page' : undefined}
      onClick={e => onOpen(channel, e)}
    >
      <ChannelAvatar id={channel.id} name={channel.name} size={40} />
      <span className="lt-ch-text">
        <span className="lt-ch-line1">
          <span className="lt-ch-name">{channel.name}</span>
          {muted && <BellOff className="lt-ch-muted" aria-hidden="true" />}
          <span className="lt-ch-time">{listTime(channel.lastMessageAt)}</span>
        </span>
        <span className="lt-ch-line2">
          <span className="lt-ch-topics">
            {live > 0 && <span className="lt-ch-live"><span className="lt-live-dot" aria-hidden="true" />{live} 篇在写</span>}
            {live > 0 && channel.recentTopics.length > 0 && ' · '}
            {channel.recentTopics.map((t, i) => (
              <span key={t.id} data-unread={t.unread > 0 || undefined}>{i > 0 ? ' · ' : ''}{t.title}</span>
            ))}
            {channel.myRole === null && live === 0 && channel.recentTopics.length === 0 && <span>未加入</span>}
          </span>
          <span className="lt-ch-badges">
            {channel.mentions > 0 && <Badge variant="mention" label={`${channel.mentions} 条提到你`} />}
            <Badge count={channel.unread} variant={muted ? 'muted' : 'default'} label={`${channel.unread} 条未读`} />
          </span>
        </span>
      </span>
    </a>
  );
}

/** Folder tabs, 36 high, with the sliding selection pill (DESIGN §2.2). */
export function FolderTabs({ channels }: { channels: readonly Channel[] }) {
  const folder = useChannelsStore(s => s.folder);
  const setFolder = useChannelsStore(s => s.setFolder);
  const unread = channels.filter(c => c.unread > 0).length;
  const mentions = channels.filter(c => c.mentions > 0).length;
  const tabs: Array<{ value: FolderTab; label: string; count: number }> = [
    { value: 'all', label: '全部', count: 0 },
    { value: 'unread', label: '未读', count: unread },
    { value: 'mentions', label: '@我', count: mentions },
  ];
  return (
    <div className="lt-folders" role="tablist" aria-label="频道筛选" data-active={folder}>
      {tabs.map((t, i) => (
        <button key={t.value} type="button" role="tab" aria-selected={folder === t.value} className="lt-folder"
                title={`${t.label}（${formatShortcut(`Ctrl+Shift+${i + 1}`).join('+')}）`} onClick={() => setFolder(t.value)}>
          {t.label}
          {t.count > 0 && <span className="lt-folder-badge">{t.count > 99 ? '99+' : t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function GroupHeader({ onCollapse }: { onCollapse?: () => void }) {
  const groupName = useSession(s => s.publicSettings?.site.groupName ?? 'labtex');
  const me = useSession(s => s.me);
  const items: MenuEntry[] = [
    { id: 'projects', label: '全部论文', onSelect: () => navigate(links.projects()) },
    { id: 'settings', label: '个人设置', onSelect: () => navigate(links.settings()) },
    ...(me?.siteRole === 'admin' ? [{ id: 'admin', label: '管理', onSelect: () => navigate(links.admin()) }] : []),
    { type: 'separator' },
    { id: 'signout', label: '退出登录', onSelect: () => void signOut() },
  ];
  return (
    <header className="lt-side-head">
      <Menu items={items} label="课题组">
        <button type="button" className="lt-group-btn">
          <span className="lt-group-icon" aria-hidden="true">{(Array.from(groupName)[0] ?? 'L').toUpperCase()}</span>
          <span className="lt-group-name">{groupName}</span>
          {/* The menu (全部论文, 设置, 管理, 退出登录) had no sign of being one. */}
          <ChevronDown className="lt-group-chevron" aria-hidden="true" />
        </button>
      </Menu>
      {onCollapse && <IconButton label="收起侧栏" icon={<ChevronsLeft />} size="md" round onClick={onCollapse} />}
    </header>
  );
}

export function SearchField() {
  const open = useChannelsStore(s => s.setSwitcherOpen);
  return (
    <div className="lt-side-search-wrap">
      <button type="button" className="lt-side-search" onClick={() => open(true)}>
        <Search aria-hidden="true" />
        <span>搜索</span>
        <kbd>{formatShortcut('Mod+K').join(isMacPlatform() ? '' : '+')}</kbd>
      </button>
    </div>
  );
}

export function UserFooter() {
  const me = useSession(s => s.me);
  if (!me) return null;
  return (
    <footer className="lt-side-foot">
      <Avatar user={{ name: me.displayName, colorIndex: me.colorIndex }} size={32} online={me.online} />
      <span className="lt-side-foot-text">
        <span className="lt-side-foot-name">{me.displayName}</span>
        <span className="lt-side-foot-status">{me.online ? '在线' : '离线'}</span>
      </span>
      <IconButton label="个人设置" icon={<Settings />} size="md" round onClick={() => navigate(links.settings())} />
    </footer>
  );
}

export function ChannelList({ channelId, mobile, onCollapse, onOpen }: {
  channelId: number | null; mobile: boolean; onCollapse?: () => void; onOpen(c: Channel, e: MouseEvent): void;
}) {
  const { data, isPending, fetchStatus } = useChannels();
  const stall = useLoadStall(isPending && !data, fetchStatus === 'paused');
  const { data: papers } = useQuery(myProjectsQuery());
  const scroller = useRef<HTMLDivElement>(null);
  useRevealCurrent(scroller, `${channelId}:${data?.length ?? 0}`);
  const folder = useChannelsStore(s => s.folder);
  const me = useSession(s => s.me);
  const canCreate = useSession(s => s.me?.siteRole === 'admin' || (s.me?.siteRole === 'member' && (s.publicSettings?.limits.membersCanCreateChannels ?? true)));
  const [creating, setCreating] = useState(false);
  const channels = data ?? [];
  const shown = channels.filter(folderFilter(folder)).filter(c => !c.archived || c.myRole !== null);
  return (
    <div className="lt-side-list" data-mobile={mobile || undefined}>
      <GroupHeader onCollapse={onCollapse} />
      <SearchField />
      <FolderTabs channels={channels} />
      <div className="lt-side-scroll" ref={scroller}>
        {mobile ? <LiveStrip /> : <LivePapers />}
        <section aria-label="频道">
          <div className="lt-side-section" data-static="">
            <span className="lt-side-section-title">频道</span>
            {canCreate && me && (
              <IconButton className="lt-side-add" label="新建频道" icon={<Plus />} size="xs" onClick={() => setCreating(true)} />
            )}
          </div>
          {isPending && !data ? <div className="lt-side-skel">{stall ? <StallNote stall={stall} /> : <Skeleton lines={4} lineHeight={40} />}</div> : (
            <ul className="lt-ch-list">
              {shown.map(c => (
                <li key={c.id}><ChannelListItem channel={c} selected={c.id === channelId} onOpen={onOpen} /></li>
              ))}
              {shown.length === 0 && (
                <li className="lt-side-empty">
                  {folder === 'all' ? '还没有可见的频道' : folder === 'unread' ? '没有未读消息' : '没有人 @ 你'}
                  {/* First run: the "+" above only shows on hover. */}
                  {folder === 'all' && channels.length === 0 && canCreate && me && (
                    <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>新建频道</Button>
                  )}
                </li>
              )}
            </ul>
          )}
        </section>
        {/* A guest is in no channel: their papers are what they came for. */}
        {me?.siteRole === 'guest' && papers && papers.length > 0 && (
          <section aria-label="我的论文">
            <div className="lt-side-section" data-static=""><span className="lt-side-section-title">我的论文</span></div>
            <ul className="lt-ch-list">
              {papers.map(p => (
                <li key={p.id}>
                  <a className="lt-side-paper" href={links.project(p.id)} onClick={e => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    navigate(links.project(p.id));
                  }}>
                    <FileText aria-hidden="true" />
                    <span>{p.name}</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <UserFooter />
      {creating && <NewChannelDialog onClose={() => setCreating(false)} />}
    </div>
  );
}
