// Pure logic of the app-shell Service Worker (WP0.5; latency-verify.md G11): which requests it answers,
// what it precaches, which caches it keeps. src/sw.ts is the worker that applies it; vite.config.ts computes
// the precache list from the Vite manifest with precacheFromManifest() and appends it to sw.js. No DOM or
// worker globals here, so the Vite config (Node) and the unit tests can import it.
//
// Must stay importable from the worker alone: the client side (app/sw/client.ts) shares only types with it,
// or the bundler would split a shared chunk out of sw.js and the worker would need module support.

/** What the worker does with a request. */
export type SwRoute =
  /** Not ours: API, WebSocket, health, git, the worker script, other origins, anything but GET. */
  | 'bypass'
  /** A page load: the cached app shell at once, the network copy only as a version check. */
  | 'navigate'
  /** A hashed build file: from the precache when it is there, else the network. */
  | 'asset';

/** Paths the worker never touches (the same set the core's SPA fallback refuses, plus the worker itself). */
const BYPASS_PATH = /^\/(?:api|collab|git|healthz)(?:\/|$)|^\/sw\.js$/;

/** The fields of a Request the routing looks at (plain strings: this module is also compiled for Node). */
export interface SwRequestInfo {
  method: string;
  url: string;
  /** Request.mode: 'navigate' for page loads. */
  mode: string;
}

export function classifyRequest(req: SwRequestInfo, origin: string): SwRoute {
  if (req.method !== 'GET') return 'bypass';
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return 'bypass';
  }
  if (url.origin !== origin || BYPASS_PATH.test(url.pathname)) return 'bypass';
  if (req.mode === 'navigate') return 'navigate';
  if (url.pathname.startsWith('/assets/')) return 'asset';
  return 'bypass';
}

/** The precache key of index.html: every navigation is answered with it (client-side routing). */
export const SHELL_URL = '/';

/** One entry of Vite's `.vite/manifest.json` (the fields used here). */
export interface ViteManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}
export type ViteManifest = Record<string, ViteManifestChunk>;

const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)$/i;
const CODE_FILE = /\.(?:m?js|css)$/i;

/**
 * The URLs to precache: the shell, then every JS and CSS file reachable from the HTML entry through static
 * and dynamic imports — the entry, each route's chunk, their CSS — plus every stylesheet of the build (a
 * dynamically imported .css file, like the deferred font stylesheet, is its own manifest entry that the
 * importer does not list). Not fonts and other assets: a page fetches only the font slices it renders, and
 * the HTTP cache keeps them (immutable). Sorted after the shell, so equal builds give equal lists.
 */
export function precacheFromManifest(manifest: ViteManifest, htmlEntry = 'index.html'): string[] {
  const entry = manifest[htmlEntry];
  if (!entry?.isEntry) throw new Error(`Vite manifest has no HTML entry "${htmlEntry}"`);
  const files = new Set<string>();
  const seen = new Set<string>();
  const visit = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    if (CODE_FILE.test(chunk.file) && !FONT_FILE.test(chunk.file)) files.add(chunk.file);
    for (const css of chunk.css ?? []) files.add(css);
    for (const k of chunk.imports ?? []) visit(k);
    for (const k of chunk.dynamicImports ?? []) visit(k);
  };
  visit(htmlEntry);
  for (const chunk of Object.values(manifest)) if (/\.css$/i.test(chunk.file)) files.add(chunk.file);
  return [SHELL_URL, ...[...files].sort().map(f => `/${f.replace(/^\/+/, '')}`)];
}

/** What vite.config.ts appends to sw.js as `self.__LT_SW_BUILD__ = …`. */
export interface SwBuild {
  /** Changes whenever any precached file or index.html changes. */
  version: string;
  precache: string[];
}

/** Name of a version's cache; the prefix tells our caches from others on the origin. */
export const SHELL_CACHE_PREFIX = 'lt-shell-';
export const shellCacheName = (version: string) => `${SHELL_CACHE_PREFIX}${version}`;

/**
 * The versions whose caches survive an activation, newest first: the new one and the one before it. Pages
 * still running the previous build keep loading their lazy chunks from its cache until they reload; anything
 * older is gone, and a chunk that fails to load then reloads the page once (vite:preloadError).
 */
export function retainedVersions(previous: readonly string[], current: string, keep = 2): string[] {
  return [current, ...previous.filter(v => v !== current)].slice(0, keep);
}

/** Our caches that are not retained. Caches of other names are left alone. */
export function cachesToDelete(cacheNames: readonly string[], retained: readonly string[]): string[] {
  const keep = new Set(retained.map(shellCacheName));
  return cacheNames.filter(n => n.startsWith(SHELL_CACHE_PREFIX) && !keep.has(n));
}

/**
 * How the install step fetches one precache URL. Only the shell ('/', index.html) bypasses the HTTP cache:
 * it is served no-cache and a stale copy must not be pinned. The content-hashed /assets/* never change under
 * their name, so they come from the HTTP cache when the page has just loaded them (a first visit downloaded
 * every chunk twice, 595 KB on the wire next to the editor chunk and the PDF) and are reusable from an
 * older version's cache after a deploy (precacheSource).
 */
export function precacheRequestMode(url: string): 'reload' | 'default' {
  return url === SHELL_URL ? 'reload' : 'default';
}

/** Whether a precache URL is content-hashed (immutable under its name). */
export function isHashedAsset(url: string): boolean {
  return url.startsWith('/assets/');
}

/**
 * Where the install step takes a URL from: a copy already in one of our older version caches (`cached`,
 * from caches.match restricted to them), else the network with precacheRequestMode. The shell always comes
 * from the network.
 */
export function precacheSource(url: string, cached: boolean): 'copy' | 'network' {
  return cached && isHashedAsset(url) ? 'copy' : 'network';
}

/** What fillPrecache needs of a Cache (the worker passes real ones; tests pass maps). */
export interface PrecacheTarget {
  match(url: string): Promise<Response | undefined>;
  put(url: string, res: Response): Promise<void>;
  /** Fetches `url` with this HTTP cache mode (same-origin credentials) and stores it. */
  add(url: string, mode: 'reload' | 'default'): Promise<void>;
}

/**
 * The install step: puts every precache URL into `target`. A hashed file one of the `older` shell caches
 * already holds is copied from there (a deploy that changed three chunks downloads three, not all of them);
 * everything else is fetched with precacheRequestMode ('/' past the HTTP cache, hashed files through it, so a
 * first visit reuses what the page just loaded). Rejects when a fetch fails (the install then fails as a whole).
 */
export async function fillPrecache(urls: readonly string[], target: Pick<PrecacheTarget, 'put' | 'add'>, older: readonly Pick<PrecacheTarget, 'match'>[]): Promise<void> {
  await Promise.all(urls.map(async url => {
    let old: Response | undefined;
    if (isHashedAsset(url)) {
      for (const c of older) if ((old = await c.match(url))) break;
    }
    if (precacheSource(url, old !== undefined) === 'copy') await target.put(url, old!);
    else await target.add(url, precacheRequestMode(url));
  }));
}

/** Messages between the worker and the pages. */
export type SwMessage = { type: 'update-available'; version: string };
