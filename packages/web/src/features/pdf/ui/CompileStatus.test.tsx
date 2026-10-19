// The status text next to the compile button (DESIGN §2.6, §4.12): "已过期" while a compile is behind the
// document, a failure opens the log, and screen readers hear only the final result.

import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { qk, queryClient } from '../../../app/query.ts';
import { dispatchServerEvent } from '../../../app/sse.ts';
import { resetSessionForTests } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { installCompileEvents, resetCompileEventsForTests } from '../compile/data.ts';
import { projectPdf, resetPdfStoreForTests } from '../store.ts';
import { build, compileState, job, PROJECT_ID, signIn, snapshot } from '../test-fixtures.ts';
import { CompileStatus } from './CompileStatus.tsx';

beforeEach(() => {
  resetCompileEventsForTests();
  resetPdfStoreForTests();
  resetSessionForTests();
  queryClient.clear();
  installCompileEvents();
  signIn();
});

function mount(snap = snapshot({ build: build() })) {
  queryClient.setQueryData(qk.compile(PROJECT_ID), snap);
  render(
    <QueryClientProvider client={queryClient}>
      <CompileStatus projectId={PROJECT_ID} />
    </QueryClientProvider>,
  );
  return screen.getByTestId(T.compileStatus);
}
const live = () => screen.getByRole('status');

describe('CompileStatus', () => {
  it('marks a running compile "已过期" once the document changed after it started', async () => {
    const status = mount(snapshot({ job: job({ stage: 'fast', requestedBy: [2] }) }));
    expect(status.textContent).toBe('预览 · 张三 触发');
    act(() => dispatchServerEvent({ type: 'compile.state', projectId: PROJECT_ID, state: compileState({ dirty: true, autoAt: Date.now() + 2500 }) }));
    await waitFor(() => expect(status.textContent).toBe('预览 · 张三 触发已过期'));
    expect(status.querySelector('.lt-pdf-stale')!.textContent).toBe('已过期');
  });

  it('opens the log from a failure', () => {
    const status = mount(snapshot({ build: build({ outcome: 'errors', errors: 3 }) }));
    expect(status.dataset.tone).toBe('danger');
    fireEvent.click(screen.getByRole('button', { name: /3 个错误/ }));
    expect(projectPdf(PROJECT_ID).logOpen).toBe(true);
  });

  it('announces the result once, not the steps on the way', async () => {
    mount(snapshot({ build: build(), job: null }));
    expect(live().textContent).toBe('');
    act(() => dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: job({ state: 'queued', queuePosition: 1 }) }));
    await waitFor(() => expect(screen.getByTestId(T.compileStatus).dataset.phase).toBe('queued'));
    act(() => dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: job({ stage: 'fast' }) }));
    await waitFor(() => expect(screen.getByTestId(T.compileStatus).dataset.phase).toBe('running-fast'));
    expect(live().textContent).toBe('');
    act(() => {
      dispatchServerEvent({ type: 'compile.build', projectId: PROJECT_ID, build: build({ outcome: 'errors', errors: 2 }) });
      dispatchServerEvent({ type: 'compile.job', projectId: PROJECT_ID, job: null });
    });
    await waitFor(() => expect(live().textContent).toBe('编译失败，2 个错误'));
  });
});
