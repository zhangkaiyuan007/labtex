// The discussion column (ARCH §8.2, §8.8; DESIGN §2.4): the paper topic as compact rows, the paper-role path
// of §4.3 (an invited guest reads and posts without seeing the channel), quotes handed over by "发到频道"
// and taken from the editor selection with ⚓, the 1 s sync wait before a quote is queued.

import type { CollabSession, EditorBus } from '../../../app/contracts.ts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import { memoryOutboxStore } from '../data/outbox-store.ts';
import { T } from '../../../app/testids.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { setOutboxForTests, startOutbox } from '../data/sending.ts';
import type { QuoteInput } from '../local-types.ts';
import { useChannelsStore } from '../store.ts';
import {
  channel, fakeApi, message, messagePage, projectDetail, recentTopic, renderInApp, setupChannelsTest, teardownChannelsTest, topic, type Request,
} from '../testing/harness.tsx';
import { ProjectChatPanel } from './ProjectChatPanel.tsx';

const paperTopic = topic(70, { kind: 'paper', projectId: 7, title: '主稿 v3' });

const quote: QuoteInput = {
  projectId: 7, fileId: 1, pathHint: 'sections/method.tex', lineHint: 3, lineEnd: 4, from: 'AQID', to: 'BAUG',
  quotedText: 'We run each configuration', section: { number: '3.2', title: 'Setup' },
};

function fakeBus(selection: { fileId: number; from: number; to: number; text: string } | null): EditorBus & { cursor(): void } {
  const listeners = new Set<() => void>();
  let sel = selection;
  return {
    openFile: vi.fn(), getCursor: () => null, getView: () => null, requestCompile: vi.fn(), showInPdf: vi.fn(),
    getSelection: () => sel,
    sectionAt: () => null,
    onCursor: cb => {
      const l = () => cb({ fileId: 1, line: 1, column: 1, section: null });
      listeners.add(l);
      return () => listeners.delete(l);
    },
    cursor() {
      sel = selection;
      for (const l of listeners) l();
    },
  };
}

describe('ProjectChatPanel', () => {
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
    return fakeApi({
      'GET /api/projects/7': { project: projectDetail(7, { name: '主稿 v3', topicId: 70, myRole: 'editor' }) },
      'GET /api/channels': { channels: [channel(1, 'acl-2027')] },
      'GET /api/channels/1/topics': { topics: [paperTopic] },
      'GET /api/topics/70/messages': messagePage([message(1, 70, { body: '§3.2 改成三个种子了' })]),
      'POST /api/topics/70/messages': (r: Request) => {
        const b = r.body as { body: string; clientNonce: string; quote?: unknown };
        return { message: message(60, 70, { authorId: 1, body: b.body, clientNonce: b.clientNonce }) };
      },
      'POST /api/topics/70/read': { ok: true },
      'POST /api/topics/70/typing': { ok: true },
      ...over,
    });
  }

  function renderColumn(collab: CollabSession | null = null, bus: EditorBus | null = null, onCollapse?: () => void) {
    return renderInApp(
      <CollabSessionContext value={collab}>
        <EditorBusContext value={bus}>
          <ProjectChatPanel projectId={7} topicId={70} variant="column" onCollapse={onCollapse} />
        </EditorBusContext>
      </CollabSessionContext>,
      { path: '/p/7' },
    );
  }

  test('compact rows of the paper topic; "在频道中打开" for channel readers; the column registers itself', async () => {
    api();
    const view = renderColumn();
    expect(await screen.findByText('§3.2 改成三个种子了')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '话题 · 主稿 v3' })).toBeTruthy();
    expect(screen.getByTestId(T.chatPanel).querySelector('.lt-cline')).not.toBeNull();
    expect(screen.getByRole('button', { name: '在频道中打开' })).toBeTruthy();
    expect(useChannelsStore.getState().chatColumns[7]).toBe(1);
    view.unmount();
    expect(useChannelsStore.getState().chatColumns[7]).toBe(0);
  });

  test('the header\'s ⇥ folds the column when the workspace gives it a way to (DESIGN §2.4)', async () => {
    api();
    let folded = 0;
    const view = renderColumn(null, null, () => folded++);
    fireEvent.click(await screen.findByRole('button', { name: '收起讨论栏' }));
    expect(folded).toBe(1);
    view.unmount();
    api();
    renderColumn();
    await screen.findByRole('heading', { name: '话题 · 主稿 v3' });
    expect(screen.queryByRole('button', { name: '收起讨论栏' })).toBeNull();
  });

  test('"发到频道" hands the quote over: it shows in the composer and goes out with the message after the sync wait', async () => {
    const { of } = api();
    const collab = new FakeCollabSession(7);
    const wait = vi.spyOn(collab, 'waitForSynced');
    renderColumn(collab, fakeBus(null));
    await screen.findByText('§3.2 改成三个种子了');
    act(() => useChannelsStore.getState().setPendingQuote(7, quote));
    expect(await screen.findByLabelText('引用 sections/method.tex L3–4')).toBeTruthy();
    expect(useChannelsStore.getState().pendingQuote[7]).toBeUndefined();
    const input = screen.getByTestId(T.composer);
    fireEvent.change(input, { target: { value: '这里要再看看' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(of('POST /api/topics/70/messages')).toHaveLength(1));
    expect(wait).toHaveBeenCalledWith(1000);
    expect(of('POST /api/topics/70/messages')[0]!.body).toMatchObject({ body: '这里要再看看', quote });
  });

  test('⚓ quotes the editor selection (enabled only while there is one)', async () => {
    api();
    const collab = new FakeCollabSession(7, { files: { 1: '\\section{Setup}\nWe run each configuration three times.\n' } });
    const bus = fakeBus({ fileId: 1, from: 16, to: 41, text: 'We run each configuration' });
    renderColumn(collab, bus);
    const anchor = await screen.findByRole('button', { name: '附上编辑器里选中的文字' });
    await waitFor(() => expect((anchor as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(anchor);
    const card = await screen.findByLabelText('引用 main.tex L2');
    expect(card.textContent).toContain('We run each configuration');
    expect(card.textContent).toContain('§1 Setup');
  });

  test('an invited guest: no channel, the topic from the recent list, may post as commenter; no "在频道中打开"', async () => {
    setupChannelsTest({ siteRole: 'guest' });
    const { of } = api({
      'GET /api/projects/7': { project: projectDetail(7, { name: '主稿 v3', topicId: 70, myRole: 'commenter' }) },
      'GET /api/channels': { channels: [] },
      'GET /api/topics/recent': { topics: [recentTopic(70, { kind: 'paper', projectId: 7, title: '主稿 v3' })] },
    });
    renderColumn();
    expect(await screen.findByText('§3.2 改成三个种子了')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '在频道中打开' })).toBeNull();
    expect(of('GET /api/channels/1/topics')).toHaveLength(0);
    expect(screen.getByTestId(T.composer)).toBeTruthy();
  });

  test('a viewer who is not in the channel reads but cannot post', async () => {
    api({
      'GET /api/projects/7': { project: projectDetail(7, { name: '主稿 v3', topicId: 70, myRole: 'viewer' }) },
      'GET /api/channels': { channels: [] },
      'GET /api/topics/recent': { topics: [] },
    });
    renderColumn();
    expect(await screen.findByText('你可以阅读这里的讨论，但不能发言')).toBeTruthy();
    expect(screen.queryByTestId(T.composer)).toBeNull();
  });
});
