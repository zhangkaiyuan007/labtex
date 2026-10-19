// HistoryPage (`/p/:projectId/history/:sha?`, DESIGN §2.7): a whole page, like Overleaf's history view.
//
//   top bar 40   ← 返回编辑 │ <paper> · 历史 │ 对比 [from ▾] ↔ [to ▾]  [统一 | 并排]
//   files 240    diff (flex)    snapshots 320 (+ action bar 52: [恢复到此版本] [打标签] ⋯)
//
// The URL's sha selects that snapshot (compared with the one before it); selecting another snapshot
// rewrites the URL in place. A sha the first page does not have is looked up by sha (one round trip, sent
// with the first page); only when that lookup fails for another reason than "no such snapshot" are the
// older pages searched one by one, as far back as the history goes. Below 600 px the page only says it is
// not available on phones (DESIGN §2.10).
// A paper the reader cannot see (404) is the app's NotFound page, like every other 404 route.

import { can } from '@labtex/shared';
import type { CommitView } from '@labtex/shared';
import { BINARY } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronDown, Download, Ellipsis } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'wouter';
import type { HistoryPageProps } from '../../app/contracts.ts';
import { NotFound } from '../../app/layout/NotFound.tsx';
import { links } from '../../app/links.ts';
import { usePageTitle } from '../../app/notify.ts';
import { useSession } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { Button, IconButton, Menu, SegmentedControl, Skeleton, toast, type MenuEntry } from '../../app/ui/index.ts';
import { ChangedFiles } from './ChangedFiles.tsx';
import { errorText, flattenPages, isNotFound, takeSnapshot, useCommit, useDiff, useHistory, useProject } from './data.ts';
import { DiffView } from './DiffView.tsx';
import { formatMoment, shortSha } from './format.ts';
import { LabelDialog } from './LabelDialog.tsx';
import { RestoreDialog } from './RestoreDialog.tsx';
import {
  comparisonOf, EMPTY_TREE_SHA, extendTo, fromChoices, initialComparison, selectedShas, toChoices, type Comparison,
} from './selection.ts';
import { SnapshotList } from './SnapshotList.tsx';
import { useHistoryStore, type DiffMode } from './store.ts';
import './history.css';

/** Phones get no history (DESIGN §2.10: v2). */
const PHONE_QUERY = '(max-width: 599px)';

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((cb: () => void) => {
    if (typeof matchMedia !== 'function') return () => {};
    const mq = matchMedia(query);
    mq.addEventListener('change', cb);
    return () => mq.removeEventListener('change', cb);
  }, [query]);
  return useSyncExternalStore(subscribe, () => typeof matchMedia === 'function' && matchMedia(query).matches, () => false);
}

const MODE_OPTIONS = [{ value: 'unified', label: '统一' }, { value: 'split', label: '并排' }] as const;

function downloadUrl(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
}

export function HistoryPage({ projectId, sha }: HistoryPageProps) {
  const phone = useMediaQuery(PHONE_QUERY);
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const project = useProject(projectId);
  const history = useHistory(projectId);
  const users = useSession(s => s.users);
  const store = useHistoryStore();
  const [dialog, setDialog] = useState<'restore' | 'label' | null>(null);
  const [snapshotting, setSnapshotting] = useState(false);

  usePageTitle(project.data ? `${project.data.name} · 历史` : '历史');

  // A different paper starts from a clean selection.
  useEffect(() => {
    if (useHistoryStore.getState().projectId !== projectId) useHistoryStore.getState().reset(projectId);
  }, [projectId]);

  const commits = useMemo(() => flattenPages(history.data), [history.data]);
  const dirtySince = history.data?.pages[0]?.dirtySince ?? null;
  const head = commits[0]?.sha ?? null;
  const cmp = store.projectId === projectId ? store.comparison : null;
  // The link's snapshot when the loaded pages do not have it: asked for together with the first page.
  const linkInList = sha !== null && commits.some(c => c.sha === sha);
  const linked = useCommit(projectId, sha !== null && !linkInList ? sha : null);
  const linkedCommit = linked.data?.sha === sha ? linked.data : undefined;
  // The lookup failed for another reason than "no such snapshot": page back to it instead.
  const pageForLink = linked.isError && !isNotFound(linked.error);

  // The URL's sha is applied when it changes (first load, back / forward, a link) — not on every render:
  // a range or a picked base keeps the URL's `to` but is not what the URL alone would select, and a click
  // changes the selection before the router hands down the rewritten URL. `appliedSha` is the URL value
  // last handled.
  const appliedSha = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (store.projectId !== projectId) {
      appliedSha.current = undefined;
      return;
    }
    if (commits.length === 0 || (appliedSha.current === sha && cmp !== null)) return;
    if (sha !== null && cmp?.to === sha) {
      appliedSha.current = sha;   // a click selected it and rewrote the URL
      return;
    }
    const found = initialComparison(commits, sha);
    if (found) {
      appliedSha.current = sha;
      store.select(found, found.to);
      // Opening the page without a sha: the address bar names what is shown, so it can be shared.
      if (sha === null) navigate(links.history(projectId, found.to), { replace: true });
      return;
    }
    // Older than what is loaded: the snapshot fetched by sha.
    if (linkedCommit) {
      appliedSha.current = sha;
      const c = comparisonOf(linkedCommit);
      store.select(c, c.to);
      return;
    }
    if (!linked.isError) return;   // still on its way
    // The lookup failed (network, server): page back until it turns up or the history ends. A page that failed
    // (after the query's own retries) ends the search rather than asking again on every render.
    if (pageForLink && history.hasNextPage && !history.isFetchNextPageError) {
      if (!history.isFetchingNextPage) void history.fetchNextPage();
      return;
    }
    // Not in this paper's history (or it could not be read): show the newest snapshot instead, once.
    const newest = comparisonOf(commits[0]!);
    appliedSha.current = sha;
    store.select(newest, newest.to);
    toast({
      kind: 'error',
      message: pageForLink && history.hasNextPage ? '读取更早的快照失败，显示的是最新的快照' : '找不到这个版本，显示的是最新的快照',
    });
    navigate(links.history(projectId, newest.to), { replace: true });
  }, [store.projectId, projectId, commits, sha, cmp, history, navigate, store, linkedCommit, linked.isError, pageForLink]);

  const select = (c: Comparison, anchor: string | null) => {
    store.select(c, anchor);
    if (c.to !== sha) navigate(links.history(projectId, c.to), { replace: true });
  };

  const onSelectCommit = (c: CommitView, extend: boolean) => {
    const range = extend && store.anchor ? extendTo(commits, store.anchor, c.sha) : null;
    if (range) select(range, null);
    else select(comparisonOf(c), c.sha);
  };

  const diff = useDiff(projectId, cmp?.from ?? null, cmp?.to ?? null);
  const files = diff.data ?? [];
  const file = files.find(f => f.path === store.path) ?? files[0] ?? null;

  // The list as a whole: nothing loaded yet and the request failed (a failed older page keeps what is shown).
  const listFailed = history.isError && history.data === undefined;
  const listEmpty = history.isSuccess && commits.length === 0;
  // Looking up the snapshot of a link that is older than the loaded pages (by sha, or paging back to it).
  const seeking = sha !== null && commits.length > 0 && cmp?.to !== sha && !linkInList
    && (linked.isPending || (pageForLink && history.hasNextPage && !history.isFetchNextPageError));

  const role = project.data?.myRole ?? null;
  const canWrite = can(role, 'history.write', { archived: project.data?.archived ?? false });
  const target = cmp ? commits.find(c => c.sha === cmp.to) ?? (linkedCommit?.sha === cmp.to ? linkedCommit : null) : null;

  const compareDirty = async () => {
    setSnapshotting(true);
    try {
      const c = await takeSnapshot(qc, projectId);
      if (c) select(comparisonOf(c), c.sha);
      else toast({ message: '没有新的改动，和最新的快照相同' });
    } catch (err) {
      toast({ kind: 'error', message: errorText(err, '生成快照失败') });
    } finally {
      setSnapshotting(false);
    }
  };

  if (isNotFound(history.error) || isNotFound(project.error)) return <NotFound />;

  if (phone) {
    return (
      <div className="lt-history-phone" data-testid={T.history}>
        <p>历史版本暂不在手机上提供，请在电脑上打开。</p>
        <Button icon={<ArrowLeft />} onClick={() => navigate(links.project(projectId))}>返回论文</Button>
      </div>
    );
  }

  const fromLabel = !cmp ? '—' : cmp.from === EMPTY_TREE_SHA ? '空白' : shortSha(cmp.from);
  const toLabel = !cmp ? '—' : cmp.to === head ? '当前' : shortSha(cmp.to);
  const entry = (c: CommitView, checked: boolean, onSelect: () => void): MenuEntry => ({
    id: c.sha, checked, onSelect,
    label: `${formatMoment(c.createdAt)} · ${shortSha(c.sha)}${c.label ? ` · ${c.label}` : ''}`,
  });
  const fromItems: MenuEntry[] = cmp ? [
    ...fromChoices(commits, cmp).slice(0, 50).map(c => entry(c, c.sha === cmp.from, () => select({ from: c.sha, to: cmp.to }, null))),
    ...(history.hasNextPage ? [] : [{ id: 'empty', label: '空白（第一个快照之前）', checked: cmp.from === EMPTY_TREE_SHA,
      onSelect: () => select({ from: EMPTY_TREE_SHA, to: cmp.to }, null) }]),
  ] : [];
  const toItems: MenuEntry[] = cmp
    ? toChoices(commits, cmp).slice(0, 50).map(c => entry(c, c.sha === cmp.to, () => select({ from: cmp.from, to: c.sha }, c.sha)))
    : [];

  return (
    <div className="lt-history" data-testid={T.history}>
      <header className="lt-history-top">
        <Button variant="ghost" size="sm" icon={<ArrowLeft />} onClick={() => navigate(links.project(projectId))}>返回编辑</Button>
        <h1 className="lt-history-title" title={project.data?.name}>
          {project.data ? `${project.data.name} · 历史` : '历史'}
        </h1>
        <div className="lt-history-compare" aria-label="对比的两个版本" role="group">
          <span className="lt-history-compare-label">对比</span>
          <Menu items={fromItems} label="从哪个版本开始比较">
            <Button variant="ghost" size="sm" disabled={!cmp} className="lt-history-compare-pick">
              <span className="lt-mono">{fromLabel}</span><ChevronDown aria-hidden="true" />
            </Button>
          </Menu>
          <span aria-hidden="true">↔</span>
          <Menu items={toItems} label="比较到哪个版本">
            <Button variant="ghost" size="sm" disabled={!cmp} className="lt-history-compare-pick">
              <span className={toLabel === '当前' ? undefined : 'lt-mono'}>{toLabel}</span><ChevronDown aria-hidden="true" />
            </Button>
          </Menu>
        </div>
        <SegmentedControl<DiffMode> options={MODE_OPTIONS} value={store.mode} onChange={store.setMode} label="差异显示方式" />
      </header>

      <div className="lt-history-body">
        <div className="lt-history-files-col">
          {cmp && diff.isPending && <div className="lt-history-files-loading"><Skeleton lines={4} label="正在比较" /></div>}
          {diff.isSuccess && <ChangedFiles files={files} selected={file?.path ?? null} onSelect={store.setPath} />}
        </div>

        <main className="lt-history-diff-col">
          {diff.isError && <p className="lt-history-placeholder" role="alert">{errorText(diff.error, '读取改动失败')}</p>}
          {diff.isSuccess && files.length === 0 && <p className="lt-history-placeholder">这两个版本之间没有改动。</p>}
          {cmp && file && <DiffView key={`${cmp.from}:${cmp.to}:${file.path}`} projectId={projectId} from={cmp.from} to={cmp.to} file={file} mode={store.mode} />}
          {listFailed && (
            <div className="lt-history-placeholder lt-history-failed" role="alert">
              <p>{errorText(history.error, '读取历史失败')}</p>
              <Button size="sm" loading={history.isFetching} onClick={() => void history.refetch()}>重试</Button>
            </div>
          )}
          {!cmp && seeking && <p className="lt-history-placeholder" role="status">正在查找这个版本…</p>}
          {!cmp && listEmpty && <p className="lt-history-placeholder">还没有快照。</p>}
        </main>

        <aside className="lt-history-snapshots" aria-label="快照">
          <SnapshotList
            commits={commits}
            loading={history.isPending}
            failed={listFailed}
            hasMore={history.hasNextPage}
            loadingMore={history.isFetchingNextPage}
            loadMoreFailed={history.isFetchNextPageError}
            onLoadMore={() => void history.fetchNextPage()}
            dirtySince={dirtySince}
            canSnapshot={canWrite}
            snapshotting={snapshotting}
            onCompareDirty={() => void compareDirty()}
            selected={selectedShas(commits, cmp)}
            focus={cmp?.to ?? null}
            onSelect={onSelectCommit}
            users={users}
          />
          {target && (
            <div className="lt-history-actions">
              {canWrite && (
                <>
                  <Button size="sm" data-testid={T.restore} onClick={() => setDialog('restore')}>恢复到此版本</Button>
                  <Button size="sm" variant="ghost" onClick={() => setDialog('label')}>{target.label ? '改标签' : '打标签'}</Button>
                </>
              )}
              <Menu items={[{ id: 'zip', label: '下载这个版本的 zip', icon: <Download />, onSelect: () => downloadUrl(BINARY.historyZip(projectId, target.sha)) }]}>
                <IconButton size="sm" label="更多" icon={<Ellipsis />} menu className="lt-history-more-actions" />
              </Menu>
            </div>
          )}
        </aside>
      </div>

      {dialog === 'restore' && target && head !== null && (
        <RestoreDialog projectId={projectId} commit={target} head={head} onClose={() => setDialog(null)} onRestored={c => select(comparisonOf(c), c.sha)} />
      )}
      {dialog === 'label' && target && <LabelDialog projectId={projectId} commit={target} onClose={() => setDialog(null)} />}
    </div>
  );
}
