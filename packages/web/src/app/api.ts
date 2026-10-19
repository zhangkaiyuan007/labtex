// Typed JSON client for every route of the Api table (ARCH §4.5, §4.6).
//
//   await api('POST /api/topics/:topicId/messages', { topicId: 3 }, { body: 'hi', clientNonce: crypto.randomUUID() });
//   const { channels } = await api('GET /api/channels', {});
//
// - Path parameters are filled and percent-encoded from `params` (`{}` for routes without any).
// - The body may be omitted only when the route's request type admits the empty object.
// - GET sends the request object as a query string; every other method sends it as JSON, or as
//   multipart when it is a FormData (uploads). An empty request body is not sent at all.
// - Every non-GET request carries the CSRF header `X-Labtex-Csrf: 1` (§4.1).
// - Failures always throw the shared HttpError: the server's §4.1 error body when there is one, otherwise
//   a code derived from the status; a network failure is `unavailable` with `details.network = true`.
// - A 401 also calls the handler installed with setUnauthenticatedHandler (the session gate uses it to
//   send the user back to /login when the session expired), except for the auth endpoints themselves.

import {
  CSRF_HEADER,
  ERROR_STATUS,
  HttpError,
  fillPath,
  isApiErrorBody,
  splitRoute,
  type Api,
  type ApiRoute,
  type ErrorCode,
  type PathParams,
} from '@labtex/shared';

/** The request body argument: optional when the route accepts `{}`, required otherwise. */
export type BodyArg<K extends ApiRoute> = {} extends Api[K]['req'] ? [body?: Api[K]['req']] : [body: Api[K]['req']];

export interface ApiOptions {
  signal?: AbortSignal;
}

let onUnauthenticated: ((route: ApiRoute) => void) | null = null;

/** Called on every 401 outside the auth endpoints. Returns a function that removes the handler. */
export function setUnauthenticatedHandler(fn: ((route: ApiRoute) => void) | null): () => void {
  onUnauthenticated = fn;
  return () => {
    if (onUnauthenticated === fn) onUnauthenticated = null;
  };
}

/** Routes whose 401 is an ordinary answer (wrong password, not logged in yet), not an expired session. */
const AUTH_ROUTES: ReadonlySet<string> = new Set<ApiRoute>(['POST /api/auth/login', 'GET /api/auth/me', 'POST /api/auth/register']);

export function api<K extends ApiRoute>(route: K, params: PathParams<K>, ...body: BodyArg<K>): Promise<Api[K]['res']> {
  return apiWith(route, params, {}, ...body);
}

/** api() with request options (an AbortSignal, e.g. TanStack Query's `signal`). */
export async function apiWith<K extends ApiRoute>(
  route: K,
  params: PathParams<K>,
  opts: ApiOptions,
  ...[body]: BodyArg<K>
): Promise<Api[K]['res']> {
  const { method } = splitRoute(route);
  let url = fillPath(route, params);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const init: RequestInit = { method, headers, credentials: 'same-origin', signal: opts.signal };

  if (method === 'GET') {
    const qs = toQueryString(body);
    if (qs) url += `?${qs}`;
  } else {
    headers[CSRF_HEADER] = '1';
    if (body instanceof FormData) {
      init.body = body;               // the browser sets the multipart boundary
    } else if (body !== undefined && body !== null && !isEmptyObject(body)) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new HttpError('unavailable', '无法连接到服务器，请检查网络', { network: true });
  }

  const payload = await readJson(res);
  if (res.ok) {
    // Every JSON route answers with an object; anything else (an HTML page from a misconfigured proxy or
    // the SPA fallback) must not be handed to the caller as if it were the typed response.
    if (typeof payload !== 'object' || payload === null) throw new HttpError('internal', '服务器返回了无法识别的响应');
    return payload as Api[K]['res'];
  }

  const err = isApiErrorBody(payload)
    ? new HttpError(payload.error.code, payload.error.message, payload.error.details)
    : new HttpError(codeForStatus(res.status), `请求失败（HTTP ${res.status}）`);
  if (res.status === 401 && !AUTH_ROUTES.has(route)) onUnauthenticated?.(route);
  throw err;
}

/**
 * Encodes a GET request object. Undefined and null are skipped, booleans become '1' / '0', arrays repeat
 * the key. The Api table only uses numbers, strings and the literal '1' for GET requests.
 */
export function toQueryString(req: unknown): string {
  if (req === undefined || req === null) return '';
  if (typeof req !== 'object') throw new TypeError('GET request must be an object');
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(req)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v === undefined || v === null) continue;
      qs.append(key, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    }
  }
  return qs.toString();
}

function isEmptyObject(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0;
}

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 204) return {};
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;   // e.g. an HTML error page from a proxy; the status decides
  }
}

/** Fallback when the response has no §4.1 body (proxy errors, crashes before the error middleware). */
export function codeForStatus(status: number): ErrorCode {
  if (status === 403) return 'forbidden';
  for (const [code, s] of Object.entries(ERROR_STATUS) as [ErrorCode, number][]) {
    if (s === status) return code;
  }
  if (status === 502 || status === 504) return 'unavailable';
  return 'internal';
}

export function isAbortError(e: unknown): boolean {
  return e instanceof DOMException ? e.name === 'AbortError' : (e as { name?: unknown } | null)?.name === 'AbortError';
}

/** True for errors worth retrying: network failures and 5xx, never 4xx (they will fail again). */
export function isTransientError(e: unknown): boolean {
  if (e instanceof HttpError) return e.status >= 500;
  return !isAbortError(e);
}
