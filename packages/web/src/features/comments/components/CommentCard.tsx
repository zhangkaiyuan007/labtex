// CommentCard (DESIGN §4.10, §2.5): one comment thread. 222 wide; header with a 20px avatar, the name in
// the user's colour, ✓ (resolve, first comment only) and ⋯; the time below; the body truncated at 100
// characters or 3 lines; replies behind a 2px --lt-comment-bar; a reply box; "↗ 已发到 …" once promoted.
// Detached cards (variant 'detached') have a dashed border, a 游离 tag, the quoted original above the body,
// and [查看快照] / [重新挂到选区].
//
// Permissions (ARCH §4.3, §4.4 #66–68): comment.write to reply, resolve or delete one's own thread (delete
// only while nobody else replied); comment.moderate for anyone's; editing a comment is its author's (#40).

import { can, type CommentThread, type Message, type ProjectRole } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Check, MoreHorizontal } from 'lucide-react';
import { useRef, useState, type MouseEvent, type ReactNode, type Ref } from 'react';
import { links } from '../../../app/links.ts';
import { useMe, useSession, useUser } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar, Button, Dialog, IconButton, Menu, toast, type MenuEntry } from '../../../app/ui/index.ts';
import { deleteComment, deleteThread, editComment, liveMessages, replyToThread, setThreadResolved } from '../data.ts';
import { collapsedBody, formatCommentTime } from '../format.ts';
import { AppLink } from './AppLink.tsx';
import { PromotedLink } from './PromotedLink.tsx';
import { ThreadQuote } from './QuoteBlock.tsx';
import { ReplyBox } from './ReplyBox.tsx';
import { cssDurationMs, SendNonce, wait } from './text.ts';

/** How long the "已解决 · 撤销" toast stays (DESIGN §2.5). */
const RESOLVED_TOAST_MS = 5000;
/** The collapse when resolving is --lt-dur-base (200 ms); this is used where the stylesheet is missing. */
const COLLAPSE_FALLBACK_MS = 200;

export interface CommentCardProps {
  thread: CommentThread;
  projectId: number;
  role: ProjectRole;
  variant?: 'card' | 'detached';
  active?: boolean;
  /** Positioned by the review column: absolutely placed, hidden until its first placement. */
  positioned?: boolean;
  cardRef?: Ref<HTMLDivElement>;
  /** A click on the card itself (not on its controls). */
  onActivate?: () => void;
  onHover?: (hovering: boolean) => void;
  /** Detached cards inside an editor: anchor the thread to the current selection. */
  onReanchor?: () => Promise<void>;
  onPromote?: () => void;
}

type Confirm = { kind: 'thread' } | { kind: 'reply'; message: Message } | null;

export function CommentCard({
  thread, projectId, role, variant = 'card', active = false, positioned = false, cardRef, onActivate, onHover, onReanchor, onPromote,
}: CommentCardProps) {
  const qc = useQueryClient();
  const me = useMe();
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [editing, setEditing] = useState<{ id: number; body: string } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const replyNonce = useRef(new SendNonce());

  const messages = liveMessages(thread);
  const [first, ...replies] = messages;
  const canWrite = can(role, 'comment.write');
  const canModerate = can(role, 'comment.moderate');
  const isStarter = me !== null && thread.createdBy === me.id;
  const othersReplied = messages.some(m => m.authorId !== thread.createdBy);
  const canResolve = canWrite && (isStarter || canModerate);
  const canDeleteThread = canModerate || (canWrite && isStarter && !othersReplied);

  const run = async (what: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    try {
      await what();
      return true;
    } catch (err) {
      toast({ kind: 'error', message: `${failure}：${err instanceof Error ? err.message : String(err)}` });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const resolve = () =>
    run(async () => {
      // DESIGN §2.5: the card folds away (--lt-dur-base) while the request runs; it leaves the list after both.
      setLeaving(true);
      try {
        await setThreadResolved(qc, thread.id, true, wait(cssDurationMs('--lt-dur-base', COLLAPSE_FALLBACK_MS)));
      } catch (err) {
        setLeaving(false);
        throw err;
      }
      toast({
        message: '已解决', duration: RESOLVED_TOAST_MS,
        action: { label: '撤销', onClick: () => void setThreadResolved(qc, thread.id, false).catch(() => toast({ kind: 'error', message: '撤销失败' })) },
      });
    }, '解决失败');

  const sendReply = () => {
    const body = reply.trim();
    if (!body) return;
    void run(async () => {
      const r = await replyToThread(qc, thread.id, body, replyNonce.current.for(body));
      replyNonce.current.sent();
      setReply('');
      warnIgnored(r.ignoredMentions);
    }, '回复失败');
  };

  const saveEdit = () => {
    if (!editing || editing.body.trim() === '') return;
    void run(async () => {
      await editComment(qc, editing.id, editing.body.trim());
      setEditing(null);
    }, '保存失败');
  };

  const copyLink = () => {
    const url = `${location.origin}${links.project(projectId, { thread: thread.id })}`;
    navigator.clipboard?.writeText(url).then(() => toast({ message: '已复制链接', id: 'comment-link' }), () => toast({ kind: 'error', message: '复制失败' }));
  };

  const headerMenu: MenuEntry[] = [
    ...(first && me && first.authorId === me.id ? [{ id: 'edit', label: '编辑', onSelect: () => setEditing({ id: first.id, body: first.body }) }] : []),
    { id: 'delete', label: '删除', danger: true, disabled: !canDeleteThread, onSelect: () => setConfirm({ kind: 'thread' }) },
    { id: 'link', label: '复制链接', onSelect: copyLink },
    ...(onPromote ? [{ id: 'promote', label: '发到频道讨论', disabled: !canWrite, onSelect: onPromote }] : []),
  ];

  const onCardClick = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a, textarea, input, [role="menu"], [role="listbox"]')) return;
    onActivate?.();
  };

  return (
    <div
      ref={cardRef}
      className="lt-comment-card"
      data-variant={variant}
      data-active={active || undefined}
      data-busy={busy || undefined}
      data-leaving={leaving || undefined}
      data-positioned={positioned || undefined}
      data-testid={T.thread(thread.id)}
      onClick={onCardClick}
      onFocus={e => {
        // Keyboard focus entering the card activates it like a click (DESIGN §2.5 点击或聚焦一张卡片).
        if (!active && !e.currentTarget.contains(e.relatedTarget as Node | null)) onActivate?.();
      }}
      onMouseEnter={onHover ? () => onHover(true) : undefined}
      onMouseLeave={onHover ? () => onHover(false) : undefined}
    >
      {first ? (
        <CommentHead
          message={first}
          detached={variant === 'detached'}
          actions={
            <>
              <IconButton
                size="xs"
                label="解决"
                icon={<Check />}
                data-testid={T.threadResolve}
                disabled={!canResolve || reply.trim() !== ''}
                onClick={() => void resolve()}
              />
              <Menu items={headerMenu} label="批注操作" placement="bottom-end">
                <IconButton size="xs" label="更多操作" icon={<MoreHorizontal />} />
              </Menu>
            </>
          }
        />
      ) : null}

      {variant === 'detached' && (
        <div className="lt-comment-detached">
          <ThreadQuote thread={thread} />
          <div className="lt-comment-detached-actions">
            {thread.snapshotSha && (
              <AppLink className="lt-comment-textbtn" href={links.history(projectId, thread.snapshotSha)}>查看快照</AppLink>
            )}
            {onReanchor && canModerate && (
              <button type="button" className="lt-comment-textbtn" onClick={() => void run(onReanchor, '重新挂上失败')}>重新挂到选区</button>
            )}
          </div>
        </div>
      )}

      {first && (editing?.id === first.id
        ? <EditBox value={editing.body} projectId={projectId} onChange={body => setEditing({ id: first.id, body })} onSave={saveEdit} onCancel={() => setEditing(null)} />
        : <CommentBody body={first.body} />)}

      {replies.map(m => (
        <div key={m.id} className="lt-comment-reply">
          <CommentHead
            message={m}
            small
            actions={
              (m.authorId === me?.id || canModerate) && (
                <Menu
                  label="回复操作"
                  placement="bottom-end"
                  items={[
                    ...(m.authorId === me?.id ? [{ id: 'edit', label: '编辑', onSelect: () => setEditing({ id: m.id, body: m.body }) }] : []),
                    { id: 'delete', label: '删除', danger: true, onSelect: () => setConfirm({ kind: 'reply', message: m }) },
                  ]}
                >
                  <IconButton size="xs" label="回复操作" icon={<MoreHorizontal />} className="lt-comment-reply-more" />
                </Menu>
              )
            }
          />
          {editing?.id === m.id
            ? <EditBox value={editing.body} projectId={projectId} onChange={body => setEditing({ id: m.id, body })} onSave={saveEdit} onCancel={() => setEditing(null)} />
            : <CommentBody body={m.body} />}
        </div>
      ))}

      {canWrite && (
        <ReplyBox projectId={projectId} value={reply} onChange={setReply} onSubmit={sendReply} disabled={busy} label="回复批注" data-testid={T.threadReply} />
      )}

      {thread.promotedMessageId !== null && <PromotedLink projectId={projectId} messageId={thread.promotedMessageId} />}

      <Dialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        size="sm"
        title={confirm?.kind === 'reply' ? '删除回复' : '删除批注线程'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>取消</Button>
            <Button
              variant="danger"
              loading={busy}
              onClick={async () => {
                const c = confirm;
                const ok = await run(
                  () => (c?.kind === 'reply' ? deleteComment(qc, c.message.id) : deleteThread(qc, projectId, thread.id)),
                  '删除失败',
                );
                if (ok) setConfirm(null);
              }}
            >
              删除
            </Button>
          </>
        }
      >
        {confirm?.kind === 'reply' ? '这条回复会被删除。' : '整个批注线程和其中的回复都会被删除，无法恢复。'}
      </Dialog>
    </div>
  );
}

/** Avatar, name in the user's colour, the time; `actions` on the right. */
function CommentHead({ message, actions, small = false, detached = false }: {
  message: Message; actions?: ReactNode; small?: boolean; detached?: boolean;
}) {
  const user = useUser(message.authorId);
  const name = user?.displayName ?? '已删除的用户';
  return (
    <div className="lt-comment-head" data-small={small || undefined}>
      <Avatar user={{ name, colorIndex: user?.colorIndex ?? 0 }} size={small ? 16 : 20} decorative />
      <div className="lt-comment-who">
        <span className="lt-comment-name" data-ucolor={user?.colorIndex ?? 0}>{name}</span>
        {detached && <span className="lt-comment-tag">游离</span>}
        <time className="lt-comment-time" dateTime={new Date(message.createdAt).toISOString()}>
          {formatCommentTime(message.createdAt)}{message.editedAt !== null ? ' · 已编辑' : ''}
        </time>
      </div>
      {actions && <div className="lt-comment-actions">{actions}</div>}
    </div>
  );
}

/** A comment body, collapsed with 展开 / 收起 past 100 characters or 3 lines (DESIGN §4.10). */
export function CommentBody({ body }: { body: string }) {
  const [expanded, setExpanded] = useState(false);
  const short = collapsedBody(body);
  return (
    <div className="lt-comment-body">
      {short === null || expanded ? body : short}
      {short !== null && (
        <button type="button" className="lt-comment-textbtn lt-comment-expand" onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}

function EditBox({ value, projectId, onChange, onSave, onCancel }: {
  value: string; projectId: number; onChange: (v: string) => void; onSave: () => void; onCancel: () => void;
}) {
  return (
    <div className="lt-comment-edit">
      <ReplyBox projectId={projectId} value={value} onChange={onChange} onSubmit={onSave} onCancel={onCancel} placeholder="" label="编辑批注" />
      <div className="lt-comment-buttons">
        <Button size="sm" variant="ghost" onClick={onCancel}>取消</Button>
        <Button size="sm" variant="primary" disabled={value.trim() === ''} onClick={onSave}>保存</Button>
      </div>
    </div>
  );
}

/** ARCH §8.7: "李四 看不到这篇论文，没有通知他" for every @-mentioned person without comment.read. */
export function warnIgnored(ids: readonly number[]): void {
  const users = useSession.getState().users;
  for (const id of ids) toast({ message: `${users.get(id)?.displayName ?? '对方'} 看不到这篇论文，没有通知他` });
}
