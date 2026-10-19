// The app shell of the channel pages (ARCH §8.2, DESIGN §2.0, §2.2): the left column and the middle
// (`children`, which the router fills with HomePage or TopicPage). It stays mounted between `/` and every
// `/c/…` route, so the left column keeps its state.
//
// The left column has three states (DESIGN §2.2): ① the channel list (320, resizable 280–420 with a snap
// to 320), ② the 64px strip with the channel's topic panel (256), ③ the strip alone (collapsed by the
// user, or automatically below 1200 px, where ⇥ opens the full column as a drawer). From 600 to 899 the
// column is a drawer only. Below 600 (and on landscape phones) every level is a full-screen layer pushed
// in from the right: channel list → topic list → timeline (DESIGN §2.10); the browser's back goes back.

import type { Channel, Topic } from '@labtex/shared';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useLocation } from 'wouter';
import type { ChannelLayoutProps, ChannelSidebarProps } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { useChannels, useLive, useTopics } from '../data/queries.ts';
import { useChannelsStore, type FolderTab } from '../store.ts';
import { useBreakpoint } from '../ui/hooks.ts';
import { ChannelList } from './ChannelList.tsx';
import { Rail } from './Rail.tsx';
import { ChannelShortcuts, SkipToComposer } from './shortcuts.tsx';
import { orderTopics, TopicPanel } from './TopicPanel.tsx';
import { editorsOf } from '../ui/hooks.ts';
import './shell.css';

const LEFT_W = 320;
const LEFT_MIN = 280;
const LEFT_MAX = 420;
const SNAP_PX = 8;
const WIDTH_KEY = 'lt.shell.leftWidth';

function readWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(v) && v >= LEFT_MIN && v <= LEFT_MAX ? v : LEFT_W;
  } catch {
    return LEFT_W;
  }
}

/** Width while dragging: clamped to 280–420, snapping back to 320 within 8 px (DESIGN §2.2). */
export function clampLeftWidth(w: number): number {
  const c = Math.min(LEFT_MAX, Math.max(LEFT_MIN, Math.round(w)));
  return Math.abs(c - LEFT_W) < SNAP_PX ? LEFT_W : c;
}

function subscribeHash(cb: () => void) {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}
const useHash = () => useSyncExternalStore(subscribeHash, () => location.hash, () => '');

/** Opens a channel from the list or the strip (a modified click is the browser's, e.g. a new tab). */
function openChannel(c: Channel, e: MouseEvent): void {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(links.channel(c.id, c.slug));
}

/**
 * The rows Alt+↑ / Alt+↓ walk while the topic panel is on screen: "全部消息" (null), then the open topics in
 * the panel's order (the collapsed 已解决 / 已关闭 groups are skipped).
 */
export function topicCycle(topics: readonly Topic[], editing: ReadonlySet<number>): Array<number | null> {
  return [null, ...orderTopics(topics, editing).main.map(t => t.id)];
}

/** The neighbour of `current` in a cycle (wrapping); the first entry when `current` is not in it. */
export function stepCycle<T>(list: readonly T[], current: T, down: boolean): T | undefined {
  if (list.length === 0) return undefined;
  const i = list.indexOf(current);
  if (i < 0) return list[0];
  return list[(i + (down ? 1 : list.length - 1)) % list.length];
}

/**
 * Alt+↑ / Alt+↓ previous / next channel, or topic while the topic panel shows (`topics`); Ctrl+Shift+1…3
 * the folder tabs (DESIGN §6.3).
 */
function useSidebarKeys(channelId: number | null, topics: { channel: Channel; topicId: number | null } | null) {
  const { data: channels } = useChannels();
  const { data: topicList } = useTopics(topics?.channel.id ?? null);
  const { data: live } = useLive();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && /^Digit[1-3]$/.test(e.code)) {
        e.preventDefault();
        const tabs: FolderTab[] = ['all', 'unread', 'mentions'];
        useChannelsStore.getState().setFolder(tabs[Number(e.code.slice(5)) - 1]!);
        return;
      }
      if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('textarea, input, .cm-editor')) return;
      if (topics) {
        const editing = new Set((live ?? []).filter(p => editorsOf(p).length > 0).map(p => p.projectId));
        const next = stepCycle(topicCycle(topicList ?? [], editing), topics.topicId, e.key === 'ArrowDown');
        if (next === undefined) return;
        e.preventDefault();
        const c = topics.channel;
        navigate(next === null ? links.channel(c.id, c.slug) : links.topic(c.id, next, c.slug));
        return;
      }
      const list = channels ?? [];
      if (list.length === 0) return;
      e.preventDefault();
      const i = list.findIndex(c => c.id === channelId);
      const next = list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1) + (i < 0 ? 1 : 0)) % list.length]!;
      navigate(links.channel(next.id, next.slug));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [channels, channelId, topics, topicList, live]);
}

/** The left column for desktop widths (≥ 600). */
export function ChannelSidebar({ channelId }: ChannelSidebarProps) {
  const bp = useBreakpoint();
  const [path] = useLocation();
  const topicMatch = /^\/c\/[^/]+\/t\/(\d+)/.exec(path);
  const topicId = topicMatch ? Number(topicMatch[1]) : null;
  const { data: channels } = useChannels();
  const channel = channels?.find(c => c.id === channelId) ?? null;
  const collapsedPref = useChannelsStore(s => s.collapsed);
  const setCollapsed = useChannelsStore(s => s.setCollapsed);
  const drawerOpen = useChannelsStore(s => s.drawerOpen);
  const setDrawerOpen = useChannelsStore(s => s.setDrawerOpen);
  const [showList, setShowList] = useState(channelId === null);
  const [topicsOverlay, setTopicsOverlay] = useState(false);
  const [width, setWidth] = useState(readWidth);
  const drag = useRef<{ x: number; w: number } | null>(null);

  // Opening a channel shows its topics; "←" in the topic panel goes back to the list (state ①).
  useEffect(() => {
    setShowList(channelId === null);
    setTopicsOverlay(false);
    setDrawerOpen(false);
  }, [channelId, setDrawerOpen]);
  useEffect(() => setDrawerOpen(false), [path, setDrawerOpen]);

  const tablet = bp === 'tablet';
  const autoRail = bp === 'desktop';
  const railOnly = !tablet && (autoRail || collapsedPref);
  const topicsShown = channel !== null && (railOnly && !drawerOpen ? topicsOverlay : !showList);
  const topicKeys = useMemo(() => (topicsShown && channel ? { channel, topicId } : null), [topicsShown, channel, topicId]);
  useSidebarKeys(channelId, topicKeys);

  const full = channel && !showList ? (
    <div className="lt-left-split">
      <Rail channelId={channelId} collapsed={false} onSelect={openChannel} />
      <TopicPanel channel={channel} topicId={topicId} mobile={false} onBack={() => setShowList(true)} />
    </div>
  ) : (
    <ChannelList channelId={channelId} mobile={false} onOpen={openChannel}
                 onCollapse={tablet ? () => setDrawerOpen(false) : autoRail ? () => setDrawerOpen(false) : () => setCollapsed(true)} />
  );

  const onResizeStart = (e: ReactPointerEvent) => {
    drag.current = { x: e.clientX, w: width };
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onResizeMove = (e: ReactPointerEvent) => {
    if (!drag.current) return;
    setWidth(clampLeftWidth(drag.current.w + e.clientX - drag.current.x));
  };
  const onResizeEnd = () => {
    if (!drag.current) return;
    drag.current = null;
    try {
      localStorage.setItem(WIDTH_KEY, String(width));
    } catch {
      // not kept
    }
  };

  return (
    <>
      {railOnly ? (
        <aside className="lt-left" data-state="rail">
          <Rail channelId={channelId} collapsed onExpand={() => (autoRail ? setDrawerOpen(true) : setCollapsed(false))}
                onSelect={(c, e) => {
                  if (c.id === channelId && !e.metaKey && !e.ctrlKey) {
                    e.preventDefault();
                    setTopicsOverlay(v => !v);
                    return;
                  }
                  openChannel(c, e);
                }} />
          {topicsOverlay && channel && (
            <div className="lt-left-pop">
              <TopicPanel channel={channel} topicId={topicId} mobile={false} onBack={() => setTopicsOverlay(false)} />
            </div>
          )}
        </aside>
      ) : !tablet ? (
        <aside className="lt-left" data-state={channel && !showList ? 'topics' : 'list'}
               style={channel && !showList ? undefined : { width }}>
          {full}
          {!(channel && !showList) && (
            <div className="lt-left-resize" role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度"
                 aria-valuemin={LEFT_MIN} aria-valuemax={LEFT_MAX} aria-valuenow={width} tabIndex={0}
                 onPointerDown={onResizeStart} onPointerMove={onResizeMove} onPointerUp={onResizeEnd} onPointerCancel={onResizeEnd}
                 onKeyDown={e => {
                   if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                     e.preventDefault();
                     const w = clampLeftWidth(width + (e.key === 'ArrowLeft' ? -16 : 16));
                     setWidth(w);
                     try { localStorage.setItem(WIDTH_KEY, String(w)); } catch { /* not kept */ }
                   }
                 }} />
          )}
        </aside>
      ) : null}
      {(tablet || autoRail) && drawerOpen && (
        <>
          <div className="lt-left-scrim" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
          <aside className="lt-left lt-left-drawer" data-state={channel && !showList ? 'topics' : 'list'}>{full}</aside>
        </>
      )}
    </>
  );
}

/** Phones: one full-screen layer per level, pushed in from the right (DESIGN §2.10). */
function MobileLayers({ channelId, children }: ChannelLayoutProps) {
  const [path] = useLocation();
  const hash = useHash();
  const { data: channels } = useChannels();
  const channel = channels?.find(c => c.id === channelId) ?? null;
  const inTopic = /^\/c\/[^/]+\/t\//.test(path);
  const layer = channelId === null ? 'channels' : inTopic || hash === '#all' ? 'timeline' : 'topics';
  return (
    <div className="lt-mobile" data-layer={layer}>
      {layer === 'timeline' && <SkipToComposer />}
      {layer === 'channels' && (
        <div className="lt-mobile-layer" key="channels">
          <ChannelList channelId={null} mobile onOpen={openChannel} />
        </div>
      )}
      {layer === 'topics' && (
        <div className="lt-mobile-layer" key={`topics-${channelId}`} data-push="">
          {channel ? <TopicPanel channel={channel} topicId={null} mobile onBack={() => navigate(links.home())} /> : children}
        </div>
      )}
      {layer === 'timeline' && (
        <div className="lt-mobile-layer" key={`timeline-${path}`} data-push="">{children}</div>
      )}
    </div>
  );
}

export function ChannelLayout({ channelId, children }: ChannelLayoutProps) {
  const bp = useBreakpoint();
  if (bp === 'mobile') return <MobileLayers channelId={channelId}>{children}</MobileLayers>;
  return (
    <div className="lt-shell" data-bp={bp}>
      {channelId !== null && <SkipToComposer />}
      <ChannelSidebar channelId={channelId} />
      <main className="lt-center">{children}</main>
      <ChannelShortcuts />
    </div>
  );
}
