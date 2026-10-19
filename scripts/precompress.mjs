#!/usr/bin/env node
// Precompresses the built SPA so core serves .br / .zst / .gz variants without compressing per request
// (latency-verify.md G10; WP0.5). Zero dependencies: node:zlib only (zstd needs Node ≥ 22.15 / 23.8).
//
//   node scripts/precompress.mjs [distDir]        default: packages/web/dist (run by `npm run build:web`)
//
// For every .js .mjs .css .svg .json .html .wasm file under distDir, and the spelling dictionary's .dic and
// .aff (plain text; the .dic is 552 KB, fetched by the spell worker on the first editor open), it writes
// <file>.br (brotli 11), <file>.zst (zstd 19) and <file>.gz (gzip 9) next to it, with the source's mtime so
// every variant has the same Last-Modified. A variant that would not be smaller than the source is skipped (and a stale one from
// an earlier run removed); files below MIN_BYTES are left alone. Source maps are not compressed (devtools
// only). core's static.ts serves the variants with @hono/node-server's `precompressed` option, which picks
// br > zstd > gzip from Accept-Encoding and adds `Vary: Accept-Encoding`; Caddy does not re-encode a
// response that already has a Content-Encoding. serveStatic also sends the variants of a file whose type it
// does not know (application/octet-stream, which .dic and .aff get), a type Caddy's encode does not compress
// either: without a variant here the dictionary goes out uncompressed.

import { readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export const EXTENSIONS = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.html', '.wasm', '.dic', '.aff']);
export const MIN_BYTES = 256;

/** [suffix, compress(bytes, isText)] in the order core prefers them. */
const VARIANTS = [
  ['.br', (buf, text) => zlib.brotliCompressSync(buf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
      [zlib.constants.BROTLI_PARAM_MODE]: text ? zlib.constants.BROTLI_MODE_TEXT : zlib.constants.BROTLI_MODE_GENERIC,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  })],
  ['.zst', buf => zlib.zstdCompressSync(buf, {
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: 19,
      [zlib.constants.ZSTD_c_checksumFlag]: 1,
    },
  })],
  ['.gz', buf => zlib.gzipSync(buf, { level: zlib.constants.Z_BEST_COMPRESSION })],
];

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

/**
 * Writes the compressed variants for every eligible file under `dir`.
 * Returns per-file results: { file, bytes, variants: { '.br': size | null, … } } (null = skipped).
 */
export function precompressDir(dir) {
  if (typeof zlib.zstdCompressSync !== 'function') throw new Error('this Node has no zlib.zstdCompressSync (need ≥ 22.15)');
  const results = [];
  for (const file of walk(dir)) {
    if (!EXTENSIONS.has(extname(file).toLowerCase())) continue;
    const st = statSync(file);
    if (st.size < MIN_BYTES) continue;
    const buf = readFileSync(file);
    const text = extname(file).toLowerCase() !== '.wasm';
    const variants = {};
    for (const [suffix, compress] of VARIANTS) {
      const out = compress(buf, text);
      const target = file + suffix;
      if (out.length >= buf.length) {
        rmSync(target, { force: true });
        variants[suffix] = null;
        continue;
      }
      writeFileSync(target, out);
      utimesSync(target, st.atime, st.mtime);
      variants[suffix] = out.length;
    }
    results.push({ file, bytes: buf.length, variants });
  }
  return results;
}

function main(argv) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = resolve(argv[0] ?? join(root, 'packages/web/dist'));
  const started = performance.now();
  const results = precompressDir(dir);
  const sum = suffix => results.reduce((n, r) => n + (r.variants[suffix] ?? r.bytes), 0);
  const total = results.reduce((n, r) => n + r.bytes, 0);
  const kb = n => `${(n / 1024).toFixed(1)} KiB`;
  for (const r of results.toSorted((a, b) => b.bytes - a.bytes).slice(0, 8)) {
    const v = r.variants;
    process.stdout.write(`  ${relative(dir, r.file)}  ${kb(r.bytes)} → br ${v['.br'] === null ? '-' : kb(v['.br'])}, ` +
      `zst ${v['.zst'] === null ? '-' : kb(v['.zst'])}, gz ${v['.gz'] === null ? '-' : kb(v['.gz'])}\n`);
  }
  process.stdout.write(`precompress: ${results.length} files in ${dir}, ${kb(total)} → br ${kb(sum('.br'))}, zst ${kb(sum('.zst'))}, ` +
    `gz ${kb(sum('.gz'))} (${((performance.now() - started) / 1000).toFixed(1)} s)\n`);
}

if (import.meta.main) main(process.argv.slice(2));
