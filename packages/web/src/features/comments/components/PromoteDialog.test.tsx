// "发到频道讨论" (DESIGN §2.5 提升到频道): the paper's own topic by default, other open topics of its channel
// to choose from, an optional note; the result is POST /api/threads/:id/promote (#69).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Topic } from '@labtex/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { qk } from '../../../app/query.ts';
import { clearToasts, Toaster } from '../../../app/ui/index.ts';
import { message, PROJECT, stubCommentsApi, thread } from '../test-fixtures.ts';
import { PromoteDialog } from './PromoteDialog.tsx';

const topic = (id: number, title: string, over: Partial<Topic> = {}): Topic => ({
  id, channelId: 3, kind: 'discussion', title, projectId: null, pinned: false, closed: false, resolved: false, pinnedMessageId: null,
  participantCount: 1, createdBy: 1, createdAt: 0, lastMessageAt: null, lastMessage: null, messageCount: 0, unread: 0, compileStatus: null, ...over,
});

function renderDialog() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(qk.threads(PROJECT), [thread(1)]);
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <PromoteDialog projectId={PROJECT} threadId={1} onClose={onClose} />
      <Toaster />
    </QueryClientProvider>,
  );
  return { qc, onClose };
}

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

test('defaults to the paper topic; a note is sent along; the thread remembers the message', async () => {
  const api = stubCommentsApi({
    'GET /api/channels/3/topics': { topics: [topic(30, '主稿 v3', { kind: 'paper', projectId: PROJECT }), topic(31, '实验设计'), topic(32, '旧话题', { closed: true })] },
    'POST /api/threads/1/promote': { message: message(500, 0, { container: { kind: 'topic', topicId: 30 }, kind: 'quote', promotedThreadId: 1 }) },
  });
  const { qc, onClose } = renderDialog();
  const dialog = await screen.findByRole('dialog', { name: '发到频道讨论' });
  await waitFor(() => expect(within(dialog).getByRole('button', { name: /本论文的话题/ })).toBeTruthy());
  fireEvent.change(within(dialog).getByLabelText('附一句话（可选）'), { target: { value: '大家看看这里' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '发到频道' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  // The paper topic is the server's default: no topicId in the request.
  expect(api.bodyOf('POST', '/api/threads/1/promote')).toEqual({ note: '大家看看这里' });
  expect(qc.getQueryData<ReturnType<typeof thread>[]>(qk.threads(PROJECT))![0]!.promotedMessageId).toBe(500);
});

test('another open topic of the channel can be chosen; closed topics are not offered', async () => {
  const api = stubCommentsApi({
    'GET /api/channels/3/topics': { topics: [topic(30, '主稿 v3', { kind: 'paper', projectId: PROJECT }), topic(31, '实验设计'), topic(32, '旧话题', { closed: true })] },
    'POST /api/threads/1/promote': { message: message(501, 0, { container: { kind: 'topic', topicId: 31 }, kind: 'quote' }) },
  });
  renderDialog();
  const dialog = await screen.findByRole('dialog', { name: '发到频道讨论' });
  const picker = await within(dialog).findByRole('button', { name: /本论文的话题/ });
  fireEvent.click(picker);
  const menu = await screen.findByRole('menu');
  await waitFor(() => expect(within(menu).getAllByRole('menuitemcheckbox').map(i => i.textContent)).toEqual(['主稿 v3（本论文的话题）', '实验设计']));
  fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: '实验设计' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '发到频道' }));
  await waitFor(() => expect(api.calls).toContain('POST /api/threads/1/promote'));
  expect(api.bodyOf('POST', '/api/threads/1/promote')).toEqual({ topicId: 31 });
});
