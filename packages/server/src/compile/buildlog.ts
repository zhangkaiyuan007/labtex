// A finished job's logs → log.json (ARCH §6.12 rule 2, §6.13): output.log and output.blg are parsed once
// per build — in the parser thread when the raw log is over 1 MiB — and labtex's own hints are added:
//   - the preamble format was used but fell back (§6.11);
//   - a ctex document class keeps the preamble from being precompiled (§6.11);
//   - a lualatex build that loaded nothing LuaTeX-only: "此项目可以用 pdflatex 编译，预计快 N 倍".
// Also the page count from `Output written on output.pdf (N pages, …)`, read from the end of the log so
// a log cut at LOG_PARSE_MAX_BYTES still has it.

import { join } from 'node:path';
import { LOG_PARSE_MAX_BYTES, type Compiler, type FormatState, type LogEntry, type ParsedLog, type Stage } from '@labtex/shared';
import { labtexInfo, pageCountOf, parseCompileLog, withInfo, type CompileLogInput, type CompileLogResult } from '@labtex/shared/latex';
import type { JobResult } from '@labtex/shared/worker-protocol';
import { log } from '../log.ts';
import { readWorkerFile } from './worker-files.ts';
import type { ThreadPool } from './threads.ts';

/** Logs above this size are parsed in the parser thread (§6.12). */
export const LOG_THREAD_MIN_BYTES = 1024 * 1024;
const BLG_MAX_BYTES = 4 * 1024 * 1024;
const LOG_TAIL_BYTES = 8 * 1024;

export const INFO_FORMAT_FALLBACK = '预编译导言区已失效，本次未使用';
export const INFO_CTEX_CLASS = '该文档类在类文件里加载字体，无法预编译导言区；改用 \\documentclass{article} 加 \\usepackage{ctex} 可以提速';
export const INFO_USE_PDFLATEX = '此项目可以用 pdflatex 编译';

const CTEX_CLASS_RE = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*ctex(?:art|rep|book|beamer)\s*\}/;
/** Files (from the log's file stack) and log text that show the document needs LuaTeX (§6.13). */
const LUA_FILE_RE = /(?:^|\/)(?:luacode\.sty|luatex[^/]*\.sty|fontspec\.sty|unicode-math\.sty)$|luaotfload/i;
const LUA_TEXT_RE = /\\directlua|luaotfload/;

export interface BuildLogInput {
  /** The build's directory (the worker's .tmp directory before finalizing). */
  dir: string;
  artifacts: readonly JobResult['artifacts'][number][];
  mainPath: string;
  /** Main file text of the snapshot (the ctex hint looks at its \documentclass); null when not text. */
  mainText: string | null;
  fileIds: Readonly<Record<string, number>>;
  compiler: Compiler;
  stage: Stage;
  hasPdf: boolean;
  format: { state: FormatState; hint: JobResult['format']['hint'] } | null;
  /** Median durations of the project's ok builds of this stage, by compiler (for "预计快 N 倍"). */
  medians(): Partial<Record<Compiler, number>>;
}

export interface BuildLogResult {
  /** null when the build has neither a log nor anything labtex wants to say. */
  parsed: ParsedLog | null;
  pageCount: number | null;
}

/** Strips a TeX comment from a line (keeps `\%`). */
const uncommented = (line: string) => line.replace(/(^|[^\\])%.*$/, '$1');

export async function buildLog(i: BuildLogInput, threads: ThreadPool): Promise<BuildLogResult> {
  const info: LogEntry[] = [];
  if (i.format?.state === 'fallback') info.push(labtexInfo(INFO_FORMAT_FALLBACK));
  if (i.format?.hint === 'class_loads_fonts' && i.mainText !== null
      && i.mainText.split(/\r?\n/).some(l => CTEX_CLASS_RE.test(uncommented(l)))) {
    info.push(labtexInfo(INFO_CTEX_CLASS));
  }

  const logFile = i.artifacts.includes('output.log')
    ? await readWorkerFile(join(i.dir, 'output.log'), LOG_PARSE_MAX_BYTES, LOG_TAIL_BYTES) : null;
  const blgFile = i.artifacts.includes('output.blg') ? await readWorkerFile(join(i.dir, 'output.blg'), BLG_MAX_BYTES) : null;
  if (!logFile && !blgFile && info.length === 0) return { parsed: null, pageCount: null };

  const text = logFile ? logFile.head.toString('utf8') : null;
  const input: CompileLogInput = {
    log: text, blg: blgFile ? blgFile.head.toString('utf8') : null, mainPath: i.mainPath, fileIds: i.fileIds,
    rawBytes: logFile?.size ?? 0, info,
  };
  let result: CompileLogResult;
  if ((logFile?.size ?? 0) > LOG_THREAD_MIN_BYTES) {
    try {
      result = await threads.parseLog(input);
    } catch (err) {
      log.warn('compile: log parse in the parser thread failed, parsing inline', { err });
      result = parseCompileLog(input);
    }
  } else {
    result = parseCompileLog(input);
  }

  let parsed = result.parsed;
  if (i.compiler === 'lualatex' && i.hasPdf && text !== null
      && !result.files.some(f => LUA_FILE_RE.test(f)) && !LUA_TEXT_RE.test(text)) {
    parsed = withInfo(parsed, [labtexInfo(usePdflatexMessage(i.medians()))]);
  }
  const tail = logFile && logFile.tail.length ? logFile.tail.toString('utf8') : text;
  return { parsed, pageCount: tail === null ? null : (pageCountOf(tail) ?? (text === null ? null : pageCountOf(text))) };
}

/** "此项目可以用 pdflatex 编译，预计快 N 倍"; without pdflatex history (or no gain) the estimate is left out. */
export function usePdflatexMessage(medians: Partial<Record<Compiler, number>>): string {
  const lua = medians.lualatex;
  const pdf = medians.pdflatex;
  if (lua === undefined || pdf === undefined || pdf <= 0) return INFO_USE_PDFLATEX;
  const n = Math.round((lua / pdf) * 10) / 10;
  return n >= 1.2 ? `${INFO_USE_PDFLATEX}，预计快 ${n} 倍` : INFO_USE_PDFLATEX;
}
