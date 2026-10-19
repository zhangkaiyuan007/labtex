// The channel page's right column, 360 wide (DESIGN §2.3 右栏): beside the timeline from 1440 px, an overlay
// below. Three contents:
//   channel context (全部 view, 一般 and discussion topics): channel card, invite row (admins), who is
//     editing, and the tabs 论文 (#95) / 成员 (#30) / 文件 (#96);
//   paper context (paper topics): paper card with [打开论文] [共享], who is editing, members with their paper
//     roles (owners change them from a row's context menu), the last 3 snapshots (#78); a reader without
//     access sees only the title and "你没有这篇论文的访问权限";
//   search (🔍 / Mod+F): #46 in the channel or topic.

import {
  HttpError, type Channel, type ChannelMember, type ChannelProjectRow, type CommitView, type ProjectMember, type ProjectRole, type ProjectSummary,
  type Topic, type UserSummary,
} from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { FileText, Link2, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { api } from '../../../app/api.ts';
import { links, navigate } from '../../../app/links.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { HoverCard } from '../../../app/ui/HoverCard.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Input } from '../../../app/ui/Input.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { RoleBadge } from '../../../app/ui/RoleBadge.tsx';
import { Skeleton } from '../../../app/ui/Skeleton.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { tabPanelProps, Tabs } from '../../../app/ui/Tabs.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { useHoverPrefetch } from '../data/prefetch.ts';
import {
  channelAttachmentsQuery, channelProjectsQuery, historyRecentQuery, membersQuery, projectQuery, useLive,
} from '../data/queries.ts';
import { ago, fileKind, fileSize, fileTone } from '../format.ts';
import { useChannelsStore } from '../store.ts';
import { ChannelAvatar, DocTile } from '../ui/icons.tsx';
import { editorsOf, sectionShort, usePaperPresence } from '../ui/hooks.ts';
import { InviteChannelDialog, NewPaperDialog, SharePaperDialog } from '../ui/foreign.tsx';
import { LiveHoverCard, liveEntries } from '../shell/LivePapers.tsx';
import { SearchPanel } from './SearchPanel.tsx';
import './right.css';

export interface RightColumnProps {
  channel: Channel | null;
  topic: Topic | null;
  overlay: boolean;
  onClose(): void;
}

export function RightColumn({ channel, topic, overlay, onClose }: RightColumnProps) {
  const mode = useChannelsStore(s => s.rightMode);
  const paper = topic?.kind === 'paper' && topic.projectId !== null ? (topic as Topic & { projectId: number }) : null;
  const title = mode === 'search' ? '搜索' : paper ? '论文信息' : '频道信息';
  return (
    <>
      {overlay && <div className="lt-right-scrim" onClick={onClose} aria-hidden="true" />}
      <aside className="lt-right" data-overlay={overlay || undefined} aria-label={title}>
        <header className="lt-right-head">
          <h2 className="lt-right-title">{title}</h2>
          <IconButton label="关闭" icon={<X />} size="md" round onClick={onClose} />
        </header>
        <div className="lt-right-body">
          {mode === 'search' ? (
            <SearchPanel channelId={channel?.id ?? null} topic={topic} />
          ) : paper ? (
            <PaperContext topic={paper} />
          ) : channel ? (
            <ChannelContext channel={channel} />
          ) : null}
        </div>
      </aside>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Channel context
// ---------------------------------------------------------------------------------------------------

function EditingNow({ projectIds }: { projectIds: readonly number[] }) {
  const { data: live } = useLive();
  const entries = (live ?? []).filter(p => projectIds.includes(p.projectId));
  const rows = entries.flatMap(p => editorsOf(p).map(u => ({ u, p })));
  if (rows.length === 0) return null;
  return (
    <section className="lt-right-section">
      <h3 className="lt-right-section-title">正在编辑</h3>
      <ul className="lt-right-list">
        {rows.map(({ u, p }) => (
          <li key={`${p.projectId}-${u.userId}`} className="lt-right-person">
            <Avatar user={{ name: u.name, colorIndex: u.colorIndex }} size={32} editing />
            <span className="lt-right-person-name" data-ucolor={u.colorIndex}>{u.name}</span>
            <span className="lt-right-person-sub">{[sectionShort(u), p.projectName].filter(Boolean).join(' · ')}</span>
            <Button size="sm" variant="ghost" className="lt-right-follow"
                    onClick={() => navigate(links.project(p.projectId, { follow: u.userId }))}>跟随</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

type ChannelTab = 'papers' | 'members' | 'files';

function ChannelContext({ channel }: { channel: Channel }) {
  const me = useSession(s => s.me);
  const [tab, setTab] = useState<ChannelTab>(() => useChannelsStore.getState().rightTab);
  const [invite, setInvite] = useState(false);
  const idBase = useId();
  const { data: rows } = useQuery(channelProjectsQuery(channel.id));
  const isAdmin = me?.siteRole === 'admin' || channel.myRole === 'admin';
  useEffect(() => useChannelsStore.subscribe(s => setTab(s.rightTab)), []);
  return (
    <>
      <div className="lt-right-card">
        <ChannelAvatar id={channel.id} name={channel.name} size={64} />
        <div className="lt-right-card-title">{channel.name}</div>
        {channel.description && <div className="lt-right-card-sub">{channel.description}</div>}
      </div>
      {isAdmin && (
        <div className="lt-right-invite">
          <Link2 aria-hidden="true" />
          <span>邀请他人加入频道</span>
          <Button size="sm" onClick={() => setInvite(true)}>生成邀请链接</Button>
        </div>
      )}
      <EditingNow projectIds={(rows ?? []).map(r => r.project.id)} />
      <Tabs idBase={idBase} label="频道内容" value={tab} onChange={v => { setTab(v); useChannelsStore.setState({ rightTab: v }); }} items={[
        { value: 'papers', label: '论文' }, { value: 'members', label: '成员' }, { value: 'files', label: '文件' },
      ]} />
      <div {...tabPanelProps(idBase, tab)} className="lt-right-tabpanel">
        {tab === 'papers' && <PapersTab channel={channel} rows={rows} />}
        {tab === 'members' && <MembersTab channelId={channel.id} canAdd={isAdmin && !channel.archived} />}
        {tab === 'files' && <FilesTab channelId={channel.id} />}
      </div>
      {invite && <InviteChannelDialog kind="channel" targetId={channel.id} onClose={() => setInvite(false)} />}
    </>
  );
}

/** A changed section as the rest of the app writes it: '3.2 Setup' → '§3.2 Setup'; an unnumbered one as is. */
export function sectionLabel(s: string): string {
  return /^\d/.test(s) ? `§${s}` : s;
}

/**
 * One line about a snapshot: its label, else the first section it changed, else how many files it touched.
 * Never the git subject: that is English ("Snapshot: 1 file changed") among Chinese rows.
 */
export function commitTitle(c: CommitView): string {
  if (c.label) return c.label;
  if (c.sections[0]) return `改了 ${sectionLabel(c.sections[0])}`;
  return c.filesChanged > 0 ? `快照 · ${c.filesChanged} 个文件` : '快照';
}

/**
 * The hover card of a paper in the 论文 tab (DESIGN §4.3 last paragraph): someone editing → the LIVE card;
 * nobody → who edited last and when, the latest snapshot, and "查看历史" (the twitch offline card). The
 * snapshot is fetched when the card opens, not for every row.
 */
function PaperCard({ row }: { row: ChannelProjectRow & { project: ProjectSummary } }) {
  const users = useSession(s => s.users);
  const presence = usePaperPresence(row.project.id);
  const live = presence ? liveEntries([presence])[0] : undefined;
  const { data, isPending } = useQuery({ ...historyRecentQuery(row.project.id), staleTime: 60_000, enabled: !live });
  if (live && !live.restricted) return <LiveHoverCard entry={live} />;
  const editor = row.lastEditorId !== null ? (users.get(row.lastEditorId)?.displayName ?? '某人') : null;
  const latest = data?.[0];
  const history = links.history(row.project.id);
  return (
    <div className="lt-live-card">
      <div className="lt-live-card-title">{row.project.name}</div>
      <div className="lt-paper-card-sub">{editor ? `${editor} 最后编辑 · ${ago(row.lastActivityAt)}` : `最后活动 ${ago(row.lastActivityAt)}`}</div>
      <hr className="lt-live-card-rule" />
      {isPending ? <Skeleton lines={1} /> : (
        <div className="lt-live-card-last">{latest ? `最近快照：${commitTitle(latest)} · ${ago(latest.createdAt)}` : '还没有快照'}</div>
      )}
      <a className="lt-paper-card-link" href={history} onClick={e => { e.preventDefault(); navigate(history); }}>查看历史</a>
    </div>
  );
}

function PaperRow({ row }: { row: ChannelProjectRow }) {
  const users = useSession(s => s.users);
  const restricted = 'restricted' in row.project;
  const hover = useHoverPrefetch(restricted ? null : row.project.id);
  const editor = row.lastEditorId !== null ? users.get(row.lastEditorId)?.displayName : null;
  const build = row.lastBuild ? (row.lastBuild.outcome === 'ok' ? '✓' : '✖') : null;
  const sub = restricted ? '你没有这篇论文的访问权限'
    : [build && `${build} ${ago(row.lastBuild!.finishedAt)}`, editor && `${editor} 最后修改`].filter(Boolean).join(' · ') || ago(row.lastActivityAt);
  const body = (
    <>
      <DocTile projectId={row.project.id} title={row.project.name} size={32} />
      <span className="lt-right-paper-text">
        <span className="lt-right-paper-title">{row.project.name}</span>
        <span className="lt-right-paper-sub">{sub}</span>
      </span>
    </>
  );
  if (restricted) return <li className="lt-right-paper" data-restricted="">{body}</li>;
  return (
    <li>
      <HoverCard content={<PaperCard row={row as ChannelProjectRow & { project: ProjectSummary }} />} placement="left-start"
                 label={`${row.project.name} 的概况`}>
        <button type="button" className="lt-right-paper" {...hover} onClick={() => navigate(links.project(row.project.id))}>{body}</button>
      </HoverCard>
    </li>
  );
}

function PapersTab({ channel, rows }: { channel: Channel; rows: ChannelProjectRow[] | undefined }) {
  const guest = useSession(s => s.me?.siteRole === 'guest');
  const [creating, setCreating] = useState(false);
  return (
    <>
      {!guest && channel.myRole !== null && !channel.archived && (
        <Button size="sm" variant="secondary" icon={<Plus />} className="lt-right-new" onClick={() => setCreating(true)}>新建论文</Button>
      )}
      {rows === undefined ? <Skeleton lines={3} /> : rows.length === 0 ? (
        <p className="lt-right-empty">这个频道还没有论文</p>
      ) : (
        <ul className="lt-right-list">{rows.map(r => <PaperRow key={r.project.id} row={r} />)}</ul>
      )}
      {creating && <NewPaperDialog defaultChannelId={channel.id} onClose={() => setCreating(false)} />}
    </>
  );
}

function presenceText(online: boolean, lastSeenAt: number | null): string {
  if (online) return '在线';
  return lastSeenAt ? `${ago(lastSeenAt)}在线` : '离线';
}

function MembersTab({ channelId, canAdd }: { channelId: number; canAdd: boolean }) {
  const { data, isPending } = useQuery(membersQuery(channelId));
  const users = useSession(s => s.users);
  if (isPending) return <Skeleton lines={4} />;
  const members = (data ?? []).slice().sort((a: ChannelMember, b: ChannelMember) =>
    Number(b.role === 'admin') - Number(a.role === 'admin') || Number(users.get(b.userId)?.online) - Number(users.get(a.userId)?.online));
  return (
    <>
      {canAdd && <AddChannelMember channelId={channelId} members={data ?? []} />}
      <ul className="lt-right-list">
        {members.map(m => {
          const u = users.get(m.userId);
          const name = u?.displayName ?? '已删除的用户';
          return (
            <li key={m.userId} className="lt-right-person">
              <Avatar user={{ name, colorIndex: u?.colorIndex ?? 0 }} size={32} online={u?.online ?? false} />
              <span className="lt-right-person-name">{name}{u?.siteRole === 'guest' && <span className="lt-right-guest">访客</span>}</span>
              <span className="lt-right-person-sub">{presenceText(u?.online ?? false, u?.lastSeenAt ?? null)}</span>
              <span className="lt-right-role">{m.role === 'admin' ? '管理员' : '成员'}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/**
 * 添加成员 (channel admins): someone already in the group, picked by name or username, joins as a member at
 * once (#31, PUT …/members/:userId), as Telegram's Add Members and Zulip's Add subscribers do. The invite link
 * above stays for people without an account.
 */
function AddChannelMember({ channelId, members }: { channelId: number; members: readonly ChannelMember[] }) {
  const users = useSession(s => s.users);
  const listId = useId();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState<number | null>(null);
  const inChannel = useMemo(() => new Set(members.map(m => m.userId)), [members]);
  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (needle === '') return [];
    return [...users.values()]
      .filter(u => !u.disabled && u.siteRole !== 'guest' && !inChannel.has(u.id)
        && (u.displayName.toLowerCase().includes(needle) || u.username.toLowerCase().includes(needle)))
      .slice(0, 8);
  }, [q, users, inChannel]);

  const add = async (u: UserSummary) => {
    setBusy(u.id);
    try {
      await api('PUT /api/channels/:channelId/members/:userId', { channelId, userId: u.id }, { role: 'member' });
      await queryClient.invalidateQueries({ queryKey: qk.channelMembers(channelId) });
      toast({ message: `已添加 ${u.displayName}`, kind: 'success' });
      setQ('');
      setOpen(false);
    } catch (e) {
      toast({ message: e instanceof Error ? e.message : '添加失败', kind: 'error' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="lt-right-add">
      <Input
        role="combobox"
        aria-expanded={open && matches.length > 0}
        aria-controls={listId}
        aria-label="添加成员"
        placeholder="添加成员：输入名字或用户名…"
        value={q}
        disabled={busy !== null}
        onChange={e => {
          setQ(e.currentTarget.value);
          setOpen(true);
          setActive(0);
        }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={e => {
          if (!open || matches.length === 0) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => (i + 1) % matches.length); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => (i - 1 + matches.length) % matches.length); }
          else if (e.key === 'Enter') { e.preventDefault(); void add(matches[active]!); }
          else if (e.key === 'Escape') setOpen(false);
        }}
      />
      {open && q.trim() !== '' && (
        matches.length > 0 ? (
          <ul id={listId} className="lt-right-add-list" role="listbox" aria-label="可以添加的人">
            {matches.map((u, i) => (
              <li key={u.id} role="option" aria-selected={i === active} className="lt-right-add-option"
                  onMouseDown={e => {
                    e.preventDefault();
                    void add(u);
                  }}>
                <Avatar user={{ name: u.displayName, colorIndex: u.colorIndex }} size={20} decorative />
                <span className="lt-right-add-name">{u.displayName}</span>
                <span className="lt-right-add-sub">{u.username}</span>
              </li>
            ))}
          </ul>
        ) : <p className="lt-right-add-none">没有找到可以添加的组内成员</p>
      )}
    </div>
  );
}

function FilesTab({ channelId }: { channelId: number }) {
  const { data, isPending } = useQuery(channelAttachmentsQuery(channelId));
  const users = useSession(s => s.users);
  if (isPending) return <Skeleton lines={4} />;
  if (!data || data.length === 0) return <p className="lt-right-empty">消息里还没有发过文件</p>;
  return (
    <ul className="lt-right-list">
      {data.map(item => (
        <li key={item.attachment.id}>
          <a className="lt-right-file" href={item.attachment.url} target="_blank" rel="noopener noreferrer">
            <span className="lt-att-icon lt-right-file-icon" data-tone={fileTone(item.attachment.filename)} aria-hidden="true">
              {fileKind(item.attachment.filename, item.attachment.mime).slice(0, 4)}
            </span>
            <span className="lt-right-paper-text">
              <span className="lt-right-paper-title">{item.attachment.filename}</span>
              <span className="lt-right-paper-sub">
                {fileSize(item.attachment.size)} · {users.get(item.authorId ?? -1)?.displayName ?? '某人'} · {ago(item.createdAt)}
              </span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------------------
// Paper context
// ---------------------------------------------------------------------------------------------------

function PaperContext({ topic }: { topic: Topic & { projectId: number } }) {
  const projectId = topic.projectId;
  const { data: project, error } = useQuery({ ...projectQuery(projectId), retry: false });
  const presence = usePaperPresence(projectId);
  const [sharing, setSharing] = useState(false);
  const hover = useHoverPrefetch(projectId);
  const denied = error instanceof HttpError && (error.status === 404 || error.status === 403);
  if (denied || presence?.users === null) {
    return (
      <div className="lt-right-card">
        <DocTile projectId={projectId} title={topic.title} size={64} />
        <div className="lt-right-card-title">{topic.title}</div>
        <div className="lt-right-card-sub">你没有这篇论文的访问权限</div>
      </div>
    );
  }
  const main = project?.files.find(f => f.id === project.settings.mainFileId);
  return (
    <>
      <div className="lt-right-card">
        <DocTile projectId={projectId} title={topic.title} size={64} />
        <div className="lt-right-card-title">{project?.name ?? topic.title}</div>
        <div className="lt-right-card-sub" lang="en">
          {project ? [main && `主文件 ${main.path}`, project.settings.compiler].filter(Boolean).join(' · ') : <Spinner size={12} decorative />}
        </div>
        <div className="lt-right-card-actions">
          <Button variant="primary" size="md" {...hover} onClick={() => navigate(links.project(projectId))}>打开论文</Button>
          <Button variant="secondary" size="md" onClick={() => setSharing(true)}>共享</Button>
        </div>
      </div>
      <EditingNow projectIds={[projectId]} />
      {project && <PaperMembers projectId={projectId} members={project.members} canManage={project.myRole === 'owner'} />}
      <RecentSnapshots projectId={projectId} />
      {sharing && <SharePaperDialog projectId={projectId} onClose={() => setSharing(false)} />}
    </>
  );
}

const ASSIGNABLE: Array<Exclude<ProjectRole, 'owner'>> = ['editor', 'commenter', 'viewer'];

function PaperMembers({ projectId, members, canManage }: { projectId: number; members: ProjectMember[]; canManage: boolean }) {
  const users = useSession(s => s.users);
  const [menu, setMenu] = useState<{ userId: number; x: number; y: number } | null>(null);
  const order: ProjectRole[] = ['owner', 'editor', 'commenter', 'viewer'];
  const sorted = members.slice().sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  const setRole = (userId: number, role: Exclude<ProjectRole, 'owner'>) => {
    void api('PUT /api/projects/:projectId/members/:userId', { projectId, userId }, { role })
      .then(() => queryClient.invalidateQueries({ queryKey: qk.project(projectId) }))
      .catch(e => toast({ message: e instanceof Error ? e.message : '修改失败', kind: 'error' }));
  };
  const items: MenuEntry[] = menu ? ASSIGNABLE.map(r => ({ id: r, label: `改为${ROLE_TEXT[r]}`, onSelect: () => setRole(menu.userId, r) })) : [];
  return (
    <section className="lt-right-section">
      <h3 className="lt-right-section-title">成员</h3>
      <ul className="lt-right-list">
        {sorted.map(m => {
          const u = users.get(m.userId);
          const name = u?.displayName ?? '已删除的用户';
          return (
            <li key={m.userId} className="lt-right-person"
                onContextMenu={canManage && m.role !== 'owner' ? e => { e.preventDefault(); setMenu({ userId: m.userId, x: e.clientX, y: e.clientY }); } : undefined}>
              <Avatar user={{ name, colorIndex: u?.colorIndex ?? 0 }} size={32} online={u?.online ?? false} />
              <span className="lt-right-person-name">{name}</span>
              <span className="lt-right-person-sub">{m.source === 'channel' ? '来自频道' : presenceText(u?.online ?? false, u?.lastSeenAt ?? null)}</span>
              <RoleBadge role={m.role} />
            </li>
          );
        })}
      </ul>
      {menu && (
        <Menu items={items} open label="修改角色" anchor={{ getBoundingClientRect: () => new DOMRect(menu.x, menu.y, 0, 0) }}
              onOpenChange={o => { if (!o) setMenu(null); }} />
      )}
    </section>
  );
}

const ROLE_TEXT: Record<ProjectRole, string> = { owner: '所有者', editor: '编辑者', commenter: '评论者', viewer: '查看者' };

function RecentSnapshots({ projectId }: { projectId: number }) {
  const { data, isPending } = useQuery(historyRecentQuery(projectId));
  const users = useSession(s => s.users);
  return (
    <section className="lt-right-section">
      <h3 className="lt-right-section-title">最近的快照</h3>
      {isPending ? <Skeleton lines={3} /> : !data || data.length === 0 ? <p className="lt-right-empty">还没有快照</p> : (
        <ul className="lt-right-list">
          {data.map(c => (
            <li key={c.sha} className="lt-right-commit">
              <FileText aria-hidden="true" />
              <span className="lt-right-paper-text">
                <span className="lt-right-paper-title">{commitTitle(c)}</span>
                <span className="lt-right-paper-sub">
                  {ago(c.createdAt)} · {users.get(c.authorId ?? -1)?.displayName ?? '自动'} · +{c.additions} −{c.deletions}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <a className="lt-right-more" href={links.history(projectId)} onClick={e => { e.preventDefault(); navigate(links.history(projectId)); }}>查看历史</a>
    </section>
  );
}
