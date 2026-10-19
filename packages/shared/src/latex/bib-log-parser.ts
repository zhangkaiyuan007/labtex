// BibTeX (.blg) and Biber log parser.
//
// Ported from Overleaf: services/web/frontend/js/ide/log-parser/bib-log-parser.ts
// (https://github.com/overleaf/overleaf, commit e039ad2). Copyright © Overleaf contributors.
// Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0), like the original; see
// docs/ARCHITECTURE.md appendix A.
//
// labtex changes (WP4, ARCH §6.13): `line` is a number or null (the original kept '' or the matched
// string); `level` is typed; parse() reports which tool wrote the log (`source`); an unknown level
// falls back to 'info' (the original used the string 'INFO'); TypeScript tidied for strict mode.

// [fullLine, lineNumber, messageType, message]
const LINE_SPLITTER_REGEX = /^\[(\d+)].*>\s(INFO|WARN|ERROR)\s-\s(.*)$/;

const MULTILINE_WARNING_REGEX = /^Warning--(.+)\n--line (\d+) of file (.+)$/m;
const SINGLELINE_WARNING_REGEX = /^Warning--(.+)$/m;
const MULTILINE_ERROR_REGEX = /^(.*)---line (\d+) of file (.*)\n([^]+?)\nI'm skipping whatever remains of this entry$/m;
const BAD_CROSS_REFERENCE_REGEX = /^(A bad cross reference---entry ".+?"\nrefers to entry.+?, which doesn't exist)$/m;
const MULTILINE_COMMAND_ERROR_REGEX = /^(.*)\n?---line (\d+) of file (.*)\n([^]+?)\nI'm skipping whatever remains of this command$/m;
// Errors hit in BST file have a slightly different format
const BST_ERROR_REGEX = /^(.*?)\nwhile executing---line (\d+) of file (.*)/m;

const MESSAGE_LEVELS = { INFO: 'info', WARN: 'warning', ERROR: 'error' } as const;

export type BibLogLevel = 'info' | 'warning' | 'error';

export type BibLogEntry = {
  file: string;
  level: BibLogLevel;
  message: string;
  line: number | null;
  raw: string;
};

export type BibParseResult = {
  source: 'bibtex' | 'biber';
  all: BibLogEntry[];
  errors: BibLogEntry[];
  warnings: BibLogEntry[];
};

type Parser = [RegExp, (match: RegExpExecArray) => BibLogEntry];

const toLine = (s: string | undefined): number | null => (s ? parseInt(s, 10) : null);

function parserReducer(maxErrors: number | null | undefined) {
  return (accumulator: [BibLogEntry[], string], parser: Parser): [BibLogEntry[], string] => {
    const consume = (logText: string, regex: RegExp, process: (match: RegExpExecArray) => BibLogEntry): [BibLogEntry[], string] => {
      let match: RegExpExecArray | null;
      let text = logText;
      const result: BibLogEntry[] = [];
      let iterationCount = 0;
      while ((match = regex.exec(text))) {
        iterationCount++;
        const newEntry = process(match);
        // Too many log entries can cause browser crashes
        // Construct a too many files error from the last match
        if (maxErrors != null && iterationCount >= maxErrors) return [result, ''];
        result.push(newEntry);
        text = match.input.slice(0, match.index) + match.input.slice(match.index + match[0].length + 1, match.input.length);
      }
      return [result, text];
    };
    const [currentErrors, text] = accumulator;
    const [regex, process] = parser;
    const [errors, remainingText] = consume(text, regex, process);
    return [currentErrors.concat(errors), remainingText];
  };
}

export default class BibLogParser {
  text: string;
  options: { maxErrors?: number | null };
  lines: string[];
  warningParsers: Parser[];
  errorParsers: Parser[];

  constructor(text: string, options: { maxErrors?: number | null } = {}) {
    if (typeof text !== 'string') throw new Error('BibLogParser Error: text parameter must be a string');
    this.text = text.replace(/(\r\n)|\r/g, '\n');
    this.options = options;
    this.lines = this.text.split('\n');

    // each parser is a pair of [regex, processFunction], where processFunction
    // describes how to transform the regex mactch into a log entry object.
    this.warningParsers = [
      [MULTILINE_WARNING_REGEX, match => {
        const [fullMatch, message, lineNumber, fileName] = match;
        return { file: fileName!, level: 'warning', message: message!, line: toLine(lineNumber), raw: fullMatch };
      }],
      [SINGLELINE_WARNING_REGEX, match => {
        const [fullMatch, message] = match;
        return { file: '', level: 'warning', message: message!, line: null, raw: fullMatch };
      }],
    ];
    this.errorParsers = [
      [MULTILINE_ERROR_REGEX, match => {
        const [fullMatch, firstMessage, lineNumber, fileName, secondMessage] = match;
        return { file: fileName!, level: 'error', message: firstMessage + '\n' + secondMessage, line: toLine(lineNumber), raw: fullMatch };
      }],
      [BAD_CROSS_REFERENCE_REGEX, match => {
        const [fullMatch, message] = match;
        return { file: '', level: 'error', message: message!, line: null, raw: fullMatch };
      }],
      [MULTILINE_COMMAND_ERROR_REGEX, match => {
        const [fullMatch, firstMessage, lineNumber, fileName, secondMessage] = match;
        return { file: fileName!, level: 'error', message: firstMessage + '\n' + secondMessage, line: toLine(lineNumber), raw: fullMatch };
      }],
      [BST_ERROR_REGEX, match => {
        const [fullMatch, firstMessage, lineNumber, fileName] = match;
        return { file: fileName!, level: 'error', message: firstMessage!, line: toLine(lineNumber), raw: fullMatch };
      }],
    ];
  }

  parseBibtex(): BibParseResult {
    // reduce over the parsers, starting with the log text,
    const [allWarnings, remainingText] = this.warningParsers.reduce(parserReducer(this.options.maxErrors), [[], this.text]);
    const [allErrors] = this.errorParsers.reduce(parserReducer(this.options.maxErrors), [[], remainingText]);
    return { source: 'bibtex', all: allWarnings.concat(allErrors), errors: allErrors, warnings: allWarnings };
  }

  parseBiber(): BibParseResult {
    const result: BibParseResult = { source: 'biber', all: [], errors: [], warnings: [] };
    for (const line of this.lines) {
      const match = line.match(LINE_SPLITTER_REGEX);
      if (!match) continue;
      const [fullLine, , messageType, message] = match;
      const newEntry: BibLogEntry = {
        file: '',
        level: MESSAGE_LEVELS[messageType as keyof typeof MESSAGE_LEVELS] ?? 'info',
        message: message!,
        line: null,
        raw: fullLine,
      };
      // try extract file, line-number and the 'real' message from lines like:
      //   BibTeX subsystem: /.../original.bib_123.utf8, line 8, syntax error: it's bad
      const lineMatch = newEntry.message.match(/^BibTeX subsystem: \/.+\/(\w+\.\w+)_.+, line (\d+), (.+)$/);
      if (lineMatch) {
        const [, fileName, lineNumber, realMessage] = lineMatch;
        newEntry.file = fileName!;
        newEntry.line = toLine(lineNumber);
        newEntry.message = realMessage!;
      }
      result.all.push(newEntry);
      if (newEntry.level === 'error') result.errors.push(newEntry);
      else if (newEntry.level === 'warning') result.warnings.push(newEntry);
    }
    return result;
  }

  parse(): BibParseResult {
    const firstLine = this.lines[0] ?? '';
    if (/^.*INFO - This is Biber.*$/.test(firstLine)) return this.parseBiber();
    if (/^This is BibTeX, Version.+$/.test(firstLine)) return this.parseBibtex();
    throw new Error('BibLogParser Error: cannot determine whether text is biber or bibtex output');
  }
}
