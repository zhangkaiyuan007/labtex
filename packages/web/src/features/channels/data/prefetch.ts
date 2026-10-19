// Prefetching the paper workspace (ARCH §8.13, latency-verify.md G3). On a cross-border link every serial
// round trip costs 40–200 ms; what can happen before the click should.
//
//   hover   — the pointer rests 150 ms on a paper topic row or a LIVE row: the paper's REST queries
//             (qk.project, qk.compile) are prefetched and the editor and PDF chunks imported. NEVER a
//             WebSocket, openFile or createCollabSession: that authenticates and makes the server load the
//             documents, and a mouse sweeping over a list of papers would open a connection per row.
//             Only for papers the reader holds a role on, as the cached paper list (#48, qk.projects())
//             says: topic rows, segment headers and presence also show papers the reader cannot open, and
//             prefetching those would only collect 404s.
//   idle    — once a channel page has its data (IDLE_MIN_DELAY_MS after it mounted and no query still
//             fetching) and the main thread is idle (requestIdleCallback, else a 2 s timer), the editor
//             chunk is imported; not when the user asked to save data, and not on a first visit whose
//             Service Worker is about to install: it precaches every chunk anyway, and on a cold load the
//             main thread idles while it waits for the network, so a plain idle callback fired early and
//             ~258 KB of chunks competed with the topic's own requests (+0.65 s to the first messages).
// Failures are silent: prefetching is a guess, the real navigation reports its own errors.

import { useIsFetching, useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { queryClient as defaultQueryClient } from '../../../app/query.ts';
import { compileQuery, myProjectsQuery, projectQuery } from './queries.ts';

export const HOVER_PREFETCH_MS = 150;
/** A prefetched answer this young is not asked again ("有缓存且未过期时什么都不做"). */
const PREFETCH_FRESH_MS = 60_000;
const IDLE_FALLBACK_MS = 2000;
/** The idle prefetch never starts sooner after the page mounted. */
export const IDLE_MIN_DELAY_MS = 3000;

/**
 * The workspace chunks. Importing a module downloads and evaluates it, but renders nothing: no session,
 * socket or document is created by importing (ARCH §8.1 "只下载、不执行页面").
 */
export interface ChunkLoaders {
  projects(): Promise<unknown>;
  editor(): Promise<unknown>;
  pdf(): Promise<unknown>;
}

const defaultLoaders: ChunkLoaders = {
  projects: () => import('../../projects/index.ts'),
  editor: () => import('../../editor/index.ts'),
  pdf: () => import('../../pdf/index.ts'),
};

let loaders: ChunkLoaders = defaultLoaders;
const started = new Set<keyof ChunkLoaders>();

function load(name: keyof ChunkLoaders): void {
  if (started.has(name)) return;
  started.add(name);
  loaders[name]().catch(() => {
    started.delete(name);   // a later hover may try again (e.g. a deploy replaced the chunk)
  });
}

/** Whether the user asked the browser to save data (Network Information API, Chromium). */
export function saveDataRequested(): boolean {
  const c = (typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: { saveData?: boolean } }).connection : undefined);
  return c?.saveData === true;
}

/** Prefetches what opening the paper needs; safe to call repeatedly (fresh queries are not refetched). */
export function prefetchPaper(projectId: number, qc: QueryClient = defaultQueryClient): void {
  void qc.prefetchQuery({ ...projectQuery(projectId), staleTime: PREFETCH_FRESH_MS }).catch(() => {});
  void qc.prefetchQuery({ ...compileQuery(projectId), staleTime: PREFETCH_FRESH_MS }).catch(() => {});
  load('projects');
  load('editor');
  load('pdf');
}

/** The editor chunk alone, when the channel page is idle. */
export function prefetchEditorChunk(): void {
  if (saveDataRequested()) return;
  load('projects');
  load('editor');
}

/**
 * Pointer handlers for a row that leads to a paper: resting HOVER_PREFETCH_MS on it prefetches; leaving
 * earlier does nothing. `projectId = null` (not a paper) disables it, and so does a paper missing from the
 * reader's cached paper list (no role, or the list not loaded yet): this hook reads that list, never
 * fetches it.
 */
export function useHoverPrefetch(projectId: number | null, qc?: QueryClient) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { data: mine } = useQuery({ ...myProjectsQuery(), enabled: false }, qc);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  if (projectId === null || !mine?.some(p => p.id === projectId)) return {};
  return {
    onPointerEnter: (e: { pointerType?: string }) => {
      if (e.pointerType === 'touch') return;
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        prefetchPaper(projectId, qc);
      }, HOVER_PREFETCH_MS);
    },
    onPointerLeave: cancel,
  };
}

/** A Service Worker is supported but not controlling the page yet: it installs now and precaches the chunks. */
function serviceWorkerWillPrecache(): boolean {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) return false;
  return navigator.serviceWorker.controller === null && typeof window !== 'undefined' && window.isSecureContext === true;
}

/** Idle-time prefetch of the editor chunk while a channel page is shown (once per page load). */
export function useIdlePrefetch(enabled = true, qc: QueryClient = defaultQueryClient): void {
  const [waited, setWaited] = useState(false);
  const fetching = useIsFetching(undefined, qc) > 0;
  // Decided when the page mounts: the worker that installs now claims the page a moment later (the controller
  // is then set), and a re-render after that must not start the import the worker is doing anyway.
  const [precaching] = useState(serviceWorkerWillPrecache);
  const skip = !enabled || saveDataRequested() || precaching;
  useEffect(() => {
    if (skip) return;
    const t = setTimeout(() => setWaited(true), IDLE_MIN_DELAY_MS);
    return () => clearTimeout(t);
  }, [skip]);
  const go = !skip && waited && !fetching;
  useEffect(() => {
    if (!go) return;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
      cancelIdleCallback?: (h: number) => void;
    };
    if (typeof w.requestIdleCallback === 'function') {
      const h = w.requestIdleCallback(prefetchEditorChunk, { timeout: 10_000 });
      return () => w.cancelIdleCallback?.(h);
    }
    const t = setTimeout(prefetchEditorChunk, IDLE_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [go]);
}

/** Test seam: replace the chunk imports and forget what was loaded. */
export function setChunkLoadersForTests(l: ChunkLoaders | null): void {
  loaders = l ?? defaultLoaders;
  started.clear();
}
