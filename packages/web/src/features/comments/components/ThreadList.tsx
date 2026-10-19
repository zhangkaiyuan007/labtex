// The paper-wide list of open comments: the review column's "全部" scope and the rail's 批注 tab (the
// fixed export ReviewPanel). Detached threads first (DESIGN §2.5 游离分组), then one group per file; each
// row shows the starter, the time, two lines of the first comment and the number of replies.

import type { CommentThread } from '@labtex/shared';
import { useUser } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/index.ts';
import { liveMessages } from '../data.ts';
import { formatCommentTime } from '../format.ts';

export interface ThreadGroups { detached: CommentThread[]; files: Array<{ path: string; threads: CommentThread[] }> }

/** Open threads grouped for the list (pure; exported for tests). */
export function groupOpenThreads(list: readonly CommentThread[] | undefined): ThreadGroups {
  const detached: CommentThread[] = [];
  const files = new Map<string, CommentThread[]>();
  for (const t of list ?? []) {
    if (t.resolvedAt !== null) continue;
    if (t.detachedAt !== null || t.fileId === null) detached.push(t);
    else files.set(t.pathHint, [...(files.get(t.pathHint) ?? []), t]);
  }
  return {
    detached,
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, threads]) => ({ path, threads: threads.sort((a, b) => a.lineHint - b.lineHint) })),
  };
}

/** `testIds = false` leaves out the §8.10 selectors (the rail list, so they stay unique on the page). */
export function ThreadList({ threads, selectedId, onOpen, testIds = true }: {
  threads: readonly CommentThread[] | undefined; selectedId: number | null; onOpen: (t: CommentThread) => void; testIds?: boolean;
}) {
  const { detached, files } = groupOpenThreads(threads);
  if (detached.length === 0 && files.length === 0) return <p className="lt-review-empty">还没有批注。选中文字后点"批注"添加。</p>;
  return (
    <div className="lt-thread-list">
      {detached.length > 0 && (
        <section data-testid={testIds ? T.threadsDetached : undefined}>
          <h3 className="lt-thread-list-group">游离批注（{detached.length}）</h3>
          <ul>{detached.map(t => <ThreadRow key={t.id} thread={t} selected={t.id === selectedId} onOpen={onOpen} />)}</ul>
        </section>
      )}
      {files.map(g => (
        <section key={g.path}>
          <h3 className="lt-thread-list-group lt-mono" title={g.path}>{g.path}</h3>
          <ul>{g.threads.map(t => <ThreadRow key={t.id} thread={t} selected={t.id === selectedId} onOpen={onOpen} />)}</ul>
        </section>
      ))}
    </div>
  );
}

function ThreadRow({ thread, selected, onOpen }: { thread: CommentThread; selected: boolean; onOpen: (t: CommentThread) => void }) {
  const messages = liveMessages(thread);
  const first = messages[0];
  const user = useUser(first?.authorId ?? thread.createdBy);
  const name = user?.displayName ?? '已删除的用户';
  return (
    <li>
      <button type="button" className="lt-thread-row" data-active={selected || undefined} onClick={() => onOpen(thread)}>
        <span className="lt-thread-row-head">
          <Avatar user={{ name, colorIndex: user?.colorIndex ?? 0 }} size={20} decorative />
          <span className="lt-comment-name" data-ucolor={user?.colorIndex ?? 0}>{name}</span>
          <span className="lt-comment-time">{formatCommentTime(first?.createdAt ?? thread.createdAt)}</span>
        </span>
        <span className="lt-thread-row-text">{first?.body ?? ''}</span>
        {messages.length > 1 && <span className="lt-thread-row-replies">{messages.length - 1} 条回复</span>}
      </button>
    </li>
  );
}
