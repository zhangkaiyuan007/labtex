// A minimal SSE client for tests (ARCH §9.2 TestServer.events): fetch('/api/events') with the user's
// cookie, parse frames as they stream in, and wait for events by type.

import type { ServerEvent } from '@labtex/shared';

export interface SseFrame { id: string | null; event: string; data: string }

export interface EventStream {
  /**
   * Resolves with the oldest received-but-not-yet-taken event of this type (waiting up to timeoutMs for
   * one to arrive). Events of other types stay queued for their own next() calls.
   */
  next<K extends ServerEvent['type']>(type: K, timeoutMs?: number): Promise<Extract<ServerEvent, { type: K }>>;
  close(): void;
  /** Every frame received so far, in order (WP0 addition, for assertions on ids and order). */
  readonly frames: readonly SseFrame[];
  /** The last id the stream set (frames and id-only pings) — what a browser would send as Last-Event-ID. */
  readonly lastEventId: string | null;
  /** Resolves when the server ends the stream (or close() is called). */
  readonly ended: Promise<void>;
  /** HTTP status of the response. */
  readonly status: number;
}

export async function openEventStream(url: string, headers: Record<string, string>): Promise<EventStream> {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers: { Accept: 'text/event-stream', ...headers }, signal: ctrl.signal });
  const frames: SseFrame[] = [];
  const pending: ServerEvent[] = [];
  const waiters = new Set<() => void>();
  let lastEventId: string | null = null;
  let finished = false;

  const notify = () => {
    for (const w of [...waiters]) w();
  };

  const pump = async () => {
    if (!res.ok || !res.body) return;
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += value;
        let sep: number;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const b = parseBlock(block);
          if (b.id !== null) lastEventId = b.id;     // id-only blocks (the pings) count too, as in a browser
          if (!b.frame) continue;
          const f = b.frame;
          frames.push(f);
          try {
            pending.push(JSON.parse(f.data) as ServerEvent);
          } catch {
            // not JSON: keep the raw frame only
          }
          notify();
        }
      }
    } catch {
      // aborted by close() or the connection dropped
    } finally {
      finished = true;
      notify();
    }
  };
  const ended = pump();

  return {
    status: res.status,
    frames,
    get lastEventId() {
      return lastEventId;
    },
    ended,
    close() {
      ctrl.abort();
    },
    next<K extends ServerEvent['type']>(type: K, timeoutMs = 5000) {
      return new Promise<Extract<ServerEvent, { type: K }>>((resolve, reject) => {
        const take = (): boolean => {
          const i = pending.findIndex(e => e.type === type);
          if (i < 0) return false;
          resolve(pending.splice(i, 1)[0] as Extract<ServerEvent, { type: K }>);
          return true;
        };
        if (take()) return;
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no '${type}' event within ${timeoutMs} ms (received: ${frames.map(f => f.event).join(', ') || 'nothing'})`));
        }, timeoutMs);
        const check = () => {
          if (take()) {
            clearTimeout(timer);
            waiters.delete(check);
          } else if (finished) {
            clearTimeout(timer);
            waiters.delete(check);
            reject(new Error(`event stream ended before a '${type}' event (status ${res.status})`));
          }
        };
        waiters.add(check);
        if (finished) check();
      });
    },
  };
}

/**
 * One SSE block → its id (if it set one) and the frame; no frame for blocks without data (`: ping` and
 * the id-only line that comes with it).
 */
function parseBlock(block: string): { id: string | null; frame: SseFrame | null } {
  let id: string | null = null;
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return { id, frame: data.length > 0 ? { id, event, data: data.join('\n') } : null };
}
