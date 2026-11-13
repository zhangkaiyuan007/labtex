// The built SPA (ARCH §8.9): packages/web/dist served by core.
//   /assets/*  — Vite's content-hashed files: cached forever (immutable); a missing one is a plain 404
//   other files that exist in dist (favicon, fonts copied from public/): revalidated on every use
//   everything else that is a GET and not an API path: index.html (client-side routing), never cached
//   *.map and /.vite/* — never served (404, not the SPA page): source maps and Vite's manifest stay in dist for
//               the build (the Service Worker plugin and bundle-budget.ts read them from disk) but would hand
//               the browser the app's sources and its chunk map (decision D10)
// Registered last, after /api/*, /healthz and the module routes.
//
// WP0.5: precompressed variants. `npm run build:web` runs scripts/precompress.mjs, which writes .br / .zst /
// .gz next to every js/mjs/css/svg/json/html/wasm file and the spelling dictionary's .dic/.aff; serveStatic's
// `precompressed` option sends the best one the client accepts (br > zstd > gzip) with Content-Encoding and
// `Vary: Accept-Encoding`. Responses of those types get the Vary header even when they go out uncompressed,
// so a shared cache never hands the identity bytes to everyone. The cache policy above does not change with
// the encoding. The dictionary files go out as text/plain (serveStatic does not know the types and would say
// application/octet-stream), so a proxy that compresses by type also handles them if the variants are missing.

import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { App } from './app.ts';
import { log } from '../log.ts';

/** Paths the SPA fallback must never answer: they belong to the API, the WebSocket, git and MCP. */
const NOT_SPA = /^\/(?:api|collab|git|mcp|healthz|\.well-known)(?:\/|$)/;

/**
 * Build files that are not for the browser: source maps (every path, /sw.js.map too) and Vite's .vite/
 * directory. A percent-encoded path never reaches a file (serveStatic refuses any '%'), so the raw path is enough.
 */
const NOT_SERVED = /\.map$|^\/\.vite(?:\/|$)/i;

/** The types scripts/precompress.mjs writes variants for (equal to its EXTENSIONS; static.test.ts checks). */
export const PRECOMPRESSED_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.html', '.wasm', '.dic', '.aff']);

/** Hunspell's dictionary files: plain text, a type serveStatic does not know. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['.dic', '.aff']);

export function mountStatic(app: App, webDist: string | null): void {
  const index = webDist === null ? null : join(webDist, 'index.html');
  if (webDist === null || index === null || !existsSync(index)) {
    if (webDist !== null) log.warn('web UI not built; serving the API only', { webDist });
    app.get('*', c => (NOT_SPA.test(c.req.path) ? c.notFound() : c.text('labtex: the web UI is not built (npm run build:web)', 404)));
    return;
  }

  // @hono/node-server's serveStatic calls onFound after building the response, so cache headers are set on
  // the returned Response instead.
  const noop = async () => {};
  const fromDist = serveStatic({ root: webDist, precompressed: true });
  const spa = serveStatic({ path: index, precompressed: true });
  const finish = (res: Response | void, cache: string, servedPath: string): Response | undefined => {
    if (!res) return undefined;
    res.headers.set('Cache-Control', cache);
    const ext = extname(servedPath).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) res.headers.set('Content-Type', 'text/plain; charset=utf-8');
    const vary = res.headers.get('Vary');
    if (PRECOMPRESSED_EXTENSIONS.has(ext) && !/\baccept-encoding\b/i.test(vary ?? '')) {
      res.headers.append('Vary', 'Accept-Encoding');
    }
    return res;
  };

  app.get('*', async (c, next) => {
    const path = c.req.path;
    if (NOT_SPA.test(path)) return next();
    if (NOT_SERVED.test(path)) return c.notFound();
    if (path.startsWith('/assets/')) {
      return finish(await fromDist(c, noop), 'public, max-age=31536000, immutable', path) ?? c.notFound();
    }
    const file = path === '/' ? undefined : finish(await fromDist(c, noop), 'no-cache', path);
    return file ?? finish(await spa(c, noop), 'no-cache', index) ?? next();
  });
}
