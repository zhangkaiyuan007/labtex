// Request body limits (REQUIREMENTS 部署目标补充 "单个请求体上限可配置"; WP0.5).
//
// createApp installs bodyLimit(config.http.maxBodyBytes) on every path, so no handler — route() or a raw
// Hono handler (zip import, git, uploads) — can be made to read more than that. The limit is enforced twice:
//   - a Content-Length over the limit is refused with 413 before anything is read;
//   - otherwise the body is replaced by a stream that counts bytes as they arrive and errors with the 413
//     HttpError as soon as the count passes the limit. Chunked uploads (no Content-Length) are therefore cut
//     off without buffering; whoever was reading (route(), c.req.formData(), c.req.arrayBuffer(), …) gets the
//     error, and if a handler swallowed it, the response is replaced by the 413 anyway.
//
// Keep-alive. @hono/node-server drains an unread body after the response (≤ 64 MiB within 500 ms, then it
// closes the socket) — but only if nobody has started reading it: once `c.req.raw.body` has been touched, the
// socket is being pulled into a web stream that then stalls, the drain cannot finish, and the socket is
// force-closed 500 ms later under whatever request the client (or Caddy's upstream pool) has sent on it in
// the meantime. So the wrapper
//   - never touches the original body until a handler reads the replacement (a 401, a 403 from the CSRF
//     guard or a Content-Length rejected here leave it to node-server's own drain), and
//   - once it has started reading, finishes the job itself whenever the body is abandoned half-way (over the
//     limit, cancelled by route()'s own cap, or simply left unread by the handler): it discards the rest in
//     the background, up to DISCARD_MAX_BYTES, so a client that sends its whole body keeps its connection.
//
// A route can tighten the limit by adding its own bodyLimit(n) (or, in route(), through the per-route caps),
// never loosen it: the global wrapper is already in place.

import { HttpError } from '@labtex/shared';
import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from './app.ts';
import { errorResponse } from './errors.ts';

const KIB = 1024;
const MIB = 1024 * 1024;
/** What is discarded of an abandoned body before giving up (node-server then closes the socket). */
const DISCARD_MAX_BYTES = 64 * MIB;

/** 104857600 → '100 MB', 1572864 → '1.5 MB', 65536 → '64 KB' (binary units, written MB/KB as elsewhere in the UI). */
export function formatByteLimit(bytes: number): string {
  if (bytes >= MIB) {
    const mb = bytes / MIB;
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  return `${Math.ceil(bytes / KIB)} KB`;
}

/** The 413 for a body over `maxBytes`; `details.maxBytes` lets the client explain it (e.g. zip import). */
export function bodyTooLarge(maxBytes: number, message = `请求体超过 ${formatByteLimit(maxBytes)} 的上限`): HttpError {
  return new HttpError('too_large', message, { maxBytes });
}

/** A request whose body cannot exceed `limit` bytes (see the header). */
export function bodyLimit(limit: number | ((c: Context<AppEnv>) => number)): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    const raw = c.req.raw;
    // HTTP/1.1 (all core speaks): a request without Content-Length and Transfer-Encoding has no body.
    const length = raw.headers.get('Content-Length');
    if (length === null && !raw.headers.has('Transfer-Encoding')) return next();

    const max = typeof limit === 'function' ? limit(c) : limit;
    if (Number(length) > max) throw bodyTooLarge(max);

    const counted = countingStream(() => raw.body, max);
    c.req.raw = new Request(raw.url, {
      method,
      headers: raw.headers,
      body: counted.stream,
      duplex: 'half',
      signal: raw.signal,
    });
    try {
      await next();
    } finally {
      // A handler that read part of the body and let go of it (no reader left) is done with it.
      if (!counted.stream.locked) counted.abandon();
    }
    // The error reached the handler as a stream error; a handler that caught it (e.g. answering 422 for an
    // "unreadable" multipart body) does not get to hide the real cause.
    if (counted.exceeded() && c.res.status !== 413) c.res = errorResponse(bodyTooLarge(max));
  };
}

interface CountingStream {
  stream: ReadableStream<Uint8Array>;
  exceeded(): boolean;
  /** Nobody will read further: discard the rest of the source (if it was opened and is not finished). */
  abandon(): void;
}

/**
 * A stream over `source()` that errors with the 413 once more than `max` bytes went through. `source` is
 * called on the first read only, and highWaterMark 0 keeps the stream from reading ahead on its own.
 */
function countingStream(source: () => ReadableStream<Uint8Array> | null, max: number): CountingStream {
  type Reader = ReadableStreamDefaultReader<Uint8Array>;
  let reader: Reader | null | undefined;              // undefined = not opened yet; null = there is no body
  let seen = 0;
  let over = false;
  let finished = false;                                // the source ended, failed, or is being discarded
  const abandon = () => {
    if (!reader || finished) return;
    finished = true;
    void discard(reader);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (reader === undefined) reader = source()?.getReader() ?? null;
      if (reader === null) {
        controller.close();
        return;
      }
      let chunk: Awaited<ReturnType<Reader['read']>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        finished = true;
        controller.error(err);                          // the client went away mid-upload
        return;
      }
      if (chunk.done) {
        finished = true;
        controller.close();
        return;
      }
      seen += chunk.value.byteLength;
      if (seen > max) {
        over = true;
        controller.error(bodyTooLarge(max));
        abandon();
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel() {
      // Not reader.cancel(): that would not stop node-server's socket stream; draining it keeps the connection.
      abandon();
    },
  }, { highWaterMark: 0 });
  return { stream, exceeded: () => over, abandon };
}

/** Reads and drops the rest of a body, at most DISCARD_MAX_BYTES; errors (the socket closed) end it quietly. */
async function discard(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let dropped = 0;
  try {
    while (dropped <= DISCARD_MAX_BYTES) {
      const r = await reader.read();
      if (r.done) return;
      dropped += r.value.byteLength;
    }
  } catch {
    // The connection is gone; nothing left to drain.
  }
}
