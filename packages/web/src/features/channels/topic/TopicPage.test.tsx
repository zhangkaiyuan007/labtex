// The channel page's middle column (ARCH §8.1, §8.8; DESIGN §2.3): one topic, the "全部消息" timeline with
// segment headers, sending through the outbox, joining a public channel before posting, message links
// that moved, and "正在输入" in the header.

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { memoryOutboxStore } from '../data/outbox-store.ts';
import { T } from '../../../app/testids.ts';
import { setOutboxForTests, startOutbox } from '../data/sending.ts';
import { useChannelsStore } from '../store.ts';
import {
  channel, fakeApi, message, messagePage, projectDetail, recentTopic, renderInApp, setupChannelsTest, teardownChannelsTest, topic, type Request,
} from '../testing/harness.tsx';
import { useNet } from '../../../app/stores/net.ts';
import { STALL_MS, STALL_TEXT } from '../ui/stall.tsx';
import { messageCountText } from './TopicHeader.tsx';
import { TopicPage } from './TopicPage.tsx';

const general = topic(100, { kind: 'general', title: '一般' });
const review = topic(5, { title: '审稿意见回复', messageCount: 2, participantCount: 2, lastMessage: { authorId: 3, preview: '第二条' } });

describe('TopicPage', () => {
  let stopOutbox: () => void;

  beforeEach(() => {
    setupChannelsTest();
    setOutboxForTests({ storage: () => memoryOutboxStore() });
    stopOutbox = startOutbox();
  });

  afterEach(() => {
    teardownChannelsTest();
    stopOutbox();
    setOutboxForTests(null);
  });

  function api(over: Record<string, unknown> = {}) {
    let nextId = 50;
    return fakeApi({
      'GET /api/channels': { channels: [channel(1, 'acl-2027', { generalTopicId: 100, memberCount: 9 })] },
      'GET /api/channels/1/topics': { topics: [general, review] },
      'GET /api/topics/5/messages': messagePage([message(1, 5, { body: '第一条' }), message(2, 5, { body: '第二条', authorId: 3 })]),
      'GET /api/channels/1/messages': messagePage([message(1, 100, { body: '一般里的' }), message(2, 5, { body: '审稿里的' })]),
      'GET /api/live': { projects: [] },
      'POST /api/topics/5/messages': (r: Request) => {
        const b = r.body as { body: string; clientNonce: string };
        return { message: message(nextId++, 5, { authorId: 1, body: b.body, clientNonce: b.clientNonce }) };
      },
      'POST /api/topics/5/read': { ok: true },
      'POST /api/topics/100/read': { ok: true },
      'POST /api/topics/5/typing': { ok: true },
      ...over,
    });
  }

  test('a topic: header, the messages, and a sent message going through the outbox once', async () => {
    const { of } = api();
    renderInApp(<TopicPage channelId={1} slug={null} topicId={5} messageId={null} />, { path: '/c/1/t/5' });
    expect(await screen.findByRole('heading', { name: '审稿意见回复' })).toBeTruthy();
    expect(screen.getByText('2 条消息 · 2 人参与')).toBeTruthy();
    expect(await screen.findByText('第一条')).toBeTruthy();
    expect(screen.getByText('第二条')).toBeTruthy();

    const input = screen.getByTestId(T.composer);
    fireEvent.change(input, { target: { value: '好的，我来改' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(of('POST /api/topics/5/messages')).toHaveLength(1));
    const sent = of('POST /api/topics/5/messages')[0]!.body as { body: string; clientNonce: string };
    expect(sent.body).toBe('好的，我来改');
    expect(sent.clientNonce).toMatch(/^[0-9a-f-]{36}$/);
    expect(await screen.findByTestId(T.message(50))).toBeTruthy();
    expect((input as HTMLTextAreaElement).value).toBe('');
    expect(of('POST /api/topics/5/typing').length).toBeGreaterThan(0);
  });

  test('"全部消息": one timeline across topics with a segment header at each topic change', async () => {
    api();
    renderInApp(<TopicPage channelId={1} slug={null} topicId={null} messageId={null} />, { path: '/c/1' });
    expect(await screen.findByText('一般里的')).toBeTruthy();
    const segments = document.querySelectorAll('.lt-topic-segment');
    expect([...segments].map(s => s.querySelector('.lt-topic-segment-name')?.textContent)).toEqual(['一般', '审稿意见回复']);
    expect(screen.getByText('9 位成员')).toBeTruthy();
    // The composer posts to "一般" until a topic is picked.
    expect(screen.getByTestId(T.composer).getAttribute('aria-label')).toBe('发到 一般');
  });

  test('"全部消息": a segment header and a date chip are children of the whole segment and day they head (so they can stick)', async () => {
    api({
      'GET /api/channels/1/messages': messagePage([
        message(1, 100, { body: '一般 1' }), message(2, 100, { body: '一般 2' }),
        message(3, 5, { body: '审稿 1' }), message(4, 5, { body: '审稿 2', createdAt: new Date(2026, 9, 15, 9, 0).getTime() }),
      ]),
    });
    renderInApp(<TopicPage channelId={1} slug={null} topicId={null} messageId={null} />, { path: '/c/1' });
    expect(await screen.findByText('一般 1')).toBeTruthy();
    const headers = [...document.querySelectorAll<HTMLElement>('.lt-topic-segment')];
    expect(headers).toHaveLength(2);
    // A sticky element never leaves its parent: each header's parent holds every message of its segment.
    const [first, second] = headers.map(h => h.parentElement!);
    expect(first!.className).toBe('lt-seg');
    expect(first!.textContent).toContain('一般 2');
    expect(first!.textContent).not.toContain('审稿 1');
    expect(second!.textContent).toContain('审稿 1');
    expect(second!.textContent).toContain('审稿 2');
    // The same for the date chips: the second day's chip heads (only) that day, inside the second segment.
    const dates = [...document.querySelectorAll<HTMLElement>('.lt-date-row:not([data-cont])')].map(d => d.parentElement!);
    expect(dates.map(d => d.className)).toEqual(['lt-day', 'lt-day']);
    expect(dates[0]!.textContent).toContain('一般 1');
    expect(dates[1]!.textContent).toContain('审稿 2');
    expect(dates[1]!.textContent).not.toContain('审稿 1');
    expect(second!.contains(dates[1]!)).toBe(true);
    // The second segment starts mid-day: it carries the day as a chip of its own that shows only while stuck.
    const cont = second!.querySelector<HTMLElement>(':scope > .lt-day > .lt-date-row[data-cont]');
    expect(cont?.parentElement?.textContent).toContain('审稿 1');
    expect(cont?.getAttribute('aria-hidden')).toBe('true');
    expect(first!.querySelector('.lt-date-row[data-cont]')).toBeNull();
    // Only content boxes carry re-anchoring keys; the sticky rows are bare.
    for (const h of headers) expect(h.closest('[data-anchor-key]')).toBeNull();
  });

  test('offline before the history arrives: a note instead of the endless spinner, and a sent message shows with its clock', async () => {
    useNet.getState().setOnline(false);
    try {
      api();
      // The history and the send never answer (the network is gone).
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
        (url.startsWith('/api/topics/5/messages') ? new Promise<Response>(() => {}) : answer(url, init))));
      renderInApp(<TopicPage channelId={1} slug={null} topicId={5} messageId={null} />, { path: '/c/1/t/5' });
      expect(await screen.findByRole('heading', { name: '审稿意见回复' })).toBeTruthy();
      expect(document.querySelector('.lt-timeline-loading')).toBeTruthy();
      expect(await screen.findByText(STALL_TEXT.offline, undefined, { timeout: STALL_MS + 2000 })).toBeTruthy();
      expect(document.querySelector('.lt-timeline-loading')).toBeNull();

      const input = screen.getByTestId(T.composer);
      fireEvent.change(input, { target: { value: '离线时发的消息' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(await screen.findByText('离线时发的消息')).toBeTruthy();
      expect(screen.getByLabelText('发送中')).toBeTruthy();
      expect((input as HTMLTextAreaElement).value).toBe('');
    } finally {
      useNet.getState().setOnline(true);
    }
  });

  test('a public channel must be joined before posting; the confirmation names what joining grants', async () => {
    const { of } = api({
      'GET /api/channels': { channels: [channel(1, 'acl-2027', { myRole: null, notify: null, generalTopicId: 100 })] },
      'GET /api/channels/1/projects': { projects: [
        { project: { id: 7, name: '主稿', restricted: true }, channelRole: 'editor', lastBuild: null, lastEditorId: null, lastActivityAt: 1 },
        { project: { id: 8, name: '附录', restricted: true }, channelRole: 'viewer', lastBuild: null, lastEditorId: null, lastActivityAt: 1 },
      ] },
      'POST /api/channels/1/join': { channel: channel(1, 'acl-2027', { myRole: 'member', generalTopicId: 100 }) },
    });
    renderInApp(<TopicPage channelId={1} slug={null} topicId={5} messageId={null} />, { path: '/c/1/t/5' });
    fireEvent.click(await screen.findByTestId(T.channelJoin));
    expect(await screen.findByText('加入后你将获得本频道 1 篇论文的编辑者权限、1 篇的查看者权限。')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '加入频道' }));
    await waitFor(() => expect(of('POST /api/channels/1/join')).toHaveLength(1));
    expect(await screen.findByTestId(T.composer)).toBeTruthy();
  });

  test('a message that moved to another topic rewrites the URL (replace)', async () => {
    api({
      'GET /api/messages/9': { message: message(9, 5), channelId: 1, topicId: 5, threadId: null },
      'GET /api/topics/5/messages': messagePage([message(9, 5, { body: '被移走的那条' })]),
    });
    const { history } = renderInApp(<TopicPage channelId={1} slug={null} topicId={100} messageId={9} />, { path: '/c/1/t/100/m/9' });
    await waitFor(() => expect(history.at(-1)).toBe('/c/1/t/5/m/9'));
    expect(history).toHaveLength(1);
  });

  test('a message that became a comment opens the comment thread', async () => {
    api({ 'GET /api/messages/9': { message: { ...message(9, 5), container: { kind: 'thread', threadId: 4, projectId: 7 } }, channelId: null, topicId: null, threadId: 4 } });
    const { history } = renderInApp(<TopicPage channelId={1} slug={null} topicId={5} messageId={9} />, { path: '/c/1/t/5/m/9' });
    await waitFor(() => expect(history.at(-1)).toBe('/p/7?thread=4'));
  });

  test('Mod+F searches this topic, Mod+Shift+F everything; the field gets the focus each time', async () => {
    api();
    renderInApp(<TopicPage channelId={1} slug={null} topicId={5} messageId={null} />, { path: '/c/1/t/5' });
    await screen.findByText('第一条');
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const panel = await screen.findByRole('complementary', { name: '搜索' });
    const field = within(panel).getByRole('textbox', { name: '搜索消息' });
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(within(panel).getByRole('radio', { name: '本话题' }).getAttribute('aria-checked')).toBe('true');

    field.blur();
    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(within(panel).getByRole('radio', { name: '全部' }).getAttribute('aria-checked')).toBe('true'));
    expect(document.activeElement).toBe(field);

    // Inside an editor the keys belong to CodeMirror.
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    document.body.append(editor);
    const ev = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    editor.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    editor.remove();
  });

  test('someone typing replaces the subtitle for a while', async () => {
    api();
    renderInApp(<TopicPage channelId={1} slug={null} topicId={5} messageId={null} />, { path: '/c/1/t/5' });
    await screen.findByText('第一条');
    act(() => useChannelsStore.getState().addTyping(5, 2));
    expect(screen.getByText('Bob 正在输入…')).toBeTruthy();
    act(() => useChannelsStore.getState().clearTyping(5, 2));
    expect(screen.queryByText('Bob 正在输入…')).toBeNull();
  });
});

describe('TopicPage opened cold by a reader who reaches a paper topic through a project role only', () => {
  let stopOutbox: () => void;

  beforeEach(() => {
    setupChannelsTest({ siteRole: 'guest' });
    setOutboxForTests({ storage: () => memoryOutboxStore() });
    stopOutbox = startOutbox();
  });

  afterEach(() => {
    teardownChannelsTest();
    stopOutbox();
    setOutboxForTests(null);
  });

  const paperTopic = recentTopic(9, { kind: 'paper', title: '主稿 v3', projectId: 7, channelId: 1 });
  const paper = { ...projectDetail(7, { name: '主稿 v3', topicId: 9, myRole: 'commenter' }) };

  /** A guest: no channels, the channel's topic list is 404 (§4.3), the paper topic itself readable. */
  function guestApi(recent: (query: string) => unknown) {
    return fakeApi({
      'GET /api/channels': { channels: [] },
      'GET /api/topics/recent': (r: Request) => recent(r.query),
      'GET /api/projects': { projects: [paper] },
      'GET /api/projects/7': { project: paper },
      'GET /api/messages/1': { message: message(1, 9, { body: '请看第三节' }), channelId: 1, topicId: 9, threadId: null },
      'GET /api/topics/9/messages': messagePage([message(1, 9, { body: '请看第三节' })]),
      'GET /api/live': { projects: [] },
      'POST /api/topics/9/read': { ok: true },
    });
  }

  test('a shared message link opens the topic (the recent table is fetched, not only read from the cache)', async () => {
    const { requests } = guestApi(() => ({ topics: [paperTopic] }));
    renderInApp(<TopicPage channelId={1} slug={null} topicId={9} messageId={1} />, { path: '/c/1/t/9/m/1' });
    expect(await screen.findByRole('heading', { name: '主稿 v3' })).toBeTruthy();
    expect(await screen.findByText('请看第三节')).toBeTruthy();
    expect(screen.queryByText('频道不存在，或者你没有权限查看。')).toBeNull();
    expect(screen.getByTestId(T.composer)).toBeTruthy();
    expect(requests.some(r => r.path === '/api/topics/recent')).toBe(true);
  });

  test('a topic older than the first page of the recent table is found by searching for the paper\'s name', async () => {
    const { requests } = guestApi(query => ({ topics: new URLSearchParams(query).get('q') === '主稿 v3' ? [paperTopic] : [] }));
    renderInApp(<TopicPage channelId={1} slug={null} topicId={9} messageId={null} />, { path: '/c/1/t/9' });
    expect(await screen.findByRole('heading', { name: '主稿 v3' })).toBeTruthy();
    expect(requests.filter(r => r.path === '/api/topics/recent').map(r => new URLSearchParams(r.query).get('q'))).toEqual([null, '主稿 v3']);
  });

  test('a topic the reader cannot reach at all still says so', async () => {
    fakeApi({
      'GET /api/channels': { channels: [] },
      'GET /api/topics/recent': { topics: [] },
      'GET /api/projects': { projects: [] },
      'GET /api/live': { projects: [] },
    });
    renderInApp(<TopicPage channelId={1} slug={null} topicId={9} messageId={null} />, { path: '/c/1/t/9' });
    expect(await screen.findByText('频道不存在，或者你没有权限查看。')).toBeTruthy();
  });
});

describe('messageCountText', () => {
  test('a topic with only system rows says it has no messages, as its topic-panel row does', () => {
    expect(messageCountText({ lastMessage: null, messageCount: 1, participantCount: 0 })).toBe('还没有消息');
    expect(messageCountText({ lastMessage: { authorId: 2, preview: 'x' }, messageCount: 26, participantCount: 3 })).toBe('26 条消息 · 3 人参与');
  });
});
