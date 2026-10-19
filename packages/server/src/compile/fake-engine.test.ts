// The TypeScript fake engine (ARCH §6.15): directives, determinism, and its log through the real parser
// (§11 WP4 acceptance: "日志解析通过 … fake 的日志").

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { pageCountOf, parseCompileLog } from '@labtex/shared/latex';
import { describe, expect, test } from 'vitest';
import {
  fakeLog, fakePages, fakePdf, fakeSynctexGz, loadsMemoize, manifestDigest12, parseDirectives, splitPreamble,
} from './fake-engine.ts';

const tex = (name: string) => readFileSync(new URL(`../../../../fixtures/tex/${name}/main.tex`, import.meta.url), 'utf8');

describe('directives', () => {
  test('every §6.15 directive is read; unknown and worker-only ones are kept aside', () => {
    const d = parseDirectives([
      '%!fake delay=800', '%!fake outcome=errors', '%!fake error=12:Undefined control sequence.', '%!fake error=3:Missing $ inserted.',
      "%!fake warning=20:Citation `x' on page 1 undefined on input line 20.", '%!fake fmt=badfmt', '%!fake oom', '%!fake memoize=2',
      '%!fake symlink=output.pdf:/etc/passwd', 'not a directive %!fake delay=1',
    ].join('\n'));
    expect(d).toEqual({
      delayMs: 800, outcome: 'errors', fmt: 'badfmt', oom: true, memoize: 2, ignored: ['symlink'],
      errors: [{ line: 3, message: 'Missing $ inserted.' }, { line: 12, message: 'Undefined control sequence.' }],
      warnings: [{ line: 20, message: "Citation `x' on page 1 undefined on input line 20." }],
    });
    expect(parseDirectives('%!fake outcome=failed').errors).toEqual([{ line: 1, message: 'LaTeX Error: fake failure.' }]);
    expect(parseDirectives('%!fake outcome=bogus\n%!fake delay=-5').outcome).toBe('ok');
  });
});

describe('outputs', () => {
  test('equal inputs give byte-identical PDF and SyncTeX; the digest covers the manifest in path order', () => {
    const main = tex('fake-directives');
    const m = [{ path: 'main.tex', hash: 'a'.repeat(64), size: 1 }, { path: 'a.tex', hash: 'b'.repeat(64), size: 1 }];
    const d = manifestDigest12(m);
    expect(d).toBe(manifestDigest12([...m].reverse()));
    expect(d).toBe(createHash('sha256').update(`a.tex\0${'b'.repeat(64)}\nmain.tex\0${'a'.repeat(64)}\n`).digest('hex').slice(0, 12));
    const pages = fakePages(main);
    expect(pages).toEqual([{ title: 'A', startLine: 4 }, { title: 'B', startLine: 6 }]);
    const pdf = fakePdf(pages, d, 'fast');
    expect(Buffer.from(pdf).equals(Buffer.from(fakePdf(pages, d, 'fast')))).toBe(true);
    const text = Buffer.from(pdf).toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain(`(labtex-fake ${d} fast) Tj`);
    expect(text).toContain('/Count 2');
    expect(Buffer.from(fakeSynctexGz('main.tex', main)).equals(Buffer.from(fakeSynctexGz('main.tex', main)))).toBe(true);
    expect(gunzipSync(fakeSynctexGz('main.tex', main)).toString()).toMatch(/^SyncTeX Version:1\nInput:1:\/work\/main.tex\n/);
  });

  test('the fake log goes through the ported parser: file:line errors, warnings, page count', () => {
    const main = tex('error');
    const d = parseDirectives(main);
    const log = fakeLog({ mainBase: 'main.tex', mainText: main, directives: d, compiler: 'pdflatex', stage: 'fast',
      pdf: { pages: 1, bytes: 1234 }, usedFormat: false });
    expect(pageCountOf(log)).toBe(1);
    const { parsed } = parseCompileLog({ log, mainPath: 'main.tex', fileIds: { 'main.tex': 4 } });
    expect(parsed.errors).toBe(1);
    expect(parsed.entries[0]).toMatchObject({
      level: 'error', source: 'latex', path: 'main.tex', fileId: 4, line: 12, message: 'Undefined control sequence.',
      content: expect.stringContaining('l.12 \\undefinedcommand'),
    });

    const warn = parseDirectives("%!fake warning=20:Citation `x' on page 1 undefined on input line 20.");
    const w = parseCompileLog({
      log: fakeLog({ mainBase: 'main.tex', mainText: 'x', directives: warn, compiler: 'pdflatex', stage: 'full', pdf: { pages: 3, bytes: 9 }, usedFormat: true }),
      mainPath: 'main.tex',
    });
    expect(w.parsed).toMatchObject({ errors: 0, warnings: 1 });
    expect(w.parsed.entries[0]).toMatchObject({ level: 'warning', line: 20, message: "Citation `x' on page 1 undefined on input line 20." });

    // A main file in a subdirectory: the log names ./<mainBase>, the entry maps back to the project path.
    const sub = parseCompileLog({
      log: fakeLog({ mainBase: 'main.tex', mainText: main, directives: d, compiler: 'pdflatex', stage: 'fast', pdf: null, usedFormat: false }),
      mainPath: 'paper/main.tex', fileIds: { 'paper/main.tex': 9 },
    });
    expect(sub.parsed.entries[0]).toMatchObject({ path: 'paper/main.tex', fileId: 9, line: 12 });
    expect(pageCountOf('No pages of output.')).toBeNull();
  });
});

describe('preamble split (the part of §6.11 the fake needs)', () => {
  test('pdflatex dumps up to \\begin{document}; xelatex up to the first font line; ctex classes and lualatex are out', () => {
    const pdf = splitPreamble('\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nx\n\\end{document}', 'pdflatex');
    expect(pdf).toMatchObject({ state: 'ok', dumpable: '\\documentclass{article}\n\\usepackage{amsmath}' });
    const xe = splitPreamble(tex('zh-ctex'), 'xelatex');
    expect(xe.state).toBe('ok');
    expect(xe.state === 'ok' && xe.dumpable.includes('ctex')).toBe(false);
    expect(splitPreamble('\\documentclass{ctexart}\n\\begin{document}\n\\end{document}', 'pdflatex'))
      .toEqual({ state: 'disabled', hint: 'class_loads_fonts' });
    expect(splitPreamble('x', 'pdflatex')).toEqual({ state: 'disabled', hint: 'no_begin_document' });
    expect(splitPreamble('x', 'lualatex')).toEqual({ state: 'unsupported', hint: 'lualatex' });
    expect(loadsMemoize('\\usepackage[extract=perl]{memoize}')).toBe(true);
    expect(loadsMemoize('% \\usepackage{memoize}')).toBe(false);
  });
});
