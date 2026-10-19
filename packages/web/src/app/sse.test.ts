import type { ServerEvent } from '@labtex/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NetworkChange } from './net.ts';
import type { LinkSignal } from './stores/net.ts';
import {
  backoffDelay,
  createSseParser,
  dispatchServerEvent,
  onConnectionState,
  onResync,
  onServerEvent,
  SSE_RESUME_SILENCE_MS,
  SSE_STALL_MS,
  SSE_SUSPECT_SILENCE_MS,
  startEvents,
  stopEvents,
  type ConnectionState,
  type SseFrame,
} from './sse.ts';

afterEach(() => {
  stopEvents();
  vi.useRealTimers();
});

describe('SSE parser', () => {
  it('parses frames, ids, event names and multi-line data', () => {
    const frames: SseFrame[] = [];
    const p = createSseParser(f => frames.push(f));
    p.feed('id: 1\nevent: hello\ndata: {"a":1}\n\n: ping\n\ndata: line1\ndata: line2\n\n');
    expect(frames).toEqual([
      { event: 'hello', data: '{"a":1}', id: '1' },
      { event: 'message', data: 'line1\nline2', id: '1' },   // ids persist until the next id field
    ]);
  });

  it('an id-only block (the server ping) moves lastEventId without dispatching; an unfinished one does not', () => {
    const frames: SseFrame[] = [];
    const p = createSseParser(f => frames.push(f));
    p.feed('id: 1\nevent: hello\ndata: {}\n\n: ping\nid: 9\n\n');
    expect(frames).toHaveLength(1);
    expect(p.lastEventId).toBe('9');
    p.feed(': ping\nid: 12\n');                       // the block has not ended yet
    expect(p.lastEventId).toBe('9');
    p.feed('\n');
    expect(p.lastEventId).toBe('12');
    p.feed('data: x\n\n');
    expect(frames.at(-1)).toEqual({ event: 'message', data: 'x', id: '12' });
  });

  it('handles chunks split anywhere, including inside CRLF', () => {
    const frames: SseFrame[] = [];
    const p = createSseParser(f => frames.push(f));
    const text = 'id: 7\r\nevent: typing\r\ndata: {"x":1}\r\n\r\n';
    for (const ch of text) p.feed(ch);
    expect(frames).toEqual([{ event: 'typing', data: '{"x":1}', id: '7' }]);
    p.feed('data: a\r');
    p.feed('\ndata: b\r\n');
    p.feed('\r\n');
    expect(frames.at(-1)).toEqual({ event: 'message', data: 'a\nb', id: '7' });
  });

  it('ignores comments and unknown fields, reports retry, and waits for the blank line', () => {
    const frames: SseFrame[] = [];
    const retries: number[] = [];
    const p = createSseParser(f => frames.push(f), ms => retries.push(ms));
    p.feed(': comment\nfoo: bar\nretry: 2500\nretry: x\ndata:no-space\n');
    expect(frames).toEqual([]);
    p.feed('\n');
    expect(frames).toEqual([{ event: 'message', data: 'no-space', id: null }]);
    expect(retries).toEqual([2500]);
  });
});

describe('dispatch', () => {
  it('delivers events to the handlers of their type and isolates failures', () => {
    const qc = new QueryClient();
    const seen: string[] = [];
    const offA = onServerEvent('typing', (ev, client) => {
      expect(client).toBe(qc);
      seen.push(`a:${ev.topicId}`);
    });
    const offB = onServerEvent('typing', () => {
      throw new Error('boom');
    });
    const offC = onServerEvent('typing', ev => seen.push(`c:${ev.userId}`));
    const err = console.error;
    console.error = () => {};
    dispatchServerEvent({ type: 'typing', topicId: 3, userId: 4 }, qc);
    console.error = err;
    dispatchServerEvent({ type: 'resync', reason: 'gap' }, qc);
    offA();
    offB();
    offC();
    dispatchServerEvent({ type: 'typing', topicId: 5, userId: 6 }, qc);
    expect(seen).toEqual(['a:3', 'c:4']);
  });
});

/** A fake /api/events endpoint: every fetch opens a stream the test writes to. */
function fakeServer() {
  const enc = new TextEncoder();
  const conns: {
    headers: Record<string, string>;
    send(ev: ServerEvent, id?: number): void;
    raw(text: string): void;
    end(): void;
    aborted: boolean;
  }[] = [];
  const statuses: number[] = [];
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const status = statuses.shift() ?? 200;
    if (status !== 200) return { ok: false, status, body: null } as unknown as Response;
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: c => void (ctrl = c) });
    const conn = {
      headers: { ...(init?.headers as Record<string, string>) },
      aborted: false,
      send(ev: ServerEvent, id?: number) {
        ctrl.enqueue(enc.encode(`${id === undefined ? '' : `id: ${id}\n`}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      },
      raw(text: string) {
        ctrl.enqueue(enc.encode(text));
      },
      end() {
        ctrl.close();
      },
    };
    init?.signal?.addEventListener('abort', () => {
      conn.aborted = true;
      try {
        ctrl.error(new DOMException('aborted', 'AbortError'));
      } catch {
        // already closed
      }
    });
    conns.push(conn);
    return { ok: true, status: 200, body } as unknown as Response;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, conns, statuses };
}

const hello = (epoch: number): ServerEvent => ({ type: 'hello', epoch, userId: 1, serverTime: 0 });

describe('event connection', () => {
  it('connects, dispatches, and reconnects with Last-Event-ID after the stream ends', async () => {
    const srv = fakeServer();
    const qc = new QueryClient();
    const states: ConnectionState[] = [];
    const offState = onConnectionState(s => states.push(s));
    const typing: number[] = [];
    const off = onServerEvent('typing', ev => typing.push(ev.topicId));

    const conn = startEvents({ fetch: srv.fetch, queryClient: qc, epoch: 100, minDelayMs: 5, random: () => 0.5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(1));
    expect(srv.conns[0]!.headers.Accept).toBe('text/event-stream');
    expect(srv.conns[0]!.headers['Last-Event-ID']).toBeUndefined();
    srv.conns[0]!.send(hello(100), 1);
    srv.conns[0]!.send({ type: 'typing', topicId: 8, userId: 2 }, 2);
    await vi.waitFor(() => expect(typing).toEqual([8]));
    expect(conn.lastEventId).toBe('2');
    srv.conns[0]!.raw(': ping\nid: 5\n\n');           // nothing for us since 2, but the server is at 5
    await vi.waitFor(() => expect(conn.lastEventId).toBe('5'));

    srv.conns[0]!.end();
    await vi.waitFor(() => expect(srv.conns).toHaveLength(2));
    expect(srv.conns[1]!.headers['Last-Event-ID']).toBe('5');
    await vi.waitFor(() => expect(conn.state).toBe('open'));
    expect(states).toEqual(['connecting', 'open', 'reconnecting', 'open']);

    conn.stop();
    await vi.waitFor(() => expect(conn.state).toBe('idle'));
    expect(srv.conns[1]!.aborted).toBe(true);
    off();
    offState();
  });

  it('invalidates every query and notifies listeners on resync', async () => {
    const srv = fakeServer();
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const reasons: string[] = [];
    const off = onResync(r => reasons.push(r));
    startEvents({ fetch: srv.fetch, queryClient: qc, epoch: 100, minDelayMs: 5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(1));
    srv.conns[0]!.send(hello(100), 1);
    srv.conns[0]!.send({ type: 'resync', reason: 'overflow' }, 2);
    await vi.waitFor(() => expect(reasons).toEqual(['overflow']));
    expect(invalidate).toHaveBeenCalledTimes(1);
    off();
  });

  it('treats a changed epoch in hello as a server restart', async () => {
    const srv = fakeServer();
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const reasons: string[] = [];
    const off = onResync(r => reasons.push(r));
    startEvents({ fetch: srv.fetch, queryClient: qc, epoch: 100, minDelayMs: 5, random: () => 0.5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(1));
    srv.conns[0]!.send(hello(100), 1);          // same epoch as the session load: nothing to do
    srv.conns[0]!.end();
    await vi.waitFor(() => expect(srv.conns).toHaveLength(2));
    srv.conns[1]!.send(hello(200), 1);          // restarted server
    await vi.waitFor(() => expect(reasons).toEqual(['epoch']));
    expect(invalidate).toHaveBeenCalledTimes(1);
    off();
  });

  it('stops on 401 and reports it', async () => {
    const srv = fakeServer();
    srv.statuses.push(401);
    const onUnauthenticated = vi.fn();
    const conn = startEvents({ fetch: srv.fetch, onUnauthenticated, minDelayMs: 5 });
    await vi.waitFor(() => expect(onUnauthenticated).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(conn.state).toBe('idle'));
    expect(srv.fetch).toHaveBeenCalledTimes(1);
  });

  it('retries after HTTP errors and network failures with backoff', async () => {
    const srv = fakeServer();
    srv.statuses.push(502, 503);
    const conn = startEvents({ fetch: srv.fetch, minDelayMs: 5, random: () => 0.5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(1));
    expect(srv.fetch).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(conn.state).toBe('open'));
  });

  it('reconnects when the stream goes silent', async () => {
    const srv = fakeServer();
    startEvents({ fetch: srv.fetch, minDelayMs: 5, stallMs: 30, random: () => 0.5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(1));
    srv.conns[0]!.raw(': ping\n\n');
    await vi.waitFor(() => expect(srv.conns).toHaveLength(2), { timeout: 1000 });
    expect(srv.conns[0]!.aborted).toBe(true);
  });

  it('keeps one connection per tab', async () => {
    const srv = fakeServer();
    const a = startEvents({ fetch: srv.fetch, minDelayMs: 5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(1));
    const b = startEvents({ fetch: srv.fetch, minDelayMs: 5 });
    await vi.waitFor(() => expect(srv.conns).toHaveLength(2));
    await vi.waitFor(() => expect(a.state).toBe('idle'));
    expect(srv.conns[0]!.aborted).toBe(true);
    b.stop();
  });
});

/** A network change source the test fires by hand. */
function fakeNetwork() {
  const listeners = new Set<(c: NetworkChange) => void>();
  return {
    network: (cb: (c: NetworkChange) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    fire(c: NetworkChange) {
      for (const cb of [...listeners]) cb(c);
    },
    get listeners() {
      return listeners.size;
    },
  };
}

describe('event connection: network changes and the watchdog (fake timers)', () => {
  /** Starts a connection on fake timers and waits until the first stream is open and has said hello. */
  async function open() {
    vi.useFakeTimers();
    const srv = fakeServer();
    const net = fakeNetwork();
    const conn = startEvents({ fetch: srv.fetch, network: net.network, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(1);
    srv.conns[0]!.send(hello(1), 10);
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.state).toBe('open');
    return { srv, net, conn };
  }

  it('a NetPing timeout restarts a quiet stream at once; the collab socket coming back ends a backoff wait', async () => {
    vi.useFakeTimers();
    const srv = fakeServer();
    const link = new Set<(s: LinkSignal) => void>();
    const fire = (s: LinkSignal) => {
      for (const cb of [...link]) cb(s);
    };
    const conn = startEvents({
      fetch: srv.fetch, network: fakeNetwork().network, random: () => 0.5,
      link: cb => {
        link.add(cb);
        return () => link.delete(cb);
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    srv.conns[0]!.send(hello(1), 10);
    await vi.advanceTimersByTimeAsync(0);
    // A stream with traffic a moment ago is alive: a probe timeout alone does not restart it.
    fire('suspect');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(1);
    // Quiet for longer (the path died without a browser event): restarted at once, from Last-Event-ID.
    await vi.advanceTimersByTimeAsync(SSE_SUSPECT_SILENCE_MS + 1);
    fire('suspect');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(2);
    expect(srv.conns[0]!.aborted).toBe(true);
    expect(srv.conns[1]!.headers['Last-Event-ID']).toBe('10');

    // Core goes away: refused, then waiting in the backoff.
    srv.statuses.push(502, 502);
    srv.conns[1]!.end();
    await vi.advanceTimersByTimeAsync(1000);
    expect(srv.fetch).toHaveBeenCalledTimes(3);
    // The collab socket is back (core answers again): no need to wait out the backoff.
    fire('back');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.fetch).toHaveBeenCalledTimes(4);
    conn.stop();
    expect(link.size).toBe(0);
  });

  it('backs off to 8 s at most, like the collab socket', async () => {
    vi.useFakeTimers();
    const srv = fakeServer();
    for (let i = 0; i < 10; i++) srv.statuses.push(502);
    const conn = startEvents({ fetch: srv.fetch, network: fakeNetwork().network, link: () => () => {}, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000);   // the waits after attempts 1–4
    expect(srv.fetch).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(8000);                        // still 8 s, not 16
    expect(srv.fetch).toHaveBeenCalledTimes(6);
    conn.stop();
  });

  it('drops a stream that looks open and reconnects at once on online, with Last-Event-ID', async () => {
    const { srv, net, conn } = await open();
    net.fire('online');
    await vi.advanceTimersByTimeAsync(0);              // no backoff wait at all
    expect(srv.conns).toHaveLength(2);
    expect(srv.conns[0]!.aborted).toBe(true);
    expect(srv.conns[1]!.headers['Last-Event-ID']).toBe('10');
    conn.stop();
  });

  it('reconnects at once on a connection change, also in the middle of a backoff wait', async () => {
    const { srv, net, conn } = await open();
    srv.statuses.push(502, 502);
    srv.conns[0]!.end();                              // stream ends → 1 s → 502 → now waiting 2 s
    await vi.advanceTimersByTimeAsync(1000);
    expect(srv.fetch).toHaveBeenCalledTimes(2);
    net.fire('connection-change');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.fetch).toHaveBeenCalledTimes(3);       // at once (and 502 again)
    // The backoff restarts from the minimum after a network change: 1 s, not 4 s.
    await vi.advanceTimersByTimeAsync(999);
    expect(srv.fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(srv.conns).toHaveLength(2);
    expect(srv.conns[1]!.headers['Last-Event-ID']).toBe('10');
    conn.stop();
  });

  it('ignores resume while the stream had traffic in the last 30 s, reconnects after a longer silence', async () => {
    const { srv, net, conn } = await open();
    await vi.advanceTimersByTimeAsync(25_000);
    srv.conns[0]!.raw(': ping\nid: 11\n\n');
    await vi.advanceTimersByTimeAsync(SSE_RESUME_SILENCE_MS - 1000);
    net.fire('resume');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(1);                // a ping 29 s ago: the stream is alive

    // A suspended laptop: timers did not run, but the clock moved on.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    net.fire('resume');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(2);
    expect(srv.conns[0]!.aborted).toBe(true);
    expect(srv.conns[1]!.headers['Last-Event-ID']).toBe('11');
    conn.stop();
  });

  it('does not restart an attempt that has only just begun on resume', async () => {
    const { srv, net, conn } = await open();
    srv.conns[0]!.end();
    await vi.advanceTimersByTimeAsync(1000);          // the reconnect after 1 s backoff starts now
    expect(srv.conns).toHaveLength(2);
    net.fire('resume');
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(2);
    expect(srv.conns[1]!.aborted).toBe(false);
    conn.stop();
  });

  it('treats 40 s of silence as a dead stream; the 25 s pings keep it alive', async () => {
    const { srv, conn } = await open();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(25_000);
      srv.conns[0]!.raw(`: ping\nid: ${20 + i}\n\n`);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.conns).toHaveLength(1);                // 100 s, still the first stream
    await vi.advanceTimersByTimeAsync(SSE_STALL_MS - 1);
    expect(srv.conns[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(srv.conns[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);          // backoff, then the new stream
    expect(srv.conns).toHaveLength(2);
    expect(srv.conns[1]!.headers['Last-Event-ID']).toBe('23');
    conn.stop();
  });

  it('gives up on a request whose response never comes', async () => {
    vi.useFakeTimers();
    const hang = vi.fn((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    );
    const conn = startEvents({ fetch: hang as unknown as typeof fetch, network: fakeNetwork().network, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(SSE_STALL_MS);
    expect(hang).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(hang).toHaveBeenCalledTimes(2);
    conn.stop();
  });

  it('stops listening to network changes when stopped', async () => {
    const { net, conn } = await open();
    expect(net.listeners).toBe(1);
    conn.stop();
    expect(net.listeners).toBe(0);
  });
});

describe('backoffDelay', () => {
  it('doubles from the minimum up to the maximum, with ±20 % jitter', () => {
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 4, 5, 6].map(n => backoffDelay(n, 1000, 30_000, mid))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(backoffDelay(0, 1000, 30_000, () => 0)).toBe(800);
    expect(backoffDelay(0, 1000, 30_000, () => 1)).toBe(1200);
    expect(backoffDelay(100, 1000, 30_000, mid)).toBe(30_000);
  });
});
