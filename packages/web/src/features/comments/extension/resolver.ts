// Resolves the open threads of this editor's file against its Y.Text (app/anchors.ts resolveAnchor, which
// also re-attaches an anchor whose exact text is back at its collapse point) and stores the result in
// threadRangesField. It runs when the paper's threads change and 300 ms after the text stops changing;
// in between, the ranges are mapped through each edit (state.ts), which is cheap — resolving a relative
// position walks the document.
//
// A thread counts as detached here when the server says so (detachedAt) or when it does not resolve in
// this replica (ARCH §8.7: "服务端设了 detachedAt，或者本地 resolveAnchor 返回 detached 的").
//
// It also completes a ?thread= deep link (ARCH §8.1) and a request from the rail list: the editor that sees
// the link first opens the thread's file through the EditorBus; the editor of that file then selects the
// card and scrolls to it.

import type { CommentThread } from '@labtex/shared';
import { QueryObserver } from '@tanstack/react-query';
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { resolveAnchor } from '../../../app/anchors.ts';
import { parseProjectQuery } from '../../../app/links.ts';
import { toast } from '../../../app/ui/index.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { threadsQuery } from '../data.ts';
import type { ThreadRange } from '../local-types.ts';
import { useComments } from '../store.ts';
import type { ViewBridge } from './bridge.ts';
import { focusThread } from './commands.ts';
import { setThreadRanges, threadRangesField } from './state.ts';

/** Quiet time after the last edit before anchors are resolved again. */
export const RESOLVE_DEBOUNCE_MS = 300;

/** Which open threads of `fileId` resolve where (pure; exported for tests). */
export function resolveThreads(bridge: ViewBridge, threads: readonly CommentThread[]): { ranges: ThreadRange[]; detached: number[] } {
  const { fileId, file } = bridge.ctx;
  const ranges: ThreadRange[] = [];
  const detached: number[] = [];
  for (const t of threads) {
    if (t.resolvedAt !== null || t.fileId !== fileId) continue;
    const r = resolveAnchor(file, { from: t.from, to: t.to, quotedText: t.quotedText });
    if (!r || r.detached || t.detachedAt !== null) detached.push(t.id);
    else ranges.push({ id: t.id, from: r.from, to: r.to });
  }
  return { ranges, detached };
}

// ---- ?thread= links
//
// Following a ?thread= link asks for its card once: when an editor of the paper starts on that URL, and on
// every later navigation to it — the same pill clicked twice, the same link opened again after leaving the
// workspace, Back to it. An editor that starts on a URL that was already handled (another file opened, the
// layout changed) must not take it as a new request, and when several editors see one navigation only one
// of them asks. So navigations are numbered and a link is handled once per number. wouter dispatches
// pushState / replaceState events on window; Back and Forward fire popstate.

const LOCATION_EVENTS = ['popstate', 'pushState', 'replaceState'] as const;

/** Bumped by every navigation (onLocation); the page load is navigation 0. */
let navigation = 0;
/** The navigation whose ?thread= link has become a focus request. */
let handledNavigation = -1;
let lastUrl = '';
let listening = false;
/** Open resolvers per project: the projects told about a navigation. */
const liveProjects = new Map<number, number>();

const urlNow = () => location.pathname + location.search;

function onLocation(e: Event): void {
  const url = urlNow();
  // A push is a link followed, even to the URL already shown. A pop or a replace counts only when the URL
  // changed: not a pop that only moves the hash, nor a replace that only rewrites history.state.
  if (e.type === 'pushState' || url !== lastUrl) navigation++;
  lastUrl = url;
  // Leaving the paper's page drops its unfinished request (say, a thread whose file never opened); it
  // would otherwise fire when that file is next opened by hand.
  const store = useComments.getState();
  if (store.pendingFocus && location.pathname !== `/p/${store.pendingFocus.projectId}`) store.setPendingFocus(null);
  for (const projectId of liveProjects.keys()) noteDeepLink(projectId);
}

/**
 * Turns a ?thread= link of this project in the current URL into a focus request, unless this navigation's
 * link was handled already.
 */
function noteDeepLink(projectId: number): void {
  if (typeof location === 'undefined' || handledNavigation === navigation) return;
  if (location.pathname !== `/p/${projectId}`) return;
  const threadId = parseProjectQuery(location.search).thread;
  if (threadId === undefined) return;
  handledNavigation = navigation;
  useComments.getState().setPendingFocus({ projectId, threadId, opened: false });
}

/**
 * Registers an open resolver of `projectId` for navigations and handles the URL it starts on. The window
 * listener stays for the page's life, so navigations while no editor is open are counted too.
 */
function watchDeepLinks(projectId: number): () => void {
  if (typeof window === 'undefined') return () => {};
  if (!listening) {
    listening = true;
    lastUrl = urlNow();
    for (const type of LOCATION_EVENTS) window.addEventListener(type, onLocation);
  }
  liveProjects.set(projectId, (liveProjects.get(projectId) ?? 0) + 1);
  noteDeepLink(projectId);
  return () => {
    const n = (liveProjects.get(projectId) ?? 1) - 1;
    if (n > 0) liveProjects.set(projectId, n);
    else liveProjects.delete(projectId);
  };
}

/** Test helper: as if the page had just loaded on the current URL. */
export function resetDeepLinkForTests(): void {
  navigation = 0;
  handledNavigation = -1;
  if (typeof location !== 'undefined') lastUrl = urlNow();
}

class Resolver implements PluginValue {
  readonly #view: EditorView;
  readonly #bridge: ViewBridge;
  readonly #observer: QueryObserver<CommentThread[], Error, CommentThread[], CommentThread[], ReturnType<typeof qk.threads>>;
  readonly #cleanups: Array<() => void> = [];
  #threads: readonly CommentThread[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #destroyed = false;

  constructor(view: EditorView, bridge: ViewBridge) {
    this.#view = view;
    this.#bridge = bridge;
    const { projectId } = bridge.ctx;
    this.#cleanups.push(watchDeepLinks(projectId));
    this.#observer = new QueryObserver(queryClient, threadsQuery(projectId));
    this.#cleanups.push(this.#observer.subscribe(r => this.#setThreads(r.data)));
    const current = this.#observer.getCurrentResult().data;
    if (current) this.#setThreads(current);
    // A focus request (rail list, deep link) for a thread of this paper: try to complete it here.
    this.#cleanups.push(useComments.subscribe((s, prev) => {
      if (s.pendingFocus !== prev.pendingFocus && s.pendingFocus?.projectId === projectId) this.#schedule(0);
    }));
  }

  update(u: ViewUpdate): void {
    if (u.docChanged) this.#schedule(RESOLVE_DEBOUNCE_MS);
  }

  destroy(): void {
    this.#destroyed = true;
    for (const off of this.#cleanups) off();
    if (this.#timer) clearTimeout(this.#timer);
  }

  #setThreads(list: readonly CommentThread[] | undefined): void {
    this.#threads = list ?? [];
    // Never dispatch from inside the constructor or another view update: next macrotask.
    this.#schedule(0);
  }

  #schedule(ms: number): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (!this.#destroyed) this.#resolve();
    }, ms);
  }

  #resolve(): void {
    const result = resolveThreads(this.#bridge, this.#threads);
    const current = this.#view.state.field(threadRangesField, false);
    if (!current || !sameRanges(current, result)) this.#view.dispatch({ effects: setThreadRanges.of(result) });
    if (this.#observer.getCurrentResult().isSuccess) this.#completeFocus(result.ranges);
  }

  /** Completes a pending focus request (deep link or rail list) once the thread list is loaded. */
  #completeFocus(ranges: readonly ThreadRange[]): void {
    const store = useComments.getState();
    const p = store.pendingFocus;
    const { ctx } = this.#bridge;
    if (!p || p.projectId !== ctx.projectId) return;
    const t = this.#threads.find(x => x.id === p.threadId);
    if (!t) {
      store.setPendingFocus(null);
      toast({ message: '这条批注已经删除了', id: 'comment-focus' });
      return;
    }
    if (t.resolvedAt !== null) {
      store.setPendingFocus(null);
      store.select(t.id);
      store.setResolvedOpen(true);
      store.setPanelOpen(true);
      return;
    }
    const attached = ranges.some(r => r.id === t.id);
    if (t.fileId !== null && t.fileId !== ctx.fileId) {
      if (!p.opened) {
        store.setPendingFocus({ ...p, opened: true });
        ctx.bus.openFile(t.fileId, t.detachedAt === null
          ? { anchor: { from: t.from, to: t.to }, flash: true, line: t.lineHint }
          : { line: t.lineHint });
      }
      return;
    }
    store.setPendingFocus(null);
    store.setScope('file');
    store.setPanelOpen(true);
    if (attached) {
      focusThread(this.#view, t.id);
      return;
    }
    // Detached (or its file is gone): the card waits in the group at the top; the text near where it was
    // is the fallback (ARCH §8.1 "原文已不在，已跳到附近").
    store.select(t.id);
    if (t.fileId === ctx.fileId) {
      const line = Math.min(Math.max(1, t.lineHint), this.#view.state.doc.lines);
      this.#view.dispatch({ effects: EditorView.scrollIntoView(this.#view.state.doc.line(line).from, { y: 'center' }) });
    }
    if (!p.quiet) toast({ message: '原文已不在，已跳到附近', id: 'comment-focus' });
  }
}

function sameRanges(a: { ranges: readonly ThreadRange[]; detached: ReadonlySet<number> }, b: { ranges: readonly ThreadRange[]; detached: readonly number[] }): boolean {
  if (a.ranges.length !== b.ranges.length || a.detached.size !== b.detached.length) return false;
  const sorted = [...b.ranges].sort((x, y) => x.from - y.from || x.id - y.id);
  return sorted.every((r, i) => {
    const o = a.ranges[i]!;
    return o.id === r.id && o.from === r.from && o.to === r.to;
  }) && b.detached.every(id => a.detached.has(id));
}

export function resolverPlugin(bridge: ViewBridge) {
  return ViewPlugin.define(view => new Resolver(view, bridge));
}
