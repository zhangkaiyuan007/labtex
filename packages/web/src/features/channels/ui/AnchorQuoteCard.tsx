// AnchorQuoteCard (DESIGN §4.7; ARCH §8.8): the quoted passage of a paper inside a message, the composer's
// anchor bar, the discussion column's compact rows, and the original-text block of WP8's detached comment
// cards. Its state is never judged here — the channel pages have no document — it is the server's
// `anchorState` and `anchor.redacted` (ARCH §8.7):
//
//   ok        header + body; click jumps to the passage
//   modified  + "⚠ 原文已修改 · 查看引用时的版本（sha7）" → the history snapshot taken when quoting
//   detached  dashed bar, dimmed body, "游离" tag, the jump becomes "打开快照"
//   redacted  only "你没有这篇论文的访问权限", no jump
//   null      three skeleton lines (loading)
//
// The fixed props (app/contracts.ts) carry no message id; the timelines pass `messageId` so the jump is
// /p/:id?quote=<messageId> (ARCH §8.1). Without it the jump falls back to ?file=&line=.

import type { AnchorState, TextAnchor } from '@labtex/shared';
import { FileText, X } from 'lucide-react';
import { useContext, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { AnchorQuoteCardProps } from '../../../app/contracts.ts';
import { EditorBusContext } from '../../../app/contexts.ts';
import { links } from '../../../app/links.ts';
import { T } from '../../../app/testids.ts';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { Skeleton } from '../../../app/ui/Skeleton.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { paperColor } from '../format.ts';
import { openInMain } from './open.ts';
import './AnchorQuoteCard.css';

/** Only the first 280 characters of the quote are shown (DESIGN §4.7; the server keeps up to 4000). */
export const QUOTE_PREVIEW_CHARS = 280;

export interface QuoteCardProps extends AnchorQuoteCardProps {
  /** The quote message: the jump opens /p/:id?quote=<messageId>. */
  messageId?: number;
  /** Composer bar: the ✕ that removes the anchor. */
  onRemove?: () => void;
  /** Context menu "转成批注" (quote messages the reader may convert). */
  onToComment?: () => void;
  /** Phones: a click expands the full quote instead of jumping (DESIGN §2.10). */
  expandOnly?: boolean;
}

/** "L120–126", or "L120" for one line. */
export function lineRange(a: Pick<TextAnchor, 'lineHint' | 'lineEnd'>): string {
  return a.lineEnd > a.lineHint ? `L${a.lineHint}–${a.lineEnd}` : `L${a.lineHint}`;
}

function sectionLabel(a: TextAnchor): string | null {
  if (!a.section) return null;
  return a.section.number ? `§${a.section.number} ${a.section.title}` : a.section.title;
}

const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** Where a click on the card leads; null when it cannot jump (redacted, composer). */
export function quoteTarget(a: TextAnchor, state: AnchorState | null, messageId: number | undefined): string | null {
  if (a.redacted) return null;
  if (state === 'detached') return a.sha ? links.history(a.projectId, a.sha) : null;
  if (messageId !== undefined) return links.project(a.projectId, { quote: messageId });
  return a.fileId !== null ? links.project(a.projectId, { file: a.fileId, line: a.lineHint }) : links.project(a.projectId);
}

export function AnchorQuoteCard({ anchor, state, variant, messageId, onRemove, onToComment, expandOnly = false }: QuoteCardProps) {
  const bus = useContext(EditorBusContext);
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  if (anchor === null) {
    return (
      <div className="lt-quote" data-variant={variant} data-loading="">
        <Skeleton lines={3} lineHeight={14} label="正在加载引用" />
      </div>
    );
  }

  const tone = paperColor(anchor.projectId);
  const redacted = anchor.redacted === true;
  const detached = state === 'detached';
  const target = variant === 'composer' ? null : quoteTarget(anchor, state, messageId);
  const canJump = target !== null && !expandOnly;
  const quote = Array.from(anchor.quotedText);
  const shown = expanded ? anchor.quotedText : quote.slice(0, QUOTE_PREVIEW_CHARS).join('') + (quote.length > QUOTE_PREVIEW_CHARS ? '…' : '');
  const section = sectionLabel(anchor);
  const sha7 = anchor.sha?.slice(0, 7) ?? null;

  const jump = () => {
    if (expandOnly) {
      setExpanded(v => !v);
      return;
    }
    if (!target) return;
    // In the paper's own workspace (discussion column), go straight to the passage in the editor.
    if (bus && !detached && anchor.fileId !== null && location.pathname === links.project(anchor.projectId)) {
      bus.openFile(anchor.fileId, { anchor: { from: anchor.from, to: anchor.to }, line: anchor.lineHint, flash: true });
      return;
    }
    openInMain(target);
  };

  const onClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, a')) return;
    // Selecting text in the card is not a click on it (DESIGN §4.7).
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && e.currentTarget.contains(sel.anchorNode)) return;
    jump();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.target === e.currentTarget) {
      e.preventDefault();
      jump();
    }
  };

  const menuItems: MenuEntry[] = redacted ? [] : [
    { id: 'copy-text', label: '复制原文', onSelect: () => void copy(anchor.quotedText, '已复制原文') },
    ...(messageId !== undefined && target ? [{ id: 'copy-link', label: '复制链接', onSelect: () => void copy(new URL(target, location.origin).href, '已复制链接') }] : []),
    ...(onToComment ? [{ id: 'to-comment', label: '转成批注', onSelect: onToComment }] : []),
  ];

  return (
    <div
      className="lt-quote"
      data-variant={variant}
      data-ocolor={tone}
      data-state={redacted ? 'redacted' : (state ?? 'ok')}
      data-jump={canJump || expandOnly || undefined}
      data-expanded={expanded || undefined}
      data-testid={variant === 'composer' ? undefined : T.quoteJump}
      role={canJump || expandOnly ? 'link' : undefined}
      tabIndex={canJump || expandOnly ? 0 : undefined}
      aria-label={redacted ? '引用：你没有这篇论文的访问权限' : `引用 ${anchor.pathHint} ${lineRange(anchor)}`}
      onClick={canJump || expandOnly ? onClick : undefined}
      onKeyDown={canJump || expandOnly ? onKeyDown : undefined}
      onContextMenu={menuItems.length > 0 ? e => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      } : undefined}
    >
      <div className="lt-quote-head">
        {redacted ? (
          <span className="lt-quote-denied">你没有这篇论文的访问权限</span>
        ) : (
          <>
            <FileText className="lt-quote-file-icon" aria-hidden="true" />
            <span className="lt-quote-path" lang="en" title={anchor.pathHint}>
              <bdi>{variant === 'compact' ? basename(anchor.pathHint) : anchor.pathHint}</bdi>
            </span>
            <span className="lt-quote-sep" aria-hidden="true">·</span>
            <span className="lt-quote-lines">{lineRange(anchor)}</span>
            {section && variant !== 'compact' && (
              <>
                <span className="lt-quote-sep" aria-hidden="true">·</span>
                <span className="lt-quote-section">{section}</span>
              </>
            )}
            {detached && <span className="lt-quote-tag">游离</span>}
          </>
        )}
        <span className="lt-quote-spacer" />
        {canJump && <span className="lt-quote-jump">{detached ? '打开快照' : variant === 'compact' ? '↗' : '跳转 ↗'}</span>}
        {onRemove && <IconButton className="lt-quote-remove" label="移除引用" icon={<X />} size="xs" onClick={onRemove} />}
      </div>
      {!redacted && shown !== '' && (
        <pre className="lt-quote-body" lang="en">{shown}</pre>
      )}
      {!redacted && state === 'modified' && variant !== 'composer' && (
        anchor.sha ? (
          <a
            className="lt-quote-foot"
            href={links.history(anchor.projectId, anchor.sha)}
            onClick={e => {
              e.preventDefault();
              e.stopPropagation();
              openInMain(links.history(anchor.projectId, anchor.sha!));
            }}
          >
            ⚠ 原文已修改 · 查看引用时的版本（{sha7}）
          </a>
        ) : (
          <span className="lt-quote-foot">⚠ 原文已修改</span>
        )
      )}
      {menu && (
        <Menu items={menuItems} open anchor={{ getBoundingClientRect: () => new DOMRect(menu.x, menu.y, 0, 0) }}
              onOpenChange={o => { if (!o) setMenu(null); }} label="引用操作" />
      )}
    </div>
  );
}

async function copy(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: done, kind: 'success', id: 'quote-copy' });
  } catch {
    toast({ message: '无法访问剪贴板', kind: 'error', id: 'quote-copy' });
  }
}
