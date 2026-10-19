// ⌘K quick switcher (DESIGN §4.15): Mod+K toggles it (not over a selection in the message composer), the
// field filters the groups, ↑↓ / Enter open a result, and inside a workspace the paper's files are listed.

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { qk } from '../../../app/query.ts';
import { useChannelsStore } from '../store.ts';
import {
  appQueryClient, channel, fakeApi, projectDetail, recentTopic, renderInApp, setupChannelsTest, teardownChannelsTest,
} from '../testing/harness.tsx';
import { QuickSwitcher } from './QuickSwitcher.tsx';

describe('QuickSwitcher', () => {
  beforeEach(() => {
    setupChannelsTest();
    fakeApi({
      'GET /api/topics/recent': { topics: [recentTopic(5, { title: '审稿意见回复' }), recentTopic(6, { title: 'ACL 投稿安排' })] },
      'GET /api/projects': { projects: [{ ...projectDetail(7, { name: 'ACL 主稿 v3' }) }] },
    });
  });
  afterEach(teardownChannelsTest);

  function setup(path = '/') {
    const qc = appQueryClient();
    qc.setQueryData(qk.channels(), [channel(1, 'acl-2027', { slug: 'acl' }), channel(2, 'reading-group')]);
    qc.setQueryData(qk.project(7), projectDetail(7, {
      name: 'ACL 主稿 v3',
      files: [
        { id: 1, path: 'main.tex', kind: 'text', size: 1, contentHash: null, updatedAt: 1 },
        { id: 2, path: 'sections/method.tex', kind: 'text', size: 1, contentHash: null, updatedAt: 1 },
      ],
    }));
    return renderInApp(<QuickSwitcher />, { path, qc });
  }

  const modK = (target: Document | Element | Window = window) => fireEvent.keyDown(target, { key: 'k', ctrlKey: true, metaKey: false });

  test('closed it renders nothing; Mod+K opens and closes it', async () => {
    const view = setup();
    expect(view.container.innerHTML).toBe('');
    act(() => {
      modK();
    });
    expect(await screen.findByRole('dialog', { name: '快速切换' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: '快速切换' }));
    act(() => {
      modK();
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('typing filters every group; Enter opens the active result', async () => {
    const { history } = setup();
    act(() => useChannelsStore.getState().setSwitcherOpen(true));
    const field = await screen.findByRole('combobox', { name: '快速切换' });
    fireEvent.change(field, { target: { value: 'acl' } });
    const list = screen.getByRole('listbox', { name: '结果' });
    await waitFor(() => expect(within(list).getByText('ACL 投稿安排')).toBeTruthy());
    expect(within(list).getByText('acl-2027')).toBeTruthy();
    expect(within(list).getByText('ACL 主稿 v3')).toBeTruthy();
    expect(within(list).queryByText('reading-group')).toBeNull();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(history.at(-1)).toBe('/c/1-acl');
    await waitFor(() => expect(useChannelsStore.getState().switcherOpen).toBe(false));
  });

  test('↓ moves to the next result', async () => {
    const { history } = setup();
    act(() => useChannelsStore.getState().setSwitcherOpen(true));
    const field = await screen.findByRole('combobox', { name: '快速切换' });
    fireEvent.change(field, { target: { value: 'acl' } });
    await waitFor(() => expect(screen.getByText('ACL 投稿安排')).toBeTruthy());
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(history.at(-1)).toBe('/c/1-acl/t/6');
  });

  test('inside a workspace the paper\'s files come first', async () => {
    const { history } = setup('/p/7');
    act(() => useChannelsStore.getState().setSwitcherOpen(true));
    const field = await screen.findByRole('combobox', { name: '快速切换' });
    fireEvent.change(field, { target: { value: 'method' } });
    const group = await screen.findByRole('group', { name: '文件' });
    expect(within(group).getByText('method.tex')).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(history.at(-1)).toBe('/p/7?file=2');
  });

  test('Mod+K over a selection in the message composer is "add link", not the switcher', () => {
    setup();
    const composer = document.createElement('div');
    composer.className = 'lt-composer';
    const textarea = document.createElement('textarea');
    textarea.value = 'see docs';
    composer.appendChild(textarea);
    document.body.appendChild(composer);
    textarea.setSelectionRange(4, 8);
    act(() => {
      modK(textarea);
    });
    expect(useChannelsStore.getState().switcherOpen).toBe(false);
    textarea.setSelectionRange(8, 8);
    act(() => {
      modK(textarea);
    });
    expect(useChannelsStore.getState().switcherOpen).toBe(true);
    composer.remove();
  });
});
