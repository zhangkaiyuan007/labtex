// Network change signals for the long-lived connections (SSE in app/sse.ts, the collab WebSocket in WP3's
// CollabSession). See docs/research/latency-verify.md G2: the browser keeps a dead TCP connection looking
// open after the network changed (Wi-Fi → 4G, VPN on/off, laptop lid), and Hocuspocus' own check needs
// 36–39 s to notice. These events let the connections act at once instead.
//
//   'online'            window `online`: the browser regained a network interface
//   'offline'           window `offline`
//   'connection-change' navigator.connection `change` (Network Information API; Chromium only): the
//                       interface or its type changed, so existing sockets are probably gone
//   'resume'            the page comes back after its timers were stopped or throttled: a bfcache restore
//                       (`pageshow` with persisted), a Page Lifecycle `resume` after a freeze, or
//                       `visibilitychange` → visible after at least RESUME_HIDDEN_MS hidden
//
// What to do with each is the consumer's decision: SSE reconnects at once on online / connection-change
// (replay through Last-Event-ID makes that lossless) and only after a silence on resume; the collab socket
// probes with an application ping first (see CollabSession in contracts.ts).

export type NetworkChange = 'online' | 'offline' | 'connection-change' | 'resume';

/** A page hidden at least this long counts as resumed when it becomes visible again. */
export const RESUME_HIDDEN_MS = 30_000;

/** Several resume sources fire for the same return (pageshow + visibilitychange); report it once. */
const RESUME_DEDUPE_MS = 1000;

type Listenable = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/** The browser objects onNetworkChange listens to; tests pass their own. */
export interface NetworkEnv {
  window: Listenable;
  document: Listenable & { readonly visibilityState: DocumentVisibilityState };
  /** navigator.connection when the browser has it. */
  connection: Listenable | null;
  now(): number;
}

export function browserNetworkEnv(): NetworkEnv | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const connection = (navigator as Navigator & { connection?: Listenable }).connection ?? null;
  return { window, document, connection, now: () => Date.now() };
}

/**
 * Calls `cb` for every network change of the page. Returns the function that stops listening.
 * Without a browser environment (and no `env`) it listens to nothing.
 */
export function onNetworkChange(cb: (change: NetworkChange) => void, env: NetworkEnv | null = browserNetworkEnv()): () => void {
  if (!env) return () => {};
  const { window: win, document: doc, connection, now } = env;
  let hiddenAt: number | null = doc.visibilityState === 'hidden' ? now() : null;
  let lastResumeAt = -Infinity;

  const resume = () => {
    const t = now();
    if (t - lastResumeAt < RESUME_DEDUPE_MS) return;
    lastResumeAt = t;
    cb('resume');
  };
  const onOnline = () => cb('online');
  const onOffline = () => cb('offline');
  const onConnection = () => cb('connection-change');
  const onPageShow = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) resume();
  };
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') {
      hiddenAt ??= now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    if (since !== null && now() - since >= RESUME_HIDDEN_MS) resume();
  };

  win.addEventListener('online', onOnline);
  win.addEventListener('offline', onOffline);
  win.addEventListener('pageshow', onPageShow);
  doc.addEventListener('visibilitychange', onVisibility);
  doc.addEventListener('resume', resume);
  connection?.addEventListener('change', onConnection);
  return () => {
    win.removeEventListener('online', onOnline);
    win.removeEventListener('offline', onOffline);
    win.removeEventListener('pageshow', onPageShow);
    doc.removeEventListener('visibilitychange', onVisibility);
    doc.removeEventListener('resume', resume);
    connection?.removeEventListener('change', onConnection);
  };
}
