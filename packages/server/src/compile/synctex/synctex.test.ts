// SyncTeX: parser units and records, forward/reverse queries, round trips on the fake engine's output and
// on real tectonic output (fixtures/tectonic-*.synctex.gz, made with tectonic 0.17 and Input paths moved
// to /work as in the sandbox), reading files the worker wrote (§6.7), and the LRU / parser-thread cache.

import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { fakeLinePosition, fakePages, fakeSynctexGz, fakeSynctexText, sourceLines, SP_PER_BP } from '../fake-engine.ts';
import { ThreadPool } from '../threads.ts';
import { LoadedSynctex, SynctexCache } from './cache.ts';
import { F, FIELDS, KIND, parseSynctex } from './parse.ts';
import { loadSynctexFile, SynctexUnreadableError } from './read.ts';

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);
const tectonic = (name: string) => parseSynctex(gunzipSync(readFileSync(fixture(`tectonic-${name}.synctex.gz`))).toString('utf8'));
const tmp = mkdtempSync(join(tmpdir(), 'labtex-synctex-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('parseSynctex', () => {
  test('units, offsets, nesting and page ranges', () => {
    const text = [
      'SyncTeX Version:1', 'Input:1:/work/./main.tex', 'Output:pdf', 'Magnification:1000', 'Unit:1', 'X Offset:0', 'Y Offset:0', 'Content:',
      '!100', '{1',
      '[1,2:0,0:39158333,55380000,0',
      '(1,3:4736287,8868410:22609920,658715,11324',
      'g1,4:10274550,=',
      'k1,5:31409439,8868410:19263496',
      ')',
      ']',
      '}1',
      '{2',
      'v1,9:0,0:10,10,0',
      'Input:2:/work/sub/a.tex',
      'x2,1:65782,=',
      '<7',
      '(1,99:1,1:1,1,1',
      ')',
      '>',
      '}2',
      'Postamble:', 'Count:6', 'Post scriptum:',
    ].join('\n');
    const d = parseSynctex(text);
    expect(d.inputs).toEqual([null, '/work/./main.tex', '/work/sub/a.tex']);
    expect(d.count).toBe(6);
    expect(d.pages).toBe(2);
    const r = (i: number, f: number) => d.rec[i * FIELDS + f]!;
    expect(r(1, F.kind)).toBe(KIND.hbox);
    expect(r(1, F.h)).toBeCloseTo(72, 4);
    expect(r(1, F.v)).toBeCloseTo(8868410 / SP_PER_BP, 4);
    expect(r(1, F.width)).toBeCloseTo(22609920 / SP_PER_BP, 4);
    expect([r(1, F.parent), r(1, F.level), r(1, F.end)]).toEqual([0, 1, 4]);
    expect([r(2, F.kind), r(2, F.line), r(2, F.parent), r(2, F.level)]).toEqual([KIND.glue, 4, 1, 2]);
    expect(r(2, F.v)).toBeCloseTo(r(1, F.v), 6);                // compressed point "=" repeats the last v
    expect(r(3, F.kind)).toBe(KIND.kern);
    expect(r(0, F.end)).toBe(4);
    expect([...d.pageRanges.slice(2, 6)]).toEqual([0, 4, 4, 6]);
    expect(r(5, F.tag)).toBe(2);                               // an Input line in the content section
    expect(r(5, F.page)).toBe(2);                              // the form's box was skipped
  });

  test('magnification and a non-default unit and offset scale like synctex_parser.c', () => {
    const d = parseSynctex(['SyncTeX Version:1', 'Input:1:a.tex', 'Magnification:2000', 'Unit:8192', 'X Offset:578', 'Y Offset:0', 'Content:',
      '{1', '(1,1:100,200:300,400,0', ')', '}1', 'Postamble:'].join('\n'));
    const unit = (8192 / SP_PER_BP) * 2;
    expect(d.rec[F.h]).toBeCloseTo(100 * unit + 578 * (8192 / SP_PER_BP), 6);
    expect(d.rec[F.v]).toBeCloseTo(200 * unit, 6);
    expect(d.rec[F.width]).toBeCloseTo(300 * unit, 6);
  });

  test('garbage and truncated files do not throw', () => {
    expect(parseSynctex('').count).toBe(0);
    expect(parseSynctex('SyncTeX Version:1\nContent:\n{1\n(1,1:1,1:1,1,1\n(nonsense\n').count).toBe(1);
  });
});

describe('fake engine output (§6.15)', () => {
  const main = readFileSync(new URL('../../../../../fixtures/tex/fake-directives/main.tex', import.meta.url), 'utf8');
  const fileIds = { 'main.tex': 11 };

  test('the synctex text is real SyncTeX and gzips byte-identically', () => {
    expect(fakeSynctexText('main.tex', main)).toMatch(/^SyncTeX Version:1\nInput:1:\/work\/main\.tex\n/);
    expect(Buffer.from(fakeSynctexGz('main.tex', main)).equals(Buffer.from(fakeSynctexGz('main.tex', main)))).toBe(true);
  });

  test('forward: line L lands on its section’s page at h = 72, v = 72 + 14 (L − start), 451 × 10', () => {
    const s = new LoadedSynctex(parseSynctex(fakeSynctexText('main.tex', main)), 'main.tex', fileIds);
    const pages = fakePages(main);
    const lines = sourceLines(main).length;
    for (let L = 1; L <= lines; L++) {
      const want = fakeLinePosition(pages, L, lines);
      const got = s.forward(11, L);
      if (!want) {
        // above the first section: falls through to the first line that has a box
        expect(got[0]).toMatchObject({ page: 1 });
        expect(got[0]!.v).toBeCloseTo(72, 3);
        continue;
      }
      expect(got).toHaveLength(1);
      expect(got[0]!.page).toBe(want.page);
      expect(got[0]!.h).toBeCloseTo(want.h, 3);
      expect(got[0]!.v).toBeCloseTo(want.v, 3);
      expect(got[0]!.width).toBeCloseTo(want.width, 3);
      expect(got[0]!.height).toBeCloseTo(want.height, 3);
    }
    expect(s.forward(99, 4)).toEqual([]);                      // not this file
  });

  test('reverse round trip: the centre of every line’s box maps back to that line', () => {
    const s = new LoadedSynctex(parseSynctex(fakeSynctexText('main.tex', main)), 'main.tex', fileIds);
    const lines = sourceLines(main).length;
    for (let L = 4; L <= lines; L++) {
      const [p] = s.forward(11, L);
      const loc = s.reverse(p!.page, p!.h + p!.width / 2, p!.v + p!.height / 2);
      expect(loc).toEqual({ fileId: 11, path: 'main.tex', line: L, column: 0 });
    }
    // Between two boxes, and far outside any: the vertically nearest one.
    expect(s.reverse(1, 300, 72 + 14 + 12)!.line).toBe(5);     // just under line 5's box, above nothing
    expect(s.reverse(2, 10, 800)!.line).toBe(8);
    expect(s.reverse(3, 100, 100)).toBeNull();                  // no such page
  });

  test('a main file in a subdirectory and the derived main file map to the main file', () => {
    const text = fakeSynctexText('paper/main.tex', main).replace('Input:1:/work/paper/main.tex', 'Input:1:/work/paper/./.labtex-main.tex');
    const s = new LoadedSynctex(parseSynctex(text), 'paper/main.tex', { 'paper/main.tex': 5 });
    expect(s.forward(5, 5)[0]).toMatchObject({ page: 1 });
    expect(s.reverse(2, 100, 80)).toEqual({ fileId: 5, path: 'paper/main.tex', line: 6, column: 0 });
  });
});

describe('tectonic output', () => {
  const src = readFileSync(fixture('tectonic-para.main.tex'), 'utf8').split('\n');
  const fileIds = { 'main.tex': 1, 'sub/part.tex': 2 };
  const s = new LoadedSynctex(tectonic('para'), 'main.tex', fileIds);

  test('inputs resolve to project files; bundle files are ignored', () => {
    expect(s.tagFiles[1]).toEqual({ path: 'main.tex', fileId: 1 });
    expect(s.tagFiles[7]).toEqual({ path: 'sub/part.tex', fileId: 2 });
    expect(s.tagFiles[2]).toBeNull();
  });

  test('forward: the paragraph lines, the included file, a later page', () => {
    const l4 = s.forward(1, 4);
    expect(l4).toHaveLength(1);
    expect(l4[0]!.page).toBe(1);
    expect(l4[0]!.h).toBeCloseTo(8799519 / SP_PER_BP, 2);       // the line box of the paragraph's first line
    expect(l4[0]!.width).toBeCloseTo(22609920 / SP_PER_BP, 2);
    expect(s.forward(1, 8)[0]!.page).toBe(1);
    expect(s.forward(2, 1)[0]!.page).toBe(1);                     // sub/part.tex line 1
    expect(s.forward(1, 13)[0]!.page).toBe(2);                    // after \newpage
    expect(s.forward(1, 9)[0]!.page).toBe(1);                     // \input line: falls through to text below
  });

  test('round trip: every text line comes back within ±1 line', () => {
    for (const L of [4, 5, 6, 8, 11, 13]) {
      expect(src[L - 1]!.trim()).not.toBe('');
      const [p] = s.forward(1, L);
      const loc = s.reverse(p!.page, p!.h + 20, p!.v + p!.height / 2);
      expect(loc!.fileId).toBe(1);
      expect(Math.abs(loc!.line - L)).toBeLessThanOrEqual(1);
    }
  });

  test('multi-file fixture: \\input{chapters/intro} without extension resolves to chapters/intro.tex', () => {
    const m = new LoadedSynctex(tectonic('multi-file'), 'main.tex', { 'main.tex': 1, 'chapters/intro.tex': 2 });
    const [p] = m.forward(2, 1);
    expect(p!.page).toBe(1);
    expect(m.reverse(p!.page, p!.h + 30, p!.v + p!.height / 2)).toMatchObject({ fileId: 2, path: 'chapters/intro.tex', line: 1 });
  });
});

describe('loadSynctexFile: files the worker wrote (§6.7)', () => {
  const main = readFileSync(new URL('../../../../../fixtures/tex/fake-directives/main.tex', import.meta.url), 'utf8');
  const text = fakeSynctexText('main.tex', main);
  const dir = mkdtempSync(join(tmp, 'read-'));
  const gz = join(dir, 'output.synctex.gz');
  writeFileSync(gz, gzipSync(text));

  test('a regular single-link gzip file parses like the text itself', async () => {
    const d = await loadSynctexFile(gz);
    const want = parseSynctex(text);
    expect(d.count).toBe(want.count);
    expect([...d.rec]).toEqual([...want.rec]);
  });

  test('a symbolic link, a second hard link, a missing file and non-gzip bytes are refused', async () => {
    const link = join(dir, 'link.synctex.gz');
    symlinkSync(gz, link);
    const hard = join(dir, 'hard.synctex.gz');
    const twin = join(dir, 'twin.synctex.gz');
    writeFileSync(hard, gzipSync(text));
    linkSync(hard, twin);
    const plain = join(dir, 'plain.synctex.gz');
    writeFileSync(plain, text);
    for (const path of [link, hard, join(dir, 'missing.gz'), plain]) {
      await expect(loadSynctexFile(path)).rejects.toBeInstanceOf(SynctexUnreadableError);
    }
  });

  test('inflation stops at the cap: a small file of a huge text is refused', async () => {
    const bomb = join(dir, 'bomb.synctex.gz');
    writeFileSync(bomb, gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x20)));      // 4 MiB of spaces, a few KiB on disk
    await expect(loadSynctexFile(bomb, 1024 * 1024)).rejects.toBeInstanceOf(SynctexUnreadableError);
    const bytes = Buffer.byteLength(text);
    await expect(loadSynctexFile(gz, bytes - 1)).rejects.toBeInstanceOf(SynctexUnreadableError);
    expect((await loadSynctexFile(gz, bytes)).count).toBeGreaterThan(0);
  });

  test('the parser thread refuses the same files, and the error keeps its type across the thread', async () => {
    const threads = new ThreadPool();
    const link = join(dir, 'thread-link.synctex.gz');
    symlinkSync(gz, link);
    await expect(threads.parseSynctex(link)).rejects.toBeInstanceOf(SynctexUnreadableError);
    expect((await threads.parseSynctex(gz)).count).toBe(parseSynctex(text).count);
    await threads.close();
  });
});

describe('SynctexCache', () => {
  const main = readFileSync(new URL('../../../../../fixtures/tex/fake-directives/main.tex', import.meta.url), 'utf8');
  const gz = join(tmp, 'output.synctex.gz');
  writeFileSync(gz, fakeSynctexGz('main.tex', main));
  const src = { gzPath: gz, mainPath: 'main.tex', fileIds: { 'main.tex': 1 } };

  test('caches by buildId, shares concurrent parses, evicts the least recently used beyond 8', async () => {
    const threads = new ThreadPool();
    const cache = new SynctexCache(threads);
    const parse = vi.spyOn(cache, 'parse');
    const [a, b] = await Promise.all([cache.get('b1', src), cache.get('b1', src)]);
    expect(a).toBe(b);
    expect(parse).toHaveBeenCalledTimes(1);
    await cache.get('b1', src);
    expect(parse).toHaveBeenCalledTimes(1);
    for (let i = 2; i <= 9; i++) await cache.get(`b${i}`, src);
    expect(cache.has('b1')).toBe(false);
    expect(cache.has('b9')).toBe(true);
    await threads.close();
  });

  test('prewarm parses in the parser thread; queries after it do not parse again; failures are swallowed', async () => {
    const threads = new ThreadPool();
    const cache = new SynctexCache(threads);
    const viaThread = vi.spyOn(threads, 'parseSynctex');
    const parse = vi.spyOn(cache, 'parse');
    await cache.prewarm('w1', src);
    expect(viaThread).toHaveBeenCalledTimes(1);
    expect(cache.has('w1')).toBe(true);
    const loaded = await cache.get('w1', src);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(loaded.forward(1, 5)[0]).toMatchObject({ page: 1 });

    await cache.prewarm('w2', { ...src, gzPath: join(tmp, 'missing.gz') });
    expect(cache.has('w2')).toBe(false);
    await threads.close();
  });

  test('a refused file is not cached: inline and in the thread it fails with SynctexUnreadableError', async () => {
    const threads = new ThreadPool();
    const cache = new SynctexCache(threads);
    const link = join(tmp, 'cache-link.synctex.gz');
    symlinkSync(gz, link);
    await expect(cache.get('u1', { ...src, gzPath: link })).rejects.toBeInstanceOf(SynctexUnreadableError);
    await expect(cache.parse(link, true)).rejects.toBeInstanceOf(SynctexUnreadableError);
    expect(cache.has('u1')).toBe(false);
    await threads.close();
  });

  test('the thread parse equals the inline parse', async () => {
    const threads = new ThreadPool();
    const inThread = await threads.parseSynctex(gz);
    const inline = parseSynctex(gunzipSync(readFileSync(gz)).toString('utf8'));
    expect(inThread.count).toBe(inline.count);
    expect([...inThread.rec]).toEqual([...inline.rec]);
    expect(inThread.inputs).toEqual(inline.inputs);
    await threads.close();
  });
});
