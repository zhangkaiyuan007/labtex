// The Hono application (ARCH §0.2, §4): middleware, WP0's own routes, the module routes, then the SPA.
//
//   *          deps + session defaults; nosniff
//   *          request body limit: config.http.maxBodyBytes, counted while streaming (WP0.5, body-limit.ts)
//   /api/*     [devCors] → origin guard → CSRF guard → session cookie
//   /healthz   public health check (§4.4 #87)
//   /api/events SSE (§5.6)
//   /api/admin/net  connection-quality statistics (WP0.5, admin)
//   …          module routes, mounted by main.ts through `mount` (authRoutes, channelRoutes, …)
//   /api/*     anything unmatched: 404 in the §4.1 format
//   *          static files and the SPA fallback

import { Hono } from 'hono';
import type { Deps, SessionInfo } from '../contracts.ts';
import type { SseEventHub } from '../events/hub.ts';
import { bodyLimit } from './body-limit.ts';
import { errorResponse, jsonError } from './errors.ts';
import { netStatsRoutes } from '../netq/routes.ts';
import { mountHealth } from './health.ts';
import { csrfGuard, devCors, originGuard, sessionMiddleware } from './middleware.ts';
import { mountEvents } from './sse.ts';
import { mountStatic } from './static.ts';

export type AppEnv = { Variables: { session: SessionInfo | null; deps: Deps } };
export type App = Hono<AppEnv>;

export interface AppOptions {
  /** The SSE hub behind /api/events (the concrete class: the route needs connect()). */
  hub?: SseEventHub;
  /** Registers the module routes, after WP0's routes and before the 404 / SPA fallbacks. */
  mount?: (app: App) => void;
}

export function createApp(deps: Deps, opts: AppOptions = {}): App {
  const app: App = new Hono<AppEnv>();

  app.onError((err, c) => errorResponse(err, `${c.req.method} ${c.req.path}`));
  app.notFound(c => (c.req.path.startsWith('/api/') ? jsonError('not_found', '接口不存在') : c.text('Not Found', 404)));

  app.use('*', async (c, next) => {
    c.set('deps', deps);
    c.set('session', null);
    await next();
    try {
      c.res.headers.set('X-Content-Type-Options', 'nosniff');
    } catch {
      // Responses with immutable headers (Response.redirect) keep theirs.
    }
  });
  app.use('*', bodyLimit(deps.config.http.maxBodyBytes));
  app.use('/api/*', devCors(deps));
  app.use('/api/*', originGuard(deps));
  app.use('/api/*', csrfGuard());
  app.use('/api/*', sessionMiddleware(deps));

  mountHealth(app, deps);
  netStatsRoutes(app);
  if (opts.hub) mountEvents(app, opts.hub);
  opts.mount?.(app);

  app.all('/api/*', () => jsonError('not_found', '接口不存在'));
  mountStatic(app, deps.config.webDist);
  return app;
}
