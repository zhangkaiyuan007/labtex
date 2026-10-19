// The comments extension in a real EditorView (happy-dom): the resolver places the threads, the review
// column renders into the scrollDOM (open panel, strip, detached group), a draft becomes a thread through
// the API with an anchor on the commented text, and ?thread= links focus their card.

import type { CommentThread } from '@labtex/shared';
import { EditorSelection } from '@codemirror/state';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveAnchor } from '../../../app/anchors.ts';
import type { FileHandle } from '../../../app/contracts.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { me, userSummary } from '../../../app/testing/fixtures.ts';
import { T } from '../../../app/testids.ts';
import { clearToasts, Toaster } from '../../../app/ui/index.ts';
import { addCommentCommand } from '../extension/commands.ts';
import { resetDeepLinkForTests } from '../extension/resolver.ts';
import { cursorThreadId, threadRangesField } from '../extension/state.ts';
import { panelOpenKey, resetCommentsStoreForTests, useComments } from '../store.ts';
import { DRAFT_COLLAPSED_TEXT } from './DraftCard.tsx';
import { FILE, fakeBus, message, mountEditor, OTHER_FILE, PROJECT, stubCommentsApi, thread, threadOn, type EditorFixture } from '../test-fixtures.ts';
import { DRAFT_SUBMIT_TESTID } from '../selectors.ts';

const TEXT = 'Prior work on retrieval focuses on single-hop settings.\nSecond line with more words.\n';

let fx: EditorFixture | null = null;
const reactActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

beforeAll(() => {
  // The column is a React root of its own inside the editor, updated from CodeMirror and query callbacks.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});
afterAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = reactActEnv;
});

beforeEach(() => {
  resetCommentsStoreForTests();
  useComments.getState().enterProject(PROJECT);
  resetDeepLinkForTests();
  queryClient.clear();
  useSession.setState({ me: me(1, 'Alice'), users: new Map([[1, userSummary(1, 'Alice')], [2, userSummary(2, 'Bob')]]) });
  history.replaceState(null, '', '/');
  stubCommentsApi();
});

afterEach(() => {
  fx?.destroy();
  fx = null;
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

const host = () => fx!.view.scrollDOM.querySelector<HTMLElement>('.lt-review-host')!;
const ranges = () => fx!.view.state.field(threadRangesField).ranges;

/** An editor whose paper has `threads` (anchored in its document), cached before the extension starts. */
async function setup(threads: (handle: FileHandle) => CommentThread[], opts: Parameters<typeof mountEditor>[1] = {}) {
  let list: CommentThread[] = [];
  fx = await mountEditor(TEXT, {
    ...opts,
    before: handle => {
      list = threads(handle);
      queryClient.setQueryData(qk.threads(PROJECT), list);
    },
  });
  return list;
}

describe('review column', () => {
  test('open panel: the header, one positioned card per attached thread, the highlight on the quoted text', async () => {
    useComments.getState().setPanelOpen(true);
    await setup(h => [threadOn(h, 1, 'retrieval'), threadOn(h, 2, 'more words', { createdBy: 2, messages: [message(200, 2, { authorId: 2, body: 'Bob says' })] })]);
    await waitFor(() => expect(ranges().map(r => r.id)).toEqual([1, 2]));
    await waitFor(() => expect(host().querySelector(`[data-testid="${T.reviewPanel}"]`)).toBeTruthy());
    expect(host().dataset.state).toBe('open');
    expect(host().querySelector(`[data-testid="${T.thread(1)}"]`)!.textContent).toContain('comment 100');
    expect(host().querySelector(`[data-testid="${T.thread(2)}"]`)!.textContent).toContain('Bob says');
    const hl = [...fx!.view.contentDOM.querySelectorAll<HTMLElement>('.lt-comment-hl')].map(e => [e.dataset.thread, e.textContent]);
    expect(hl).toEqual([['1', 'retrieval'], ['2', 'more words']]);
    // Cards are placed by the measure cycle (top written, then visible).
    await waitFor(() => expect(host().querySelector<HTMLElement>(`[data-testid="${T.thread(1)}"]`)!.dataset.placed).toBe(''));
  });

  test('closed panel: a 24 px strip with one icon per comment; clicking one opens the panel on that card', async () => {
    await setup(h => [threadOn(h, 1, 'retrieval')]);
    await waitFor(() => expect(host().dataset.state).toBe('strip'));
    const icon = host().querySelector<HTMLButtonElement>('.lt-review-strip-icon')!;
    fireEvent.click(icon);
    await waitFor(() => expect(host().dataset.state).toBe('open'));
    expect(useComments.getState().selectedThreadId).toBe(1);
    expect(cursorThreadId(fx!.view.state)).toBe(1);
  });

  test('while the paper\'s threads load, the open panel says so rather than "no comments"', async () => {
    useComments.getState().setPanelOpen(true, FILE);   // opened by hand on this file (Mod+J)
    fx = await mountEditor(TEXT);   // nothing cached and no answer yet (the stub 404s; the query retries)
    await waitFor(() => expect(host().textContent).toContain('正在加载批注…'));
    expect(host().textContent).not.toContain('这个文件里还没有批注。');
    queryClient.setQueryData(qk.threads(PROJECT), []);
    await waitFor(() => expect(host().textContent).toContain('这个文件里还没有批注。'));
    expect(host().textContent).not.toContain('正在加载批注…');
  });

  test('a panel left open elsewhere (another file, another visit) does not take 230 px on a file without comments', async () => {
    useComments.getState().setPanelOpen(true, OTHER_FILE);
    await setup(() => []);
    await new Promise(r => setTimeout(r, 20));
    expect(host().dataset.state).toBe('hidden');
    // Mod+J here opens it on purpose: then it shows, empty.
    act(() => useComments.getState().togglePanel());
    act(() => useComments.getState().togglePanel(FILE));
    await waitFor(() => expect(host().dataset.state).toBe('open'));
    expect(host().textContent).toContain('这个文件里还没有批注。');
  });

  test('the open state is remembered per paper', () => {
    useComments.getState().setPanelOpen(true);
    expect(localStorage.getItem(panelOpenKey(PROJECT))).toBe('1');
    useComments.getState().enterProject(PROJECT + 1);
    expect(useComments.getState().panelOpen).toBe(false);
    useComments.getState().enterProject(PROJECT);
    expect(useComments.getState().panelOpen).toBe(true);
  });

  test('closed panel without comments: nothing at all', async () => {
    await setup(() => []);
    await new Promise(r => setTimeout(r, 20));
    expect(host().dataset.state).toBe('hidden');
    expect(host().childElementCount).toBe(0);
  });

  test('deleting the quoted text moves the card to the detached group; an undo brings it back', async () => {
    useComments.getState().setPanelOpen(true);
    await setup(h => [threadOn(h, 1, 'retrieval', { snapshotSha: 'a'.repeat(40) })]);
    await waitFor(() => expect(ranges().map(r => r.id)).toEqual([1]));
    const um = new Y.UndoManager(fx!.handle.text);
    const at = TEXT.indexOf('retrieval');
    fx!.handle.text.delete(at, 'retrieval'.length);
    await waitFor(() => expect(host().querySelector(`[data-testid="${T.threadsDetached}"]`)).toBeTruthy());
    const card = host().querySelector<HTMLElement>(`[data-testid="${T.thread(1)}"]`)!;
    expect(card.dataset.variant).toBe('detached');
    expect(card.textContent).toContain('游离');
    expect(card.textContent).toContain('查看快照');
    expect(card.querySelector('a')!.getAttribute('href')).toBe(`/p/${PROJECT}/history/${'a'.repeat(40)}`);
    expect(card.textContent).toContain('重新挂到选区');   // editor: comment.moderate
    um.undo();
    await waitFor(() => expect(ranges().map(r => r.id)).toEqual([1]), { timeout: 2000 });
    await waitFor(() => expect(host().querySelector(`[data-testid="${T.threadsDetached}"]`)).toBeNull());
  });

  test('a thread the server marked detached is in the detached group even if it resolves here', async () => {
    useComments.getState().setPanelOpen(true);
    await setup(h => [threadOn(h, 1, 'retrieval', { detachedAt: 5 })], { role: 'commenter' });
    await waitFor(() => expect(host().querySelector(`[data-testid="${T.threadsDetached}"]`)).toBeTruthy());
    expect(ranges()).toEqual([]);
    expect(host().textContent).not.toContain('重新挂到选区');   // commenter: no comment.moderate
  });

  test('re-anchoring a detached thread to the selection (comment.moderate) sends the new anchor', async () => {
    useComments.getState().setPanelOpen(true);
    const list = await setup(h => [threadOn(h, 1, 'retrieval', { detachedAt: 5 })]);
    const api = stubCommentsApi({ 'PATCH /api/threads/1': { thread: { ...list[0]!, detachedAt: null } } });
    const at = TEXT.indexOf('single-hop');
    fx!.view.dispatch({ selection: EditorSelection.range(at, at + 10) });
    await waitFor(() => expect(host().textContent).toContain('重新挂到选区'));
    fireEvent.click([...host().querySelectorAll('button')].find(b => b.textContent === '重新挂到选区')!);
    await waitFor(() => expect(api.calls).toContain('PATCH /api/threads/1'));
    const body = api.bodyOf<{ anchor: { from: string; to: string; quotedText: string; fileId: number } }>('PATCH', '/api/threads/1')!;
    expect(body.anchor.quotedText).toBe('single-hop');
    expect(body.anchor.fileId).toBe(FILE);
    expect(resolveAnchor(fx!.handle, body.anchor)).toEqual({ from: at, to: at + 10, detached: false });
  });

  test('"全部" lists the whole paper; picking a thread of another file opens that file through the bus', async () => {
    const bus = fakeBus();
    useComments.setState({ panelOpen: true, scope: 'all' });
    await setup(h => [threadOn(h, 1, 'retrieval'), thread(2, { fileId: OTHER_FILE, pathHint: 'sections/intro.tex', lineHint: 3 })], { bus });
    await waitFor(() => expect(host().textContent).toContain('sections/intro.tex'));
    fireEvent.click([...host().querySelectorAll<HTMLButtonElement>('.lt-thread-row')].find(b => b.textContent!.includes('comment 200'))!);
    expect(bus.openFile).toHaveBeenCalledWith(OTHER_FILE, expect.objectContaining({ flash: true }));
    expect(useComments.getState().selectedThreadId).toBe(2);
    expect(useComments.getState().scope).toBe('file');
  });
});

describe('draft → thread', () => {
  test('Ctrl/⌘+Shift+C on a selection opens a focused draft card; [批注] creates the thread on that text', async () => {
    const list = await setup(() => []);
    const at = TEXT.indexOf('single-hop');
    fx!.view.dispatch({ selection: EditorSelection.range(at, at + 10) });
    expect(addCommentCommand('commenter')(fx!.view)).toBe(true);
    expect(useComments.getState().panelOpen).toBe(true);
    await waitFor(() => expect(host().querySelector('[data-variant="draft"]')).toBeTruthy());
    const box = host().querySelector<HTMLTextAreaElement>('[data-variant="draft"] textarea')!;
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(fx!.view.contentDOM.querySelector('[data-draft]')!.textContent).toBe('single-hop');

    const created = thread(9, { messages: [message(900, 9, { body: 'needs a citation' })] });
    const api = stubCommentsApi({ [`POST /api/projects/${PROJECT}/threads`]: { thread: created } });
    // Text typed before the selection while the comment is written: the draft range follows it.
    fx!.handle.text.insert(0, 'X ');
    fireEvent.change(box, { target: { value: 'needs a citation' } });
    fireEvent.click(host().querySelector(`[data-testid="${DRAFT_SUBMIT_TESTID}"]`)!);
    await waitFor(() => expect(api.calls).toContain(`POST /api/projects/${PROJECT}/threads`));
    const body = api.bodyOf<{ fileId: number; from: string; to: string; quotedText: string; lineHint: number; body: string }>('POST', `/api/projects/${PROJECT}/threads`)!;
    expect(body).toMatchObject({ fileId: FILE, quotedText: 'single-hop', lineHint: 1, body: 'needs a citation' });
    expect(resolveAnchor(fx!.handle, body)).toEqual({ from: at + 2, to: at + 12, detached: false });
    await waitFor(() => expect(host().querySelector('[data-variant="draft"]')).toBeNull());
    expect(queryClient.getQueryData<unknown[]>(qk.threads(PROJECT))).toEqual([...list, created]);
    expect(useComments.getState().selectedThreadId).toBe(9);
  });

  test('someone @-mentioned in a new comment who was not notified is reported (#65 has no ignoredMentions)', async () => {
    useSession.setState({ users: new Map([
      [1, userSummary(1, 'Alice', { username: 'alice' })], [2, userSummary(2, 'Bob', { username: 'bob' })], [3, userSummary(3, 'Carol', { username: 'carol' })],
    ]) });
    render(<Toaster />);
    await setup(() => []);
    const at = TEXT.indexOf('retrieval');
    fx!.view.dispatch({ selection: EditorSelection.range(at, at + 9) });
    addCommentCommand('commenter')(fx!.view);
    await waitFor(() => expect(host().querySelector('[data-variant="draft"] textarea')).toBeTruthy());
    const box = host().querySelector<HTMLTextAreaElement>('[data-variant="draft"] textarea')!;
    // The server notified Bob only: Carol cannot read the paper.
    const created = thread(9, { messages: [message(900, 9, { body: '@bob @carol. @alice see', mentions: [2] })] });
    const api = stubCommentsApi({ [`POST /api/projects/${PROJECT}/threads`]: { thread: created } });
    fireEvent.change(box, { target: { value: '@bob @carol. @alice see' } });
    fireEvent.click(host().querySelector(`[data-testid="${DRAFT_SUBMIT_TESTID}"]`)!);
    await waitFor(() => expect(api.calls).toContain(`POST /api/projects/${PROJECT}/threads`));
    expect((await screen.findAllByText('Carol 看不到这篇论文，没有通知他')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Bob 看不到/)).toBeNull();
    expect(screen.queryByText(/Alice 看不到/)).toBeNull();   // me
  });

  test('a viewer cannot start a comment; an empty selection takes the word at the cursor', async () => {
    await setup(() => []);
    fx!.view.dispatch({ selection: EditorSelection.cursor(TEXT.indexOf('retrieval') + 3) });
    expect(addCommentCommand('viewer')(fx!.view)).toBe(false);
    expect(addCommentCommand('editor')(fx!.view)).toBe(true);
    const sel = fx!.view.state.selection.main;
    expect(fx!.view.state.sliceDoc(sel.from, sel.to)).toBe('retrieval');
  });

  /** A draft on "single-hop" with `text` typed into it; returns its box. */
  async function draftOnSingleHop(text: string): Promise<HTMLTextAreaElement> {
    await setup(() => []);
    const at = TEXT.indexOf('single-hop');
    fx!.view.dispatch({ selection: EditorSelection.range(at, at + 10) });
    addCommentCommand('commenter')(fx!.view);
    await waitFor(() => expect(host().querySelector('[data-variant="draft"] textarea')).toBeTruthy());
    const box = host().querySelector<HTMLTextAreaElement>('[data-variant="draft"] textarea')!;
    fireEvent.change(box, { target: { value: text } });
    return box;
  }
  const draftCard = () => host().querySelector<HTMLElement>('[data-variant="draft"]');
  const submitDraft = () => fireEvent.click(host().querySelector(`[data-testid="${DRAFT_SUBMIT_TESTID}"]`)!);

  test('the commented text deleted while the comment is written: the card keeps what was typed and asks for other text', async () => {
    render(<Toaster />);
    await draftOnSingleHop('needs a citation');
    const created = thread(9, { messages: [message(900, 9, { body: 'needs a citation' })] });
    const api = stubCommentsApi({ [`POST /api/projects/${PROJECT}/threads`]: { thread: created } });
    // A co-author deletes "on single-hop" (a remote edit).
    fx!.handle.text.delete(TEXT.indexOf('on single-hop'), 'on single-hop'.length);
    await waitFor(() => expect(draftCard()?.hasAttribute('data-collapsed')).toBe(true));
    expect(draftCard()!.textContent).toContain(DRAFT_COLLAPSED_TEXT);
    expect(draftCard()!.querySelector('textarea')!.value).toBe('needs a citation');
    expect(fx!.view.contentDOM.querySelector('[data-draft]')).toBeNull();

    // [批注] with nothing selected: a notice; nothing is sent and the text stays.
    fx!.view.dispatch({ selection: EditorSelection.cursor(0) });
    submitDraft();
    expect((await screen.findAllByText('先在正文里选中要批注的文字')).length).toBeGreaterThan(0);
    expect(api.calls).not.toContain(`POST /api/projects/${PROJECT}/threads`);
    expect(draftCard()!.querySelector('textarea')!.value).toBe('needs a citation');

    // Other text selected, [批注]: the comment goes there.
    const doc = fx!.view.state.doc.toString();
    const p = doc.indexOf('Second line');
    fx!.view.dispatch({ selection: EditorSelection.range(p, p + 'Second line'.length) });
    submitDraft();
    await waitFor(() => expect(api.calls).toContain(`POST /api/projects/${PROJECT}/threads`));
    const body = api.bodyOf<{ from: string; to: string; quotedText: string; body: string }>('POST', `/api/projects/${PROJECT}/threads`)!;
    expect(body).toMatchObject({ quotedText: 'Second line', body: 'needs a citation' });
    expect(resolveAnchor(fx!.handle, body)).toEqual({ from: p, to: p + 'Second line'.length, detached: false });
    await waitFor(() => expect(draftCard()).toBeNull());
  });

  test('a draft whose text was deleted comes back when the deletion is undone', async () => {
    await draftOnSingleHop('needs a citation');
    const um = new Y.UndoManager(fx!.handle.text);
    fx!.handle.text.delete(TEXT.indexOf('on single-hop'), 'on single-hop'.length);
    await waitFor(() => expect(draftCard()?.hasAttribute('data-collapsed')).toBe(true));
    um.undo();
    await waitFor(() => expect(draftCard()?.hasAttribute('data-collapsed')).toBe(false));
    expect(fx!.view.contentDOM.querySelector('[data-draft]')!.textContent).toBe('single-hop');
    expect(draftCard()!.querySelector('textarea')!.value).toBe('needs a citation');
  });
});

describe('?thread= deep link', () => {
  test('the card is selected, the panel opens and the cursor moves to the anchor', async () => {
    history.replaceState(null, '', `/p/${PROJECT}?thread=2`);
    await setup(h => [threadOn(h, 1, 'retrieval'), threadOn(h, 2, 'Second line')]);
    await waitFor(() => expect(useComments.getState().selectedThreadId).toBe(2));
    expect(useComments.getState().panelOpen).toBe(true);
    expect(cursorThreadId(fx!.view.state)).toBe(2);
    expect(useComments.getState().pendingFocus).toBeNull();
  });

  test('a thread of another file: that file is opened at the anchor (once)', async () => {
    const bus = fakeBus();
    history.replaceState(null, '', `/p/${PROJECT}?thread=5`);
    await setup(() => [thread(5, { fileId: OTHER_FILE, lineHint: 4 })], { bus });
    await waitFor(() => expect(bus.openFile).toHaveBeenCalledTimes(1));
    expect(bus.openFile).toHaveBeenCalledWith(OTHER_FILE, expect.objectContaining({ line: 4, flash: true }));
    expect(useComments.getState().pendingFocus).toMatchObject({ threadId: 5, opened: true });
  });

  test('a link that arrives while the page is open (wouter pushState) is followed too', async () => {
    await setup(h => [threadOn(h, 1, 'retrieval')]);
    await new Promise(r => setTimeout(r, 10));
    expect(useComments.getState().selectedThreadId).toBeNull();
    history.pushState(null, '', `/p/${PROJECT}?thread=1`);   // wouter's patched history fires 'pushState'
    await waitFor(() => expect(useComments.getState().selectedThreadId).toBe(1));
  });

  test('the same link followed again — clicked twice, or opened again after leaving the paper — focuses its card each time', async () => {
    const threads = (h: FileHandle) => [threadOn(h, 1, 'retrieval'), threadOn(h, 2, 'Second line')];
    const link = `/p/${PROJECT}?thread=1`;
    const moveOn = () => {
      useComments.getState().select(null);
      fx!.view.dispatch({ selection: EditorSelection.cursor(fx!.view.state.doc.toString().indexOf('Second')), userEvent: 'select.pointer' });
      expect(cursorThreadId(fx!.view.state)).toBe(2);
    };
    await setup(threads);
    history.pushState(null, '', link);
    await waitFor(() => expect(useComments.getState().selectedThreadId).toBe(1));
    expect(cursorThreadId(fx!.view.state)).toBe(1);

    // The same pill clicked again in the workspace: a push of the URL already shown.
    moveOn();
    history.pushState(null, '', link);
    await waitFor(() => expect(useComments.getState().selectedThreadId).toBe(1));
    expect(cursorThreadId(fx!.view.state)).toBe(1);

    // Off to the topic, the editor goes; back through the same link, the new editor focuses the card.
    moveOn();
    history.pushState(null, '', '/c/3/t/30');
    fx!.destroy();
    fx = null;
    history.pushState(null, '', link);
    await setup(threads);
    await waitFor(() => expect(useComments.getState().selectedThreadId).toBe(1));
    expect(cursorThreadId(fx!.view.state)).toBe(1);
  });

  test('an editor that starts later on a link already handled leaves it be', async () => {
    const bus = fakeBus();
    history.replaceState(null, '', `/p/${PROJECT}?thread=5`);
    await setup(() => [thread(5, { fileId: OTHER_FILE, lineHint: 4 })], { bus });
    await waitFor(() => expect(bus.openFile).toHaveBeenCalledTimes(1));
    // The other file's editor completed the request; an editor opened after that (another file, a layout
    // change) is not a new request, though the URL still names the thread.
    useComments.getState().setPendingFocus(null);
    const second = await mountEditor(TEXT, { bus });
    try {
      await new Promise(r => setTimeout(r, 20));
      expect(useComments.getState().pendingFocus).toBeNull();
      expect(bus.openFile).toHaveBeenCalledTimes(1);
    } finally {
      second.destroy();
    }
  });

  test('leaving the paper drops a request that is still waiting for its file', async () => {
    history.replaceState(null, '', `/p/${PROJECT}?thread=5`);
    await setup(() => [thread(5, { fileId: OTHER_FILE })]);
    await waitFor(() => expect(useComments.getState().pendingFocus).toMatchObject({ threadId: 5, opened: true }));
    history.pushState(null, '', '/c/3/t/30');
    expect(useComments.getState().pendingFocus).toBeNull();
  });
});
