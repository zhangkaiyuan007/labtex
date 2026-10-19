// The app-shell Service Worker (WP0.5; latency-verify.md G11), hand-written, built by vite.config.ts as
// /sw.js — a separate entry with a fixed name, served by core with `Cache-Control: no-cache`. vite.config.ts
// appends `self.__LT_SW_BUILD__ = { version, precache }` to the built file, derived from the Vite manifest
// (app/sw/routing.ts precacheFromManifest), so every deploy changes sw.js and the browser installs the new one.
//
// - install: precache the shell (index.html as '/'), the entry, every route chunk and the CSS of this
//   build into `lt-shell-<version>` (fonts are left to the HTTP cache), then take over at once. Hashed files
//   an older version's cache holds are copied from it, the others fetched through the HTTP cache (only '/'
//   skips it): app/sw/routing.ts fillPrecache.
// - activate: keep this version's cache and the previous one — open pages of the previous build still load
//   their lazy chunks from it until they reload — delete older ones, claim the pages, and tell them
//   'update-available' when there was a previous version (app/sw/client.ts shows "新版本可用 · 刷新").
// - fetch: page loads get the cached shell at once (stale-while-revalidate: the network copy is fetched in
//   the background, and if it differs, registration.update() looks for the new build); /assets/* comes from
//   the precache when it is there. Never touched: /api/*, /collab, /healthz, /git, other origins, non-GET
//   (app/sw/routing.ts classifyRequest).
//
// The worker globals are not in the web project's DOM lib, so the few it uses are declared below.

import {
  cachesToDelete, classifyRequest, fillPrecache, retainedVersions, SHELL_CACHE_PREFIX, SHELL_URL, shellCacheName, type SwBuild, type SwMessage,
} from './app/sw/routing.ts';

interface ExtendableEvent extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface FetchEvent extends ExtendableEvent {
  readonly request: Request;
  respondWith(r: Response | Promise<Response>): void;
}
interface WindowClient {
  postMessage(message: SwMessage): void;
}
interface ServiceWorkerScope {
  readonly location: Location;
  readonly registration: ServiceWorkerRegistration;
  readonly clients: { claim(): Promise<void>; matchAll(o: { type: 'window'; includeUncontrolled?: boolean }): Promise<WindowClient[]> };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', cb: (e: ExtendableEvent) => void): void;
  addEventListener(type: 'fetch', cb: (e: FetchEvent) => void): void;
  /** Appended to sw.js by vite.config.ts; absent when the file was not built by it. */
  __LT_SW_BUILD__?: SwBuild;
}

const sw = self as unknown as ServiceWorkerScope;

/** Our bookkeeping: which versions were activated, newest first. */
const META_CACHE = 'lt-meta';
const VERSIONS_KEY = '/__lt/sw-versions';

function build(): SwBuild {
  const b = sw.__LT_SW_BUILD__;
  if (!b) throw new Error('sw.js was not built by vite.config.ts (no __LT_SW_BUILD__)');
  return b;
}

async function readVersions(): Promise<string[]> {
  const res = await (await caches.open(META_CACHE)).match(VERSIONS_KEY);
  if (!res) return [];
  try {
    const v: unknown = await res.json();
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function writeVersions(versions: string[]): Promise<void> {
  await (await caches.open(META_CACHE)).put(VERSIONS_KEY, new Response(JSON.stringify(versions), { headers: { 'Content-Type': 'application/json' } }));
}

sw.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const { version, precache } = build();
      const name = shellCacheName(version);
      const cache = await caches.open(name);
      // Hashed files an older shell cache holds are copied; the rest is fetched, only '/' past the HTTP cache
      // (it is no-cache anyway, and a stale copy must not be pinned). A failed fetch fails the install, and the
      // half-filled cache goes with it.
      const older = await Promise.all((await caches.keys()).filter(n => n.startsWith(SHELL_CACHE_PREFIX) && n !== name).map(n => caches.open(n)));
      try {
        await fillPrecache(precache, {
          put: (url, res) => cache.put(url, res),
          add: (url, mode) => cache.add(new Request(url, { cache: mode, credentials: 'same-origin' })),
        }, older);
      } catch (err) {
        await caches.delete(name);
        throw err;
      }
      await sw.skipWaiting();
    })(),
  );
});

sw.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const { version } = build();
      const previous = await readVersions();
      const retained = retainedVersions(previous, version);
      await writeVersions(retained);
      await Promise.all(cachesToDelete(await caches.keys(), retained).map(name => caches.delete(name)));
      await sw.clients.claim();
      // Pages open now were loaded from the previous build (or before there was a worker at all).
      if (previous.length > 0 && previous[0] !== version) {
        for (const client of await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
          client.postMessage({ type: 'update-available', version });
        }
      }
    })(),
  );
});

sw.addEventListener('fetch', event => {
  const { request } = event;
  const route = classifyRequest(request, sw.location.origin);
  if (route === 'navigate') event.respondWith(navigate(event));
  else if (route === 'asset') event.respondWith(asset(request));
  // 'bypass': no respondWith, the browser handles it as if there were no worker.
});

/** A page load: the cached shell now; the network copy decides whether a new build exists. */
async function navigate(event: FetchEvent): Promise<Response> {
  const cache = await caches.open(shellCacheName(build().version));
  const cached = await cache.match(SHELL_URL);
  const network = fetch(event.request);
  if (!cached) return network;
  event.waitUntil(
    (async () => {
      try {
        const fresh = await network;
        if (!fresh.ok || !(fresh.headers.get('Content-Type') ?? '').includes('text/html')) return;
        if ((await fresh.text()) !== (await cached.clone().text())) await sw.registration.update();
      } catch {
        // offline: the cached shell is all there is
      }
    })(),
  );
  return cached;
}

/** A build file: from any retained version's cache (a page of the previous build may ask), else the network. */
async function asset(request: Request): Promise<Response> {
  return (await caches.match(request, { ignoreSearch: true })) ?? fetch(request);
}
