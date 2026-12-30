// ProjectListPage `/projects` (DESIGN §2.11; ARCH §4.4 #48, #53, #54): header 48 with "← 返回" (the page is
// outside the app shell, like /settings and /admin), [导入 zip] and [+ 新建论文] (not for guests), tabs 全部 / 已归档 / 回收站 and a filter, then a table — name, channel,
// my role, latest activity (sortable). Rows open the paper; the ⋯ menu archives, deletes (owner) and opens
// the channel. The recycle bin shows the days left and [恢复] for the owner and site admins.

import { can, PROJECT_UNDELETE_DAYS, type ProjectSummary } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowLeft, ArrowUp, MoreHorizontal, Plus, Search, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { api } from '../../../app/api.ts';
import { links, navigate } from '../../../app/links.ts';
import { usePageTitle } from '../../../app/notify.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
// Not through app/ui/index.ts: that would put DocTile in the entry chunk (DESIGN §2.11 tile, final review).
import { DocTile } from '../../../app/ui/DocTile.tsx';
import { Button, Input, Menu, RoleBadge, Skeleton, Tabs, tabPanelProps, toast, type MenuEntry } from '../../../app/ui/index.ts';
import { channelsQuery, daysLeft, projectListQuery, putProject, type ProjectListFilter } from '../data.ts';
import { DeleteProjectDialog } from '../dialogs/ProjectSettingsDialog.tsx';
import { NewProjectDialog } from '../dialogs/NewProjectDialog.tsx';
import { formatListTime } from '../format.ts';
import { errorText } from '../hooks.ts';
import './ProjectList.css';

type SortKey = 'name' | 'channel' | 'role' | 'activity';
const ROLE_ORDER = { owner: 0, editor: 1, commenter: 2, viewer: 3 } as const;

export function ProjectListPage() {
  usePageTitle('论文');
  const qc = useQueryClient();
  const me = useSession(s => s.me);
  const [tab, setTab] = useState<ProjectListFilter>('all');
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'activity', desc: true });
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ProjectSummary | null>(null);
  const list = useQuery(projectListQuery(tab));
  const channels = useQuery(channelsQuery());
  const channelNames = useMemo(() => new Map((channels.data ?? []).map(c => [c.id, c.name])), [channels.data]);
  const channelName = (id: number) => channelNames.get(id) ?? null;
  const isGuest = me?.siteRole === 'guest';
  const now = Date.now();

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const out = (list.data ?? []).filter(p => needle === '' || p.name.toLowerCase().includes(needle));
    const dir = sort.desc ? -1 : 1;
    const by: Record<SortKey, (a: ProjectSummary, b: ProjectSummary) => number> = {
      name: (a, b) => a.name.localeCompare(b.name, 'zh-CN'),
      channel: (a, b) => (channelNames.get(a.channelId) ?? '').localeCompare(channelNames.get(b.channelId) ?? '', 'zh-CN'),
      role: (a, b) => ROLE_ORDER[a.myRole] - ROLE_ORDER[b.myRole],
      activity: (a, b) => a.lastActivityAt - b.lastActivityAt,
    };
    return out.sort((a, b) => dir * by[sort.key](a, b) || b.id - a.id);
  }, [list.data, filter, sort, channelNames]);

  const setSortKey = (key: SortKey) => setSort(s => (s.key === key ? { key, desc: !s.desc } : { key, desc: key === 'activity' }));

  const archive = async (p: ProjectSummary, archived: boolean) => {
    try {
      const { project } = await api('PATCH /api/projects/:projectId', { projectId: p.id }, { archived });
      putProject(qc, project);
      toast({ kind: 'success', message: archived ? `已归档《${p.name}》` : `已取消归档《${p.name}》` });
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const restore = async (p: ProjectSummary) => {
    try {
      const { project } = await api('POST /api/projects/:projectId/undelete', { projectId: p.id });
      putProject(qc, project);
      toast({ kind: 'success', message: `已恢复《${p.name}》`, action: { label: '打开', onClick: () => navigate(links.project(p.id)) } });
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const menuFor = (p: ProjectSummary): MenuEntry[] => {
    const owner = can(p.myRole, 'project.admin');
    return [
      { id: 'open', label: '打开', onSelect: () => navigate(links.project(p.id)) },
      { id: 'channel', label: '在频道中查看', onSelect: () => navigate(links.topic(p.channelId, p.topicId)) },
      ...(owner ? [
        { type: 'separator' as const },
        { id: 'archive', label: p.archived ? '取消归档' : '归档', onSelect: () => void archive(p, !p.archived) },
        { id: 'delete', label: '删除', danger: true, onSelect: () => setDeleting(p) },
      ] : []),
    ];
  };

  const sortHeader = (key: SortKey, label: string) => (
    <th scope="col" aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="lt-plist-sort" onClick={() => setSortKey(key)}>
        {label}
        {sort.key === key && (sort.desc ? <ArrowDown size={12} aria-hidden /> : <ArrowUp size={12} aria-hidden />)}
      </button>
    </th>
  );

  return (
    <main className="lt-plist">
      <header className="lt-plist-head">
        <Button className="lt-plist-back" aria-label="返回" variant="ghost" size="sm" icon={<ArrowLeft />} onClick={() => navigate(links.home())}>返回</Button>
        <span className="lt-plist-sep" aria-hidden="true" />
        <h1 className="lt-plist-title">论文</h1>
        {!isGuest && (
          <div className="lt-plist-actions">
            <Button size="sm" icon={<Upload size={16} />} onClick={() => setCreating(true)}>导入 zip</Button>
            <Button size="sm" variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)} data-testid={T.projectNew}>新建论文</Button>
          </div>
        )}
      </header>
      <div className="lt-plist-bar">
        <Tabs
          idBase="lt-plist"
          label="论文列表"
          value={tab}
          onChange={setTab}
          items={[{ value: 'all', label: '全部' }, { value: 'archived', label: '已归档' }, { value: 'deleted', label: '回收站' }]}
        />
        <Input
          className="lt-plist-filter"
          leading={<Search size={16} aria-hidden />}
          placeholder="筛选"
          aria-label="按名称筛选"
          value={filter}
          onChange={e => setFilter(e.currentTarget.value)}
        />
      </div>
      <section {...tabPanelProps('lt-plist', tab)} className="lt-plist-body">
        {tab === 'deleted' && <p className="lt-plist-note">删除的论文保留 {PROJECT_UNDELETE_DAYS} 天，之后彻底删除</p>}
        {list.isPending ? (
          <Skeleton lines={4} />
        ) : list.isError ? (
          <p className="lt-plist-note" role="alert">{errorText(list.error, '论文列表加载失败')}</p>
        ) : rows.length === 0 ? (
          <p className="lt-plist-empty">
            {tab === 'all' && filter === '' ? '还没有论文' : tab === 'deleted' ? '回收站是空的' : '没有符合的论文'}
            {tab === 'all' && filter === '' && !isGuest && (
              <Button size="sm" variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>新建论文</Button>
            )}
          </p>
        ) : (
          <table className="lt-plist-table">
            <thead>
              <tr>
                {sortHeader('name', '名称')}
                {sortHeader('channel', '频道')}
                {sortHeader('role', '我的角色')}
                {sortHeader('activity', tab === 'deleted' ? '删除时间' : '最近活动')}
                <th scope="col"><span className="lt-visually-hidden">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(p => {
                const cname = channelName(p.channelId);
                const left = p.deletedAt !== null ? daysLeft(p.deletedAt, now, PROJECT_UNDELETE_DAYS) : null;
                return (
                  <tr
                    key={p.id}
                    data-testid={`project-row-${p.id}`}
                    onClick={() => tab !== 'deleted' && navigate(links.project(p.id))}
                    data-clickable={tab !== 'deleted' || undefined}
                  >
                    <td className="lt-plist-name">
                      <span className="lt-plist-name-cell">
                        <DocTile projectId={p.id} title={p.name} size={24} />
                        {tab === 'deleted'
                          ? <span className="lt-plist-name-text" title={p.name}>{p.name}</span>
                          : <Link className="lt-plist-name-text" title={p.name} href={links.project(p.id)} onClick={e => e.stopPropagation()}>{p.name}</Link>}
                      </span>
                    </td>
                    <td className="lt-plist-channel">
                      {cname !== null ? <Link href={links.channel(p.channelId)} title={cname} onClick={e => e.stopPropagation()}># {cname}</Link> : '—'}
                    </td>
                    <td><RoleBadge role={p.myRole} /></td>
                    <td className="lt-plist-time">
                      {tab === 'deleted' && p.deletedAt !== null ? (
                        <span className="lt-plist-left">剩 {left} 天</span>
                      ) : formatListTime(p.lastActivityAt, now)}
                    </td>
                    <td className="lt-plist-more" onClick={e => e.stopPropagation()}>
                      {tab === 'deleted' ? (
                        (p.ownerId === me?.id || me?.siteRole === 'admin') && <Button size="sm" onClick={() => void restore(p)}>恢复</Button>
                      ) : (
                        <Menu items={menuFor(p)} label={`${p.name} 的操作`}>
                          <button type="button" className="lt-member-more" aria-label={`${p.name} 的操作`}>
                            <MoreHorizontal size={16} aria-hidden />
                          </button>
                        </Menu>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
      {creating && <NewProjectDialog defaultChannelId={null} onClose={() => setCreating(false)} />}
      {deleting && <DeleteProjectDialog project={deleting} onClose={() => setDeleting(null)} />}
    </main>
  );
}
