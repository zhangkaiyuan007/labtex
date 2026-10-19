// ⌘K quick switcher (DESIGN §4.15; ARCH §8.4 QuickSwitcher, appendix D): a 560-wide dialog 15vh from the
// top with a 48-high field, results grouped 频道 / 话题 / 论文 / 人 / 文件 (8 each, rows 40), and the hint
// line "↑↓ 选择 · Enter 打开 · ⌘Enter 在新标签打开". The router mounts it once on every signed-in page; it
// reads the route and the query cache itself, owns its shortcut, and renders nothing while closed.
//
// Data: channels, papers and people come from what the client already has (#25, #48, #12); topics from
// GET /api/topics/recent?q (#94), 150 ms after typing stops; the "文件" group only inside a workspace, from
// that paper's ProjectDetail.files. Mod+K in the message composer with text selected is "add link" there.

import type { Channel, ProjectDetail, ProjectPresence, ProjectSummary, Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { FileText, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLocation } from 'wouter';
import { navigate } from '../../../app/links.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Dialog } from '../../../app/ui/Dialog.tsx';
import { formatShortcut, isMacPlatform } from '../../../app/ui/shortcut.ts';
import { myProjectsQuery, recentTopicsQuery } from '../data/queries.ts';
import { useChannelsStore } from '../store.ts';
import { useDebounced } from '../ui/hooks.ts';
import { ChannelAvatar, DocTile, TopicIcon } from '../ui/icons.tsx';
import { selectable, switcherGroups, type SwitcherItem } from './results.ts';
import './switcher.css';

const TOPIC_SEARCH_DEBOUNCE_MS = 150;
const WORKSPACE_PATH = /^\/p\/(\d+)(?:\/|$)/;

/** Whether a Mod+K keydown belongs to the message composer ("add link" over a selection). */
export function isComposerLinkShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement)) return false;
  return target.selectionStart !== target.selectionEnd && target.closest('.lt-composer') !== null;
}

export function QuickSwitcher() {
  const open = useChannelsStore(s => s.switcherOpen);
  const setOpen = useChannelsStore(s => s.setSwitcherOpen);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'k') return;
      if (e.defaultPrevented || isComposerLinkShortcut(e.target)) return;
      e.preventDefault();
      setOpen(!useChannelsStore.getState().switcherOpen);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);

  if (!open) return null;
  return <SwitcherDialog onClose={() => setOpen(false)} />;
}

function SwitcherDialog({ onClose }: { onClose(): void }) {
  const [path] = useLocation();
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const q = useDebounced(text.trim(), TOPIC_SEARCH_DEBOUNCE_MS);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const workspaceId = Number(WORKSPACE_PATH.exec(path)?.[1] ?? NaN);
  const { data: channels } = useQuery<Channel[]>({ queryKey: qk.channels(), enabled: false });
  const { data: workspace } = useQuery<ProjectDetail>({ queryKey: qk.project(workspaceId), enabled: false });
  const { data: projects } = useQuery(myProjectsQuery());
  const { data: live } = useQuery<ProjectPresence[]>({ queryKey: qk.live(), enabled: false });
  const recent = useQuery(recentTopicsQuery());
  const searched = useQuery({ ...recentTopicsQuery({ q }), enabled: q !== '' });
  const users = useSession(s => s.users);
  const me = useSession(s => s.me?.id ?? null);

  const topics: readonly Topic[] = q === '' ? (recent.data ?? []) : (searched.data ?? []);
  const groups = useMemo(() => switcherGroups(text, {
    channels: channels ?? [],
    topics,
    projects: (projects ?? []) as ProjectSummary[],
    users: [...users.values()],
    live: live ?? [],
    me,
    workspace: Number.isFinite(workspaceId) && workspace ? { projectId: workspaceId, files: workspace.files } : null,
  }), [text, channels, topics, projects, users, live, me, workspaceId, workspace]);
  const items = useMemo(() => selectable(groups), [groups]);
  useEffect(() => setActive(0), [text]);
  const current = items[Math.min(active, items.length - 1)];

  useEffect(() => {
    if (!current) return;
    list.current?.querySelector(`[data-key="${current.key}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [current]);

  const open = (item: SwitcherItem, newTab: boolean) => {
    if (!item.url) return;
    if (newTab) window.open(item.url, '_blank', 'noopener');
    else navigate(item.url);
    onClose();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length === 0) return;
      setActive(i => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    } else if (e.key === 'Enter' && current && !e.nativeEvent.isComposing) {
      e.preventDefault();
      open(current, e.metaKey || e.ctrlKey);
    }
  };

  const mod = formatShortcut('Mod+Enter').join(isMacPlatform() ? '' : '+');
  return (
    <Dialog open onClose={onClose} title="快速切换" size="md" hideHeader className="lt-qs" initialFocus={input}>
      <div className="lt-qs-field">
        <Search aria-hidden="true" />
        <input
          ref={input}
          className="lt-qs-input"
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="搜索频道、话题、论文、人、文件"
          aria-label="快速切换"
          role="combobox"
          aria-expanded="true"
          aria-controls="lt-qs-results"
          aria-activedescendant={current ? `lt-qs-${current.key}` : undefined}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div ref={list} id="lt-qs-results" className="lt-qs-results" role="listbox" aria-label="结果">
        {groups.map(g => (
          <div key={g.kind} role="group" aria-label={g.label} className="lt-qs-group">
            <div className="lt-qs-group-title" aria-hidden="true">{g.label}</div>
            {g.items.map(item => (
              <div
                key={item.key}
                id={`lt-qs-${item.key}`}
                data-key={item.key}
                role="option"
                aria-selected={item === current}
                aria-disabled={item.url === null || undefined}
                className="lt-qs-item"
                data-active={item === current || undefined}
                onMouseMove={() => {
                  const i = items.indexOf(item);
                  if (i >= 0 && i !== active) setActive(i);
                }}
                onMouseDown={e => e.preventDefault()}
                onClick={e => open(item, e.metaKey || e.ctrlKey)}
              >
                <ItemRow item={item} />
              </div>
            ))}
          </div>
        ))}
        {groups.length === 0 && <div className="lt-qs-empty">{text.trim() ? '没有找到' : '输入名字开始搜索'}</div>}
      </div>
      <div className="lt-qs-hint" aria-hidden="true">↑↓ 选择 · Enter 打开 · {mod} 在新标签打开</div>
    </Dialog>
  );
}

function ItemRow({ item }: { item: SwitcherItem }) {
  switch (item.kind) {
    case 'channel':
      return (
        <>
          <ChannelAvatar id={item.channel.id} name={item.channel.name} size={24} />
          <span className="lt-qs-main">{item.channel.name}</span>
          <span className="lt-qs-sub">{item.channel.myRole === null ? '未加入' : `${item.channel.memberCount} 位成员`}</span>
        </>
      );
    case 'topic':
      return (
        <>
          <span className="lt-qs-icon"><TopicIcon topic={item.topic} size={20} /></span>
          <span className="lt-qs-main">{item.topic.title}</span>
          <span className="lt-qs-sub">{item.channelName ? `# ${item.channelName}` : ''}</span>
        </>
      );
    case 'paper':
      return (
        <>
          <span className="lt-qs-icon"><DocTile projectId={item.project.id} title={item.project.name} size={20} /></span>
          <span className="lt-qs-main">{item.project.name}</span>
          <span className="lt-qs-sub">{item.channelName ? `# ${item.channelName}` : ''}</span>
        </>
      );
    case 'person':
      return (
        <>
          <Avatar user={{ name: item.user.displayName, colorIndex: item.user.colorIndex }} size={24} online={item.user.online} decorative />
          <span className="lt-qs-main">{item.user.displayName}</span>
          <span className="lt-qs-sub">
            {item.editing ? `正在编辑 ${item.editing.projectName}` : `@${item.user.username} · ${item.user.online ? '在线' : '离线'}`}
          </span>
        </>
      );
    case 'file': {
      const p = item.file.path;
      const slash = p.lastIndexOf('/');
      return (
        <>
          <span className="lt-qs-icon"><FileText aria-hidden="true" /></span>
          <span className="lt-qs-main" lang="en">{p.slice(slash + 1)}</span>
          <span className="lt-qs-sub" lang="en">{slash > 0 ? p.slice(0, slash) : ''}</span>
        </>
      );
    }
  }
}
