// parseCompileLog (log.json), the engine-path mapping and the hint rules.

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { LOG_ENTRIES_MAX, LOG_PARSE_MAX_BYTES } from '../constants.ts';
import { DERIVED_MAIN_FILE, projectPathOf, resolveProjectFile } from './engine-paths.ts';
import { applyLogRules, LOG_RULES } from './log-rules.ts';
import LatexParser from './latex-log-parser.ts';
import { EMPTY_DOCUMENT_INFO, labtexInfo, pageCountOf, parseCompileLog, summarizeLog, withInfo } from './parse-log.ts';

const readLog = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

describe('projectPathOf', () => {
  test.each([
    ['/work/main.tex', 'main.tex', 'main.tex'],
    ['/work/./main.tex', 'main.tex', 'main.tex'],
    ['/work/paper/./sections/a.tex', 'paper/main.tex', 'paper/sections/a.tex'],
    ['./main.tex', 'paper/main.tex', 'paper/main.tex'],
    ['main.tex', 'main.tex', 'main.tex'],
    ['chapters/intro', 'main.tex', 'chapters/intro'],
    ['../shared/macros.tex', 'paper/main.tex', 'shared/macros.tex'],
    [`./${DERIVED_MAIN_FILE}`, 'paper/main.tex', 'paper/main.tex'],
    [`/work/${DERIVED_MAIN_FILE}`, 'thesis.tex', 'thesis.tex'],
  ])('%s (main %s) → %s', (enginePath, mainPath, expected) => {
    expect(projectPathOf(enginePath, mainPath)).toBe(expected);
  });

  test.each([
    ['/usr/local/texlive/2026/texmf-dist/tex/latex/base/article.cls'],
    ['/compile/main.tex'],
    ['/work'],
    ['../../etc/passwd'],
    ['  '],
  ])('%s is not a project path', enginePath => {
    expect(projectPathOf(enginePath, 'paper/main.tex')).toBeNull();
  });

  test('a derived main file elsewhere than the main directory is just a file', () => {
    expect(projectPathOf(`/work/other/${DERIVED_MAIN_FILE}`, 'main.tex')).toBe(`other/${DERIVED_MAIN_FILE}`);
  });

  test('resolveProjectFile tries <path>.tex second and ignores prototype keys', () => {
    const ids = { 'main.tex': 1, 'chapters/intro.tex': 2 };
    expect(resolveProjectFile('main.tex', ids)).toEqual({ path: 'main.tex', fileId: 1 });
    expect(resolveProjectFile('chapters/intro', ids)).toEqual({ path: 'chapters/intro.tex', fileId: 2 });
    expect(resolveProjectFile('toString', ids)).toBeNull();
    expect(resolveProjectFile('nope.tex', ids)).toBeNull();
  });
});

describe('parseCompileLog', () => {
  test('tectonic: the error points at main.tex:12 with its fileId, context and hint rule', () => {
    const { parsed, files } = parseCompileLog({ log: readLog('tectonic/error.log'), mainPath: 'main.tex', fileIds: { 'main.tex': 7 } });
    expect(parsed.errors).toBe(1);
    expect(parsed.entries[0]).toMatchObject({
      level: 'error', source: 'latex', message: 'Undefined control sequence.', path: 'main.tex', fileId: 7, line: 12,
      ruleId: 'hint_undefined_control_sequence',
    });
    expect(parsed.entries[0]!.content).toContain('l.12 \\undefinedcommand');
    expect(parsed.entries[0]!.raw).toContain('! Undefined control sequence.');
    expect(files).toContain('main.tex');
    expect(parsed.truncated).toBe(false);
  });

  test('TeX Live style ./paths are relative to the main file directory', () => {
    const log = [
      'This is pdfTeX, Version 3.141592653-2.6-1.40.27 (TeX Live 2026)',
      '(./main.tex (./sections/intro.tex',
      './sections/intro.tex:3: Undefined control sequence.',
      'l.3 \\foo',
      '         ',
      'The control sequence at the end of the top line',
      'of your error message was never \\def\'ed.',
      '',
      ')',
      'LaTeX Warning: Citation `x\' on page 1 undefined on input line 9.',
      '',
      'Overfull \\hbox (1.0pt too wide) in paragraph at lines 11--12',
      ')',
    ].join('\n');
    const { parsed } = parseCompileLog({ log, mainPath: 'paper/main.tex', fileIds: { 'paper/main.tex': 1, 'paper/sections/intro.tex': 2 } });
    expect(parsed.entries.map(e => [e.level, e.path, e.fileId, e.line])).toEqual([
      ['error', 'paper/sections/intro.tex', 2, 3],
      ['warning', 'paper/main.tex', 1, 9],
      ['typesetting', 'paper/main.tex', 1, 11],
    ]);
    expect([parsed.errors, parsed.warnings, parsed.typesetting]).toEqual([1, 1, 1]);
  });

  test('missing glyphs warn once per font and source file, including wrapped XeTeX lines', () => {
    const first = 'Missing character: There is no 随 (U+968F) in font [lmroman12-bold]:mapping=tex-\ntext;!';
    const second = 'Missing character: There is no 便 (U+4FBF) in font [lmroman12-bold]:mapping=tex-\ntext;!';
    const body = 'Missing character: There is no 你 (U+4F60) in font [lmroman10-regular]!';
    const log = ['(main.tex', first, second, body, '(part.tex', body, ')', ')'].join('\n');
    const { parsed } = parseCompileLog({ log, mainPath: 'main.tex', fileIds: { 'main.tex': 1, 'part.tex': 2 } });
    expect(parsed).toMatchObject({ errors: 0, warnings: 3 });
    expect(parsed.entries.map(e => e.fileId)).toEqual([1, 1, 2]);
    expect(parsed.entries[0]).toMatchObject({
      level: 'warning', ruleId: 'hint_missing_character_there_is_no_in_font', line: null,
      message: first.replace('\n', ''), raw: [first, second].map(s => s.replace('\n', '')).join('\n'),
    });
  });

  test('distribution files keep their path and get no fileId', () => {
    const { parsed } = parseCompileLog({ log: readLog('overleaf/biber-warnings.log'), mainPath: 'main.tex', fileIds: { 'main.tex': 1 } });
    const first = parsed.entries[0]!;
    expect(first.path).toBe('/usr/local/texlive/2013/texmf-dist/tex/latex/biblatex/biblatex.sty');
    expect(first.fileId).toBeNull();
  });

  test('errors sort before warnings before typesetting; the order inside a level is the log order', () => {
    const { parsed } = parseCompileLog({ log: readLog('overleaf/errors.log'), mainPath: 'main.tex' });
    const levels = parsed.entries.map(e => e.level);
    expect(levels).toEqual([...levels].sort((a, b) => ['error', 'warning', 'typesetting'].indexOf(a) - ['error', 'warning', 'typesetting'].indexOf(b)));
    expect(parsed.errors).toBe(7);   // duplicates ignored, as Overleaf's front end does
    expect(parsed.entries.filter(e => e.level === 'error').map(e => e.line)).toEqual([29, 30, 30, 30, 46, 46, 46]);
  });

  test('BibTeX entries come from the .blg, with source bibtex and the .bib path', () => {
    const { parsed } = parseCompileLog({
      log: readLog('tectonic/refs-bib.log'), blg: readLog('overleaf/bibtex.blg'), mainPath: 'main.tex', fileIds: { 'main.tex': 1, 'references.bib': 3 },
    });
    const bib = parsed.entries.filter(e => e.source === 'bibtex');
    expect(bib.filter(e => e.level === 'error')).toHaveLength(7);
    expect(bib.filter(e => e.level === 'warning')).toHaveLength(6);
    expect(bib[0]).toMatchObject({ level: 'error', path: 'references.bib', fileId: 3, line: 196 });
    // Two LaTeX warnings (citation, undefined references) + six BibTeX warnings.
    expect(parsed.warnings).toBe(8);
    expect(parsed.errors).toBe(7);
  });

  test('a Biber .blg gives source biber; an unrecognised .blg is ignored', () => {
    const biber = parseCompileLog({ log: null, blg: readLog('overleaf/biber.blg'), mainPath: 'main.tex' }).parsed;
    expect(biber.entries.every(e => e.source === 'biber')).toBe(true);
    expect([biber.errors, biber.warnings]).toEqual([1, 2]);
    const junk = parseCompileLog({ log: null, blg: 'not a blg', mainPath: 'main.tex' }).parsed;
    expect(junk.entries).toEqual([]);
  });

  test('Overleaf cascade suppression and newMessage apply', () => {
    const log = [
      'x',
      '(./main.tex',
      "./main.tex:5: LaTeX Error: `\\end{itemize}' expected but found `\\end{enumerate}'.",
      'l.5 \\end{enumerate}',
      '',
      "./main.tex:9: LaTeX Error: Found `\\end{itemize}' without corresponding \\begin.",
      'l.9 \\end{itemize}',
      '',
      ')',
    ].join('\n');
    const { parsed } = parseCompileLog({ log, mainPath: 'main.tex' });
    expect(parsed.entries.map(e => [e.ruleId, e.message])).toEqual([
      ['hint_mismatched_environment2', 'LaTeX Error: environments do not match: \\begin{itemize} ... \\end{enumerate}'],
    ]);
    expect(parsed.errors).toBe(1);
  });

  test('more than 4 MiB of log: only the first 4 MiB are parsed and truncated is set', () => {
    const filler = 'x'.repeat(78) + '\n';
    const head = '(./main.tex\n./main.tex:1: Undefined control sequence.\nl.1 \\a\n\n';
    const big = head + filler.repeat(Math.ceil(LOG_PARSE_MAX_BYTES / filler.length) + 10) + './main.tex:2: Late error.\nl.2 \\b\n\n';
    const { parsed } = parseCompileLog({ log: big, mainPath: 'main.tex', rawBytes: big.length });
    expect(parsed.truncated).toBe(true);
    expect(parsed.rawBytes).toBe(big.length);
    expect(parsed.entries.map(e => e.line)).toEqual([1]);
  });

  test('at most LOG_ENTRIES_MAX entries, info kept, counts unchanged', () => {
    const lines = ['x', '(./main.tex'];
    for (let i = 1; i <= LOG_ENTRIES_MAX + 20; i++) lines.push(`Overfull \\hbox (${i}.0pt too wide) in paragraph at lines ${i}--${i}`);
    lines.push(')');
    const info = labtexInfo('预编译导言区已失效，本次未使用');
    const { parsed } = parseCompileLog({ log: lines.join('\n'), mainPath: 'main.tex', info: [info] });
    expect(parsed.entries).toHaveLength(LOG_ENTRIES_MAX);
    expect(parsed.typesetting).toBe(LOG_ENTRIES_MAX + 20);
    expect(parsed.entries.at(-1)).toEqual(info);
    expect(withInfo(parsed, [labtexInfo('second')]).entries.slice(-2).map(e => e.message)).toEqual(['预编译导言区已失效，本次未使用', 'second']);
  });

  test('summary view empties raw and keeps everything else', () => {
    const { parsed } = parseCompileLog({ log: readLog('tectonic/error.log'), mainPath: 'main.tex' });
    const summary = summarizeLog(parsed);
    expect(summary.entries.every(e => e.raw === '')).toBe(true);
    expect(summary.entries.map(e => ({ ...e, raw: '' }))).toEqual(parsed.entries.map(e => ({ ...e, raw: '' })));
    expect([summary.errors, summary.warnings, summary.typesetting]).toEqual([parsed.errors, parsed.warnings, parsed.typesetting]);
  });

  test('no log at all', () => {
    expect(parseCompileLog({ log: null, mainPath: 'main.tex' }).parsed).toEqual({
      entries: [], errors: 0, warnings: 0, typesetting: 0, truncated: false, rawBytes: 0,
    });
  });
});

describe('pageCountOf', () => {
  test.each([
    ['Output written on output.pdf (14 pages, 123456 bytes).', 14],
    ['Output written on output.pdf (1 page, 952 bytes).', 1],
    ['Output written on main.xdv (1 page, 952 bytes).', 1],
    ['No pages of output.', null],
    ['', null],
  ])('%s → %s', (log, n) => {
    expect(pageCountOf(`This is TeX\n${log}\nTranscript written on output.log.\n`)).toBe(n);
  });

  test('tectonic logs', () => {
    expect(pageCountOf(readLog('tectonic/multi-file.log'))).toBe(1);
    expect(pageCountOf(readLog('tectonic/error.log'))).toBeNull();
  });
});

describe('log rules', () => {
  test('every rule id is unique enough to translate and every regex compiles without the global flag', () => {
    expect(LOG_RULES.length).toBe(225);
    for (const r of LOG_RULES) {
      expect(r.ruleId).toMatch(/^hint_[a-z0-9_]+$/);
      expect(r.regexToMatch.global).toBe(false);
    }
  });

  test('first matching rule wins', () => {
    const [e] = applyLogRules([{ message: 'Undefined control sequence.' } as { message: string; ruleId?: string }]);
    expect(e!.ruleId).toBe('hint_undefined_control_sequence');
  });
});

// Final review (server #5, #6): TeX Live 2026 pdflatex logs, shell escape off, cut to the lines that matter.
const TL_HEAD = [
  'This is pdfTeX, Version 3.141592653-2.6-1.40.27 (TeX Live 2026) (preloaded format=pdflatex 2026.10.1)  19 OCT 2026 04:50',
  ' restricted \\write18 enabled.',
  '**main.tex',
  '(./main.tex',
  'LaTeX2e <2025-11-01>',
  '(/usr/local/texlive/2026/texmf-dist/tex/latex/epstopdf-pkg/epstopdf-base.sty',
  'Package: epstopdf-base 2020-01-24 v2.11 Base part for package epstopdf',
  '',
  '',
  'Package epstopdf Warning: Shell escape feature is not enabled.',
  '',
  "Package epstopdf-base Info: Redefining graphics rule for `.eps' on input line 4",
  '85.',
  ')',
];

describe('labtex additions to the parsed log', () => {
  test("epstopdf's shell-escape warning is dropped: a clean graphicx paper has 0 warnings", () => {
    const log = [...TL_HEAD, '[1] (./output.aux) )', 'Output written on output.pdf (1 page, 11866 bytes).', ''].join('\n');
    expect(new LatexParser(log, { ignoreDuplicates: true }).parse().warnings).toHaveLength(1);   // the raw parser sees it
    const { parsed } = parseCompileLog({ log, mainPath: 'main.tex' });
    expect(parsed).toMatchObject({ entries: [], errors: 0, warnings: 0 });
  });

  test('an empty body explains itself; a build that failed with errors does not get the hint', () => {
    const empty = [...TL_HEAD, '(./output.aux) )', 'No pages of output.', ''].join('\n');
    const { parsed } = parseCompileLog({ log: empty, mainPath: 'main.tex' });
    expect(parsed.entries).toEqual([labtexInfo(EMPTY_DOCUMENT_INFO)]);
    expect([parsed.errors, parsed.warnings]).toEqual([0, 0]);
    expect(parseCompileLog({ log: readLog('tectonic/error.log'), mainPath: 'main.tex' }).parsed.entries.map(e => e.message))
      .not.toContain(EMPTY_DOCUMENT_INFO);
  });
});
