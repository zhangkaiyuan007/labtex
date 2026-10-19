// The resolved list (DESIGN §2.5 已解决列表): a 280-wide popover from the "已解决 (n)" button, at most
// calc(100vh − 180px) high, items 4 apart, most recently resolved first. Each item: "来自 method.tex",
// [重新打开] [删除], the quoted original, the comments read-only, and "张三 10:42 标记为已解决".

import { can, type CommentThread, type ProjectRole } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Check, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useUser } from '../../../app/stores/session.ts';
import { Button, IconButton, Popover, toast } from '../../../app/ui/index.ts';
import { deleteThread, liveMessages, resolvedThreads, setThreadResolved } from '../data.ts';
import { fileName, formatCommentTime } from '../format.ts';
import { useComments } from '../store.ts';
import { CommentBody } from './CommentCard.tsx';
import { PlainQuote } from './QuoteBlock.tsx';

/**
 * The "已解决 (n)" button and its popover. The review column's popover is the shared one (a ?thread= link
 * to a resolved thread opens it); `local` gives the rail list its own, so the two never open together.
 */
export function ResolvedButton({ threads, projectId, role, meId, local = false }: {
  threads: readonly CommentThread[] | undefined; projectId: number; role: ProjectRole; meId: number | null; local?: boolean;
}) {
  const sharedOpen = useComments(s => s.resolvedOpen);
  const setSharedOpen = useComments(s => s.setResolvedOpen);
  const [localOpen, setLocalOpen] = useState(false);
  const open = local ? localOpen : sharedOpen;
  const setOpen = local ? setLocalOpen : setSharedOpen;
  const list = resolvedThreads(threads);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      label="已解决的批注"
      placement="bottom-end"
      width={280}
      className="lt-resolved"
      content={
        list.length === 0
          ? <p className="lt-resolved-empty">没有已解决的批注</p>
          : <ul className="lt-resolved-list">{list.map(t => <ResolvedItem key={t.id} thread={t} projectId={projectId} role={role} meId={meId} />)}</ul>
      }
    >
      {/* ✓ n in the 230 px header (DESIGN §2.5 wireframe); the name is the full "已解决 (n)". */}
      <IconButton size="xs" label={`已解决 (${list.length})`} icon={<Check />} tooltip>
        <span aria-hidden="true">{list.length}</span>
        <span className="lt-visually-hidden">已解决 ({list.length})</span>
      </IconButton>
    </Popover>
  );
}

function ResolvedItem({ thread, projectId, role, meId }: { thread: CommentThread; projectId: number; role: ProjectRole; meId: number | null }) {
  const qc = useQueryClient();
  const resolver = useUser(thread.resolvedBy);
  const selected = useComments(s => s.selectedThreadId === thread.id);
  const messages = liveMessages(thread);
  const starter = meId !== null && thread.createdBy === meId;
  const canWrite = can(role, 'comment.write');
  const canModerate = can(role, 'comment.moderate');
  const canReopen = canWrite && (starter || canModerate);
  const canDelete = canModerate || (canWrite && starter && messages.every(m => m.authorId === thread.createdBy));
  const [confirming, setConfirming] = useState(false);
  const fail = (what: string) => (err: unknown) => toast({ kind: 'error', message: `${what}：${err instanceof Error ? err.message : String(err)}` });
  return (
    <li className="lt-resolved-item" data-active={selected || undefined}>
      <div className="lt-resolved-head">
        <span className="lt-resolved-from">来自 <b>{fileName(thread.pathHint)}</b></span>
        <IconButton size="xs" label="重新打开" icon={<RotateCcw />} disabled={!canReopen}
          onClick={() => void setThreadResolved(qc, thread.id, false).catch(fail('重新打开失败'))} />
        <IconButton size="xs" label="删除" icon={<Trash2 />} disabled={!canDelete} onClick={() => setConfirming(true)} />
      </div>
      {/* A dialog would close the popover it was opened from: the confirmation is inline. */}
      {confirming && (
        <div className="lt-resolved-confirm" role="group" aria-label="删除批注线程">
          <span>删除整个线程？无法恢复。</span>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>取消</Button>
          <Button size="sm" variant="danger" onClick={() => void deleteThread(qc, projectId, thread.id).catch(fail('删除失败'))}>删除</Button>
        </div>
      )}
      <PlainQuote text={thread.quotedText} />
      {messages.map(m => <ResolvedMessage key={m.id} authorId={m.authorId} at={m.createdAt} body={m.body} />)}
      {thread.resolvedAt !== null && (
        <p className="lt-resolved-by"><b>{resolver?.displayName ?? '有人'}</b> {formatCommentTime(thread.resolvedAt)} 标记为已解决</p>
      )}
    </li>
  );
}

function ResolvedMessage({ authorId, at, body }: { authorId: number | null; at: number; body: string }) {
  const user = useUser(authorId);
  return (
    <div className="lt-resolved-message">
      <span className="lt-comment-name" data-ucolor={user?.colorIndex ?? 0}>{user?.displayName ?? '已删除的用户'}</span>
      <time className="lt-comment-time">{formatCommentTime(at)}</time>
      <CommentBody body={body} />
    </div>
  );
}
