// Logs on demand (ARCH §6.13 "按需取日志"): only for builds with errors or warnings, or with the panel open;
// the list from ?view=summary, one entry in full from ?entry=<i>.

import type { LogEntry, ParsedLog } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { qk, queryClient } from '../../../app/query.ts';
import { build, PROJECT_ID, snapshot } from '../test-fixtures.ts';
import { ensureEntry, ensureLog, ensureRawLog, logUrl, logWanted, resetLogStoreForTests, subscribeLatestLog, useLogStore } from './log-data.ts';

const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
  level: 'error', source: 'latex', message: 'Undefined control sequence.', path: 'main.tex', fileId: 101, line: 12, content: null, raw: '', ...over,
});
const parsed = (entries: LogEntry[]): ParsedLog => ({
  entries, errors: entries.filter(e => e.level === 'error').length, warnings: entries.filter(e => e.level === 'warning').length,
  typesetting: 0, truncated: false, rawBytes: 1000,
});

let requests: string[];

function stubLogFetch(body: (url: string) => unknown | [number, unknown]) {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      requests.push(url);
      const b = body(url);
      const [status, json] = Array.isArray(b) && typeof b[0] === 'number' ? (b as [number, unknown]) : [200, b];
      return new Response(typeof json === 'string' ? json : JSON.stringify(json), { status });
    }),
  );
}
const flush = () => new Promise<void>(r => setTimeout(r, 0));

beforeEach(() => {
  resetLogStoreForTests();
  queryClient.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('logWanted', () => {
  it('wants the log of a build with errors or warnings, or when the panel is open', () => {
    expect(logWanted(build({ errors: 0, warnings: 0 }), false)).toBe(false);
    expect(logWanted(build({ errors: 2 }), false)).toBe(true);
    expect(logWanted(build({ warnings: 1 }), false)).toBe(true);
    expect(logWanted(build({ errors: 0, warnings: 0 }), true)).toBe(true);
  });

  it('never wants a log the build does not have', () => {
    expect(logWanted(build({ errors: 3, artifacts: ['output.pdf'] }), true)).toBe(false);
    expect(logWanted(null, true)).toBe(false);
  });
});

describe('fetching', () => {
  it('takes the summary view, once per build', async () => {
    const b = build({ buildId: 'mgj1s2x0-ab12' });
    const log = parsed([entry()]);
    stubLogFetch(() => log);
    ensureLog(b);
    ensureLog(b);
    expect(requests).toEqual([`/api/projects/${PROJECT_ID}/builds/mgj1s2x0-ab12/files/log.json?view=summary`]);
    expect(useLogStore.getState().logs[b.buildId]).toEqual({ status: 'loading' });
    await flush();
    expect(useLogStore.getState().logs[b.buildId]).toEqual({ status: 'ready', value: log });
    ensureLog(b);
    expect(requests).toHaveLength(1);
  });

  it('fetches one entry in full, and the raw log', async () => {
    const b = build();
    stubLogFetch(url => (url.endsWith('output.log') ? 'This is pdfTeX…' : entry({ raw: '! Undefined control sequence.\nl.12 \\foo' })));
    ensureEntry(b, 3);
    ensureRawLog(b);
    expect(requests).toEqual([logUrl(b, 'entry=3'), `/api/projects/${PROJECT_ID}/builds/${b.buildId}/files/output.log`]);
    await flush();
    expect(useLogStore.getState().entries[`${b.buildId}:3`]).toMatchObject({ status: 'ready', value: { raw: '! Undefined control sequence.\nl.12 \\foo' } });
    expect(useLogStore.getState().raw[b.buildId]).toEqual({ status: 'ready', value: 'This is pdfTeX…' });
  });

  it('records a failure in words and retries on the next ask', async () => {
    const b = build();
    stubLogFetch(() => [404, { error: { code: 'not_found', message: 'gone' } }]);
    ensureLog(b);
    await flush();
    expect(useLogStore.getState().logs[b.buildId]).toEqual({ status: 'error', message: '这次编译的日志已经被清理' });
    ensureLog(b);
    expect(requests).toHaveLength(2);
  });

  it('keeps the logs of the eight latest builds', async () => {
    stubLogFetch(() => parsed([]));
    const builds = Array.from({ length: 9 }, () => build());
    for (const b of builds) ensureLog(b);
    await flush();
    const cached = Object.keys(useLogStore.getState().logs);
    expect(cached).toHaveLength(8);
    expect(cached).not.toContain(builds[0]!.buildId);
  });
});

describe('subscribeLatestLog (the editor markers)', () => {
  it('fetches nothing for a clean build, and the summary once a build has errors', async () => {
    stubLogFetch(() => parsed([entry()]));
    const clean = build({ errors: 0, warnings: 0 });
    queryClient.setQueryData(qk.compile(PROJECT_ID), snapshot({ build: clean }));
    const cb = vi.fn();
    const stop = subscribeLatestLog(PROJECT_ID, cb);
    expect(cb).toHaveBeenLastCalledWith(clean, null);
    await flush();
    expect(requests).toEqual([]);

    const failing = build({ outcome: 'errors', errors: 1 });
    queryClient.setQueryData(qk.compile(PROJECT_ID), snapshot({ build: failing }));
    await flush();
    expect(requests).toEqual([logUrl(failing, 'view=summary')]);
    expect(cb).toHaveBeenLastCalledWith(failing, parsed([entry()]));

    stop();
    queryClient.setQueryData(qk.compile(PROJECT_ID), snapshot({ build: build({ errors: 5 }) }));
    await flush();
    expect(requests).toHaveLength(1);
  });
});
