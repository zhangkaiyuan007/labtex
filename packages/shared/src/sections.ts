// Lightweight section headings for LaTeX sources (ARCH §2.1, §5.3, §7.4).
//
// Two consumers must agree on section numbers: WP6 labels history commits with the sections a change
// touched ('3.2 Setup'), and WP7 numbers the outline and writes `presence.section.number`. WP7 parses
// with lezer, WP6 cannot, so this file offers a scanner (extractSections) for WP6, one numbering
// algorithm (numberSections) for both, and the scanner's own rule for where `\appendix` takes effect
// (findAppendix) for WP7's outline, which numbers headings with it.
//
// The scanner is deliberately small: it understands comments, verbatim-like environments, optional
// arguments and nested braces, which covers real papers; it does not expand macros.

/** Sectioning commands and their nesting levels (Overleaf's NestingLevel; book = 1 is not a LaTeX command). */
export const SECTION_LEVELS = {
  part: 2,
  chapter: 3,
  section: 4,
  subsection: 5,
  subsubsection: 6,
  paragraph: 7,
  subparagraph: 8,
} as const;
export type SectionCommand = keyof typeof SECTION_LEVELS;

export interface SectionHeading {
  command: SectionCommand;
  level: number;          // SECTION_LEVELS[command]
  title: string;          // plain text: macros unwrapped, \label/\index/\footnote dropped, ≤ 200 characters
  line: number;           // 1-based line of the backslash
  starred: boolean;       // \section*{…}: never numbered
  appendix: boolean;      // appears after \appendix: top-tier numbers become letters (A, B, …)
}

/** Longest title kept; matches the presence schema's bound (awareness.ts). */
const TITLE_MAX = 200;
/** How many levels, counting from the top tier, get numbers (LaTeX's default secnumdepth). */
const NUMBERED_TIERS = 3;

const VERBATIM_ENVS = new Set(['verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'lstlisting', 'minted', 'comment']);
const HEADING_RE = /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)(?![A-Za-z@])(\*?)/y;
const APPENDIX_RE = /\\appendix(?![A-Za-z@])/y;
const BEGIN_RE = /\\begin\s*\{([^}]*)\}/y;
/** An unescaped `#1`…`#9`: the "heading" is the body of a macro definition. */
const MACRO_PARAM_RE = /(?:^|[^\\])#[1-9]/;
/** The only characters the scan acts on; everything between them is skipped in one step. */
const SCAN_STOP_RE = /[\n%\\]/g;

/**
 * Finds the sectioning commands of one .tex file, in order. When the file has a `\begin{document}`,
 * only the body is scanned, so heading-like code in preamble macro definitions is skipped; included
 * chapter files (no \begin{document}) are scanned whole. Headings whose argument mentions a macro
 * parameter (`#1`) are definitions, not headings, and are skipped as well.
 */
export function extractSections(text: string): SectionHeading[] {
  return scan(text, false).headings;
}

/** Where `\appendix` takes effect in a file, by extractSections' own rules (findAppendix). */
export interface AppendixScan {
  /** Offset of the backslash of the first `\appendix` the scan honours, or null: no heading of the file is an appendix. */
  at: number | null;
  /** Offset of the `\begin{document}` the scan starts at, or null (none outside a comment: the whole file is read). */
  documentAt: number | null;
}

/**
 * The `\appendix` that extractSections honours: the first one outside the preamble (when the file has a
 * `\begin{document}`), comments, escapes, verbatim-like environments and heading arguments. The headings after
 * it are the ones extractSections flags `appendix`. The scan stops there, so a file costs at most one pass.
 */
export function findAppendix(text: string): AppendixScan {
  const r = scan(text, true);
  return { at: r.appendixAt, documentAt: r.documentAt };
}

/** The one scan behind extractSections and findAppendix; with `stopAtAppendix` it ends at the first \appendix. */
function scan(text: string, stopAtAppendix: boolean): { headings: SectionHeading[]; appendixAt: number | null; documentAt: number | null } {
  const out: SectionHeading[] = [];
  const begin = findDocumentBegin(text);
  let i = begin < 0 ? 0 : begin;
  let line = 1 + countNewlines(text, 0, i);
  let appendixAt: number | null = null;
  const stop = new RegExp(SCAN_STOP_RE);

  while (i < text.length) {
    stop.lastIndex = i;
    if (!stop.exec(text)) break;
    i = stop.lastIndex - 1;
    const ch = text[i];
    if (ch === '\n') { line++; i++; continue; }
    if (ch === '%') { i = endOfLine(text, i); continue; }

    // `\\`, `\%`, `\{`: an escaped character is never the start of a command or a comment.
    const next = text[i + 1];
    if (next !== undefined && !/[A-Za-z@]/.test(next)) {
      if (next === '\n') line++;
      i += 2;
      continue;
    }

    BEGIN_RE.lastIndex = i;
    const env = BEGIN_RE.exec(text);
    if (env && VERBATIM_ENVS.has(env[1]!.trim())) {
      const endTag = `\\end{${env[1]!.trim()}}`;
      const end = text.indexOf(endTag, BEGIN_RE.lastIndex);
      const stopAt = end < 0 ? text.length : end + endTag.length;
      line += countNewlines(text, i, stopAt);
      i = stopAt;
      continue;
    }

    APPENDIX_RE.lastIndex = i;
    if (APPENDIX_RE.test(text)) {
      appendixAt ??= i;
      if (stopAtAppendix) break;
      i = APPENDIX_RE.lastIndex;
      continue;
    }

    HEADING_RE.lastIndex = i;
    const m = HEADING_RE.exec(text);
    if (!m) { i = skipControlWord(text, i); continue; }

    const command = m[1] as SectionCommand;
    let j = skipSpace(text, HEADING_RE.lastIndex);
    if (text[j] === '[') j = skipSpace(text, matchGroup(text, j, '[', ']'));
    if (text[j] !== '{') { i = HEADING_RE.lastIndex; continue; }   // \section without an argument: not a heading
    const close = matchGroup(text, j, '{', '}');
    const raw = text.slice(j + 1, close - 1);
    if (!MACRO_PARAM_RE.test(raw)) {
      out.push({ command, level: SECTION_LEVELS[command], title: plainTitle(raw), line, starred: m[2] === '*', appendix: appendixAt !== null });
    }
    line += countNewlines(text, i, close);
    i = close;
  }
  return { headings: out, appendixAt, documentAt: begin < 0 ? null : begin };
}

/**
 * LaTeX-style section numbers, aligned with the input. The highest level that occurs unstarred below
 * \part (chapter in a report, section in an article) is the top tier; it and the next two tiers are
 * numbered ('3', '3.2', '3.2.1'), deeper levels and starred headings get null. Parts are numbered on
 * their own in Roman numerals and do not reset the tiers below (as in the standard classes). After the
 * first `appendix` item the top-tier counter restarts with letters ('A', 'A.1').
 *
 * Items only need `level`; `starred` and `appendix` default to false, so lezer outline items (WP7)
 * can be passed as they are.
 */
export function numberSections<T extends { level: number; starred?: boolean; appendix?: boolean }>(
  items: readonly T[],
): Array<T & { number: string | null }> {
  const partLevel = SECTION_LEVELS.part;
  const top = items.reduce((m, s) => (!s.starred && s.level > partLevel ? Math.min(m, s.level) : m), Infinity);
  const counters = new Array<number>(NUMBERED_TIERS).fill(0);
  let parts = 0;
  let inAppendix = false;

  return items.map(item => {
    if (item.starred) return { ...item, number: null };
    if (item.level <= partLevel) return { ...item, number: toRoman(++parts) };
    if (item.appendix && !inAppendix) { inAppendix = true; counters.fill(0); }
    const tier = item.level - top;
    if (tier < 0 || tier >= NUMBERED_TIERS) return { ...item, number: null };
    counters[tier]!++;
    counters.fill(0, tier + 1);
    const digits = counters.slice(0, tier + 1).map(String);
    if (inAppendix) digits[0] = toLetters(counters[0]!);
    return { ...item, number: digits.join('.') };
  });
}

/** Index of the heading in effect at `line` (the last heading at or above it), or -1 before the first. */
export function sectionIndexAt(items: readonly { line: number }[], line: number): number {
  let lo = 0;
  let hi = items.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid]!.line <= line) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/** '3.2 Setup', or just 'Setup' for an unnumbered heading — the form stored in CommitView.sections. */
export function formatSection(s: { number: string | null; title: string }): string {
  return s.number === null ? s.title : `${s.number} ${s.title}`;
}

// ---------------------------------------------------------------------------------------------------
// Numbers across the include tree (final review 2026-10-19, finding "per-file numbering")
// ---------------------------------------------------------------------------------------------------
//
// LaTeX numbers sections across `\input` / `\include` / `\subfile`, so in a paper whose main file only
// includes sections/s03.tex, that file's first subsection is 4.1, not 1.1. The walk starts at the main file
// and goes through every include in order, carrying the counters (and `\appendix`) across files;
// numberSections numbers the resulting sequence. A file the main file never reaches gets no numbers (LaTeX
// does not number it either), rather than ones restarting at 1. Users: the editor's outline and
// `presence.section` (live outline items for the file on screen), the server's comment digests and history
// labels (sectionsInDocument, from the stored texts), the channel's quote anchors (through the editor).

/** One thing of a file, in order: a heading, `\appendix`, or an include (with its argument resolved). */
export type DocToken =
  | { kind: 'heading'; level: number; starred: boolean; ref?: number }
  | { kind: 'appendix' }
  | { kind: 'include'; path: string };

/** Includes deeper than this are not followed (a guard; real papers nest two or three levels). */
const MAX_DEPTH = 16;

const INCLUDE_RE = /\\(input|include|subfile)\s*\{([^{}]*)\}/g;

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** 1-based line of `offset`. */
function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** `\input{…}`, `\include{…}`, `\subfile{…}` outside comments: their arguments and lines, in order. */
export function scanIncludes(text: string): Array<{ arg: string; line: number }> {
  const out: Array<{ arg: string; line: number }> = [];
  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    if (!raw.includes('\\')) return;
    const code = raw.replace(/(?<!\\)%.*$/, '');
    for (const m of code.matchAll(INCLUDE_RE)) {
      const arg = m[2]!.trim();
      if (arg) out.push({ arg, line: i + 1 });
    }
  });
  return out;
}

/**
 * The tokens of a file from its text: headings (extractSections), the `\appendix` that takes effect
 * (findAppendix) and includes, merged by line (on one line: `\appendix`, then headings, then includes).
 */
export function textTokens(text: string, resolve: (arg: string) => string): DocToken[] {
  const starts = lineStarts(text);
  const items: Array<{ line: number; order: number; token: DocToken }> = [];
  for (const h of extractSections(text)) items.push({ line: h.line, order: 1, token: { kind: 'heading', level: h.level, starred: h.starred } });
  const at = findAppendix(text).at;
  if (at !== null) items.push({ line: lineAt(starts, at), order: 0, token: { kind: 'appendix' } });
  for (const inc of scanIncludes(text)) items.push({ line: inc.line, order: 2, token: { kind: 'include', path: resolve(inc.arg) } });
  return items.sort((a, b) => a.line - b.line || a.order - b.order).map(i => i.token);
}

/**
 * The section numbers of `current`'s headings (by their `ref`) as LaTeX prints them, walking the include
 * tree from `mainPath`:
 *   - a Map ref → number (null for unnumbered ones) when the walk reached `current`;
 *   - 'unreachable' when the main file never includes it (directly or not);
 *   - 'pending' when a file on the way has not been read yet (`tokensOf` returned undefined).
 * `tokensOf(path)`: a file's tokens, null for a path that is not a text file of the project (nothing to
 * walk), undefined while its text is still on its way.
 */
export function numberInDocument(
  mainPath: string,
  currentPath: string,
  current: readonly DocToken[],
  tokensOf: (path: string) => readonly DocToken[] | null | undefined,
): Map<number, string | null> | 'unreachable' | 'pending' {
  const seq: Array<{ level: number; starred: boolean; appendix: boolean; ref?: number }> = [];
  let appendixNext = false;
  let reached = false;
  let pending = false;
  const stack: string[] = [];

  const visit = (path: string, depth: number) => {
    if (depth > MAX_DEPTH || stack.includes(path)) return;
    const isCurrent = path === currentPath;
    const tokens = isCurrent ? current : tokensOf(path);
    if (tokens === undefined) {
      pending = true;
      return;
    }
    if (tokens === null) return;
    // Only the first time the current file comes up do its headings carry refs (LaTeX would number a
    // twice-included file twice; the editor shows one place).
    const mine = isCurrent && !reached;
    if (isCurrent) reached = true;
    stack.push(path);
    for (const t of tokens) {
      if (t.kind === 'appendix') appendixNext = true;
      else if (t.kind === 'include') visit(t.path, depth + 1);
      else {
        seq.push({ level: t.level, starred: t.starred, appendix: appendixNext, ...(mine && t.ref !== undefined ? { ref: t.ref } : {}) });
        appendixNext = false;
      }
    }
    stack.pop();
  };
  visit(mainPath, 0);
  if (!reached) return pending ? 'pending' : 'unreachable';
  if (pending) return 'pending';
  const numbers = new Map<number, string | null>();
  for (const item of numberSections(seq)) if (item.ref !== undefined) numbers.set(item.ref, item.number);
  return numbers;
}


/**
 * The project path an include argument names (`\input{sections/intro}` → 'sections/intro.tex'), resolved
 * against the main file's directory as LaTeX does (it runs there). `.tex` is added unless the last segment has
 * an extension; with `paths` (the project's paths) an existing spelling wins: the name as written, without or
 * with '.tex'.
 */
export function resolveIncludePath(arg: string, mainDir: string, paths?: ReadonlySet<string>): string {
  const parts: string[] = [];
  for (const seg of `${mainDir ? `${mainDir}/` : ''}${arg.trim()}`.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  const raw = parts.join('/');
  const withTex = /\.[A-Za-z0-9]+$/.test(parts.at(-1) ?? '') ? raw : `${raw}.tex`;
  if (paths) {
    if (paths.has(withTex)) return withTex;
    if (paths.has(raw)) return raw;
    if (paths.has(`${raw}.tex`)) return `${raw}.tex`;
  }
  return withTex;
}

/** The LaTeX sources an include can reach (the editor's isLatexPath). */
const LATEX_SOURCE_RE = /\.(tex|ltx|sty|cls|dtx)$/i;

/**
 * The headings of the file at `path` with the numbers they get in the whole document, from the texts of the
 * project's files (`textOf`: null for a path that is not a text file of the project). The main file's include
 * tree decides: a file it does not reach gets null numbers; without a main file the file is numbered on its
 * own, as the editor does.
 */
export function sectionsInDocument(
  mainPath: string | null,
  path: string,
  textOf: (path: string) => string | null,
  paths: ReadonlySet<string>,
): Array<SectionHeading & { number: string | null }> {
  const text = textOf(path) ?? '';
  const headings = extractSections(text);
  if (mainPath === null) return numberSections(headings);
  const slash = mainPath.lastIndexOf('/');
  const mainDir = slash < 0 ? '' : mainPath.slice(0, slash);
  const resolve = (arg: string) => resolveIncludePath(arg, mainDir, paths);
  let ref = 0;
  const current = textTokens(text, resolve).map(t => (t.kind === 'heading' ? { ...t, ref: ref++ } : t));
  const cache = new Map<string, DocToken[] | null>();
  const result = numberInDocument(mainPath, path, current, p => {
    let tokens = cache.get(p);
    if (tokens === undefined) {
      const t = LATEX_SOURCE_RE.test(p) ? textOf(p) : null;
      tokens = t === null ? null : textTokens(t, resolve);
      cache.set(p, tokens);
    }
    return tokens;
  });
  const numbers = result instanceof Map ? result : null;
  return headings.map((h, i) => ({ ...h, number: numbers?.get(i) ?? null }));
}

// ---------------------------------------------------------------------------------------------------
// Scanner helpers
// ---------------------------------------------------------------------------------------------------

/** Position of `\begin{document}` outside comments, or -1. */
function findDocumentBegin(text: string): number {
  const re = /\\begin\s*\{document\}/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    if (!isCommented(text.slice(lineStart, m.index))) return m.index;
  }
  return -1;
}

/** Whether a line prefix contains an unescaped '%'. */
function isCommented(prefix: string): boolean {
  for (let k = 0; k < prefix.length; k++) {
    if (prefix[k] === '\\') k++;
    else if (prefix[k] === '%') return true;
  }
  return false;
}

function endOfLine(text: string, i: number): number {
  const nl = text.indexOf('\n', i);
  return nl < 0 ? text.length : nl;
}

function countNewlines(text: string, from: number, to: number): number {
  let n = 0;
  for (let k = text.indexOf('\n', from); k >= 0 && k < to; k = text.indexOf('\n', k + 1)) n++;
  return n;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

function skipControlWord(text: string, i: number): number {
  i++;   // the backslash
  while (i < text.length && /[A-Za-z@]/.test(text[i]!)) i++;
  return i;
}

/**
 * Given `text[open] === openCh`, returns the index just past the matching closer, honouring nesting,
 * escapes and comments. An unterminated group runs to the end of the text.
 */
function matchGroup(text: string, open: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    const c = text[k];
    if (c === '\\') { k++; continue; }
    if (c === '%') { k = endOfLine(text, k); continue; }
    if (c === openCh) depth++;
    else if (c === closeCh && --depth === 0) return k + 1;
  }
  return text.length;
}

// ---------------------------------------------------------------------------------------------------
// Title cleanup
// ---------------------------------------------------------------------------------------------------

const DROPPED_COMMANDS = new Set(['label', 'index', 'footnote', 'footnotemark', 'thanks', 'protect', 'nobreak']);

/**
 * Turns a heading argument into display text: `\texorpdfstring{tex}{pdf}` → pdf, other `\cmd{arg}` →
 * arg (so \emph and \textbf keep their words), dropped commands vanish, `~` and `\\` become spaces,
 * math stays as written. Whitespace is collapsed and the result capped at TITLE_MAX characters.
 */
function plainTitle(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; ) {
    const c = raw[i]!;
    if (c === '%') { i = endOfLine(raw, i); continue; }
    if (c === '{' || c === '}') { i++; continue; }
    if (c === '~') { out += ' '; i++; continue; }
    if (c !== '\\') { out += c; i++; continue; }

    const next = raw[i + 1];
    if (next === undefined) break;
    if (!/[A-Za-z@]/.test(next)) {           // control symbol: \\ \, \& \% \{ …
      out += next === '\\' || next === ',' || next === ' ' ? ' ' : next;
      i += 2;
      continue;
    }
    const end = skipControlWord(raw, i);
    const name = raw.slice(i + 1, end);
    let j = end;                  // just past the command name, its star and its optional argument
    let k = skipSpace(raw, j);    // where a braced argument would start
    if (raw[k] === '*') { j = k + 1; k = skipSpace(raw, j); }
    if (raw[k] === '[') { j = matchGroup(raw, k, '[', ']'); k = skipSpace(raw, j); }

    if (name === 'texorpdfstring' && raw[k] === '{') {
      const texEnd = matchGroup(raw, k, '{', '}');
      const p = skipSpace(raw, texEnd);
      if (raw[p] === '{') {
        const pdfEnd = matchGroup(raw, p, '{', '}');
        out += plainTitle(raw.slice(p + 1, pdfEnd - 1));
        i = pdfEnd;
        continue;
      }
    }
    if (DROPPED_COMMANDS.has(name)) {
      i = raw[k] === '{' ? matchGroup(raw, k, '{', '}') : j;
      continue;
    }
    i = j;   // any other command: drop the name, keep the text of its braced argument
  }
  const title = out.replace(/\s+/g, ' ').trim();
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
}

// ---------------------------------------------------------------------------------------------------
// Counters
// ---------------------------------------------------------------------------------------------------

function toRoman(n: number): string {
  const table: [number, string][] = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ];
  let s = '';
  for (const [v, r] of table) for (; n >= v; n -= v) s += r;
  return s;
}

/** 1 → A, 26 → Z, 27 → AA (LaTeX's \Alph stops at Z; going on beats an error in a label). */
function toLetters(n: number): string {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
