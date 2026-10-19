// ProjectSearchPanel (DESIGN §2.4 rail 搜索; ARCH #97): debounced literal search, at least 2 characters,
// results grouped by file with the hit marked, the truncation notice, case sensitivity, jumping to a hit.

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EditorBusContext } from '../../../app/contexts.ts';
import type { EditorBus } from '../../../app/contracts.ts';
import { renderUi, signIn, stubApi } from '../test-helpers.tsx';
import { ProjectSearchPanel, SEARCH_DEBOUNCE_MS, splitHit } from './ProjectSearchPanel.tsx';

const P = 7;

function bus(): EditorBus {
  return { openFile: vi.fn(), getCursor: () => null, onCursor: () => () => {}, getView: () => null, getSelection: () => null, sectionAt: () => null, requestCompile: vi.fn(), showInPdf: vi.fn() };
}

beforeEach(() => signIn());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ProjectSearchPanel', () => {
  test('splitHit marks the first occurrence, case-insensitively unless asked', () => {
    expect(splitHit('The Cache cache', 'cache', false)).toEqual(['The ', 'Cache', ' cache']);
    expect(splitHit('The Cache cache', 'cache', true)).toEqual(['The Cache ', 'cache', '']);
    expect(splitHit('…window', 'zz', false)).toEqual(['…window', '', '']);
  });

  test('splitHit marks the occurrence at the hit\'s column: in a full line and in a cut window', () => {
    // Two hits on one line are two rows, each with its own occurrence marked.
    expect(splitHit('cache and cache', 'cache', false, 1)).toEqual(['', 'cache', ' and cache']);
    expect(splitHit('cache and cache', 'cache', false, 11)).toEqual(['cache and ', 'cache', '']);
    // A long line cut 40 characters before the hit (server search.ts): the hit is right after them.
    const before = 'x'.repeat(40);
    const window = `…${before}cache, cache…`;
    expect(splitHit(window, 'cache', false, 301)).toEqual([`…${before}`, 'cache', ', cache…']);
    // A short line that happens to start with '…' is not a window.
    expect(splitHit(`…${'y'.repeat(45)}cache`, 'cache', false, 47)).toEqual([`…${'y'.repeat(45)}`, 'cache', '']);
    // A column that does not fit falls back to the first occurrence.
    expect(splitHit('a cache', 'cache', false, 99)).toEqual(['a ', 'cache', '']);
  });

  test('typing searches after the pause; hits grouped by file; a click jumps to the line', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = stubApi({
      [`GET /api/projects/${P}/search`]: {
        hits: [
          { fileId: 1, path: 'main.tex', line: 3, column: 5, preview: 'see cache here' },
          { fileId: 1, path: 'main.tex', line: 9, column: 1, preview: 'cache again' },
          { fileId: 4, path: 'sec/b.tex', line: 2, column: 2, preview: ' Cache' },
        ],
        truncated: false,
      },
    });
    const b = bus();
    renderUi(<EditorBusContext.Provider value={b}><ProjectSearchPanel projectId={P} /></EditorBusContext.Provider>);
    const field = screen.getByLabelText('搜索内容');
    fireEvent.change(field, { target: { value: 'c' } });
    await act(async () => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
    expect(screen.getByText('至少输入 2 个字符')).toBeTruthy();
    expect(api.calls).toHaveLength(0);
    fireEvent.change(field, { target: { value: 'ca' } });
    fireEvent.change(field, { target: { value: 'cache' } });
    await act(async () => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
    await screen.findByText('sec/b.tex');
    expect(api.calls.map(c => c.url.search)).toEqual(['?q=cache']);   // one request for the burst
    const groups = [...document.querySelectorAll('.lt-psearch-group')].map(g => [g.querySelector('.lt-psearch-path')!.textContent, g.querySelector('.lt-psearch-count')!.textContent]);
    expect(groups).toEqual([['main.tex', '2'], ['sec/b.tex', '1']]);
    expect([...document.querySelectorAll('.lt-psearch-hit mark')].map(m => m.textContent)).toEqual(['cache', 'cache', 'Cache']);
    fireEvent.click(screen.getByText('again', { exact: false }).closest('button')!);
    expect(b.openFile).toHaveBeenCalledWith(1, { line: 9, column: 1, flash: true });
  });

  test('case sensitivity is sent; a truncated answer says so; nothing found says so', async () => {
    const api = stubApi({
      [`GET /api/projects/${P}/search`]: ({ url }: { url: URL }) => url.searchParams.get('q') === 'none'
        ? { hits: [], truncated: false }
        : { hits: Array.from({ length: 3 }, (_, i) => ({ fileId: 1, path: 'a.tex', line: i + 1, column: 1, preview: 'Ab' })), truncated: true },
    });
    renderUi(<ProjectSearchPanel projectId={P} />);
    fireEvent.click(screen.getByRole('button', { name: '区分大小写' }));
    fireEvent.change(screen.getByLabelText('搜索内容'), { target: { value: 'Ab' } });
    fireEvent.keyDown(screen.getByLabelText('搜索内容'), { key: 'Enter' });
    expect(await screen.findByText('结果太多，只显示前 3 条')).toBeTruthy();
    expect(api.calls[0]!.url.searchParams.get('caseSensitive')).toBe('1');
    fireEvent.change(screen.getByLabelText('搜索内容'), { target: { value: 'none' } });
    fireEvent.keyDown(screen.getByLabelText('搜索内容'), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('没有找到“none”')).toBeTruthy());
  });
});
