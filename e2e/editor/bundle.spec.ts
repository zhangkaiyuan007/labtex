// The spelling dictionary stays out of the editor chunk (ARCH §8.5, §11 WP7 2026-10-14 acceptance): in the web
// build the harness serves (Playwright's webServer builds it first), the editor entry's dependency graph in
// `.vite/manifest.json` has no `.dic` and no dictionary-en, and the only script that names the dictionary file is
// the spelling Web Worker (spell.worker-*.js), which fetches it on first use. The rules are
// packages/web/src/features/editor/spelling/bundle-check.ts, unit-tested on a synthetic build.
//
// Tagged @integration with the other WP specs (§9.6); it needs only the build, not a browser.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { checkDictionaryIsolation, type Manifest } from '../../packages/web/src/features/editor/spelling/bundle-check.ts';
import { WEB_DIST } from '../harness/env.ts';

const EDITOR_ENTRY = 'src/features/editor/index.ts';

test('the editor chunk does not contain the spelling dictionary; only the spelling worker loads it @integration', () => {
  const manifest = JSON.parse(readFileSync(join(WEB_DIST, '.vite', 'manifest.json'), 'utf8')) as Manifest;
  const files = readdirSync(join(WEB_DIST, 'assets')).map(f => `assets/${f}`);
  const read = (file: string) => readFileSync(join(WEB_DIST, file), 'utf8');

  // The editor entry and everything it imports, statically or lazily.
  expect(manifest[EDITOR_ENTRY], 'the editor is its own lazily loaded chunk').toMatchObject({ isDynamicEntry: true });
  const graph = new Set<string>();
  const walk = (key: string) => {
    if (graph.has(key) || !manifest[key]) return;
    graph.add(key);
    for (const next of [...(manifest[key].imports ?? []), ...(manifest[key].dynamicImports ?? [])]) walk(next);
  };
  walk(EDITOR_ENTRY);
  for (const key of graph) {
    const chunk = manifest[key]!;
    expect(key, `${key} is in the editor's graph`).not.toMatch(/dictionary-en|\.dic$/);
    expect(chunk.assets ?? [], `${chunk.file} lists the dictionary`).not.toContainEqual(expect.stringMatching(/\.dic$/));
    if (chunk.file.endsWith('.js')) expect(read(chunk.file), `${chunk.file} mentions dictionary-en`).not.toContain('dictionary-en/');
  }

  // Across the whole build: one dictionary, named only by the worker.
  const check = checkDictionaryIsolation(manifest, files, read);
  console.log(`[bundle] dictionary ${check.dictionary} referenced by ${check.referencedBy.join(', ')}; editor graph ${graph.size} chunks`);
  expect(check.problems).toEqual([]);
});
