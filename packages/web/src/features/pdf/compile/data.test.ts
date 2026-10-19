// Compile data on the client (ARCH §8.3, §8.6): qk.compile follows compile.job / compile.build /
// compile.state / worker.status, qk.project follows project.settings, and an event that lands while the GET
// is in flight is not lost.

import type { ProjectDetail } from '@labtex/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { qk } from '../../../app/query.ts';
import { dispatchServerEvent } from '../../../app/sse.ts';
import type { CompileSnapshot } from '../local-types.ts';
import { projectPdf, resetPdfStoreForTests, usePdfStore } from '../store.ts';
import { build, compileState, job, PROJECT_ID, projectDetail, snapshot } from '../test-fixtures.ts';
import {
  applyAccepted, compileQuery, fetchCompile, findLatestPdfBuild, forgetUnshownPdfs, installCompileEvents, pdfUrl, resetCompileEventsForTests,
} from './data.ts';

let qc: QueryClient;

beforeEach(() => {
  resetCompileEventsForTests();
  resetPdfStoreForTests();
  installCompileEvents();
  qc = new QueryClient();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const compileOf = (id = PROJECT_ID) => qc.getQueryData<CompileSnapshot>(qk.compile(id));

describe('SSE patches', () => {
  it('applies job, build and state to a cached entry, and leaves absent entries absent', () => {
    qc.setQueryData(qk.compile(PROJECT_ID), snapshot());
    const j = job();
    dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: j }, qc);
    expect(compileOf()!.job).toEqual(j);
    const b = build();
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: b }, qc);
    dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: null }, qc);
    const s = compileState({ dirty: true, autoAt: 123 });
    dispatchServerEvent({ type: 'compile.state', projectId: PROJECT_ID, state: s }, qc);
    expect(compileOf()).toEqual({ build: b, job: null, state: s, worker: 'up' });

    dispatchServerEvent({ type: 'compile.job', projectId: 99, job: job({ projectId: 99 }) }, qc);
    expect(compileOf(99)).toBeUndefined();
  });

  it('makes a build with a PDF the one to show, and keeps the last good PDF after a failure', () => {
    const good = build();
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: good }, qc);
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(good);
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: build({ outcome: 'failed', hasPdf: false, artifacts: ['output.log', 'log.json'] }) }, qc);
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(good);
    const cacheHit = build({ cacheHit: true });
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: cacheHit }, qc);
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(cacheHit);
  });

  it('puts new builds at the top of a cached build list', () => {
    const older = build();
    qc.setQueryData(qk.builds(PROJECT_ID), [older]);
    const newer = build();
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: newer }, qc);
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: newer }, qc);
    expect(qc.getQueryData(qk.builds(PROJECT_ID))).toEqual([newer, older]);
  });

  it('applies worker.status to every project', () => {
    qc.setQueryData(qk.compile(1), snapshot());
    qc.setQueryData(qk.compile(2), snapshot());
    dispatchServerEvent({ type: 'worker.status', status: 'down', engineImpl: null }, qc);
    expect(compileOf(1)!.worker).toBe('down');
    expect(compileOf(2)!.worker).toBe('down');
  });

  it('applies project.settings to the cached project (the includeOnly banner of everyone)', () => {
    qc.setQueryData(qk.project(PROJECT_ID), projectDetail());
    const settings = { ...projectDetail().settings, includeOnly: ['ch2', 'ch3'], includeOnlyBy: 3 };
    dispatchServerEvent({ type: 'project.settings', projectId: PROJECT_ID, settings, by: 3 }, qc);
    expect(qc.getQueryData<ProjectDetail>(qk.project(PROJECT_ID))!.settings.includeOnly).toEqual(['ch2', 'ch3']);
  });

  it('stops after uninstalling', () => {
    resetCompileEventsForTests();
    qc.setQueryData(qk.compile(PROJECT_ID), snapshot());
    dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: job() }, qc);
    expect(compileOf()!.job).toBeNull();
  });
});

describe('fetching', () => {
  function deferredFetch() {
    let resolve!: (body: unknown) => void;
    const fn = vi.fn(
      () =>
        new Promise<Response>(r => {
          resolve = body => r(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }),
    );
    vi.stubGlobal('fetch', fn);
    return { fn, resolve: (body: unknown) => resolve(body) };
  }

  it('keeps events that arrived while the request was in flight', async () => {
    const f = deferredFetch();
    const pending = fetchCompile(PROJECT_ID);
    const newer = build();
    const state = compileState({ dirty: true });
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: newer }, qc);
    dispatchServerEvent({ type: 'compile.state', projectId: PROJECT_ID, state }, qc);
    dispatchServerEvent({ type: 'worker.status', status: 'down', engineImpl: null }, qc);
    // The server answers with what it had before those events.
    f.resolve(snapshot({ build: build(), job: job(), worker: 'up' }));
    const snap = await pending;
    expect(snap.build).toEqual(newer);
    expect(snap.state).toEqual(state);
    expect(snap.worker).toBe('down');
    expect(snap.job).not.toBeNull();   // no job event arrived: the server's value stands
  });

  it('counts an entry fetched before the handlers existed as stale, later ones as fresh', () => {
    resetCompileEventsForTests();
    installCompileEvents(() => 5000);
    const staleTime = compileQuery(PROJECT_ID).staleTime;
    expect(staleTime({ state: { dataUpdatedAt: 4999 } })).toBe(0);
    expect(staleTime({ state: { dataUpdatedAt: 5000 } })).toBe(Number.POSITIVE_INFINITY);
  });

  it('brings the PDF on screen up to date when events were lost, and keeps the last good one after a failure', async () => {
    const seen = build();
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: seen }, qc);
    // Builds made while this tab slept past the replay buffer: the refetch after the resync has them.
    const missed = build();
    let f = deferredFetch();
    let pending = fetchCompile(PROJECT_ID);
    f.resolve(snapshot({ build: missed }));
    await pending;
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(missed);

    f = deferredFetch();
    pending = fetchCompile(PROJECT_ID);
    f.resolve(snapshot({ build: build({ outcome: 'failed', hasPdf: false, artifacts: ['output.log', 'log.json'] }) }));
    await pending;
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(missed);
  });

  it('never goes back to an older PDF than an event delivered during the request', async () => {
    const f = deferredFetch();
    const pending = fetchCompile(PROJECT_ID);
    const newer = build();
    dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: newer }, qc);
    f.resolve(snapshot({ build: build() }));
    await pending;
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(newer);
  });

  it('makes panes not on screen forget their PDF after a resync, so they resolve it afresh', () => {
    const onScreen = build({ projectId: 1 });
    const hidden = build({ projectId: 2 });
    dispatchServerEvent({ type: 'compile.build', projectId: 1, build: onScreen }, qc);
    dispatchServerEvent({ type: 'compile.build', projectId: 2, build: hidden }, qc);
    usePdfStore.getState().patch(1, { shownBuildId: onScreen.buildId });
    forgetUnshownPdfs();
    expect(projectPdf(1).pdfBuild).toEqual(onScreen);
    expect(projectPdf(2).pdfBuild).toBeNull();
  });

  it('finds the newest build with a PDF in the build list', async () => {
    const withPdf = build();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ builds: [build({ hasPdf: false, artifacts: ['log.json'] }), withPdf, build()] }), { status: 200 })),
    );
    expect(await findLatestPdfBuild(PROJECT_ID)).toEqual(withPdf);
  });
});

describe('the POST answer', () => {
  it('applies a cache hit as a build and a queued request as a job', () => {
    qc.setQueryData(qk.compile(PROJECT_ID), snapshot());
    const b = build({ cacheHit: true });
    applyAccepted(qc, PROJECT_ID, { status: 'cached', build: b });
    expect(compileOf()!.build).toEqual(b);
    expect(projectPdf(PROJECT_ID).pdfBuild).toEqual(b);
    const j = job({ state: 'queued' });
    applyAccepted(qc, PROJECT_ID, { status: 'queued', job: j });
    expect(compileOf()!.job).toEqual(j);
  });

  it('serves PDFs from the build artifact URL', () => {
    const b = build({ buildId: 'mgj1s2x0-ab12' });
    expect(pdfUrl(b)).toBe(`/api/projects/${PROJECT_ID}/builds/mgj1s2x0-ab12/files/output.pdf`);
  });
});
