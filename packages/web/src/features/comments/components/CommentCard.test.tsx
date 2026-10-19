// CommentCard (DESIGN §4.10): permissions of resolve / delete per role and starter (ARCH §4.3, #67, #68),
// replies with the ignored-mention notice (§8.7), the resolve toast with undo, truncation, the "已发到" link.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CommentThread, ProjectRole } from '@labtex/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { channel, me, userSummary } from '../../../app/testing/fixtures.ts';
import { T } from '../../../app/testids.ts';
import { clearToasts, Toaster } from '../../../app/ui/index.ts';
import { message, PROJECT, stubCommentsApi, thread } from '../test-fixtures.ts';
import { CommentCard } from './CommentCard.tsx';

function renderCard(t: CommentThread, role: ProjectRole, opts: { onPromote?: () => void } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(qk.threads(PROJECT), [t]);
  const ui = render(
    <QueryClientProvider client={qc}>
      <CommentCard thread={t} projectId={PROJECT} role={role} onPromote={opts.onPromote} />
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...ui, qc };
}

const resolveButton = () => screen.getByTestId(T.threadResolve) as HTMLButtonElement;

async function openMenu(label = '更多操作') {
  fireEvent.click(screen.getByRole('button', { name: label }));
  return screen.findByRole('menu');
}

beforeEach(() => {
  useSession.setState({
    me: me(1, 'Alice'),
    users: new Map([[1, userSummary(1, 'Alice')], [2, userSummary(2, 'Bob')], [3, userSummary(3, 'Carol')]]),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

describe('who may resolve and delete', () => {
  const bobsThread = thread(1, { createdBy: 2, messages: [message(100, 1, { authorId: 2, body: 'Bob asks' })] });

  test('a commenter cannot resolve or delete someone else\'s thread; an editor can', () => {
    stubCommentsApi();
    const { unmount } = renderCard(bobsThread, 'commenter');
    expect(resolveButton().disabled).toBe(true);
    unmount();
    renderCard(bobsThread, 'editor');
    expect(resolveButton().disabled).toBe(false);
  });

  test('the starter resolves their own; may delete only while nobody else replied', async () => {
    stubCommentsApi();
    const mine = thread(2, { createdBy: 1, messages: [message(200, 2, { authorId: 1 })] });
    const { unmount } = renderCard(mine, 'commenter');
    expect(resolveButton().disabled).toBe(false);
    let menu = await openMenu();
    expect(within(menu).getByRole('menuitem', { name: '删除' }).getAttribute('aria-disabled')).toBeNull();
    unmount();

    renderCard({ ...mine, messages: [...mine.messages, message(201, 2, { authorId: 2, body: 'reply' })] }, 'commenter');
    menu = await openMenu();
    expect(within(menu).getByRole('menuitem', { name: '删除' }).getAttribute('aria-disabled')).toBe('true');
    // Editing is the author's own (#40): the first comment is mine.
    expect(within(menu).getByRole('menuitem', { name: '编辑' })).toBeTruthy();
  });

  test('a viewer reads but has no reply box and cannot resolve', () => {
    stubCommentsApi();
    renderCard(thread(3), 'viewer');
    expect(screen.queryByTestId(T.threadReply)).toBeNull();
    expect(resolveButton().disabled).toBe(true);
  });

  test('✓ is disabled while the reply box holds an unsent reply (DESIGN §2.5)', () => {
    stubCommentsApi();
    renderCard(thread(4), 'editor');
    expect(resolveButton().disabled).toBe(false);
    fireEvent.change(screen.getByTestId(T.threadReply), { target: { value: 'draft' } });
    expect(resolveButton().disabled).toBe(true);
  });
});

describe('actions', () => {
  test('Enter sends a reply; people without access are reported back', async () => {
    const reply = message(150, 1, { authorId: 1, body: '@carol look' });
    const api = stubCommentsApi({ 'POST /api/threads/1/messages': { message: reply, ignoredMentions: [3] } });
    const { qc } = renderCard(thread(1), 'commenter');
    const box = screen.getByTestId(T.threadReply) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '@carol look' } });
    fireEvent.keyDown(box, { key: 'Escape' });   // close the @ completion first
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.calls).toContain('POST /api/threads/1/messages'));
    expect(api.bodyOf<{ body: string; clientNonce: string }>('POST', '/api/threads/1/messages')).toMatchObject({ body: '@carol look' });
    await waitFor(() => expect(screen.getAllByText('Carol 看不到这篇论文，没有通知他').length).toBeGreaterThan(0));
    expect(box.value).toBe('');
    expect(qc.getQueryData<CommentThread[]>(qk.threads(PROJECT))![0]!.messages.map(m => m.id)).toEqual([100, 150]);
  });

  test('sending the same reply again after a failure reuses its clientNonce (#66 dedupes it); the next reply gets a new one', async () => {
    const api = stubCommentsApi({ 'POST /api/threads/1/messages': { message: message(150, 1, { body: 'same words' }), ignoredMentions: [] } });
    const answer = api.fn.getMockImplementation()!;
    let failNext = true;
    api.fn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: { code: 'internal', message: 'lost' } }), { status: 502 });
      }
      return answer(url, init);
    });
    renderCard(thread(1), 'commenter');
    const box = screen.getByTestId(T.threadReply) as HTMLTextAreaElement;
    const nonces = () => api.fn.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => (JSON.parse(init!.body as string) as { clientNonce: string }).clientNonce);

    fireEvent.change(box, { target: { value: 'same words' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(nonces()).toHaveLength(1));
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.value).toBe('same words');                 // the failed reply stays in the box
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.value).toBe(''));
    expect(nonces()[1]).toBe(nonces()[0]);

    fireEvent.change(box, { target: { value: 'same words' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(nonces()).toHaveLength(3));
    expect(nonces()[2]).not.toBe(nonces()[0]);
  });

  test('Shift+Enter is a new line, not a send', () => {
    const api = stubCommentsApi();
    renderCard(thread(1), 'commenter');
    const box = screen.getByTestId(T.threadReply);
    fireEvent.change(box, { target: { value: 'line one' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(api.calls.filter(c => c.startsWith('POST'))).toEqual([]);
  });

  test('resolving shows "已解决 · 撤销"; undo reopens', async () => {
    const t = thread(1);
    const api = stubCommentsApi({ 'PATCH /api/threads/1': { thread: { ...t, resolvedAt: 9, resolvedBy: 1 } } });
    renderCard(t, 'editor');
    fireEvent.click(resolveButton());
    expect(screen.getByTestId(T.thread(1)).hasAttribute('data-leaving')).toBe(true);   // folding away (§2.5)
    await waitFor(() => expect(screen.getAllByText('已解决').length).toBeGreaterThan(0));
    expect(api.bodyOf('PATCH', '/api/threads/1')).toEqual({ resolved: true });
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(api.fn.mock.calls.filter(([, i]) => i?.method === 'PATCH')).toHaveLength(2));
    expect(JSON.parse(api.fn.mock.calls.filter(([, i]) => i?.method === 'PATCH')[1]![1]!.body as string)).toEqual({ resolved: false });
  });

  test('deleting the first comment deletes the thread after a "删除批注线程" confirmation', async () => {
    const api = stubCommentsApi({ 'DELETE /api/threads/1': { ok: true } });
    const { qc } = renderCard(thread(1), 'editor');
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: '删除' }));
    const dialog = await screen.findByRole('dialog', { name: '删除批注线程' });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(api.calls).toContain('DELETE /api/threads/1'));
    await waitFor(() => expect(qc.getQueryData(qk.threads(PROJECT))).toEqual([]));
  });

  test('发到频道讨论 is in the ⋯ menu', async () => {
    stubCommentsApi();
    const onPromote = vi.fn();
    renderCard(thread(1), 'commenter', { onPromote });
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: '发到频道讨论' }));
    expect(onPromote).toHaveBeenCalled();
  });
});

describe('content', () => {
  test('long bodies collapse with 展开 / 收起; replies have their own author and time', () => {
    stubCommentsApi();
    const long = 'x'.repeat(150);
    renderCard(thread(1, { messages: [message(100, 1, { body: long }), message(101, 1, { authorId: 2, body: 'short reply' })] }), 'viewer');
    const card = screen.getByTestId(T.thread(1));
    expect(card.textContent).toContain(`${'x'.repeat(100)}…`);
    fireEvent.click(within(card).getByRole('button', { name: '展开' }));
    expect(card.textContent).toContain(long);
    expect(within(card).getByRole('button', { name: '收起' })).toBeTruthy();
    expect(card.textContent).toContain('Bob');
    expect(card.textContent).toContain('short reply');
  });

  test('a promoted thread links to its quote message in the channel', async () => {
    stubCommentsApi({
      'GET /api/messages/500': { message: message(500, 0, { container: { kind: 'topic', topicId: 30 } }), channelId: 3, topicId: 30, threadId: null },
      'GET /api/channels': { channels: [channel(3, 'acl-2027')] },
    });
    renderCard(thread(1, { promotedMessageId: 500 }), 'viewer');
    const link = await screen.findByRole('link', { name: /已发到/ });
    await waitFor(() => expect(link.textContent).toBe('已发到 # acl-2027 · 主稿 v3'));
    expect(link.getAttribute('href')).toBe('/c/3-c3/t/30/m/500');
  });
});
