// The review column (DESIGN §2.5 布局 / 卡片排布; ARCH §8.7): rendered into a host element that the
// comments extension appends to the editor's scrollDOM, so it sits right of the text and scrolls with it.
//
//   open    230 wide, --lt-bg-sidebar: a sticky 36 px header (批注 · [本文件|全部] · 已解决 (n) · ✕), the
//           "游离批注" group, then one card per open thread of this file at the height of its anchor
//           (Overleaf's position-items: the active card at its anchor, the others pushed apart by 4 px,
//           none above 44 = header 36 + 8); "全部" lists the whole paper instead.
//   closed  a 24 px strip with an icon at each comment's height (hover: a 200 wide preview to the left;
//           click: open the panel on that card) — nothing at all when the file has no open comment.
//   An open panel on a file without comments (and without a draft) shows nothing either, unless it was
//   opened by hand on this file (Mod+J): another file's or the rail's opening does not cost this one 230 px.
//
// Placement is measured in CodeMirror's measure cycle (lineBlockAt for anchors, offsetHeight for cards)
// and written straight to the cards' style.top: at once when a card appears, goes or becomes active,
// debounced 100 ms (max 1000 ms) while the text changes (the bridge's relayout signal, no React render).

import type { CommentThread } from '@labtex/shared';
import { SYNC_WAIT_BEFORE_COMPILE_MS } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { MessageSquare, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { makeAnchor } from '../../../app/anchors.ts';
import { useWatchContainer } from '../../../app/notify.ts';
import { useMe } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { HoverCard, IconButton, SegmentedControl, toast } from '../../../app/ui/index.ts';
import { liveMessages, openThreadsOfFile, reanchorThread, useThreads } from '../data.ts';
import type { ViewBridge } from '../extension/bridge.ts';
import { focusThread } from '../extension/commands.ts';
import { cursorThreadId, draftField, focusField, setFocusThread, threadRangesField } from '../extension/state.ts';
import type { ReviewScope } from '../local-types.ts';
import { debounce, positionItems } from '../position.ts';
import { useComments } from '../store.ts';
import { CommentCard } from './CommentCard.tsx';
import { DraftCard } from './DraftCard.tsx';
import { PromoteDialog } from './PromoteDialog.tsx';
import { ResolvedButton } from './ResolvedList.tsx';
import { ThreadList } from './ThreadList.tsx';

/** Space between the header (and the detached group) and the first card (DESIGN §2.5: 36 + 8 = 44). */
const BELOW_HEADER = 8;
const HEADER_FALLBACK = 36;
const SCOPES: ReadonlyArray<{ value: ReviewScope; label: string }> = [{ value: 'file', label: '本文件' }, { value: 'all', label: '全部' }];

const threadKey = (id: number) => `t${id}`;

export function ReviewColumn({ bridge, host }: { bridge: ViewBridge; host: HTMLElement }) {
  useSyncExternalStore(bridge.subscribe, bridge.getVersion, bridge.getVersion);
  const { ctx } = bridge;
  const view = bridge.view;
  const qc = useQueryClient();
  const me = useMe();
  const threads = useThreads(ctx.projectId);
  const panelOpen = useComments(s => s.panelOpen);
  const openedHere = useComments(s => s.openedOnFile === ctx.fileId);
  const scope = useComments(s => s.scope);
  const selectedId = useComments(s => s.selectedThreadId);
  const detachedCollapsed = useComments(s => s.detachedCollapsed);
  const [promoting, setPromoting] = useState<number | null>(null);
  const [draftPlaced, setDraftPlaced] = useState(false);

  // ---- what to show (from the editor state the extension maintains)
  const state = view?.state;
  const { ranges, detached: localDetached } = state ? state.field(threadRangesField) : { ranges: [], detached: new Set<number>() };
  const draft = state ? state.field(draftField) : null;
  const focus = state ? state.field(focusField) : { selected: null, hovered: null };
  const cursorId = state ? cursorThreadId(state) : null;
  const rangeOf = new Map(ranges.map(r => [r.id, r]));
  const open = openThreadsOfFile(threads, ctx.fileId);
  const attached = open
    .filter(t => t.detachedAt === null && rangeOf.has(t.id))
    .sort((a, b) => rangeOf.get(a.id)!.from - rangeOf.get(b.id)!.from);
  // Threads not resolved yet in this editor (neither placed nor known detached) wait for the resolver.
  const detachedHere = [
    ...open.filter(t => t.detachedAt !== null || localDetached.has(t.id)),
    ...(threads ?? []).filter(t => t.resolvedAt === null && t.fileId === null),
  ];

  // The cards in text order (their keys); where exactly they go is read from the editor when they are placed.
  const keys = attached.map(t => threadKey(t.id));
  if (draft && panelOpen) {
    const at = attached.findIndex(t => rangeOf.get(t.id)!.from > draft.from);
    keys.splice(at < 0 ? keys.length : at, 0, 'draft');
  }
  const attachedIds = new Set(attached.map(t => t.id));
  const activeKey = draft && panelOpen ? 'draft'
    : selectedId !== null && attachedIds.has(selectedId) ? threadKey(selectedId)
      : focus.selected !== null && attachedIds.has(focus.selected) ? threadKey(focus.selected)
        : cursorId !== null && attachedIds.has(cursorId) ? threadKey(cursorId) : null;

  useWatchContainer(selectedId !== null ? { kind: 'thread', threadId: selectedId, projectId: ctx.projectId } : null);

  // ---- placement
  // Still loading counts as content: the panel says so rather than flashing closed and open again.
  const hasContent = threads === undefined || attached.length > 0 || detachedHere.length > 0 || draft !== null || scope === 'all';
  const mode: 'open' | 'strip' | 'hidden' = panelOpen && (hasContent || openedHere) ? 'open' : attached.length > 0 ? 'strip' : 'hidden';
  const els = useRef(new Map<string, HTMLElement>());
  const refs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const headerRef = useRef<HTMLElement | null>(null);
  const detachedRef = useRef<HTMLElement | null>(null);
  const latest = useRef({ keys, activeKey, mode, positioned: scope === 'file' });
  latest.current = { keys, activeKey, mode, positioned: mode === 'strip' || scope === 'file' };
  const lastActive = useRef<string | null>(null);
  const measureKey = useMemo(() => ({}), []);

  const layout = useCallback(() => {
    if (!view) return;
    view.requestMeasure({
      key: measureKey,
      read: () => {
        const { keys: shown, activeKey: active, mode: m, positioned } = latest.current;
        if (!positioned || m === 'hidden') return null;
        const state = view.state;
        const fromOf = new Map(state.field(threadRangesField).ranges.map(r => [threadKey(r.id), r.from] as const));
        const d = state.field(draftField);
        if (d) fromOf.set('draft', d.from);
        const base = view.documentTop - host.getBoundingClientRect().top;
        const measured = shown
          .filter(key => fromOf.has(key))
          .map(key => ({ key, from: fromOf.get(key)!, anchorTop: view.lineBlockAt(fromOf.get(key)!).top + base, height: els.current.get(key)?.offsetHeight ?? 0 }))
          .sort((a, b) => a.from - b.from);
        const minTop = m === 'strip' ? 0
          : (headerRef.current?.offsetHeight ?? HEADER_FALLBACK) + (detachedRef.current?.offsetHeight ?? 0) + BELOW_HEADER;
        return { measured, active, minTop };
      },
      write: result => {
        if (!result) return;
        const { measured, active, minTop } = result;
        let index = measured.findIndex(x => x.key === active);
        if (index < 0) index = Math.max(0, measured.findIndex(x => x.key === lastActive.current));
        const tops = positionItems(measured, index, minTop);
        measured.forEach((x, i) => {
          const el = els.current.get(x.key);
          if (!el) return;
          el.style.top = `${Math.round(tops[i]!)}px`;
          el.dataset.placed = '';
        });
        lastActive.current = measured[index]?.key ?? null;
        if (measured.some(x => x.key === 'draft')) setDraftPlaced(true);
      },
    });
  }, [view, host, measureKey]);
  const debounced = useMemo(() => debounce(layout, 100, 1000), [layout]);

  const resizes = useMemo(() => (typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => layout())), [layout]);
  // The header and the detached group set the cards' minimum top: their size changes re-place the cards too
  // (a quote block that loads late, a group that is folded).
  // The callback refs are made once per observer, so a re-render does not unobserve and observe again.
  const [headerRefCb, detachedRefCb] = useMemo(() => {
    const observe = (ref: { current: HTMLElement | null }) => (el: HTMLElement | null) => {
      if (ref.current && ref.current !== el) resizes?.unobserve(ref.current);
      ref.current = el;
      if (el) resizes?.observe(el);
    };
    return [observe(headerRef), observe(detachedRef)];
  }, [resizes]);
  const refFor = (key: string) => {
    let fn = refs.current.get(key);
    if (!fn) {
      fn = el => {
        const prev = els.current.get(key);
        if (prev && prev !== el) resizes?.unobserve(prev);
        if (el) {
          els.current.set(key, el);
          resizes?.observe(el);
        } else {
          els.current.delete(key);
        }
      };
      refs.current.set(key, fn);
    }
    return fn;
  };

  useEffect(() => bridge.onRelayout(() => debounced()), [bridge, debounced]);

  const signature = `${mode}|${scope}|${keys.join(',')}|${activeKey}`;
  const lastSignature = useRef('');
  useLayoutEffect(() => {
    host.dataset.state = mode;
    if (!draft && draftPlaced) setDraftPlaced(false);
    if (signature !== lastSignature.current) {
      // Something appeared, went or became active: place at once (cards stay hidden until placed).
      lastSignature.current = signature;
      debounced.cancel();
      layout();
    } else {
      debounced();
    }
  });
  useLayoutEffect(() => () => {
    debounced.cancel();
    resizes?.disconnect();
  }, [debounced, resizes]);

  if (!view || mode === 'hidden') return null;

  const hover = (id: number) => (on: boolean) => view.dispatch({ effects: setFocusThread.of({ hovered: on ? id : null }) });
  const openFromList = (t: CommentThread) => {
    const store = useComments.getState();
    store.setScope('file');
    if (t.fileId === ctx.fileId && attachedIds.has(t.id)) focusThread(view, t.id);
    else {
      store.select(t.id);
      if (t.fileId !== null && t.fileId !== ctx.fileId) {
        ctx.bus.openFile(t.fileId, t.detachedAt === null ? { anchor: { from: t.from, to: t.to }, flash: true } : { line: t.lineHint });
      }
    }
  };
  const reanchor = (t: CommentThread) => async () => {
    const sel = view.state.selection.main;
    if (sel.empty) {
      toast('先在正文里选中要挂上的文字，再点"重新挂到选区"');
      return;
    }
    await ctx.collab.waitForSynced(SYNC_WAIT_BEFORE_COMPILE_MS);
    const now = view.state.selection.main;
    await reanchorThread(qc, t.id, makeAnchor(ctx.file, now.from, now.to, { pathHint: t.pathHint, section: null }));
  };

  if (mode === 'strip') {
    return (
      <div className="lt-review-strip" role="group" aria-label="批注">
        {attached.map(t => {
          const first = liveMessages(t)[0];
          return (
            <HoverCard key={t.id} placement="left-start" minWidth={200} maxWidth={200} label="批注预览"
              content={<p className="lt-review-preview">{first?.body ?? t.quotedText}</p>}>
              <button
                type="button"
                ref={refFor(threadKey(t.id))}
                className="lt-review-strip-icon"
                data-positioned=""
                aria-label={`打开批注：${first?.body.slice(0, 40) ?? ''}`}
                onClick={() => {
                  useComments.getState().setPanelOpen(true, ctx.fileId);
                  focusThread(view, t.id);
                }}
              >
                <MessageSquare size={16} aria-hidden />
              </button>
            </HoverCard>
          );
        })}
      </div>
    );
  }

  const store = useComments.getState();
  const resolvedButton = <ResolvedButton threads={threads} projectId={ctx.projectId} role={ctx.role} meId={me?.id ?? null} />;
  return (
    <section className="lt-review" aria-label="批注" data-testid={T.reviewPanel}>
      <header className="lt-review-header" ref={headerRefCb}>
        <h2 className="lt-review-title">批注</h2>
        <SegmentedControl options={SCOPES} value={scope} onChange={v => store.setScope(v)} label="批注范围" />
        {resolvedButton}
        <IconButton size="xs" label="关闭批注面板" shortcut="Mod+J" icon={<X />} onClick={() => store.setPanelOpen(false)} />
      </header>

      {scope === 'all' ? (
        <ThreadList threads={threads} selectedId={selectedId} onOpen={openFromList} />
      ) : (
        <>
          {detachedHere.length > 0 && (
            <section className="lt-review-detached" ref={detachedRefCb} data-testid={T.threadsDetached}>
              <button type="button" className="lt-review-group" aria-expanded={!detachedCollapsed}
                onClick={() => store.setDetachedCollapsed(!detachedCollapsed)}>
                游离批注（{detachedHere.length}）
              </button>
              {!detachedCollapsed && detachedHere.map(t => (
                <CommentCard key={t.id} thread={t} projectId={ctx.projectId} role={ctx.role} variant="detached"
                  active={t.id === selectedId} onActivate={() => store.select(t.id)} onReanchor={reanchor(t)} onPromote={() => setPromoting(t.id)} />
              ))}
            </section>
          )}
          {threads === undefined
            ? <p className="lt-review-empty">正在加载批注…</p>
            : attached.length === 0 && !draft && detachedHere.length === 0 && <p className="lt-review-empty">这个文件里还没有批注。</p>}
          <div className="lt-review-cards">
            {attached.map(t => (
              <CommentCard key={t.id} thread={t} projectId={ctx.projectId} role={ctx.role} positioned
                active={activeKey === threadKey(t.id)} cardRef={refFor(threadKey(t.id))}
                onActivate={() => focusThread(view, t.id)} onHover={hover(t.id)} onPromote={() => setPromoting(t.id)} />
            ))}
            {draft && <DraftCard bridge={bridge} cardRef={refFor('draft')} placed={draftPlaced} collapsed={draft.collapsed !== undefined} />}
          </div>
        </>
      )}
      {promoting !== null && <PromoteDialog projectId={ctx.projectId} threadId={promoting} onClose={() => setPromoting(null)} />}
    </section>
  );
}
