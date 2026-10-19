// Pieces of a message (DESIGN §4.6.1): attachments, reactions, the reply preview, the "来自批注" line and
// the comment-thread pill, the time meta; and the timeline's separators (date chip, unread line).

import { HttpError, type Attachment, type Message } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { Clock, Download, MessageSquare, Pencil } from 'lucide-react';
import { useSession } from '../../../app/stores/session.ts';
import { api } from '../../../app/api.ts';
import { links, navigate } from '../../../app/links.ts';
import { T } from '../../../app/testids.ts';
import { AvatarStack } from '../../../app/ui/Avatar.tsx';
import { Tooltip } from '../../../app/ui/Tooltip.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { stripMarkdown } from '../../../app/notify.ts';
import { toggleReaction } from '../data/actions.ts';
import { messageQuery } from '../data/queries.ts';
import { clock, dayLabel, fileKind, fileSize, fileTone, fullTime, promotedExcerpt } from '../format.ts';
import { useTimelineEnv } from './context.ts';

const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const THUMB_MAX = 360;

export function isInlineImage(a: Pick<Attachment, 'mime'>): boolean {
  return INLINE_IMAGES.has(a.mime);
}

/** Thumbnail box: at most 360 × 360 keeping the aspect ratio; reserved before the image loads. */
export function thumbSize(w: number | null, h: number | null): { width: number; height: number } | null {
  if (!w || !h) return null;
  const k = Math.min(1, THUMB_MAX / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

async function addToPaper(projectId: number, a: Attachment, overwrite = false): Promise<void> {
  const path = isInlineImage(a) ? `figures/${a.filename}` : a.filename;
  try {
    await api('POST /api/projects/:projectId/files/from-attachment', { projectId }, { attachmentId: a.id, path, ...(overwrite ? { overwrite: true } : {}) });
    toast({ message: `已加入论文：${path}`, kind: 'success' });
  } catch (e) {
    if (e instanceof HttpError && e.code === 'conflict' && !overwrite) {
      toast({ message: `论文里已有 ${path}`, action: { label: '覆盖', onClick: () => void addToPaper(projectId, a, true) } });
      return;
    }
    toast({ message: e instanceof Error ? e.message : '加入论文失败', kind: 'error' });
  }
}

export function Attachments({ items, own }: { items: readonly Attachment[]; own: boolean }) {
  const { paper } = useTimelineEnv();
  if (items.length === 0) return null;
  return (
    <div className="lt-atts">
      {items.map(a => {
        const box = isInlineImage(a) ? thumbSize(a.width, a.height) : null;
        const add = paper?.canAddFiles ? (
          <button type="button" className="lt-att-add" onClick={() => void addToPaper(paper.projectId, a)}>加入论文</button>
        ) : null;
        if (isInlineImage(a)) {
          return (
            <figure key={a.id} className="lt-att-image">
              <a href={a.url} target="_blank" rel="noopener noreferrer" aria-label={`图片 ${a.filename}`}>
                <img src={a.url} alt={a.filename} loading="lazy" decoding="async"
                     style={box ? { aspectRatio: `${box.width} / ${box.height}`, width: box.width } : undefined} />
              </a>
              {add}
            </figure>
          );
        }
        return (
          <div key={a.id} className="lt-att-file">
            <a className="lt-att-file-link" href={a.url} download={a.filename}>
              <span className="lt-att-icon" data-tone={fileTone(a.filename)} aria-hidden="true">{fileKind(a.filename, a.mime).slice(0, 4)}</span>
              <span className="lt-att-text">
                <span className="lt-att-name">{a.filename}</span>
                <span className="lt-att-meta" data-own={own || undefined}>{fileSize(a.size)} · {fileKind(a.filename, a.mime)}</span>
              </span>
              <Download className="lt-att-dl" aria-hidden="true" />
            </a>
            {add}
          </div>
        );
      })}
    </div>
  );
}

export function Reactions({ m }: { m: Message }) {
  const { me, perms } = useTimelineEnv();
  const users = useSession(s => s.users);
  if (m.reactions.length === 0) return null;
  return (
    <div className="lt-reactions">
      {m.reactions.map(r => {
        const mine = me !== null && r.userIds.includes(me);
        const names = r.userIds.map(id => users.get(id)?.displayName ?? '某人').join('、');
        return (
          <Tooltip key={r.emoji} content={names} describe={false}>
            <button
              type="button"
              className="lt-reaction"
              data-mine={mine || undefined}
              aria-pressed={mine}
              aria-label={`${r.emoji} ${r.userIds.length}：${names}`}
              disabled={!perms.canPost}
              onClick={() => void toggleReaction(m.id, r.emoji).catch(e => toast({ message: errText(e), kind: 'error' }))}
            >
              <span className="lt-reaction-emoji">{r.emoji}</span>
              <span className="lt-reaction-count">{r.userIds.length}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

export function errText(e: unknown): string {
  return e instanceof Error && e.message ? e.message : '操作失败';
}

/** The message replied to: name + one line (DESIGN §4.7 "回复引用"); click scrolls to it. */
export function ReplyPreview({ id, own }: { id: number; own: boolean }) {
  const env = useTimelineEnv();
  const loaded = env.lookup(id);
  const { data } = useQuery({ ...messageQuery(id), enabled: loaded === undefined, staleTime: Infinity });
  const target = loaded ?? data?.message;
  const author = useSession(s => (target?.authorId != null ? s.users.get(target.authorId) : undefined));
  const text = !target ? '…' : target.deleted ? '此消息已删除' : stripMarkdown(target.body) || (target.attachments.length > 0 ? '[附件]' : target.kind === 'quote' ? '[引用]' : '');
  return (
    <button
      type="button"
      className="lt-reply-preview"
      data-own={own || undefined}
      data-ucolor={author?.colorIndex}
      onClick={() => target && target.container.kind === 'topic' && env.jumpTo(target.id, target.container.topicId)}
    >
      <span className="lt-reply-name">{own && <span className="lt-reply-dot" aria-hidden="true" />}{author?.displayName ?? '某人'}</span>
      <span className="lt-reply-text">{text}</span>
    </button>
  );
}

/** "💬 来自批注：<摘录>" above the body of a promoted quote. */
export function PromotedLine({ m }: { m: Message }) {
  if (!m.promotedThread) return null;
  return (
    <div className="lt-promoted-line">
      <MessageSquare aria-hidden="true" />
      <span>来自批注：{promotedExcerpt(m.promotedThread.preview)}</span>
    </div>
  );
}

/** "💬 批注线程 · 5 条回复 · ◐◑◒" → /p/:projectId?thread=<id>. */
export function PromotedPill({ m }: { m: Message }) {
  const users = useSession(s => s.users);
  const t = m.promotedThread;
  if (!t || m.promotedThreadId === null || !m.anchor) return null;
  const people = t.participantIds.map(id => {
    const u = users.get(id);
    return { id, name: u?.displayName ?? '某人', colorIndex: u?.colorIndex ?? 0 };
  });
  const url = links.project(m.anchor.projectId, { thread: m.promotedThreadId });
  return (
    <a className="lt-promoted-pill" href={url} data-testid={T.promotedThreadPill}
       onClick={e => {
         if (e.button !== 0 || e.metaKey || e.ctrlKey) return;
         e.preventDefault();
         navigate(url);
       }}>
      <MessageSquare aria-hidden="true" />
      <span>{t.resolved && '✔ 已解决 · '}批注线程 · {t.replyCount} 条回复</span>
      {people.length > 0 && <AvatarStack users={people} size={16} max={3} label={people.map(p => p.name).join('、')} />}
    </a>
  );
}

/** "已编辑 10:02", the full date on hover; a clock while sending (DESIGN §4.6.3). */
export function Meta({ m, own, sending = false }: { m?: Message; own: boolean; sending?: boolean }) {
  if (sending || !m) {
    return <span className="lt-meta" data-own={own || undefined}><Clock className="lt-meta-clock" aria-label="发送中" /></span>;
  }
  return (
    <span className="lt-meta" data-own={own || undefined} title={fullTime(m.createdAt)}>
      {m.editedAt !== null && !m.deleted && <><Pencil className="lt-meta-edit" aria-hidden="true" />已编辑 </>}
      <time dateTime={new Date(m.createdAt).toISOString()}>{clock(m.createdAt)}</time>
    </span>
  );
}

/**
 * `continuation`: the same day again at the start of a later segment ("全部" view). It takes no room and shows
 * only while stuck at the top (sticky.ts sets data-stuck), so the reader always sees the day.
 */
export function DateChip({ at, continuation = false }: { at: number; continuation?: boolean }) {
  return (
    <div className="lt-date-row" role={continuation ? undefined : 'separator'} aria-hidden={continuation || undefined}
         data-cont={continuation || undefined}>
      <span className="lt-date-chip">{dayLabel(at)}</span>
    </div>
  );
}

export function UnreadLine() {
  return (
    <div className="lt-unread-line" role="separator" aria-label="以下是新消息">
      <span>新消息</span>
    </div>
  );
}
