// The comment input: Enter sends, Shift+Enter is a line break, IME composition never sends, and `@` completes
// the paper's members (DESIGN §4.9 自动补全, §4.10 回复框).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useSession } from '../../../app/stores/session.ts';
import { me, userSummary } from '../../../app/testing/fixtures.ts';
import { PROJECT, stubCommentsApi } from '../test-fixtures.ts';
import { ReplyBox } from './ReplyBox.tsx';
import { mentionAtCaret, mentionedUserIds } from './text.ts';

function Harness({ onSubmit }: { onSubmit: (v: string) => void }) {
  const [value, setValue] = useState('');
  return <ReplyBox projectId={PROJECT} value={value} onChange={setValue} onSubmit={() => onSubmit(value)} label="回复批注" />;
}

function renderBox() {
  const onSubmit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness onSubmit={onSubmit} />
    </QueryClientProvider>,
  );
  return { onSubmit, box: screen.getByRole('textbox', { name: '回复批注' }) as HTMLTextAreaElement };
}

function type(box: HTMLTextAreaElement, value: string) {
  fireEvent.change(box, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
}

beforeEach(() => {
  // Members of the paper (projectDetail): Alice (me, owner) and Bob (commenter); Carol is not a member.
  useSession.setState({
    me: me(1, 'Alice'),
    users: new Map([[1, userSummary(1, 'Alice')], [2, userSummary(2, 'Bob', { username: 'bob' })], [3, userSummary(3, 'Carol', { username: 'carol' })]]),
  });
  stubCommentsApi();
});
afterEach(() => vi.unstubAllGlobals());

test('mentionAtCaret: an @word right before the caret, not inside an e-mail address', () => {
  expect(mentionAtCaret('hi @bo', 6)).toEqual({ start: 3, query: 'bo' });
  expect(mentionAtCaret('@', 1)).toEqual({ start: 0, query: '' });
  expect(mentionAtCaret('mail bob@example', 16)).toBeNull();
  expect(mentionAtCaret('@bob done', 9)).toBeNull();
});

test('mentionedUserIds: the server parser\'s rule — not glued to a word, trailing punctuation tolerated, once each', () => {
  const users = [
    { id: 2, username: 'bob', disabled: false }, { id: 3, username: 'bob.li', disabled: false }, { id: 4, username: 'gone', disabled: true },
  ];
  expect(mentionedUserIds('@bob.li and @bob. and @BOB', users)).toEqual([3, 2]);
  expect(mentionedUserIds('mail bob@example.com, @gone, @nobody', users)).toEqual([]);
  expect(mentionedUserIds('cc @bob-', users)).toEqual([2]);
});

describe('ReplyBox', () => {
  test('Enter sends; Shift+Enter and IME composition do not', () => {
    const { box, onSubmit } = renderBox();
    type(box, 'hello');
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('hello');
  });

  test('an empty box does not send', () => {
    const { box, onSubmit } = renderBox();
    type(box, '   ');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test('@ completes the paper\'s members (not me, not outsiders); Enter picks', async () => {
    const { box, onSubmit } = renderBox();
    type(box, 'ask @');
    const list = await screen.findByRole('listbox', { name: '提及成员' });
    await waitFor(() => expect([...list.querySelectorAll('[role="option"]')].map(o => o.querySelector('.lt-reply-suggest-user')!.textContent)).toEqual(['@bob']));
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('ask @bob ');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  test('a mention picked in the middle puts the caret right behind it at once (the next key lands there)', async () => {
    const { box } = renderBox();
    type(box, 'ask  later');
    box.setSelectionRange(4, 4);
    fireEvent.change(box, { target: { value: 'ask @ later', selectionStart: 5, selectionEnd: 5 } });
    await screen.findByRole('listbox', { name: '提及成员' });
    const option = await screen.findByRole('option');
    fireEvent.mouseDown(option);
    expect(box.value).toBe('ask @bob  later');
    // Same commit, no animation frame in between.
    expect([box.selectionStart, box.selectionEnd]).toEqual([9, 9]);
  });

  test('Escape closes the completion; the next Enter sends', async () => {
    const { box, onSubmit } = renderBox();
    type(box, '@b');
    await screen.findByRole('listbox');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('@b');
  });
});
