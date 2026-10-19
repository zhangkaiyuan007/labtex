// "正在编辑" (DESIGN §2.2, §4.3; ARCH §8.8): Twitch's LIVE list for papers. Data: GET /api/live and the
// presence.project events (data/events.ts). Only papers where someone is editing (mode = 'editing'); for
// readers without project.read (`users = null`) the row shows the count only and does nothing.
//
// Ordered by the number of editors, then by the latest input. 5 rows, "显示更多" adds 10. Resting 150 ms
// on a row prefetches the paper (REST queries and the editor / PDF chunks, never a socket: §8.13).
// Clicking opens the workspace following the person of the mini avatar (/p/:id?follow=…), or just the
// workspace when I am the only one editing.

import type { ProjectPresence, PresenceUser, Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import { useMemo, useState, type MouseEvent } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { HoverCard } from '../../../app/ui/HoverCard.tsx';
import { useHoverPrefetch } from '../data/prefetch.ts';
import { compileQuery, myProjectsQuery, useLive } from '../data/queries.ts';
import { ago } from '../format.ts';
import { editorsOf, sectionText } from '../ui/hooks.ts';
import { DocTile } from '../ui/icons.tsx';

export const LIVE_INITIAL = 5;
export const LIVE_MORE = 10;

export interface LiveEntry {
  presence: ProjectPresence;
  editors: PresenceUser[];
  /** Editors, or the bare count for restricted entries. */
  count: number;
  restricted: boolean;
  lastInputAt: number;
}

/** The papers with someone editing, in display order (ARCH §8.8). */
export function liveEntries(list: readonly ProjectPresence[] | undefined): LiveEntry[] {
  return (list ?? []).flatMap(p => {
    if (p.users === null) return p.userCount > 0 ? [{ presence: p, editors: [], count: p.userCount, restricted: true, lastInputAt: 0 }] : [];
    const editors = editorsOf(p);
    if (editors.length === 0) return [];
    return [{ presence: p, editors, count: editors.length, restricted: false, lastInputAt: editors[0]!.lastInputAt }];
  }).sort((a, b) => b.count - a.count || b.lastInputAt - a.lastInputAt || a.presence.projectId - b.presence.projectId);
}

export function useLiveEntries(): LiveEntry[] {
  const { data } = useLive();
  return useMemo(() => liveEntries(data), [data]);
}

/** The section most editors are in, with the most recent of them (second line "§3.2 Method · 张三"). */
function mainSection(editors: PresenceUser[]): { text: string; who: PresenceUser } | null {
  const lead = editors[0];
  if (!lead) return null;
  const bySection = new Map<string, PresenceUser[]>();
  for (const u of editors) {
    const key = sectionText(u);
    if (key === '') continue;
    bySection.set(key, [...(bySection.get(key) ?? []), u]);
  }
  let best: { text: string; who: PresenceUser } | null = null;
  let bestCount = 0;
  for (const [text, users] of bySection) {
    if (users.length > bestCount) {
      best = { text, who: users[0]! };
      bestCount = users.length;
    }
  }
  return best ?? { text: lead.filePath?.split('/').pop() ?? '', who: lead };
}

/** Where a click on the row leads (DESIGN §4.3: follow the mini-avatar person unless it is only me). */
export function liveTarget(e: LiveEntry, me: number | null): string {
  const lead = e.editors[0];
  if (!lead || (e.editors.length === 1 && lead.userId === me)) return links.project(e.presence.projectId);
  const other = lead.userId === me ? e.editors[1]! : lead;
  return links.project(e.presence.projectId, { follow: other.userId });
}

function useLastMessage(topicId: number, channelId: number): Topic['lastMessage'] {
  const { data } = useQuery<Topic[]>({ queryKey: qk.topics(channelId), enabled: false });
  return data?.find(t => t.id === topicId)?.lastMessage ?? null;
}

function BuildLine({ projectId }: { projectId: number }) {
  const { data } = useQuery({ ...compileQuery(projectId), staleTime: 60_000, retry: false });
  const b = data?.build;
  if (!b) return null;
  if (b.outcome === 'ok') {
    return <div className="lt-live-card-build" data-ok="">✓ 编译通过 · {ago(b.finishedAt)}{b.pageCount ? ` · ${b.pageCount} 页` : ''}</div>;
  }
  return <div className="lt-live-card-build">✖ {b.errors > 0 ? `${b.errors} 个错误` : '编译失败'}</div>;
}

/** The card of a paper someone is editing (DESIGN §4.3 悬停卡); also used by the right column's 论文 tab. */
export function LiveHoverCard({ entry }: { entry: LiveEntry }) {
  const users = useSession(s => s.users);
  const p = entry.presence;
  const last = useLastMessage(p.topicId, p.channelId);
  const author = last?.authorId != null ? users.get(last.authorId)?.displayName : null;
  return (
    <div className="lt-live-card">
      <div className="lt-live-card-title">{p.projectName}</div>
      <div className="lt-live-card-label">正在编辑</div>
      <ul className="lt-live-card-people">
        {entry.editors.map(u => (
          <li key={u.userId}>
            <a className="lt-live-card-person" href={links.project(p.projectId, { follow: u.userId })}
               onClick={e => { e.preventDefault(); navigate(links.project(p.projectId, { follow: u.userId })); }}>
              <Avatar user={{ name: u.name, colorIndex: u.colorIndex }} size={20} decorative />
              <span className="lt-live-card-name" data-ucolor={u.colorIndex}>{u.name}</span>
              <span className="lt-live-card-section">{sectionText(u)}</span>
              <span className="lt-live-card-dot" aria-hidden="true" />
              <span className="lt-live-card-follow">跟随</span>
            </a>
          </li>
        ))}
      </ul>
      <hr className="lt-live-card-rule" />
      <BuildLine projectId={p.projectId} />
      {last && <div className="lt-live-card-last">{author ? `${author}：` : ''}{last.preview}</div>}
    </div>
  );
}

/** The ⚠ third line: the latest build failed, for editors and owners only (DESIGN §4.3). */
function FailureLine({ projectId }: { projectId: number }) {
  const { data: mine } = useQuery(myProjectsQuery());
  const role = mine?.find(p => p.id === projectId)?.myRole;
  const { data } = useQuery({ ...compileQuery(projectId), staleTime: 60_000, retry: false, enabled: role === 'editor' || role === 'owner' });
  const b = data?.build;
  if (!b || b.outcome === 'ok' || (role !== 'editor' && role !== 'owner')) return null;
  return (
    <span className="lt-live-fail">
      <AlertTriangle aria-hidden="true" />编译失败{b.errors > 0 ? ` · ${b.errors} 个错误` : ''}
    </span>
  );
}

export function LivePaperItem({ entry }: { entry: LiveEntry }) {
  const me = useSession(s => s.me?.id ?? null);
  const p = entry.presence;
  const hover = useHoverPrefetch(entry.restricted ? null : p.projectId);
  const lead = entry.editors[0];
  const section = mainSection(entry.editors);
  const label = `${p.projectName}，${entry.count} 人正在编辑${section ? `，${section.text}` : ''}`;
  const body = (
    <>
      <span className="lt-live-tile">
        <DocTile projectId={p.projectId} title={p.projectName} size={32} />
        {lead && <Avatar className="lt-live-mini" user={{ name: lead.name, colorIndex: lead.colorIndex }} size={16} decorative />}
      </span>
      <span className="lt-live-text">
        <span className="lt-live-line1">
          <span className="lt-live-title">{p.projectName}</span>
          {entry.editors.length > 1 && <span className="lt-live-more">+{entry.editors.length - 1}</span>}
        </span>
        <span className="lt-live-line2">
          {entry.restricted ? `${entry.count} 人在编辑` : section ? `${section.text}${section.who ? ` · ${section.who.name}` : ''}` : ''}
        </span>
        {!entry.restricted && <FailureLine projectId={p.projectId} />}
      </span>
      <span className="lt-live-count"><span className="lt-live-dot" aria-hidden="true" />{entry.count}</span>
    </>
  );
  if (entry.restricted) {
    return <div className="lt-live-row" data-restricted="" data-testid={T.livePaper(p.projectId)} aria-label={label}>{body}</div>;
  }
  const href = liveTarget(entry, me);
  const onClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;     // new tab: the browser does it
    e.preventDefault();
    navigate(href);
  };
  return (
    <HoverCard content={<LiveHoverCard entry={entry} />} label={`${p.projectName} 的编辑情况`}>
      <a className="lt-live-row" href={href} data-testid={T.livePaper(p.projectId)} aria-label={label} onClick={onClick} {...hover}>
        {body}
      </a>
    </HoverCard>
  );
}

export function LivePapers() {
  const entries = useLiveEntries();
  const [shown, setShown] = useState(LIVE_INITIAL);
  const [open, setOpen] = useState(true);
  if (entries.length === 0) return null;
  return (
    <section className="lt-live" aria-label="正在编辑">
      <button type="button" className="lt-side-section" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span className="lt-live-dot" aria-hidden="true" />
        <span className="lt-side-section-title">正在编辑 · {entries.length}</span>
        <ChevronDown className="lt-side-chevron" data-open={open || undefined} aria-hidden="true" />
      </button>
      {open && (
        <>
          <ul className="lt-live-list">
            {entries.slice(0, shown).map(e => <li key={e.presence.projectId}><LivePaperItem entry={e} /></li>)}
          </ul>
          {entries.length > shown && (
            <button type="button" className="lt-side-more" onClick={() => setShown(n => n + LIVE_MORE)}>显示更多</button>
          )}
        </>
      )}
    </section>
  );
}

/** Phones: the horizontal strip, 88 high, 64-wide cells with a 48 tile and two lines (DESIGN §2.10). */
export function LiveStrip() {
  const entries = useLiveEntries();
  const me = useSession(s => s.me?.id ?? null);
  if (entries.length === 0) return null;
  return (
    <section className="lt-live-strip" aria-label="正在编辑">
      <div className="lt-live-strip-title">正在编辑</div>
      <ul className="lt-live-strip-list">
        {entries.map(e => (
          <li key={e.presence.projectId}>
            <a className="lt-live-strip-cell" href={e.restricted ? undefined : liveTarget(e, me)} data-testid={T.livePaper(e.presence.projectId)}
               onClick={ev => {
                 if (e.restricted) return;
                 ev.preventDefault();
                 navigate(liveTarget(e, me));
               }}>
              <span className="lt-icon-wrap">
                <DocTile projectId={e.presence.projectId} title={e.presence.projectName} size={48} />
                <span className="lt-live-dot" aria-hidden="true" />
              </span>
              <span className="lt-live-strip-name">{e.presence.projectName}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

