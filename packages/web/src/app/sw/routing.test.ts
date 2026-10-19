import { describe, expect, it } from 'vitest';
import {
  fillPrecache,
  isHashedAsset,
  precacheRequestMode,
  precacheSource,
  cachesToDelete,
  classifyRequest,
  precacheFromManifest,
  retainedVersions,
  SHELL_URL,
  shellCacheName,
  type ViteManifest,
} from './routing.ts';

const ORIGIN = 'https://lab.example.cn';
const get = (path: string, mode = 'cors') => ({ method: 'GET', url: `${ORIGIN}${path}`, mode });

describe('classifyRequest', () => {
  it('answers page loads anywhere in the SPA with the shell', () => {
    for (const p of ['/', '/c/12-acl/t/5', '/p/3?thread=2', '/admin/users', '/login?next=%2Fp%2F1']) {
      expect(classifyRequest(get(p, 'navigate'), ORIGIN), p).toBe('navigate');
    }
  });

  it('serves hashed build files from the precache', () => {
    expect(classifyRequest(get('/assets/index-D_z2Z7FM.js'), ORIGIN)).toBe('asset');
    expect(classifyRequest(get('/assets/noto-sans-sc-45-400-normal-x.woff2'), ORIGIN)).toBe('asset');
  });

  it('never touches the API, the WebSocket, health, git, the worker script or non-GET', () => {
    for (const p of ['/api/events', '/api/projects/1/builds/x/output.pdf', '/collab', '/healthz', '/git/1.git/info/refs', '/sw.js']) {
      expect(classifyRequest(get(p), ORIGIN), p).toBe('bypass');
      // Opening a PDF in a new tab is a navigation, but still the API's business.
      expect(classifyRequest(get(p, 'navigate'), ORIGIN), `${p} (navigate)`).toBe('bypass');
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      expect(classifyRequest({ method, url: `${ORIGIN}/assets/a.js`, mode: 'cors' }, ORIGIN)).toBe('bypass');
    }
    // Paths that merely start with the same letters are SPA routes.
    expect(classifyRequest(get('/apidocs', 'navigate'), ORIGIN)).toBe('navigate');
    expect(classifyRequest(get('/collaborators', 'navigate'), ORIGIN)).toBe('navigate');
  });

  it('leaves other origins and other same-origin files to the network', () => {
    expect(classifyRequest({ method: 'GET', url: 'https://cdn.example.com/assets/a.js', mode: 'cors' }, ORIGIN)).toBe('bypass');
    expect(classifyRequest({ method: 'GET', url: 'https://cdn.example.com/', mode: 'navigate' }, ORIGIN)).toBe('bypass');
    expect(classifyRequest(get('/favicon.ico', 'no-cors'), ORIGIN)).toBe('bypass');
    expect(classifyRequest({ method: 'GET', url: 'not a url', mode: 'cors' }, ORIGIN)).toBe('bypass');
  });
});

describe('precacheFromManifest', () => {
  // The shape of a real `vite build` manifest of this app (trimmed).
  const manifest: ViteManifest = {
    'index.html': {
      file: 'assets/index-AAA.js',
      src: 'index.html',
      isEntry: true,
      imports: ['_stubs-BBB.js'],
      // A dynamically imported stylesheet is not listed here; it only has its own entry below.
      dynamicImports: ['src/features/auth/index.ts', 'src/features/pdf/index.ts'],
      css: ['assets/index-CCC.css'],
      assets: ['assets/inter-latin-opsz-normal-DDD.woff2'],
    },
    '_stubs-BBB.js': { file: 'assets/stubs-BBB.js', css: ['assets/stubs-EEE.css'] },
    'src/features/auth/index.ts': { file: 'assets/auth-FFF.js', isDynamicEntry: true, imports: ['_stubs-BBB.js', 'index.html'] },
    'src/features/pdf/index.ts': {
      file: 'assets/pdf-GGG.js',
      isDynamicEntry: true,
      imports: ['index.html'],
      assets: ['assets/pdf.worker.min-HHH.mjs'],
    },
    'src/app/styles/fonts-cjk.css': { file: 'assets/fonts-cjk-III.css', src: 'src/app/styles/fonts-cjk.css' },
    'node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-45-400-normal.woff2': { file: 'assets/noto-sans-sc-45-400-normal-JJJ.woff2', src: 'x' },
    'src/sw.ts': { file: 'sw.js', isEntry: true, src: 'src/sw.ts' },
  };

  it('lists the shell, the entry, route chunks and CSS, not fonts, workers or the service worker', () => {
    expect(precacheFromManifest(manifest)).toEqual([
      SHELL_URL,
      '/assets/auth-FFF.js',
      '/assets/fonts-cjk-III.css',
      '/assets/index-AAA.js',
      '/assets/index-CCC.css',
      '/assets/pdf-GGG.js',
      '/assets/stubs-BBB.js',
      '/assets/stubs-EEE.css',
    ]);
  });

  it('is deterministic and survives import cycles', () => {
    expect(precacheFromManifest(manifest)).toEqual(precacheFromManifest(structuredClone(manifest)));
  });

  it('fails loudly without the HTML entry', () => {
    expect(() => precacheFromManifest({ 'src/sw.ts': { file: 'sw.js', isEntry: true } })).toThrow(/HTML entry/);
  });
});

describe('cache retention', () => {
  it('keeps the new version and the one before it', () => {
    expect(retainedVersions([], 'v1')).toEqual(['v1']);
    expect(retainedVersions(['v1'], 'v2')).toEqual(['v2', 'v1']);
    expect(retainedVersions(['v2', 'v1'], 'v3')).toEqual(['v3', 'v2']);
    expect(retainedVersions(['v2', 'v1'], 'v2')).toEqual(['v2', 'v1']);   // re-activation of the same build
  });

  it('deletes only our caches that are not retained', () => {
    const names = [shellCacheName('v1'), shellCacheName('v2'), shellCacheName('v3'), 'lt-meta', 'someone-else'];
    expect(cachesToDelete(names, ['v3', 'v2'])).toEqual([shellCacheName('v1')]);
  });
});

describe('precache fetching', () => {
  it('only the shell bypasses the HTTP cache; hashed files come from it, or from an older version\'s cache', () => {
    expect(precacheRequestMode('/')).toBe('reload');
    expect(precacheRequestMode('/assets/editor-CXPSpXGO.js')).toBe('default');
    expect(isHashedAsset('/assets/index-abc.css')).toBe(true);
    expect(precacheSource('/assets/editor-CXPSpXGO.js', true)).toBe('copy');
    expect(precacheSource('/assets/editor-CXPSpXGO.js', false)).toBe('network');
    expect(precacheSource('/', true)).toBe('network');
  });

  it('fillPrecache: a deploy copies the hashed files an older cache holds and fetches the rest', async () => {
    const older = new Map<string, Response>([['/assets/editor-A.js', new Response('editor A')], ['/', new Response('<old shell>')]]);
    const put: [string, string][] = [];
    const added: [string, string][] = [];
    await fillPrecache(['/', '/assets/editor-A.js', '/assets/index-B.js'], {
      put: async (url, res) => void put.push([url, await res.text()]),
      add: async (url, mode) => void added.push([url, mode]),
    }, [{ match: async url => older.get(url) }, { match: async () => undefined }]);
    expect(put).toEqual([['/assets/editor-A.js', 'editor A']]);
    expect(added.sort()).toEqual([['/', 'reload'], ['/assets/index-B.js', 'default']]);
  });

  it('fillPrecache rejects when a fetch fails', async () => {
    await expect(fillPrecache(['/', '/assets/x.js'], {
      put: async () => {},
      add: async url => {
        if (url.endsWith('x.js')) throw new TypeError('Failed to fetch');
      },
    }, [])).rejects.toThrow('Failed to fetch');
  });
});
