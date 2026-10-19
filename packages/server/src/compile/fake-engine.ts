// The fake TeX engine of ARCH §6.15, in TypeScript: directive parsing and byte-for-byte deterministic
// outputs (output.pdf, output.log, output.synctex.gz). fake-worker.ts runs it in process for core's tests
// and e2e; the Rust worker's fake_tex.rs follows the same specification.
//
// Interpretations of §6.15 (recorded in docs/wp/WP4.md and docs/contract-changes.md):
//   - pages: every line starting a `\section{…}` (or `\section*{…}`) opens a page; a document without
//     sections has one page. SyncTeX records exist for the lines from the first section on (for every
//     line when there is no section), so no two lines of a page share a position: line L of the section
//     starting at line S sits at v = 72 + 14 × (L − S), h = 72, 451 × 10 bp; lines above the first
//     section behave like a preamble and have no record;
//   - the log follows TeX Live with -file-line-error: `./<mainBase>:12: msg`, `l.12 <source>`, a blank
//     continuation line, one help line, an empty line;
//   - `outcome=errors|failed` without an `error=` directive reports one generic error at line 1.

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Compiler, Stage } from '@labtex/shared';
import type { ManifestEntry } from '@labtex/shared/worker-protocol';

export const FAKE_ENGINE_IMPL = 'fake-1';
/** sp per bp (the SyncTeX unit conversion, synctex_parser.c). */
export const SP_PER_BP = 65_781.76;

export type FakeOutcome = 'ok' | 'errors' | 'failed' | 'timeout' | 'crash';

export interface FakeDirectives {
  delayMs: number | null;
  outcome: FakeOutcome;
  errors: Array<{ line: number; message: string }>;
  warnings: Array<{ line: number; message: string }>;
  fmt: 'fail' | 'badfmt' | null;
  oom: boolean;
  memoize: number | null;
  /** Worker-only directives (symlink=, symlinkdir=): accepted and ignored in process. */
  ignored: string[];
}

const DIRECTIVE_RE = /^\s*%!fake\s+([a-z]+)(?:=(.*?))?\s*$/;
const OUTCOMES: readonly FakeOutcome[] = ['ok', 'errors', 'failed', 'timeout', 'crash'];

export function parseDirectives(mainText: string): FakeDirectives {
  const d: FakeDirectives = { delayMs: null, outcome: 'ok', errors: [], warnings: [], fmt: null, oom: false, memoize: null, ignored: [] };
  for (const line of mainText.split(/\r?\n/)) {
    const m = DIRECTIVE_RE.exec(line);
    if (!m) continue;
    const [, key, value = ''] = m;
    const lineMessage = () => {
      const i = value.indexOf(':');
      const n = Number(value.slice(0, i));
      return i > 0 && Number.isInteger(n) && n > 0 ? { line: n, message: value.slice(i + 1) } : null;
    };
    switch (key) {
      case 'delay': {
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) d.delayMs = n;
        break;
      }
      case 'outcome':
        if ((OUTCOMES as readonly string[]).includes(value)) d.outcome = value as FakeOutcome;
        break;
      case 'error': {
        const e = lineMessage();
        if (e) d.errors.push(e);
        break;
      }
      case 'warning': {
        const w = lineMessage();
        if (w) d.warnings.push(w);
        break;
      }
      case 'fmt':
        if (value === 'fail' || value === 'badfmt') d.fmt = value;
        break;
      case 'oom':
        d.oom = true;
        break;
      case 'memoize': {
        const n = Number(value);
        if (Number.isInteger(n) && n >= 0) d.memoize = n;
        break;
      }
      default:
        d.ignored.push(key!);
    }
  }
  if ((d.outcome === 'errors' || d.outcome === 'failed') && d.errors.length === 0) {
    d.errors.push({ line: 1, message: 'LaTeX Error: fake failure.' });
  }
  d.errors.sort((a, b) => a.line - b.line);
  return d;
}

/** sha256 over the manifest in path order, the first 12 hex digits (§6.15 `digest12`). */
export function manifestDigest12(manifest: readonly ManifestEntry[]): string {
  const h = createHash('sha256');
  for (const m of [...manifest].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${m.path}\0${m.hash}\n`);
  return h.digest('hex').slice(0, 12);
}

export interface FakePage { title: string | null; startLine: number }

/** The lines of a source file; a final newline does not start another line. */
export function sourceLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const SECTION_RE = /\\section\*?\s*\{([^}]*)\}/;

/** Pages of the fake document: one per `\section`, or a single untitled page. Lines are 1-based. */
export function fakePages(mainText: string): FakePage[] {
  const pages: FakePage[] = [];
  sourceLines(mainText).forEach((line, i) => {
    const m = SECTION_RE.exec(line.replace(/(^|[^\\])%.*$/, '$1'));
    if (m) pages.push({ title: m[1]!.trim(), startLine: i + 1 });
  });
  return pages.length ? pages : [{ title: null, startLine: 1 }];
}

/** Where §6.15 puts line `line` of the main file: page (1-based) and box, in bp from the top-left; null = no record. */
export function fakeLinePosition(pages: readonly FakePage[], line: number, lineCount: number): { page: number; h: number; v: number; width: number; height: number } | null {
  if (line < 1 || line > lineCount || line < pages[0]!.startLine) return null;
  let p = 0;
  while (p + 1 < pages.length && pages[p + 1]!.startLine <= line) p++;
  return { page: p + 1, h: 72, v: 72 + 14 * (line - pages[p]!.startLine), width: 451, height: 10 };
}

// ---------------------------------------------------------------------------------------------------
// output.pdf
// ---------------------------------------------------------------------------------------------------

/** PDF string literal: ASCII only (Helvetica's WinAnsi subset is enough for the test text). */
function pdfString(s: string): string {
  return `(${s.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, ch => `\\${ch}`)})`;
}

/** A minimal, valid PDF: A4 pages, Helvetica 12 pt, `labtex-fake <digest12> <stage>` then the section title. */
export function fakePdf(pages: readonly FakePage[], digest12: string, stage: Stage): Uint8Array {
  const objects: string[] = [];                // objects[i] is object number i + 1
  const pageCount = pages.length;
  const kids = pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ');
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  pages.forEach((page, i) => {
    const lines = [`labtex-fake ${digest12} ${stage}`];
    if (page.title !== null) lines.push(page.title);
    const text = lines.map((l, j) => (j === 0 ? `${pdfString(l)} Tj` : `0 -14 Td ${pdfString(l)} Tj`)).join(' ');
    const content = `BT /F1 12 Tf 72 760 Td ${text} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---------------------------------------------------------------------------------------------------
// output.synctex.gz
// ---------------------------------------------------------------------------------------------------

const sp = (bp: number) => Math.round(bp * SP_PER_BP);

/** Real SyncTeX text (synctex(5)): one hbox per mapped line of the main file, under a page-sized vbox. */
export function fakeSynctexText(mainPath: string, mainText: string): string {
  const pages = fakePages(mainText);
  const lineCount = sourceLines(mainText).length;
  const out: string[] = [
    'SyncTeX Version:1', `Input:1:/work/${mainPath}`, 'Output:pdf', 'Magnification:1000', 'Unit:1', 'X Offset:0', 'Y Offset:0', 'Content:',
  ];
  let records = 0;
  pages.forEach((page, i) => {
    const n = i + 1;
    out.push(`{${n}`, `[1,${page.startLine}:0,${sp(842)}:${sp(595)},${sp(842)},0`);
    const end = i + 1 < pages.length ? pages[i + 1]!.startLine - 1 : lineCount;
    for (let line = page.startLine; line <= end; line++) {
      const pos = fakeLinePosition(pages, line, lineCount)!;
      out.push(`(1,${line}:${sp(pos.h)},${sp(pos.v + pos.height)}:${sp(pos.width)},${sp(pos.height)},0`, ')');
      records++;
    }
    out.push(']', `}${n}`);
  });
  out.push('Postamble:', `Count:${records}`, 'Post scriptum:', '');
  return out.join('\n');
}

export function fakeSynctexGz(mainPath: string, mainText: string): Uint8Array {
  // zlib writes a fixed header (no file name, mtime 0), so equal input gives equal bytes.
  return gzipSync(Buffer.from(fakeSynctexText(mainPath, mainText), 'utf8'), { level: 6 });
}

// ---------------------------------------------------------------------------------------------------
// output.log
// ---------------------------------------------------------------------------------------------------

export interface FakeLogInput {
  mainBase: string;
  mainText: string;
  directives: FakeDirectives;
  compiler: Compiler;
  stage: Stage;
  /** Pages and size of the PDF written; null = no PDF (failed, crash, oom). */
  pdf: { pages: number; bytes: number } | null;
  usedFormat: boolean;
  /** crash and oom stop in the middle: no closing lines. */
  truncated?: boolean;
}

export function fakeLog(i: FakeLogInput): string {
  const src = i.mainText.split(/\r?\n/);
  const out: string[] = [
    `This is fake-tex, Version 1 (${FAKE_ENGINE_IMPL}, ${i.compiler}, ${i.stage})${i.usedFormat ? ' (preloaded format=preamble)' : ''}`,
    ' restricted \\write18 enabled.',
    `**${i.mainBase}`,
    `(./${i.mainBase}`,
    'LaTeX2e <fake>',
  ];
  for (const e of i.directives.errors) {
    const text = (src[e.line - 1] ?? '').trim().slice(0, 60);
    out.push(`./${i.mainBase}:${e.line}: ${e.message}`, `l.${e.line} ${text}`, ' '.repeat(Math.min(79, 4 + String(e.line).length + text.length)),
      '(fake-tex) This error was requested by a %!fake error= directive.', '');
  }
  if (i.truncated) return out.join('\n') + '\n';
  for (const w of i.directives.warnings) out.push('', `LaTeX Warning: ${w.message}`, '');
  if (i.pdf) out.push(Array.from({ length: i.pdf.pages }, (_, k) => `[${k + 1}]`).join(' '));
  out.push(' )');
  if (i.pdf) out.push(`Output written on output.pdf (${i.pdf.pages} page${i.pdf.pages === 1 ? '' : 's'}, ${i.pdf.bytes} bytes).`);
  else out.push('No pages of output.');
  out.push('Transcript written on output.log.', '');
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------------
// Preamble split (§6.11), as much as the fake needs: the dumpable part decides the format's baseKey.
// ---------------------------------------------------------------------------------------------------

const FONT_LINE = /^\s*\\(?:(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|xeCJK|ctex|polyglossia|mathspec|fontsetup)\b[^}]*\}|setmainfont|setsansfont|setmonofont|newfontfamily|newfontface|setmathfont|setCJK\w*font|defaultfontfeatures|xeCJKsetup|ctexset)/;
const FONT_CLASS = /^(ctex(art|rep|book|beamer)|ltj\w*|jlreq|bxjs\w*)$/;

export type SplitResult =
  | { state: 'ok'; baseKey: string; dumpable: string }
  | { state: 'disabled' | 'unsupported'; hint: 'no_begin_document' | 'class_loads_fonts' | 'lualatex' };

const uncommented = (line: string) => line.replace(/(^|[^\\])%.*$/, '$1');

export function splitPreamble(mainText: string, compiler: Compiler, engineImpl = FAKE_ENGINE_IMPL): SplitResult {
  if (compiler === 'lualatex') return { state: 'unsupported', hint: 'lualatex' };
  const lines = mainText.split(/\r?\n/);
  const B = lines.findIndex(l => /\\begin\s*\{document\}/.test(uncommented(l)));
  if (B < 0) return { state: 'disabled', hint: 'no_begin_document' };
  const D = lines.findIndex(l => /\\documentclass/.test(uncommented(l)));
  const cls = D >= 0 ? /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(uncommented(lines[D]!))?.[1]?.trim() : undefined;
  if (cls !== undefined && FONT_CLASS.test(cls)) return { state: 'disabled', hint: 'class_loads_fonts' };
  let M = lines.slice(0, B).findIndex(l => /\\endofdump|\\csname\s+endofdump\\endcsname/.test(uncommented(l)));
  if (M < 0) {
    if (compiler === 'pdflatex') {
      M = B;
    } else {
      const k = lines.slice(0, B).findIndex(l => FONT_LINE.test(uncommented(l)));
      M = k < 0 ? B : k;
      if (M <= D) return { state: 'disabled', hint: 'class_loads_fonts' };
    }
  }
  const dumpable = lines.slice(0, M).join('\n');
  const baseKey = createHash('sha256').update(`fmt-v1\0${engineImpl}\0${compiler}\0${dumpable}`).digest('hex');
  return { state: 'ok', baseKey, dumpable };
}

/** `\usepackage{memoize}` (or \RequirePackage) already in the main file: the worker does not inject it (§6.8). */
export function loadsMemoize(mainText: string): boolean {
  return mainText.split(/\r?\n/).some(l => /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bmemoize\b[^}]*\}/.test(uncommented(l)));
}
