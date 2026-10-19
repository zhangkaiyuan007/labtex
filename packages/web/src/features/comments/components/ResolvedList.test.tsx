// The resolved list (DESIGN §2.5 已解决列表): newest resolution first, "来自 <file>", the comments read-only,
// "张三 10:42 标记为已解决"; reopening and deleting follow the same permissions as resolving (#67, #68).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectRole } from '@labtex/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { me, userSummary } from '../../../app/testing/fixtures.ts';
import { resetCommentsStoreForTests } from '../store.ts';
import { message, PROJECT, stubCommentsApi, T0, thread } from '../test-fixtures.ts';
import { ResolvedButton } from './ResolvedList.tsx';

const threads = [
  thread(1, { resolvedAt: T0 + 1000, resolvedBy: 2, createdBy: 2, pathHint: 'sections/method.tex', quotedText: 'the old claim',
    messages: [message(100, 1, { authorId: 2, body: 'fix this' })] }),
  thread(2, { resolvedAt: T0 + 5000, resolvedBy: 1, createdBy: 1, messages: [message(200, 2, { body: 'mine' })] }),
  thread(3),
];

function renderList(role: ProjectRole) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(qk.threads(PROJECT), threads);
  render(
    <QueryClientProvider client={qc}>
      <ResolvedButton threads={threads} projectId={PROJECT} role={role} meId={1} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '已解决 (2)' }));
  return qc;
}

beforeEach(() => {
  resetCommentsStoreForTests();
  useSession.setState({ me: me(1, 'Alice'), users: new Map([[1, userSummary(1, 'Alice')], [2, userSummary(2, 'Bob')]]) });
});
afterEach(() => vi.unstubAllGlobals());

test('newest resolution first, with file, quote, comments and who resolved it', async () => {
  stubCommentsApi();
  renderList('commenter');
  const items = await screen.findAllByRole('listitem');
  expect(items).toHaveLength(2);
  expect(items[0]!.textContent).toContain('mine');
  expect(items[1]!.textContent).toContain('来自 method.tex');
  expect(items[1]!.textContent).toContain('the old claim');
  expect(items[1]!.textContent).toContain('fix this');
  expect(items[1]!.textContent).toContain('Bob 10 月 14 日 15:05 标记为已解决');
});

test('a commenter reopens only their own; reopening sends resolved: false', async () => {
  const api = stubCommentsApi({ 'PATCH /api/threads/2': { thread: { ...threads[1]!, resolvedAt: null, resolvedBy: null } } });
  const qc = renderList('commenter');
  const items = await screen.findAllByRole('listitem');
  expect((within(items[1]!).getByRole('button', { name: '重新打开' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(items[0]!).getByRole('button', { name: '重新打开' }));
  await waitFor(() => expect(api.bodyOf('PATCH', '/api/threads/2')).toEqual({ resolved: false }));
  await waitFor(() => expect(qc.getQueryData<typeof threads>(qk.threads(PROJECT))![1]!.resolvedAt).toBeNull());
});

test('an editor may reopen and delete any', async () => {
  stubCommentsApi();
  renderList('editor');
  const items = await screen.findAllByRole('listitem');
  for (const item of items) {
    expect((within(item).getByRole('button', { name: '重新打开' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(item).getByRole('button', { name: '删除' }) as HTMLButtonElement).disabled).toBe(false);
  }
});

test('deleting asks inline first (a dialog would close the popover)', async () => {
  const api = stubCommentsApi({ 'DELETE /api/threads/2': { ok: true } });
  const qc = renderList('editor');
  const items = await screen.findAllByRole('listitem');
  fireEvent.click(within(items[0]!).getByRole('button', { name: '删除' }));
  const confirm = within(items[0]!).getByRole('group', { name: '删除批注线程' });
  expect(api.calls.filter(c => c.startsWith('DELETE'))).toEqual([]);
  fireEvent.click(within(confirm).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(api.calls).toContain('DELETE /api/threads/2'));
  await waitFor(() => expect(qc.getQueryData<typeof threads>(qk.threads(PROJECT))!.map(t => t.id)).toEqual([1, 3]));
});
