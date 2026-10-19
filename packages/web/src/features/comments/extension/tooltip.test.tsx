// The floating selection bar (DESIGN §2.5 加批注的浮层): appears 120 ms after a selection is made, shows the
// registered selection items the role allows, runs them on the selection, hides on Escape and on collapse.

import { EditorSelection } from '@codemirror/state';
import { fireEvent, waitFor } from '@testing-library/react';
import { can } from '@labtex/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { registerEditorMenuItem, resetRegistryForTests } from '../../../app/registry.ts';
import { T } from '../../../app/testids.ts';
import { addCommentMenuItem } from '../integrations.ts';
import { resetCommentsStoreForTests, useComments } from '../store.ts';
import { mountEditor, stubCommentsApi, type EditorFixture } from '../test-fixtures.ts';
import { draftField } from './state.ts';
import { textRightEdge } from './tooltip.tsx';

const TEXT = 'Prior work on retrieval focuses on single-hop settings.';
const sendToChannel = { id: T.sendToChannel, label: '发到频道', when: () => true, run: vi.fn() };

let fx: EditorFixture | null = null;
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const saved = env.IS_REACT_ACT_ENVIRONMENT;
beforeAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = false;
});
afterAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = saved;
});

beforeEach(() => {
  resetCommentsStoreForTests();
  resetRegistryForTests();
  registerEditorMenuItem(addCommentMenuItem);
  registerEditorMenuItem(sendToChannel);
  sendToChannel.run.mockClear();
  stubCommentsApi({ 'GET /api/projects/7/threads': { threads: [] } });
});

afterEach(() => {
  fx?.destroy();
  fx = null;
  resetRegistryForTests();
  vi.unstubAllGlobals();
});

const bar = () => fx!.view.dom.querySelector<HTMLElement>('.lt-addcomment')!;
const buttons = () => [...bar().querySelectorAll<HTMLButtonElement>('button')].map(b => b.dataset.testid);

/** happy-dom cannot focus CodeMirror's content (its synchronous selectionchange re-enters the update), so the
 *  view reports focus instead. */
function pretendFocused(f: EditorFixture): EditorFixture {
  Object.defineProperty(f.view, 'hasFocus', { get: () => true });
  return f;
}

async function select(word: string) {
  const at = TEXT.indexOf(word);
  fx!.view.dispatch({ selection: EditorSelection.range(at, at + word.length) });
  return at;
}

describe('add-comment floating bar', () => {
  test('a commenter gets 批注 and 发到频道; clicking 批注 starts a draft on the selection', async () => {
    fx = pretendFocused(await mountEditor(TEXT, { role: 'commenter' }));
    expect(bar().hidden).toBe(true);
    const at = await select('retrieval');
    expect(bar().hidden).toBe(true);   // not before the delay
    await waitFor(() => expect(bar().hidden).toBe(false));
    expect(buttons()).toEqual([T.addComment, T.sendToChannel]);
    fireEvent.click(bar().querySelector(`[data-testid="${T.addComment}"]`)!);
    expect(bar().hidden).toBe(true);
    expect(fx.view.state.field(draftField)).toEqual({ from: at, to: at + 'retrieval'.length, quotedText: 'retrieval' });
    expect(useComments.getState().panelOpen).toBe(true);
  });

  test('批注 comes first whichever feature registered first', async () => {
    resetRegistryForTests();
    registerEditorMenuItem(sendToChannel);
    registerEditorMenuItem(addCommentMenuItem);
    fx = pretendFocused(await mountEditor(TEXT, { role: 'commenter' }));
    await select('retrieval');
    await waitFor(() => expect(bar().hidden).toBe(false));
    expect(buttons()).toEqual([T.addComment, T.sendToChannel]);
  });

  test('a viewer only gets the items its role allows; other features\' items get the selection', async () => {
    fx = pretendFocused(await mountEditor(TEXT, { role: 'viewer' }));
    expect(can('viewer', 'comment.write')).toBe(false);
    const at = await select('single-hop');
    await waitFor(() => expect(bar().hidden).toBe(false));
    expect(buttons()).toEqual([T.sendToChannel]);
    fireEvent.click(bar().querySelector('button')!);
    expect(sendToChannel.run).toHaveBeenCalledWith(expect.objectContaining({ from: at, to: at + 10, view: fx.view, role: 'viewer' }));
  });

  test('Escape and a collapsed selection hide it; nothing applicable means no bar', async () => {
    fx = pretendFocused(await mountEditor(TEXT, { role: 'commenter' }));
    await select('retrieval');
    await waitFor(() => expect(bar().hidden).toBe(false));
    fireEvent.keyDown(fx.view.dom, { key: 'Escape' });
    expect(bar().hidden).toBe(true);
    await select('work');
    await waitFor(() => expect(bar().hidden).toBe(false));
    fx.view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(bar().hidden).toBe(true);

    resetRegistryForTests();
    await select('Prior');
    await new Promise(r => setTimeout(r, 200));
    expect(bar().hidden).toBe(true);
  });
});

test('a comment started with the keyboard hides the bar', async () => {
  fx = pretendFocused(await mountEditor(TEXT, { role: 'editor' }));
  await select('retrieval');
  await waitFor(() => expect(bar().hidden).toBe(false));
  fireEvent.keyDown(fx.view.contentDOM, { key: 'C', code: 'KeyC', keyCode: 67, ctrlKey: true, shiftKey: true });
  expect(fx.view.state.field(draftField)).not.toBeNull();
  expect(bar().hidden).toBe(true);
});

test('the text ends at the first strip right of the content (review column or another feature\'s), within the visible width', async () => {
  fx = await mountEditor(TEXT, { role: 'editor' });
  const { view } = fx;
  const rect = (left: number, width: number) => () => ({ left, width, right: left + width, top: 0, bottom: 100, height: 100, x: left, y: 0, toJSON() {} }) as DOMRect;
  view.scrollDOM.getBoundingClientRect = rect(100, 900);
  Object.defineProperty(view.scrollDOM, 'clientWidth', { value: 890 });
  view.contentDOM.getBoundingClientRect = rect(140, 600);
  const host = view.scrollDOM.querySelector<HTMLElement>(':scope > .lt-review-host')!;
  host.getBoundingClientRect = rect(0, 0);                       // nothing to show: no strip
  expect(textRightEdge(view)).toBe(990);                         // the scroller without its scrollbar

  host.getBoundingClientRect = rect(760, 230);                   // the open review column
  expect(textRightEdge(view)).toBe(760);

  const margin = document.createElement('div');                  // a margin strip registered by another feature
  margin.getBoundingClientRect = rect(740, 24);
  view.scrollDOM.appendChild(margin);
  const layer = document.createElement('div');                   // CodeMirror's absolutely placed layers do not count
  layer.style.position = 'absolute';
  layer.getBoundingClientRect = rect(150, 500);
  view.scrollDOM.appendChild(layer);
  expect(textRightEdge(view)).toBe(740);
});
