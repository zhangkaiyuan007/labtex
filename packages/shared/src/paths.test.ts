import { describe, expect, it } from 'vitest';
import {
  basename, checkPath, classifyFile, dirname, extname, isGitDirName, isReservedPath, isTextName, isWithin, joinPath, mainDirOf,
  normalizePath, PATH_PROBLEM_MESSAGES, validatePath, type PathProblem,
} from './paths.ts';

describe('validatePath', () => {
  it.each([
    'main.tex', 'chapters/intro.tex', 'a b/c d.tex', '中文/图 1.png', '.latexmkrc', 'output.pdf', 'Fig.PNG',
    // git's own names only as whole segments: these are ordinary files for git too
    '.gitignore', '.gitattributes', '.gitmodules', 'git~2/x.tex', 'a.git', 'my.git/x', '.git2', '.github/ci.yml',
    'می\u200cخواهم.tex', 'notes-\u{1f469}\u200d\u{1f4bb}.md',          // ZWNJ in Persian, ZWJ in an emoji sequence
    Array.from({ length: 10 }, (_, i) => `d${i}`).join('/'),
    'a'.repeat(128), `${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(100)}/${'d'.repeat(100)}/${'e'.repeat(100)}/f234567`,
  ])('accepts %j', p => {
    expect(validatePath(p)).toBe(null);
  });

  const bad: Array<[string, PathProblem]> = [
    ['', 'empty'],
    ['/etc/passwd', 'absolute'],
    ['a//b', 'empty_segment'],
    ['a/', 'empty_segment'],
    ['./a', 'dot_segment'],
    ['a/../b', 'dot_segment'],
    ['..', 'dot_segment'],
    ['a\\b', 'backslash'],
    ['a\nb', 'control_char'],
    ['a\rb', 'control_char'],
    ['a\0b', 'control_char'],
    ['a\tb', 'control_char'],
    ['a\u007fb', 'control_char'],
    ['a\u0085b', 'control_char'],
    ['a\u2028b', 'control_char'],
    ['a/\u202egnp.exe', 'control_char'],     // RLO: displays as 'a/exe.png'
    ['a/\u2066x\u2069.tex', 'control_char'],
    ['a\u200eb', 'control_char'],
    ['a\u061cb', 'control_char'],
    ['a/\u200b', 'control_char'],            // looks like 'a/'
    ['a/\ufeff.tex', 'control_char'],
    ['a\u2060b', 'control_char'],
    ['a\u00adb', 'control_char'],
    ['a\ud800b', 'malformed'],
    ['e\u0301.tex', 'malformed'],                      // not NFC; normalizePath fixes it
    ['a'.repeat(129), 'segment_too_long'],
    ['图'.repeat(43), 'segment_too_long'],             // 129 UTF-8 bytes in 43 characters
    [Array.from({ length: 5 }, () => 'x'.repeat(102)).join('/'), 'too_long'],   // 514 bytes
    [Array.from({ length: 11 }, (_, i) => `d${i}`).join('/'), 'too_deep'],
    // Segments git keeps for itself (is_ntfs_dotgit): fast-import refuses them, so no snapshot could hold them.
    ['.git', 'git_dir'],
    ['.git/config', 'git_dir'],
    ['a/.GIT/x.tex', 'git_dir'],
    ['.git./x', 'git_dir'],
    ['.git /x', 'git_dir'],
    ['.git. . /x', 'git_dir'],
    ['git~1/x', 'git_dir'],
    ['GIT~1', 'git_dir'],
    ['.git:x', 'git_dir'],
    ['sub/.git', 'git_dir'],                           // a submodule's .git file
  ];
  it.each(bad)('rejects %j as %s', (p, problem) => {
    expect(validatePath(p)).toBe(problem);
  });

  it('isGitDirName matches whole segments only, and the problem has a Chinese message', () => {
    expect(['.git', '.Git', '.git.', 'git~1', '.git:stream'].every(isGitDirName)).toBe(true);
    expect(['.gitignore', 'git', 'git~1x', 'x.git', '.git-crypt'].some(isGitDirName)).toBe(false);
    expect(checkPath('paper/.git/HEAD')).toEqual({ ok: false, problem: 'git_dir', message: PATH_PROBLEM_MESSAGES.git_dir });
    expect(PATH_PROBLEM_MESSAGES.git_dir).toMatch(/\.git/);
  });

  it('normalises to NFC and nothing else', () => {
    expect(normalizePath('e\u0301.tex')).toBe('\u00e9.tex');
    expect(normalizePath('a//b/')).toBe('a//b/');
    expect(checkPath('e\u0301.tex')).toEqual({ ok: true, path: '\u00e9.tex' });
    const r = checkPath('../x');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problem).toBe('dot_segment');
      expect(r.message).toMatch(/\.\./);
    }
  });
});

describe('path arithmetic', () => {
  it('splits and joins', () => {
    expect(dirname('a/b/c.tex')).toBe('a/b');
    expect(dirname('main.tex')).toBe('');
    expect(basename('a/b/c.tex')).toBe('c.tex');
    expect(basename('main.tex')).toBe('main.tex');
    expect(extname('a/Fig.PNG')).toBe('png');
    expect(extname('Makefile')).toBe('');
    expect(extname('.bashrc')).toBe('');
    expect(extname('archive.tar.gz')).toBe('gz');
    expect(joinPath('', 'x.tex')).toBe('x.tex');
    expect(joinPath('a/b', 'x.tex')).toBe('a/b/x.tex');
    expect(mainDirOf('paper/main.tex')).toBe('paper');
    expect(mainDirOf('main.tex')).toBe('');
    expect(mainDirOf(null)).toBe('');
  });

  it('tests containment on whole segments', () => {
    expect(isWithin('a/b.tex', 'a')).toBe(true);
    expect(isWithin('a', 'a')).toBe(true);
    expect(isWithin('ab/c.tex', 'a')).toBe(false);
    expect(isWithin('anything', '')).toBe(true);
  });
});

describe('isReservedPath', () => {
  it('reserves output.* directly in the main directory only', () => {
    expect(isReservedPath('output.pdf', '')).toBe(true);
    expect(isReservedPath('output.aux', '')).toBe(true);
    expect(isReservedPath('output.d/x.tex', '')).toBe(true);
    expect(isReservedPath('sub/output.pdf', '')).toBe(false);
    expect(isReservedPath('outputs.pdf', '')).toBe(false);
    expect(isReservedPath('output', '')).toBe(false);

    expect(isReservedPath('paper/output.log', 'paper')).toBe(true);
    expect(isReservedPath('output.log', 'paper')).toBe(false);
    expect(isReservedPath('paper/sub/output.log', 'paper')).toBe(false);
    expect(isReservedPath('paperx/output.log', 'paper')).toBe(false);
    expect(isReservedPath('paper', 'paper')).toBe(false);
  });

  it('reserves .labtex* segments everywhere', () => {
    expect(isReservedPath('.labtex-main.tex', '')).toBe(true);
    expect(isReservedPath('a/b/.labtexstate', 'paper')).toBe(true);
    expect(isReservedPath('.labtex/x', 'paper')).toBe(true);
    expect(isReservedPath('a/labtex.tex', '')).toBe(false);
  });

  it('reserves <mainDir>/latexmkrc unless the admin allows project latexmkrc', () => {
    expect(isReservedPath('latexmkrc', '')).toBe(true);
    expect(isReservedPath('paper/latexmkrc', 'paper')).toBe(true);
    expect(isReservedPath('latexmkrc', 'paper')).toBe(false);
    expect(isReservedPath('latexmkrc', '', { allowProjectLatexmkrc: true })).toBe(false);
    expect(isReservedPath('output.pdf', '', { allowProjectLatexmkrc: true })).toBe(true);
  });
});

describe('classifyFile', () => {
  const utf8 = (s: string) => new TextEncoder().encode(s);

  it('treats whitelisted, valid UTF-8, NUL-free, small files as text', () => {
    expect(classifyFile('main.tex', utf8('\\documentclass{article} % 中文'))).toBe('text');
    expect(classifyFile('refs.BIB', utf8('@book{x}'))).toBe('text');
    expect(classifyFile('analysis.Rnw', utf8('x'))).toBe('text');
    expect(classifyFile('paper/latexmkrc', utf8('$pdf_mode = 1;'))).toBe('text');
    expect(classifyFile('empty.txt', new Uint8Array())).toBe('text');
  });

  it('treats everything else as binary', () => {
    expect(classifyFile('fig.png', utf8('not really a png'))).toBe('binary');
    expect(classifyFile('README', utf8('no extension'))).toBe('binary');
    expect(classifyFile('main.tex', new Uint8Array([0x5c, 0x00, 0x41]))).toBe('binary');
    expect(classifyFile('main.tex', new Uint8Array([0xff, 0xfe, 0x41]))).toBe('binary');
    expect(classifyFile('main.tex', new Uint8Array([0xe4, 0xb8]))).toBe('binary');   // truncated sequence
  });

  it('honours the size limit (default 4 MiB)', () => {
    expect(classifyFile('big.tex', utf8('x'.repeat(11)), 10)).toBe('binary');
    expect(classifyFile('ok.tex', utf8('x'.repeat(10)), 10)).toBe('text');
    expect(classifyFile('big.tex', new Uint8Array(4 * 1024 * 1024 + 1).fill(0x41))).toBe('binary');
    expect(classifyFile('ok.tex', new Uint8Array(4 * 1024 * 1024).fill(0x41))).toBe('text');
  });

  it('knows the text extensions by name', () => {
    expect(isTextName('a/b.sty')).toBe(true);
    expect(isTextName('b.pdf')).toBe(false);
  });
});
