// The SSE event channel `/api/events` (ARCH §5.6, §8.3).
//
// Features register handlers with onServerEvent(type, (ev, qc) => …) — normally at the top of their
// index.ts — and patch the TanStack cache with qc.setQueryData. This module owns the connection:
//
// - It reads the stream with fetch() instead of EventSource, so that every reconnect, including one after
//   a hard failure, carries `Last-Event-ID` and the server can replay what was missed (EventSource only
//   sends it on its own automatic retries and gives up for good on an HTTP error).
// - The first frame of every connection is `hello`. When its `epoch` differs from the last one seen (the
//   server restarted) or the server sends `resync` (gap in the replay buffer, backpressure overflow), all
//   queries are invalidated and refetched, and the resync listeners run (the session store reloads users).
// - Reconnects back off exponentially (1 s doubling to 8 s, the collab socket's ceiling, ±20 % jitter). A
//   stream (or a request still waiting for its response) that stays silent for 40 s is treated as dead: the
//   server pings every 25 s.
// - The collab layer's signals (stores/net.ts onLinkSignal) do not wait for that either: a NetPing timeout
//   restarts a stream that has been quiet for 3 s, and the collab socket coming back (core restarted)
//   reconnects a stream that is not open at once, with a fresh backoff.
// - Network changes (app/net.ts, latency-verify.md G2) do not wait for that: on `online` and on a
//   navigator.connection change the current stream is dropped and a new one opened at once, because the
//   old TCP connection usually died with the old interface while still looking open; replay from
//   Last-Event-ID makes this lossless. On `resume` (bfcache, unfrozen, or back after ≥ 30 s hidden) it
//   reconnects only if nothing arrived for more than 30 s — a healthy stream has had a ping since.
// - A 401 stops the loop and calls `onUnauthenticated`: the session expired or was revoked.

import type { ServerEvent } from '@labtex/shared';
import type { QueryClient } from '@tanstack/react-query';
import { onNetworkChange, type NetworkChange } from './net.ts';
import { queryClient as defaultQueryClient } from './query.ts';
import { onLinkSignal, type LinkSignal } from './stores/net.ts';

export type ServerEventType = ServerEvent['type'];
export type ServerEventOf<K extends ServerEventType> = Extract<ServerEvent, { type: K }>;
export type ServerEventHandler<K extends ServerEventType> = (ev: ServerEventOf<K>, qc: QueryClient) => void;

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting';
/** Why the cache was invalidated: the server's resync reasons, or 'epoch' for a changed hello.epoch. */
export type ResyncReason = 'gap' | 'epoch' | 'overflow';

// ---------------------------------------------------------------------------------------------------
// Handler registry
// ---------------------------------------------------------------------------------------------------

const handlers = new Map<ServerEventType, Set<ServerEventHandler<ServerEventType>>>();
const resyncListeners = new Set<(reason: ResyncReason) => void>();
const stateListeners = new Set<(s: ConnectionState) => void>();

/** Registers a handler for one event type; returns a function that unregisters it. */
export function onServerEvent<K extends ServerEventType>(type: K, handler: ServerEventHandler<K>): () => void {
  let set = handlers.get(type);
  if (!set) handlers.set(type, (set = new Set()));
  const h = handler as unknown as ServerEventHandler<ServerEventType>;
  set.add(h);
  return () => {
    set.delete(h);
  };
}

/** Runs after the cache was invalidated because events may have been lost. */
export function onResync(cb: (reason: ResyncReason) => void): () => void {
  resyncListeners.add(cb);
  return () => {
    resyncListeners.delete(cb);
  };
}

/** Connection state changes of the running connection (for the session store). */
export function onConnectionState(cb: (s: ConnectionState) => void): () => void {
  stateListeners.add(cb);
  return () => {
    stateListeners.delete(cb);
  };
}

/**
 * Delivers one event to its handlers. A throwing handler is logged and does not stop the others.
 * Exported for tests and for features that synthesise events from mutation responses.
 */
export function dispatchServerEvent(ev: ServerEvent, qc: QueryClient = defaultQueryClient): void {
  const set = handlers.get(ev.type);
  if (!set) return;
  for (const h of [...set]) {
    try {
      h(ev, qc);
    } catch (err) {
      console.error(`[sse] handler for ${ev.type} failed`, err);
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Wire format (WHATWG "server-sent events" parsing, the subset the server uses plus the generic rules)
// ---------------------------------------------------------------------------------------------------

export interface SseFrame {
  event: string;          // 'message' when the frame had no `event:` field
  data: string;
  id: string | null;      // the last event id in effect after this frame (ids persist across frames)
}

/**
 * Incremental parser: feed() it decoded text chunks of any size; it calls onFrame for each complete
 * event. Comment lines (`: ping`) are ignored, `retry:` is reported through onRetry.
 *
 * `lastEventId` follows the WHATWG rules: an `id:` line takes effect when its block ends, whether or not
 * the block carried data. The server's keep-alive is `: ping` plus an id-only line, which moves the id
 * forward without an event, so a quiet client still reconnects from a recent position.
 */
export function createSseParser(onFrame: (f: SseFrame) => void, onRetry?: (ms: number) => void) {
  let buffer = '';
  let data: string[] = [];
  let event = '';
  let idBuffer: string | null = null;      // the id field of the block being read
  let lastId: string | null = null;        // the id in effect after the last complete block
  let sawCr = false;

  function line(l: string) {
    if (l === '') {
      lastId = idBuffer;
      if (data.length > 0) onFrame({ event: event || 'message', data: data.join('\n'), id: lastId });
      data = [];
      event = '';
      return;
    }
    if (l.startsWith(':')) return;
    const colon = l.indexOf(':');
    const field = colon === -1 ? l : l.slice(0, colon);
    let value = colon === -1 ? '' : l.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data': data.push(value); break;
      case 'event': event = value; break;
      case 'id': if (!value.includes('\0')) idBuffer = value; break;
      case 'retry': if (/^\d+$/.test(value)) onRetry?.(Number(value)); break;
      default: break;   // unknown fields are ignored
    }
  }

  return {
    feed(chunk: string) {
      // A CRLF may be split across chunks: a chunk ending in CR already ended the line, so a leading LF
      // in the next chunk is the second half of that line break, not an empty line.
      if (sawCr && chunk.startsWith('\n')) chunk = chunk.slice(1);
      sawCr = chunk.endsWith('\r');
      buffer += chunk;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const c = buffer[i];
        if (c !== '\n' && c !== '\r') continue;
        line(buffer.slice(start, i));
        if (c === '\r' && buffer[i + 1] === '\n') i++;
        start = i + 1;
      }
      buffer = buffer.slice(start);
    },
    get lastEventId() {
      return lastId;
    },
    set lastEventId(v: string | null) {
      lastId = v;
      idBuffer = v;
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------------------------------

export interface EventsOptions {
  url?: string;
  /** Epoch of the session load (GET /api/auth/me); a different first `hello` triggers a resync. */
  epoch?: number | null;
  queryClient?: QueryClient;
  fetch?: typeof fetch;
  onUnauthenticated?: () => void;
  /** Backoff tuning, mainly for tests. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Silence after which the stream is considered dead. */
  stallMs?: number;
  /** On `resume`, reconnect only when nothing arrived for longer than this. */
  resumeSilenceMs?: number;
  /** Source of randomness for the jitter (tests pass () => 0.5 for exact delays). */
  random?: () => number;
  /** Network change source (default: app/net.ts onNetworkChange on the browser). */
  network?: (cb: (change: NetworkChange) => void) => () => void;
  /** What the collab layer learned about the link (default: stores/net.ts onLinkSignal). */
  link?: (cb: (s: LinkSignal) => void) => () => void;
  /** Clock for the resume rule (default Date.now). */
  now?: () => number;
}

export interface EventsConnection {
  readonly state: ConnectionState;
  readonly lastEventId: string | null;
  stop(): void;
}

const DEFAULT_MIN_DELAY_MS = 1000;
/** The collab WebSocket's ceiling too: after a longer outage chat and compile events come back with editing. */
const DEFAULT_MAX_DELAY_MS = 8000;
/** A probe timeout restarts a stream only when it has been this quiet (a stream with traffic is alive). */
export const SSE_SUSPECT_SILENCE_MS = 3000;
/** The server pings every 25 s (ARCH §5.6); 40 s leaves room for one late ping on a slow link. */
export const SSE_STALL_MS = 40_000;
/** `resume` reconnects only a stream that has been silent longer than this (a live one had a ping). */
export const SSE_RESUME_SILENCE_MS = 30_000;

/** Exponential backoff with ±20 % jitter: attempt 0 → ~min, doubling up to max. */
export function backoffDelay(attempt: number, min: number, max: number, random: () => number = Math.random): number {
  const base = Math.min(max, min * 2 ** Math.min(attempt, 20));
  return Math.round(base * (0.8 + 0.4 * random()));
}

let current: EventsConnection | null = null;

/**
 * Opens the app's event stream (one per tab; a second call stops the first). Returns a handle whose
 * stop() closes the stream for good, e.g. on logout.
 */
export function startEvents(opts: EventsOptions = {}): EventsConnection {
  current?.stop();
  const conn = createConnection(opts);
  current = conn;
  return conn;
}

/** Stops the connection started by startEvents, if any. */
export function stopEvents(): void {
  current?.stop();
  current = null;
}

function createConnection(opts: EventsOptions): EventsConnection {
  const url = opts.url ?? '/api/events';
  const qc = opts.queryClient ?? defaultQueryClient;
  const doFetch = opts.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const minDelay = opts.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
  const maxDelay = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const stallMs = opts.stallMs ?? SSE_STALL_MS;
  const resumeSilenceMs = opts.resumeSilenceMs ?? SSE_RESUME_SILENCE_MS;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  const network = opts.network ?? ((cb: (change: NetworkChange) => void) => onNetworkChange(cb));
  const link = opts.link ?? onLinkSignal;

  let state: ConnectionState = 'idle';
  let stopped = false;
  let epoch: number | null = opts.epoch ?? null;
  let lastEventId: string | null = null;
  let attempt = 0;                                  // consecutive failed connections, reset by `hello`
  let abort: AbortController | null = null;         // the request or stream in flight
  let wake: (() => void) | null = null;             // cuts the current backoff wait short
  let immediate = false;                            // the next reconnect skips the backoff wait
  let lastActivity = now();                         // last byte received, or start of the last attempt

  const setState = (s: ConnectionState) => {
    if (s === state) return;
    state = s;
    for (const cb of [...stateListeners]) cb(s);
  };

  const resync = (reason: ResyncReason) => {
    void qc.invalidateQueries();
    for (const cb of [...resyncListeners]) {
      try {
        cb(reason);
      } catch (err) {
        console.error('[sse] resync listener failed', err);
      }
    }
  };

  const onFrame = (f: SseFrame) => {
    lastEventId = f.id;
    let ev: ServerEvent;
    try {
      ev = JSON.parse(f.data) as ServerEvent;
    } catch {
      console.warn('[sse] dropped a frame that is not JSON', f.event);
      return;
    }
    if (typeof ev !== 'object' || ev === null) return;
    if (typeof (ev as { type?: unknown }).type !== 'string') (ev as { type: string }).type = f.event;

    if (ev.type === 'hello') {
      if (epoch !== null && ev.epoch !== epoch) resync('epoch');
      epoch = ev.epoch;
      attempt = 0;
    } else if (ev.type === 'resync') {
      resync(ev.reason);
    }
    dispatchServerEvent(ev, qc);
  };

  /** One connection: resolves when the stream ends ('retry') or must not be retried ('stop'). */
  async function readOnce(): Promise<'retry' | 'stop'> {
    const ctl = (abort = new AbortController());
    lastActivity = now();
    // The watchdog covers the request too: a fetch on a dead route can wait for headers forever.
    let stallTimer = setTimeout(() => ctl.abort(), stallMs);
    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (lastEventId !== null) headers['Last-Event-ID'] = lastEventId;
      const res = await doFetch(url, { headers, credentials: 'same-origin', cache: 'no-store', signal: ctl.signal });
      if (res.status === 401) {
        opts.onUnauthenticated?.();
        return 'stop';
      }
      if (!res.ok || !res.body) return 'retry';
      setState('open');

      const parser = createSseParser(onFrame);
      parser.lastEventId = lastEventId;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          lastActivity = now();
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => ctl.abort(), stallMs);
          parser.feed(decoder.decode(value, { stream: true }));
          lastEventId = parser.lastEventId;           // id-only frames (the pings) move it too
        }
      } finally {
        reader.releaseLock();
      }
      return 'retry';
    } finally {
      clearTimeout(stallTimer);
      if (abort === ctl) abort = null;
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        wake = null;
        resolve();
      }
      wake = done;
    });
  }

  async function loop() {
    let first = true;
    while (!stopped) {
      setState(first ? 'connecting' : 'reconnecting');
      immediate = false;
      let outcome: 'retry' | 'stop' = 'retry';
      try {
        outcome = await readOnce();
      } catch {
        // network error, the stall timer's abort, a network change, or a broken stream: all mean "reconnect"
      }
      if (stopped || outcome === 'stop') break;
      first = false;
      if (!immediate) await sleep(backoffDelay(attempt++, minDelay, maxDelay, random));
    }
    setState('idle');
  }

  /** Drops the request or stream in flight (or the backoff wait) and connects again without delay. */
  const reconnectNow = () => {
    if (stopped) return;
    attempt = 0;
    immediate = true;
    abort?.abort();
    wake?.();
  };

  const offNetwork = network(change => {
    if (change === 'online' || change === 'connection-change') reconnectNow();
    else if (change === 'resume' && now() - lastActivity > resumeSilenceMs) reconnectNow();
    // 'offline': nothing to do; requests fail fast and the next 'online' reconnects at once.
  });
  // The collab layer notices a dead path (NetPing timeout) or a restarted core (its socket is back) seconds
  // before this stream's watchdog or backoff would; replay through Last-Event-ID keeps either restart lossless.
  const offLink = link(signal => {
    if (signal === 'suspect') {
      if (state === 'open' && now() - lastActivity > SSE_SUSPECT_SILENCE_MS) reconnectNow();
    } else if (state !== 'open') {
      reconnectNow();
    }
  });
  void loop();

  const conn: EventsConnection = {
    get state() {
      return state;
    },
    get lastEventId() {
      return lastEventId;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      offNetwork();
      offLink();
      abort?.abort();
      wake?.();
      if (current === conn) current = null;
    },
  };
  return conn;
}
