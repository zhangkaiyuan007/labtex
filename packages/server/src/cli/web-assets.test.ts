// The spelling dictionary ships precompressed like the scripts (scripts/precompress.mjs): the spell worker
// fetches dictionary-en's index.dic (552 KB of plain text) on the first editor open, next to the PDF. Its type
// is unknown to serveStatic (application/octet-stream), a type Caddy's encode does not compress either, so
// without a variant written at build time it would cross the link uncompressed (~0.55 MB instead of ~0.17 MB).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp, type App } from '../http/app.ts';
import { startTestServer, type TestServer } from '../testing/server.ts';

const SCRIPT = join(import.meta.dirname, '../../../../scripts/precompress.mjs');
/** Hunspell's format: a word count, then one word (with optional /flags) per line. */
const DIC = `4000\n${Array.from({ length: 4000 }, (_, i) => `word${i.toString(36)}/MS`).join('\n')}\n`;
const AFF = `SET UTF-8\nTRY esianrtolcdugmphbyfvkwzESIANRTOLCDUGMPHBYFVKWZ'\n${'SFX S Y 1\nSFX S 0 s [^sxzhy]\n'.repeat(20)}`;

let dist: string;
let s: TestServer;
let app: App;

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), 'labtex-dist-dic-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>labtex</title>');
  writeFileSync(join(dist, 'assets', 'index-a1b2c3.dic'), DIC);
  writeFileSync(join(dist, 'assets', 'index-d4e5f6.aff'), AFF);
  execFileSync(process.execPath, [SCRIPT, dist], { encoding: 'utf8' });
  s = await startTestServer();
  app = createApp({ ...s.deps, config: { ...s.deps.config, webDist: dist } });
});

afterAll(async () => {
  await s?.close();
  rmSync(dist, { recursive: true, force: true });
});

test('the .dic and .aff get .br / .zst / .gz variants at build time', () => {
  for (const f of ['assets/index-a1b2c3.dic', 'assets/index-d4e5f6.aff']) {
    for (const suffix of ['.br', '.zst', '.gz']) expect(existsSync(join(dist, `${f}${suffix}`)), `${f}${suffix}`).toBe(true);
    expect(brotliDecompressSync(readFileSync(join(dist, `${f}.br`)))).toEqual(readFileSync(join(dist, f)));
  }
});

test('core sends the dictionary brotli-compressed, still immutable', async () => {
  const res = await app.request('/assets/index-a1b2c3.dic', { headers: { 'Accept-Encoding': 'gzip, deflate, br, zstd' } });
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Encoding')).toBe('br');
  expect(res.headers.get('Vary')).toMatch(/accept-encoding/i);
  expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  const body = Buffer.from(await res.arrayBuffer());
  expect(body.length).toBeLessThan(DIC.length / 2);
  expect(brotliDecompressSync(body).toString('utf8')).toBe(DIC);
});
