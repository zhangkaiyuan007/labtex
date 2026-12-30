// Vite config of the SPA (ARCH §8.9). Evaluated by Vite in Node, deliberately outside the web tsconfig
// (browser code must not see Node globals).
//
// Dev: port 5173; /api and the /collab WebSocket go to the core on 127.0.0.1:3001 (labtex.dev.json).
// Build: packages/web/dist, which the core serves with SPA fallback (§8.9). Two entries (WP0.5):
//   index.html  the app
//   src/sw.ts   the app-shell Service Worker, emitted as /sw.js (fixed name, no hash: the browser compares
//               its bytes to find a new build). After the bundle is written, serviceWorkerBuild() derives the
//               precache list from the Vite manifest and appends it to sw.js together with a version hash.
// Fonts are never inlined as base64 data: URLs: each would be downloaded with the stylesheet that references
// it, whether or not the page uses the glyphs (latency-verify.md G6). The .woff fallbacks of the fontsource
// stylesheets are dropped as well: every browser the build targets reads woff2, so they were never fetched,
// only shipped (≈ 200 files, 6 MB of dist).

import { createHash } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import pdfjs from 'pdfjs-dist/package.json' with { type: 'json' };
import { defineConfig, normalizePath, type Plugin } from 'vite';
import { precacheFromManifest, type SwBuild, type ViteManifest } from './src/app/sw/routing.ts';

const CORE = process.env.LABTEX_CORE_URL ?? 'http://127.0.0.1:3001';
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)$/i;
const SW_ENTRY = 'sw';

// PDF.js requests CMaps by name. Version the directory and ship its license with it.
function pdfCMaps(): Plugin {
  const dir = fileURLToPath(import.meta.resolve('pdfjs-dist/cmaps/'));
  const dest = `assets/pdfjs-${pdfjs.version}/cmaps/`;
  return {
    name: 'labtex:pdf-cmaps',
    config(_, { command }) {
      const url = command === 'serve' ? `/@fs/${normalizePath(dir)}` : `/${dest}`;
      return { define: { 'import.meta.env.LABTEX_PDF_CMAP_URL': JSON.stringify(url) } };
    },
    writeBundle({ dir: outDir }) {
      cpSync(dir, join(outDir!, dest), { recursive: true });
    },
  };
}

/** PostCSS: keeps only the woff2 source of each @font-face (runs after @import inlining, before url rewriting). */
const woff2Only = {
  postcssPlugin: 'labtex-woff2-only',
  Declaration: {
    src(decl: { value: string; parent?: { type: string; name?: string } }) {
      if (decl.parent?.type !== 'atrule' || decl.parent.name !== 'font-face') return;
      decl.value = decl.value.replace(/,\s*url\([^)]*\)\s*format\(\s*['"]woff['"]\s*\)/g, '');
    },
  },
};

/** Appends `self.__LT_SW_BUILD__ = { version, precache }` to the built sw.js (see src/sw.ts). */
function serviceWorkerBuild(): Plugin {
  let outDir = '';
  return {
    name: 'labtex:service-worker-build',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const manifest = JSON.parse(readFileSync(join(outDir, '.vite/manifest.json'), 'utf8')) as ViteManifest;
      const precache = precacheFromManifest(manifest);
      // File names carry content hashes, so names plus index.html identify the build.
      const hash = createHash('sha256').update(readFileSync(join(outDir, 'index.html')));
      for (const url of precache) hash.update(`${url}\n`);
      const build: SwBuild = { version: hash.digest('hex').slice(0, 16), precache };

      const swPath = join(outDir, 'sw.js');
      const code = readFileSync(swPath, 'utf8');
      const line = `self.__LT_SW_BUILD__ = ${JSON.stringify(build)};\n`;
      // Insert before the source map comment: the mappings of everything above stay valid.
      const map = code.lastIndexOf('\n//# sourceMappingURL=');
      writeFileSync(swPath, map === -1 ? `${code.replace(/\n?$/, '\n')}${line}` : `${code.slice(0, map + 1)}${line}${code.slice(map + 1)}`);
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfCMaps(), serviceWorkerBuild()],
  css: { postcss: { plugins: [woff2Only] } },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // SSE (/api/events) passes through this proxy too; whether it buffers the stream is UNVERIFIED
      // (§8.9). If it does, point the client at the core directly and enable devOrigins there.
      '/api': { target: CORE, changeOrigin: false },
      '/collab': { target: CORE.replace(/^http/, 'ws'), ws: true, changeOrigin: false },
    },
  },
  preview: { port: 4173 },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2023',
    // Maps are written for the build's own readers (bundle-budget.ts attributes chunk bytes by their sources) but
    // never referenced from the chunks: core does not serve *.map (D10), so a `//# sourceMappingURL` comment only
    // cost bytes in every chunk (and a 404 when devtools are open).
    sourcemap: 'hidden',
    // pdf.js and CodeMirror chunks are large by nature; they are split per page (ARCH §8.1).
    chunkSizeWarningLimit: 1500,
    // .vite/manifest.json: the input of serviceWorkerBuild().
    manifest: true,
    // Fonts always as files; everything else keeps Vite's default (inline below 4 KiB).
    assetsInlineLimit: file => (FONT_FILE.test(file) ? false : undefined),
    // @labtex/shared declares "sideEffects": false in its package.json, which keeps the shared modules the
    // entry does not import (and their zod schemas) out of the entry chunk; see manualPureFunctions below for
    // the modules it does import.
    rolldownOptions: {
      input: { index: here('./index.html'), [SW_ENTRY]: here('./src/sw.ts') },
      // zod's builders are pure, but the bundler cannot know that: a shared module the entry needs for one
      // plain function (netq.ts netQuality) would otherwise keep its module-level `z.object(…)` schemas and
      // pull all of zod (~80 kB) into the entry chunk. Calls on `z` whose result is unused are dropped —
      // which also means a bare `z.config(…)` would be; there is none, and there must not be one.
      treeshake: { manualPureFunctions: ['z'] },
      output: {
        entryFileNames: chunk => (chunk.name === SW_ENTRY ? 'sw.js' : 'assets/[name]-[hash].js'),
      },
    },
  },
});
