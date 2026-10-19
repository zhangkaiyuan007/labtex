// GET /api/admin/net (WP0.5, admin only): per-user RTT p50/p95 and download p50 over a window of the
// connection-quality samples (default 24 h, at most 7 days; API_SCHEMAS bounds the query).
// Registered by the WP0 http layer (createApp), next to /healthz.

import { NET_STATS_DEFAULT_WINDOW_MS } from '@labtex/shared';
import type { App } from '../http/app.ts';
import { route } from '../http/route.ts';

export function netStatsRoutes(app: App, now: () => number = Date.now): void {
  route(app, 'GET /api/admin/net', { perm: { admin: true } },
    ({ body, deps }) => deps.netStats.stats(body.windowMs ?? NET_STATS_DEFAULT_WINDOW_MS, now()));
}
