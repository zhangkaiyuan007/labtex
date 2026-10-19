// System lines (DESIGN §4.8): centred chips for membership, topic and paper operations and comment digests;
// lifecycle cards for a failing compile, a new paper and a labelled version, updated in place when the
// server bumps `rev`. Text follows Buzz's rule "verb · object · result", names not ids, the 7-digit sha
// last. A field the server redacted (§2.3) simply drops its part of the sentence. An event type this
// client does not know shows the generic chip "一条无法显示的事件".

import { BINARY, type Channel, type ColorIndex, type Message, type SystemEvent } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { Tag } from 'lucide-react';
import type { ReactNode } from 'react';
import { formatElapsed } from '../../../app/format.ts';
import { links, navigate } from '../../../app/links.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { AvatarStack } from '../../../app/ui/Avatar.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { clock, paperAbbrev, paperColor } from '../format.ts';

const ROLE_NAMES: Readonly<Record<string, string>> = {
  owner: '所有者', editor: '编辑者', commenter: '评论者', viewer: '查看者', admin: '管理员', member: '成员', guest: '访客',
};

export function roleName(role: string): string {
  return ROLE_NAMES[role] ?? role;
}

function useNames() {
  const users = useSession(s => s.users);
  return (id: number | null | undefined) => (id == null ? '某人' : (users.get(id)?.displayName ?? '某人'));
}

function useChannelName(id: number): string {
  const { data } = useQuery<Channel[]>({ queryKey: qk.channels(), enabled: false });
  return data?.find(c => c.id === id)?.name ?? '另一个频道';
}

const Name = ({ children }: { children: ReactNode }) => <span className="lt-sys-name">{children}</span>;

function LinkPart({ to, children }: { to: string; children: ReactNode }) {
  return (
    <a className="lt-sys-link" href={to} onClick={e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      navigate(to);
    }}>
      {children}
    </a>
  );
}

function Chip({ children, people, muted = false }: { children: ReactNode; people?: Array<{ id: number; name: string; colorIndex: ColorIndex }>; muted?: boolean }) {
  return (
    <div className="lt-sys-row">
      <div className="lt-sys-chip" data-muted={muted || undefined}>
        {people && people.length > 0 && <AvatarStack users={people} size={16} max={3} label={people.map(p => p.name).join('、')} />}
        <span className="lt-sys-text">{children}</span>
      </div>
    </div>
  );
}

function TopicMovedText({ ev, inTopicId }: { ev: Extract<SystemEvent, { type: 'topic_moved' }>; inTopicId: number }) {
  const name = useNames();
  const from = useChannelName(ev.fromChannelId);
  const to = useChannelName(ev.toChannelId);
  // The moved topic itself carries the target's copy; the source channel's "一般" carries the other one.
  if (inTopicId === ev.topicId) return <><Name>{name(ev.by)}</Name> 把话题从 # {from} 移了过来</>;
  return <><Name>{name(ev.by)}</Name> 把话题移到了 <LinkPart to={links.topic(ev.toChannelId, ev.topicId)}># {to} ↗</LinkPart></>;
}

/** The chip sentence of one event (null for card types and unknown events). */
function ChipText({ m, ev }: { m: Message; ev: SystemEvent }): ReactNode {
  const name = useNames();
  switch (ev.type) {
    case 'topic_renamed':
      return <><Name>{name(ev.by)}</Name> 把话题改名为 {ev.to}</>;
    case 'topic_moved':
      return <TopicMovedText ev={ev} inTopicId={m.container.kind === 'topic' ? m.container.topicId : -1} />;
    case 'topic_state': {
      const verb = { closed: '关闭了话题', reopened: '重新打开了话题', resolved: '标记为已解决', unresolved: '取消了已解决' }[ev.state];
      return <><Name>{name(ev.by)}</Name> {verb}</>;
    }
    case 'project_renamed':
      return <><Name>{name(ev.by)}</Name> 把论文改名为 {ev.to}</>;
    case 'project_archived':
      return <><Name>{name(ev.by)}</Name> {ev.archived ? '归档了论文' : '取消了归档'}</>;
    case 'comments_digest': {
      const verb = ev.action === 'added' ? '添加了' : '解决了';
      const sections = ev.sections.length > 0 ? ` · ${ev.sections.map(s => (/^\d/.test(s) ? `§${s}` : s)).join(' ')}` : '';
      const first = ev.threadIds[0];
      return (
        <>
          <Name>{name(ev.userId)}</Name> {verb} {ev.count} 条批注{sections}
          {first !== undefined && <> <LinkPart to={links.project(ev.projectId, { thread: first })}>查看</LinkPart></>}
        </>
      );
    }
    case 'moved_to_comment':
      return <><Name>{name(ev.by)}</Name> 把一条消息转为批注 <LinkPart to={links.project(ev.projectId, { thread: ev.threadId })}>↗</LinkPart></>;
    case 'history_restored': {
      const what = ev.paths === null ? '把论文' : `把 ${ev.paths.length} 个文件`;
      return <><Name>{name(ev.by)}</Name> {what}恢复到 <span className="lt-sys-sha">{ev.sha.slice(0, 7)}</span></>;
    }
    case 'compile_failed': {
      const lasted = ev.until !== null ? ` · 失败持续 ${formatElapsed(ev.until - ev.since)}` : '';
      return <>✔ 编译恢复{lasted}{ev.recoveredBy !== null && <> · <Name>{name(ev.recoveredBy)}</Name>修复</>}</>;
    }
    default:
      return null;
  }
}

/** Consecutive member_joined lines as one chip: "◐◑ 赵六、钱七 加入了论文（编辑者）". */
function JoinedChip({ messages }: { messages: Message[] }) {
  const users = useSession(s => s.users);
  const evs = messages.map(m => m.system).filter((e): e is Extract<SystemEvent, { type: 'member_joined' }> => e?.type === 'member_joined');
  const first = evs[0];
  if (!first) return null;
  const people = evs.map(e => {
    const u = users.get(e.userId);
    return { id: e.userId, name: u?.displayName ?? '某人', colorIndex: u?.colorIndex ?? 0 };
  });
  const where = first.projectId === null ? '频道' : '论文';
  return (
    <Chip people={people}>
      <Name>{people.map(p => p.name).join('、')}</Name> 加入了{where}（{roleName(first.role)}）
    </Chip>
  );
}

// ---------------------------------------------------------------------------------------------------
// Lifecycle cards (DESIGN §4.8.2)
// ---------------------------------------------------------------------------------------------------

function Card({ tone, icon, title, tag, children, actions }: {
  tone?: 'danger'; icon: ReactNode; title: ReactNode; tag?: ReactNode; children?: ReactNode; actions?: ReactNode;
}) {
  return (
    <div className="lt-sys-row">
      <div className="lt-life-card" data-tone={tone}>
        <div className="lt-life-icon">{icon}</div>
        <div className="lt-life-main">
          <div className="lt-life-title">
            <span className="lt-life-title-text">{title}</span>
            {tag && <span className="lt-life-tag">{tag}</span>}
          </div>
          {children && <div className="lt-life-desc">{children}</div>}
          {actions && <div className="lt-life-actions">{actions}</div>}
        </div>
      </div>
    </div>
  );
}

function CompileFailedCard({ ev, now }: { ev: Extract<SystemEvent, { type: 'compile_failed' }>; now: number }) {
  const name = useNames();
  const err = ev.firstError;
  const where = err?.path ? ` · ${err.path}${err.line !== null ? `:${err.line}` : ''}` : '';
  const jump = err?.fileId != null ? links.project(ev.projectId, { file: err.fileId, ...(err.line !== null ? { line: err.line } : {}) }) : null;
  return (
    <Card
      tone="danger"
      icon={<span className="lt-life-bang" aria-hidden="true">!</span>}
      title={`编译失败${where}`}
      tag={`持续 ${formatElapsed(now - ev.since)}`}
      actions={(
        <>
          <Button size="sm" onClick={() => navigate(links.project(ev.projectId, { logs: 1 }))}>查看日志</Button>
          {jump && err?.line != null && <Button size="sm" onClick={() => navigate(jump)}>跳到第 {err.line} 行</Button>}
        </>
      )}
    >
      {err && <div className="lt-life-error" lang="en">{err.message}</div>}
      <div>
        {ev.compiler} · 首次失败 {clock(ev.since)}{ev.lastEditorId !== null && <> · {name(ev.lastEditorId)} 最后编辑</>}
      </div>
    </Card>
  );
}

/** The templates as the new-paper dialog names them (not their ids). */
const TEMPLATE_NAMES: Record<string, string> = { blank: '空白', article: '英文文章', 'article-zh': '中文文章' };

function ProjectCreatedCard({ ev, title }: { ev: Extract<SystemEvent, { type: 'project_created' }>; title: string | null }) {
  const name = useNames();
  const tpl = ev.template === 'import' ? '从 zip 导入' : `模板 ${TEMPLATE_NAMES[ev.template] ?? ev.template}`;
  return (
    <Card
      icon={<span className="lt-doc-tile" data-size="36" data-ocolor={paperColor(ev.projectId)} aria-hidden="true">{paperAbbrev(title ?? '论文')}</span>}
      title={title ? `新论文 · ${title}` : '新论文'}
      actions={<Button size="sm" onClick={() => navigate(links.project(ev.projectId))}>打开</Button>}
    >
      {tpl} · {name(ev.by)} 创建
    </Card>
  );
}

function VersionCard({ ev }: { ev: Extract<SystemEvent, { type: 'version_labeled' }> }) {
  const name = useNames();
  return (
    <Card
      icon={<Tag aria-hidden="true" />}
      title={<>版本 · {ev.label} · <span className="lt-sys-sha">{ev.sha.slice(0, 7)}</span></>}
      actions={(
        <>
          <Button size="sm" onClick={() => { location.href = BINARY.historyZip(ev.projectId, ev.sha); }}>下载 zip</Button>
          <Button size="sm" onClick={() => navigate(links.history(ev.projectId, ev.sha))}>对比上一版</Button>
        </>
      )}
    >
      {name(ev.by)} 标记
    </Card>
  );
}

export interface SystemRowProps {
  message: Message;
  merged: Message[];
  /** The title of the topic the line is in (a paper topic's title is the paper's name). */
  topicTitle?: string | null;
  now?: number;
}

export function SystemRow({ message, merged, topicTitle = null, now = Date.now() }: SystemRowProps) {
  const ev = message.system;
  if (!ev) return <Chip muted>一条无法显示的事件</Chip>;
  switch (ev.type) {
    case 'member_joined':
      return <JoinedChip messages={merged} />;
    case 'compile_failed':
      if (ev.state === 'failing') return <CompileFailedCard ev={ev} now={now} />;
      return <Chip><ChipText m={message} ev={ev} /></Chip>;
    case 'project_created':
      return <ProjectCreatedCard ev={ev} title={topicTitle} />;
    case 'version_labeled':
      return <VersionCard ev={ev} />;
    case 'topic_renamed':
    case 'topic_moved':
    case 'topic_state':
    case 'project_renamed':
    case 'project_archived':
    case 'comments_digest':
    case 'moved_to_comment':
    case 'history_restored':
      return <Chip><ChipText m={message} ev={ev} /></Chip>;
    default:
      return <Chip muted>一条无法显示的事件</Chip>;
  }
}

