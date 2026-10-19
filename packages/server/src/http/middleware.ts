// Request guards for /api/* (ARCH §4.1, §4.2, §8.9):
//   origin   — a request that carries an Origin header must come from config.publicUrl's origin or one
//              of config.devOrigins (403 otherwise). The same check guards the /collab upgrade (§4.2).
//   csrf     — every non-GET/HEAD request needs `X-Labtex-Csrf: 1`. No CORS is offered to other sites,
//              so a cross-site form or fetch cannot add it; cookies are SameSite=Lax on top.
//   session  — resolves the labtex_sid cookie into c.var.session (null when absent or invalid), and
//              re-issues the cookie when the lookup slid the session's expiry forward.
//   devCors  — only when devOrigins is non-empty: lets the Vite dev server's origin call core directly
//              (the fallback §8.9 describes in case the Vite proxy buffers SSE).

import { CSRF_HEADER, SESSION_COOKIE } from '@labtex/shared';
import type { MiddlewareHandler } from 'hono';
import type { BootConfig, Deps } from '../contracts.ts';
import type { AppEnv } from './app.ts';
import { jsonError } from './errors.ts';
import { sessionCookie, sessionFromCookieHeader } from './session.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether a browser Origin may talk to this server. A missing Origin (same-origin GET, non-browser) passes. */
export function originAllowed(config: BootConfig, origin: string | null | undefined): boolean {
  if (origin === null || origin === undefined || origin === '') return true;
  if (origin === new URL(config.publicUrl).origin) return true;
  return config.devOrigins.includes(origin);
}

export function originGuard(deps: Pick<Deps, 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!originAllowed(deps.config, c.req.header('Origin'))) return jsonError('forbidden', '请求来源不被允许');
    await next();
  };
}

export function csrfGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && c.req.header(CSRF_HEADER) !== '1') {
      return jsonError('forbidden', `缺少 ${CSRF_HEADER} 请求头`);
    }
    await next();
  };
}

export function sessionMiddleware(deps: Pick<Deps, 'sessions' | 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const found = sessionFromCookieHeader(deps.sessions, c.req.header('Cookie'));
    c.set('session', found?.info ?? null);
    await next();
    // Sliding expiry (§4.2): the browser's Max-Age restarts whenever the server's expiry moved. Not when
    // the handler set the cookie itself (login, logout).
    if (!found?.renewed) return;
    try {
      if (c.res.headers.getSetCookie().some(v => v.startsWith(`${SESSION_COOKIE}=`))) return;
      c.res.headers.append('Set-Cookie', sessionCookie(found.token, deps.config.cookieSecure));
    } catch {
      // Responses with immutable headers (Response.redirect) keep theirs; the next request renews again.
    }
  };
}

export function devCors(deps: Pick<Deps, 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const origin = c.req.header('Origin');
    if (!origin || !deps.config.devOrigins.includes(origin)) {
      await next();
      return;
    }
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
    };
    if (c.req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
          'Access-Control-Allow-Headers': `Content-Type, ${CSRF_HEADER}, Last-Event-ID, Range`,
          'Access-Control-Max-Age': '600',
        },
      });
    }
    await next();
    for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v);
  };
}
