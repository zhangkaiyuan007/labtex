// The rail's 批注 panel (fixed export ReviewPanel): the paper's open comments, detached first, then by file;
// picking one opens its file at the anchor through the EditorBus and hands the focus to that editor.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { EditorBusContext } from '../../../app/contexts.ts';
import type { EditorBus } from '../../../app/contracts.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { me, userSummary } from '../../../app/testing/fixtures.ts';
import { resetCommentsStoreForTests, useComments } from '../store.ts';
import { fakeBus, FILE, message, OTHER_FILE, PROJECT, stubCommentsApi, thread } from '../test-fixtures.ts';
import { ReviewPanel } from './ReviewPanel.tsx';

function renderPanel(bus: EditorBus | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(qk.threads(PROJECT), [
    thread(1, { lineHint: 9, messages: [message(100, 1, { body: 'later in main' })] }),
    thread(2, { lineHint: 2, messages: [message(200, 2, { body: 'early in main' }), message(201, 2, { authorId: 2 })] }),
    thread(3, { fileId: OTHER_FILE, pathHint: 'sections/intro.tex', messages: [message(300, 3, { body: 'intro' })] }),
    thread(4, { detachedAt: 1, messages: [message(400, 4, { body: 'lost its text' })] }),
    thread(5, { resolvedAt: 1, resolvedBy: 1, messages: [message(500, 5, { body: 'done' })] }),
  ]);
  render(
    <QueryClientProvider client={qc}>
      <EditorBusContext.Provider value={bus}>
        <ReviewPanel projectId={PROJECT} />
      </EditorBusContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  resetCommentsStoreForTests();
  useSession.setState({ me: me(1, 'Alice'), users: new Map([[1, userSummary(1, 'Alice')], [2, userSummary(2, 'Bob')]]) });
  stubCommentsApi();
});
afterEach(() => vi.unstubAllGlobals());

test('lists open comments: detached first, then per file by line; resolved ones only behind "已解决"', () => {
  renderPanel(fakeBus());
  const panel = screen.getByRole('region', { name: '批注' });
  const rows = within(panel).getAllByRole('button').filter(b => b.classList.contains('lt-thread-row')).map(b => b.textContent);
  expect(rows.map(r => r!.match(/lost its text|early in main|later in main|intro/)![0])).toEqual(['lost its text', 'early in main', 'later in main', 'intro']);
  expect(panel.textContent).toContain('游离批注（1）');
  expect(panel.textContent).toContain('1 条回复');
  expect(panel.textContent).not.toContain('done');
  expect(within(panel).getByRole('button', { name: '已解决 (1)' })).toBeTruthy();
});

test('showing the panel opens the review column; a row opens its file at the anchor and asks that editor to focus it', async () => {
  const bus = fakeBus();
  renderPanel(bus);
  expect(useComments.getState().panelOpen).toBe(true);
  fireEvent.click(screen.getByText('intro').closest('button')!);
  expect(bus.openFile).toHaveBeenCalledWith(OTHER_FILE, expect.objectContaining({ flash: true, anchor: { from: 'AA==', to: 'AA==' } }));
  expect(useComments.getState()).toMatchObject({ selectedThreadId: 3, scope: 'file', pendingFocus: { projectId: PROJECT, threadId: 3, opened: true, quiet: true } });

  fireEvent.click(screen.getByText('lost its text').closest('button')!);
  expect(bus.openFile).toHaveBeenLastCalledWith(FILE, { line: 1 });   // detached: near where it was
  await waitFor(() => expect(screen.getByText('lost its text').closest('button')!.hasAttribute('data-active')).toBe(true));
});
