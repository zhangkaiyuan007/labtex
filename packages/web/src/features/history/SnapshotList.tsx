// The snapshot column (DESIGN §2.7, 320 wide): "● 有未快照的改动 [比较]" (56), sticky day headers (28),
// snapshot entries (72): time, trigger icon, label pill, an "AI" mark (edits made through MCP) and short sha; the author and co-authors as a
// 16px avatar group with their names; "+1,318 −257 · §3.2 §4". Click selects a snapshot, Shift+click a
// range; ↑ ↓ (with Shift) do the same from the keyboard. Older pages load when the end scrolls into view.

import type { ColorIndex, CommitView, SnapshotTrigger, UserSummary } from '@labtex/shared';
import { Archive, ArrowDownToLine, ArrowUpFromLine, Clock, FilePlus, Power, Quote, RotateCcw, Save, Timer, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { T } from '../../app/testids.ts';
import { AvatarStack, Button, Skeleton, Spinner, Tooltip, type StackPerson } from '../../app/ui/index.ts';
import { joinNames } from '../../app/format.ts';
import { commitSummary, formatTime, groupByDay, shortSha, TRIGGER_LABELS } from './format.ts';

const TRIGGER_ICONS: Readonly<Record<SnapshotTrigger, LucideIcon>> = {
  idle: Clock, interval: Timer, manual: Save, anchor: Quote, 'pre-restore': Archive, restore: RotateCcw, import: FilePlus, shutdown: Power,
  pull: ArrowDownToLine, push: ArrowUpFromLine,
};

export interface SnapshotListProps {
  commits: readonly CommitView[];
  loading: boolean;
  /** The list could not be loaded at all (the page shows the error): no "no snapshots yet". */
  failed: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  /** The last older page failed: it is not asked for again until the user says so. */
  loadMoreFailed: boolean;
  onLoadMore(): void;
  /** history_state.dirty_since: show the "unsnapshotted changes" entry. */
  dirtySince: number | null;
  /** May take a snapshot ([比较] on the dirty entry). */
  canSnapshot: boolean;
  snapshotting: boolean;
  onCompareDirty(): void;
  /** The shas whose changes are being compared, and the one a range ends at. */
  selected: ReadonlySet<string>;
  focus: string | null;
  onSelect(c: CommitView, extend: boolean): void;
  users: ReadonlyMap<number, UserSummary>;
}

/** The people of a snapshot: author first, then the co-authors (unknown ids get a neutral entry). */
export function peopleOf(c: CommitView, users: ReadonlyMap<number, UserSummary>): StackPerson[] {
  const ids = [...(c.authorId === null ? [] : [c.authorId]), ...c.coauthorIds];
  return ids.map(id => {
    const u = users.get(id);
    return { id, name: u?.displayName ?? `用户 ${id}`, colorIndex: (u?.colorIndex ?? id % 8) as ColorIndex };
  });
}

function SnapshotEntry({ c, people, selected, edge, focus, onSelect }: {
  c: CommitView; people: StackPerson[]; selected: boolean; edge: 'start' | 'end' | 'both' | null; focus: boolean;
  onSelect(c: CommitView, extend: boolean): void;
}) {
  const Icon = TRIGGER_ICONS[c.trigger];
  const names = people.map(p => p.name);
  return (
    <div
      id={`lt-history-commit-${c.sha}`}
      role="option"
      aria-selected={selected}
      className="lt-history-commit"
      data-testid={T.commit(c.sha)}
      data-selected={selected || undefined}
      data-edge={edge ?? undefined}
      data-focus={focus || undefined}
      onClick={(e: MouseEvent) => onSelect(c, e.shiftKey)}
    >
      <div className="lt-history-commit-line1">
        <span className="lt-history-commit-time">{formatTime(c.createdAt)}</span>
        <Tooltip content={TRIGGER_LABELS[c.trigger]}>
          <span className="lt-history-trigger" role="img" aria-label={TRIGGER_LABELS[c.trigger]}><Icon aria-hidden="true" /></span>
        </Tooltip>
        {c.label !== null && <span className="lt-history-label" title={c.label}>{c.label}</span>}
        {c.viaAgent && (
          <Tooltip content="包含 AI 助手（Claude Code、Codex 等，经 MCP）写的改动">
            <span className="lt-history-agent" tabIndex={0}>AI</span>
          </Tooltip>
        )}
        <span className="lt-history-commit-sha">{shortSha(c.sha)}</span>
      </div>
      <div className="lt-history-commit-line2">
        {people.length > 0
          ? <>
              <AvatarStack users={people} size={16} max={3} label={joinNames(names)} />
              <span className="lt-history-commit-names">{joinNames(names, 3)}</span>
            </>
          : <span className="lt-history-commit-names">自动保存</span>}
      </div>
      <div className="lt-history-commit-line3" title={c.sections.join('\n') || undefined}>{commitSummary(c)}</div>
    </div>
  );
}

export function SnapshotList(p: SnapshotListProps) {
  const sentinel = useRef<HTMLDivElement>(null);
  const { hasMore, loadingMore, loadMoreFailed, onLoadMore } = p;

  // Load older pages as the end of the list comes into view — but not after a failure, or a sentinel
  // that stays in view would ask again and again.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || loadMoreFailed || typeof IntersectionObserver !== 'function') return;
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting) && !loadingMore) onLoadMore();
    }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loadingMore, loadMoreFailed, onLoadMore]);

  // Keep the focused entry visible (keyboard selection, a sha from the URL).
  useEffect(() => {
    if (!p.focus) return;
    document.getElementById(`lt-history-commit-${p.focus}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [p.focus]);

  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0 || p.commits.length === 0) return;
    e.preventDefault();
    const i = p.focus === null ? -1 : p.commits.findIndex(c => c.sha === p.focus);
    const next = p.commits[Math.min(p.commits.length - 1, Math.max(0, i + step))];
    if (next) p.onSelect(next, e.shiftKey);
  };

  const groups = groupByDay(p.commits);
  const multi = p.selected.size > 1;
  const order = p.commits.filter(c => p.selected.has(c.sha)).map(c => c.sha);
  const edgeOf = (sha: string): 'start' | 'end' | 'both' | null => {
    if (!multi || !p.selected.has(sha)) return null;
    if (sha === order[0]) return 'start';
    return sha === order.at(-1) ? 'end' : null;
  };

  return (
    <div className="lt-history-snapshots-scroll">
      {p.dirtySince !== null && (
        <div className="lt-history-dirty">
          <span className="lt-history-dirty-dot" aria-hidden="true" />
          <span className="lt-history-dirty-text">有未快照的改动</span>
          {p.canSnapshot && (
            <Button size="sm" loading={p.snapshotting} onClick={p.onCompareDirty} data-testid={T.saveVersion}>比较</Button>
          )}
        </div>
      )}
      {p.loading && <div className="lt-history-snapshots-loading"><Skeleton lines={8} label="正在载入快照" /></div>}
      {!p.loading && !p.failed && p.commits.length === 0 && <p className="lt-history-empty">还没有快照。编辑后停一会儿，会自动保存一个。</p>}
      <div role="listbox" aria-label="快照" aria-multiselectable="true" tabIndex={p.commits.length > 0 ? 0 : -1} onKeyDown={onKeyDown}
           aria-activedescendant={p.focus ? `lt-history-commit-${p.focus}` : undefined} className="lt-history-commits"
           data-range={multi || undefined}>
        {groups.map(g => (
          <div key={`${g.label}-${g.commits[0]!.sha}`} role="group" aria-label={g.label}>
            <div className="lt-history-day" aria-hidden="true">{g.label}</div>
            {g.commits.map(c => (
              <SnapshotEntry key={c.sha} c={c} people={peopleOf(c, p.users)} selected={p.selected.has(c.sha)} edge={edgeOf(c.sha)}
                             focus={c.sha === p.focus} onSelect={p.onSelect} />
            ))}
          </div>
        ))}
      </div>
      {p.hasMore && (
        <div ref={sentinel} className="lt-history-more" data-failed={p.loadMoreFailed || undefined}>
          {p.loadingMore
            ? <Spinner size={16} label="正在载入更早的快照" />
            : p.loadMoreFailed
              ? <><span role="alert">读取更早的快照失败</span><Button size="sm" variant="ghost" onClick={p.onLoadMore}>重试</Button></>
              : <Button size="sm" variant="ghost" onClick={p.onLoadMore}>更早的快照</Button>}
        </div>
      )}
    </div>
  );
}
