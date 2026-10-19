// GET /api/events (ARCH §4.4 #85, §5.6): the SSE stream of one signed-in session. The frames, replay,
// redaction and backpressure all live in events/hub.ts; this is only the HTTP shell. EventSource cannot
// set headers on its first request, so a `lastEventId` query parameter is accepted as well.
//
// The hub connection lives exactly as long as the HTTP request: it is closed when the client goes away
// (the request's abort signal), and HEAD — which Hono routes to this GET handler — never opens one,
// because a HEAD response has no body for the hub to write into and would never be cancelled.

import type { SseEventHub } from '../events/hub.ts';
import type { App } from './app.ts';
import { jsonError } from './errors.ts';

const STREAM_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Accel-Buffering': 'no',
} as const;

export function mountEvents(app: App, hub: SseEventHub): void {
  app.get('/api/events', c => {
    const session = c.get('session');
    if (!session) return jsonError('unauthenticated', '请先登录');
    if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers: STREAM_HEADERS });

    const conn = hub.connect({
      sessionId: session.sessionId,
      userId: session.userId,
      lastEventId: c.req.header('Last-Event-ID') ?? c.req.query('lastEventId') ?? null,
    });
    // Stream cancellation covers a client that closes the socket while we write; the abort signal also
    // covers one that leaves while nothing is being written (no event, before the next ping).
    const signal = c.req.raw.signal;
    if (signal.aborted) conn.close('client');
    else signal.addEventListener('abort', () => conn.close('client'), { once: true });
    return new Response(conn.stream, { status: 200, headers: STREAM_HEADERS });
  });
}
