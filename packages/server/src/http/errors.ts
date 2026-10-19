// Error → HTTP response, in the one format of ARCH §4.1:
//   { "error": { "code": ErrorCode, "message": string, "details"?: unknown } }
//
// - HttpError: its own code and status. A `rate_limited` error whose details carry `retryAfterMs` also
//   gets a Retry-After header (seconds, rounded up) — the convention for every rate limiter.
// - ZodError (a handler that parsed something itself): 422 `invalid` with the issues as details.
// - Anything else is a bug: 500 `internal` with a generic message; the error goes to the log, not the client.

import { ERROR_STATUS, HttpError, NotImplementedError } from '@labtex/shared';
import type { ApiErrorBody, ErrorCode } from '@labtex/shared';
import { z } from 'zod';
import { log } from '../log.ts';

export function errorBody(code: ErrorCode, message: string, details?: unknown): ApiErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

export function jsonError(code: ErrorCode, message: string, details?: unknown, headers?: Record<string, string>): Response {
  return Response.json(errorBody(code, message, details), {
    status: ERROR_STATUS[code],
    headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

/** Maps any thrown value to the §4.1 response. `where` (method + path) only goes to the log. */
export function errorResponse(err: unknown, where?: string): Response {
  if (err instanceof HttpError) {
    const headers: Record<string, string> = {};
    const retryAfterMs = (err.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
    if (err.code === 'rate_limited' && typeof retryAfterMs === 'number' && retryAfterMs > 0) {
      headers['Retry-After'] = String(Math.ceil(retryAfterMs / 1000));
    }
    if (err.status >= 500) log.error('request failed', { where, err });
    return jsonError(err.code, err.message, err.details, headers);
  }
  if (err instanceof z.ZodError) {
    return jsonError('invalid', '请求参数不合法', err.issues);
  }
  if (err instanceof NotImplementedError) {
    log.error('not implemented', { where, err });
    return jsonError('internal', '这个功能还没有实现');
  }
  log.error('unhandled error', { where, err });
  return jsonError('internal', '服务器内部错误');
}
