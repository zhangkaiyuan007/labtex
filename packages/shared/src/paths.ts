// Project file paths (ARCH §3.4): normalisation, validation, reserved names and the text/binary rule.
// The API rejects bad paths up front; the worker re-checks them before touching its work directory, and
// git fast-import, zip export and the compile sandbox all rely on these rules holding.

import { DEFAULT_RUNTIME_SETTINGS } from './settings.ts';
import type { FileKind } from './types.ts';

export const PATH_MAX_BYTES = 512;
export const PATH_SEGMENT_MAX_BYTES = 128;
export const PATH_MAX_DEPTH = 10;

/** Extensions (lower-case, without the dot) whose files may be text. A bare `latexmkrc` counts too. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'tex', 'bib', 'sty', 'cls', 'bst', 'bbx', 'cbx', 'dbx', 'lbx', 'def', 'cfg', 'clo', 'fd', 'ldf', 'ltx', 'dtx', 'ins',
  'txt', 'md', 'tikz', 'pgf', 'csv', 'dat', 'json', 'yml', 'yaml', 'rnw', 'lua', 'latexmkrc',
]);

// ---------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------

export type PathProblem =
  | 'empty'             // '' after normalisation
  | 'absolute'          // starts with '/'
  | 'empty_segment'     // 'a//b', or a trailing '/'
  | 'dot_segment'       // '.' or '..' as a segment
  | 'backslash'
  | 'control_char'      // NUL, CR, LF, other C0/C1 controls, DEL, U+2028/U+2029
  | 'malformed'         // lone UTF-16 surrogate (not encodable as UTF-8) or not NFC
  | 'segment_too_long'  // > 128 UTF-8 bytes
  | 'too_long'          // > 512 UTF-8 bytes
  | 'too_deep'          // > 10 segments
  | 'git_dir';          // a segment git keeps for itself: `.git`, `.GIT`, `.git.`, `git~1`, `.git:x` (isGitDirName)

/** User-facing messages (shown in 422 responses and file-tree dialogs). */
export const PATH_PROBLEM_MESSAGES: Readonly<Record<PathProblem, string>> = {
  empty: '路径不能为空',
  absolute: '路径不能以 / 开头',
  empty_segment: '路径里不能有空的部分（连续的 / 或结尾的 /）',
  dot_segment: '路径里不能有 . 或 ..',
  backslash: '路径里不能有 \\',
  control_char: '路径里不能有换行、控制字符或不可见的格式字符',
  malformed: '路径包含无效的字符',
  segment_too_long: `文件名或文件夹名不能超过 ${PATH_SEGMENT_MAX_BYTES} 字节`,
  too_long: `路径不能超过 ${PATH_MAX_BYTES} 字节`,
  too_deep: `文件夹不能超过 ${PATH_MAX_DEPTH} 层`,
  git_dir: '不能用 .git（或 .GIT、git~1 这类同义的写法）作文件名或文件夹名',
};

/**
 * A segment git treats as its own directory: `.git` or the NTFS short name `git~1`, any case, followed only by
 * dots or spaces (Windows drops those) or by `:` (an NTFS stream). This is is_ntfs_dotgit() in git's path.c,
 * which git applies on every platform by default (core.protectNTFS): fast-import refuses such a path, so a file
 * there could never be in a snapshot. `.gitignore`, `.gitattributes`, `.gitmodules` and `git~2` are fine.
 */
const GIT_DIR_SEGMENT_RE = /^(?:\.git|git~1)[. ]*(?::|$)/i;

/** True for a path segment git keeps for itself (see GIT_DIR_SEGMENT_RE); validatePath reports it as 'git_dir'. */
export function isGitDirName(segment: string): boolean {
  return GIT_DIR_SEGMENT_RE.test(segment);
}

// C0 and C1 controls, DEL, the Unicode line/paragraph separators (line breaks too), and the invisible
// format characters (\p{Cf}): bidi overrides and isolates (U+202A–202E, U+2066–2069, which make
// 'a/\u202Egnp.exe' display as 'a/exe.png'), LRM/RLM/ALM, zero-width space, word joiner, BOM, soft hyphen.
// ZWNJ and ZWJ (U+200C, U+200D) stay allowed: real scripts (Persian, Indic) and emoji sequences need them.
const CONTROL_RE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\u2028\u2029]/u;
const utf8 = new TextEncoder();

/**
 * NFC-normalises a path. That is the only rewrite: everything else that is wrong with a path (leading
 * '/', '..', '//', trailing '/') is reported by validatePath rather than silently "fixed", so a client
 * never ends up writing somewhere other than where it asked.
 */
export function normalizePath(path: string): string {
  return path.normalize('NFC');
}

/** Checks a path against §3.4. Returns the first problem found, or null for a valid path. */
export function validatePath(path: string): PathProblem | null {
  if (path === '') return 'empty';
  if (!path.isWellFormed() || path.normalize('NFC') !== path) return 'malformed';
  if (path.startsWith('/')) return 'absolute';
  if (path.includes('\\')) return 'backslash';
  if (CONTROL_RE.test(path)) return 'control_char';
  const segments = path.split('/');
  if (segments.length > PATH_MAX_DEPTH) return 'too_deep';
  for (const s of segments) {
    if (s === '') return 'empty_segment';
    if (s === '.' || s === '..') return 'dot_segment';
    if (isGitDirName(s)) return 'git_dir';
    if (utf8.encode(s).length > PATH_SEGMENT_MAX_BYTES) return 'segment_too_long';
  }
  if (utf8.encode(path).length > PATH_MAX_BYTES) return 'too_long';
  return null;
}

/** normalizePath + validatePath in one step, for request handlers. */
export function checkPath(raw: string): { ok: true; path: string } | { ok: false; problem: PathProblem; message: string } {
  const path = normalizePath(raw);
  const problem = validatePath(path);
  return problem === null ? { ok: true, path } : { ok: false, problem, message: PATH_PROBLEM_MESSAGES[problem] };
}

// ---------------------------------------------------------------------------------------------------
// Path arithmetic on valid paths ('/'-separated, no leading or trailing '/'; '' is the project root)
// ---------------------------------------------------------------------------------------------------

/** 'a/b/c.tex' → 'a/b'; 'main.tex' → ''. */
export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** 'a/b/c.tex' → 'c.tex'. */
export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Lower-cased extension without the dot: 'Fig.PNG' → 'png'; 'Makefile', '.bashrc' → ''. */
export function extname(path: string): string {
  const name = basename(path);
  const i = name.lastIndexOf('.');
  return i <= 0 ? '' : name.slice(i + 1).toLowerCase();
}

/** Joins a directory ('' = root) and a relative path. */
export function joinPath(dir: string, rel: string): string {
  return dir === '' ? rel : `${dir}/${rel}`;
}

/** True when `path` is `dir` itself or lies anywhere below it ('' contains everything). */
export function isWithin(path: string, dir: string): boolean {
  return dir === '' || path === dir || path.startsWith(`${dir}/`);
}

/** Directory of the main file, i.e. the compile's working directory below /work ('' for the root). */
export function mainDirOf(mainPath: string | null): string {
  return mainPath === null ? '' : dirname(mainPath);
}

// ---------------------------------------------------------------------------------------------------
// Reserved names
// ---------------------------------------------------------------------------------------------------

/**
 * 保留名 (§3.4): rejected by the API and re-checked by the worker.
 *  - any segment starting with '.labtex' (the worker's own files, e.g. `.labtex-main.tex`);
 *  - `<mainDir>/output.*` — the build writes output.pdf, output.log, … into the main file's directory;
 *  - `<mainDir>/latexmkrc`, unless the admin enabled compile.allowProjectLatexmkrc.
 * A reserved name also reserves everything below it (a folder called `output.d` in mainDir is refused,
 * so are paths inside it).
 */
export function isReservedPath(path: string, mainDir: string, opts: { allowProjectLatexmkrc?: boolean } = {}): boolean {
  const segments = path.split('/');
  if (segments.some(s => s.startsWith('.labtex'))) return true;
  if (!isWithin(path, mainDir) || path === mainDir) return false;
  const first = segments[mainDir === '' ? 0 : mainDir.split('/').length] ?? '';
  if (first.startsWith('output.')) return true;
  return first === 'latexmkrc' && !(opts.allowProjectLatexmkrc ?? DEFAULT_RUNTIME_SETTINGS.compile.allowProjectLatexmkrc);
}

// ---------------------------------------------------------------------------------------------------
// Text or binary
// ---------------------------------------------------------------------------------------------------

/** Whether a file name has a text extension (§3.4 whitelist); a bare `latexmkrc` counts. */
export function isTextName(name: string): boolean {
  return basename(name) === 'latexmkrc' || TEXT_EXTENSIONS.has(extname(name));
}

/**
 * 文本与二进制的判定 (§3.4): text iff the extension is on the whitelist, the bytes are valid UTF-8
 * without NUL, and the size is within limits.maxTextFileMb (default 4 MiB). Everything else is binary.
 */
export function classifyFile(
  name: string,
  bytes: Uint8Array,
  maxTextBytes: number = DEFAULT_RUNTIME_SETTINGS.limits.maxTextFileMb * 1024 * 1024,
): Exclude<FileKind, 'folder'> {
  if (!isTextName(name) || bytes.byteLength > maxTextBytes || bytes.includes(0)) return 'binary';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'text';
  } catch {
    return 'binary';
  }
}
