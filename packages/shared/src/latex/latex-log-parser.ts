// LaTeX log parser.
//
// Ported from Overleaf: services/web/frontend/js/ide/log-parser/latex-log-parser.ts
// (https://github.com/overleaf/overleaf, commit e039ad2). Copyright © Overleaf contributors.
// Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0), like the original; see
// docs/ARCHITECTURE.md appendix A.
//
// labtex changes (WP4, ARCH §6.13):
//   - line numbers are always numbers (the original kept the string from a file:line: error);
//   - FILE_LINE_ERROR_REGEX also accepts a bare `name.ext:12: …` (§6.13), not only `./…` and `/…`;
//   - a file stack entry may be a bare file name with a TeX-ish extension, because tectonic logs
//     `(main.tex` where TeX Live logs `(./main.tex` (the original required a `/` in the path);
//   - `listFiles()` flattens the file tree (used for the "this project could use pdflatex" hint);
//   - plain "Missing character" lines become warnings, grouped by file and font when deduplicating;
//   - the package name is regex-escaped before it goes into the multi-line warning prefix regex, and
//     parseParensForFilenames() loops instead of recursing once per parenthesis;
//   - TypeScript tidied for strict mode and erasable syntax; behaviour is otherwise unchanged.

const LOG_WRAP_LIMIT = 79;
const LATEX_WARNING_REGEX = /^LaTeX(?:3| Font)? Warning: (.*)$/;
const MISSING_CHARACTER_REGEX = /^(Missing character: There is no .+? in font (.+))$/;
const HBOX_WARNING_REGEX = /^(Over|Under)full \\(v|h)box/;
const PACKAGE_WARNING_REGEX = /^((?:Package|Class|Module) \b.+\b Warning:.*)$/;
// This is used to parse the line number from common latex warnings
const LINES_REGEX = /lines? ([0-9]+)/;
// This is used to parse the package name from the package warnings
const PACKAGE_REGEX = /^(?:Package|Class|Module) (\b.+\b) Warning/;
// labtex: `[^\s:]+\.\w+` also matches tectonic's and other engines' bare `main.tex:12: …`.
const FILE_LINE_ERROR_REGEX = /^([./].*|[^\s:]+\.\w+):(\d+): (.*)/;
// labtex: a file stack entry without any `/` (tectonic) must end in one of these extensions; anything
// else in parentheses, `(see the transcript file…)`, `(14 pages`, `(hyperref)`, is not a file.
const BARE_FILE_REGEX =
  /^[^ ()\\/]+\.(?:tex|ltx|sty|cls|clo|cfg|def|fd|ldf|dtx|ins|aux|bbl|toc|lof|lot|out|nav|snm|vrb|ind|idx|gls|glo|bcf|lbx|bbx|cbx|dbx|lua|mkii|mkiv|w18|tikz|pgf|dict|tfm|enc|map|pfb|otf|ttf|xdv)(?=[ ()\\]|$)/i;

const STATE = { NORMAL: 0, ERROR: 1 } as const;
type State = (typeof STATE)[keyof typeof STATE];

export type LatexParserOptions = {
  fileBaseNames?: RegExp[];
  ignoreDuplicates?: boolean;
};

export type LatexLogEntry = {
  line: number | null;
  file: string | undefined;
  level: 'error' | 'warning' | 'typesetting';
  message: string;
  content?: string;
  raw: string;
  ruleId?: string;
  suppressed?: boolean;
};

export type LogFile = {
  path: string;
  files: LogFile[];
};

export type ParseResult = {
  all: LatexLogEntry[];
  errors: LatexLogEntry[];
  warnings: LatexLogEntry[];
  typesetting: LatexLogEntry[];
  files: LogFile[];
};

export default class LatexParser {
  state: State;
  fileBaseNames: RegExp[];
  ignoreDuplicates: boolean | undefined;
  data: LatexLogEntry[];
  fileStack: LogFile[];
  rootFileList: LogFile[];
  currentFileList: LogFile[];
  openParens: number;
  log: LogText;
  currentLine: string;
  currentFilePath: string | undefined;
  currentError: LatexLogEntry | undefined;

  constructor(text: string, options: LatexParserOptions = {}) {
    this.state = STATE.NORMAL;
    this.fileBaseNames = options.fileBaseNames || [/compiles/, /\/usr\/local/];
    this.ignoreDuplicates = options.ignoreDuplicates;
    this.data = [];
    this.fileStack = [];
    this.currentFileList = this.rootFileList = [];
    this.openParens = 0;
    this.currentLine = '';
    this.currentFilePath = undefined;
    this.currentError = undefined;
    this.log = new LogText(text);
  }

  parse(): ParseResult {
    let nextLine: string | false;
    while ((nextLine = this.log.nextLine()) !== false) {
      this.currentLine = nextLine;
      if (this.state === STATE.NORMAL) {
        if (this.currentLineIsError()) {
          this.state = STATE.ERROR;
          this.currentError = {
            line: null,
            file: this.currentFilePath,
            level: 'error',
            message: this.currentLine.slice(2),
            content: '',
            raw: this.currentLine + '\n',
          };
        } else if (this.currentLineIsFileLineError()) {
          this.state = STATE.ERROR;
          this.parseFileLineError();
        } else if (this.currentLineIsRunawayArgument()) {
          this.parseRunawayArgumentError();
        } else if (this.currentLineIsWarning()) {
          this.parseSingleWarningLine(LATEX_WARNING_REGEX);
        } else if (this.currentLine.startsWith('Missing character: ')) {
          this.parseSingleWarningLine(MISSING_CHARACTER_REGEX);
        } else if (this.currentLineIsHboxWarning()) {
          this.parseHboxLine();
        } else if (this.currentLineIsPackageWarning()) {
          this.parseMultipleWarningLine();
        } else {
          this.parseParensForFilenames();
        }
      }
      if (this.state === STATE.ERROR) {
        const err = this.currentError;
        if (!err) throw new Error('LatexParser Error: currentError is undefined');
        err.content += this.log.linesUpToNextMatchingLine(/^l\.[0-9]+/).join('\n');
        err.content += '\n';
        err.content += this.log.linesUpToNextWhitespaceLine(true).join('\n');
        err.content += '\n';
        err.content += this.log.linesUpToNextWhitespaceLine(true).join('\n');
        err.raw += err.content;
        const lineNo = err.raw.match(/l\.([0-9]+)/);
        if (lineNo && err.line === null) err.line = parseInt(lineNo[1]!, 10);
        this.data.push(err);
        this.state = STATE.NORMAL;
      }
    }
    return this.postProcess(this.data);
  }

  currentLineIsError(): boolean {
    return this.currentLine[0] === '!' && this.currentLine !== '!  ==> Fatal error occurred, no output PDF file produced!';
  }

  currentLineIsFileLineError(): boolean {
    return FILE_LINE_ERROR_REGEX.test(this.currentLine);
  }

  currentLineIsRunawayArgument(): boolean {
    return /^Runaway argument/.test(this.currentLine);
  }

  currentLineIsWarning(): boolean {
    return LATEX_WARNING_REGEX.test(this.currentLine);
  }

  currentLineIsPackageWarning(): boolean {
    return PACKAGE_WARNING_REGEX.test(this.currentLine);
  }

  currentLineIsHboxWarning(): boolean {
    return HBOX_WARNING_REGEX.test(this.currentLine);
  }

  parseFileLineError(): void {
    const result = this.currentLine.match(FILE_LINE_ERROR_REGEX);
    if (!result) throw new Error('LatexParser Error: Unable to extract error from line.');
    this.currentError = {
      line: parseInt(result[2]!, 10),
      file: result[1],
      level: 'error',
      message: result[3]!,
      content: '',
      raw: this.currentLine + '\n',
    };
  }

  parseRunawayArgumentError(): void {
    const err: LatexLogEntry = {
      line: null,
      file: this.currentFilePath,
      level: 'error',
      message: this.currentLine,
      content: '',
      raw: this.currentLine + '\n',
    };
    err.content += this.log.linesUpToNextWhitespaceLine().join('\n');
    err.content += '\n';
    err.content += this.log.linesUpToNextWhitespaceLine().join('\n');
    err.raw += err.content;
    const lineNo = err.raw.match(/l\.([0-9]+)/);
    if (lineNo) err.line = parseInt(lineNo[1]!, 10);
    this.currentError = err;
    this.data.push(err);
  }

  parseSingleWarningLine(prefixRegex: RegExp): void {
    const warningMatch = this.currentLine.match(prefixRegex);
    if (!warningMatch) return;
    const warning = warningMatch[1]!;
    const lineMatch = warning.match(LINES_REGEX);
    const line = lineMatch ? parseInt(lineMatch[1]!, 10) : null;
    this.data.push({ line, file: this.currentFilePath, level: 'warning', message: warning, raw: warning });
  }

  parseMultipleWarningLine(): void {
    // Some package warnings are multiple lines, let's parse the first line
    let warningMatch = this.currentLine.match(PACKAGE_WARNING_REGEX);
    // Something strange happened, return early
    if (!warningMatch) return;
    const warningLines = [warningMatch[1]!];
    let lineMatch = this.currentLine.match(LINES_REGEX);
    let line = lineMatch ? parseInt(lineMatch[1]!, 10) : null;
    const packageMatch = this.currentLine.match(PACKAGE_REGEX);
    if (!packageMatch) throw new Error('LatexParser Error: Unable to extract package name from warning.');
    const packageName = packageMatch[1]!;
    // Regex to get rid of the unnecesary (packagename) prefix in most multi-line warnings
    const prefixRegex = new RegExp('(?:\\(' + escapeRegExp(packageName) + '\\))*[\\s]*(.*)', 'i');
    // After every warning message there's a blank line, let's use it
    let currentLine: string | false;
    while ((currentLine = this.log.nextLine())) {
      this.currentLine = currentLine;
      lineMatch = this.currentLine.match(LINES_REGEX);
      line = lineMatch ? parseInt(lineMatch[1]!, 10) : line;
      warningMatch = this.currentLine.match(prefixRegex);
      if (!warningMatch) throw new Error('LatexParser Error: Unable to extract warning message.');
      warningLines.push(warningMatch[1]!);
    }
    const rawMessage = warningLines.join(' ');
    this.data.push({ line, file: this.currentFilePath, level: 'warning', message: rawMessage, raw: rawMessage });
  }

  parseHboxLine(): void {
    const lineMatch = this.currentLine.match(LINES_REGEX);
    const line = lineMatch ? parseInt(lineMatch[1]!, 10) : null;
    this.data.push({ line, file: this.currentFilePath, level: 'typesetting', message: this.currentLine, raw: this.currentLine });
  }

  // Check if we're entering or leaving a new file in this line
  parseParensForFilenames(): void {
    // labtex: a loop instead of the original tail recursion (very long lines of parentheses).
    for (;;) {
      const pos = this.currentLine.search(/[()]/);
      if (pos === -1) return;
      const token = this.currentLine[pos];
      this.currentLine = this.currentLine.slice(pos + 1);
      if (token === '(') {
        const filePath = this.consumeFilePath();
        if (filePath) {
          this.currentFilePath = filePath;
          const newFile: LogFile = { path: filePath, files: [] };
          this.fileStack.push(newFile);
          this.currentFileList.push(newFile);
          this.currentFileList = newFile.files;
        } else {
          this.openParens++;
        }
      } else if (token === ')') {
        if (this.openParens > 0) {
          this.openParens--;
        } else if (this.fileStack.length > 1) {
          this.fileStack.pop();
          const previousFile = this.fileStack[this.fileStack.length - 1]!;
          this.currentFilePath = previousFile.path;
          this.currentFileList = previousFile.files;
        }
        // else: something has gone wrong but all we can do now is ignore it :(
      }
    }
  }

  consumeFilePath(): string | false {
    // Our heuristic for detecting file names are rather crude

    // To contain a file path this line must have at least one / before any '(', ')' or '\'
    // (labtex: or be a bare file name with a known extension, see BARE_FILE_REGEX)
    if (!/^\/?([^ ()\\]+\/)+/.test(this.currentLine) && !BARE_FILE_REGEX.test(this.currentLine)) {
      return false;
    }

    // A file may not contain a '(', ')' or '\'
    let endOfFilePath = this.currentLine.search(/[ ()\\]/);

    // handle the case where there is a space in a filename
    while (endOfFilePath !== -1 && this.currentLine[endOfFilePath] === ' ') {
      const partialPath = this.currentLine.slice(0, endOfFilePath);
      // consider the file matching done if the space is preceded by a file extension (e.g. ".tex")
      if (/\.\w+$/.test(partialPath)) break;
      // advance to next space or ) or end of line
      const remainingPath = this.currentLine.slice(endOfFilePath + 1);
      // consider file matching done if current path is followed by any of "()[]
      if (/^\s*["()[\]]/.test(remainingPath)) break;
      const nextEndOfPath = remainingPath.search(/[ "()[\]]/);
      if (nextEndOfPath === -1) endOfFilePath = -1;
      else endOfFilePath += nextEndOfPath + 1;
    }
    let path: string;
    if (endOfFilePath === -1) {
      path = this.currentLine;
      this.currentLine = '';
    } else {
      path = this.currentLine.slice(0, endOfFilePath);
      this.currentLine = this.currentLine.slice(endOfFilePath);
    }
    return path;
  }

  postProcess(data: LatexLogEntry[]): ParseResult {
    const all: LatexLogEntry[] = [];
    const errorsByLevel: Record<'error' | 'warning' | 'typesetting', LatexLogEntry[]> = { error: [], warning: [], typesetting: [] };
    const seen = new Map<string, LatexLogEntry>();
    for (const item of data) {
      if (this.ignoreDuplicates) {
        // TeX emits a line per occurrence. Keep one example in the summary and the
        // entire group in the expandable log, without merging two source files.
        const font = item.level === 'warning' && item.message.match(MISSING_CHARACTER_REGEX)?.[2];
        const key = font ? `${item.file ?? ''}\0${font}` : item.raw;
        const previous = seen.get(key);
        if (previous) {
          if (font) previous.raw += '\n' + item.raw;
          continue;
        }
        seen.set(key, item);
      }
      errorsByLevel[item.level].push(item);
      all.push(item);
    }
    return {
      errors: errorsByLevel.error,
      warnings: errorsByLevel.warning,
      typesetting: errorsByLevel.typesetting,
      all,
      files: this.rootFileList,
    };
  }
}

/** labtex: every file of a parse result's file tree, depth first, in the order TeX opened them. */
export function listFiles(files: readonly LogFile[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly LogFile[]) => {
    for (const f of list) {
      out.push(f.path);
      walk(f.files);
    }
  };
  walk(files);
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class LogText {
  text: string;
  lines: string[];
  row: number;

  constructor(text: string) {
    this.text = text.replace(/(\r\n)|\r/g, '\n');
    // Join any lines which look like they have wrapped.
    const wrappedLines = this.text.split('\n');
    this.lines = [wrappedLines[0]!];

    for (let i = 1; i < wrappedLines.length; i++) {
      // If the previous line is as long as the wrap limit then
      // append this line to it.
      // Some lines end with ... when LaTeX knows it's hit the limit
      // These shouldn't be wrapped.
      // If the next line looks like it could be an error (i.e. start with a !),
      // do not unwrap the line.
      const prevLine = wrappedLines[i - 1]!;
      const currentLine = wrappedLines[i]!;
      if (prevLine.length === LOG_WRAP_LIMIT && prevLine.slice(-3) !== '...' && currentLine.charAt(0) !== '!') {
        this.lines[this.lines.length - 1] += currentLine;
      } else {
        this.lines.push(currentLine);
      }
    }
    this.row = -1; // nextLine advances before reading.
  }

  nextLine(): string | false {
    this.row++;
    if (this.row >= this.lines.length) return false;
    return this.lines[this.row]!;
  }

  rewindLine(): void {
    this.row--;
  }

  linesUpToNextWhitespaceLine(stopAtError = false): string[] {
    return this.linesUpToNextMatchingLine(/^ *$/, stopAtError);
  }

  linesUpToNextMatchingLine(match: RegExp, stopAtError = false): string[] {
    const lines: string[] = [];
    for (;;) {
      const nextLine = this.nextLine();
      if (nextLine === false) break;
      if (stopAtError && /^! /.test(nextLine)) {
        this.rewindLine();
        break;
      }
      lines.push(nextLine);
      if (match.test(nextLine)) break;
    }
    return lines;
  }
}
