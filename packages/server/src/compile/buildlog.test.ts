// buildLog (ARCH §6.12 rule 2, §6.13): the parser thread for big logs, labtex's own hints, the page count.

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildLog, INFO_CTEX_CLASS, INFO_FORMAT_FALLBACK, INFO_USE_PDFLATEX, LOG_THREAD_MIN_BYTES, usePdflatexMessage, type BuildLogInput } from './buildlog.ts';
import { ThreadPool } from './threads.ts';

let dir: string;
const threads = new ThreadPool();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'labtex-buildlog-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => threads.close());

const ERROR_LOG = [
  'This is pdfTeX, Version 3.141592653',
  '(./main.tex',
  'LaTeX2e <2025-06-01>',
  './main.tex:3: Undefined control sequence.',
  'l.3 \\foo',
  '',
  ' )',
  'Output written on output.pdf (2 pages, 1234 bytes).',
  'Transcript written on output.log.',
].join('\n');

function input(p: Partial<BuildLogInput> = {}): BuildLogInput {
  return {
    dir, artifacts: ['output.log'], mainPath: 'main.tex', mainText: '\\documentclass{article}\n', fileIds: { 'main.tex': 3 },
    compiler: 'pdflatex', stage: 'fast', hasPdf: true, format: { state: 'disabled', hint: 'policy_off' }, medians: () => ({}), ...p,
  };
}

describe('buildLog', () => {
  test('a small log is parsed inline: entries with fileIds, counts, page count', async () => {
    writeFileSync(join(dir, 'output.log'), ERROR_LOG);
    const viaThread = vi.spyOn(threads, 'parseLog');
    const r = await buildLog(input(), threads);
    expect(viaThread).not.toHaveBeenCalled();
    expect(r.pageCount).toBe(2);
    expect(r.parsed).toMatchObject({ errors: 1, truncated: false, rawBytes: ERROR_LOG.length });
    expect(r.parsed!.entries[0]).toMatchObject({ level: 'error', path: 'main.tex', fileId: 3, line: 3 });
  });

  test('a log over 1 MiB goes to the parser thread and gives the same result; the page count comes from its end', async () => {
    const filler = Array.from({ length: Math.ceil(LOG_THREAD_MIN_BYTES / 15) }, (_, i) => `(./chapter${i % 7}.tex) [${i}]`).join('\n');
    const big = ERROR_LOG.replace('LaTeX2e <2025-06-01>', `LaTeX2e <2025-06-01>\n${filler}`);
    writeFileSync(join(dir, 'output.log'), big);
    const viaThread = vi.spyOn(threads, 'parseLog');
    const r = await buildLog(input(), threads);
    expect(viaThread).toHaveBeenCalledTimes(1);
    expect(r.pageCount).toBe(2);
    expect(r.parsed!.rawBytes).toBe(Buffer.byteLength(big));
    viaThread.mockRejectedValueOnce(new Error('thread gone'));
    const again = await buildLog(input(), threads);                 // falls back to parsing inline
    expect(again.parsed).toEqual(r.parsed);
  });

  test('labtex hints: format fallback, ctex class, and "could use pdflatex" for a lualatex build that loads nothing LuaTeX-only', async () => {
    writeFileSync(join(dir, 'output.log'), ERROR_LOG);
    const fb = await buildLog(input({ format: { state: 'fallback', hint: null } }), threads);
    expect(fb.parsed!.entries.at(-1)).toMatchObject({ level: 'info', source: 'labtex', message: INFO_FORMAT_FALLBACK });

    const ctex = await buildLog(input({ mainText: '% x\n\\documentclass[UTF8]{ctexart}\n', format: { state: 'disabled', hint: 'class_loads_fonts' } }), threads);
    expect(ctex.parsed!.entries.at(-1)!.message).toBe(INFO_CTEX_CLASS);
    const notCtex = await buildLog(input({ mainText: '\\documentclass{jlreq}\n', format: { state: 'disabled', hint: 'class_loads_fonts' } }), threads);
    expect(notCtex.parsed!.entries.some(e => e.source === 'labtex')).toBe(false);

    const lua = await buildLog(input({ compiler: 'lualatex', medians: () => ({ lualatex: 9000, pdflatex: 3000 }) }), threads);
    expect(lua.parsed!.entries.at(-1)!.message).toBe(`${INFO_USE_PDFLATEX}，预计快 3 倍`);
    writeFileSync(join(dir, 'output.log'), ERROR_LOG.replace('LaTeX2e', '(/usr/share/texmf/tex/latex/fontspec/fontspec.sty)\nLaTeX2e'));
    const needsLua = await buildLog(input({ compiler: 'lualatex' }), threads);
    expect(needsLua.parsed!.entries.some(e => e.source === 'labtex')).toBe(false);
  });

  test('no log and nothing to say → no log.json; a symlinked log is not read', async () => {
    expect(await buildLog(input({ artifacts: [] }), threads)).toEqual({ parsed: null, pageCount: null });
    symlinkSync('/etc/hostname', join(dir, 'output.log'));
    expect(await buildLog(input(), threads)).toEqual({ parsed: null, pageCount: null });
    const info = await buildLog(input({ artifacts: [], format: { state: 'fallback', hint: null } }), threads);
    expect(info.parsed!.entries.map(e => e.message)).toEqual([INFO_FORMAT_FALLBACK]);
  });

  test('the speed-up estimate needs pdflatex history and a real gain', () => {
    expect(usePdflatexMessage({})).toBe(INFO_USE_PDFLATEX);
    expect(usePdflatexMessage({ lualatex: 5000 })).toBe(INFO_USE_PDFLATEX);
    expect(usePdflatexMessage({ lualatex: 5000, pdflatex: 4800 })).toBe(INFO_USE_PDFLATEX);
    expect(usePdflatexMessage({ lualatex: 5000, pdflatex: 2000 })).toBe(`${INFO_USE_PDFLATEX}，预计快 2.5 倍`);
  });
});
