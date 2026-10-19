// What the channels feature adds to the editor (ARCH §8.4, §8.7, §8.8): the "发到频道" selection action —
// into the discussion column when it is on screen, else through QuoteToChannelDialog — and the margin
// markers "来自频道" that follow their quoted text and lead back to the message.

import { EditorView } from '@codemirror/view';
import type { Message } from '@labtex/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeAnchor } from '../../../app/anchors.ts';
import type { EditorExtContext, FileHandle } from '../../../app/contracts.ts';
import { setNavigator } from '../../../app/links.ts';
import { memoryOutboxStore } from '../data/outbox-store.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { getEditorExtensions, getEditorMenuItems, resetRegistryForTests } from '../../../app/registry.ts';
import { T } from '../../../app/testids.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { Toaster } from '../../../app/ui/Toast.tsx';
import { setOutboxForTests, startOutbox } from '../data/sending.ts';
import { useChannelsStore } from '../store.ts';
import {
  appQueryClient, channel, fakeApi, message, projectDetail, setupChannelsTest, teardownChannelsTest, topic, type Request,
} from '../testing/harness.tsx';
import { render } from '@testing-library/react';
import { besideComments, markerSpots, QuoteMarkers } from './margin.ts';
import { closeQuoteDialog } from './QuoteToChannelDialog.tsx';
import { quoteSection, sectionAt } from './quote.ts';
import { QUOTE_MARKERS_EXTENSION_ID, registerChannelsIntegrations, resetChannelsIntegrationsForTests, sendSelectionToChannel, sendToChannelItem } from './register.ts';

const TEXT = '\\documentclass{article}\n\\begin{document}\n\\section{Setup}\nWe run each configuration three times.\n\\end{document}\n';
const QUOTED = 'We run each configuration';

async function workspace() {
  const collab = new FakeCollabSession(7, { files: { 1: TEXT } });
  const file = await collab.openFile(1);
  const from = TEXT.indexOf(QUOTED);
  const ctx = (to = from + QUOTED.length) => ({
    projectId: 7, fileId: 1, file, role: 'editor' as const, collab,
    bus: { sectionAt: () => null } as unknown as EditorExtContext['bus'], view: {} as EditorView, from, to,
  });
  return { collab, file, ctx, from };
}

describe('registerChannelsIntegrations', () => {
  beforeEach(() => {
    resetRegistryForTests();
    resetChannelsIntegrationsForTests();
  });

  test('registers "发到频道" (the §8.10 id) at once and the margin extension once its chunk is in; only once', async () => {
    registerChannelsIntegrations();
    registerChannelsIntegrations();
    expect(getEditorMenuItems().map(i => [i.id, i.label])).toEqual([[T.sendToChannel, '发到频道']]);
    await waitFor(() => expect(getEditorExtensions().map(e => e.id)).toEqual([QUOTE_MARKERS_EXTENSION_ID]));
    expect(sendToChannelItem.when({ hasSelection: false, role: 'viewer' })).toBe(false);
    expect(sendToChannelItem.when({ hasSelection: true, role: 'viewer' })).toBe(true);
  });
});

describe('发到频道', () => {
  let stopOutbox: () => void;

  beforeEach(() => {
    setupChannelsTest();
    const qc = appQueryClient();
    qc.setQueryData(qk.project(7), projectDetail(7, {
      name: '主稿 v3', topicId: 70, files: [{ id: 1, path: 'sections/method.tex', kind: 'text', size: 1, contentHash: null, updatedAt: 1 }],
    }));
    setOutboxForTests({ storage: () => memoryOutboxStore() });
    stopOutbox = startOutbox();
  });

  afterEach(() => {
    closeQuoteDialog();
    teardownChannelsTest();
    stopOutbox();
    setOutboxForTests(null);
  });

  test('with the discussion column on screen the quote goes there: path, lines, section, text', async () => {
    const { ctx } = await workspace();
    const unmount = useChannelsStore.getState().mountChatColumn(7);
    await sendSelectionToChannel(ctx());
    const q = useChannelsStore.getState().pendingQuote[7]!;
    expect(q).toMatchObject({
      projectId: 7, fileId: 1, pathHint: 'sections/method.tex', lineHint: 4, lineEnd: 4, quotedText: QUOTED,
      section: { number: '1', title: 'Setup' },
    });
    unmount();
  });

  test('otherwise the dialog: the paper topic by default, the quote in the composer, sent with it', async () => {
    const { ctx, collab } = await workspace();
    const wait = vi.spyOn(collab, 'waitForSynced');
    const { of } = fakeApi({
      'GET /api/channels': { channels: [channel(1, 'acl-2027')] },
      'GET /api/channels/1/topics': { topics: [topic(70, { kind: 'paper', projectId: 7, title: '主稿 v3' }), topic(5, { title: '审稿意见回复' })] },
      'POST /api/topics/70/messages': (r: Request) => ({ message: message(80, 70, { authorId: 1, clientNonce: (r.body as { clientNonce: string }).clientNonce }) }),
    });
    render(<Toaster />);
    await act(() => sendSelectionToChannel(ctx()));
    const dialog = await screen.findByRole('dialog', { name: '发到频道' });
    expect(within(dialog).getByLabelText('引用 sections/method.tex L4')).toBeTruthy();
    const input = await within(dialog).findByTestId(T.composer);
    expect(input.getAttribute('aria-label')).toBe('发到 主稿 v3');
    fireEvent.change(input, { target: { value: '这句要改' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(of('POST /api/topics/70/messages')).toHaveLength(1));
    expect(wait).toHaveBeenCalledWith(1000);
    expect(of('POST /api/topics/70/messages')[0]!.body).toMatchObject({ body: '这句要改', quote: { quotedText: QUOTED, projectId: 7 } });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '发到频道' })).toBeNull());
    // The Toaster shows the text twice (the visible toast and its polite live region): read the announcement.
    expect(await within(screen.getByRole('status')).findByText('已发到 主稿 v3')).toBeTruthy();
  });

  test('an empty selection only says so', async () => {
    const { ctx, from } = await workspace();
    await sendSelectionToChannel({ ...ctx(from), to: from });
    expect(useChannelsStore.getState().pendingQuote[7]).toBeUndefined();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('sectionAt', () => {
  test('the numbered section a line belongs to, or null before the first heading', () => {
    const text = '\\section{Intro}\nA\n\\subsection{Setup}\nB\n\\section*{Thanks}\nC\n';
    expect(sectionAt(text, 1)).toEqual({ number: '1', title: 'Intro' });
    expect(sectionAt(text, 4)).toEqual({ number: '1.1', title: 'Setup' });
    expect(sectionAt(text, 6)).toEqual({ number: null, title: 'Thanks' });
    expect(sectionAt('no headings', 1)).toBeNull();
  });

  test('a quote takes the editor\'s document-wide number (EditorBus.sectionAt); the file\'s own scan is the fallback', () => {
    const text = '\\section{Profiling}\nA\n\\subsection{Setup}\nB\n';
    const bus = { sectionAt: (fileId: number, line: number) => (fileId === 13 && line >= 3 ? { title: 'Setup', number: '4.1', level: 3, line: 3, from: 0, includePath: null } : null) };
    expect(quoteSection(bus, 13, text, 4)).toEqual({ number: '4.1', title: 'Setup' });
    expect(quoteSection(bus, 12, text, 4)).toEqual({ number: '1.1', title: 'Setup' });   // not on screen
    expect(quoteSection(null, 13, text, 4)).toEqual({ number: '1.1', title: 'Setup' });
  });
});

describe('margin markers', () => {
  function quoteMessage(id: number, file: FileHandle, from: number, to: number, over: Partial<Message> = {}): Message {
    const a = makeAnchor(file, from, to, { pathHint: 'main.tex', section: null });
    return message(id, 70, { kind: 'quote', anchor: { ...a, projectId: 7, sha: null }, anchorState: 'ok', ...over });
  }

  test('markerSpots: one per line, newest first; detached, deleted and thread messages get none', () => {
    const fake = { fileId: 1 } as FileHandle;
    void fake;
    const anchor = { projectId: 7, fileId: 1, pathHint: 'a', lineHint: 1, lineEnd: 1, from: 'x', to: 'y', quotedText: 'q', section: null, sha: null };
    const q = (id: number, over: Partial<Message> = {}) => message(id, 70, { kind: 'quote', anchor, anchorState: 'ok', ...over });
    const tops: Record<number, number | null> = { 1: 20, 2: 20, 3: 40, 4: 60, 5: 80, 6: null };
    const spots = markerSpots([
      q(1), q(2), q(3), q(4, { anchorState: 'detached' }), q(5, { deleted: true }), q(6),
      { ...q(7), container: { kind: 'thread', threadId: 1, projectId: 7 } },
    ], m => tops[m.id] ?? null);
    expect(spots.map(s => [s.top, s.messages.map(m => m.id)])).toEqual([[20, [2, 1]], [40, [3]]]);
  });

  test('a strip in the editor with a bubble at the quoted line; a click opens the message; it follows edits', async () => {
    const qc = appQueryClient();
    qc.setQueryData(qk.topics(1), [topic(70, { kind: 'paper', projectId: 7 })]);
    const { file, collab } = await workspace();
    const from = TEXT.indexOf(QUOTED);
    qc.setQueryData(qk.quotes(7, 1), [quoteMessage(31, file, from, from + QUOTED.length)]);
    fakeApi({ 'GET /api/projects/7/quotes': { messages: qc.getQueryData(qk.quotes(7, 1)) } });
    const nav = vi.fn();
    const restore = setNavigator(nav);
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const ctx: EditorExtContext = { projectId: 7, fileId: 1, file, role: 'editor', collab, bus: {} as EditorExtContext['bus'] };
    let plugin: QuoteMarkers | null = null;
    const view = new EditorView({
      doc: TEXT, parent,
      extensions: [EditorView.updateListener.of(() => {}), (await import('@codemirror/view')).ViewPlugin.define(v => (plugin = new QuoteMarkers(v, ctx)))],
    });
    await waitFor(() => expect(parent.querySelectorAll('.lt-quote-mark')).toHaveLength(1));
    expect(plugin!.host.dataset.active).toBe('');
    const mark = parent.querySelector<HTMLButtonElement>('.lt-quote-mark')!;
    expect(mark.title).toContain('来自频道');
    fireEvent.click(mark);
    expect(nav).toHaveBeenCalledWith('/c/1/t/70/m/31', undefined);

    // The quoted text is deleted (in the shared Y.Text): its marker goes.
    file.text.delete(from, QUOTED.length);
    act(() => view.dispatch({ changes: { from, to: from + QUOTED.length } }));
    await waitFor(() => expect(parent.querySelectorAll('.lt-quote-mark')).toHaveLength(0));
    expect(plugin!.host.dataset.active).toBeUndefined();

    view.destroy();
    expect(parent.querySelector('.lt-quote-margin')).toBeNull();
    parent.remove();
    restore();
    void queryClient;
  });

  test('besideComments: the markers within one strip cell of a comment icon', () => {
    expect([...besideComments([0, 40, 100], [10, 64, 200])]).toEqual([0]);
    expect([...besideComments([0, 40], [])]).toEqual([]);
    expect([...besideComments([40], [63])]).toEqual([40]);
  });

  test('in the merged strip a marker sharing its row with a comment icon becomes a badge, and back when the icon moves', async () => {
    const qc = appQueryClient();
    const { file, collab } = await workspace();
    const from = TEXT.indexOf(QUOTED);
    qc.setQueryData(qk.quotes(7, 1), [quoteMessage(31, file, from, from + QUOTED.length)]);
    fakeApi({ 'GET /api/projects/7/quotes': { messages: qc.getQueryData(qk.quotes(7, 1)) } });
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const ctx: EditorExtContext = { projectId: 7, fileId: 1, file, role: 'editor', collab, bus: {} as EditorExtContext['bus'] };
    const view = new EditorView({
      doc: TEXT, parent, extensions: [(await import('@codemirror/view')).ViewPlugin.define(v => new QuoteMarkers(v, ctx))],
    });
    await waitFor(() => expect(parent.querySelectorAll('.lt-quote-mark')).toHaveLength(1));
    const mark = () => parent.querySelector<HTMLButtonElement>('.lt-quote-mark')!;
    const markTop = parseFloat(mark().style.top);
    expect(mark().dataset.besideComment).toBeUndefined();

    // WP8's review column mounts collapsed to its strip, with a comment icon on the quoted row.
    const review = document.createElement('div');
    review.className = 'lt-review-host';
    review.dataset.state = 'strip';
    const icon = document.createElement('button');
    icon.className = 'lt-review-strip-icon';
    let iconTop = markTop + 4;
    icon.getBoundingClientRect = () => ({ top: iconTop, bottom: iconTop + 24, left: 0, right: 24, width: 24, height: 24, x: 0, y: iconTop, toJSON: () => ({}) });
    review.appendChild(icon);
    view.scrollDOM.appendChild(review);
    icon.dataset.placed = '';
    await waitFor(() => expect(mark().dataset.besideComment).toBe(''));

    // The icon moves to another row: the bubble is whole again.
    iconTop = markTop + 200;
    icon.style.top = `${iconTop}px`;
    await waitFor(() => expect(mark().dataset.besideComment).toBeUndefined());

    // Back on the row, but the review panel is open (no merged strip): nothing to avoid.
    iconTop = markTop;
    icon.style.top = `${iconTop}px`;
    await waitFor(() => expect(mark().dataset.besideComment).toBe(''));
    review.dataset.state = 'open';
    await waitFor(() => expect(mark().dataset.besideComment).toBeUndefined());

    view.destroy();
    parent.remove();
  });
});
