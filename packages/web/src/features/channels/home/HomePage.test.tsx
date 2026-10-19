// Home page `/` (DESIGN §2.2 首页): the recent table from #94, its filters, marking a topic read from its
// unread count, and opening a row.

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { channel, fakeApi, recentTopic, renderInApp, setupChannelsTest, teardownChannelsTest } from '../testing/harness.tsx';
import { HomePage } from './HomePage.tsx';

describe('HomePage', () => {
  beforeEach(() => {
    setupChannelsTest();
  });
  afterEach(teardownChannelsTest);

  const rows = [
    recentTopic(11, { title: '审稿意见回复', unread: 3, participantIds: [2, 3], participated: true, lastMessageAt: 3000 }),
    recentTopic(12, { title: '主稿 v3', kind: 'paper', projectId: 7, compileStatus: 'failed', lastMessageAt: 2000 }),
    recentTopic(21, { title: 'Mamba-3', channelId: 2, lastMessageAt: 1000 }),
  ];

  function api() {
    return fakeApi({
      'GET /api/topics/recent': { topics: rows },
      'GET /api/channels': { channels: [channel(1, 'acl-2027'), channel(2, 'reading-group')] },
      'GET /api/live': {
        projects: [{ projectId: 7, channelId: 1, topicId: 12, projectName: '主稿 v3', userCount: 1, users: [
          { userId: 2, name: 'Bob', colorIndex: 1, fileId: 1, filePath: 'main.tex', section: null, line: 1, mode: 'editing', pdfOpen: false,
            following: null, tabs: 1, lastInputAt: 1 },
        ] }],
      },
      'POST /api/topics/11/read': { ok: true },
    });
  }

  test('rows newest first with channel › topic, unread, participants, the paper column and the time', async () => {
    api();
    renderInApp(<HomePage />);
    const table = await screen.findByRole('table', { name: '最近会话' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(4));
    const [, first, second] = within(table).getAllByRole('row');
    expect(first!.textContent).toContain('acl-2027');
    expect(first!.textContent).toContain('审稿意见回复');
    expect(within(first!).getByRole('button', { name: '标为已读（3 条未读）' })).toBeTruthy();
    await waitFor(() => expect(second!.textContent).toContain('1 人在编辑'));
    expect(second!.textContent).toContain('✖ 编译失败');
  });

  test('filters: 只看论文, 我参与的, and the title filter goes to the server', async () => {
    const { of } = api();
    renderInApp(<HomePage />);
    await screen.findByText('审稿意见回复');
    fireEvent.click(screen.getByLabelText('只看论文'));
    expect(screen.queryByText('审稿意见回复')).toBeNull();
    expect(screen.getByText('主稿 v3')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('只看论文'));
    fireEvent.click(screen.getByLabelText('我参与的'));
    expect(screen.queryByText('Mamba-3')).toBeNull();
    fireEvent.click(screen.getByLabelText('我参与的'));
    fireEvent.change(screen.getByLabelText('筛选话题'), { target: { value: 'Mamba' } });
    await waitFor(() => expect(of('GET /api/topics/recent').some(r => r.query.includes('q=Mamba'))).toBe(true));
  });

  test('clicking the unread count marks the whole topic read', async () => {
    const { of } = api();
    renderInApp(<HomePage />);
    fireEvent.click(await screen.findByRole('button', { name: '标为已读（3 条未读）' }));
    await waitFor(() => expect(of('POST /api/topics/11/read')).toHaveLength(1));
    expect(of('POST /api/topics/11/read')[0]!.body).toEqual({ lastReadMessageId: Number.MAX_SAFE_INTEGER });
    await waitFor(() => expect(screen.queryByRole('button', { name: /标为已读/ })).toBeNull());
  });

  test('a row opens its topic; ↓ moves the focus to the next row', async () => {
    api();
    const { history } = renderInApp(<HomePage />);
    const link = await screen.findByRole('link', { name: /审稿意见回复/ });
    link.focus();
    fireEvent.keyDown(link, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toContain('主稿 v3');
    act(() => {
      fireEvent.click(link);
    });
    expect(history.at(-1)).toBe('/c/1-c1/t/11');
  });

  test('Mod+Shift+F searches every readable message in an overlay; Mod+F does nothing here', async () => {
    const { of } = fakeApi({
      'GET /api/topics/recent': { topics: rows },
      'GET /api/channels': { channels: [channel(1, 'acl-2027')] },
      'GET /api/live': { projects: [] },
      'GET /api/search': { hits: [] },
    });
    renderInApp(<HomePage />);
    await screen.findByRole('table', { name: '最近会话' });
    const plain = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
    expect(screen.queryByRole('complementary', { name: '搜索' })).toBeNull();

    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true });
    const panel = await screen.findByRole('complementary', { name: '搜索' });
    const field = within(panel).getByRole('textbox', { name: '搜索消息' });
    fireEvent.change(field, { target: { value: '编译优' } });
    await waitFor(() => expect(of('GET /api/search')).toHaveLength(1));
    const params = Object.fromEntries(new URLSearchParams(of('GET /api/search')[0]!.query));
    expect(params).toEqual({ q: '编译优', limit: '30' });                // no channelId / topicId: everything
    fireEvent.click(within(panel).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('complementary', { name: '搜索' })).toBeNull();
  });
});
