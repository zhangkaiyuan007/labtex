// The Overleaf log parser tests, ported to vitest, plus labtex's additions (tectonic logs, path mapping).
//
// The first describe block is ported from Overleaf: services/web/test/frontend/ide/log-parser/logParserTests.js
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0; the fixtures in fixtures/overleaf/
// are Overleaf's services/web/test/frontend/helpers/fixtures/logs/*. Changes: chai → vitest expect, and
// the line of a file:line: error is a number (labtex's parser normalises it; Overleaf kept '1').

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import BibLogParser from './bib-log-parser.ts';
import LatexLogParser, { type LatexParserOptions } from './latex-log-parser.ts';

const readLog = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const parseLatexLog = (name: string, opts: LatexParserOptions = {}) => new LatexLogParser(readLog(`overleaf/${name}`), opts).parse();

describe('logParser (ported from Overleaf)', () => {
  test('should parse errors', () => {
    const { errors } = parseLatexLog('errors.log', { ignoreDuplicates: true });
    expect(errors.map(e => [e.line, e.message])).toEqual([
      [29, 'Undefined control sequence.'],
      [30, 'LaTeX Error: \\begin{equation} on input line 28 ended by \\end{equaion}.'],
      [30, 'Missing $ inserted.'],
      [30, 'Display math should end with $$.'],
      [46, 'Extra }, or forgotten \\right.'],
      [46, 'Missing \\right. inserted.'],
      [46, 'Missing } inserted.'],
    ]);
  });

  test('should parse Badbox errors', () => {
    const { typesetting } = parseLatexLog('bad-boxes.log');
    expect(typesetting.map(e => [e.line, e.message])).toEqual([
      [9, 'Overfull \\hbox (29.11179pt too wide) in paragraph at lines 9--10'],
      [11, 'Underfull \\hbox (badness 10000) in paragraph at lines 11--13'],
      [27, 'Overfull \\vbox (12.00034pt too high) detected at line 27'],
      [46, 'Underfull \\vbox (badness 10000) detected at line 46'],
      [54, 'Underfull \\hbox (badness 10000) in paragraph at lines 54--55'],
      [58, 'Underfull \\hbox (badness 10000) in paragraph at lines 58--60'],
    ]);
  });

  test('should parse Warnings', () => {
    const { warnings } = parseLatexLog('warnings.log');
    const dir = 'compiles/d1585ce575dea4cab55f784a22a88652';
    expect(warnings.map(e => [e.line, e.message, e.file])).toEqual([
      [7, "Citation `Lambert:2010iw' on page 1 undefined on input line 7.", `${dir}/sections/introduction.tex`],
      [7, "Citation `Lambert:2010iw' on page 1 undefined on input line 7.", `${dir}/sections/introduction.tex`],
      [72, "Citation `Manton:2004tk' on page 3 undefined on input line 72.", `${dir}/sections/instantons.tex`],
      [108, "Citation `Atiyah1978' on page 4 undefined on input line 108.", `${dir}/sections/instantons.tex`],
      [176, "Citation `Dorey:1996hu' on page 5 undefined on input line 176.", `${dir}/sections/instantons.tex`],
      [3, "Citation `Manton1982' on page 8 undefined on input line 3.", `${dir}/sections/moduli_space_approximation.tex`],
      [21, "Citation `Weinberg:2006rq' on page 9 undefined on input line 21.", `${dir}/sections/moduli_space_approximation.tex`],
      [192, "Citation `Bak:1999sv' on page 12 undefined on input line 192.", `${dir}/sections/moduli_space_approximation.tex`],
      [9, "Citation `Peeters:2001np' on page 13 undefined on input line 9.", `${dir}/sections/dynamics_of_single_instanton.tex`],
      [27, "Citation `Osborn:1981yf' on page 15 undefined on input line 27.", `${dir}/sections/dynamics_of_two_instantons.tex`],
      [27, "Citation `Peeters:2001np' on page 15 undefined on input line 27.", `${dir}/sections/dynamics_of_two_instantons.tex`],
      [20, "Citation `Osborn:1981yf' on page 22 undefined on input line 20.", `${dir}/sections/appendices.tex`],
      [103, "Citation `Osborn:1981yf' on page 23 undefined on input line 103.", `${dir}/sections/appendices.tex`],
      [103, "Citation `Peeters:2001np' on page 23 undefined on input line 103.", `${dir}/sections/appendices.tex`],
      [352, "Citation `Peeters:2001np' on page 27 undefined on input line 352.", `${dir}/sections/appendices.tex`],
      // the logs display an additional summary error for undefined references
      [null, 'There were undefined references.', `${dir}/instantons.tex`],
    ]);
  });

  test('should parse Biber warnings', () => {
    const { warnings } = parseLatexLog('biber-warnings.log');
    expect(warnings.map(w => [w.line, w.message, w.file])).toEqual([
      [null, 'Package biblatex Warning: No "backend" specified, using Biber backend. To use BibTeX, load biblatex with the "backend=bibtex" option.',
        '/usr/local/texlive/2013/texmf-dist/tex/latex/biblatex/biblatex.sty'],
      [null, 'Package biblatex Warning: The following entry could not be found in the database: Missing3 Please verify the spelling and rerun LaTeX afterwards.', '/compile/output.bbl'],
      [null, 'Package biblatex Warning: The following entry could not be found in the database: Missing2 Please verify the spelling and rerun LaTeX afterwards.', '/compile/output.bbl'],
      [null, 'Package biblatex Warning: The following entry could not be found in the database: Missing1 Please verify the spelling and rerun LaTeX afterwards.', '/compile/output.bbl'],
    ]);
  });

  test('should parse Natbib warnings', () => {
    const { warnings } = parseLatexLog('natbib-warnings.log');
    expect(warnings.map(w => [w.line, w.message, w.file])).toEqual([
      [6, "Package natbib Warning: Citation `blah' on page 1 undefined on input line 6.", '/compile/main.tex'],
      [null, 'Package natbib Warning: There were undefined citations.', '/compile/main.tex'],
    ]);
  });

  test('should parse Geometry warnings', () => {
    const { warnings } = parseLatexLog('geometry-warnings.log');
    expect(warnings.map(w => [w.line, w.message, w.file])).toEqual([
      [null, "Package geometry Warning: Over-specification in `h'-direction. `width' (597.50787pt) is ignored.", '/compile/main.tex'],
      [null, "Package geometry Warning: Over-specification in `v'-direction. `height' (845.04684pt) is ignored.", '/compile/main.tex'],
    ]);
  });

  test('should parse Caption warnings', () => {
    const { warnings } = parseLatexLog('caption-warnings.log');
    expect(warnings.map(w => [w.line, w.message, w.file])).toEqual([
      [null, 'Package caption Warning: Unsupported document class (or package) detected, usage of the caption package is not recommended. See the caption package documentation for explanation.',
        '/usr/local/texlive/2014/texmf-dist/tex/latex/caption/caption.sty'],
      [46, "Package caption Warning: The option `hypcap=true' will be ignored for this particular \\caption on input line 46. See the caption package documentation for explanation.",
        '/compile/main.tex'],
    ]);
  });

  test('should parse Runaway Arguments', () => {
    const { errors } = parseLatexLog('runaway-arguments.log');
    expect(errors.map(e => [e.line, e.message, e.file])).toEqual([
      [null, 'Runaway argument?', '/compile/runaway_argument.tex'],
      [null, 'Emergency stop.', '/compile/runaway_argument.tex'],
    ]);
  });

  test('should parse filenames', () => {
    const { errors, warnings, typesetting } = parseLatexLog('filenames.log');
    expect(errors.map(e => [e.line, e.message, e.file])).toEqual([
      [1, 'Undefined control sequence.', '/compile/a folder with spaces/a subfolder with spaces/a subsubfolder with spaces/another file with spaces.tex'],
    ]);
    expect(warnings.map(w => [w.line, w.message, w.file])).toEqual([
      [9, "Citation `Peeters:2001np' on page 13 undefined on input line 9.", '/compile/main'],
    ]);
    expect(typesetting.map(e => [e.line, e.message, e.file])).toEqual([
      [123, 'Overfull \\hbox (4.56pt too wide) in paragraph at lines 123--456', '/compile/otherfile'],
    ]);
  });

  test('should perform file line error parsing', () => {
    const { errors } = parseLatexLog('file-line-error.log');
    expect(errors.map(e => [e.line, e.message, e.file])).toEqual([
      // Overleaf: '1' (string); labtex normalises line numbers to numbers.
      [1, 'Undefined control sequence.', '/compile/a folder with spaces/a subfolder with spaces/a subsubfolder with spaces/another file with spaces.tex'],
    ]);
  });

  test('should perform more complex file line error parsing', () => {
    const { errors } = parseLatexLog('file-line-error-2.log');
    expect(errors.map(e => [e.line, e.message, e.file])).toEqual([
      [1, 'Misplaced alignment tab character &.', './acks/name.tex'],
      [14, 'Misplaced alignment tab character &.', './main.tex'],
    ]);
  });

  test('should ignore duplicates', () => {
    // duplicates included
    const { errors } = parseLatexLog('errors.log');
    expect(errors.length).toBe(10);
    // duplicates excluded
    const { errors: errorsDeduplicated } = parseLatexLog('errors.log', { ignoreDuplicates: true });
    expect(errorsDeduplicated.length).toBe(7);
  });

  test('should get file paths', () => {
    const { errors } = parseLatexLog('errors.log');
    for (const error of errors) expect(error.file).toBe('compiles/dff0c37d892f346e58fc14975a16bf69/sections/appendices.tex');
    const { all: badBoxesErrors } = parseLatexLog('bad-boxes.log');
    for (const error of badBoxesErrors) expect(error.file).toBe('compiles/b6cf470376785e64ad84c57e3296c912/logs/bad-boxes.tex');
  });

  test('should parse a typical biber .blg file', () => {
    const result = new BibLogParser(readLog('overleaf/biber.blg'), {}).parse();
    expect(typeof result).toBe('object');
    expect(result.all.length).toBe(14);
    expect(result.errors.length).toBe(1);
    expect(result.warnings.length).toBe(2);
    const error = result.errors[0]!;
    expect(error.level).toBe('error');
    expect(error.line).toBe(8);   // Overleaf: '8'
    expect(error.file).toBe('bibliography.bib');
    expect(error.message).toBe('syntax error: at end of input, expected end of entry ("}" or ")") (skipping to next "@")');
  });

  test('should parse a biber .blg file with CRLF line endings', () => {
    const result = new BibLogParser(readLog('overleaf/biber.blg').replace(/\n/g, '\r\n'), {}).parse();
    expect(result.all.length).toBe(14);
    expect(result.errors.length).toBe(1);
    expect(result.warnings.length).toBe(2);
  });

  test('should throw an error when non-biblog passed to BibLogParser', () => {
    expect(() => new BibLogParser(readLog('overleaf/caption-warnings.log'), {}).parse()).toThrow();
  });

  test('should throw an error when empty string passed to BibLogParser', () => {
    expect(() => new BibLogParser('', {}).parse()).toThrow();
  });

  test('should throw an error when non-string passed to BibLogParser', () => {
    expect(() => new BibLogParser({ a: 1 } as unknown as string, {})).toThrow();
  });

  test('should parse a typical bibtex .blg file', () => {
    const result = new BibLogParser(readLog('overleaf/bibtex.blg'), {}).parse();
    expect(typeof result).toBe('object');
    expect(result.all.length).toBe(13);

    expect(result.warnings.length).toBe(6);
    const firstWarning = result.warnings[0]!;
    expect(firstWarning.file).toBe('references.bib');
    expect(firstWarning.line).toBe(152);   // Overleaf: '152'
    expect(firstWarning.level).toBe('warning');
    expect(firstWarning.message).toBe('string name "something" is undefined');

    expect(result.warnings[2]!.message).toBe("can't use both author and editor fields in Binney87");

    expect(result.errors.length).toBe(7);
    const firstError = result.errors[0]!;
    expect(firstError.file).toBe('references.bib');
    expect(firstError.line).toBe(196);   // Overleaf: '196'
    expect(firstError.level).toBe('error');
    expect(firstError.message.indexOf("I was expecting a `,' or a `}'")).toBe(0);
    expect(firstError.message.indexOf('(Error may have been on previous line)') > 0).toBe(true);
    const crossReferenceError = result.errors[5]!;
    expect(crossReferenceError.level).toBe('error');
    expect(crossReferenceError.message.indexOf('A bad cross reference')).toBe(0);
    const styleError = result.errors[6]!;
    expect(styleError.level).toBe('error');
    expect(styleError.message.indexOf("I couldn't open style file aa.bst")).toBe(0);
  });

  // https://github.com/overleaf/overleaf/issues/1023
  test('should parse logs from issue 1023', () => {
    const { errors, warnings } = parseLatexLog('open-source-issue-1023.log');
    expect(errors.map(x => [x.line, x.message, x.file])).toEqual([
      [38, 'Package PACKAGE Error: TEXT PackageError.', './main.tex'],
      [45, 'Class PACKAGE Error: TEXT ClassError.', './main.tex'],
      [53, 'LaTeX Error: TEXT @latex@error.', './main.tex'],
      [72, 'Package PACKAGE Error: TEXT msg_error package', './main.tex'],
      [84, 'Class PACKAGE Error: TEXT msg_error class', './main.tex'],
      [97, 'LaTeX3 Error: TEXT msg_error latex3', './main.tex'],
      [6, 'Critical LaTeX3 Error: TEXT msg_critical latex3', './output-critical.tex'],
      [133, 'Missing character: There is no 3 ("33) in font nullfont.', './main.tex'],
    ]);
    expect(warnings.map(x => [x.line, x.message, x.file])).toEqual([
      [37, 'Package PACKAGE Warning: TEXT PackageWarning on input line 37.', './main.tex'],
      [44, 'Class PACKAGE Warning: TEXT ClassWarning on input line 44.', './main.tex'],
      [52, 'TEXT @latex@warning on input line 52.', './main.tex'],
      [58, 'TEXT @font@warning on input line 58.', './main.tex'],
      [null, 'Package PACKAGE Warning: TEXT msg_warning package', './main.tex'],
      [null, 'Class PACKAGE Warning: TEXT msg_warning class', './main.tex'],
      [null, 'TEXT msg_warning latex3', './main.tex'],
      [null, "File `output-critical' already exists on the system.", './main.tex'],
    ]);
  });

  test('should parse errors without blank lines between them', () => {
    const { errors, warnings } = parseLatexLog('undefined-control-sequence.log');
    expect(warnings).toEqual([]);
    expect(errors.map(x => [x.line, x.message, x.file])).toEqual([
      [3, 'Undefined control sequence.', './main.tex'],
      [4, 'Undefined control sequence.', './main.tex'],
      [5, 'Undefined control sequence.', './main.tex'],
      [5, 'LaTeX Error: Illegal character in array arg.', './main.tex'],
      [5, 'LaTeX Error: Illegal character in array arg.', './main.tex'],
      [6, 'Undefined control sequence.', './main.tex'],
      [7, 'Undefined control sequence.', './main.tex'],
      [8, 'Undefined control sequence.', './main.tex'],
      [8, 'LaTeX Error: Illegal character in array arg.', './main.tex'],
      [8, 'LaTeX Error: Illegal character in array arg.', './main.tex'],
    ]);
  });

  test('should not unwrap errors into previous line', () => {
    const { errors, warnings } = parseLatexLog('lncs-undefined-control-sequence.log');
    expect(warnings).toEqual([]);
    expect(errors.map(x => [x.line, x.message, x.file])).toEqual([[102, 'Undefined control sequence.', './main.tex']]);
  });
});

describe('labtex additions to the parser', () => {
  test("tectonic's bare file stack: (main.tex, (chapters/intro) and an error inside main.tex", () => {
    const r = new LatexLogParser(readLog('tectonic/error.log'), { ignoreDuplicates: true }).parse();
    expect(r.errors.map(e => [e.line, e.message, e.file])).toEqual([[12, 'Undefined control sequence.', 'main.tex']]);
    expect(r.files.map(f => f.path)).toEqual(['main.tex']);
    const multi = new LatexLogParser(readLog('tectonic/multi-file.log')).parse();
    expect(multi.errors).toEqual([]);
    const paths = (files: typeof multi.files): string[] => files.flatMap(f => [f.path, ...paths(f.files)]);
    expect(paths(multi.files)).toEqual(expect.arrayContaining(['main.tex', 'article.cls', 'size10.clo', 'chapters/intro', 'main.aux']));
  });

  test('bare names without a TeX extension are not files (parentheses in prose stay balanced)', () => {
    const log = [
      'This is pdfTeX',
      '(./main.tex (see the transcript file for additional information) (hyperref) e.g. (3.2)',
      'LaTeX Warning: Reference `x\' on page 1 undefined on input line 4.',
      ')',
      'Output written on output.pdf (2 pages, 1234 bytes).',
    ].join('\n');
    const r = new LatexLogParser(log).parse();
    expect(r.warnings.map(w => [w.line, w.file])).toEqual([[4, './main.tex']]);
    expect(r.files.map(f => f.path)).toEqual(['./main.tex']);
  });

  test('a bare `name.tex:12:` error line is a file:line error', () => {
    const r = new LatexLogParser('x\nmain.tex:12: Undefined control sequence.\nl.12 \\foo\n\n').parse();
    expect(r.errors.map(e => [e.file, e.line, e.message])).toEqual([['main.tex', 12, 'Undefined control sequence.']]);
  });

  test('a package name with regex metacharacters does not break multi-line warnings', () => {
    const log = 'x\nPackage a+b Warning: first part\n(a+b)                second part on input line 9.\n\n';
    const r = new LatexLogParser(log).parse();
    expect(r.warnings.map(w => [w.line, w.message])).toEqual([[9, 'Package a+b Warning: first part second part on input line 9.']]);
  });

  test('a tectonic .blg (missing style file) is parsed as BibTeX errors', () => {
    const r = new BibLogParser(readLog('tectonic/refs-bib.blg')).parse();
    expect(r.source).toBe('bibtex');
    expect(r.errors.map(e => [e.file, e.line, e.message.split('\n')[0]])).toEqual([['main.aux', 3, "I couldn't open style file plain.bst"]]);
  });
});
