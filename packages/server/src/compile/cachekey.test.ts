// cacheKey (ARCH §6.3), the job parameters that feed it (§6.8, §6.11, §6.16) and the §6.6 result table.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEFAULT_RUNTIME_SETTINGS, type WorkerHealth } from '@labtex/shared';
import type { JobResult } from '@labtex/shared/worker-protocol';
import { describe, expect, test } from 'vitest';
import type { ProjectSnapshot, SnapshotFile } from '../contracts.ts';
import { fakeProjectRow } from '../testing/fakes.ts';
import { cacheKey, type CacheKeyParams } from './cachekey.ts';
import { jobParams, outcomeOf } from './service.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const file = (fileId: number, path: string, content: string): SnapshotFile =>
  ({ fileId, path, kind: 'text', hash: sha(content), size: content.length, text: content });
const snap = (files: SnapshotFile[]): ProjectSnapshot => ({ projectId: 1, takenAt: 0, mainPath: 'main.tex', files });

const BASE: CacheKeyParams = {
  engineImpl: 'fake-1', rcHash: '-', compiler: 'pdflatex', mainPath: 'main.tex', shellEscape: 'off', includeOnly: null, memoize: false,
};
const FILES = [file(1, 'main.tex', 'a'), file(2, 'refs.bib', 'b')];

describe('cacheKey', () => {
  test('golden value (sha256 over the §6.3 recipe)', () => {
    expect(cacheKey(snap(FILES), BASE)).toBe('5b95403b452c438f3485f5c7965c236e5502f2f182027ebc326f433e7088a911');
  });

  test('does not depend on the order of the files, of includeOnly, the snapshot time or file ids', () => {
    const k = cacheKey(snap(FILES), { ...BASE, includeOnly: ['a', 'b'] });
    expect(cacheKey({ ...snap([...FILES].reverse()), takenAt: 99 }, { ...BASE, includeOnly: ['b', 'a'] })).toBe(k);
    expect(cacheKey(snap([file(7, 'main.tex', 'a'), file(8, 'refs.bib', 'b')]), { ...BASE, includeOnly: ['a', 'b'] })).toBe(k);
  });

  test('every parameter and every input changes the key', () => {
    const k = cacheKey(snap(FILES), BASE);
    const variants: Array<Partial<CacheKeyParams>> = [
      { engineImpl: 'texlive-2026' }, { rcHash: '0123456789abcdef' }, { compiler: 'xelatex' }, { mainPath: 'paper/main.tex' },
      { shellEscape: 'restricted' }, { includeOnly: [] }, { includeOnly: ['ch1'] }, { memoize: true },
    ];
    const keys = variants.map(v => cacheKey(snap(FILES), { ...BASE, ...v }));
    for (const v of keys) expect(v).not.toBe(k);
    expect(new Set(keys).size).toBe(keys.length);
    expect(cacheKey(snap([FILES[0]!, file(2, 'refs.bib', 'c')]), BASE)).not.toBe(k);   // content
    expect(cacheKey(snap([FILES[0]!, file(2, 'refs2.bib', 'b')]), BASE)).not.toBe(k);  // rename
    expect(cacheKey(snap([FILES[0]!]), BASE)).not.toBe(k);                              // deletion
  });
});

describe('jobParams', () => {
  const s = DEFAULT_RUNTIME_SETTINGS.compile;
  const health = (engine: WorkerHealth['engine']) => ({ engine, engineImpl: `${engine}-x`, rcHash: '-' }) as WorkerHealth;

  test('formatPolicy: fast only by default, pdflatex, xelatex behind formatXelatex, never with \\includeonly in a preview', () => {
    const p = fakeProjectRow({ id: 1 });
    expect(jobParams(p, health('texlive'), 'fast', s).formatPolicy).toBe('use');
    expect(jobParams(p, health('texlive'), 'full', s).formatPolicy).toBe('off');
    expect(jobParams(p, health('texlive'), 'full', { ...s, formatCacheStages: ['fast', 'full'] }).formatPolicy).toBe('use');
    expect(jobParams({ ...p, compiler: 'xelatex' }, health('texlive'), 'fast', s).formatPolicy).toBe('off');
    expect(jobParams({ ...p, compiler: 'xelatex' }, health('texlive'), 'fast', { ...s, formatXelatex: true }).formatPolicy).toBe('use');
    expect(jobParams({ ...p, compiler: 'lualatex' }, health('texlive'), 'fast', s).formatPolicy).toBe('off');
    expect(jobParams({ ...p, formatCache: false }, health('texlive'), 'fast', s).formatPolicy).toBe('off');
    expect(jobParams(p, health('texlive'), 'fast', { ...s, formatCache: false }).formatPolicy).toBe('off');
    const io = { ...p, includeOnly: ['ch1'] };
    expect(jobParams(io, health('texlive'), 'fast', s)).toMatchObject({ includeOnly: ['ch1'], formatPolicy: 'off' });
    expect(jobParams(io, health('texlive'), 'full', { ...s, formatCacheStages: ['full'] })).toMatchObject({ includeOnly: null, formatPolicy: 'use' });
  });

  test('timeouts: previews use fastTimeoutMs; full builds the project value capped at maxProjectTimeoutMs, else fullTimeoutMs', () => {
    const p = fakeProjectRow({ id: 1 });
    expect(jobParams(p, health('fake'), 'fast', s).timeoutMs).toBe(s.fastTimeoutMs);
    expect(jobParams(p, health('fake'), 'full', s).timeoutMs).toBe(s.fullTimeoutMs);
    expect(jobParams({ ...p, compileTimeoutMs: 600_000 }, health('fake'), 'full', s).timeoutMs).toBe(600_000);
    expect(jobParams({ ...p, compileTimeoutMs: 600_000 }, health('fake'), 'fast', s).timeoutMs).toBe(s.fastTimeoutMs);
    expect(jobParams({ ...p, compileTimeoutMs: 9_000_000 }, health('fake'), 'full', s).timeoutMs).toBe(s.maxProjectTimeoutMs);
  });

  test('memoize needs the project and site switches and an engine that runs it; full shell escape needs the admin switch', () => {
    const p = fakeProjectRow({ id: 1 });
    expect(jobParams(p, health('texlive'), 'fast', s).memoize).toBe(true);
    expect(jobParams(p, health('fake'), 'fast', s).memoize).toBe(true);
    expect(jobParams(p, health('tectonic'), 'fast', s).memoize).toBe(false);
    expect(jobParams({ ...p, memoize: false }, health('texlive'), 'fast', s).memoize).toBe(false);
    expect(jobParams(p, health('texlive'), 'fast', { ...s, memoize: false }).memoize).toBe(false);
    expect(jobParams({ ...p, shellEscape: 'full' }, health('texlive'), 'fast', s).shellEscape).toBe('restricted');
    expect(jobParams({ ...p, shellEscape: 'full' }, health('texlive'), 'fast', { ...s, allowFullShellEscape: true }).shellEscape).toBe('full');
    expect(jobParams({ ...p, shellEscape: 'restricted' }, health('texlive'), 'fast', s).shellEscape).toBe('restricted');
  });
});

describe('§6.6 result handling (before the log refines finished builds)', () => {
  const fx = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../../../fixtures/protocol/${name}.json`, import.meta.url), 'utf8')) as JobResult;

  test('the table: cancelled by whom, timeout, worker errors, finished with and without a PDF, no result at all', () => {
    expect(outcomeOf(fx('job-result.cancelled'), 'user')).toEqual({ outcome: 'cancelled', outcomeReason: 'user' });
    expect(outcomeOf(fx('job-result.cancelled'), 'preempted')).toEqual({ outcome: 'cancelled', outcomeReason: 'preempted' });
    expect(outcomeOf(fx('job-result.cancelled'), 'worker_down')).toEqual({ outcome: 'internal', outcomeReason: 'worker_down' });
    expect(outcomeOf(fx('job-result.timeout'), null)).toEqual({ outcome: 'timeout', outcomeReason: null });
    expect(outcomeOf(fx('job-result.error-blob-missing'), null)).toEqual({ outcome: 'internal', outcomeReason: 'blob_missing' });
    expect(outcomeOf(fx('job-result.error-output-too-large'), null)).toEqual({ outcome: 'internal', outcomeReason: 'output_too_large' });
    expect(outcomeOf(fx('job-result.finished-ok'), null)).toEqual({ outcome: 'ok', outcomeReason: null });
    expect(outcomeOf(fx('job-result.finished-no-pdf'), null).outcome).toBe('failed');
    expect(outcomeOf(null, null)).toEqual({ outcome: 'internal', outcomeReason: 'worker_down' });
    expect(outcomeOf(null, null, false)).toEqual({ outcome: 'internal', outcomeReason: 'internal' });
    expect(outcomeOf(null, 'shutdown')).toEqual({ outcome: 'cancelled', outcomeReason: 'shutdown' });
  });
});
