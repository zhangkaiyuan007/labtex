import { describe, expect, test } from 'vitest';
import {
  DIFF_FILE_MAX_BYTES, parseBatchCheck, parseCatFileBatch, parseHunks, parseLsTree, parseNumstat, parseRawPatch,
} from './parse.ts';

const Z = '0'.repeat(40);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

/** Raw records (`-z`) followed by the patch, as `git diff --raw -z -p --no-abbrev` prints them. */
function rawPatch(records: string[][], patch: string): Buffer {
  const raw = records.map(r => r.join('\0') + '\0').join('');
  return Buffer.from(`${raw}\0${patch}`, 'utf8');
}

describe('parseRawPatch', () => {
  test('added binary, deleted and modified text with a CJK path', () => {
    const out = rawPatch([
      [`:000000 100644 ${Z} ${A} A`, 'fig.png'],
      [`:100644 000000 ${B} ${Z} D`, 'x.tex'],
      [`:100644 100644 ${B} ${C} M`, '中文/目录.tex'],
    ], [
      'diff --git a/fig.png b/fig.png', 'new file mode 100644', `index ${Z}..${A}`, 'Binary files /dev/null and b/fig.png differ',
      'diff --git a/x.tex b/x.tex', 'deleted file mode 100644', `index ${B}..${Z}`, '--- a/x.tex', '+++ /dev/null', '@@ -1 +0,0 @@', '-1',
      '\\ No newline at end of file',
      'diff --git a/中文/目录.tex b/中文/目录.tex', `index ${B}..${C} 100644`, '--- a/中文/目录.tex', '+++ b/中文/目录.tex',
      '@@ -1 +1,3 @@', '-x', '\\ No newline at end of file', '+line1', '+line2', '+line3', '',
    ].join('\n'));
    const d = parseRawPatch(out);
    expect(d.map(x => [x.entry.status, x.entry.oldPath, x.entry.newPath, x.binary])).toEqual([
      ['A', null, 'fig.png', true],
      ['D', 'x.tex', null, false],
      ['M', '中文/目录.tex', '中文/目录.tex', false],
    ]);
    expect(d[0]!.entry).toMatchObject({ oldSha: null, newSha: A });
    expect(d[1]!.hunks).toEqual([{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: [{ t: '-', s: '1' }] }]);
    expect(d[2]!.hunks[0]!.lines).toEqual([
      { t: '-', s: 'x' }, { t: '+', s: 'line1' }, { t: '+', s: 'line2' }, { t: '+', s: 'line3' },
    ]);
  });

  test('renames carry both paths; spaces and quotes survive', () => {
    const out = rawPatch([[`:100644 100644 ${A} ${B} R087`, 'old name.tex', '"q" new.tex']], [
      'diff --git a/old name.tex b/"q" new.tex', 'similarity index 87%', 'rename from old name.tex', 'rename to "q" new.tex',
      `index ${A}..${B} 100644`, '--- a/old name.tex', '+++ b/"q" new.tex', '@@ -2,3 +2,3 @@ ctx', ' a', '-b', '+B', ' c', '',
    ].join('\n'));
    const [r] = parseRawPatch(out);
    expect(r!.entry).toEqual({ status: 'R', oldPath: 'old name.tex', newPath: '"q" new.tex', oldSha: A, newSha: B });
    expect(r!.hunks).toEqual([{
      oldStart: 2, oldLines: 3, newStart: 2, newLines: 3,
      lines: [{ t: ' ', s: 'a' }, { t: '-', s: 'b' }, { t: '+', s: 'B' }, { t: ' ', s: 'c' }],
    }]);
  });

  test('a pure 100 % rename has no hunks; an empty diff is empty', () => {
    const out = rawPatch([[`:100644 100644 ${A} ${A} R100`, 'a.tex', 'b.tex']],
      'diff --git a/a.tex b/a.tex\nsimilarity index 100%\nrename from a.tex\nrename to b.tex\n');
    expect(parseRawPatch(out)[0]).toMatchObject({ binary: false, tooLarge: false, hunks: [] });
    expect(parseRawPatch(Buffer.alloc(0))).toEqual([]);
  });

  test('a file patch over 1 MiB is tooLarge without hunks', () => {
    const big = Array.from({ length: 70_000 }, (_, i) => `+line ${i} ${'x'.repeat(10)}`).join('\n');
    expect(big.length).toBeGreaterThan(DIFF_FILE_MAX_BYTES);
    const out = rawPatch([[`:000000 100644 ${Z} ${A} A`, 'big.tex'], [`:000000 100644 ${Z} ${B} A`, 'small.tex']], [
      'diff --git a/big.tex b/big.tex', 'new file mode 100644', '--- /dev/null', '+++ b/big.tex', '@@ -0,0 +1,70000 @@', big,
      'diff --git a/small.tex b/small.tex', 'new file mode 100644', '--- /dev/null', '+++ b/small.tex', '@@ -0,0 +1 @@', '+s', '',
    ].join('\n'));
    const [big1, small] = parseRawPatch(out);
    expect(big1).toMatchObject({ tooLarge: true, hunks: [] });
    expect(small).toMatchObject({ tooLarge: false, hunks: [{ newLines: 1 }] });
  });

  test('a truncated output marks the cut file and the ones after it tooLarge', () => {
    const out = rawPatch([[`:000000 100644 ${Z} ${A} A`, 'a.tex'], [`:000000 100644 ${Z} ${B} A`, 'b.tex'], [`:000000 100644 ${Z} ${C} A`, 'c.tex']], [
      'diff --git a/a.tex b/a.tex', '@@ -0,0 +1 @@', '+a', 'diff --git a/b.tex b/b.tex', '@@ -0,0 +1,9 @@', '+b',
    ].join('\n'));
    expect(parseRawPatch(out, { truncated: true }).map(d => d.tooLarge)).toEqual([false, true, true]);
  });

  test('a content line that looks like a header stays content', () => {
    const out = rawPatch([[`:100644 100644 ${A} ${B} M`, 'a.tex']], [
      'diff --git a/a.tex b/a.tex', '--- a/a.tex', '+++ b/a.tex', '@@ -1,2 +1,2 @@', '-diff --git x', '+@@ -1 +1 @@', ' Binary files a and b differ', '',
    ].join('\n'));
    const [d] = parseRawPatch(out);
    expect(d!.binary).toBe(false);
    expect(d!.hunks[0]!.lines.map(l => l.t + l.s)).toEqual(['-diff --git x', '+@@ -1 +1 @@', ' Binary files a and b differ']);
  });
});

describe('parseHunks', () => {
  test('default counts, several hunks, no-newline markers', () => {
    const h = parseHunks(['@@ -3 +3 @@', '-a', '+b', '\\ No newline at end of file', '@@ -10,0 +11,2 @@', '+c', '+d', ''].join('\n'));
    expect(h.map(x => [x.oldStart, x.oldLines, x.newStart, x.newLines, x.lines.length])).toEqual([[3, 1, 3, 1, 2], [10, 0, 11, 2, 2]]);
  });
});

describe('other formats', () => {
  test('numstat counts binaries as files without lines', () => {
    expect(parseNumstat(Buffer.from('-\t-\tfig.png\x000\t1\tx.tex\x004\t1\t中文/目录.tex\x00'))).toEqual({ filesChanged: 3, additions: 4, deletions: 2 });
    expect(parseNumstat(Buffer.alloc(0))).toEqual({ filesChanged: 0, additions: 0, deletions: 0 });
  });

  test('ls-tree -r -l -z', () => {
    const out = Buffer.from(`100644 blob ${A}       1\t"q.tex\x00100644 blob ${B}      12\ta b.tex\x00`);
    expect(parseLsTree(out)).toEqual([
      { mode: '100644', type: 'blob', sha: A, size: 1, path: '"q.tex' },
      { mode: '100644', type: 'blob', sha: B, size: 12, path: 'a b.tex' },
    ]);
  });

  test('cat-file --batch with binary content and a missing object', () => {
    const bin = Buffer.from([0x0a, 0, 0x0a, 0xff]);
    const out = Buffer.concat([
      Buffer.from(`${A} blob 4\n`), bin, Buffer.from('\n'),
      Buffer.from(`${B} missing\n`),
      Buffer.from(`${C} blob 0\n\n`),
    ]);
    const r = parseCatFileBatch(out, 3);
    expect(r[0]).toEqual({ sha: A, type: 'blob', bytes: bin });
    expect(r[1]).toBeNull();
    expect(r[2]).toEqual({ sha: C, type: 'blob', bytes: Buffer.alloc(0) });
    expect(() => parseCatFileBatch(Buffer.from(`${A} blob 10\nabc`), 1)).toThrow(/truncated/);
  });

  test('cat-file --batch-check', () => {
    expect(parseBatchCheck(Buffer.from(`${A} blob 124\n${B} missing\n`))).toEqual([{ sha: A, size: 124 }, null]);
  });
});
