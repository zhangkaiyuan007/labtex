// A message timeline (ARCH §8.8, DESIGN §2.3, §4.6): one topic (#37) or a channel's "全部消息" (#89), as
// bubbles (channel pages) or compact rows (discussion column). It owns the scrolling:
//
//   - opening: at the unread line (10 px from the top) when there is one, at a message for /m/:id (centred
//     and highlighted for 2 s), else at the bottom;
//   - the stick-to-bottom state machine (stick.ts) decides whether new messages scroll the view; while
//     paused they only count, shown on the "back to bottom" button (bubbles) or the chat pill (compact);
//   - scrolling near the top loads the previous MESSAGE_PAGE_SIZE messages, near the bottom of a window into
//     the past the next ones; at most MESSAGE_DOM_LIMIT messages stay (queries.ts maxPages), and the view is
//     re-anchored on the first visible row whenever rows are added or dropped above it (the rows set
//     overflow-anchor: none, so the browser's own anchoring does not apply twice);
//   - what has been on screen is marked read per topic (#39), while the tab is visible;
//   - while at the bottom, a hidden role="status" reads out who wrote what (announce.ts, DESIGN §6.4).

import type { Message } from '@labtex/shared';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ArrowDown, Pause } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Badge } from '../../../app/ui/Badge.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { markTopicRead } from '../data/actions.ts';
import { flatMessages } from '../data/cache.ts';
import { timelineKey, useTimeline, type TimelineSource } from '../data/queries.ts';
import { useOutboxStore } from '../data/sending.ts';
import { StallNote, useLoadStall } from '../ui/stall.tsx';
import { Announcer } from './announce.ts';
import { TimelineContext, type TimelineEnv } from './context.ts';
import { MessageGroup } from './MessageItem.tsx';
import { buildRows, firstUnreadOf, type Row } from './rows.ts';
import { placeOf, readPlace, rememberPlace, restorePlace } from './places.ts';
import { toSections, type BlockLike } from './sections.ts';
import { SegmentHeader } from './SegmentHeader.tsx';
import { stickyChromeBottom, useStickyRows } from './sticky.ts';
import { useStickToBottom, type StickToBottom } from './stick.ts';
import { SystemRow } from './SystemRow.tsx';
import { DateChip, UnreadLine } from './parts.tsx';
import './timeline.css';

const LOAD_MARGIN_PX = 400;
const HIGHLIGHT_MS = 2000;
const ENTER_MS = 400;
const READ_DEBOUNCE_MS = 600;
/** The opening position puts the unread line this far below the top (DESIGN §2.3). */
const UNREAD_LINE_TOP_PX = 10;

export interface TimelineProps extends Omit<TimelineEnv, 'reply' | 'edit' | 'jumpTo' | 'lookup' | 'me'> {
  source: TimelineSource;
  around: number | null;
  /** Unread count per topic when the page opened (the unread line is frozen at that point). */
  unreadAtOpen: ReadonlyMap<number, number>;
  onReply(m: Message): void;
  onEdit(m: Message): void;
  /** The page keeps the controller to scroll down after sending. */
  controllerRef?: { current: StickToBottom | null };
  /** "Back to bottom" while viewing a window into the past (/m/:id): the page drops `around`. */
  onLeaveAround?(): void;
  empty?: ReactNode;
  /** Mark messages read as they are seen (off for previews). */
  markRead?: boolean;
  /**
   * "全部" view: the topic its composer posts to, whose unsent messages show even before `topics` has it
   * (the channel's topic list not loaded yet, e.g. offline), under a header with this title.
   */
  postTopic?: { id: number; title: string } | null;
}

type Block =
  | { kind: 'row'; key: string; sep: BlockLike['sep']; row: Exclude<Row, { kind: 'message' | 'pending' }> }
  | { kind: 'group'; key: string; sep: null; rows: Array<Extract<Row, { kind: 'message' | 'pending' }>> };

/** Consecutive bubbles of one run become one block (the sticky avatar lives in the group). */
function toBlocks(rows: readonly Row[]): Block[] {
  const blocks: Block[] = [];
  for (const r of rows) {
    if (r.kind === 'message' || r.kind === 'pending') {
      const last = blocks.at(-1);
      if (last?.kind === 'group' && (r.pos === 'middle' || r.pos === 'last')) last.rows.push(r);
      else blocks.push({ kind: 'group', key: `g-${r.key}`, sep: null, rows: [r] });
    } else {
      blocks.push({ kind: 'row', key: r.key, sep: r.kind === 'date' || r.kind === 'segment' || r.kind === 'unread' ? r.kind : null, row: r });
    }
  }
  return blocks;
}

/** The first unread message of each topic, frozen at the first load; the earliest one gets the line. */
function computeFirstUnread(messages: readonly Message[], unread: ReadonlyMap<number, number>, me: number | null): number | null {
  const byTopic = new Map<number, Message[]>();
  for (const m of messages) {
    if (m.container.kind !== 'topic') continue;
    const list = byTopic.get(m.container.topicId) ?? [];
    list.push(m);
    byTopic.set(m.container.topicId, list);
  }
  let first: number | null = null;
  for (const [topicId, list] of byTopic) {
    const id = firstUnreadOf(list, unread.get(topicId) ?? 0, me);
    if (id !== null && (first === null || id < first)) first = id;
  }
  return first;
}

export function Timeline(props: TimelineProps) {
  const { source, around, variant, channelId, unreadAtOpen, markRead = true } = props;
  const qc = useQueryClient();
  const me = useSession(s => s.me?.id ?? null);
  const query = useTimeline(source, around);
  const messages = useMemo(() => flatMessages(query.data), [query.data]);
  const atLiveEnd = query.data !== undefined && !(query.data.pages.at(-1)?.hasMoreAfter ?? false);
  const outbox = useOutboxStore(s => s.items);
  // My unsent messages go after the live end. Before the first page arrives (offline, a failed load) they show
  // on their own, so a message sent then is visible with its clock at once (DESIGN §4.6.3), not only later.
  const showPending = query.data !== undefined ? atLiveEnd : around === null;
  const pending = useMemo(() => (showPending
    ? outbox.filter(i => (source.kind === 'topic' ? i.topicId === source.topicId : props.topics.has(i.topicId) || i.topicId === props.postTopic?.id))
    : []), [showPending, outbox, source, props.topics, props.postTopic?.id]);
  const stall = useLoadStall(query.isPending, query.fetchStatus === 'paused');

  // The unread line, frozen when the first page arrives (reading moves the mark, the line stays put).
  const firstUnread = useRef<number | null | undefined>(undefined);
  if (firstUnread.current === undefined && query.data) {
    firstUnread.current = around === null ? computeFirstUnread(messages, unreadAtOpen, me) : null;
  }

  const rows = useMemo(() => buildRows(messages, {
    me, firstUnreadId: firstUnread.current ?? null, segments: source.kind === 'channel', pending,
  }), [messages, me, source.kind, pending]);
  const blocks = useMemo(() => toBlocks(rows), [rows]);
  // Segments and days as elements of their own, so the segment header and the date chip can stick (sections.ts).
  const sectionKeys = useRef<ReadonlyMap<string, string>>(new Map());
  const sectioned = useMemo(
    () => toSections(blocks, { segments: source.kind === 'channel', previous: sectionKeys.current }),
    [blocks, source.kind],
  );
  useEffect(() => {
    sectionKeys.current = sectioned.keys;
  }, [sectioned]);

  const { controller, state, ref: scroller } = useStickToBottom(around !== null ? 'paused' : 'stuck');
  if (props.controllerRef) props.controllerRef.current = controller;

  // ---------------------------------------------------------------- entering animation
  const firstMax = useRef<number | null>(null);
  const seenAt = useRef(new Map<number, number>());
  if (firstMax.current === null && query.data) firstMax.current = messages.at(-1)?.id ?? 0;
  const now = Date.now();
  for (const m of messages) {
    if (firstMax.current !== null && m.id > firstMax.current && !seenAt.current.has(m.id) && atLiveEnd) seenAt.current.set(m.id, now);
  }
  const isNew = useCallback((id: number) => {
    const t = seenAt.current.get(id);
    return t !== undefined && Date.now() - t < ENTER_MS;
  }, []);

  // ---------------------------------------------------------------- highlight (/m/:id and jumps)
  const [highlight, setHighlight] = useState<number | null>(around);
  useEffect(() => {
    if (highlight === null) return;
    const t = setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    return () => clearTimeout(t);
  }, [highlight]);

  const scrollToMessage = useCallback((id: number, behavior: ScrollBehavior = 'auto') => {
    const el = scroller.current?.querySelector<HTMLElement>(`[data-mid="${id}"]`);
    if (!el) return false;
    el.scrollIntoView?.({ block: 'center', behavior });
    controller.pause();
    setHighlight(id);
    return true;
  }, [controller, scroller]);

  // ---------------------------------------------------------------- opening position (once)
  const positioned = useRef(false);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (positioned.current || !el || !query.data) return;
    positioned.current = true;
    if (around !== null && scrollToMessage(around)) return;
    const line = el.querySelector<HTMLElement>('.lt-unread-line');
    // Back in a timeline the reader had scrolled up in: where they left it (places.ts), unless there is
    // new unread to show first.
    const place = around === null && !line ? placeOf(source) : null;
    if (place && restorePlace(el, place)) {
      controller.pause();
      return;
    }
    if (line) {
      const top = () => line.getBoundingClientRect().top - el.getBoundingClientRect().top;
      el.scrollTop = Math.max(0, el.scrollTop + top() - UNREAD_LINE_TOP_PX);
      // Below the header and date chip that now stick over it, not under them.
      const chrome = stickyChromeBottom(el, line);
      if (chrome > 0) el.scrollTop = Math.max(0, el.scrollTop + top() - chrome - UNREAD_LINE_TOP_PX);
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 10) {
        controller.pause();
        return;
      }
    }
    controller.scrollToBottom(false);
  }, [query.data, around, controller, scroller, scrollToMessage, source]);

  // Leaving: remember the place when scrolled up, forget it at the bottom. A layout effect, so its cleanup
  // runs while the rows are still in the document (and before TopicPage decides whether to trim the cache).
  const leaveRef = useRef({ source, around, positioned });
  leaveRef.current = { source, around, positioned };
  useLayoutEffect(() => () => {
    const { source: src, around: at, positioned: done } = leaveRef.current;
    const el = scroller.current;
    if (at !== null || !done.current || !el) return;
    rememberPlace(src, controller.state.mode === 'paused' ? readPlace(el) : null);
  }, [controller, scroller]);

  // ---------------------------------------------------------------- appended messages, re-anchoring
  const lastId = useRef<number | null>(null);
  const pendingCount = useRef(0);
  const announcer = useRef(new Announcer());
  const status = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ key: string; top: number } | null>(null);

  const recordAnchor = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    for (const child of el.querySelectorAll<HTMLElement>('[data-anchor-key]')) {
      const r = child.getBoundingClientRect();
      if (r.bottom > box.top) {
        anchor.current = { key: child.dataset.anchorKey!, top: r.top - box.top };
        return;
      }
    }
    anchor.current = null;
  }, [scroller]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !positioned.current) return;
    // Rows added or dropped above the view: put the remembered row back where it was.
    if (controller.state.mode === 'paused' && anchor.current) {
      const node = el.querySelector<HTMLElement>(`[data-anchor-key="${CSS.escape(anchor.current.key)}"]`);
      if (node) {
        const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.current.top;
        if (Math.abs(delta) > 0.5) el.scrollTop += delta;
      }
    }
    const newest = messages.at(-1)?.id ?? null;
    const prev = lastId.current;
    lastId.current = newest;
    const sentByMe = pending.length > pendingCount.current;
    pendingCount.current = pending.length;
    if (prev !== null && newest !== null && newest > prev && atLiveEnd) {
      const added = messages.filter(m => m.id > prev);
      const said = announcer.current.next(added, {
        me, atBottom: controller.state.mode === 'stuck', now: Date.now(),
        nameOf: id => useSession.getState().users.get(id)?.displayName ?? '某人',
      });
      if (said !== null && status.current) status.current.textContent = said;
      if (added.some(m => m.authorId === me && m.kind !== 'system')) controller.scrollToBottom(true);
      else controller.onAppended(added.length);
    } else if (sentByMe) {
      controller.scrollToBottom(true);
    } else {
      controller.onResize();
    }
    recordAnchor();
  }, [rows, messages, pending.length, atLiveEnd, me, controller, scroller, recordAnchor]);

  // ---------------------------------------------------------------- paging
  const { hasPreviousPage, hasNextPage, isFetchingPreviousPage, isFetchingNextPage, fetchPreviousPage, fetchNextPage } = query;
  const top = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const check = () => {
      recordAnchor();
      if (!positioned.current) return;
      if (el.scrollTop < LOAD_MARGIN_PX && hasPreviousPage && !isFetchingPreviousPage) void fetchPreviousPage();
      if (el.scrollHeight - el.scrollTop - el.clientHeight < LOAD_MARGIN_PX && hasNextPage && !isFetchingNextPage) void fetchNextPage();
    };
    el.addEventListener('scroll', check, { passive: true });
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(check, { root: el, rootMargin: `${LOAD_MARGIN_PX}px 0px` });
      if (top.current) io.observe(top.current);
      if (bottom.current) io.observe(bottom.current);
    }
    return () => {
      el.removeEventListener('scroll', check);
      io?.disconnect();
    };
  }, [scroller, hasPreviousPage, hasNextPage, isFetchingPreviousPage, isFetchingNextPage, fetchPreviousPage, fetchNextPage, recordAnchor]);

  // ---------------------------------------------------------------- sticky rows (stuck shadow, chip fade-out)
  useStickyRows(scroller);

  // ---------------------------------------------------------------- read marks
  useReadMarks({ enabled: markRead && query.data !== undefined, scroller, channelId, messages, stuck: state.mode === 'stuck' && atLiveEnd, qc });

  // ---------------------------------------------------------------- context for rows
  const lookup = useCallback((id: number) => messages.find(m => m.id === id), [messages]);
  const jumpTo = useCallback((id: number, topicId: number) => {
    if (scrollToMessage(id, 'smooth')) return;
    if (channelId !== null) navigate(links.message(channelId, topicId, id));
  }, [scrollToMessage, channelId]);
  const env: TimelineEnv = useMemo(() => ({
    variant, me, channelId, perms: props.perms, paper: props.paper, topics: props.topics, mobile: props.mobile,
    reply: props.onReply, edit: props.onEdit, jumpTo, lookup,
  }), [variant, me, channelId, props.perms, props.paper, props.topics, props.mobile, props.onReply, props.onEdit, jumpTo, lookup]);

  const ctx: BlockContext = { channelId, topics: props.topics, highlight, isNew, postTopic: props.postTopic ?? null };

  const backToBottom = () => {
    if (around !== null && props.onLeaveAround) {
      props.onLeaveAround();
      return;
    }
    if (!atLiveEnd) {
      // The newest pages were dropped (maxPages): start again from the live end.
      void qc.resetQueries({ queryKey: timelineKey(source) }).then(() => controller.scrollToBottom(false));
      return;
    }
    controller.scrollToBottom(true);
  };

  return (
    <TimelineContext.Provider value={env}>
      <div className="lt-timeline-wrap" data-variant={variant} data-paused={state.mode === 'paused' || undefined}>
        <div
          ref={scroller}
          className="lt-timeline"
          data-variant={variant}
          data-segments={source.kind === 'channel' || undefined}
          tabIndex={0}
          role="log"
          aria-label="消息"
          aria-busy={query.isPending || undefined}
        >
          <div className="lt-timeline-inner">
            <div ref={top} className="lt-timeline-edge" />
            {isFetchingPreviousPage && <div className="lt-timeline-loading"><Spinner size={16} label="正在加载更早的消息" /></div>}
            {query.isPending && (stall
              ? <StallNote stall={stall} className="lt-timeline-empty" />
              : <div className="lt-timeline-loading"><Spinner size={20} /></div>)}
            {query.isError && !query.data && (
              <div className="lt-timeline-empty">
                消息加载失败
                <Button size="sm" onClick={() => void query.refetch()}>重试</Button>
              </div>
            )}
            {query.data && messages.length === 0 && pending.length === 0 && (
              <div className="lt-timeline-empty">{props.empty ?? '还没有消息'}</div>
            )}
            {sectioned.segments.map(seg => (
              <div key={seg.key} className="lt-seg">
                {seg.lead.map(b => renderBlockBox(b, ctx))}
                {seg.header && renderBlock(seg.header, ctx)}
                {seg.days.map(day => {
                  // A segment that starts mid-day carries a chip of its own that shows only while stuck, so
                  // the day stays on screen while any of its segments scrolls (sections.ts: a chip cannot
                  // stick beyond its segment).
                  const at = day.date === null && source.kind === 'channel' ? dayAt(day.blocks) : null;
                  return (
                    <div key={day.key} className="lt-day">
                      {day.date ? renderBlock(day.date, ctx) : at !== null && <DateChip at={at} continuation />}
                      {day.blocks.map(b => renderBlockBox(b, ctx))}
                    </div>
                  );
                })}
              </div>
            ))}
            {isFetchingNextPage && <div className="lt-timeline-loading"><Spinner size={16} label="正在加载更新的消息" /></div>}
            <div ref={bottom} className="lt-timeline-edge" />
            <div ref={status} className="lt-visually-hidden" role="status" />
          </div>
        </div>
        {variant === 'bubble' ? (
          state.away && (
            <button type="button" className="lt-to-bottom" aria-label={state.newCount > 0 ? `回到底部，${state.newCount} 条新消息` : '回到底部'} onClick={backToBottom}>
              <ArrowDown aria-hidden="true" />
              {state.newCount > 0 && <Badge count={state.newCount} className="lt-to-bottom-badge" />}
            </button>
          )
        ) : (
          state.mode === 'paused' && state.away && <ChatPill newCount={state.newCount} onClick={backToBottom} />
        )}
      </div>
    </TimelineContext.Provider>
  );
}

/** When the first message (or unsent one) of these blocks was written. */
function dayAt(blocks: readonly Block[]): number | null {
  for (const b of blocks) {
    if (b.kind === 'group') {
      const r = b.rows[0]!;
      return r.kind === 'message' ? r.message.createdAt : r.item.createdAt;
    }
    if (b.row.kind === 'system') return b.row.message.createdAt;
  }
  return null;
}

interface BlockContext {
  channelId: number | null; topics: TimelineEnv['topics']; highlight: number | null; isNew(id: number): boolean;
  postTopic: { id: number; title: string } | null;
}

/**
 * A content block in its box: the re-anchoring keys (data-anchor-key) are on these only. The sticky rows
 * (header, date chip) are rendered bare, straight into their segment or day, which they stick within; a
 * stuck row's position says nothing about the scroll position, so it never serves as the anchor.
 */
function renderBlockBox(b: Block, ctx: BlockContext): ReactNode {
  return (
    <div key={b.key} className="lt-block" data-anchor-key={b.key}>
      {renderBlock(b, ctx)}
    </div>
  );
}

function renderBlock(b: Block, ctx: BlockContext): ReactNode {
  if (b.kind === 'group') return <MessageGroup rows={b.rows} jumpTarget={ctx.highlight} isNew={ctx.isNew} />;
  const r = b.row;
  switch (r.kind) {
    case 'date':
      return <DateChip at={r.at} />;
    case 'unread':
      return <UnreadLine />;
    case 'segment':
      return ctx.channelId !== null ? (
        <SegmentHeader topic={ctx.topics.get(r.topicId)} channelId={ctx.channelId} at={r.at}
                       fallbackTitle={r.topicId === ctx.postTopic?.id ? ctx.postTopic.title : undefined} />
      ) : null;
    case 'system': {
      const topicId = r.message.container.kind === 'topic' ? r.message.container.topicId : -1;
      return (
        <div data-mid={r.message.id} data-tid={topicId} id={`msg-${r.message.id}`}>
          <SystemRow message={r.message} merged={r.merged} topicTitle={ctx.topics.get(topicId)?.title ?? null} />
        </div>
      );
    }
  }
}

/** Discussion column: "聊天已暂停（滚动）", on hover "N 条新消息" / "20+ 条新消息" / "回到最新" (DESIGN §4.6.5). */
function ChatPill({ newCount, onClick }: { newCount: number; onClick(): void }) {
  const [hover, setHover] = useState(false);
  const text = !hover ? '聊天已暂停（滚动）' : newCount > 20 ? '20+ 条新消息' : newCount > 0 ? `${newCount} 条新消息` : '回到最新';
  return (
    <button type="button" className="lt-chat-pill" onClick={onClick}
            onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
            onFocus={() => setHover(true)} onBlur={() => setHover(false)}>
      <Pause aria-hidden="true" />
      <span>{text}</span>
    </button>
  );
}

/**
 * Read marks (#39): what the reader has seen while the tab is visible. A row counts as seen when it was at
 * least half visible; at the live bottom (stuck) every loaded message counts. Debounced per topic.
 */
function useReadMarks({ enabled, scroller, channelId, messages, stuck, qc }: {
  enabled: boolean; scroller: { current: HTMLDivElement | null }; channelId: number | null; messages: readonly Message[]; stuck: boolean;
  qc: QueryClient;
}) {
  const seen = useRef(new Map<number, number>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    timer.current = null;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    for (const [topicId, id] of seen.current) void markTopicRead(topicId, channelId, id, qc).catch(() => {});
  }, [channelId, qc]);

  const note = useCallback((topicId: number, id: number) => {
    if ((seen.current.get(topicId) ?? 0) >= id) return;
    seen.current.set(topicId, id);
    if (timer.current === null) timer.current = setTimeout(flush, READ_DEBOUNCE_MS);
  }, [flush]);

  // At the live bottom everything loaded is read.
  useEffect(() => {
    if (!enabled || !stuck) return;
    for (const m of messages) if (m.container.kind === 'topic') note(m.container.topicId, m.id);
  }, [enabled, stuck, messages, note]);

  // Scrolled up: rows that come into view.
  useEffect(() => {
    const el = scroller.current;
    if (!enabled || !el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const t = e.target as HTMLElement;
        const id = Number(t.dataset.mid);
        const topicId = Number(t.dataset.tid);
        if (id > 0 && topicId > 0) note(topicId, id);
      }
    }, { root: el, threshold: 0.5 });
    for (const node of el.querySelectorAll('[data-mid]')) io.observe(node);
    return () => io.disconnect();
  }, [enabled, scroller, messages, note]);

  // Coming back to the tab sends what was seen meanwhile.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && seen.current.size > 0) flush();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      // Leaving the timeline sends what was seen and not sent yet.
      if (timer.current !== null) {
        clearTimeout(timer.current);
        flush();
      }
    };
  }, [flush]);
}

