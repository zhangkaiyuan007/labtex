// output.log + output.blg → ParsedLog, the log.json of a build (ARCH §6.2, §6.13). Core runs it once per
// build; the SPA can import the same function to parse a raw log offline.
//
//   - LaTeX entries come from the ported Overleaf parser (duplicates ignored, as Overleaf's front end
//     does), get Overleaf's hint ruleIds, and lose the entries Overleaf suppresses as cascades;
//   - BibTeX / Biber errors and warnings from the .blg are added with source 'bibtex' / 'biber';
//   - paths are mapped to project paths (engine-paths.ts) and fileIds filled in from the snapshot;
//   - entries are ordered error > warning > typesetting (log order inside a level), then labtex's own
//     'info' entries; at most LOG_ENTRIES_MAX in total, info entries always kept; the counts are taken
//     before the cut;
//   - labtex drops messages that are noise by its own design (DROPPED_MESSAGES), and explains a build that
//     produced no page without any error (EMPTY_DOCUMENT_INFO).

import type { LogEntry, ParsedLog } from '../compile.ts';
import { LOG_ENTRIES_MAX, LOG_PARSE_MAX_BYTES } from '../constants.ts';
import BibLogParser from './bib-log-parser.ts';
import { projectPathOf, resolveProjectFile } from './engine-paths.ts';
import LatexParser, { listFiles, type LatexLogEntry } from './latex-log-parser.ts';
import { applyLogRules } from './log-rules.ts';

export interface CompileLogInput {
  /** output.log as text; null when the build has none. Longer than LOG_PARSE_MAX_BYTES is cut. */
  log: string | null;
  /** output.blg as text, if any. */
  blg?: string | null;
  /** The project's main file (paths relative to its directory are resolved against it). */
  mainPath: string;
  /** Snapshot path → fileId; files not in it get fileId null. */
  fileIds?: Readonly<Record<string, number>>;
  /** Size of the original output.log in bytes (defaults to the text's length); above LOG_PARSE_MAX_BYTES ⇒ truncated. */
  rawBytes?: number;
  /** labtex's own entries (source 'labtex'), appended after the parsed ones. */
  info?: readonly LogEntry[];
}

export interface CompileLogResult {
  parsed: ParsedLog;
  /** Every file the engine opened, as written in the log, in order (for the "could use pdflatex" scan). */
  files: string[];
}

const LEVEL_RANK: Readonly<Record<LogEntry['level'], number>> = { error: 0, warning: 1, typesetting: 2, info: 3 };

/**
 * Messages that say nothing about the paper. epstopdf-base warns whenever \pdf@shellescape is 0, i.e. on every
 * pdflatex build that loads graphicx with shell escape off — labtex's default, where the worker converts EPS
 * figures itself (§6.8). Left in, a clean paper would never reach 0 warnings.
 */
const DROPPED_MESSAGES: readonly RegExp[] = [
  /^Package epstopdf Warning: Shell escape feature is not enabled\.?$/,
];

/** The hint for "No pages of output." without any error: what an empty document body gives (a new blank paper, for one). */
export const EMPTY_DOCUMENT_INFO = 'TeX 没有排出任何一页（No pages of output.）：文档正文是空的。在 \\begin{document} 和 \\end{document} 之间写点内容再编译。';

export function parseCompileLog(input: CompileLogInput): CompileLogResult {
  const fileIds = input.fileIds ?? {};
  let text = input.log ?? '';
  const rawBytes = input.rawBytes ?? text.length;
  if (text.length > LOG_PARSE_MAX_BYTES) text = text.slice(0, LOG_PARSE_MAX_BYTES);

  const entries: LogEntry[] = [];
  let files: string[] = [];
  if (text !== '') {
    const result = new LatexParser(text, { ignoreDuplicates: true }).parse();
    files = listFiles(result.files);
    for (const e of applyLogRules(result.all)) {
      if (!DROPPED_MESSAGES.some(re => re.test(e.message))) entries.push(fromLatex(e, input.mainPath, fileIds));
    }
  }
  if (input.blg) entries.push(...parseBlg(input.blg, input.mainPath, fileIds));

  // Stable sort by level keeps log order within a level.
  entries.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
  const count = (level: LogEntry['level']) => entries.filter(e => e.level === level).length;
  const parsed: ParsedLog = {
    entries,
    errors: count('error'),
    warnings: count('warning'),
    typesetting: count('typesetting'),
    truncated: rawBytes > LOG_PARSE_MAX_BYTES,
    rawBytes,
  };
  const own: LogEntry[] = parsed.errors === 0 && /^No pages of output\.$/m.test(text) ? [labtexInfo(EMPTY_DOCUMENT_INFO)] : [];
  return { parsed: withInfo(parsed, [...own, ...(input.info ?? [])]), files };
}

/** An entry of labtex's own (format fallback, ctex hint, "could use pdflatex"; §6.11, §6.13). */
export function labtexInfo(message: string): LogEntry {
  return { level: 'info', source: 'labtex', message, path: null, fileId: null, line: null, content: null, raw: '' };
}

/**
 * Appends info entries and enforces LOG_ENTRIES_MAX: info entries are always kept, the parsed entries
 * are cut from the end (typesetting first, since they sort last). Counts are not changed.
 */
export function withInfo(parsed: ParsedLog, info: readonly LogEntry[]): ParsedLog {
  const own = parsed.entries.filter(e => e.level !== 'info');
  const infos = [...parsed.entries.filter(e => e.level === 'info'), ...info].slice(0, LOG_ENTRIES_MAX);
  return { ...parsed, entries: [...own.slice(0, LOG_ENTRIES_MAX - infos.length), ...infos] };
}

/** The `?view=summary` variant of log.json (§6.13): same entries and counts, every `raw` emptied. */
export function summarizeLog(parsed: ParsedLog): ParsedLog {
  return { ...parsed, entries: parsed.entries.map(e => ({ ...e, raw: '' })) };
}

/**
 * Page count from `Output written on output.pdf (14 pages, 123 bytes).` (§6.13). XeTeX-based engines
 * (tectonic) write the same line for the .xdv, which has the same pages. null when there is no such line.
 */
export function pageCountOf(log: string): number | null {
  const m = /^Output written on .+?\.(?:pdf|xdv) \((\d+) pages?\b/m.exec(log);
  return m ? parseInt(m[1]!, 10) : null;
}

/** Where an entry points: project path + fileId when it is a project file, else the engine's own path. */
function locate(file: string | undefined, mainPath: string, fileIds: Readonly<Record<string, number>>): { path: string | null; fileId: number | null } {
  if (!file) return { path: null, fileId: null };
  const projectPath = projectPathOf(file, mainPath);
  if (projectPath === null) return { path: file.trim(), fileId: null };
  const hit = resolveProjectFile(projectPath, fileIds);
  return hit ?? { path: projectPath, fileId: null };
}

function fromLatex(e: LatexLogEntry, mainPath: string, fileIds: Readonly<Record<string, number>>): LogEntry {
  const content = e.content === undefined ? null : e.content.replace(/\n+$/, '');
  return {
    level: e.level,
    source: 'latex',
    message: e.message,
    ...locate(e.file, mainPath, fileIds),
    line: e.line,
    content: content === '' ? null : content,
    raw: e.raw,
    ...(e.ruleId ? { ruleId: e.ruleId } : {}),
  };
}

function parseBlg(blg: string, mainPath: string, fileIds: Readonly<Record<string, number>>): LogEntry[] {
  let result;
  try {
    result = new BibLogParser(blg).parse();
  } catch {
    return [];   // neither BibTeX nor Biber output: nothing to report
  }
  return [...result.errors, ...result.warnings].map((e): LogEntry => ({
    level: e.level === 'error' ? 'error' : 'warning',
    source: result.source,
    message: e.message,
    ...locate(e.file || undefined, mainPath, fileIds),
    line: e.line,
    content: null,
    raw: e.raw,
  }));
}
