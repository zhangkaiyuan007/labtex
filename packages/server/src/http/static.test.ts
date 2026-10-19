// Precompressed static assets: scripts/precompress.mjs writes .br/.zst/.gz, static.ts serves the best one
// the client accepts with the right headers, and the cache policy (immutable assets, no-cache index.html)
// does not depend on the encoding.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startTestServer, type TestServer } from '../testing/server.ts';
import { createApp, type App } from './app.ts';
import { PRECOMPRESSED_EXTENSIONS } from './static.ts';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/precompress.mjs', import.meta.url));

const INDEX = `<!doctype html><html><head><title>labtex</title>${'<meta name="x" content="padding">'.repeat(20)}</head><body></body></html>`;
const APP_JS = `export function hello(n) { return 'hello world '.repeat(n); }\n`.repeat(200);
const STYLE = `.lt-row { display: flex; gap: 8px; color: var(--lt-text); }\n`.repeat(100);
const DIC = `3\nalpha/MS\nbeta\ngamma/S\n`;

let s: TestServer;
let dist: string;
let app: App;
let report: string;

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), 'labtex-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), INDEX);
  writeFileSync(join(dist, 'assets', 'app-abc123.js'), APP_JS);
  writeFileSync(join(dist, 'assets', 'app-abc123.js.map'), JSON.stringify({ mappings: 'A'.repeat(4000) }));
  writeFileSync(join(dist, 'assets', 'style-1.css'), STYLE);
  writeFileSync(join(dist, 'assets', 'tiny.js'), 'x()');
  writeFileSync(join(dist, 'assets', 'logo.png'), Buffer.alloc(2000, 7));
  report = execFileSync(process.execPath, [SCRIPT, dist], { encoding: 'utf8' });
  // Build files that stay in dist but are never served (written after precompress: its report is checked below).
  writeFileSync(join(dist, 'sw.js'), 'self.sw = 1;');
  writeFileSync(join(dist, 'sw.js.map'), JSON.stringify({ sources: ['src/sw.ts'], mappings: '' }));
  // A dictionary without variants (written after precompress, so the report above is unchanged).
  writeFileSync(join(dist, 'assets', 'index-x.dic'), DIC);
  mkdirSync(join(dist, '.vite'));
  writeFileSync(join(dist, '.vite', 'manifest.json'), JSON.stringify({ 'index.html': { file: 'assets/app-abc123.js' } }));
  s = await startTestServer();
  app = createApp({ ...s.deps, config: { ...s.deps.config, webDist: dist } });
});

afterAll(async () => {
  await s?.close();
  rmSync(dist, { recursive: true, force: true });
});

const get = (path: string, acceptEncoding?: string, method = 'GET') =>
  app.request(path, { method, headers: acceptEncoding === undefined ? {} : { 'Accept-Encoding': acceptEncoding } });

describe('scripts/precompress.mjs', () => {
  test('writes .br/.zst/.gz for the listed types only, decodable, with the source mtime', () => {
    expect(report).toMatch(/precompress: 3 files/);
    for (const f of ['index.html', 'assets/app-abc123.js', 'assets/style-1.css']) {
      const src = readFileSync(join(dist, f));
      expect(brotliDecompressSync(readFileSync(join(dist, `${f}.br`)))).toEqual(src);
      expect(zstdDecompressSync(readFileSync(join(dist, `${f}.zst`)))).toEqual(src);
      expect(gunzipSync(readFileSync(join(dist, `${f}.gz`)))).toEqual(src);
      // Same Last-Modified (second resolution) whichever encoding is served.
      expect(statSync(join(dist, `${f}.br`)).mtime.toUTCString()).toBe(statSync(join(dist, f)).mtime.toUTCString());
    }
    // Not compressible types, source maps, files too small to gain anything.
    for (const f of ['assets/logo.png', 'assets/app-abc123.js.map', 'assets/tiny.js']) {
      expect(existsSync(join(dist, `${f}.br`)), f).toBe(false);
    }
    // Idempotent: a second run rewrites the same variants and never compresses a variant.
    execFileSync(process.execPath, [SCRIPT, dist], { encoding: 'utf8' });
    expect(existsSync(join(dist, 'index.html.br.br'))).toBe(false);
  });
});

describe('serving the variants', () => {
  test('Accept-Encoding: br → the .br file, original type, immutable, Vary', async () => {
    const res = await get('/assets/app-abc123.js', 'gzip, deflate, br, zstd');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBe('br');
    expect(res.headers.get('Content-Type')).toMatch(/^text\/javascript/);
    expect(res.headers.get('Vary')).toBe('Accept-Encoding');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    const br = readFileSync(join(dist, 'assets/app-abc123.js.br'));
    expect(res.headers.get('Content-Length')).toBe(String(br.length));
    const body = Buffer.from(await res.arrayBuffer());
    expect(body).toEqual(br);
    expect(brotliDecompressSync(body).toString()).toBe(APP_JS);
  });

  test('br > zstd > gzip, by what the client accepts', async () => {
    expect((await get('/assets/style-1.css', 'zstd, gzip')).headers.get('Content-Encoding')).toBe('zstd');
    expect((await get('/assets/style-1.css', 'gzip')).headers.get('Content-Encoding')).toBe('gzip');
    const plain = await get('/assets/style-1.css');
    expect(plain.headers.get('Content-Encoding')).toBeNull();
    expect(plain.headers.get('Vary')).toBe('Accept-Encoding');   // still varies: a cache must not reuse it for br clients
    expect(await plain.text()).toBe(STYLE);
  });

  test('index.html stays no-cache in every encoding, also as the SPA fallback', async () => {
    for (const path of ['/', '/c/12', '/p/3/history', '/index.html']) {
      const res = await get(path, 'br, gzip');
      expect(res.status, path).toBe(200);
      expect(res.headers.get('Cache-Control'), path).toBe('no-cache');
      expect(res.headers.get('Content-Encoding'), path).toBe('br');
      expect(res.headers.get('Content-Type'), path).toMatch(/^text\/html/);
      expect(res.headers.get('Vary'), path).toBe('Accept-Encoding');
      expect(brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(INDEX);
    }
    const plain = await get('/c/12');
    expect([plain.headers.get('Cache-Control'), plain.headers.get('Content-Encoding'), await plain.text()]).toEqual(['no-cache', null, INDEX]);
  });

  test('HEAD, files without variants, missing assets', async () => {
    const head = await get('/assets/app-abc123.js', 'br', 'HEAD');
    expect([head.status, head.headers.get('Content-Encoding'), head.headers.get('Content-Length')])
      .toEqual([200, 'br', String(statSync(join(dist, 'assets/app-abc123.js.br')).size)]);
    const tiny = await get('/assets/tiny.js', 'br');
    expect([tiny.headers.get('Content-Encoding'), await tiny.text()]).toEqual([null, 'x()']);
    const png = await get('/assets/logo.png', 'br');
    expect([png.status, png.headers.get('Content-Encoding'), png.headers.get('Vary')]).toEqual([200, null, null]);
    expect((await get('/assets/missing.js', 'br')).status).toBe(404);
  });
});

describe('the types core varies on are the types precompress.mjs compresses', () => {
  test('the two extension sets are equal', async () => {
    const { EXTENSIONS } = await import(new URL('../../../../scripts/precompress.mjs', import.meta.url).href) as { EXTENSIONS: Set<string> };
    expect([...PRECOMPRESSED_EXTENSIONS].sort()).toEqual([...EXTENSIONS].sort());
  });

  test('a dictionary sent without Accept-Encoding still varies on it, as text/plain', async () => {
    const res = await get('/assets/index-x.dic');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBeNull();
    expect(res.headers.get('Vary')).toBe('Accept-Encoding');
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe(DIC);
  });
});

describe('build files that are not served (D10)', () => {
  test('source maps and the Vite manifest are 404 in every encoding, never the SPA page', async () => {
    for (const path of ['/assets/app-abc123.js.map', '/sw.js.map', '/.vite/manifest.json', '/.vite/', '/.vite', '/assets/APP-ABC123.JS.MAP']) {
      for (const enc of [undefined, 'br, gzip']) {
        const res = await get(path, enc);
        expect([path, enc, res.status]).toEqual([path, enc, 404]);
        const body = await res.text();
        expect(body).not.toContain('mappings');
        expect(body).not.toContain('<title>labtex</title>');
      }
    }
    // A percent-encoded name does not get around it: serveStatic never opens a path with '%' in it.
    for (const path of ['/assets/app-abc123.js%2Emap', '/sw.js%2emap', '/%2Evite/manifest.json']) {
      const body = await (await get(path)).text();
      expect(body, path).not.toContain('mappings');
      expect(body, path).not.toContain('assets/app-abc123.js"');
    }
    // The files stay in dist for the build, and the scripts they describe are still served.
    expect(existsSync(join(dist, 'assets', 'app-abc123.js.map'))).toBe(true);
    const sw = await get('/sw.js');
    expect([sw.status, sw.headers.get('Cache-Control'), await sw.text()]).toEqual([200, 'no-cache', 'self.sw = 1;']);
    const js = await get('/assets/app-abc123.js', 'br');
    expect([js.status, js.headers.get('Content-Encoding')]).toEqual([200, 'br']);
    await js.arrayBuffer();
  });
});
