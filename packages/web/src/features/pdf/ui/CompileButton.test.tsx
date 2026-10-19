// CompileButton (DESIGN §4.12, §2.6 "编译下拉菜单"): the split pill follows the compile state, the main part
// compiles (chain), the menu holds auto compile, scope, preview-only, force, stop, clear cache and the footer.

import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { qk, queryClient } from '../../../app/query.ts';
import { resetSessionForTests } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import { installCompileEvents, resetCompileEventsForTests } from '../compile/data.ts';
import { resetPdfStoreForTests } from '../store.ts';
import { build, compileState, job, PROJECT_ID, projectDetail, signIn, snapshot } from '../test-fixtures.ts';
import { CompileButton } from './CompileButton.tsx';

const COMPILE = `POST /api/projects/${PROJECT_ID}/compile`;

function setup(snap = snapshot({ build: build() }), project = projectDetail()) {
  queryClient.setQueryData(qk.compile(PROJECT_ID), snap);
  queryClient.setQueryData(qk.project(PROJECT_ID), project);
  const fetch = stubJsonFetch({
    [COMPILE]: { status: 'queued', job: job({ state: 'queued' }) },
    [`POST /api/projects/${PROJECT_ID}/compile/stop`]: { ok: true },
    [`PATCH /api/projects/${PROJECT_ID}`]: { project: projectDetail({}, { autoCompile: false }) },
    'PATCH /api/me': { user: { ...projectDetail(), id: 1 } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CompileButton projectId={PROJECT_ID} />
    </QueryClientProvider>,
  );
  return fetch;
}

const bodyOf = (fn: ReturnType<typeof stubJsonFetch>['fn'], i: number) => JSON.parse(String(fn.mock.calls[i]![1]!.body));

async function openMenu() {
  fireEvent.click(screen.getByTestId(T.compileMenu));
  return screen.findByRole('menu');
}

beforeEach(() => {
  resetCompileEventsForTests();
  resetPdfStoreForTests();
  resetSessionForTests();
  queryClient.clear();
  installCompileEvents();
  signIn();
});
afterEach(() => vi.unstubAllGlobals());

describe('the main button', () => {
  it('compiles preview-then-full on click', async () => {
    const { fn, calls } = setup();
    const main = screen.getByTestId(T.compile);
    expect(main.textContent).toBe('重新编译');
    expect(main.dataset.phase).toBe('idle');
    fireEvent.click(main);
    await waitFor(() => expect(calls).toEqual([COMPILE]));
    expect(bodyOf(fn, 0)).toEqual({ mode: 'chain' });
    // The answer is in the cache at once: queued.
    await waitFor(() => expect(screen.getByTestId(T.compile).textContent).toBe('排队中'));
  });

  it('is busy, not faded and does nothing while compiling', async () => {
    const { calls } = setup(snapshot({ build: build(), job: job({ stage: 'fast', then: 'full' }) }));
    const main = screen.getByTestId(T.compile);
    expect(main.textContent).toBe('编译中…');
    expect(main.getAttribute('aria-busy')).toBe('true');
    expect(main.hasAttribute('disabled')).toBe(false);
    fireEvent.click(main);
    await new Promise(r => setTimeout(r, 10));
    expect(calls).toEqual([]);
  });

  it('is disabled while the compile service is offline', () => {
    setup(snapshot({ build: build(), worker: 'down' }));
    expect(screen.getByTestId(T.compile).hasAttribute('disabled')).toBe(true);
  });

  it('is striped while changes wait and nothing is scheduled', () => {
    setup(snapshot({ build: build(), state: compileState({ dirty: true, autoAt: null }) }));
    expect(screen.getByTestId(T.compile).closest('.lt-pdf-compile')!.hasAttribute('data-striped')).toBe(true);
  });

  it('follows compile events', async () => {
    setup();
    const { dispatchServerEvent } = await import('../../../app/sse.ts');
    const label = () => screen.getByTestId(T.compile).textContent;
    // Query observers are notified on the next tick, hence waitFor.
    act(() => dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: job({ state: 'queued', queuePosition: 2 }) }));
    await waitFor(() => expect(label()).toBe('排队中'));
    act(() => dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: job({ stage: 'fast' }) }));
    await waitFor(() => expect(label()).toBe('编译中…'));
    act(() => {
      dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: build() });
      dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: null });
    });
    await waitFor(() => expect(label()).toBe('重新编译'));
  });
});

describe('the menu', () => {
  it('has the groups of DESIGN §2.6 with the footer', async () => {
    setup();
    const menu = await openMenu();
    expect(within(menu).getByRole('menuitemcheckbox', { name: /本论文开启自动编译（空闲 2.5 秒）/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu).getByRole('menuitemcheckbox', { name: '我不触发自动编译' }).getAttribute('aria-checked')).toBe('false');
    expect(within(menu).getByRole('menuitemcheckbox', { name: '全文' }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: /停止编译/ }).getAttribute('aria-disabled')).toBe('true');
    expect(menu.textContent).toContain('pdflatex · main.tex · 论文设置…');
  });

  it('compiles the preview only, or forced', async () => {
    const { fn, calls } = setup();
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: /单遍预览/ }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(bodyOf(fn, 0)).toEqual({ mode: 'fast' });
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: '强制重新编译' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(bodyOf(fn, 1)).toEqual({ mode: 'chain', force: true });
  });

  it('stops a running compile', async () => {
    const { calls } = setup(snapshot({ build: build(), job: job() }));
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: '停止编译' }));
    await waitFor(() => expect(calls).toEqual([`POST /api/projects/${PROJECT_ID}/compile/stop`]));
  });

  it("switches the paper's auto compile and my own trigger", async () => {
    const { fn, calls } = setup();
    fireEvent.click(within(await openMenu()).getByRole('menuitemcheckbox', { name: /本论文开启自动编译/ }));
    await waitFor(() => expect(calls).toEqual([`PATCH /api/projects/${PROJECT_ID}`]));
    expect(bodyOf(fn, 0)).toEqual({ autoCompile: false });
    fireEvent.click(within(await openMenu()).getByRole('menuitemcheckbox', { name: '我不触发自动编译' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(bodyOf(fn, 1)).toEqual({ editorPrefs: { autoCompileTrigger: false } });
  });

  it('shows viewers the paper settings read-only', async () => {
    setup(snapshot({ build: build() }), projectDetail({ myRole: 'viewer' }));
    const menu = await openMenu();
    expect(within(menu).getByRole('menuitemcheckbox', { name: /本论文开启自动编译/ }).getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: '清除缓存后重新编译' }).getAttribute('aria-disabled')).toBe('true');
    // Compiling stays open to everyone (compile.run): content-addressed, nothing is wasted.
    expect(within(menu).getByRole('menuitem', { name: /单遍预览/ }).getAttribute('aria-disabled')).not.toBe('true');
  });
});
