// @labtex/shared/latex — WP4 (ARCH §2.1, §6.13): the LaTeX and BibTeX/Biber log parsers ported from
// Overleaf (AGPL-3.0), the hint rules, and the labtex layer that turns a build's logs into a ParsedLog.
// Core parses each build once (packages/server/src/compile/); the SPA may import this to parse offline.

export { default as LatexLogParser, listFiles } from './latex-log-parser.ts';
export type { LatexLogEntry, LatexParserOptions, LogFile, ParseResult } from './latex-log-parser.ts';
export { default as BibLogParser } from './bib-log-parser.ts';
export type { BibLogEntry, BibLogLevel, BibParseResult } from './bib-log-parser.ts';
export { LOG_RULES, applyLogRules } from './log-rules.ts';
export type { LogRule } from './log-rules.ts';
export { DERIVED_MAIN_FILE, WORK_ROOT, projectPathOf, resolveProjectFile } from './engine-paths.ts';
export { EMPTY_DOCUMENT_INFO, labtexInfo, pageCountOf, parseCompileLog, summarizeLog, withInfo } from './parse-log.ts';
export type { CompileLogInput, CompileLogResult } from './parse-log.ts';
