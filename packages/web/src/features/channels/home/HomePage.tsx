// Home page `/` (ARCH §8.8 首页最近会话表; DESIGN §2.2 首页): the recent conversations of the channels I
// am in and the papers I was invited to (#94), newest first. A 32-high filter bar (channel, 只看未读,
// 我参与的, 只看论文, a title filter that searches every readable topic on the server), then the table:
// 频道 › 话题 with the unread count (a click marks the topic read), up to 4 participants, the paper column
// (people editing now from presence.project, the last full build from Topic.compileStatus) and the time.
// ↑↓ move between rows, ←→ between the actionable cells of a row. Mod+Shift+F opens message search over
// everything readable in an overlay right column (there is no topic or channel here for Mod+F).

import { HttpError, RECENT_TOPICS_DEFAULT, type Channel } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Files, Menu as MenuIcon, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Link } from 'wouter';
import { apiWith } from '../../../app/api.ts';
import { NotifyPromptBanner } from '../../../app/layout/NotifyPromptBanner.tsx';
import { links, navigate } from '../../../app/links.ts';
import { usePageTitle } from '../../../app/notify.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { AvatarStack } from '../../../app/ui/Avatar.tsx';
import { Badge } from '../../../app/ui/Badge.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Input } from '../../../app/ui/Input.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { Skeleton } from '../../../app/ui/Skeleton.tsx';
import { StallNote, useLoadStall } from '../ui/stall.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { Tooltip } from '../../../app/ui/Tooltip.tsx';
import { markTopicReadToEnd } from '../data/actions.ts';
import { useHoverPrefetch, useIdlePrefetch } from '../data/prefetch.ts';
import { recentTopicsQuery, useChannels, useLive } from '../data/queries.ts';
import { listTime } from '../format.ts';
import type { RecentTopic } from '../local-types.ts';
import { RightColumn } from '../right/RightColumn.tsx';
import { useChannelsStore } from '../store.ts';
import { NewChannelDialog } from '../ui/dialogs.tsx';
import { ChannelAvatar, TopicIcon } from '../ui/icons.tsx';
import { useBreakpoint, useDebounced, useSearchShortcuts } from '../ui/hooks.ts';
import { appendPage, filterRecent, moveCell, NO_FILTERS, paperCell, sortRecent, type HomeFilters, type HomeSort } from './table.ts';
import './home.css';

const FILTER_DEBOUNCE_MS = 150;
const PARTICIPANTS_SHOWN = 4;

/** Actionable columns of a row: 0 the topic link, 1 the unread count, 2 the paper. */
const COL_TOPIC = 0;
const COL_UNREAD = 1;
const COL_PAPER = 2;

function columnsOf(t: RecentTopic): number[] {
  return [COL_TOPIC, ...(t.unread > 0 ? [COL_UNREAD] : []), ...(t.kind === 'paper' && t.projectId !== null ? [COL_PAPER] : [])];
}

export function HomePage() {
  usePageTitle('最近会话 · labtex');
  useIdlePrefetch();
  useSearchShortcuts({ here: false });
  const tablet = useBreakpoint() === 'tablet';
  const setDrawerOpen = useChannelsStore(s => s.setDrawerOpen);
  const searching = useChannelsStore(s => s.rightOpen && s.rightMode === 'search');
  const closeSearch = useChannelsStore(s => s.closeSearch);
  const [filters, setFilters] = useState<HomeFilters>(NO_FILTERS);
  const [sort, setSort] = useState<HomeSort>('time');
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), FILTER_DEBOUNCE_MS);
  const base = useQuery(recentTopicsQuery());
  const searched = useQuery({ ...recentTopicsQuery({ q }), enabled: q !== '' });
  const { data: channels } = useChannels();
  const noChannels = channels !== undefined && channels.length === 0;
  const canCreate = useSession(s => s.me?.siteRole === 'admin' || (s.me?.siteRole === 'member' && (s.publicSettings?.limits.membersCanCreateChannels ?? true)));
  const [creatingChannel, setCreatingChannel] = useState(false);
  const { data: live } = useLive();
  const [older, setOlder] = useState<RecentTopic[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);

  const source = q !== '' ? searched.data : base.data && appendPage(base.data, older);
  const rows = useMemo(() => sortRecent(filterRecent(source ?? [], filters), sort), [source, filters, sort]);
  const channelOf = useMemo(() => new Map((channels ?? []).map(c => [c.id, c] as const)), [channels]);
  const canLoadMore = q === '' && base.data !== undefined && base.data.length >= RECENT_TOPICS_DEFAULT
    && (older.length === 0 || older.length % RECENT_TOPICS_DEFAULT === 0);

  const loadMore = async () => {
    const all = appendPage(base.data ?? [], older);
    const last = all.at(-1);
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const { topics } = await apiWith('GET /api/topics/recent', {}, {}, { before: last.lastMessageAt ?? last.createdAt });
      setOlder(prev => appendPage(prev, topics));
    } catch (e) {
      toast({ message: e instanceof HttpError ? e.message : '加载失败', kind: 'error' });
    } finally {
      setLoadingMore(false);
    }
  };

  const table = useRef<HTMLTableSectionElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    const row = Number(el.dataset.row);
    const col = Number(el.dataset.col);
    if (!Number.isInteger(row) || !Number.isInteger(col)) return;
    const next = moveCell(rows.map(columnsOf), { row, col }, e.key);
    if (!next) return;
    e.preventDefault();
    table.current?.querySelector<HTMLElement>(`[data-row="${next.row}"][data-col="${next.col}"]`)?.focus();
  };

  const loading = q !== '' ? searched.isPending : base.isPending;
  const failed = q !== '' ? searched.isError : base.isError && !base.data;
  const stall = useLoadStall(loading, (q !== '' ? searched.fetchStatus : base.fetchStatus) === 'paused');

  return (
    <div className="lt-home">
      <NotifyPromptBanner />
      <div className="lt-home-inner">
        <header className="lt-home-head">
          {tablet && <IconButton label="频道列表" icon={<MenuIcon />} size="md" onClick={() => setDrawerOpen(true)} />}
          <h1 className="lt-home-title">最近会话</h1>
          <Link className="lt-home-projects" href={links.projects()}><Files size={16} aria-hidden />全部论文</Link>
        </header>
        <FilterBar channels={channels ?? []} filters={filters} onFilters={setFilters} text={text} onText={setText} />
        <div className="lt-home-scroll">
          <table className="lt-home-table" aria-label="最近会话" aria-busy={loading || undefined}>
            <colgroup>
              <col />
              <col className="lt-home-col-people" />
              <col className="lt-home-col-paper" />
              <col className="lt-home-col-time" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">
                  <span className="lt-home-th">频道 › 话题</span>
                  <SortButton label="未读" active={sort === 'unread'} onClick={() => setSort(sort === 'unread' ? 'time' : 'unread')} />
                </th>
                <th scope="col"><span className="lt-home-th">参与者</span></th>
                <th scope="col"><span className="lt-home-th">论文</span></th>
                <th scope="col" aria-sort={sort === 'time' ? 'descending' : 'none'}>
                  <SortButton label="时间" active={sort === 'time'} onClick={() => setSort('time')} />
                </th>
              </tr>
            </thead>
            <tbody ref={table} onKeyDown={onKeyDown}>
              {rows.map((t, i) => (
                <HomeRow key={t.id} topic={t} index={i} channel={channelOf.get(t.channelId) ?? null} paper={paperCell(t, live)} />
              ))}
            </tbody>
          </table>
          {loading && <div className="lt-home-state">{stall ? <StallNote stall={stall} /> : <Skeleton lines={5} lineHeight={28} label="正在加载最近会话" />}</div>}
          {failed && (
            <div className="lt-home-state">
              最近会话加载失败
              <Button size="sm" onClick={() => void (q !== '' ? searched.refetch() : base.refetch())}>重试</Button>
            </div>
          )}
          {!loading && !failed && rows.length === 0 && (
            <div className="lt-home-state">
              {q !== '' ? `没有标题包含"${q}"的话题` : source && source.length > 0 ? '没有符合筛选条件的话题'
                : noChannels ? (canCreate ? '还没有频道。新建一个，再把组里的人拉进来。' : '还没有你能看到的频道。') : '还没有会话。从左栏打开一个频道，发第一条消息吧。'}
              {q === '' && noChannels && canCreate && (
                <Button size="sm" variant="primary" onClick={() => setCreatingChannel(true)}>新建频道</Button>
              )}
            </div>
          )}
          {canLoadMore && rows.length > 0 && (
            <div className="lt-home-more">
              <Button size="sm" variant="ghost" loading={loadingMore} onClick={() => void loadMore()}>加载更早的会话</Button>
            </div>
          )}
        </div>
      </div>
      {searching && <RightColumn channel={null} topic={null} overlay onClose={closeSearch} />}
      {creatingChannel && <NewChannelDialog onClose={() => setCreatingChannel(false)} />}
    </div>
  );
}

function SortButton({ label, active, onClick }: { label: string; active: boolean; onClick(): void }) {
  return (
    <button type="button" className="lt-home-sort" data-active={active || undefined} aria-pressed={active} onClick={onClick}>
      {label}
      <ChevronDown aria-hidden="true" />
    </button>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange(v: boolean): void }) {
  return (
    <label className="lt-home-check">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function FilterBar({ channels, filters, onFilters, text, onText }: {
  channels: readonly Channel[]; filters: HomeFilters; onFilters(f: HomeFilters): void; text: string; onText(v: string): void;
}) {
  const current = filters.channelId === null ? null : channels.find(c => c.id === filters.channelId) ?? null;
  const items: MenuEntry[] = [
    { id: 'all', label: '全部频道', checked: filters.channelId === null, onSelect: () => onFilters({ ...filters, channelId: null }) },
    { type: 'separator' },
    ...channels.filter(c => c.myRole !== null).map((c): MenuEntry => ({
      id: `c${c.id}`, label: c.name, icon: <ChannelAvatar id={c.id} name={c.name} size={20} />, checked: c.id === filters.channelId,
      onSelect: () => onFilters({ ...filters, channelId: c.id }),
    })),
  ];
  return (
    <div className="lt-home-filters" role="group" aria-label="筛选">
      <Menu items={items} label="选择频道">
        <button type="button" className="lt-home-channel-pick">
          <span>频道：{current?.name ?? '全部'}</span>
          <ChevronDown aria-hidden="true" />
        </button>
      </Menu>
      <Check label="只看未读" checked={filters.unreadOnly} onChange={v => onFilters({ ...filters, unreadOnly: v })} />
      <Check label="我参与的" checked={filters.mine} onChange={v => onFilters({ ...filters, mine: v })} />
      <Check label="只看论文" checked={filters.papersOnly} onChange={v => onFilters({ ...filters, papersOnly: v })} />
      <Input className="lt-home-text" value={text} onChange={e => onText(e.target.value)} placeholder="筛选话题" aria-label="筛选话题"
             leading={<Search size={16} aria-hidden="true" />} />
    </div>
  );
}

function HomeRow({ topic: t, index, channel, paper }: {
  topic: RecentTopic; index: number; channel: Channel | null; paper: ReturnType<typeof paperCell>;
}) {
  const qc = useQueryClient();
  const users = useSession(s => s.users);
  const hover = useHoverPrefetch(paper && t.projectId !== null ? t.projectId : null);
  const href = links.topic(t.channelId, t.id, channel?.slug);
  const people = t.participantIds.map(id => {
    const u = users.get(id);
    return { id, name: u?.displayName ?? '某人', colorIndex: u?.colorIndex ?? 0 };
  });
  const names = people.slice(0, 10).map(p => p.name).join('、');
  const follow = (to: string) => (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;     // a new tab: the browser does it
    e.preventDefault();
    navigate(to);
  };
  const markRead = () => {
    void markTopicReadToEnd(t.id, t.channelId, qc).catch(e => toast({ message: e instanceof Error ? e.message : '操作失败', kind: 'error' }));
  };
  return (
    <tr className="lt-home-row" data-unread={t.unread > 0 || undefined} onClick={e => {
      if ((e.target as HTMLElement).closest('a, button')) return;
      navigate(href);
    }}>
      <td className="lt-home-topic-cell">
        <a className="lt-home-topic" href={href} data-row={index} data-col={COL_TOPIC} data-testid={T.topic(t.id)} onClick={follow(href)}
           aria-label={`${channel ? `${channel.name} › ` : ''}${t.title}${t.unread > 0 ? `，${t.unread} 条未读` : ''}`}>
          {channel && (
            <>
              <ChannelAvatar id={channel.id} name={channel.name} size={20} />
              <span className="lt-home-channel">{channel.name}</span>
              <span className="lt-home-sep" aria-hidden="true">›</span>
            </>
          )}
          <TopicIcon topic={t} size={16} />
          <span className="lt-home-topic-title">{t.title}</span>
        </a>
        {t.unread > 0 && (
          <button type="button" className="lt-home-unread" data-row={index} data-col={COL_UNREAD} onClick={markRead}
                  aria-label={`标为已读（${t.unread} 条未读）`} title="标为已读">
            <Badge count={t.unread} />
          </button>
        )}
      </td>
      <td className="lt-home-people">
        {people.length > 0 && (
          <Tooltip content={names} describe={false}>
            <span className="lt-home-people-stack" tabIndex={-1}>
              <AvatarStack users={people} size={24} max={PARTICIPANTS_SHOWN} label={`参与者：${names}`} />
            </span>
          </Tooltip>
        )}
      </td>
      <td className="lt-home-paper">
        {paper && t.projectId !== null && (
          <a className="lt-home-paper-link" href={links.project(t.projectId)} data-row={index} data-col={COL_PAPER}
             title={`打开论文 · ${t.title}`}
             onClick={follow(links.project(t.projectId))} {...hover}>
            {paper.editing === 0 && (paper.status === null || paper.status === 'ok') && <span className="lt-home-open">打开论文</span>}
            {paper.editing > 0 && (
              <span className="lt-home-live"><span className="lt-live-dot" aria-hidden="true" />{paper.editing} 人在编辑</span>
            )}
            {paper.status === 'ok' && <span className="lt-home-build" data-status="ok" aria-label="编译通过">✓</span>}
            {(paper.status === 'errors' || paper.status === 'failed') && <span className="lt-home-build" data-status="failed">✖ 编译失败</span>}
          </a>
        )}
      </td>
      <td className="lt-home-time">
        <time dateTime={new Date(t.lastMessageAt ?? t.createdAt).toISOString()}>{listTime(t.lastMessageAt ?? t.createdAt)}</time>
      </td>
    </tr>
  );
}
