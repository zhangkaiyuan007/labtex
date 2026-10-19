// One run of messages from one sender (DESIGN §4.6): bubbles in the channel timeline, compact rows in the
// discussion column — the same content in two densities. Each message has the hover action bar (shown
// after 200 ms by CSS, DESIGN §2.3), the same actions in a context menu (right click, or a 500 ms press on
// touch), and the states of §4.6.3 (sending, failed, edited, deleted, jump target, mentions me).

import type { Message } from '@labtex/shared';
import { AlertCircle, CornerUpLeft, MessageSquarePlus, MoreHorizontal } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { links } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { deleteMessage, messageToComment, pinMessage, toggleReaction } from '../data/actions.ts';
import { currentOutbox, useOutboxStore } from '../data/sending.ts';
import { PRESET_REACTIONS } from '../emoji.ts';
import { clock, fullTime } from '../format.ts';
import type { OutboxItem } from '../local-types.ts';
import { Markdown } from '../markdown/Markdown.tsx';
import { AnchorQuoteCard } from '../ui/AnchorQuoteCard.tsx';
import { useConfirm } from '../ui/confirm.tsx';
import { useTimelineEnv } from './context.ts';
import { Attachments, errText, Meta, PromotedLine, PromotedPill, Reactions, ReplyPreview } from './parts.tsx';
import type { Row } from './rows.ts';

type BubbleRow = Extract<Row, { kind: 'message' | 'pending' }>;

const LONG_PRESS_MS = 500;

function topicIdOf(m: Message): number {
  return m.container.kind === 'topic' ? m.container.topicId : -1;
}

/** The ⋯ menu entries of a message (also the context menu). */
function useMessageMenu(m: Message, own: boolean, topicPinned: boolean): { items: MenuEntry[]; confirmEl: ReactNode } {
  const env = useTimelineEnv();
  const [confirmEl, ask] = useConfirm();
  const topicId = topicIdOf(m);
  const items: MenuEntry[] = [];
  if (env.channelId !== null) {
    const url = links.message(env.channelId, topicId, m.id);
    items.push({
      id: 'copy-link', label: '复制链接', onSelect: () => {
        void navigator.clipboard?.writeText(new URL(url, location.origin).href)
          .then(() => toast({ message: '已复制链接', kind: 'success', id: 'copy-link' }), () => toast({ message: '无法访问剪贴板', kind: 'error' }));
      },
    });
  }
  if (own && !m.deleted && m.kind !== 'system' && env.perms.canPost) items.push({ id: 'edit', label: '编辑', onSelect: () => env.edit(m) });
  if (!m.deleted && env.perms.canPin(topicId)) {
    items.push(topicPinned
      ? { id: 'unpin', label: '取消置顶', onSelect: () => void pinMessage(topicId, null).catch(e => toast({ message: errText(e), kind: 'error' })) }
      : { id: 'pin', label: '置顶', onSelect: () => void pinMessage(topicId, m.id).catch(e => toast({ message: errText(e), kind: 'error' })) });
  }
  if (!m.deleted && (own || env.perms.canModerate)) {
    items.push({ type: 'separator' }, {
      id: 'delete', label: '删除', danger: true, onSelect: () => {
        void ask({ title: '删除这条消息？', body: '删除后其他人会看到"此消息已删除"。', confirm: '删除', danger: true }).then(ok => {
          if (ok) void deleteMessage(m.id).catch(e => toast({ message: errText(e), kind: 'error' }));
        });
      },
    });
  }
  return { items, confirmEl };
}

async function convertToComment(m: Message): Promise<void> {
  try {
    const { projectId, threadId } = await messageToComment(m);
    toast({ message: '已转为批注', kind: 'success', action: { label: '查看', onClick: () => { location.assign(links.project(projectId, { thread: threadId })); } } });
  } catch (e) {
    toast({ message: errText(e), kind: 'error' });
  }
}

/** Hover bar: 👍 ✅ 👀 ❓, reply, to-comment (quotes), ⋯. */
function ActionBar({ m, menu }: { m: Message; menu: MenuEntry[] }) {
  const env = useTimelineEnv();
  const react = (emoji: string) => void toggleReaction(m.id, emoji).catch(e => toast({ message: errText(e), kind: 'error' }));
  return (
    <div className="lt-msg-actions" role="toolbar" aria-label="消息操作">
      {env.perms.canPost && PRESET_REACTIONS.map(r => (
        <button key={r.emoji} type="button" className="lt-msg-react" aria-label={r.label} title={r.label} onClick={() => react(r.emoji)}>{r.emoji}</button>
      ))}
      {env.perms.canPost && <IconButton label="回复" icon={<CornerUpLeft />} size="sm" onClick={() => env.reply(m)} />}
      {m.kind === 'quote' && m.anchor && !m.anchor.redacted && (
        <IconButton label="转成批注" icon={<MessageSquarePlus />} size="sm" onClick={() => void convertToComment(m)} />
      )}
      {menu.length > 0 && (
        <Menu items={menu} label="更多操作">
          <IconButton label="更多" icon={<MoreHorizontal />} size="sm" />
        </Menu>
      )}
    </div>
  );
}

/** Right click and long press open the menu where the pointer is. */
function useContextMenu(enabled: boolean) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  if (!enabled) return { at: null, close: () => {}, handlers: {} };
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  return {
    at,
    close: () => setAt(null),
    handlers: {
      onContextMenu: (e: MouseEvent) => {
        if ((e.target as HTMLElement).closest('a, .lt-quote')) return;
        e.preventDefault();
        setAt({ x: e.clientX, y: e.clientY });
      },
      onPointerDown: (e: PointerEvent) => {
        if (e.pointerType !== 'touch') return;
        const { clientX: x, clientY: y } = e;
        cancel();
        timer.current = setTimeout(() => setAt({ x, y }), LONG_PRESS_MS);
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerMove: cancel,
    },
  };
}

function MessageContent({ m, own, compact }: { m: Message; own: boolean; compact: boolean }) {
  const env = useTimelineEnv();
  if (m.deleted) return <div className="lt-msg-deleted">此消息已删除</div>;
  return (
    <>
      <PromotedLine m={m} />
      {m.replyToId !== null && <ReplyPreview id={m.replyToId} own={own} />}
      {m.body !== '' && <Markdown body={m.body} own={own} className="lt-msg-text" />}
      {m.anchor && (
        <AnchorQuoteCard anchor={m.anchor} state={m.anchorState} variant={compact ? 'compact' : own ? 'bubble-out' : 'bubble'}
                         messageId={m.id} expandOnly={env.mobile}
                         onToComment={!m.anchor.redacted ? () => void convertToComment(m) : undefined} />
      )}
      <Attachments items={m.attachments} own={own} />
      <PromotedPill m={m} />
      <Reactions m={m} />
    </>
  );
}

function isRich(m: Message): boolean {
  return m.anchor !== null || m.attachments.length > 0 || /```|\n {4}/.test(m.body);
}

const MessageBubble = memo(function MessageBubble({ row, showName, jumpTarget, entering }: {
  row: Extract<Row, { kind: 'message' }>; showName: boolean; jumpTarget: boolean; entering: boolean;
}) {
  const env = useTimelineEnv();
  const m = row.message;
  const author = useSession(s => (m.authorId !== null ? s.users.get(m.authorId) : undefined));
  const topicPinned = env.topics.get(topicIdOf(m))?.pinnedMessageId === m.id;
  const { items, confirmEl } = useMessageMenu(m, row.own, topicPinned);
  const ctx = useContextMenu(items.length > 0);
  const mentionsMe = env.me !== null && m.mentions.includes(env.me) && !row.own;
  return (
    <div
      className="lt-msg"
      id={`msg-${m.id}`}
      data-testid={T.message(m.id)}
      data-mid={m.id}
      data-tid={topicIdOf(m)}
      data-pos={row.pos}
      data-own={row.own || undefined}
      data-mention={mentionsMe || undefined}
      data-deleted={m.deleted || undefined}
      data-jump-target={jumpTarget || undefined}
      data-enter={entering || undefined}
      {...ctx.handlers}
    >
      <div className="lt-bubble" data-rich={isRich(m) || undefined}>
        {showName && !row.own && (
          <div className="lt-bubble-name" data-ucolor={author?.colorIndex ?? 0}>{author?.displayName ?? '已删除的用户'}</div>
        )}
        <MessageContent m={m} own={row.own} compact={false} />
        <Meta m={m} own={row.own} />
      </div>
      {!m.deleted && <ActionBar m={m} menu={items} />}
      {ctx.at && (
        <Menu items={items} open anchor={{ getBoundingClientRect: () => new DOMRect(ctx.at!.x, ctx.at!.y, 0, 0) }}
              onOpenChange={o => { if (!o) ctx.close(); }} label="消息操作" />
      )}
      {confirmEl}
    </div>
  );
});

const CompactLine = memo(function CompactLine({ row, head, jumpTarget, entering }: {
  row: Extract<Row, { kind: 'message' }>; head: boolean; jumpTarget: boolean; entering: boolean;
}) {
  const env = useTimelineEnv();
  const m = row.message;
  const author = useSession(s => (m.authorId !== null ? s.users.get(m.authorId) : undefined));
  const topicPinned = env.topics.get(topicIdOf(m))?.pinnedMessageId === m.id;
  const { items, confirmEl } = useMessageMenu(m, row.own, topicPinned);
  const ctx = useContextMenu(items.length > 0);
  const mentionsMe = env.me !== null && m.mentions.includes(env.me) && !row.own;
  const person = { name: author?.displayName ?? '已删除的用户', colorIndex: author?.colorIndex ?? 0 };
  return (
    <div
      className="lt-cline"
      id={`msg-${m.id}`}
      data-testid={T.message(m.id)}
      data-mid={m.id}
      data-tid={topicIdOf(m)}
      data-head={head || undefined}
      data-mention={mentionsMe || undefined}
      data-deleted={m.deleted || undefined}
      data-jump-target={jumpTarget || undefined}
      data-enter={entering || undefined}
      {...ctx.handlers}
    >
      {head ? (
        <div className="lt-cline-head">
          <Avatar user={person} size={24} decorative />
          <span className="lt-cline-name" data-ucolor={person.colorIndex}>{person.name}</span>
          <time className="lt-cline-time" title={fullTime(m.createdAt)}>{clock(m.createdAt)}</time>
          {m.editedAt !== null && !m.deleted && <span className="lt-cline-edited">已编辑</span>}
        </div>
      ) : (
        <time className="lt-cline-slot" title={fullTime(m.createdAt)}>{clock(m.createdAt)}</time>
      )}
      <div className="lt-cline-body">
        <MessageContent m={m} own={false} compact />
      </div>
      {!m.deleted && <ActionBar m={m} menu={items} />}
      {ctx.at && (
        <Menu items={items} open anchor={{ getBoundingClientRect: () => new DOMRect(ctx.at!.x, ctx.at!.y, 0, 0) }}
              onOpenChange={o => { if (!o) ctx.close(); }} label="消息操作" />
      )}
      {confirmEl}
    </div>
  );
});

// ---------------------------------------------------------------------------------------------------
// My unsent messages (outbox rows): blob previews, upload progress, "发送失败 · 重试"
// ---------------------------------------------------------------------------------------------------

function PendingFiles({ item, progress }: { item: OutboxItem; progress: number | null }) {
  const urls = useMemo(() => item.files.map(f => (f.blob.type.startsWith('image/') ? URL.createObjectURL(f.blob) : null)), [item.files]);
  useEffect(() => () => {
    for (const u of urls) if (u) URL.revokeObjectURL(u);
  }, [urls]);
  if (item.files.length === 0) return null;
  return (
    <div className="lt-atts">
      {item.files.map((f, i) => (
        <div key={f.key} className={urls[i] ? 'lt-att-image' : 'lt-att-file'} data-pending="">
          {urls[i] ? <img src={urls[i]!} alt={f.name} /> : <span className="lt-att-name">{f.name}</span>}
          {progress !== null && f.attachmentId === null && (
            <span className="lt-att-progress" role="progressbar" aria-label={`上传 ${f.name}`} aria-valuemin={0} aria-valuemax={100}
                  aria-valuenow={Math.round(progress * 100)}>
              <span style={{ width: `${Math.round(progress * 100)}%` }} />
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function PendingBubble({ row, compact }: { row: Extract<Row, { kind: 'pending' }>; compact: boolean }) {
  const item = row.item;
  const progress = useOutboxStore(s => s.progress[item.nonce] ?? null);
  const me = useSession(s => s.me);
  const failed = item.failed !== null;
  const body = (
    <>
      {item.replyToId !== null && <ReplyPreview id={item.replyToId} own={!compact} />}
      {item.body !== '' && <Markdown body={item.body} own={!compact} className="lt-msg-text" />}
      {item.quote && <AnchorQuoteCard anchor={{ ...item.quote, sha: null }} state="ok" variant={compact ? 'compact' : 'bubble-out'} />}
      <PendingFiles item={item} progress={progress} />
    </>
  );
  const status = failed ? (
    <span className="lt-meta lt-meta-failed" role="status">
      <AlertCircle aria-hidden="true" />发送失败{item.failed ? `（${item.failed}）` : ''} ·{' '}
      <button type="button" onClick={() => currentOutbox()?.retry(item.nonce)}>重试</button>
      {' · '}
      <button type="button" onClick={() => currentOutbox()?.discard(item.nonce)}>删除</button>
    </span>
  ) : <Meta own={!compact} sending />;
  if (compact) {
    return (
      <div className="lt-cline" data-pending="" data-failed={failed || undefined} data-head={row.pos === 'single' || row.pos === 'first' || undefined}>
        {(row.pos === 'single' || row.pos === 'first') && me ? (
          <div className="lt-cline-head">
            <Avatar user={{ name: me.displayName, colorIndex: me.colorIndex }} size={24} decorative />
            <span className="lt-cline-name" data-ucolor={me.colorIndex}>{me.displayName}</span>
          </div>
        ) : <span className="lt-cline-slot" />}
        <div className="lt-cline-body">{body}{status}</div>
      </div>
    );
  }
  return (
    <div className="lt-msg" data-pos={row.pos} data-own="" data-pending="" data-failed={failed || undefined}>
      <div className="lt-bubble" data-rich={item.quote !== null || item.files.length > 0 || undefined}>
        {body}
        {status}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------------------------------

export interface GroupProps {
  rows: BubbleRow[];
  jumpTarget: number | null;
  /** Ids that arrived after the timeline first rendered (entering animation). */
  isNew(id: number): boolean;
}

export function MessageGroup({ rows, jumpTarget, isNew }: GroupProps) {
  const env = useTimelineEnv();
  const first = rows[0]!;
  const own = first.kind === 'pending' || first.own;
  const authorId = first.kind === 'message' ? first.message.authorId : env.me;
  const author = useSession(s => (authorId !== null ? s.users.get(authorId) : undefined));

  if (env.variant === 'compact') {
    return (
      <div className="lt-cgroup">
        {rows.map((r, i) => r.kind === 'pending'
          ? <PendingBubble key={r.key} row={r} compact />
          : <CompactLine key={r.key} row={r} head={i === 0} jumpTarget={r.message.id === jumpTarget} entering={isNew(r.message.id)} />)}
      </div>
    );
  }
  return (
    <div className="lt-group" data-own={own || undefined}>
      {!own && (
        <div className="lt-group-avatar">
          <Avatar user={{ name: author?.displayName ?? '已删除的用户', colorIndex: author?.colorIndex ?? 0 }} size={32} decorative />
        </div>
      )}
      <div className="lt-group-msgs">
        {rows.map((r, i) => r.kind === 'pending'
          ? <PendingBubble key={r.key} row={r} compact={false} />
          : <MessageBubble key={r.key} row={r} showName={i === 0} jumpTarget={r.message.id === jumpTarget} entering={isNew(r.message.id)} />)}
      </div>
    </div>
  );
}
