// Workspace top bar, 40 (DESIGN §2.4 顶栏): left ← (back to the paper topic), # channel › paper title (menu),
// the menubar and the 'left' toolbar slot; right: the 'right' slot, connection quality (DESIGN §4.17), the
// people here with "● N 人在编辑", follow ▾, history, layout ▾, [共享] and the discussion toggle.
// 600–899: a [编辑 | PDF] switch in the middle and the menus behind ⋯.

import { can, type ProjectDetail, type ProjectPresenceState } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronDown, Eye, History, LayoutPanelLeft, MessageSquare, UserPlus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import type { CollabSession, EditorExtContext } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { qk } from '../../../app/query.ts';
import { serverClockOffset } from '../../../app/server-clock.ts';
import { useToolbarItems } from '../../../app/registry.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import {
  Avatar, AvatarStack, Badge, Button, ConnectionIndicator, IconButton, Menu, Popover, SegmentedControl, Skeleton, type MenuEntry,
} from '../../../app/ui/index.ts';
import { channelsQuery } from '../data.ts';
import { useNow, usePresence } from '../hooks.ts';
import { useWorkspace, type NarrowPane, type WorkspaceLayout } from '../store.ts';
import { runProjectCommand } from './commands.ts';
import { Menubar } from './Menubar.tsx';

export interface TopBarProps {
  projectId: number;
  project: ProjectDetail | undefined;
  session: CollabSession | null;
  ctx: EditorExtContext | null;
  hasSelection(): boolean;
  narrow: boolean;
  chatOpen: boolean;
  onToggleChat(): void;
  onShare(): void;
  onSettings(): void;
  onJump(st: ProjectPresenceState): void;
}

/** One entry per person (latest tab), most recently active first, me excluded. */
export function presentPeople(states: ReadonlyMap<number, ProjectPresenceState>, selfId: number | null): ProjectPresenceState[] {
  const latest = new Map<number, ProjectPresenceState>();
  for (const st of states.values()) {
    if (st.user.id === selfId) continue;
    const cur = latest.get(st.user.id);
    if (!cur || st.lastInputAt > cur.lastInputAt) latest.set(st.user.id, st);
  }
  return [...latest.values()].sort((a, b) => b.lastInputAt - a.lastInputAt);
}

/** "张三、李四 等 3 人<what>" / "张三、李四 <what>": at most two names, the count when there are more. */
function namesText(names: readonly string[], what: string): string {
  const shown = names.slice(0, 2).join('、');
  return names.length > 2 ? `${shown} 等 ${names.length} 人${what}` : `${shown} ${what}`;
}

/**
 * The presence button's accessible name (DESIGN §4.4: "张三、李四 等 3 人正在编辑"): built from the same people
 * as what the button shows — the avatars of the others here, and "● N 人在编辑", which counts me too
 * (named "我"). The others who are here without editing come after it.
 */
export function presenceLabel(others: readonly { name: string; editing: boolean }[], meEditing: boolean): string {
  const editing = [...(meEditing ? ['我'] : []), ...others.filter(o => o.editing).map(o => o.name)];
  const idle = others.filter(o => !o.editing).map(o => o.name);
  if (editing.length === 0) return namesText(idle, '在这篇论文里');
  const head = namesText(editing, '正在编辑');
  return idle.length > 0 ? `${head}，${namesText(idle, '也在这篇论文里')}` : head;
}

const LAYOUTS: ReadonlyArray<{ value: WorkspaceLayout; label: string }> = [
  { value: 'split', label: '分屏' },
  { value: 'editor', label: '仅编辑器' },
  { value: 'pdf', label: '仅 PDF' },
];

export function TopBar(p: TopBarProps) {
  const { project, session } = p;
  const me = useSession(s => s.me);
  const threshold = useSession(s => s.publicSettings?.editor.activeThresholdMs ?? 60_000);
  const channels = useQuery(channelsQuery());
  const states = usePresence(session);
  const now = useNow();
  const prefs = useWorkspace(s => s.prefs);
  const narrowPane = useWorkspace(s => s.narrowPane);
  const leftItems = useToolbarItems('left');
  const rightItems = useToolbarItems('right');
  const [listOpen, setListOpen] = useState(false);

  const people = useMemo(() => presentPeople(states, me?.id ?? null), [states, me?.id]);
  const mine = session?.presence.awareness.getLocalState() as Partial<ProjectPresenceState> | null | undefined;
  const following = mine?.following ?? null;
  const followed = people.find(st => st.user.id === following) ?? null;
  // Other people's lastInputAt is the server's receipt time (ARCH §5.3), so it is compared with the server's
  // now; my own tab's state is in the local clock.
  const serverNowMs = now + serverClockOffset();
  const isEditing = (st: Pick<ProjectPresenceState, 'mode' | 'lastInputAt'>) => st.mode === 'editing' && serverNowMs - st.lastInputAt <= threshold;
  const meEditing = !!mine && mine.mode === 'editing' && mine.lastInputAt !== undefined && now - mine.lastInputAt <= threshold;
  const editingCount = people.filter(isEditing).length + (meEditing ? 1 : 0);
  const channel = project ? (channels.data ?? []).find(c => c.id === project.channelId) ?? null : null;
  const filePath = (id: number | null) => (id === null ? null : project?.files.find(f => f.id === id)?.path ?? null);

  const follow = (userId: number | null) => session?.presence.setLocal({ following: userId, followPaused: false });

  const titleMenu: MenuEntry[] = [
    ...(project && can(project.myRole, 'project.admin') ? [{ id: 'rename', label: '重命名', onSelect: p.onSettings }] : []),
    { id: 'pdf', label: '下载 PDF', onSelect: () => runProjectCommand(p.projectId, 'download-pdf') },
    { id: 'zip', label: '下载源码 zip', onSelect: () => runProjectCommand(p.projectId, 'download-zip') },
    { id: 'git', label: 'Git 克隆与推送…', onSelect: () => runProjectCommand(p.projectId, 'git') },
    { type: 'separator' },
    { id: 'settings', label: '论文设置', onSelect: p.onSettings },
  ];

  const followMenu: MenuEntry[] = people.length === 0
    ? [{ id: 'nobody', label: '现在没有别人在这篇论文里', disabled: true, onSelect: () => {} }]
    : [
        ...people.map(st => ({
          id: `follow-${st.user.id}`,
          label: st.user.name,
          checked: following === st.user.id,
          testId: T.follow(st.user.id),
          onSelect: () => follow(following === st.user.id ? null : st.user.id),
        })),
        ...(following !== null ? [{ type: 'separator' as const }, { id: 'stop', label: '停止跟随', onSelect: () => follow(null) }] : []),
      ];

  return (
    <header className="lt-ws-top">
      <div className="lt-ws-top-left">
        <IconButton
          size="sm"
          label="回到论文话题"
          icon={<ArrowLeft size={18} />}
          tooltipPlacement="bottom"
          onClick={() => project && navigate(links.topic(project.channelId, project.topicId, channel?.slug))}
        />
        {channel && (
          <Link className="lt-ws-crumb" href={links.channel(channel.id, channel.slug)} title={channel.name} aria-label={`# ${channel.name}`}>
            #<span className="lt-ws-crumb-name"> {channel.name}</span>
          </Link>
        )}
        {channel && <span className="lt-ws-crumb-sep" aria-hidden>›</span>}
        {project ? (
          <Menu items={titleMenu} label="论文">
            <button type="button" className="lt-ws-title" title={project.name}>
              <span className="lt-ws-title-text">{project.name}</span>
              <ChevronDown size={14} aria-hidden />
            </button>
          </Menu>
        ) : (
          <Skeleton width={160} height={16} />
        )}
        {!p.narrow && <Menubar projectId={p.projectId} role={project?.myRole ?? null} ctx={p.ctx} hasSelection={p.hasSelection} />}
        {leftItems.map(({ id, component: C }) => <C key={id} projectId={p.projectId} />)}
      </div>

      {p.narrow && (
        <div className="lt-ws-top-mid">
          <SegmentedControl<NarrowPane>
            label="编辑或 PDF"
            value={narrowPane}
            onChange={v => useWorkspace.getState().setNarrowPane(v)}
            options={[{ value: 'editor', label: '编辑' }, { value: 'pdf', label: 'PDF' }]}
          />
        </div>
      )}

      <div className="lt-ws-top-right">
        {rightItems.map(({ id, component: C }) => <C key={id} projectId={p.projectId} />)}
        {p.narrow && <Menubar projectId={p.projectId} role={project?.myRole ?? null} ctx={p.ctx} hasSelection={p.hasSelection} compact />}
        <ConnectionIndicator />
        {people.length > 0 && (
          <Popover
            open={listOpen}
            onOpenChange={setListOpen}
            label="在场的人"
            width={320}
            placement="bottom-end"
            content={close => (
              <ul className="lt-ws-people">
                {people.map(st => (
                  <li key={st.user.id} className="lt-ws-person">
                    <Avatar user={{ name: st.user.name, colorIndex: st.user.colorIndex }} size={24} idle={!isEditing(st) && st.mode !== 'viewing'} />
                    <span className="lt-ws-person-text">
                      <span className="lt-ws-person-name" data-ucolor={st.user.colorIndex}>{st.user.name}</span>
                      <span className="lt-ws-person-where">
                        {[filePath(st.fileId), st.section ? `§${st.section.number ? `${st.section.number} ` : ''}${st.section.title}` : null].filter(Boolean).join(' · ') || '还没打开文件'}
                      </span>
                    </span>
                    <Button
                      size="sm"
                      variant={following === st.user.id ? 'primary' : 'secondary'}
                      data-testid={T.follow(st.user.id)}
                      onClick={() => {
                        follow(following === st.user.id ? null : st.user.id);
                        close();
                      }}
                    >
                      {following === st.user.id ? '停止跟随' : '跟随'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={st.fileId === null}
                      onClick={() => {
                        p.onJump(st);
                        close();
                      }}
                    >
                      跳到
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          >
            <button type="button" className="lt-ws-presence" aria-label={presenceLabel(people.map(st => ({ name: st.user.name, editing: isEditing(st) })), meEditing)}>
              <AvatarStack
                size={24}
                max={p.narrow ? 2 : 5}
                label={people.map(st => st.user.name).join('、')}
                users={people.map(st => ({ id: st.user.id, name: st.user.name, colorIndex: st.user.colorIndex, editing: isEditing(st), idle: serverNowMs - st.lastInputAt > threshold }))}
                avatarTestId={u => T.presenceAvatar(u.id)}
              />
              {editingCount > 0 && <span className="lt-ws-live">● {editingCount} 人在编辑</span>}
            </button>
          </Popover>
        )}
        <Menu items={followMenu} label="跟随">
          <IconButton
            size="sm"
            label={followed ? `正在跟随 ${followed.user.name}` : '跟随'}
            icon={followed ? <Avatar user={{ name: followed.user.name, colorIndex: followed.user.colorIndex }} size={20} decorative /> : <Eye size={18} />}
            pressed={following !== null}
            menu
            tooltipPlacement="bottom"
          />
        </Menu>
        <IconButton size="sm" label="历史" icon={<History size={18} />} tooltipPlacement="bottom" data-testid={T.history} onClick={() => navigate(links.history(p.projectId))} />
        {!p.narrow && (
          <Menu
            label="布局"
            items={LAYOUTS.map(l => ({ id: l.value, label: l.label, checked: prefs.layout === l.value, onSelect: () => useWorkspace.getState().setPrefs({ layout: l.value }) }))}
          >
            <IconButton size="sm" label="布局" icon={<LayoutPanelLeft size={18} />} menu tooltipPlacement="bottom" />
          </Menu>
        )}
        <Button className="lt-ws-share" size="sm" variant="primary" aria-label="共享" title="共享"
                icon={<UserPlus size={16} />} onClick={p.onShare} data-testid="share">共享</Button>
        <IconButton
          size="sm"
          label={p.chatOpen ? '收起讨论栏' : '打开讨论栏'}
          icon={<MessageSquare size={18} />}
          pressed={p.chatOpen}
          tooltipPlacement="bottom"
          onClick={p.onToggleChat}
          badge={<ChatUnread project={project} />}
        />
      </div>
    </header>
  );
}

/**
 * The paper topic's unread count from the channels cache (qk.topics, WP2 keeps it current), when it is
 * there: the corner badge of the discussion toggle and of the "展开讨论" button over the PDF (DESIGN §2.4).
 */
export function ChatUnread({ project }: { project: ProjectDetail | undefined }) {
  const topics = useQuery({ queryKey: qk.topics(project?.channelId ?? 0), enabled: false });
  const unread = (topics.data as Array<{ id: number; unread: number }> | undefined)?.find(t => t.id === project?.topicId)?.unread ?? 0;
  return unread > 0 ? <Badge count={unread} /> : null;
}
