// ReviewPanel({projectId}) — the fixed export of the comments feature (ARCH §8.4): the 批注 panel of the
// workspace rail (ARCH §8.2 "rail 面板 … 或批注列表（WP8）"; DESIGN §2.4 工作区 rail). It lists the open
// comments of the whole paper — detached ones first, then by file and line — with the "已解决 (n)"
// popover. Choosing one opens its file at the anchor (EditorBus) and its card in the review column.
//
// The cards themselves live in the editor's review column (extension/column.tsx). Showing this panel is the
// rail's "批注" switch of DESIGN §2.5 布局, so it opens that column too.

import type { CommentThread } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { useContext, useEffect } from 'react';
import type { ProjectPanelProps } from '../../../app/contracts.ts';
import { EditorBusContext } from '../../../app/contexts.ts';
import { links, navigate } from '../../../app/links.ts';
import { useMe } from '../../../app/stores/session.ts';
import { Badge } from '../../../app/ui/index.ts';
import { projectQuery, useThreads } from '../data.ts';
import { useComments } from '../store.ts';
import { ResolvedButton } from './ResolvedList.tsx';
import { groupOpenThreads, ThreadList } from './ThreadList.tsx';

export function ReviewPanel({ projectId }: ProjectPanelProps) {
  const threads = useThreads(projectId);
  const role = useQuery(projectQuery(projectId)).data?.myRole ?? 'viewer';
  const me = useMe();
  const bus = useContext(EditorBusContext);
  const selectedId = useComments(s => s.selectedThreadId);
  const { detached, files } = groupOpenThreads(threads);
  const openCount = detached.length + files.reduce((n, g) => n + g.threads.length, 0);

  useEffect(() => {
    useComments.getState().enterProject(projectId);
    useComments.getState().setPanelOpen(true);
  }, [projectId]);

  const open = (t: CommentThread) => {
    const store = useComments.getState();
    store.select(t.id);
    store.setScope('file');
    store.setPanelOpen(true);
    if (!bus) {
      navigate(links.project(projectId, { thread: t.id }));
      return;
    }
    // The editor showing the thread's file completes this (selects the card, moves the cursor to it).
    store.setPendingFocus({ projectId, threadId: t.id, opened: t.fileId !== null, quiet: true });
    if (t.fileId !== null) {
      bus.openFile(t.fileId, t.detachedAt === null ? { anchor: { from: t.from, to: t.to }, flash: true, line: t.lineHint } : { line: t.lineHint });
    }
  };

  return (
    <section className="lt-review-list" aria-label="批注">
      <header className="lt-review-list-header">
        <h2 className="lt-review-title">批注</h2>
        <Badge count={openCount} label={`${openCount} 条未解决的批注`} />
        <span className="lt-review-list-spacer" />
        <ResolvedButton threads={threads} projectId={projectId} role={role} meId={me?.id ?? null} local />
      </header>
      <div className="lt-review-list-body">
        {threads === undefined ? <p className="lt-review-empty">正在加载批注…</p> : <ThreadList threads={threads} selectedId={selectedId} onOpen={open} testIds={false} />}
      </div>
    </section>
  );
}
